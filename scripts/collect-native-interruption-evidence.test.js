const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const scriptPath = path.join(__dirname, 'collect-native-interruption-evidence.js')
const source = fs.readFileSync(scriptPath, 'utf8')
const root = path.resolve(__dirname, '..')
const sdkPath = path.join(root, 'synthetic-sdk')
const adbPath = path.join(sdkPath, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
const apkPath = path.join(root, 'android/app/build/outputs/apk/debug/app-debug.apk')
const serial = 'emulator-9999'
const avdName = 'IsleMind_E4_Disposable_Preflight'
const productionApp = 'com.islemind.app'
const defaultArgs = ['--preflight', '--serial', serial, '--avd-name', avdName]
const inventory = `List of devices attached\nother-device device product:synthetic model:Physical\n${serial} device product:synthetic model:Emulator\noffline-device offline\n`

function forbidden(name) {
  return jest.fn(() => { throw new Error(`Preflight reached forbidden operation: ${name}`) })
}

function runEntry({ args = defaultArgs, files = [adbPath, apkPath], directories = [sdkPath],
  devices = inventory, responses = {}, env = { ANDROID_HOME: sdkPath }, entry = true } = {}) {
  const fileSet = new Set(files), directorySet = new Set(directories)
  const fileSystem = {
    existsSync: jest.fn(value => fileSet.has(value) || directorySet.has(value)),
    statSync: jest.fn(value => ({ isFile: () => fileSet.has(value), isDirectory: () => directorySet.has(value) })),
    readFileSync: forbidden('private/fixture reads'), mkdirSync: forbidden('mkdir'),
    writeFileSync: forbidden('write'), rmSync: forbidden('cleanup'),
  }
  const answers = {
    version: 'Android Debug Bridge version synthetic\n',
    'devices -l': devices,
    [`-s ${serial} shell pm path ${productionApp}`]: 'package:/data/app/synthetic/base.apk\n',
    [`-s ${serial} shell pidof ${productionApp}`]: '4242\n',
    [`-s ${serial} shell getprop ro.kernel.qemu`]: '1\n',
    [`-s ${serial} emu avd name`]: `${avdName}\nOK\n`,
    [`-s ${serial} shell getprop sys.boot_completed`]: '1\n',
    [`-s other-device shell pm path ${productionApp}`]: '',
    [`-s other-device shell pidof ${productionApp}`]: '',
    ...responses,
  }
  const run = jest.fn((executable, command) => {
    expect(executable).toBe(adbPath)
    const key = command.join(' ')
    if (!Object.prototype.hasOwnProperty.call(answers, key)) throw new Error(`Unexpected ADB command: ${key}`)
    if (answers[key] instanceof Error) throw answers[key]
    return answers[key]
  })
  const spawn = forbidden('bundle/process spawn'), createServer = forbidden('HTTP server')
  const timers = forbidden('collector timer')
  const module = { exports: {} }
  const load = name => {
    if (name === 'node:fs') return fileSystem
    if (name === 'node:child_process') return { execFileSync: run, spawn }
    if (name === 'node:http') return { createServer }
    return require(name)
  }
  load.main = entry ? module : {}
  const logs = { log: jest.fn(), error: jest.fn() }
  const runtime = { argv: [process.execPath, scriptPath, ...args], env, pid: 12345,
    platform: process.platform, execPath: process.execPath, exitCode: 0 }
  const context = vm.createContext({
    require: load, module, __dirname, __filename: scriptPath, process: runtime, console: logs,
    Buffer, setTimeout: timers, clearTimeout: timers, setInterval: timers, clearInterval: timers,
  })
  vm.runInContext(source, context, { filename: scriptPath, timeout: 1000 })
  const report = logs.log.mock.calls.length ? JSON.parse(logs.log.mock.calls[0][0]) : undefined
  return { report, runtime, logs, fileSystem, run, spawn, createServer, timers, exports: module.exports, context }
}

function expectReadOnly(result) {
  for (const operation of [result.fileSystem.readFileSync, result.fileSystem.mkdirSync,
    result.fileSystem.writeFileSync, result.fileSystem.rmSync, result.spawn, result.createServer, result.timers]) {
    expect(operation).not.toHaveBeenCalled()
  }
  const permitted = new Set([
    'shell pm path com.islemind.app', 'shell pidof com.islemind.app',
    'shell getprop ro.kernel.qemu', 'emu avd name', 'shell getprop sys.boot_completed',
  ])
  for (const [, command, options] of result.run.mock.calls) {
    expect(command.join(' ') === 'version' || command.join(' ') === 'devices -l'
      || (command[0] === '-s' && permitted.has(command.slice(2).join(' ')))).toBe(true)
    expect(options).toMatchObject({ windowsHide: true, stdio: 'pipe', timeout: 10000 })
  }
  if (result.report) expect(result.report).toMatchObject({ readOnly: true, nativeQualified: false })
}

it('reports ready metadata without calling any mutating collector path or querying another target', () => {
  const result = runEntry()
  expect(result.report).toMatchObject({ metadataReady: true, blockers: [],
    sdk: { path: sdkPath, exists: true }, adb: { path: adbPath, exists: true }, apk: { path: apkPath, exists: true } })
  expect(result.report.devices.find(item => item.serial === serial)).toMatchObject({
    packagePath: { exitCode: 0, stdout: 'package:/data/app/synthetic/base.apk' }, pid: { exitCode: 0, stdout: '4242' },
    emulator: { avdName: { exitCode: 0, stdout: `${avdName}\nOK` } },
  })
  expect(result.run.mock.calls.slice(2).every(([, command]) => command[1] === serial)).toBe(true)
  expect(result.runtime.exitCode).toBe(0)
  expectReadOnly(result)
})

it('gives preflight priority over campaign flags and never reads or finalizes an output directory', () => {
  const output = path.join(root, 'existing-preflight-output')
  const scratch = path.join(root, 'output', 'e4-bundle-12345')
  const result = runEntry({ args: [...defaultArgs, '--out', output, '--embedding-only', '--wal-reset-probe', '--self-test'],
    directories: [sdkPath, output, scratch] })
  expect(result.report.metadataReady).toBe(true)
  expect(result.fileSystem.existsSync.mock.calls.map(([value]) => value)).toEqual([sdkPath, adbPath, apkPath])
  expectReadOnly(result)
})

it('matches the AVD identity with Windows ADB doubled carriage returns', () => {
  const result = runEntry({ responses: { [`-s ${serial} emu avd name`]: `${avdName}\r\r\nOK\r\r\n` } })
  expect(result.report.metadataReady).toBe(true)
  expect(result.report.blockers).toEqual([])
  expectReadOnly(result)
})

it('can be imported without starting either preflight or the collector', () => {
  const result = runEntry({ args: [], entry: false })
  expect(typeof result.exports.collectNativeInterruptionPreflight).toBe('function')
  expect(result.run).not.toHaveBeenCalled()
  expect(result.fileSystem.existsSync).not.toHaveBeenCalled()
  expect(result.logs.log).not.toHaveBeenCalled()
  expectReadOnly(result)
})

async function completedTaskEvidence(change = () => {}) {
  const { createTaskRuntime } = require('../src/modules/tasks')
  const { createInMemoryTaskStore } = require('../src/modules/tasks/testing/inMemoryTaskStore')
  const host = runEntry({ args: [], entry: false })
  const { receipt, snapshotChecks, expectedFile } = vm.runInContext('({ receipt, snapshotChecks, expectedFile })', host.context)
  const id = 'e4-task-completed'
  const persistence = createInMemoryTaskStore()
  let now = 0
  const runtime = () => createTaskRuntime({ persistence, ids: { next: () => id }, clock: { now: () => ++now },
    policyEvaluator: { evaluate: async () => ({ outcome: 'allowed', reasonCode: 'e4-local-fixture' }) } })
  const owner = runtime()
  expect((await owner.create({ taskId: id, toolId: 'e4-effect', idempotencyKey: id })).ok).toBe(true)
  const result = await owner.execute(id, { async execute(task) {
    receipt.effects.push({ taskId: task.id, session: 'first', durable: await persistence.get(task.id) })
    return { summary: 'E4 local effect acknowledged', artifacts: [] }
  } })
  expect(result.ok).toBe(true)
  const read = async () => JSON.parse(JSON.stringify({ task: await persistence.get(id), journal: await persistence.list(id) }))
  const before = { session: 'first', journalMode: { journal_mode: 'wal' }, synchronous: { synchronous: 2 },
    foreignKeys: { foreign_keys: 1 }, integrity: [{ integrity_check: 'ok' }], foreignKeyViolations: [],
    file: { text: expectedFile }, runs: [], tasks: [await read()] }
  expect(await runtime().recoverInterruptedTasks()).toEqual({ ok: true, value: [] })
  const after = { ...before, session: 'second', tasks: [await read()] }
  change(before, after, receipt.effects)
  snapshotChecks(before, 'before death')
  snapshotChecks(after, 'after SIGKILL', before)
  expectReadOnly(host)
  return receipt.checks.filter(item => item.outcome === 'fail').map(item => item.name)
}

it('accepts one acknowledged task and unchanged terminal evidence across restart', async () => {
  expect(await completedTaskEvidence()).toEqual([])
})

it.each([
  ['lost row', (_, after) => { after.tasks = [] }],
  ['failed before death', before => { before.tasks[0].task.status = 'failed' }],
  ['lost result', (_, after) => { delete after.tasks[0].task.result }],
  ['rewritten journal', (_, after) => { after.tasks[0].journal[1].occurredAt++ }],
  ['missing effect', (_, __, effects) => { effects.length = 0 }],
  ['duplicate effect', (_, __, effects) => { effects.push(effects[0]) }],
  ['effect from another launch', (_, __, effects) => { effects[0].session = 'old' }],
  ['effect before durable start', (_, __, effects) => { effects[0].durable.status = 'queued' }],
])('cannot certify a completed task on restart: %s', async (_, change) => {
  expect(await completedTaskEvidence(change)).toEqual(expect.arrayContaining([expect.stringContaining('e4-task-completed')]))
})

it('observes all online devices without selecting a collector target when no serial is supplied', () => {
  const result = runEntry({ args: ['--preflight'] })
  expect(result.report.metadataReady).toBe(false)
  expect(result.report.requestedTarget).toEqual({ serial: null, avdName: null })
  expect(result.report.devices.find(item => item.serial === 'other-device')).toMatchObject({
    packagePath: { exitCode: 0, stdout: '' }, pid: { exitCode: 0, stdout: '' },
  })
  expect(result.run.mock.calls.some(([, command]) => command.includes('offline-device'))).toBe(false)
  expectReadOnly(result)
})

it('reports the observed AVD name without claiming a mismatch when no expected name was supplied', () => {
  const result = runEntry({ args: ['--preflight', '--serial', serial] })
  expect(result.report.blockers).toEqual(['Collector requires a purpose-created IsleMind_E4_Disposable AVD name'])
  expect(result.report.devices.find(item => item.serial === serial).emulator.avdName.stdout).toBe(`${avdName}\nOK`)
  expect(result.report.metadataReady).toBe(false)
  expectReadOnly(result)
})

it('reports a missing ADB file before invoking any subprocess', () => {
  const result = runEntry({ files: [apkPath] })
  expect(result.report.adb.exists).toBe(false)
  expect(result.report.metadataReady).toBe(false)
  expect(result.run).not.toHaveBeenCalled()
  expect(result.runtime.exitCode).toBe(1)
  expectReadOnly(result)
})

it('does not mistake an ADB directory for an executable file', () => {
  const result = runEntry({ files: [apkPath], directories: [sdkPath, adbPath] })
  expect(result.report.adb.exists).toBe(false)
  expect(result.run).not.toHaveBeenCalled()
  expectReadOnly(result)
})

it('supports an explicit existing ADB path without requiring SDK environment variables', () => {
  const result = runEntry({ args: [...defaultArgs, '--adb', adbPath], env: {}, directories: [] })
  expect(result.report.sdk).toEqual({ path: null, exists: false })
  expect(result.report.metadataReady).toBe(true)
  expectReadOnly(result)
})

it('reports a missing APK while still returning read-only device metadata', () => {
  const result = runEntry({ files: [adbPath] })
  expect(result.report.apk.exists).toBe(false)
  expect(result.report.metadataReady).toBe(false)
  expect(result.report.blockers).toContain('Debug APK file is missing')
  expect(result.report.devices.find(item => item.serial === serial).pid.stdout).toBe('4242')
  expectReadOnly(result)
})

it('does not enter main or its finalizer when both APK and expected AVD name are missing', () => {
  const output = path.join(root, 'existing-preflight-output')
  const scratch = path.join(root, 'output', 'e4-bundle-12345')
  const result = runEntry({ args: ['--preflight', '--serial', serial, '--out', output], files: [adbPath],
    directories: [sdkPath, output, scratch] })
  expect(result.report.blockers).toEqual([
    'Debug APK file is missing', 'Collector requires a purpose-created IsleMind_E4_Disposable AVD name',
  ])
  expect(result.report.metadataReady).toBe(false)
  expect(result.runtime.exitCode).toBe(1)
  expect(result.fileSystem.existsSync.mock.calls.map(([value]) => value)).toEqual([sdkPath, adbPath, apkPath])
  expectReadOnly(result)
})

it('preserves an absent package/PID query status without presenting native acceptance', () => {
  const absent = Object.assign(new Error('synthetic absent package'), { status: 1, stdout: '', stderr: '' })
  const result = runEntry({ responses: {
    [`-s ${serial} shell pm path ${productionApp}`]: absent,
    [`-s ${serial} shell pidof ${productionApp}`]: absent,
  } })
  const target = result.report.devices.find(item => item.serial === serial)
  expect(target.packagePath).toMatchObject({ exitCode: 1, stdout: '' })
  expect(target.pid).toMatchObject({ exitCode: 1, stdout: '' })
  expect(result.report.metadataReady).toBe(true)
  expectReadOnly(result)
})

it.each([
  `List of devices attached\nother-device device\n`,
  `List of devices attached\n${serial} offline\nother-device device\n`,
  `List of devices attached\n${serial} unauthorized\nother-device device\n`,
  `List of devices attached\n${serial} device\n${serial} device\nother-device device\n`,
])('does not fall back or query a missing, unready, or ambiguous target', devices => {
  const result = runEntry({ devices })
  expect(result.report.metadataReady).toBe(false)
  expect(result.run.mock.calls.map(([, command]) => command)).toEqual([['version'], ['devices', '-l']])
  expectReadOnly(result)
})

it.each([
  ['shell getprop ro.kernel.qemu', '0\n', 'Requested target is not confirmed to be an emulator'],
  ['emu avd name', 'Other_AVD\nOK\n', 'Requested AVD identity does not match'],
  ['shell getprop sys.boot_completed', '0\n', 'Requested emulator is not fully booted'],
])('reports failed emulator prerequisites: %s', (command, response, blocker) => {
  const result = runEntry({ responses: { [`-s ${serial} ${command}`]: response } })
  expect(result.report.blockers).toContain(blocker)
  expect(result.report.metadataReady).toBe(false)
  expectReadOnly(result)
})

it.each([
  Object.assign(new Error('synthetic inventory failure'), { status: 7, stdout: '', stderr: 'synthetic error' }),
  'unexpected inventory format\n',
])('stops targeted queries after an unusable device inventory', devices => {
  const result = runEntry({ devices })
  expect(result.report.metadataReady).toBe(false)
  expect(result.report.devices).toEqual([])
  expect(result.run.mock.calls.map(([, command]) => command)).toEqual([['version'], ['devices', '-l']])
  expectReadOnly(result)
})

it.each(['--serial', '--avd-name', '--adb', '--apk'])('rejects a missing preflight option value without collector fallback: %s', option => {
  const result = runEntry({ args: ['--preflight', option] })
  expect(result.report).toBeUndefined()
  expect(result.runtime.exitCode).toBe(1)
  expect(result.logs.error.mock.calls[0][0].message).toContain(`Missing value for ${option}`)
  expect(result.run).not.toHaveBeenCalled()
  expectReadOnly(result)
})

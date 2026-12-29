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

async function cancellationEvidence(output, failTerminal) {
  const { createAssistantRuntime, createSqliteAssistantRunPersistence } = require('../src/modules/assistant-runtime')
  const { createTaskRuntime, createSqliteTaskPersistence } = require('../src/modules/tasks')
  const { native, provider } = require('./native-lifecycle-sqlite-fixture').lifecycleSqliteFixture()
  const runId = 'e4-cancel-pending', taskId = 'e4-task-cancel-pending'
  const runs = createSqliteAssistantRunPersistence(provider), tasks = createSqliteTaskPersistence(provider)
  const initial = store => ({ ...store, async appendAndSave(entry, ...args) {
    if (entry.type === failTerminal) throw new Error('Terminal write rolled back')
    await store.appendAndSave(entry, ...args)
  } })
  let now = 0
  const dependencies = { ids: { next: kind => kind }, clock: { now: () => ++now } }
  const harness = persistence => createAssistantRuntime({ ...dependencies, persistence,
    providerGateway: { describe: () => undefined, async *stream() { throw new Error('Unexpected provider') } } })
  const taskRuntime = persistence => createTaskRuntime({ ...dependencies, persistence,
    policyEvaluator: { evaluate: async () => ({ outcome: 'allowed', reasonCode: 'e4-local-fixture' }) } })
  const read = async () => ({ runs: [{ run: await runs.get(runId), journal: await runs.list(runId) }],
    tasks: [{ task: await tasks.get(taskId), journal: await tasks.list(taskId) }] })
  try {
    const assistant = harness(initial(runs)), task = taskRuntime(initial(tasks))
    const streaming = Promise.withResolvers(), running = Promise.withResolvers()
    const execution = assistant.executeActivity({ runId, kind: 'chat', conversationId: 'e4-runtime-fixture',
      responseMessageId: runId + '-message', context: { schema: 'islemind.context-snapshot.v1', id: runId + '-context', createdAt: 0,
        conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] },
      executor: { async execute({ checkpointTextDelta }) {
        for (let offset = 0; offset < output.length; offset += 37) await checkpointTextDelta(output.slice(offset, offset + 37))
        streaming.resolve()
        return new Promise(() => {})
      } } })
    await Promise.race([streaming.promise, execution.then(result => { throw new Error(JSON.stringify(result)) })])
    const run = await assistant.cancel(runId)
    expect((await task.create({ taskId, toolId: 'e4-effect', idempotencyKey: taskId })).ok).toBe(true)
    const effect = task.execute(taskId, { execute() { running.resolve(); return new Promise(() => {}) } })
    await Promise.race([running.promise, effect.then(result => { throw new Error(JSON.stringify(result)) })])
    const before = { cancellations: { run, task: await task.cancel(taskId) }, ...await read() }
    if (failTerminal) {
      const kind = failTerminal.split('.')[0]
      expect(before.cancellations[kind]).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      expect(before[kind + 's'][0].journal.at(-1).type).toBe(kind + '.cancellation-requested')
    }
    expect((await harness(runs).recoverInterruptedRuns()).ok).toBe(true)
    expect((await taskRuntime(tasks).recoverInterruptedTasks()).ok).toBe(true)
    const after = await read()
    expect(after.runs[0].run.status).toBe('cancelled')
    expect(after.tasks[0].task.status).toBe('cancelled')
    return { before, after }
  } finally { native.close() }
}

async function interruptionEvidence(change = () => {}, failTerminal) {
  const { createTaskRuntime } = require('../src/modules/tasks')
  const { createInMemoryTaskStore } = require('../src/modules/tasks/testing/inMemoryTaskStore')
  const host = runEntry({ args: [], entry: false })
  const { receipt, snapshotChecks, expectedFile, expectedOutput } = vm.runInContext('({ receipt, snapshotChecks, expectedFile, expectedOutput })', host.context)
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
  const cancelled = JSON.parse(JSON.stringify(await cancellationEvidence(expectedOutput, failTerminal)))
  const before = { ...cancelled.before, session: 'first', journalMode: { journal_mode: 'wal' }, synchronous: { synchronous: 2 },
    foreignKeys: { foreign_keys: 1 }, integrity: [{ integrity_check: 'ok' }], foreignKeyViolations: [],
    file: { text: expectedFile }, tasks: [await read(), ...cancelled.before.tasks] }
  expect(await runtime().recoverInterruptedTasks()).toEqual({ ok: true, value: [] })
  const after = { ...before, ...cancelled.after, session: 'second', tasks: [await read(), ...cancelled.after.tasks] }
  delete after.cancellations
  change(before, after, receipt.effects)
  snapshotChecks(before, 'before death')
  snapshotChecks(after, 'after SIGKILL', before)
  expectReadOnly(host)
  return receipt.checks.filter(item => item.outcome === 'fail').map(item => item.name)
}

it('accepts one completed task and both acknowledged cancellations unchanged across restart', async () => {
  expect(await interruptionEvidence()).toEqual([])
})

describe.each([['run', 'e4-cancel-pending'], ['task', 'e4-task-cancel-pending']])('%s cancellation before SIGKILL', (kind, id) => {
  const row = snapshot => snapshot[kind + 's'].find(item => item[kind].id === id)
  it('cannot count a terminal write by the recovery owner as an acknowledgement before death', async () => {
    expect(await interruptionEvidence(undefined, kind + '.cancelled')).toContainEqual(expect.stringContaining(id))
  })
  it.each([
    ['lost acknowledgement', before => { delete before.cancellations[kind] }],
    ['failed command', before => { before.cancellations[kind].ok = false }],
    ['different receipt', before => { before.cancellations[kind].value.completedAt++ }],
    ['missing request', (before, after) => { for (const s of [before, after]) row(s).journal.at(-2).type = kind + '.started' }],
    ['wrong owner', (before, after) => { for (const s of [before, after]) row(s).journal.at(-1)[kind + 'Id'] = 'other' }],
    ['changed terminal row', (_, after) => { row(after)[kind].completedAt++ }],
    ['rewritten journal', (_, after) => { row(after).journal.at(-2).occurredAt++ }],
    ['lost after death', (_, after) => { after[kind + 's'] = after[kind + 's'].filter(item => item[kind].id !== id) }],
  ])('rejects %s', async (_, change) => {
    expect(await interruptionEvidence(change)).toContainEqual(expect.stringContaining(id))
  })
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
  expect(await interruptionEvidence(change)).toEqual(expect.arrayContaining([expect.stringContaining('e4-task-completed')]))
})

describe('process identity across an interruption', () => {
  const absent = 'status=1'
  async function restart(readings, mechanism = 'am-kill', nextSession = 'new') {
    const host = runEntry({ args: [], entry: false })
    const receipt = vm.runInContext("session = 'current'; receipt", host.context)
    const queue = [...readings]
    host.context.device = args => {
      if (args[1].startsWith('pidof')) {
        if (!queue.length) throw new Error('Unexpected PID probe')
        const reply = queue.shift()
        if (reply instanceof Error) throw reply
        expect(args).toEqual(['shell', 'pidof com.islemind.app 2>&1; echo status=$?'])
        return reply
      }
      if (args[2] === 'start') {
        host.context.newSession = nextSession
        vm.runInContext('session = newSession', host.context)
      }
    }
    host.context.command = async name => {
      if (name === 'release-boot') return
      if (name === 'inspect-boot') return { ready: true }
      throw new Error('Unexpected command: ' + name)
    }
    host.context.setTimeout = resolve => {
      if (queue.length > 1) return resolve()
      throw new Error('Missing process transition')
    }
    try { await host.context.interrupt(mechanism) } finally { expectReadOnly(host) }
    return receipt.interruptions
  }

  it.each([
    ['am-kill', '42 43', absent, '44 45'],
    ['force-stop', '42', '43\nstatus=0', '43'],
    ['sigkill', '42', absent, '43'],
  ])('confirms all old PIDs left and a new session started after %s', async (mechanism, beforePid, stopped, afterPid) => {
    const result = await restart([beforePid + '\r\r\nstatus=0\r\n', stopped, afterPid + '\nstatus=0'], mechanism)
    expect(result).toEqual([expect.objectContaining({ mechanism, beforePid, afterPid, originalPidGone: true,
      beforeSession: 'current', afterSession: 'new' })])
  })

  it.each([
    ['old set unchanged', '42 43\nstatus=0'],
    ['one old process remaining', '43 95\nstatus=0'],
    ['transport failure', new Error('device offline')],
    ['query timeout', new Error('timed out')],
    ['no exit status', ''],
    ['no PIDs on success', 'status=0'],
    ['diagnostic on no match', 'pidof: unavailable\nstatus=1'],
    ['missing remote command', 'status=127'],
    ['invalid PID', '0\nstatus=0'],
    ['out-of-range PID', '99999999999999999\nstatus=0'],
  ])('cannot report death with %s', async (_, stopped) => {
    await expect(restart(['42 43\nstatus=0', stopped, '94\nstatus=0'])).rejects.toThrow()
  })

  it('can observe a partial stop before all old PIDs exit', async () => {
    const result = await restart(['42 43\nstatus=0', '43\nstatus=0', absent, '94\nstatus=0'])
    expect(result[0]).toMatchObject({ beforePid: '42 43', afterPid: '94' })
  })

  it.each([absent, '42\nstatus=0', '94 43\nstatus=0', new Error('device offline')])(
    'requires a live replacement even if JS reported a fresh session: %s', async after => {
      await expect(restart(['42 43\nstatus=0', absent, after])).rejects.toThrow()
    })

  it('rejects ambiguous SIGKILL targets and a reused JS session', async () => {
    await expect(restart([absent])).rejects.toThrow(/running app PID/)
    await expect(restart(['42 43\nstatus=0'], 'sigkill')).rejects.toThrow(/exactly one/)
    await expect(restart(['42\nstatus=0', absent, '94\nstatus=0'], 'am-kill', 'current')).rejects.toThrow(/transition/)
  })
})

function chatInterruptionFixture(provider, id, conversationId, responseMessageId, prompt) {
  const { createAssistantRuntime, createSqliteAssistantRunPersistence } = require('../src/modules/assistant-runtime')
  const prefix = vm.runInContext('networkPrefix', runEntry({ args: [], entry: false }).context)
  const store = createSqliteAssistantRunPersistence(provider)
  const ready = Promise.withResolvers()
  const runtime = () => createAssistantRuntime({ persistence: store, clock: { now: Date.now }, ids: { next: () => id },
    providerGateway: { describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: prefix }
      if (prompt === 'E4_HOLD') await new Promise(() => {})
    } } })
  const execution = runtime().execute({ runId: id, responseMessageId,
    request: { schema: require('../src/core').CHAT_REQUEST_SCHEMA, conversationId, providerId: 'e4-provider', model: 'e4-model',
      messages: [{ id: 'user', role: 'user', text: prompt }], generationParameterSources: {} },
    context: { schema: 'islemind.context-snapshot.v1', id: 'context', createdAt: Date.now(),
      conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] },
    onPersisted({ journalEntry }) { if (journalEntry.data?.eventType === 'text-delta') ready.resolve() },
  })
  const read = async message => ({ conversation: { id: conversationId, messages: [message] },
    messages: [{ id: responseMessageId, ordinal: 1, messageJson: JSON.stringify(message) }],
    runs: [{ run: await store.get(id), journal: await store.list(id) }] })
  return { prefix, execution, ready, runtime, read }
}

describe('production Chat process interruption', () => {
  const id = 'e4-production-chat', conversationId = 'e4-conversation', responseMessageId = 'e4-reply'
  const { native, provider } = require('./native-lifecycle-sqlite-fixture').lifecycleSqliteFixture()
  afterAll(() => native.close())
  let snapshots
  beforeAll(async () => {
    const { prefix, execution, ready, runtime, read } = chatInterruptionFixture(provider, id, conversationId, responseMessageId, 'E4_HOLD')
    await Promise.race([ready.promise, execution.then(result => { throw new Error(JSON.stringify(result)) })])
    const reply = { id: responseMessageId, role: 'assistant', status: 'streaming', content: prefix, responseText: prefix }
    const before = await read({ ...reply, responseLifecycle: { stage: 'generating', history: [{ stage: 'generating' }] } })
    const recovered = await runtime().recoverInterruptedRuns()
    expect(recovered.ok).toBe(true)
    const traceId = `harness-pause-v1:${id}:${recovered.value[0].journalSequence}`
    const after = await read({ ...reply, responseLifecycle: { stage: 'paused', history: [{ stage: 'paused', traceId }] } })
    snapshots = { before, after, requests: [{ mode: 'hold' }] }
  })

  async function collect(change = () => {}) {
    const host = runEntry({ args: [], entry: false })
    const { receipt, parse } = vm.runInContext('({ receipt, parse: JSON.parse })', host.context)
    const evidence = parse(JSON.stringify(snapshots))
    receipt.requests.push({ mode: 'earlier-scenario' })
    change(evidence)
    host.context.terminalChatRecovery = async () => {}
    let interrupted = false, reads = 0
    host.context.command = async (name, args) => {
      if (name === 'release-boot') return
      if (name === 'inspect-boot') return { ready: true }
      if (name === 'setup-chat') return { conversationId, title: 'E4' }
      if (name === 'inspect-chat' && args.id === conversationId) {
        if (interrupted) return evidence.after
        if (++reads === 1) return { ...evidence.before, messages: [] } // SQLite projection lags the run.
        return evidence.before
      }
      throw new Error('Unexpected command: ' + name)
    }
    host.context.capture = () => {}
    host.context.device = args => {
      if (args[2] === 'tap') receipt.requests.push(...evidence.requests)
      return '<node text="E4"/><node resource-id="message-input" enabled="true" focused="true" text="E4_HOLD"/>'
        + '<node resource-id="send-button" enabled="true" bounds="[0,0][10,10]"/>'
    }
    host.context.until = async (work, description) => {
      const found = await work() || await work()
      if (!found) throw new Error('Timed out: ' + description)
      return found
    }
    host.context.interrupt = async mechanism => {
      expect(mechanism).toBe('force-stop')
      interrupted = true
      if (evidence.replay) receipt.requests.push({ mode: 'hold' })
    }
    try { await host.context.productionChat() } finally { expectReadOnly(host) }
    return { reads, interrupted, failures: receipt.checks.filter(check => check.outcome === 'fail').map(check => check.name) }
  }

  it('waits for the message checkpoint and accepts the real Harness process_restart pause', async () => {
    expect(await collect()).toEqual({ reads: 2, interrupted: true, failures: [] })
  })

  it.each([
    ['missing message row', e => { e.before.messages = [] }],
    ['different request', e => { e.before.runs[0].run.lifecycleCheckpoint.request.messages[0].text = 'other' }],
    ['missing provider checkpoint', e => { delete e.before.runs[0].run.lifecycleCheckpoint }],
    ['foreign reply in run.created', e => { e.before.runs[0].journal[0].data.responseMessageId = 'other' }],
    ['missing journal text', e => { e.before.runs[0].journal.at(-1).data.text = '' }],
    ['wrong conversation', e => { e.before.conversation.id = 'other' }],
    ['lost request', e => { e.requests = [] }],
    ['closed request', e => { e.requests[0].closedAt = 'closed' }],
    ['duplicate request', e => { e.requests.push({ mode: 'hold' }) }],
  ])('does not force-stop without an acknowledged prefix: %s', async (_, change) => {
    await expect(collect(change)).rejects.toThrow(/Timed out: provider prefix|one open Chat provider request/)
  })

  it.each([
    ['failed run with a different completed same-text reply and no persisted message', ({ after }) => {
      Object.assign(after.runs[0].run, { status: 'failed', failure: { code: 'interrupted' } })
      Object.assign(after.conversation.messages[0], { id: 'other', status: 'done' })
      after.messages = []
    }],
    ['unrelated run', e => { e.after.runs[0].run.id = 'other' }],
    ['duplicate run', e => { e.after.runs.push(e.after.runs[0]) }],
    ['spurious result', e => { e.after.runs[0].run.result = { outputText: 'done' } }],
    ['missing checkpoint', e => { delete e.after.runs[0].run.checkpoint }],
    ['rewritten journal', e => { e.after.runs[0].journal[0].occurredAt++ }],
    ['second pause', e => { e.after.runs[0].journal.push(e.after.runs[0].journal.at(-1)) }],
    ['unrelated pause', e => { e.after.runs[0].journal.at(-1).data.reason = 'budget_exhausted' }],
    ['different same-text reply', e => { e.after.conversation.messages[0].id = 'other' }],
    ['wrong SQLite row', e => { e.after.messages[0].id = 'other' }],
    ['wrong persisted message', e => {
      const row = e.after.messages[0]
      row.messageJson = JSON.stringify({ ...JSON.parse(row.messageJson), id: 'other' })
    }],
    ['unflushed pause', e => { e.after.messages = e.before.messages }],
    ['duplicate persisted message', e => { e.after.messages.push(e.after.messages[0]) }],
    ['truncated response', e => { e.after.conversation.messages[0].responseText = 'short' }],
    ['unrelated pause trace', e => { e.after.conversation.messages[0].responseLifecycle.history[0].traceId = 'other' }],
    ['provider replay', e => { e.replay = true }],
  ])('does not certify an invalid restart: %s', async (_, change) => {
    expect((await collect(change)).failures.length).toBeGreaterThan(0)
  })
})

describe('terminal Chat projection interruption', () => {
  const conversationId = 'e4-gap', responseMessageId = 'e4-gap-assistant', id = 'e4-complete'
  const { native, provider } = require('./native-lifecycle-sqlite-fixture').lifecycleSqliteFixture()
  afterAll(() => native.close())
  let fixture
  beforeAll(async () => {
    const { prefix, execution, runtime, read } = chatInterruptionFixture(provider, id, conversationId, responseMessageId, 'E4_COMPLETE')
    const result = await execution
    expect(result.ok).toBe(true)
    const placeholder = { id: responseMessageId, role: 'assistant', status: 'streaming', content: '', responseLifecycle: { stage: 'preparing' } }
    const gap = { conversationId, responseMessageId, result, snapshot: await read(placeholder) }
    expect(await runtime().recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
    const after = await read({ ...placeholder, status: 'done', content: prefix, responseText: prefix,
      completedAt: result.value.completedAt, responseLifecycle: { stage: 'completed' } })
    fixture = { gap, after, requests: [{ mode: 'complete' }] }
  })

  async function collect(change = () => {}) {
    const host = runEntry({ args: [], entry: false })
    const { receipt, parse } = vm.runInContext('({ receipt, parse: JSON.parse })', host.context)
    const evidence = parse(JSON.stringify(fixture))
    change(evidence)
    receipt.requests.push({ mode: 'hold' })
    let reads = 0
    host.context.command = async (name, args) => {
      if (name === 'terminal-gap') {
        receipt.requests.push(...evidence.requests)
        return evidence.gap
      }
      if (name !== 'inspect-chat' || args.id !== conversationId) throw new Error('Unexpected command: ' + name)
      if (++reads === 1 && evidence.lag) return { ...evidence.after, messages: evidence.gap.snapshot.messages }
      return evidence.after
    }
    host.context.device = args => expect(args).toContain('islemind://chat/' + conversationId)
    host.context.capture = () => {}
    host.context.interrupt = jest.fn(async mechanism => {
      expect(mechanism).toBe('sigkill')
      if (evidence.replay) receipt.requests.push({ mode: 'complete' })
    })
    host.context.until = async work => {
      const result = await work() || await work()
      if (!result) throw new Error('Missing reconstructed reply')
      return result
    }
    try { await host.context.terminalChatRecovery() } finally {
      if (!reads) expect(host.context.interrupt).not.toHaveBeenCalled()
      expectReadOnly(host)
    }
    return { reads, interruptions: host.context.interrupt.mock.calls.length,
      failures: receipt.checks.filter(check => check.outcome === 'fail').map(check => check.name) }
  }

  it('waits for the durable reply after the conversation has already updated', async () => {
    expect(await collect(e => { e.lag = true })).toEqual({ reads: 2, interruptions: 1, failures: [] })
  })

  it.each([
    ['reply already visible', e => { e.gap.snapshot.conversation = e.after.conversation }],
    ['reply already persisted', e => { e.gap.snapshot.messages = e.after.messages }],
    ['no placeholder', e => { e.gap.snapshot.messages = [] }],
    ['different successful run', e => { e.gap.result.value.id = 'other' }],
    ['wrong run status', e => { e.gap.snapshot.runs[0].run.status = 'running' }],
    ['missing terminal event', e => { e.gap.snapshot.runs[0].journal.pop() }],
    ['wrong output length', e => { e.gap.snapshot.runs[0].journal.at(-1).data.outputLength-- }],
    ['missing request', e => { e.requests = [] }],
    ['duplicated request', e => { e.requests.push({ mode: 'complete' }) }],
  ])('requires a real projection gap before killing the app: %s', async (_, change) => {
    await expect(collect(change)).rejects.toThrow(/precondition/)
  })

  it.each([
    ['outdated response text', e => { e.after.conversation.messages[0].responseText = '' }],
    ['different SQLite message identity', e => {
      const row = e.after.messages[0]
      row.messageJson = JSON.stringify({ ...JSON.parse(row.messageJson), id: 'other' })
    }],
    ['duplicate projection', e => { e.after.messages.push(e.after.messages[0]) }],
    ['unrelated completion time', e => { e.after.conversation.messages[0].completedAt++ }],
  ])('does not acknowledge invalid reconstruction: %s', async (_, change) => {
    await expect(collect(change)).rejects.toThrow('Missing reconstructed reply')
  })

  it.each([
    ['missing successful run', e => { e.after.runs = [] }],
    ['rewritten terminal event', e => { e.after.runs[0].journal.at(-1).occurredAt++ }],
    ['provider replay', e => { e.replay = true }],
  ])('rejects a matching message with %s', async (_, change) => {
    expect((await collect(change)).failures.length).toBeGreaterThan(0)
  })
})

describe('background process interruption', () => {
  const id = 'e4-background'
  const { native, provider } = require('./native-lifecycle-sqlite-fixture').lifecycleSqliteFixture()
  afterAll(() => native.close())
  let activity
  beforeAll(async () => {
    const { createAssistantRuntime, createSqliteAssistantRunPersistence } = require('../src/modules/assistant-runtime')
    const store = createSqliteAssistantRunPersistence(provider)
    const runtime = (persistence = store) => createAssistantRuntime({ persistence, ids: { next: () => id }, clock: { now: Date.now },
      providerGateway: { describe: () => undefined, async *stream() { throw new Error('Unexpected provider') } } })
    const output = vm.runInContext('expectedOutput', runEntry({ args: [], entry: false }).context)
    const read = async () => ({ runs: [{ run: await store.get(id), journal: await store.list(id) }],
      segments: native.prepare('SELECT runId, COUNT(*) AS count FROM assistant_run_checkpoint_segments GROUP BY runId').all() })
    const ready = Promise.withResolvers()
    const execution = runtime().executeActivity({ runId: id, kind: 'chat', conversationId: 'e4-runtime-fixture',
      context: { schema: 'islemind.context-snapshot.v1', id: 'context', createdAt: Date.now(),
        conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] },
      executor: { async execute({ checkpointTextDelta }) {
        for (let offset = 0; offset < output.length; offset += 37) await checkpointTextDelta(output.slice(offset, offset + 37))
        ready.resolve()
        return new Promise(() => {})
      } } })
    await Promise.race([ready.promise, execution.then(result => { throw new Error(JSON.stringify(result)) })])
    const before = await read()
    // Both new owners see the in-flight row before either can terminalize it.
    const pending = await store.listRecoverable()
    const recover = () => runtime({ ...store, listRecoverable: async () => pending }).recoverInterruptedRuns()
    const runResults = await Promise.all([recover(), recover()])
    const repeated = { runs: await runtime().recoverInterruptedRuns() }
    activity = { before, after: await read(), runResults, repeated }
  })

  async function collect(change = () => {}) {
    const host = runEntry({ args: [], entry: false })
    const receipt = vm.runInContext("session = 'current'; receipt", host.context)
    const active = { state: 'active', at: 123 }
    const background = { session: 'current', state: 'background' }
    receipt.lifecycle.push(background, { session: 'current', state: 'active' })
    const evidence = JSON.parse(JSON.stringify({
      start: { session: 'current', appState: 'active', lifecycle: [active], run: activity.before.runs[0].run },
      events: [background],
      before: { ...activity.before, session: 'current', appState: 'background', lifecycle: [active, { state: 'background', at: 124 }] },
      after: { ...activity.after, session: 'new' }, runResults: activity.runResults, repeated: activity.repeated,
    }))
    change(evidence)
    host.context.command = async (name, args) => {
      if (name === 'start-run' && args.id === id) return evidence.start
      if (name === 'inspect') return evidence.before
      if (name === 'recover') return { snapshot: evidence.after, runResults: evidence.runResults, repeated: evidence.repeated }
      throw new Error('Unexpected command: ' + name)
    }
    host.context.device = args => {
      expect(args).toEqual(['shell', 'input', 'keyevent', 'KEYCODE_HOME'])
      receipt.lifecycle.push(...evidence.events)
    }
    host.context.setTimeout = (resolve, ms) => {
      if (ms !== 10000) throw new Error('No new background event')
      if (evidence.resume) receipt.lifecycle.push({ session: 'current', state: 'active' })
      resolve()
    }
    host.context.interrupt = async mechanism => {
      expect(mechanism).toBe('am-kill')
      vm.runInContext("session = 'new'", host.context)
    }
    try { await host.context.backgroundInterruption() } finally { expectReadOnly(host) }
    return receipt.checks
  }

  it('accepts a fresh transition and one appended interruption after an earlier background event', async () => {
    expect(await collect()).toContainEqual(expect.objectContaining({ outcome: 'pass', name: expect.stringContaining('background am kill') }))
  })

  it.each([
    ['one racing recovery missed the activity', e => { e.runResults[1].value = [] }],
    ['subsequent recovery repeated work', e => { e.repeated.runs = e.runResults[0] }],
  ])('does not certify the run if %s', async (_, change) => {
    expect(await collect(change)).toContainEqual(expect.objectContaining({ outcome: 'fail' }))
  })

  it.each([
    ['only an old background event', e => { e.events = [] }],
    ['background event from another session', e => { e.events[0].session = 'old' }],
    ['already in background', e => { e.start.appState = 'background' }],
    ['app returned to foreground', e => { e.before.appState = 'active' }],
    ['app resumed during the grace period', e => { e.resume = true }],
    ['no native transition', e => { e.before.lifecycle.pop() }],
    ['different native history', e => { e.before.lifecycle[0].at++ }],
    ['different initial launch', e => { e.before.session = 'other' }],
    ['already terminal', e => { e.before.runs[0].run.status = 'failed' }],
    ['missing checkpoint segments', e => { e.before.segments = [] }],
    ['missing pre-kill activity', e => { e.before.runs = [] }],
    ['lost text in pre-kill journal', e => { e.before.runs[0].journal[2].data.text = '' }],
    ['foreign pre-kill event', e => { e.before.runs[0].journal[2].runId = 'other' }],
    ['old recovery snapshot', e => { e.after.session = 'current' }],
    ['missing recovery activity', e => { e.after.runs = [] }],
    ['rewritten journal', e => { e.after.runs[0].journal[2].occurredAt++ }],
    ['duplicate terminal event', e => { e.after.runs[0].journal.push(e.after.runs[0].journal.at(-1)) }],
    ['unrelated failure', e => { delete e.after.runs[0].journal.at(-1).data.recovery }],
    ['code point count instead of checkpoint output length', e => {
      e.after.runs[0].journal.at(-1).data.outputLength = Array.from(e.start.run.checkpoint.outputText).length
    }],
    ['lost stream events in terminal journal', e => { e.after.runs[0].journal.at(-1).data.streamEventCount-- }],
    ['success with interrupted failure', e => { e.after.runs[0].run.status = 'succeeded' }],
    ['spurious result', e => { e.after.runs[0].run.result = { outputText: 'done' } }],
    ['uncleared segments', e => { e.after.segments = e.before.segments }],
  ])('rejects unproven recovery: %s', async (_, change) => {
    await expect(collect(change)).rejects.toThrow()
  })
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

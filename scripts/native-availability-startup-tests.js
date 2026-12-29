const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { transformTypeScriptModule, parseTypeScriptModule } = require('./node-ts-support')
const { collectColdStartup, collectWarmStartup, validateColdObservation, validateWarmObservation } = require('./native-startup-measurement')
const { instrumentQualificationStartupActivity, instrumentQualificationStartupBootstrap, instrumentQualificationStartupFonts, instrumentQualificationStartupRoot, assertQualificationStartupReady,
  assertQualificationAppStateTransition, assertQualificationLifecycleLaunch, instrumentQualificationAdmittedStarts,
  assertQualificationLifecycleRead, assertQualificationScheduleStarts } = require('./native-availability-qualification')

const root = path.resolve(__dirname, '..')
const filename = path.join(root, 'scripts/native-availability-entry.tsx')
const entry = transformTypeScriptModule(fs.readFileSync(filename, 'utf8'), filename)

test('the isolated runtime tracks admitted and missing Agent starts before preparation, even without a journal', async () => {
  const file = path.join(root, 'src/bootstrap/agentTaskRuntime.ts')
  const source = fs.readFileSync(file, 'utf8')
  const staged = instrumentQualificationAdmittedStarts(source)
  assert.throws(() => instrumentQualificationAdmittedStarts(staged))
  assert.throws(() => instrumentQualificationAdmittedStarts(source.replace('async start(input:', 'async other(input:')), /start anchor/)
  assert.throws(() => instrumentQualificationAdmittedStarts(source.replace('}, scheduled?:', '}, other?:')), /start anchor/)
  const duplicate = source.replace(/^  async start.*$/m, '$&\n$&')
  assert.throws(() => instrumentQualificationAdmittedStarts(duplicate), /start anchor/)
  const code = new vm.Script(transformTypeScriptModule(staged, file))
  function launch(at = 1000, currentState = 'active', sourceAgent) {
    const exports = {}, imports = {
      'react-native': { AppState: { currentState } },
      '@/core': { throwIfAborted: signal => signal?.throwIfAborted() },
      '@/modules/knowledge': { createSqliteContextSnapshotRepository() {}, createContextSnapshotAssembler() {} },
      '@/platform/storage': { createExpoSqliteDatabaseProvider() {} },
      './agentDefinitionManagement': { agentDefinitionManagement: { async get(id) { if (id === sourceAgent?.id) return sourceAgent } } },
      '@/modules/assistant-runtime': { agentDefinitionDigest: agent => agent.digest },
      './conversationPersistence': { conversationPersistence: { async loadRecord(id) {
        assert.equal(id, 'local-qualification-source-absent-chat-test')
        return undefined
      } } },
      './applicationAssistantRuntime': { applicationAssistantRuntime: {} },
      './assistantExecutionHostRuntime': { assistantExecutionHost: {} },
    }
    code.runInNewContext({ exports, Date: { now: () => at }, require: name => imports[name] ?? {} })
    return exports
  }
  const { agentTaskRuntime, readStage9AdmittedStarts, readStage9MissingStarts } = launch()
  const input = { text: 'synthetic', agentId: 'local-qualification-admitted-agent-test' }
  await assert.rejects(agentTaskRuntime.start({ ...input, agentId: 'local-qualification-missing-test' }), /definition is unavailable/)
  assert.equal(readStage9AdmittedStarts(), 0)
  await assert.rejects(agentTaskRuntime.start(input, { signal: AbortSignal.abort() }), /abort/i)
  assert.equal(readStage9AdmittedStarts(), 1)
  await assert.rejects(agentTaskRuntime.start(input, {}), /definition is unavailable/)
  assert.equal(readStage9AdmittedStarts(), 2)
  assert.equal(launch().readStage9AdmittedStarts(), 0)
  const missing = ['local-qualification-missing-test', 'local-qualification-background-missing-test',
    'local-qualification-restart-missing-test', 'local-qualification-restart-missing-test']
  for (const agentId of [...missing.slice(1), 'another-agent']) {
    await assert.rejects(agentTaskRuntime.start({ ...input, agentId }), /definition is unavailable/)
  }
  assert.equal(readStage9AdmittedStarts(), 2)
  assert.equal(launch().readStage9MissingStarts().length, 0)

  // A missing definition rejects both manual and scheduled calls before a run exists.
  const task = { agentId: missing[2], conversationId: 'local-qualification-restart-absent-chat-test', text: 'Offline schedule qualification' }
  const plan = { id: 'plan', ...task, firstDueAt: 1000, agentRevision: 1, analysisOnly: true }
  const scheduled = { runId: 'scheduled-run-test', agentRevision: 1, analysisOnly: true }
  const restartSchedule = { plan, latest: { claim: { runId: scheduled.runId } } }
  async function attempt(at, options, currentState, overrides = {}) {
    const runtime = launch(at, currentState)
    await assert.rejects(runtime.agentTaskRuntime.start({ ...task, ...overrides }, options),
      overrides.background ? /cannot enable background/ : /definition is unavailable/)
    const receipt = JSON.stringify(runtime.readStage9MissingStarts())
    assert.doesNotMatch(receipt, /absent-chat-|Offline schedule qualification|other task|other conversation/)
    return () => assertQualificationScheduleStarts({ restartSchedule, missingAgentStarts: JSON.parse(receipt) }, [plan])
  }
  const rejections = []
  assert.doesNotThrow(await attempt(1000, { ...scheduled, onPreparationRejected: reason => rejections.push(reason) }))
  assert.deepEqual(rejections, ['agent-unavailable'])
  assert.throws(await attempt(1000, undefined), /start attempts/)
  assert.throws(await attempt(999, scheduled), /before.*due/)
  // Both kinds of rejection can leave the same failure and no Harness journal.
  for (const state of ['background', 'inactive', null]) {
    assert.throws(await attempt(1001, scheduled, state), /start attempts/)
  }
  for (const change of [{ background: true }, { conversationId: 'other conversation' }, { text: 'other task' }]) {
    assert.throws(await attempt(1001, scheduled, 'active', change), /start attempts/)
  }
  for (const change of [{ runId: 'different-run' }, { agentRevision: 2 }, { analysisOnly: false }]) {
    assert.throws(await attempt(1001, { ...scheduled, ...change }), /start attempts/)
  }
  assert.deepEqual(Array.from(readStage9MissingStarts(), attempt => attempt.agentId), missing)

  const agent = { id: 'local-qualification-source-agent-test', revision: 1, digest: 'a'.repeat(64) }
  const missingSource = { ...task, agentId: agent.id, conversationId: 'local-qualification-source-absent-chat-test' }
  const bound = { ...plan, ...missingSource, agentDefinitionDigest: agent.digest }
  const probe = launch(1000, 'active', agent)
  const rejected = []
  await assert.rejects(probe.agentTaskRuntime.start(missingSource, { ...scheduled, agentDefinitionDigest: agent.digest,
    onPreparationRejected: reason => rejected.push(reason) }), /Conversation is unavailable/)
  assert.deepEqual(rejected, ['conversation-unavailable'])
  const receipt = JSON.stringify(probe.readStage9MissingStarts())
  assert.doesNotMatch(receipt, /absent-chat-|Offline schedule qualification/)
  const evidence = { sourceSchedule: { ...restartSchedule, plan: bound }, missingAgentStarts: JSON.parse(receipt) }
  assertQualificationScheduleStarts(evidence, [bound])
  assert.throws(() => assertQualificationScheduleStarts(evidence, [{ ...bound, agentDefinitionDigest: 'b'.repeat(64) }]), /start attempts/)
  assert.equal(probe.readStage9AdmittedStarts(), 0)
})

function fixture(initialState = 'active', mode = 'app', startupPssRequested = false, restartScheduleLaunchId = '') {
  const writes = [], presentations = []
  let registeredRoot
  const listeners = []
  const timers = new Set(), stops = []
  const appState = { currentState: initialState, addEventListener(name, work) { listeners.push(work) } }
  const native = {
    packageName: 'com.islemind.stage9', mode, runId: 'synthetic-startup', processStartUptimeMs: 70,
    startupPssRequested, restartScheduleLaunchId, stops: 0,
    stopStartupSampling() { this.stops++ },
    armWarmStart(commandId) { return { commandId, pid: 42, armedAtMs: 110 } },
    stopWarmStart(commandId) { stops.push(commandId) },
    warmPresented(commandId) { return this.presented().then(value => ({ commandId, ...value })) },
    presented() {
      let resolve, reject
      const promise = new Promise((yes, no) => { resolve = yes; reject = no })
      presentations.push({ resolve, reject })
      return promise
    },
  }
  const imports = {
    react: { __esModule: true }, 'react/jsx-runtime': {},
    'react-native': { AppState: appState, NativeModules: { Stage9: native } },
    expo: { registerRootComponent(component) { registeredRoot = component } },
    'expo-file-system': {
      Paths: { document: 'synthetic://disposable-not-a-real-directory' },
      File: class {
        constructor(...parts) { this.uri = parts.join('/') }
        write(value) { writes.push({ uri: this.uri, value: JSON.parse(value) }) }
      },
    },
    '../src/i18n': { initI18n() {} },
    './native-lifecycle-evidence': { nativeLifecycleEvidence: async () => ({ runs: [] }) },
    '../src/store/settingsStore': { useSettingsStore: { getState: () => ({ settings: {
      autoUpdateCheckEnabled: false, lastPreferredModel: { schema: 'islemind.global-model-preference.v1',
        providerId: 'stage9-provider-0', model: 'fixture-preferred-model' },
    } }) } },
  }
  const context = vm.createContext({
    __DEV__: false, HermesInternal: {}, AbortController,
    setTimeout(fn, delay) { assert.equal(delay, 30000); timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    performance: { now: () => 12, memory: { usedJSHeapSize: 1024, totalJSHeapSize: 2048 } },
    require(name) {
      assert(Object.hasOwn(imports, name), `Unexpected qualification dependency: ${name}`)
      return imports[name]
    },
  })
  vm.runInContext(entry, context, { filename })
  return { context, imports, writes, presentations, native, stops, timers, registeredRoot,
    arm(sampleId = 'warm-sample') {
      context.input = { sampleId }
      return vm.runInContext("command('warm-start-arm', input)", context)
    },
    warmReceipts() { return writes.filter(item => item.uri.endsWith('/stage9-warm-start.json')).map(item => item.value) },
    transition(state) { appState.currentState = state; for (const work of listeners) work(state) },
    receipts() { return writes.filter(item => item.uri.endsWith('/stage9-result.json')).map(item => item.value) },
  }
}

const ready = { bootstrapReady: true, fontsReady: true, fontsLoaded: true, stage9Bootstrap: { initialErrors: 0 } }
const rendered = { clock: 'android-uptime', pid: 42, startupInterrupted: false, uptimeMs: 100, activityElapsedMs: 20, processElapsedMs: 30 }
async function flush() { await Promise.resolve(); await Promise.resolve() }

const firstPoint = { clock: 'android-uptime', atMs: 85, bytes: 4096 }
const sampled = { ...rendered, memorySampleIntervalMs: 100, memorySamples: [firstPoint] }
const resumed = { ...sampled, uptimeMs: 180, activityElapsedMs: 100, processElapsedMs: 110, resumeUptimeMs: 155,
  memorySamples: [{ ...firstPoint, atMs: 160 }] }

const historyInput = { fixtureId: 'c'.repeat(32), expectedMessages: 3 }
const historyFile = path.join(root, 'scripts/native-history-fixture.ts')
const historyCode = transformTypeScriptModule(fs.readFileSync(historyFile, 'utf8'), historyFile)
function historyFixture(mode, data = { rows: [], selected: null, reads: 0 }) {
  const f = fixture('active', mode), history = {}
  new Function('require', 'exports', historyCode)(name => {
    assert.equal(name, '../src/modules/conversations')
    return { sameConversationReplacementSnapshot: (a, b) => JSON.stringify(a) === JSON.stringify(b) }
  }, history)
  f.imports['./native-history-fixture'] = history
  f.imports['../src/bootstrap/conversationPersistence'] = { conversationPersistence: {
    async loadReplacementSnapshot() { data.reads++; return data.rows },
    async compareAndReplaceSnapshot(target, expected, check) {
      if (!expected.some(row => JSON.stringify(row) === JSON.stringify(data.rows))) return false
      await check()
      data.rows = target
      return true
    },
  } }
  f.imports['../src/bootstrap/conversationStorePersistence'] = { conversationStorePersistence: {
    async readActiveSelection() { data.reads++; return data.selected },
    async writeActiveSelection(id) { data.selected = id },
  } }
  f.context.historyInput = historyInput
  f.history = action => {
    f.context.action = 'history-fixture-' + action
    return vm.runInContext('command(action, historyInput)', f.context)
  }
  if (mode === 'bench') vm.runInContext('ui = () => {}', f.context)
  return { ...f, data }
}

function bootstrapReady(f, chat, initialErrors = 0) {
  const file = path.join(root, 'src/hooks/useBootstrap.ts')
  const source = instrumentQualificationStartupBootstrap(fs.readFileSync(file, 'utf8'))
  const start = 'await recoverStartupRuntimeState()'
  const completion = source.slice(source.indexOf(start) + start.length, source.indexOf("void safeBootstrap(st('bootstrap.stagedApkCleanup')"))
  assert.match(completion, /__stage9BootstrapReady/)
  const code = transformTypeScriptModule(`function complete() { ${completion} } complete()`, file)
  let boot = { ready: false, errorCount: 0 }
  new Function('globalThis', 'initialErrors', 'useChatStore', 'setState', 'mounted', 'recoveryController', code)(
    f.context, initialErrors, { getState: () => chat }, update => { boot = update(boot) }, true, new AbortController())
  return boot
}

async function hydratedHistory() {
  const bench = historyFixture('bench')
  const seeded = await bench.history('seed')
  assert.equal(seeded.state, 'seeded')
  const app = historyFixture('app', bench.data), [record] = app.data.rows
  app.native.startupPssRequested = true
  app.data.selected = record.id
  app.data.reads = 0
  const chat = { currentId: record.id, hasLoadedHistoryPage: true, historyRows: [{ id: record.id }],
    draftConversationIds: new Set(), conversations: [structuredClone(record)] }
  app.imports['../src/store/chatStore'] = { useChatStore: { getState: () => chat } }
  const boot = bootstrapReady(app, chat)
  const dispose = app.context.__stage9AppReady({ ...ready, stage9Bootstrap: boot.stage9Bootstrap })
  app.presentations.shift().resolve(sampled)
  await flush()
  return { app, bench, chat, dispose, boot }
}

test('offline history is captured at bootstrap, verified outside presentation, and removed only in bench', async () => {
  const { app, bench, chat } = await hydratedHistory()
  assert.equal(app.data.reads, 0)
  assert.doesNotMatch(JSON.stringify(app.receipts()), /Offline sample|stage9-history|conversations/)
  // A late bootstrap notification cannot replace the original projection.
  bootstrapReady(app, { ...chat, conversations: [{ ...chat.conversations[0], messages: [] }] })
  const receipt = await app.history('inspect')
  assert.equal(receipt.state, 'verified')
  assert.equal(receipt.nativeQualified, false)
  assert.equal(receipt.historyMessages, 3)
  assert.equal(receipt.activeMessages, 3)
  assert.equal(receipt.historyRows, 1)
  assert.equal(receipt.startupReference.runId, app.native.runId)
  assert.equal(receipt.startupReference.pid, rendered.pid)
  assert.equal(receipt.startupReference.uptimeMs, rendered.uptimeMs)
  assert.doesNotMatch(JSON.stringify(receipt), /Offline sample|content|conversations/)
  await assert.rejects(app.history('remove'), /offline bench/)
  assert.equal((await bench.history('remove')).state, 'removed')
  assert.equal(bench.data.rows.length, 0)
  assert.equal(bench.data.selected, null)
})

test('late chat selection or a replacement root cannot supply a missing startup workload', async () => {
  const { app, chat, dispose, boot } = await hydratedHistory()
  const other = await warmFixture()
  bootstrapReady(other, chat)
  await assert.rejects(vm.runInContext("command('history-fixture-inspect', {})", other.context), /did not hydrate/)
  dispose()
  app.context.__stage9AppReady({ ...ready, stage9Bootstrap: boot.stage9Bootstrap })
  await assert.rejects(app.history('inspect'), /did not hydrate/)
  assert.equal(app.data.reads, 0)
})

test('cold history inspection rejects lost live content despite an unchanged persisted fixture', async () => {
  const { app, chat } = await hydratedHistory()
  const initial = app.receipts()[0], messages = chat.conversations[0].messages
  const host = coldHost(initial, { history: historyInput, command: measurementCommand(app) })
  messages[1].content = ''
  await assert.rejects(host.collect(), /history fixture changed/)
  assert.equal(host.raw.at(-1).history, undefined)
  assert(app.data.rows[0].messages[1].content.length > 0)
  messages.length = 0
  await assert.rejects(app.history('inspect'), /lost its active history/)
  assert.deepEqual(app.receipts(), [initial])
})

test('history requires an idle foreground offline launch with the right mode before storage access', async () => {
  const f = historyFixture('bench')
  await assert.rejects(f.history('inspect'), /ready foreground/)
  for (const change of [{ mode: 'app' }, { packageName: 'com.islemind.stage9.network' }, { runId: 'manual' }]) {
    const previous = { ...f.native }
    Object.assign(f.native, change)
    await assert.rejects(f.history('seed'), /offline bench|unique idle/)
    Object.assign(f.native, previous)
  }
  f.transition('background')
  await assert.rejects(f.history('seed'), /offline bench/)
  f.transition('active')
  f.context.__DEV__ = true
  await assert.rejects(f.history('seed'), /offline bench/)
  f.context.__DEV__ = false
  f.context.HermesInternal = undefined
  await assert.rejects(f.history('seed'), /offline bench/)
  assert.equal(f.data.reads, 0)
  const { app } = await hydratedHistory()
  await app.arm()
  await assert.rejects(app.history('inspect'), /warm start measurement/)
  assert.equal(app.data.reads, 0)
})

test('interruption, launch change and concurrent sampling invalidate or refuse history work', async () => {
  const { app } = await hydratedHistory()
  const pending = app.history('inspect')
  const overlap = app.arm()
  app.transition('background'); app.transition('active')
  await assert.rejects(overlap, /history command/)
  await assert.rejects(pending, /same foreground/)
  const second = app.history('inspect')
  app.native.runId = 'different-launch'
  await assert.rejects(second, /same foreground/)
})

async function warmFixture(initialState = 'active') {
  const f = fixture(initialState)
  if (initialState !== 'active') f.transition('active')
  f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
  f.dispose = f.context.__stage9AppReady(ready)
  f.presentations.shift().resolve(rendered)
  await flush()
  return f
}

test('the actual warm arm and presentation replies feed two successive host measurements, without reusing startup', async () => {
  const f = await warmFixture(null)
  const cold = f.receipts()[0]
  for (let index = 0; index < 2; index++) {
    let arm
    const summary = await collectWarmStartup({
      status: { runId: f.native.runId, state: 'ready', dev: false, hermes: true, package: f.native.packageName,
        mode: f.native.mode, processStartUptimeMs: f.native.processStartUptimeMs },
      shell(cmd) {
        if (cmd === 'run-as com.islemind.stage9 pwd') return '/data/user/0/com.islemind.stage9'
        if (cmd === 'pidof com.islemind.stage9') return '42'
        if (cmd === "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'") return 'topResumedActivity=ActivityRecord{123 u0 com.islemind.stage9/.MainActivity t1}'
        throw new Error('Unexpected warm command ' + cmd)
      },
      async command(name, args) {
        assert.equal(name, 'warm-start-arm')
        arm = JSON.parse(JSON.stringify(await f.arm(args.sampleId)))
        return arm
      },
      record() {},
      prompt() {
        assert.equal(f.presentations.length, 0)
        f.transition('background')
        assert.equal(f.presentations.length, 0)
        f.transition('active')
      },
      async waitForWarmStartup() {
        f.presentations.shift().resolve(resumed)
        await flush()
        return f.warmReceipts().at(-1)
      },
    })
    assert.equal(summary.nativeQualified, false)
    assert.equal(summary.sample.start.atMs, 155)
    assert.equal(summary.latencyMs, 25)
    assert.equal(summary.firstSampleDelayMs, 5)
    assert.equal(f.stops[index], arm.commandId)
    assert.equal(f.timers.size, 0)
    assert.equal(f.warmReceipts().length, index + 1)
    assert.deepEqual(f.receipts(), [cold])
  }
})

test('warm start rejects unready, network, stale and interrupted arming without leaving an observer', async () => {
  await assert.rejects(fixture().arm(), /ready foreground/)
  const network = await warmFixture()
  network.native.packageName += '.network'
  await assert.rejects(network.arm(), /offline app/)
  for (const invalid of [{ commandId: 'old' }, { pid: 41 }, { armedAtMs: 99 }]) {
    const f = await warmFixture()
    const arm = f.native.armWarmStart
    f.native.armWarmStart = key => ({ ...arm(key), ...invalid })
    await assert.rejects(f.arm(), /during preparation/)
    assert.equal(f.timers.size, 0)
    assert.equal(f.stops.length, 1)
  }
  const f = await warmFixture()
  const arming = f.arm()
  f.transition('background'); f.transition('active')
  await assert.rejects(arming, /during preparation/)
  assert.equal(f.stops.length, 1)
  assert.equal(f.timers.size, 0)
  assert.equal(f.presentations.length, 0)
})

test('a stuck native arm expires and a failed presentation cannot leak into another command', async () => {
  const f = await warmFixture()
  const arm = f.native.armWarmStart
  f.native.armWarmStart = () => new Promise(() => {})
  const pending = f.arm()
  ;[...f.timers][0]()
  await assert.rejects(pending, /arm timed out/)
  assert.equal(f.timers.size, 0)
  assert.equal(f.stops.length, 1)
  f.native.armWarmStart = arm
  const next = await f.arm()
  f.transition('background'); f.transition('active')
  f.presentations.shift().reject(new Error('lost window'))
  await flush()
  assert.equal(f.warmReceipts()[0].commandId, next.commandId)
  assert.match(f.warmReceipts()[0].error, /lost window/)
  assert.equal(f.timers.size, 0)
  assert.equal(f.stops.length, 2)
})

test('one fresh active after background is required; interruption, timeout or unmount cannot settle the next warm attempt', async () => {
  for (const action of ['active', 'background twice', 'timeout', 'unmount', 'second resume']) {
    const f = await warmFixture()
    const first = await f.arm()
    await assert.rejects(f.arm('busy'), /already active/)
    if (action === 'active') f.transition('active')
    else if (action === 'background twice') { f.transition('background'); f.transition('background'); f.transition('active') }
    else {
      f.transition('background'); f.transition('active')
      if (action === 'timeout') [...f.timers][0]()
      if (action === 'unmount') f.dispose()
      if (action === 'second resume') { f.transition('background'); f.transition('active') }
    }
    assert.match(f.warmReceipts()[0].error, /Expected|timed out|lost/)
    assert.deepEqual(f.stops, [first.commandId])
    assert.equal(f.timers.size, 0)
    if (action === 'unmount') {
      f.presentations.shift().resolve(resumed)
      await flush()
      await assert.rejects(f.arm(), /ready foreground/)
      assert.equal(f.warmReceipts().length, 1)
      continue
    }
    const second = await f.arm()
    assert.notEqual(first.commandId, second.commandId)
    f.presentations.shift()?.resolve(resumed)
    await flush()
    assert.equal(f.warmReceipts().length, 1)
    assert.equal(f.stops.length, 1)
    f.transition('background'); f.transition('active')
    f.presentations.shift().resolve(resumed)
    await flush()
    assert.equal(f.warmReceipts()[1].presented.commandId, second.commandId)
    assert.deepEqual(f.stops, [first.commandId, second.commandId])
  }
})

test('warm presentation rejects changed root timing, process, unavailable or out-of-window memory', async () => {
  for (const change of [{ commandId: 'other' }, { pid: 43 }, { clock: 'wall' }, { processElapsedMs: 109 },
    { activityElapsedMs: 10 }, { resumeUptimeMs: 109 }, { resumeUptimeMs: 181 }, { memorySamples: [] },
    { resumeUptimeMs: 180, memorySamples: [{ ...firstPoint, atMs: 180 }] },
    { memorySamples: [firstPoint] }, { memorySampleIntervalMs: 0 },
    { uptimeMs: 30110, activityElapsedMs: 30030, processElapsedMs: 30040 }]) {
    const f = await warmFixture()
    await f.arm()
    f.transition('background'); f.transition('active')
    f.presentations.shift().resolve({ ...resumed, ...change })
    await flush()
    assert.match(f.warmReceipts()[0].error, /Invalid|different|Missing/)
    assert.equal(f.warmReceipts()[0].presented, undefined)
    assert.equal(f.stops.length, 1)
    assert.equal(f.timers.size, 0)
  }
})
async function coldReceipt(reply = sampled, requested = true) {
  const f = fixture('active', 'app', requested)
  f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
  f.context.__stage9AppReady(ready)
  f.presentations[0].resolve(reply)
  await flush()
  assert.equal(f.native.stops, Number(requested))
  return f.receipts()[0]
}

function coldHost(receipt, options = {}) {
  const commands = [], raw = []
  const collect = () => collectColdStartup({ runId: 'synthetic-startup', history: options.history, usage: options.usage, command: options.command,
    shell(cmd) {
      commands.push(cmd)
      switch (cmd) {
        case 'run-as com.islemind.stage9 pwd': return '/data/user/0/com.islemind.stage9'
        case 'pidof com.islemind.stage9 2>&1; echo status=$?': return options.before ?? 'status=1'
        case 'am start -W -n com.islemind.stage9/.MainActivity --es stage9Mode app --es stage9RunId synthetic-startup --es stage9StartupPss 1': return options.launch ?? 'Status: ok'
        case 'pidof com.islemind.stage9': return options.pid ?? '42'
        case "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'": return options.resumed ?? 'mResumedActivity: ActivityRecord{123 u0 com.islemind.stage9/.MainActivity t1}'
        default: throw new Error('Unexpected device command: ' + cmd)
      }
    },
    async waitForStartup(id) { assert.equal(id, 'synthetic-startup'); return receipt },
    record(value) { raw.push(value) },
  })
  return { commands, raw, collect }
}

// Run just the host command envelope against the actual entry in memory. No
// collector startup, device, filesystem access or Android process is involved.
function measurementCommand(app) {
  const source = fs.readFileSync(path.join(root, 'scripts/collect-native-availability-evidence.js'), 'utf8')
  const envelope = source.slice(source.indexOf('async function command('), source.indexOf('function send('))
  let pending, sequence = 0
  const command = new Function('assert', 'crypto', 'runId', 'write', 'read', 'until', 'return ' + envelope)(
    assert, { randomUUID: () => 'command-' + ++sequence }, app.native.runId,
    (file, payload) => {
      assert.equal(file, 'stage9-command.json')
      app.context.request = JSON.parse(payload)
      assert.equal(app.context.request.runId, app.native.runId)
      pending = vm.runInContext('replyToCommand(request)', app.context)
    },
    file => app.writes.findLast(item => item.uri.endsWith('/' + file))?.value,
    async read => { await pending; return read() },
  )
  return command
}

function warmHistoryHost(app, options = {}) {
  const raw = [], command = measurementCommand(app)
  const collect = () => collectWarmStartup({ history: historyInput, usage: options.usage, command,
    status: { state: 'ready', mode: 'app', hermes: true, dev: false, runId: app.native.runId,
      processStartUptimeMs: app.native.processStartUptimeMs, package: app.native.packageName },
    shell(text) {
      if (text === 'run-as com.islemind.stage9 pwd') return '/data/user/0/com.islemind.stage9'
      if (text === 'pidof com.islemind.stage9') return '42'
      if (text === "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'") return 'topResumedActivity=ActivityRecord{123 u0 com.islemind.stage9/.MainActivity t1}'
      throw new Error('Unexpected warm command ' + text)
    },
    record(value) { raw.push(value) },
    prompt() { app.transition('background'); options.onHidden?.(); app.transition('active') },
    async waitForWarmStartup() {
      app.presentations.shift().resolve(resumed)
      await flush()
      return { ...app.warmReceipts().at(-1), ...options.reply }
    },
  })
  return { collect, raw }
}

test('cold and warm measurements use only checked history, retaining the original startup receipt for Usage', async () => {
  const { app } = await hydratedHistory()
  const initial = app.receipts()[0]
  const cold = coldHost(initial, { history: historyInput, command: measurementCommand(app) })
  const first = await cold.collect()
  assert.equal(first.latencyMs, 30)
  const warm = warmHistoryHost(app)
  const second = await warm.collect()
  assert.equal(second.latencyMs, 25)
  for (const [host, result] of [[cold, first], [warm, second]]) {
    assert.equal(result.nativeQualified, false)
    assert.deepEqual(result.sample.workload, { historyMessages: 3 })
    assert.equal(host.raw.at(-1).history.startupReference.uptimeMs, initial.value.uptimeMs)
    assert.doesNotMatch(JSON.stringify(host.raw), /Offline sample|messages\":|conversations/)
  }
  assert.deepEqual(app.receipts(), [initial])
})

const usageInput = { fixtureId: '7'.repeat(32), expectedRecords: 101 }
async function startupWithUsage() {
  const file = path.join(root, 'scripts/native-usage-fixture.ts'), helpers = {}
  new Function('exports', transformTypeScriptModule(fs.readFileSync(file, 'utf8'), file))(helpers)
  let snapshot = { schema: 'islemind.usage-portable-snapshot.v2', legacyConversationUsageImported: false,
    records: [], dailyRollups: [], pricingEntries: [] }
  const { seededAt } = await helpers.changeUsageFixture({ load: async () => snapshot, replace: async next => { snapshot = next } },
    'seed', usageInput, new AbortController().signal)
  const { app } = await hydratedHistory()
  app.imports['./native-usage-fixture'] = helpers
  app.imports['../src/bootstrap/usageStatisticsRuntime'] = { usagePortableSnapshotRepository: {
    async load() { assert.equal(app.presentations.length, 0); return snapshot }, replace: assert.fail,
  } }
  return { app, snapshot, usage: { ...usageInput, seededAt } }
}

test('cold and warm read the same retained Usage rows outside the native interval, preserving root and history evidence', async () => {
  const { app, usage } = await startupWithUsage(), initial = app.receipts()[0]
  const cold = coldHost(initial, { usage, history: historyInput, command: measurementCommand(app) })
  const warm = warmHistoryHost(app, { usage })
  for (const host of [cold, warm]) {
    const result = await host.collect()
    assert.equal(result.nativeQualified, false)
    assert.deepEqual(result.sample.workload, { historyMessages: 3, usageRecords: 101 })
    const raw = host.raw.at(-1)
    assert.deepEqual(raw.usage.startupReference, raw.history.startupReference)
    assert.equal(raw.usage.seededAt, usage.seededAt)
    assert.doesNotMatch(JSON.stringify(raw), /synthetic-model|logicalRequestId/)
  }
  assert.deepEqual(app.receipts(), [initial])
})

async function pairedObservations() {
  const { app, usage } = await startupWithUsage()
  const fixtures = { history: historyInput, usage }
  const cold = coldHost(app.receipts()[0], { ...fixtures, command: measurementCommand(app) })
  const warm = warmHistoryHost(app, { usage })
  const first = await cold.collect(), second = await warm.collect()
  return { fixtures, first, second, cold: JSON.parse(JSON.stringify(cold.raw.at(-1))), warm: JSON.parse(JSON.stringify(warm.raw.at(-1))) }
}

test('paired observations reproduce both live samples from the final raw records without device commands', async () => {
  const { fixtures, first, second, cold, warm } = await pairedObservations()
  assert.deepEqual([cold.history, cold.usage, warm.history, warm.usage].map(value => value.inspectionSequence), [1, 2, 3, 4])
  const original = structuredClone({ cold, warm })
  const root = validateColdObservation(cold, fixtures)
  assert.deepEqual(root, { sample: first.sample, startupReference: cold.history.startupReference, activityStart: 80 })
  assert.deepEqual(validateWarmObservation(warm, { ...fixtures, ...root }), { sample: second.sample })
  assert.deepEqual({ cold, warm }, original)
  assert.deepEqual(validateColdObservation({ ...cold, launch: 'Status: ok\r\nLaunchState: COLD' }, fixtures), root)
})

test('paired startup import requires two verified fixture identities for each observation', async () => {
  const { fixtures, cold, warm } = await pairedObservations()
  const root = validateColdObservation(cold, fixtures)
  for (const [raw, validate] of [[cold, validateColdObservation], [warm, validateWarmObservation]]) {
    const options = { ...fixtures, ...root }
    for (const field of ['history', 'usage']) {
      assert.throws(() => validate(raw, { ...options, [field]: undefined }), assert.AssertionError)
      assert.throws(() => validate({ ...raw, [field]: undefined }, options), assert.AssertionError)
      const other = { ...raw[field].startupReference, pid: 43 }
      assert.throws(() => validate({ ...raw, [field]: { ...raw[field], startupReference: other } }, options), /another startup/)
    }
    assert.throws(() => validate({ ...raw, history: { ...raw.history, historyMessages: 4 } }, options), /History inspection/)
    assert.throws(() => validate({ ...raw, usage: { ...raw.usage, seededAt: raw.usage.seededAt + 1 } }, options), /Usage inspection/)
  }
})

test('paired import rejects stale launches, changed Activity, incomplete AppState and inconsistent native timing', async () => {
  const { fixtures, cold, warm } = await pairedObservations()
  const options = { ...fixtures, ...validateColdObservation(cold, fixtures) }
  for (const mutate of [
    raw => { raw.before = '42\nstatus=0' }, raw => { raw.launch = 'Status: timeout' },
    raw => { raw.launch = 'Status: ok\nLaunchState: WARM' }, raw => { raw.receipt.value.initialErrors = 1 },
    raw => { raw.receipt.value.memorySamples[0].atMs = 79 }, raw => { raw.receipt.id = 'other' },
  ]) {
    const raw = structuredClone(cold)
    mutate(raw)
    assert.throws(() => validateColdObservation(raw, fixtures), assert.AssertionError)
  }
  assert.throws(() => validateWarmObservation(warm, { ...options, startupReference: { ...options.startupReference, uptimeMs: 99 } }), /another cold startup/)
  for (const mutate of [
    raw => { raw.before = '43' }, raw => { raw.status.mode = 'bench' }, raw => { raw.armed.armedAtMs = 99 },
    raw => { raw.receipt.lifecycle.splice(-2, 1) }, raw => { raw.receipt.lifecycle[0].at++ },
    raw => { raw.receipt.history.activeMessages-- }, raw => { raw.receipt.presented.memorySamples[0].atMs = 154 },
    raw => {
      const { presented } = raw.receipt
      presented.resumeUptimeMs = presented.memorySamples[0].atMs = presented.uptimeMs
    },
    raw => { raw.receipt.presented.activityElapsedMs-- }, raw => { raw.receipt.presented.processElapsedMs-- },
    raw => { raw.armed.commandId = raw.receipt.commandId = raw.receipt.presented.commandId = 'warm-other-1' },
  ]) {
    const raw = structuredClone(warm)
    mutate(raw)
    assert.throws(() => validateWarmObservation(raw, options), assert.AssertionError)
  }
})

test('Usage workload requires an explicit identity, size and seed time before any launch', async () => {
  for (const usage of [usageInput, { ...usageInput, seededAt: 0 }, { ...usageInput, seededAt: 1, expectedRecords: 10001 },
    { ...usageInput, seededAt: 1, fixtureId: 'bad' }]) {
    const host = coldHost(null, { usage, command: assert.fail })
    await assert.rejects(host.collect(), /Usage/)
    assert.deepEqual(host.commands, [])
  }
})

test('a stale seed, stale root or fabricated count cannot populate a cold workload; a hidden edit invalidates warm', async () => {
  const { app, usage, snapshot } = await startupWithUsage()
  const verified = await measurementCommand(app)('usage-fixture-inspect', usageInput)
  for (const patch of [{ seededAt: usage.seededAt + 1 }, { usageRecords: 100 }, { state: 'seeded' }, { nativeQualified: true },
    { startupReference: { ...verified.startupReference, processStartUptimeMs: 71 } }]) {
    const cold = coldHost(app.receipts()[0], { usage, command: async () => ({ ...verified, ...patch }) })
    await assert.rejects(cold.collect(), /Usage/)
  }
  const warm = warmHistoryHost(app, { usage, onHidden() { snapshot.records.at(-1).id = 'replaced' } })
  await assert.rejects(warm.collect(), /Usage fixture identity/)
})

test('invalid or incomplete history options cannot launch or request a storage command', async () => {
  for (const history of [{}, { ...historyInput, fixtureId: 'bad' }, { ...historyInput, expectedMessages: 10001 },
    { ...historyInput, expectedMessages: 0 }, { ...historyInput, expectedMessages: 0.5 }]) {
    const host = coldHost(null, { history, command: assert.fail })
    await assert.rejects(host.collect(), /Startup history requires/)
    assert.deepEqual(host.commands, [])
  }
})

test('a count declaration or an inspection from another launch, process or root cannot fill the history workload', async () => {
  const { app } = await hydratedHistory(), initial = app.receipts()[0]
  const verified = await measurementCommand(app)('history-fixture-inspect', historyInput)
  for (const change of [{ schema: 'old' }, { state: 'seeded' }, { nativeQualified: true }, { fixtureId: 'a'.repeat(32) },
    { expectedMessages: 4 }, { activeMessages: 2 }, { historyMessages: 10 }, { historyRows: 2 }, { conversationId: 'other' },
    { runId: 'other' }, { processStartUptimeMs: 71 }, { startupReference: undefined },
    ...[{ pid: 43 }, { clock: 'other' }, { uptimeMs: 101 }, { runId: 'old' }, { processStartUptimeMs: 69 }, { fontsLoaded: false }]
      .map(patch => ({ startupReference: { ...verified.startupReference, ...patch } }))]) {
    const host = coldHost(initial, { history: historyInput, command: async () => ({ ...verified, ...change }) })
    await assert.rejects(host.collect(), /History inspection/)
    assert.equal(host.raw.at(-1).history, undefined)
  }
  const options = { history: historyInput, command: async () => { options.pid = '44'; return verified } }
  await assert.rejects(coldHost(initial, options).collect(), /Process changed/)
})

test('warm measurements require the same hydrated history before arming and after resume', async () => {
  for (const stage of ['before', 'during', 'empty before', 'empty during', 'receipt']) {
    const { app, chat } = await hydratedHistory()
    const change = () => {
      if (stage.startsWith('empty')) chat.conversations[0].messages[0].content = ''
      else chat.conversations[0].messages.pop()
    }
    if (stage.endsWith('before')) change()
    const host = warmHistoryHost(app, { onHidden: stage.endsWith('during') ? change : undefined,
      reply: stage === 'receipt' ? { history: undefined } : undefined })
    await assert.rejects(host.collect(), /history/)
    assert.equal(app.receipts().length, 1)
    assert.equal(app.data.reads, 0)
    assert.equal(app.timers.size, 0)
  }
})

test('offline cold start uses process uptime, retaining the unsampled gap before the first PSS read', async () => {
  const receipt = await coldReceipt()
  const host = coldHost(receipt)
  const result = await host.collect()
  assert.equal(host.commands.filter(value => value.startsWith('am start')).length, 1)
  assert.equal(host.raw[0].receipt, receipt)
  assert.equal(result.nativeQualified, false)
  assert.equal(result.sample.scenario, 'cold-start')
  assert.equal(result.sample.pidBefore, null)
  assert.equal(result.sample.pidAfter, 42)
  assert.equal(result.sample.start.atMs, 70)
  assert.equal(result.sample.end.atMs, 100)
  assert.equal(result.sample.memorySampleIntervalMs, 100)
  assert.deepEqual(result.sample.memorySamples, [firstPoint])
  assert.equal(result.sample.workload, undefined)
  assert.equal(result.latencyMs, 30)
  assert.equal(result.firstSampleDelayMs, 15)
  assert.equal(result.maxUnobservedGapMs, 15)
  assert.equal(result.maxObservedMemoryBytes, 4096)
})

test('a positive cold presentation is required even if PSS lands on the presentation frame', async () => {
  const endpoint = { ...sampled, activityElapsedMs: 1, memorySamples: [{ ...firstPoint, atMs: rendered.uptimeMs }] }
  const receipt = await coldReceipt(endpoint)
  assert.equal((await coldHost(receipt).collect()).latencyMs, rendered.processElapsedMs)
  const zero = { ...endpoint, activityElapsedMs: 0 }
  assert.match((await coldReceipt(zero)).error, /positive cold startup/)
  await assert.rejects(coldHost({ ...receipt, value: { ...receipt.value, ...zero } }).collect(), /positive cold startup/)
})

test('only an opted-in root requires PSS; old replies cannot stop its replacement', async () => {
  assert.equal(assertQualificationStartupReady((await coldReceipt(rendered, false)).value), true)
  for (const memorySamples of [undefined, []]) {
    const failure = await coldReceipt({ ...sampled, memorySamples })
    assert.match(failure.error, /Missing requested startup/)
    assert.equal(failure.value, undefined)
  }
  const f = fixture('active', 'app', true)
  f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
  const unmount = f.context.__stage9AppReady(ready)
  unmount()
  f.context.__stage9AppReady(ready)
  f.presentations[0].resolve(sampled)
  await flush()
  assert.equal(f.native.stops, 0)
  assert.equal(f.receipts().length, 0)
  f.presentations[1].resolve(sampled)
  await flush()
  assert.equal(f.native.stops, 1)
  assert.equal(f.receipts().length, 1)
})

test('cold launch never stops an existing process or treats a failed probe as absence', async () => {
  for (const before of ['42\nstatus=0', '', 'status=127', 'unavailable\nstatus=1']) {
    const host = coldHost(null, { before })
    await assert.rejects(host.collect(), /absent offline process/)
    assert.equal(host.commands.some(cmd => cmd.startsWith('am ')), false)
  }
})

test('standalone collection rejects a failed or non-cold Android launch even with a valid startup receipt', async () => {
  const receipt = await coldReceipt()
  for (const launch of ['', 'LaunchState: COLD', 'Status: timeout', 'Status: ok\nLaunchState: WARM',
    'Status: ok\nLaunchState: HOT', 'Status: ok\nLaunchState: COLD\nStatus: timeout']) {
    const host = coldHost(receipt, { launch })
    await assert.rejects(host.collect(), /successful cold Android launch/)
    assert.equal(host.raw.length, 0)
    assert.match(host.commands.at(-1), /^am start /)
  }
  const accepted = coldHost(receipt, { launch: 'Status: ok\r\nLaunchState: COLD' })
  assert.equal((await accepted.collect()).sample.scenario, 'cold-start')
})

test('cold observations reject stale roots, changed foreground/PID and invalid or missing sample points', async () => {
  const receipt = await coldReceipt()
  await assert.rejects(coldHost(receipt, { pid: '43' }).collect(), /process changed/)
  for (const component of ['com.islemind.stage9.network/.MainActivity', 'other.com.islemind.stage9/.MainActivity']) {
    const resumed = 'topResumedActivity=ActivityRecord{123 u0 ' + component + ' t1}'
    await assert.rejects(coldHost(receipt, { resumed }).collect(), /not in front/)
  }
  for (const change of [{ id: 'old' }, { name: 'other' }, { error: 'failed' }]) {
    await assert.rejects(coldHost({ ...receipt, ...change }).collect(), /cold launch receipt/)
  }
  for (const change of [
    { memorySampleIntervalMs: 0 }, { memorySampleIntervalMs: 1.5 }, { memorySampleIntervalMs: 99 }, { memorySampleIntervalMs: undefined },
    { memorySamples: undefined }, { memorySamples: [] }, { initialErrors: 1 }, { startupInterrupted: true },
    ...[{ atMs: 79 }, { atMs: 101 }, { atMs: 85.5 }, { bytes: 0 }, { clock: 'wall' }]
      .map(point => ({ memorySamples: [{ ...firstPoint, ...point }] })),
    { memorySamples: [firstPoint, { ...firstPoint, atMs: 84 }] },
  ]) {
    const host = coldHost({ ...receipt, value: { ...receipt.value, ...change } })
    await assert.rejects(host.collect(), assert.AssertionError)
    assert.equal(host.raw.length, 1)
  }
})

test('cold PSS expires 30 seconds after the first read at the latest, not after process or Activity start', async () => {
  const receipt = await coldReceipt()
  const observation = elapsed => {
    const uptimeMs = firstPoint.atMs + elapsed
    return coldHost({ ...receipt, value: { ...receipt.value, uptimeMs,
      processElapsedMs: uptimeMs - 70, activityElapsedMs: uptimeMs - 80 } })
  }
  const valid = await observation(29_999).collect()
  assert.equal(valid.latencyMs, 30_014)
  assert.equal(valid.maxUnobservedGapMs, 29_999)
  await assert.rejects(observation(30_000).collect(), /Startup PSS sampler expired/)
})

test('each HOME requires new AppState evidence from the same launch, including after a foreground return', async () => {
  const f = fixture()
  f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
  f.context.__stage9AppReady(ready)
  f.presentations[0].resolve(rendered)
  await flush()
  const runId = f.receipts()[0].id
  function change(state) {
    f.transition(state)
    assert.match(f.writes.at(-1).uri, /stage9-lifecycle[.]json$/)
    return f.writes.at(-1).value
  }
  const first = change('background'), active = change('active'), second = change('background')
  assert.equal(first[0].processStartUptimeMs, rendered.uptimeMs - rendered.processElapsedMs)
  assertQualificationAppStateTransition(runId, first.slice(0, 1), first, 'background')
  assertQualificationAppStateTransition(runId, first, active, 'active')
  assertQualificationAppStateTransition(runId, active, second, 'background')
  const unexpectedReturn = change('active'), third = change('background')
  assert.throws(() => assertQualificationAppStateTransition(runId, active, third, 'background'), /AppState/)
  assert.throws(() => assertQualificationAppStateTransition(runId, first, unexpectedReturn, 'active'), /AppState/)
  assert.throws(() => assertQualificationAppStateTransition(runId, active, first, 'background'), /AppState/)
  assert.throws(() => assertQualificationAppStateTransition(runId, active, active, 'background'), /AppState/)
})

test('only the first return queues the armed schedule read, before the app root can resume work', async () => {
  const f = await warmFixture(null), events = []
  const armed = { plan: { id: 'fixture' } }, row = { id: 'fixture', claimCount: 0 }
  f.imports['./native-lifecycle-evidence'].armBackgroundSchedule = async () => ({ armed,
    readBoundary() { events.push('read'); return Promise.resolve({ row, startAttempts: 1 }) } })
  f.imports['react-native'].AppState.addEventListener('change', state => { if (state === 'active') events.push('root') })
  const command = name => vm.runInContext(`command('${name}', {})`, f.context)
  assert.deepEqual(await command('lifecycle-schedule-before-background'), armed)
  f.transition('background')
  assert.deepEqual(events, [])
  f.transition('active')
  assert.deepEqual(events, ['read', 'root'])
  const value = structuredClone(await command('lifecycle-inspect'))
  assert.deepEqual(value.scheduleReturn, { event: value.lifecycle.at(-1), row, startAttempts: 1 })
  f.transition('background'); f.transition('active')
  assert.deepEqual(events, ['read', 'root', 'root'])
  assert.deepEqual(structuredClone((await command('lifecycle-inspect')).scheduleReturn), value.scheduleReturn)
})

test('a failed boundary read cannot be replaced by a later successful foreground read', async () => {
  const f = await warmFixture(null)
  let reads = 0
  f.imports['./native-lifecycle-evidence'].armBackgroundSchedule = async () => ({ armed: {},
    async readBoundary() { if (++reads === 1) throw new Error('read failed'); return { row: { claimCount: 0 }, startAttempts: 0 } } })
  await vm.runInContext("command('lifecycle-schedule-before-background', {})", f.context)
  f.transition('background'); f.transition('active')
  f.transition('background'); f.transition('active')
  const value = structuredClone(await vm.runInContext("command('lifecycle-inspect', {})", f.context))
  assert.equal(reads, 1)
  assert.deepEqual(value.scheduleReturn, { event: value.lifecycle.at(-3), error: 'Error: read failed' })
})

test('only the requested restart waits for its unclaimed SQLite snapshot before mounting the app root', async () => {
  const ordinary = fixture()
  assert.equal(ordinary.registeredRoot, vm.runInContext('Root', ordinary.context))
  for (const outcome of ['ok', 'failed', 'unmounted', 'interrupted']) {
    const f = fixture('active', 'app', false, 'original-launch')
    let snapshotReady = false, effect, finish
    f.imports.react.useState = () => [snapshotReady, value => { snapshotReady = value }]
    f.imports.react.useEffect = callback => { effect = callback }
    f.imports['react/jsx-runtime'].jsx = component => component
    const snapshot = { observedAt: Date.now(), row: { id: 'fixture', claimCount: 0 }, startAttempts: 1 }
    f.imports['./native-lifecycle-evidence'].readRestartScheduleBoundary = launch => {
      assert.equal(launch, 'original-launch')
      return new Promise((resolve, reject) => {
        finish = () => outcome === 'failed' ? reject(new Error('read failed')) : resolve(snapshot)
      })
    }
    assert.equal(f.registeredRoot(), null)
    const unmount = effect()
    assert.equal(snapshotReady, false)
    if (outcome === 'unmounted') unmount()
    if (outcome === 'interrupted') f.transition('background')
    finish()
    await flush()
    if (outcome !== 'ok') {
      assert.equal(f.registeredRoot(), null)
      if (outcome === 'unmounted') assert.deepEqual(f.receipts(), [])
      else assert.match(f.receipts()[0].error, /read failed|interrupted/)
      continue
    }
    assert.equal(f.registeredRoot(), vm.runInContext('Root', f.context))
    await assert.rejects(vm.runInContext("command('lifecycle-inspect', {})", f.context), /ready foreground app/)
    f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
    f.context.__stage9AppReady(ready)
    f.presentations[0].resolve(rendered)
    await flush()
    const value = structuredClone(await vm.runInContext("command('lifecycle-inspect', {})", f.context))
    assert.deepEqual(value.restartScheduleBoundary, { launch: value.lifecycle[0], ...snapshot })
  }
})

test('each restart must preserve the acknowledged preferences and start a new process', async () => {
  const f = await warmFixture(), receipt = f.receipts()[0]
  const startup = { ...receipt.value, runId: receipt.id }
  const preferences = structuredClone(startup.fixtureSettings)
  assertQualificationLifecycleLaunch(preferences, startup)
  const next = { ...startup, runId: 'restart', pid: 43, uptimeMs: 200 }
  assertQualificationLifecycleLaunch(preferences, next, startup)
  for (const change of [{ runId: startup.runId }, { pid: startup.pid }, { processElapsedMs: 130 }]) {
    assert.throws(() => assertQualificationLifecycleLaunch(preferences, { ...next, ...change }, startup), /new process/)
  }
  for (const change of [{ autoUpdateCheckEnabled: true }, { lastPreferredModel: undefined },
    { lastPreferredModel: { ...preferences.lastPreferredModel, providerId: 'another' } },
    { lastPreferredModel: { ...preferences.lastPreferredModel, model: 'another' } }]) {
    const fixtureSettings = { ...preferences, ...change }
    assert.throws(() => assertQualificationLifecycleLaunch(preferences, { ...next, fixtureSettings }, startup), /preferences/)
    // Agreement with a stale or incomplete initial write is not a successful recovery.
    assert.throws(() => assertQualificationLifecycleLaunch(fixtureSettings, { ...startup, fixtureSettings }), /preferences/)
  }
})

test('lifecycle inspection belongs to the foreground process that presented startup, even if Android reuses the Intent', async () => {
  const f = await warmFixture(null), receipt = f.receipts()[0]
  const startup = { ...receipt.value, runId: receipt.id }
  const read = async () => ({ ...structuredClone(await vm.runInContext("command('lifecycle-inspect', {})", f.context)),
    observedPids: [String(startup.pid)] })
  const snapshot = await read()
  assertQualificationLifecycleRead(startup, snapshot)
  for (const observedPids of [[], ['43'], ['42', '43']]) {
    assert.throws(() => assertQualificationLifecycleRead(startup, { ...snapshot, observedPids }), /PID/)
  }
  for (const lifecycle of [[], undefined, snapshot.lifecycle.map(event => ({ ...event, processStartUptimeMs: 180 })),
    [{ ...snapshot.lifecycle[0], runId: 'previous' }, ...snapshot.lifecycle.slice(1)]]) {
    assert.throws(() => assertQualificationLifecycleRead(startup, { ...snapshot, lifecycle }), /AppState/)
  }
  f.transition('background')
  const hidden = { ...snapshot, lifecycle: f.writes.findLast(item => item.uri.endsWith('/stage9-lifecycle.json')).value }
  assert.throws(() => assertQualificationLifecycleRead(startup, hidden), /foreground/)
  await assert.rejects(read(), /ready foreground app/)
  f.transition('active')
  assertQualificationLifecycleRead(startup, await read())
})

test('lifecycle inspection cannot inherit startup success from a previous root in the same process', async () => {
  const f = await warmFixture()
  f.dispose()
  const boot = bootstrapReady(f, undefined, 1)
  f.context.__stage9AppReady({ ...ready, stage9Bootstrap: boot.stage9Bootstrap })
  let reads = 0
  f.imports['./native-lifecycle-evidence'].nativeLifecycleEvidence = async () => { reads++; return {} }
  await assert.rejects(vm.runInContext("command('lifecycle-inspect', {})", f.context), /ready foreground app/)
  assert.equal(reads, 0)
})

test('recommitting the same bootstrap during a lifecycle read invalidates only the pending snapshot', async () => {
  const f = await warmFixture()
  const inspect = () => vm.runInContext("command('lifecycle-inspect', {})", f.context)
  const pending = inspect()
  f.dispose()
  f.context.__stage9AppReady(ready)
  await assert.rejects(pending, /Lifecycle inspection was interrupted/)
  assert.deepEqual((await inspect()).runs, [])
})

test('lifecycle inspection must stay in the foreground until the return boundary resolves', async () => {
  const f = await warmFixture()
  let finish
  f.imports['./native-lifecycle-evidence'].armBackgroundSchedule = async () => ({ armed: {},
    readBoundary: () => new Promise(resolve => { finish = resolve }) })
  await vm.runInContext("command('lifecycle-schedule-before-background', {})", f.context)
  f.transition('background'); f.transition('active')
  const pending = vm.runInContext("command('lifecycle-inspect', {})", f.context)
  await flush()
  f.transition('background'); f.transition('active')
  finish({ row: { claimCount: 0 }, startAttempts: 0 })
  await assert.rejects(pending, /Lifecycle inspection was interrupted/)
})

test('bootstrap completion cannot present or write startup while the root still waits for fonts', () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  assert.equal(presentations.length, 0)
  assert.equal(writes.length, 0)
})

test('startup waits for root commit and the native presentation reply, then writes one exact ready receipt', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  const dispose = context.__stage9AppReady(ready)
  assert.equal(typeof dispose, 'function')
  assert.equal(presentations.length, 1)
  assert.equal(writes.length, 0)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes.length, 1)
  const result = writes[0].value
  assert.equal(result.id, 'synthetic-startup')
  assert.equal(result.name, 'startup')
  assert.equal(result.value.startupPhase, 'root-navigation-presented')
  assert.equal(result.value.bootstrapReady, true)
  assert.equal(result.value.fontsReady, true)
  assert.equal(result.value.fontsLoaded, true)
  assert.equal(result.value.initialErrors, 0)
  assert.equal(result.value.activityElapsedMs, 20)
  assert.equal(result.value.hermes, true)
  assert.equal(result.value.dev, false)
  assert.equal(assertQualificationStartupReady(result.value), true)
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  context.__stage9AppReady(ready)
  assert.equal(presentations.length, 1)
  assert.equal(writes.length, 1)
})

test('root-first notification still waits for bootstrap diagnostics', async () => {
  const { context, writes, presentations } = fixture()
  const attempt = { initialErrors: 2 }
  context.__stage9AppReady({ ...ready, stage9Bootstrap: attempt })
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  assert.equal(presentations.length, 0)
  context.__stage9BootstrapReady(attempt)
  assert.equal(presentations.length, 1)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes[0].value.value.initialErrors, 2)
})

test('an unmounted root cannot turn a late native reply into a ready receipt, and a new commit can be measured', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  const dispose = context.__stage9AppReady(ready)
  dispose()
  context.__stage9AppReady(ready)
  assert.equal(presentations.length, 2)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes.length, 0)
  presentations[1].resolve({ ...rendered, uptimeMs: 120, activityElapsedMs: 40, processElapsedMs: 50 })
  await flush()
  assert.equal(writes.length, 1)
  assert.equal(writes[0].value.value.activityElapsedMs, 40)
})

for (const firstPresented of [false, true]) {
  test(`a new bootstrap cannot inherit another root's startup success (already presented: ${firstPresented})`, async () => {
    const f = fixture('active', 'app', true)
    const execute = stagedRootGate()
    function mount(errors) {
      const boot = bootstrapReady(f, undefined, errors), effects = []
      execute(() => boot, () => ready, work => effects.push(work), assert.fail, f.context)
      return effects[0]()
    }
    const unmount = mount(0)
    if (firstPresented) {
      f.presentations[0].resolve(sampled)
      await flush()
      assertQualificationStartupReady(f.receipts()[0].value)
    }
    unmount()
    mount(1)
    if (!firstPresented) {
      f.presentations[0].resolve(sampled)
      f.presentations[1].resolve(sampled)
      await flush()
      assert.equal(f.receipts()[0].value.initialErrors, 1)
      assert.throws(() => assertQualificationStartupReady(f.receipts()[0].value), /startup must succeed/)
    }
    await assert.rejects(f.arm(), /ready foreground app/)
    assert.equal(f.timers.size, 0)
    assert.equal(f.native.stops, 1)
    assert.equal(f.receipts().length, 1)
  })
}

test('leaving the foreground before or during presentation settles startup once, even if the same window resumes', async () => {
  for (const phase of ['bootstrap', 'presentation']) {
    const f = fixture()
    f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
    if (phase === 'presentation') f.context.__stage9AppReady(ready)
    f.transition('background')
    assert.match(f.receipts()[0]?.error, /interrupted/)
    f.transition('active')
    f.presentations[0]?.resolve(rendered)
    await flush()
    f.context.__stage9AppReady(ready)
    assert.equal(f.presentations.length, Number(phase === 'presentation'))
    assert.equal(f.receipts().length, 1)
    assert.equal(f.receipts()[0].value, undefined)
  }
})

test('startup needs a foreground reply with native proof that no early pause or recreation occurred', async () => {
  for (const [state, startupInterrupted] of [['active', true], ['active', undefined], ['background', false]]) {
    const f = fixture(state)
    f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
    f.context.__stage9AppReady(ready)
    f.presentations[0].resolve({ ...rendered, startupInterrupted })
    await flush()
    assert.match(f.receipts()[0]?.error, /interrupted/)
    assert.equal(f.receipts()[0].value, undefined)
  }
})

test('initializing AppState and backgrounding after startup do not invalidate a foreground launch or write over other commands', async () => {
  for (const initial of [null, 'background']) {
    const f = fixture(initial)
    f.transition('active')
    f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
    f.context.__stage9AppReady(ready)
    f.presentations[0].resolve(rendered)
    await flush()
    f.transition('background')
    assert.equal(f.receipts().length, 1)
    assert.equal(assertQualificationStartupReady(f.receipts()[0].value), true)
  }
  const bench = fixture('active', 'bench')
  bench.transition('background')
  assert.equal(bench.receipts().length, 0)
})

test('presentation failure is an error receipt, never a successful startup', async () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  context.__stage9AppReady(ready)
  presentations[0].reject(new Error('synthetic presentation unavailable'))
  await flush()
  assert.equal(writes.length, 1)
  assert.match(writes[0].value.error, /synthetic presentation unavailable/)
  assert.equal(writes[0].value.value, undefined)
})

test('invalid root-readiness callbacks do not initiate native measurement', () => {
  const { context, writes, presentations } = fixture()
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  assert.throws(() => context.__stage9AppReady({ bootstrapReady: true, fontsReady: false }), /root is not ready/)
  assert.equal(presentations.length, 0)
  assert.equal(writes.length, 0)
})

function stagedRootGate() {
  const rootFile = path.join(root, 'app/_layout.tsx')
  const source = instrumentQualificationStartupRoot(fs.readFileSync(rootFile, 'utf8'))
  const ast = parseTypeScriptModule(source, rootFile)
  const layout = ast.program.body.find(node => node.type === 'ExportDefaultDeclaration').declaration
  const types = require('@babel/types'), generate = require('@babel/generator').default
  const declarations = ['boot', 'fontsReady', 'appReady'].map(name => layout.body.body.find(node =>
    node.type === 'VariableDeclaration' && Object.hasOwn(types.getBindingIdentifiers(node), name)))
  const effect = layout.body.body[layout.body.body.indexOf(declarations[2]) + 1]
  const gate = transformTypeScriptModule(generate(types.program([...declarations, effect])).code, rootFile)
  return new Function('useBootstrap', 'useAppFontsReady', 'useLayoutEffect', 'useEffect', 'globalThis', gate)
}

function fontHook(result, transform = source => source) {
  const file = path.join(root, 'src/theme/useAppFontsReady.ts')
  const source = transform(fs.readFileSync(file, 'utf8'))
  const assets = {}, exports = {}
  new Function('require', 'exports', transformTypeScriptModule(source, file))(name => {
    if (name === './appFontAssets') return { appFontAssets: assets }
    assert.equal(name, 'expo-font')
    return { useFonts(input) { assert.equal(input, assets); return result } }
  }, exports)
  return exports.useAppFontsReady
}

test('a committed font fallback can render in production but cannot seed cold or warm measurements', async () => {
  const execute = stagedRootGate()
  for (const loaded of [false, true]) {
    const result = [loaded, new Error('synthetic font asset error')]
    assert.equal(fontHook(result)(), true)
    const f = fixture('active', 'app', true), effects = []
    f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
    execute(() => ({ ready: true, stage9Bootstrap: ready.stage9Bootstrap }), fontHook(result, instrumentQualificationStartupFonts), work => effects.push(work), assert.fail, f.context)
    assert.equal(f.receipts().length, 0)
    effects[0]()
    assert.equal(f.presentations.length, 0)
    assert.match(f.receipts()[0]?.error, /fonts/)
    assert.equal(f.receipts()[0].value, undefined)
    assert.equal(f.native.stops, 1)
    f.context.__stage9AppReady(ready)
    await assert.rejects(f.arm(), /ready foreground app/)
    assert.equal(f.receipts().length, 1)
    assert.equal(f.presentations.length, 0)
  }
})

test('a fallback commit retires a provisional root and its late reply cannot stop the sampler twice', async () => {
  const f = fixture('active', 'app', true)
  f.context.__stage9BootstrapReady(ready.stage9Bootstrap)
  const dispose = f.context.__stage9AppReady(ready)
  dispose()
  f.context.__stage9AppReady({ ...ready, fontsLoaded: false })
  f.presentations[0].resolve(sampled)
  await flush()
  assert.equal(f.native.stops, 1)
  assert.equal(f.receipts().length, 1)
  assert.match(f.receipts()[0].error, /fonts/)
  await assert.rejects(f.arm(), /ready foreground app/)
})

test('staged actual root gates the callback on bootstrap and fonts, after the effect commits', () => {
  const execute = stagedRootGate()
  for (const [bootstrapReady, fontsReady] of [[false, false], [false, true], [true, false], [true, true]]) {
    const effects = [], passive = [], observations = []
    const dispose = () => undefined
    execute(() => ({ ready: bootstrapReady, stage9Bootstrap: ready.stage9Bootstrap }), fontHook([fontsReady, null], instrumentQualificationStartupFonts), work => effects.push(work), work => passive.push(work), {
      __stage9AppReady(detail) { observations.push(detail); return dispose },
    })
    assert.equal(observations.length, 0, 'rendering alone must not announce a committed root')
    assert.equal(effects.length, 1, 'root lifetime must be bound to commit-phase layout setup/cleanup')
    assert.equal(passive.length, 0, 'passive cleanup leaves a committed-unmount to reply gap')
    const cleanup = effects[0]()
    assert.equal(observations.length, Number(bootstrapReady && fontsReady))
    if (bootstrapReady && fontsReady) {
      assert.deepEqual(observations[0], ready)
      assert.equal(cleanup, dispose)
    } else assert.equal(cleanup, undefined)
  }
})

test('committed readiness loss revokes the old presentation before any passive cleanup', async () => {
  const { context, writes, presentations } = fixture()
  const execute = stagedRootGate(), layouts = [], passive = []
  const render = fontsReady => execute(() => ({ ready: true, stage9Bootstrap: ready.stage9Bootstrap }), fontHook([fontsReady, null], instrumentQualificationStartupFonts),
    work => layouts.push(work), work => passive.push(work), context)
  context.__stage9BootstrapReady(ready.stage9Bootstrap)
  render(true)
  const cleanup = layouts.shift()()
  assert.equal(presentations.length, 1)
  render(false)
  cleanup()
  assert.equal(layouts.shift()(), undefined)
  assert.equal(passive.length, 0)
  presentations[0].resolve(rendered)
  await flush()
  assert.equal(writes.length, 0)
  render(true)
  layouts.shift()()
  presentations[1].resolve(rendered)
  await flush()
  assert.equal(writes.length, 1)
})

test('staging refuses ambiguous activity creation or an existing pause handler', () => {
  const source = 'class MainActivity : ReactActivity() { override fun onCreate(state: Bundle?) { super.onCreate(null) } }'
  assert.throws(() => instrumentQualificationStartupActivity(source.replace('super.onCreate(null)', '')), /anchor changed/)
  assert.throws(() => instrumentQualificationStartupActivity(source + source), /anchor changed/)
  assert.throws(() => instrumentQualificationStartupActivity(source.replace('{ override', '{ override fun onPause() {} override')), /pause handler/)
  assert.throws(() => instrumentQualificationStartupActivity(source.replace('{ override', '{ override fun onResume() {} override')), /resume handler/)
  assert.throws(() => instrumentQualificationStartupActivity(instrumentQualificationStartupActivity(source)), /uninstrumented/)
})

test('staging refuses missing, duplicated or already instrumented root anchors', () => {
  const source = fs.readFileSync(path.join(root, 'app/_layout.tsx'), 'utf8')
  const bootstrap = fs.readFileSync(path.join(root, 'src/hooks/useBootstrap.ts'), 'utf8')
  assert.throws(() => instrumentQualificationStartupBootstrap(bootstrap.replace('ready: true,', 'ready: false,')), /state changed/)
  assert.throws(() => instrumentQualificationStartupBootstrap(instrumentQualificationStartupBootstrap(bootstrap)), /uninstrumented/)
  const hook = fs.readFileSync(path.join(root, 'src/theme/useAppFontsReady.ts'), 'utf8')
  assert.throws(() => instrumentQualificationStartupFonts(hook.replace('Boolean(error)', 'false')), /readiness anchor changed/)
  assert.throws(() => instrumentQualificationStartupFonts(instrumentQualificationStartupFonts(hook)), /signature changed/)
  assert.throws(() => instrumentQualificationStartupRoot(source.replace('const fontsReady', 'const fonts')), /font anchor changed/)
  const anchor = '  const appReady = boot.ready && fontsReady'
  assert.throws(() => instrumentQualificationStartupRoot(source.replace(anchor, '')), /anchor changed/)
  assert.throws(() => instrumentQualificationStartupRoot(source + '\n' + anchor), /anchor changed/)
  assert.throws(() => instrumentQualificationStartupRoot(instrumentQualificationStartupRoot(source)), /uninstrumented source/)
  const staged = instrumentQualificationStartupRoot(source.replace(/\r\n/g, '\n'))
  assert.equal(staged.includes('\r\n'), false)
})

test('qualification rejects bootstrap-only, incomplete-font and unavailable timing receipts', () => {
  const value = { ...rendered, jsElapsedMs: 12, ...ready, startupPhase: 'root-navigation-presented',
    hermes: true, dev: false, initialErrors: 0 }
  assert.equal(assertQualificationStartupReady(value), true)
  for (const mutation of [
    { startupPhase: undefined }, { bootstrapReady: false }, { fontsReady: false }, { fontsLoaded: false }, { fontsLoaded: undefined },
    { initialErrors: 1 }, { dev: true }, { hermes: false }, { activityElapsedMs: NaN }, { processElapsedMs: -1 },
    { startupInterrupted: true }, { startupInterrupted: undefined }, { clock: 'wall' }, { pid: 0 }, { pid: 1.5 },
    { activityElapsedMs: 31 }, { processElapsedMs: 101 }, { uptimeMs: 101.5 }, { jsElapsedMs: -1 },
  ]) assert.throws(() => assertQualificationStartupReady({ ...value, ...mutation }))
})

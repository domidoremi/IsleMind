const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { collectUsageBatch, validateUsageObservation } = require('./native-usage-batch')
const { transformTypeScriptModule, parseTypeScriptModule } = require('./node-ts-support')
const { instrumentQualificationUsageScreen, instrumentQualificationUsageRoute } = require('./native-availability-qualification')

const root = path.resolve(__dirname, '..')
const filename = path.join(root, 'scripts/native-availability-entry.tsx')
const entry = transformTypeScriptModule(fs.readFileSync(filename, 'utf8'), filename)
const fixtureFile = path.join(root, 'scripts/native-usage-fixture.ts')
const usageFixture = {}
vm.runInNewContext(transformTypeScriptModule(fs.readFileSync(fixtureFile, 'utf8'), fixtureFile), { exports: usageFixture })
const historyFile = path.join(root, 'scripts/native-history-fixture.ts')
const historyFixture = {}
vm.runInNewContext(transformTypeScriptModule(fs.readFileSync(historyFile, 'utf8'), historyFile), {
  exports: historyFixture,
  require(name) {
    assert.equal(name, '../src/modules/conversations')
    return { sameConversationReplacementSnapshot: (a, b) => JSON.stringify(a) === JSON.stringify(b) }
  },
})
const screenFile = path.join(root, 'src/components/settings/UsageStatisticsScreen.tsx')
const routeFile = path.join(root, 'app/settings/usage.tsx')
const screenSource = fs.readFileSync(screenFile, 'utf8')
const routeSource = fs.readFileSync(routeFile, 'utf8')

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const overviewFilter = { endAt: 1798100000000, includeEstimated: false }
const overviewKey = JSON.stringify([overviewFilter, 0])

function fixture({ records = [{ id: 'stage9-usage-0' }], preflight, mode = 'app', packageName = 'com.islemind.stage9',
  initialState = 'active', store, samplingStart, chat, historyStore } = {}) {
  const presentations = [], routes = [], reads = [], writes = [], timers = new Map()
  const starts = [], stops = []
  const lifecycleListeners = []
  const appState = { currentState: initialState, addEventListener(name, work) { lifecycleListeners.push(work) } }
  let clock = 10, timerId = 0
  const native = {
    packageName, mode, runId: 'synthetic-usage-run', processStartUptimeMs: 70,
    presented() { const reply = deferred(); presentations.push(reply); return reply.promise },
    startUsageSampling(commandId) {
      starts.push(commandId)
      const start = { commandId, clock: 'android-uptime', uptimeMs: 81, pid: 42, memorySampleIntervalMs: 100 }
      return samplingStart ? samplingStart(start) : start
    },
    stopUsageSampling(commandId) { stops.push(commandId) },
    usagePresented(commandId) {
      return this.presented().then(reply => ({ commandId, clock: 'android-uptime', pid: 42,
        memorySamples: [{ clock: 'android-uptime', atMs: 85, bytes: 1024 }], ...reply }))
    },
  }
  const imports = {
    react: {}, 'react/jsx-runtime': {},
    'react-native': { AppState: appState, NativeModules: { Stage9: native } },
    expo: { registerRootComponent() {} },
    'expo-file-system': {
      Paths: { document: 'synthetic://disposable-not-a-real-directory' },
      File: class { write(value) { writes.push(JSON.parse(value)) } },
    },
    'expo-router': { router: { replace(value) { routes.push(JSON.parse(JSON.stringify(value))) } } },
    '../src/i18n': { initI18n() {} },
    '../src/store/settingsStore': { useSettingsStore: { getState: () => ({ settings: {} }) } },
    '../src/bootstrap/usageStatisticsRuntime': { usagePortableSnapshotRepository: store },
    './native-usage-fixture': usageFixture,
    './native-history-fixture': historyFixture,
    '../src/store/chatStore': { useChatStore: { getState: () => chat } },
    '../src/bootstrap/conversationPersistence': { conversationPersistence: historyStore },
    '../src/bootstrap/conversationStorePersistence': { conversationStorePersistence: historyStore },
    '../src/modules/diagnostics/adapters/sqliteUsageRecordRepository': {
      createSqliteUsageRecordRepository() {
        return {
          async list(request) {
            reads.push(request)
            if (preflight) await preflight.promise
            return { total: records.length, records: records.slice(0, request.limit), hasMore: records.length > request.limit }
          },
          async listAll() { reads.push('all'); if (preflight) await preflight.promise; return records },
        }
      },
    },
    '../src/platform/storage/expoSqliteDatabase': { createExpoSqliteDatabaseProvider() { return {} } },
  }
  const context = vm.createContext({
    __DEV__: false, HermesInternal: {}, AbortController,
    performance: { now: () => clock, memory: { usedJSHeapSize: 1024, totalJSHeapSize: 2048 } },
    setTimeout(work, delay) { const id = ++timerId; timers.set(id, { work, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    require(name) { assert(Object.hasOwn(imports, name), `Unexpected qualification dependency: ${name}`); return imports[name] },
  })
  vm.runInContext(entry, context, { filename })
  return {
    context, native, presentations, routes, reads, writes, timers, starts, stops,
    async ready(initialErrors = 0, overrides = {}) {
      const stage9Bootstrap = { initialErrors }
      context.__stage9BootstrapReady(stage9Bootstrap, chat)
      this.commitRoot = () => context.__stage9AppReady({ bootstrapReady: true, fontsReady: true, fontsLoaded: true, stage9Bootstrap })
      const dispose = this.commitRoot()
      presentations.shift().resolve({ clock: 'android-uptime', pid: 42, startupInterrupted: false,
        uptimeMs: 80, activityElapsedMs: 5, processElapsedMs: 10, ...overrides })
      await flush()
      return dispose
    },
    change(action, input) {
      context.testInput = input
      context.testAction = action
      return vm.runInContext("command('usage-fixture-' + testAction, testInput)", context)
    },
    start(input = { sampleId: 'sample-1', expectedRecords: records.length }) {
      context.testInput = input
      return vm.runInContext("command('usage-ui-observe', testInput)", context)
    },
    commit(detail = {}) {
      const count = store?.current.records.length ?? records.length
      return context.__stage9UsageCommitted({
        commandId: routes.at(-1)?.params.stage9CommandId, state: 'ready', pricingState: 'ready',
        totalRecords: count, attemptCount: count, totalRequests: count, pageRecords: Math.min(count, 100),
        activeTab: 'overview', queryKey: overviewKey, ...detail,
      })
    },
    setClock(value) { clock = value },
    transition(state) { appState.currentState = state; for (const work of lifecycleListeners) work(state) },
    expire() {
      const [id, timeout] = [...timers.entries()].find(([, value]) => value.delay === 30000)
      timers.delete(id)
      timeout.work()
    },
  }
}

const rendered = { uptimeMs: 100, activityElapsedMs: 20, processElapsedMs: 30 }
async function flush() { await new Promise(resolve => setImmediate(resolve)) }

async function readyFixture(options) {
  const f = fixture(options)
  await f.ready()
  return f
}

test('Usage waits for successful startup and the mounted root of this launch before even reading fixtures', async () => {
  for (const state of ['not-started', 'interrupted', 'bootstrap-error', 'unmounted', 'other-launch', 'wrong-process-start']) {
    const f = fixture()
    if (state !== 'not-started') {
      const dispose = await f.ready(state === 'bootstrap-error' ? 1 : 0, {
        startupInterrupted: state === 'interrupted', processElapsedMs: state === 'wrong-process-start' ? 9 : 10,
      })
      if (state === 'unmounted') dispose()
      if (state === 'other-launch') f.native.runId = 'later-launch'
    }
    const rejected = assert.rejects(f.start(), /ready foreground/)
    await flush()
    if (f.routes.length) { f.commit(); f.presentations[0].resolve(rendered) }
    await rejected
    assert.deepEqual(f.reads, [], state)
    assert.deepEqual(f.starts, [], state)
    assert.deepEqual(f.routes, [], state)
  }
})

const workload = { fixtureId: 'a'.repeat(32), expectedRecords: 101 }
function usageStore() {
  return {
    current: { schema: 'islemind.usage-portable-snapshot.v2', legacyConversationUsageImported: false,
      records: [], dailyRollups: [], pricingEntries: [] },
    reads: 0, writes: 0,
    async load({ signal } = {}) { signal?.throwIfAborted(); this.reads++; return this.current },
    async replace(next, { expectedSnapshots, signal }) {
      signal.throwIfAborted()
      assert.deepEqual(structuredClone(expectedSnapshots), [structuredClone(this.current)])
      this.current = next
      this.writes++
    },
  }
}

test('isolated Usage commands seed before timing and restore after a fresh entry without a retained snapshot', async () => {
  const store = usageStore(), before = store.current, f = fixture({ store })
  await f.ready()
  const receipt = await f.change('seed', workload)
  assert.equal(receipt.nativeQualified, false)
  assert.equal(receipt.state, 'seeded')
  assert.equal(receipt.expectedRecords, 101)
  assert.equal(store.current.legacyConversationUsageImported, true)
  assert.equal(store.current.records.length, 101)
  await assert.rejects(f.change('inspect', workload), /prior launch/)
  assert.equal(f.routes.length, 0)
  assert.equal(f.timers.size, 0)
  f.setClock(120)
  await assert.rejects(f.start({ sampleId: 'other', ...workload, fixtureId: 'f'.repeat(32) }), /identity changed/)
  assert.equal(f.routes.length, 0)
  const observation = f.start({ sampleId: 'page', ...workload })
  await flush()
  await assert.rejects(f.change('remove', workload), /already active/)
  f.commit({ totalRecords: 101, pageRecords: 100 })
  f.presentations[0].resolve(rendered)
  const measurement = await observation
  assert.equal(measurement.startAtMs, 120)
  assert.equal(measurement.fixtureId, workload.fixtureId)
  assert.equal(measurement.seededAt, receipt.seededAt)
  assert.deepEqual(structuredClone(measurement.androidObservation.workload), { usageRecords: 101 })
  assert.equal(measurement.totalRequests, 101)
  assert.equal(measurement.pageRecords, 100)
  assert.equal(measurement.fixtureVerification, 'seeded-row-and-request-identities')
  assert.equal(store.writes, 1)
  const restarted = fixture({ store })
  await restarted.ready()
  const retained = await restarted.change('inspect', workload)
  assert.equal(retained.usageRecords, 101)
  assert.equal(retained.seededAt, receipt.seededAt)
  assert.equal(store.writes, 1)
  const removed = await restarted.change('remove', workload)
  assert.equal(removed.state, 'removed')
  assert.equal(removed.seededAt, receipt.seededAt)
  assert.deepEqual(structuredClone(store.current), before)
})

async function batchFixture({ chat, historyStore, store = usageStore() } = {}) {
  const original = structuredClone(store.current), commands = [], events = []
  let offset = 0
  const f = await readyFixture({ store, chat, historyStore, samplingStart: start => ({ ...start, uptimeMs: start.uptimeMs + offset }) })
  const options = {
    status: { state: 'ready', runId: f.native.runId, package: f.native.packageName, mode: f.native.mode,
      processStartUptimeMs: f.native.processStartUptimeMs, hermes: true, dev: false },
    startup: f.writes[0], expectedRecords: 101,
    record(event) { events.push(structuredClone(event)) },
    async command(name, args) {
      commands.push({ name, args })
      if (name === 'history-fixture-inspect') {
        assert.deepEqual(f.starts, f.stops, 'History inspection must be outside native sampling')
        f.context.historyInput = args
        return structuredClone(await vm.runInContext("command('history-fixture-inspect', historyInput)", f.context))
      }
      if (name.startsWith('usage-fixture-')) {
        assert.deepEqual(f.starts, f.stops, 'Fixture reads and writes must be outside native sampling')
        return structuredClone(await f.change(name.slice('usage-fixture-'.length), args))
      }
      assert.equal(name, 'usage-ui-observe')
      const observation = f.start(args)
      await Promise.race([observation, flush()])
      const index = f.starts.length, uptimeMs = 81 + offset + 5 + index
      f.commit({ queryKey: JSON.stringify([{ ...overviewFilter, endAt: store.current.records[0].completedAt }, 0]) })
      f.presentations.shift().resolve({ uptimeMs, processElapsedMs: uptimeMs - 70, activityElapsedMs: uptimeMs - 75,
        memorySamples: [{ clock: 'android-uptime', atMs: 85 + offset, bytes: 1024 * index }] })
      offset += 100
      return structuredClone(await observation)
    },
  }
  return { store, original, options, events, commands, f }
}

async function historyBatch(store) {
  const history = { fixtureId: 'b'.repeat(32), expectedMessages: 1000 }
  let rows = [], selected = null
  const historyStore = {
    async readActiveSelection() { return selected },
    async loadReplacementSnapshot() { return rows },
    async compareAndReplaceSnapshot(next) { rows = next; return true },
  }
  await historyFixture.historyFixtureCommand(historyStore, historyStore, 'seed', history)
  selected = rows[0].id
  const chat = { currentId: selected, hasLoadedHistoryPage: true, historyRows: [{ id: selected }],
    draftConversationIds: new Set(), conversations: structuredClone(rows) }
  const batch = await batchFixture({ chat, historyStore, store })
  batch.options.history = history
  batch.options.shell = command => {
    if (command === 'pidof com.islemind.stage9') return '42'
    if (command === "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'") return 'topResumedActivity=ActivityRecord{123 u0 com.islemind.stage9/.MainActivity t1}'
    throw new Error('Unexpected command: ' + command)
  }
  return { ...batch, chat, rows }
}

test('Usage verifies the hydrated history around all 30 presentations without seeding or timing chat data', async () => {
  const { options, commands, events, store, original } = await historyBatch()
  const result = await collectUsageBatch(options)
  assert.equal(result.nativeQualified, false)
  assert.deepEqual(result.history, options.history)
  assert.equal(result.latency.count, 30)
  assert.deepEqual(commands.map(item => item.name), ['history-fixture-inspect', 'usage-fixture-seed',
    ...Array(30).fill('usage-ui-observe'), 'history-fixture-inspect', 'usage-fixture-remove'])
  const samples = events.filter(event => event.receipt?.androidObservation)
  assert.equal(samples.length, 30)
  for (const { receipt } of samples) {
    assert.deepEqual(receipt.androidObservation.workload, { usageRecords: 101, historyMessages: 1000 })
    assert.equal(receipt.history.conversationId, 'stage9-history-v1-' + options.history.fixtureId + '-1000')
  }
  assert.doesNotMatch(JSON.stringify(events), /Offline sample/)
  assert.deepEqual(structuredClone(store.current), original)
})

test('a stale history launch blocks the Usage seed', async () => {
  const { options, commands, store } = await historyBatch()
  await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
    const receipt = await options.command(name, args)
    if (name === 'history-fixture-inspect') receipt.startupReference.pid++
    return receipt
  } }), /another startup/)
  assert.deepEqual(commands.map(item => item.name), ['history-fixture-inspect'])
  assert.equal(store.writes, 0)
})

test('a chat change while the native Usage presentation is pending invalidates the timed sample', async () => {
  const { f, options, chat } = await historyBatch()
  const history = { conversationId: chat.currentId, activeMessages: options.history.expectedMessages, historyRows: 1 }
  await f.change('seed', workload)
  const pending = f.start({ sampleId: 'sample-history', ...workload, history })
  await flush()
  f.commit()
  chat.conversations[0].messages.pop()
  f.presentations.shift().resolve(rendered)
  await assert.rejects(pending, /lost its active history/)
  assert.deepEqual(f.stops, f.starts)
  await f.change('remove', workload)
})

test('Usage rejects 1000 empty bodies at presentation even with the original IDs, count and storage', async () => {
  const { f, options, chat, rows } = await historyBatch()
  const history = { conversationId: chat.currentId, activeMessages: options.history.expectedMessages, historyRows: 1 }
  await f.change('seed', workload)
  const pending = f.start({ sampleId: 'sample-history', ...workload, history })
  await flush()
  f.commit()
  for (const message of chat.conversations[0].messages) message.content = ''
  f.presentations.shift().resolve(rendered)
  await assert.rejects(pending, /history fixture changed/)
  assert.equal(rows[0].messages.filter(m => m.content).length, 1000)
  assert.deepEqual(f.stops, f.starts)
  await f.change('remove', workload)
})

test('Usage takes the final heap reading before rechecking live message content', async () => {
  const { f, options, chat } = await historyBatch()
  const history = { conversationId: chat.currentId, activeMessages: options.history.expectedMessages, historyRows: 1 }
  await f.change('seed', workload)
  const pending = f.start({ sampleId: 'sample-history', ...workload, history })
  await flush()
  f.commit()
  const message = chat.conversations[0].messages[0], { content } = message
  Object.defineProperty(message, 'content', { get() { f.context.performance.memory.usedJSHeapSize = 1800; return content } })
  f.context.performance.memory.usedJSHeapSize = 1200
  f.presentations.shift().resolve(rendered)
  const receipt = await pending
  assert.equal(receipt.memoryAfter.usedJSHeapSize, 1200)
  assert.equal(f.context.performance.memory.usedJSHeapSize, 1800)
  await f.change('remove', workload)
})

for (const change of ['active history', 'message body', 'stored history', 'sample history', 'unmeasured events']) {
  test('Usage rejects changed ' + change + ' but restores only its own seed', async () => {
    const { options, commands, store, original, chat, rows, f } = await historyBatch()
    await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
      const receipt = await options.command(name, args)
      if (name === 'usage-ui-observe' && f.starts.length === 1) {
        if (change === 'active history') chat.conversations[0].messages.pop()
        if (change === 'message body') chat.conversations[0].messages[500].content = ''
        if (change === 'stored history') rows[0].messages[0].content = 'Changed fixture'
        if (change === 'sample history') receipt.history = { ...receipt.history, conversationId: 'old' }
        if (change === 'unmeasured events') receipt.androidObservation.workload.streamEvents = 17
      }
      return receipt
    } }), /history|workload/i)
    assert.equal(f.starts.length, change === 'stored history' ? 30 : 1)
    assert.equal(commands.at(-1).name, 'usage-fixture-remove')
    assert.deepEqual(structuredClone(store.current), original)
  })
}

async function retainedBatch() {
  const store = usageStore(), previous = await readyFixture({ store })
  const { seededAt } = await previous.change('seed', workload)
  const batch = await historyBatch(store)
  batch.options.usage = { ...workload, seededAt }
  return batch
}

test('retained Usage rejects a changed request start before sampling even with all original row IDs and counts', async () => {
  const { options, store, commands, f } = await retainedBatch()
  const rows = store.current.records
  // The portable snapshot still sorts by occurrence, but this request now
  // falls off the first 100 requests and into a different statistics bucket.
  rows[0].execution.requestStartedAt = rows.at(-1).occurredAt - 86_400_000
  const changed = structuredClone(store.current)
  await assert.rejects(collectUsageBatch(options), /Usage fixture identity changed/)
  assert.deepEqual(commands.map(c => c.name), ['history-fixture-inspect', 'usage-fixture-inspect'])
  assert.equal(f.starts.length, 0)
  assert.equal(f.routes.length, 0)
  assert.equal(store.writes, 1)
  assert.deepEqual(structuredClone(store.current), changed)
})

test('one retained Usage observation can be checked offline against the preceding stream end', async () => {
  const { options, chat } = await retainedBatch()
  const history = { conversationId: chat.currentId, activeMessages: 1000, historyRows: 1 }
  const sampleId = 'usage-sample-1'
  const receipt = await options.command('usage-ui-observe', { sampleId, history, ...workload })
  const context = { sampleId, history, usage: options.usage, startupReference: receipt.startupReference,
    activityStart: 75, previousEnd: 81, sequence: 0 }
  const original = structuredClone({ receipt, context })
  assert.deepEqual(validateUsageObservation(receipt, context), {
    sample: { ...receipt.androidObservation, runId: options.status.runId, sampleId,
      hermesHeapEndpoints: { beforeUsedBytes: 1024, afterUsedBytes: 1024 } },
    metrics: { latencyMs: 6, maxObservedMemoryBytes: 1024, maxUnobservedGapMs: 4 }, attempt: 1,
  })
  assert.deepEqual({ receipt, context }, original)
  for (const overrides of [{ history: undefined }, { usage: undefined }, { previousEnd: 82 }, { sequence: 1 },
    { usage: { ...options.usage, seededAt: options.usage.seededAt + 1 } }]) {
    assert.throws(() => validateUsageObservation(receipt, { ...context, ...overrides }))
  }
})

test('a reused Usage snapshot survives two batches, with distinct samples and no write or cleanup', async () => {
  const { options, original, store, events, commands } = await retainedBatch()
  for (let i = 0; i < 2; i++) {
    const result = await collectUsageBatch(options)
    assert.equal(result.nativeQualified, false)
    assert.equal(result.retainedSeededAt, options.usage.seededAt)
    assert.deepEqual(result.fixture, workload)
  }
  const samples = events.filter(event => event.receipt?.androidObservation)
  assert.equal(new Set(samples.map(event => event.receipt.sampleId)).size, 60)
  assert.deepEqual(samples[0].receipt.androidObservation.workload, { historyMessages: 1000, usageRecords: 101 })
  assert.deepEqual(commands.filter(c => c.name.startsWith('usage-fixture-')).map(c => c.name), Array(4).fill('usage-fixture-inspect'))
  assert.equal(store.writes, 1)
  assert.deepEqual(structuredClone(store.current), original)
})

for (const reason of ['missing timestamp', 'different size', 'different seed', 'stale launch', 'changed after sample', 'UI failed']) {
  test('retained Usage never seeds or removes on ' + reason, async () => {
    const { options, store, f, commands } = await retainedBatch()
    if (reason === 'missing timestamp') delete options.usage.seededAt
    if (reason === 'different size') options.usage.expectedRecords++
    if (reason === 'different seed') options.usage.seededAt++
    await assert.rejects(collectUsageBatch({ ...options, async command(name, input) {
      if (name === 'usage-ui-observe' && reason === 'UI failed') throw new Error('UI failed')
      const receipt = await options.command(name, input)
      if (name === 'usage-fixture-inspect' && reason === 'stale launch') receipt.startupReference.pid++
      if (name === 'usage-ui-observe' && f.starts.length === 30) store.current.records.at(-1).execution.logicalRequestId = 'changed'
      return receipt
    } }), /Usage|UI failed/)
    assert.equal(f.starts.length, reason === 'changed after sample' ? 30 : 0)
    assert.equal(commands.some(c => ['usage-fixture-seed', 'usage-fixture-remove'].includes(c.name)), false)
    assert.equal(store.writes, 1)
  })
}

test('a paused snapshot read cannot certify a retained fixture after returning to the foreground', async () => {
  const { f, store } = await retainedBatch()
  const pending = deferred()
  store.load = () => pending.promise
  const inspection = f.change('inspect', workload)
  f.transition('background')
  f.transition('active')
  pending.resolve(store.current)
  await assert.rejects(inspection, /interrupted/)
  assert.equal((await f.change('inspect', workload)).state, 'verified')
  assert.equal(store.writes, 1)
})

test('Usage batch drives the isolated entry 30 times, retains raw samples and restores exactly its seed', async () => {
  const { store, original, options, events, commands, f } = await batchFixture()
  const result = await collectUsageBatch(options)
  assert.equal(result.nativeQualified, false)
  assert.equal(result.scenario, 'usage-load')
  assert.deepEqual(result.latency, { count: 30, minMs: 6, maxMs: 35, p50Ms: 20, p95Ms: 34, percentileMethod: 'nearest-rank' })
  assert.equal(result.maxObservedMemoryBytes, 30720)
  assert.equal(result.memoryObservation.singleReadingWindows, 30)
  assert.deepEqual(result.memoryObservation.windowMaxima, { p50Bytes: 15 * 1024, p95Bytes: 29 * 1024,
    percentileMethod: 'nearest-rank', maxSampleId: events.at(-2).receipt.sampleId })
  assert.equal(result.maxUnobservedGapMs, 31)
  assert.equal(events.length, 33)
  assert.deepEqual(events[0].fixture, commands[0].args)
  assert.equal(events[1].receipt.state, 'seeded')
  assert.equal(events.at(-1).receipt.state, 'removed')
  assert.equal(new Set(events.slice(2, -1).map(event => event.receipt.sampleId)).size, 30)
  assert.deepEqual(events[2].receipt.androidObservation.workload, { usageRecords: 101 })
  assert.deepEqual(commands.at(-1).args, commands[0].args)
  assert.deepEqual(f.stops, f.starts)
  assert.deepEqual(structuredClone(store.current), original)
})

test('Usage reports a signed endpoint change and never turns unavailable heap data into zero', async () => {
  const { options, events } = await batchFixture()
  let count = 0
  const result = await collectUsageBatch({ ...options, async command(name, args) {
    const receipt = await options.command(name, args)
    if (name === 'usage-ui-observe') {
      count++
      receipt.memoryAfter.usedJSHeapSize = count === 2 ? 900 : count === 3 ? null : 800
    }
    return receipt
  } })
  assert.deepEqual(result.hermesHeapEndpoints, { scope: events[2].receipt.memoryScope, validPairs: 29, missingPairs: 1,
    maxDelta: { sampleId: events[3].receipt.sampleId, beforeUsedBytes: 1024, afterUsedBytes: 900, deltaBytes: -124 } })
})

test('Usage batch rejects a stale launch, non-offline package or invalid workload before sending any command', async () => {
  const { options, commands, events } = await batchFixture()
  for (const overrides of [{ startup: { ...options.startup, id: 'retired' } },
    { status: { ...options.status, package: 'com.islemind.stage9.network' } }, { status: undefined },
    { startup: { ...options.startup, value: { ...options.startup.value, initialErrors: 1 } } },
    { expectedRecords: 0 }, { expectedRecords: 10001 }, { history: {} },
    { history: { fixtureId: 'b'.repeat(32), expectedMessages: 10001 } }]) {
    await assert.rejects(collectUsageBatch({ ...options, ...overrides }))
  }
  assert.deepEqual(commands, [])
  assert.deepEqual(events, [])
})

for (const patch of [{ mode: 'bench' }, { processStartUptimeMs: 71 }]) {
  test('Usage refuses a mismatched ' + Object.keys(patch)[0] + ' before writing a fixture', async () => {
    const { options, commands, events } = await batchFixture()
    await assert.rejects(collectUsageBatch({ ...options, status: { ...options.status, ...patch } }))
    assert.deepEqual(commands, [])
    assert.deepEqual(events, [])
  })
}

for (const [reason, mutate] of [
  ['wrong fixture', result => { result.seededAt++ }],
  ['wrong sample', result => { result.sampleId = 'other' }],
  ['wrong process', result => { result.startupReference.pid++ }],
  ['missing font proof', result => { delete result.startupReference.fontsLoaded }],
  ['missing foreground proof', result => { delete result.lifecycleScope }],
  ['interrupted foreground', result => { result.lifecycleScope = 'interrupted' }],
  ['unfinished pricing', result => { result.pricingState = 'loading' }],
  ['another overview page', result => { result.queryKey = JSON.stringify([{ ...overviewFilter, endAt: result.seededAt }, 100]) }],
  ['excluded newest request', result => { result.queryKey = JSON.stringify([{ ...overviewFilter, endAt: result.seededAt - 10 }, 0]) }],
  ['another sample presentation', result => { result.presented.commandId = 'old-2' }],
  ['restarted attempt counter', result => { result.presented.commandId = result.sampleId + '-1' }],
  ['different presentation clock', result => { result.presented.clock = 'hermes-performance-now' }],
  ['changed process start with the same PID', result => { result.presented.processElapsedMs-- }],
  ['recreated Activity between samples', result => { result.presented.activityElapsedMs = result.presented.uptimeMs - 123 }],
  ['expired sampler', result => {
    const end = result.androidObservation.start.atMs + 30000
    Object.assign(result.presented, { uptimeMs: end, activityElapsedMs: end - 75, processElapsedMs: end - 70 })
    result.androidObservation.end.atMs = end
  }],
  ['overlapping intervals', result => { result.androidObservation.start.atMs = 81 }],
  ['zero-duration presentation', result => {
    const { start, end, memorySamples } = result.androidObservation
    start.atMs = memorySamples[0].atMs = end.atMs
  }],
  ['missing memory', result => { result.androidObservation.memorySamples = [] }],
  ['invalid Hermes heap', result => { result.memoryAfter.usedJSHeapSize = '1024' }],
  ['changed sampler', result => { result.androidObservation.memorySampleIntervalMs++ }],
]) {
  test('Usage batch retains prior observations, rejects ' + reason + ' and cleans up without replacement samples', async () => {
    const { store, original, options, events, commands } = await batchFixture()
    await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
      const receipt = await options.command(name, args)
      if (name === 'usage-ui-observe' && commands.length === 3) mutate(receipt)
      return receipt
    } }))
    assert.equal(commands.length, 4)
    assert.equal(events[2].receipt.androidObservation.memorySamples.length, 1)
    assert.equal(events[3].stage, events[4].stage)
    assert.ok(events[4].error)
    assert.equal(events[5].receipt.state, 'removed')
    assert.deepEqual(structuredClone(store.current), original)
  })
}

test('Usage requires the original startup Activity even on the first presentation', async () => {
  const { store, original, options, commands } = await batchFixture()
  await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
    const receipt = await options.command(name, args)
    if (name === 'usage-ui-observe') receipt.presented.activityElapsedMs = receipt.presented.uptimeMs - 81
    return receipt
  } }), /Activity/)
  assert.equal(commands.length, 3)
  assert.equal(commands.at(-1).name, 'usage-fixture-remove')
  assert.deepEqual(structuredClone(store.current), original)
})

test('Usage rejects an incorrect fixed delay even on the first receipt and restores the fixture', async () => {
  const { store, original, options, commands } = await batchFixture()
  await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
    const receipt = await options.command(name, args)
    if (name === 'usage-ui-observe') receipt.androidObservation.memorySampleIntervalMs = 1
    return receipt
  } }), /Usage PSS sampler/)
  assert.equal(commands.length, 3)
  assert.equal(commands.at(-1).name, 'usage-fixture-remove')
  assert.deepEqual(structuredClone(store.current), original)
})

test('Usage batch can restore an acknowledged write even when its seed reply is lost', async () => {
  const { store, original, options, commands, events } = await batchFixture()
  const lost = new Error('seed reply lost')
  await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
    const receipt = await options.command(name, args)
    if (name === 'usage-fixture-seed') throw lost
    return receipt
  } }), error => error === lost)
  assert.deepEqual(commands.map(item => item.name), ['usage-fixture-seed', 'usage-fixture-remove'])
  assert.deepEqual(events[0].fixture, commands[1].args)
  assert.deepEqual(structuredClone(store.current), original)
})

test('Usage batch keeps both the original observation error and a refused cleanup after a concurrent write', async () => {
  const { store, options, events } = await batchFixture()
  const failure = new Error('observation failed')
  await assert.rejects(collectUsageBatch({ ...options, async command(name, args) {
    if (name === 'usage-ui-observe') {
      store.current.records[0].id = 'changed-by-another-owner'
      throw failure
    }
    return options.command(name, args)
  } }), error => error instanceof AggregateError && error.errors[0] === failure && /identity changed/.test(error.errors[1]))
  assert.equal(events.filter(event => event.error).length, 2)
  assert.equal(events.at(-1).stage, 'remove')
  assert.equal(store.writes, 1)
  assert.equal(store.current.records[0].id, 'changed-by-another-owner')
})

test('Usage fixture mutations require successful startup and the offline, foreground, mounted full app', async () => {
  const store = usageStore()
  for (const options of [{ mode: 'bench' }, { packageName: 'com.islemind.stage9.network' }, { initialState: 'inactive' },
    { initialState: 'background' }, { initialErrors: 1 }, { unmount: true }]) {
    const f = fixture({ ...options, store })
    const dispose = await f.ready(options.initialErrors)
    if (options.unmount) dispose()
    for (const action of ['seed', 'remove']) await assert.rejects(f.change(action, workload), /offline isolated|ready foreground/)
  }
  const f = fixture({ store })
  await assert.rejects(f.change('seed', workload), /ready foreground/)
  assert.equal(store.reads, 0)
  assert.equal(store.writes, 0)
})

test('Usage fixture rejects unknown inputs and invalid sizes before reading storage', async () => {
  const store = usageStore(), f = fixture({ store })
  await f.ready()
  for (const patch of [{ fixtureId: 'wrong' }, { database: 'other.db' }, { records: [] },
    ...[0, -1, 1.1, '101', null, 10001].map(expectedRecords => ({ expectedRecords }))]) {
    for (const action of ['seed', 'remove']) await assert.rejects(f.change(action, { ...workload, ...patch }), /32-hex/)
  }
  assert.equal(store.reads, 0)
  assert.equal(store.writes, 0)
})

test('an interrupted Usage fixture write is cancelled and releases admission for the next command', async () => {
  const store = usageStore(), f = fixture({ store }), gate = deferred(), replace = store.replace
  await f.ready()
  store.replace = async (...args) => { await gate.promise; await replace.apply(store, args) }
  const pending = f.change('seed', workload)
  await flush()
  await assert.rejects(f.start(), /already active/)
  await assert.rejects(f.change('seed', workload), /already active/)
  f.transition('background')
  f.transition('active')
  gate.resolve()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(store.writes, 0)
  await f.change('seed', workload)
  assert.equal(store.writes, 1)
})

test('Usage observation waits for data, pricing and the current native presentation reply', async () => {
  const f = await readyFixture(), pending = f.start()
  await flush()
  f.commit({ state: 'loading' })
  f.commit({ pricingState: 'loading' })
  f.commit({ commandId: 'another-command' })
  assert.equal(f.presentations.length, 0)
  assert.equal(f.routes.length, 1)
  assert.equal(f.routes[0].pathname, '/settings/usage')
  assert.equal(f.routes[0].params.range, 'all')
  f.commit()
  assert.equal(f.presentations.length, 1)
  assert.equal(f.timers.size, 1)
  f.setClock(45)
  f.presentations[0].resolve(rendered)
  const result = await pending
  assert.equal(result.schema, 'islemind.native-usage-ui-observation.v1')
  assert.equal(result.nativeQualified, false)
  assert.equal(result.sampleId, 'sample-1')
  assert.equal(result.runId, 'synthetic-usage-run')
  assert.deepEqual(structuredClone(result.startupReference), { runId: result.runId, pid: 42,
    clock: 'android-uptime', uptimeMs: 80, processStartUptimeMs: 70, fontsLoaded: true })
  assert.equal(result.startAtMs, 10)
  assert.equal(result.endAtMs, 45)
  assert.equal(result.totalRecords, 1)
  assert.equal(result.pageRecords, 1)
  assert.equal(result.queryKey, overviewKey)
  assert.equal(result.activeTab, 'overview')
  assert.equal(result.endPhase, 'usage-data-presented')
  assert.match(result.memoryScope, /does not observe in-operation peaks/)
  assert.equal(result.clock, 'hermes-performance-now')
  assert.equal(result.presented.memorySamples, undefined)
  const observation = structuredClone(result.androidObservation)
  assert.equal(observation.scenario, 'usage-load')
  assert.deepEqual(observation.workload, { usageRecords: 1 })
  assert.deepEqual(observation.start, { clock: 'android-uptime', atMs: 81, phase: 'usage-load-start' })
  assert.deepEqual(observation.end, { clock: 'android-uptime', atMs: 100, phase: 'usage-data-presented' })
  assert.deepEqual([observation.pidBefore, observation.pidAfter], [42, 42])
  assert.equal(observation.memorySampleIntervalMs, 100)
  assert.match(observation.memorySampler, /Debug.getPss/)
  assert.deepEqual(observation.memorySamples, [{ clock: 'android-uptime', atMs: 85, bytes: 1024 }])
  assert.deepEqual(f.starts, [f.routes[0].params.stage9CommandId])
  assert.deepEqual(f.stops, f.starts)
  assert.deepEqual(f.writes.map(item => item.name), ['startup'], 'Usage must not write another startup receipt')
  assert.equal(f.timers.size, 0)
})

test('unmounted or superseded Usage commits cannot settle a later native reply', async () => {
  const f = await readyFixture(), pending = f.start()
  await flush()
  const dispose = f.commit()
  dispose()
  f.commit()
  let settled = false
  void pending.then(() => { settled = true })
  f.presentations[0].resolve(rendered)
  await flush()
  assert.equal(settled, false)
  assert.deepEqual(f.stops, [], 'a provisional commit cannot stop the active process sampler')
  f.presentations[1].resolve(rendered)
  await pending
  assert.deepEqual(f.stops, f.starts)
})

for (const reason of ['timeout', 'background', 'unmount']) {
  test(`${reason} during native Usage sampling startup cannot navigate or stop the next attempt`, async () => {
    const gate = deferred()
    const f = fixture({ samplingStart: start => f.starts.length === 1 ? gate.promise.then(() => start) : start })
    const unmount = await f.ready()
    const rejected = assert.rejects(f.start(), reason === 'timeout' ? /timed out/ : /interrupted/)
    await flush()
    assert.equal(f.starts.length, 1)
    if (reason === 'timeout') f.expire()
    else if (reason === 'unmount') unmount()
    else f.transition('background')
    await rejected
    assert.deepEqual(f.stops, f.starts)
    assert.equal(f.timers.size, 0)
    assert.equal(f.routes.length, 0)
    if (reason === 'unmount') f.commitRoot()
    f.transition('active')
    const next = f.start()
    gate.resolve()
    await flush()
    assert.equal(f.routes.length, 1)
    assert.equal(f.routes[0].params.stage9CommandId, f.starts[1])
    assert.deepEqual(f.stops, [f.starts[0]])
    f.commit()
    f.presentations[0].resolve(rendered)
    await next
    assert.deepEqual(f.stops, f.starts)
  })
}

test('Usage refuses an incomplete or stale native start and stops before navigation', async () => {
  for (const patch of [{ pid: 0 }, { pid: 43 }, { clock: 'hermes-performance-now' }, { commandId: 'old' },
    { uptimeMs: NaN }, { uptimeMs: 79 }, { memorySampleIntervalMs: 0 }]) {
    const f = await readyFixture({ samplingStart: start => ({ ...start, ...patch }) })
    const rejected = assert.rejects(f.start(), /sampling start/)
    await flush()
    if (f.routes.length) { f.commit(); f.presentations[0].resolve(rendered) }
    await rejected
    assert.deepEqual(f.stops, f.starts)
    assert.equal(f.timers.size, 0)
    assert.equal(f.routes.length, 0)
  }
})

test('a new launch or process cannot take ownership of a pending Usage presentation', async () => {
  for (const change of [{ runId: 'replacement' }, { processStartUptimeMs: 71 }]) {
    const f = await readyFixture(), rejected = assert.rejects(f.start(), /ready foreground/)
    await flush()
    f.commit()
    Object.assign(f.native, change)
    f.presentations[0].resolve(rendered)
    await rejected
    assert.deepEqual(f.stops, f.starts)
    assert.equal(f.timers.size, 0)
  }
})

test('Usage rejects cross-process, stale, mixed clock, out-of-interval and missing native observations', async () => {
  const point = { clock: 'android-uptime', atMs: 87, bytes: 1024 }
  for (const patch of [{ commandId: 'older' }, { pid: 50 }, { clock: 'hermes-performance-now' }, { uptimeMs: 80 },
    { uptimeMs: 81, processElapsedMs: 11, activityElapsedMs: 6, memorySamples: [{ ...point, atMs: 81 }] },
    { processElapsedMs: 29 }, { activityElapsedMs: 31 }, { processElapsedMs: 30.1 },
    { memorySamples: [] }, { memorySamples: undefined }, { memorySamples: [point, { ...point, atMs: 83 }] },
    ...[{ clock: 'wall' }, { atMs: 80 }, { atMs: 101 }, { bytes: 0 }, { bytes: 1.5 }]
      .map(change => ({ memorySamples: [{ ...point, ...change }] }))]) {
    const f = await readyFixture(), rejected = assert.rejects(f.start(), /native Usage/)
    await flush()
    f.commit()
    f.presentations[0].resolve({ ...rendered, ...patch })
    await rejected
    assert.deepEqual(f.stops, f.starts)
    assert.equal(f.timers.size, 0)
  }
})

for (const detail of [{ state: 'error' }, { pricingState: 'error' }]) {
  test(`Usage ${Object.keys(detail)[0]} errors reject instead of measuring successful presentation`, async () => {
    const f = await readyFixture(), pending = f.start()
    const rejected = assert.rejects(pending, /failed to load/)
    await flush()
    f.commit(detail)
    await rejected
    assert.equal(f.presentations.length, 0)
    assert.equal(f.timers.size, 0)
  })
}

for (const detail of [{ totalRecords: 2 }, { attemptCount: 2 }, { totalRequests: 0 }, { totalRequests: 2 },
  { pageRecords: 0 }, { pageRecords: 2 }, { pageRecords: 101 }]) {
  test(`Usage rejects mismatched committed data ${JSON.stringify(detail)}`, async () => {
    const f = await readyFixture(), pending = f.start()
    const rejected = assert.rejects(pending, /does not match the fixture/)
    await flush()
    f.commit(detail)
    await rejected
    assert.equal(f.presentations.length, 0)
  })
}

test('seeded Usage requires one logical request per row even if page one is still full', async () => {
  const store = usageStore(), f = fixture({ store })
  await f.ready()
  await f.change('seed', workload)
  const pending = f.start({ sampleId: 'grouped', ...workload })
  const rejected = assert.rejects(pending, /does not match the fixture/)
  await flush()
  f.commit({ totalRequests: 100 })
  await rejected
  assert.equal(f.presentations.length, 0)
  assert.deepEqual(f.stops, f.starts)
  await f.change('remove', workload)
})

for (const detail of [
  { activeTab: 'requests' }, { queryKey: JSON.stringify([overviewFilter, 100]) },
  { queryKey: JSON.stringify([overviewFilter, '0']) }, { queryKey: JSON.stringify([overviewFilter, 0, 0]) },
  ...[{ startAt: 1 }, { includeEstimated: true }, { providerIds: ['synthetic'] }, { statuses: ['success'] },
    { endAt: null }, { endAt: -1 }].map(change => ({ queryKey: JSON.stringify([{ ...overviewFilter, ...change }, 0]) })),
]) {
  test('Usage rejects an equally full page for the wrong query ' + JSON.stringify(detail), async () => {
    const records = Array.from({ length: 201 }, (_, index) => ({ id: 'stage9-usage-' + index }))
    const f = await readyFixture({ records }), pending = f.start()
    const rejected = assert.rejects(pending, /first unfiltered all-time Usage overview/)
    await flush()
    f.commit(detail)
    await rejected
    assert.equal(f.presentations.length, 0)
    assert.equal(f.timers.size, 0)
    assert.deepEqual(f.stops, f.starts)
  })
}

test('native presentation failure rejects Usage and releases the observation slot', async () => {
  const f = await readyFixture(), pending = f.start()
  const rejected = assert.rejects(pending, /synthetic presentation failure/)
  await flush()
  f.commit()
  f.presentations[0].reject(new Error('synthetic presentation failure'))
  await rejected
  assert.deepEqual(f.stops, f.starts)
  assert.equal(f.timers.size, 0)
})

test('timeout and repeated sample IDs cannot associate a late old commit with a new attempt', async () => {
  const f = await readyFixture(), first = f.start()
  const rejected = assert.rejects(first, /timed out/)
  await flush()
  const oldCommandId = f.routes[0].params.stage9CommandId
  f.commit()
  f.expire()
  await rejected
  assert.deepEqual(f.stops, [oldCommandId])
  const second = f.start()
  await flush()
  const newCommandId = f.routes[1].params.stage9CommandId
  assert.notEqual(newCommandId, oldCommandId, 'the staged screen key must remount even when a sample ID is reused')
  f.commit({ commandId: oldCommandId })
  f.presentations[0].resolve(rendered)
  await flush()
  assert.equal(f.presentations.length, 1, 'an old screen callback must not claim the new attempt')
  assert.deepEqual(f.stops, [oldCommandId])
  f.commit()
  f.presentations[1].resolve(rendered)
  await second
  assert.deepEqual(f.stops, f.starts)
})

test('the observation slot is reserved before asynchronous fixture reads', async () => {
  const preflight = deferred(), f = await readyFixture({ preflight }), first = f.start()
  await flush()
  assert.deepEqual(f.starts, [], 'native sampling excludes fixture reads')
  const second = f.start({ sampleId: 'second', expectedRecords: 1 })
  let secondError
  void second.catch(error => { secondError = error })
  preflight.resolve()
  await flush()
  assert.match(String(secondError), /already active/)
  assert.equal(f.routes.length, 1)
  f.commit()
  f.presentations[0].resolve(rendered)
  await first
})

test('fixture verification checks every record, not only the first synthetic ID', async () => {
  const f = await readyFixture({ records: [{ id: 'stage9-usage-0' }, { id: 'not-a-qualification-fixture' }] })
  const rejected = assert.rejects(f.start(), /synthetic fixture/)
  await flush()
  if (f.routes.length) { f.commit(); f.presentations[0].resolve(rendered) }
  await rejected
  assert.equal(f.routes.length, 0)
  assert.equal(f.presentations.length, 0)
  assert.equal(f.timers.size, 0)
})

test('fixture preflight is excluded from the UI duration and a failed preflight releases admission', async () => {
  const preflight = deferred(), f = await readyFixture({ preflight })
  const rejected = assert.rejects(f.start({ sampleId: 'bad-count', expectedRecords: 2 }), /synthetic fixture/)
  preflight.resolve()
  await rejected
  f.setClock(80)
  const pending = f.start()
  await flush()
  f.commit()
  f.setClock(100)
  f.presentations[0].resolve(rendered)
  const result = await pending
  assert.equal(result.startAtMs, 80)
  assert.equal(result.endAtMs, 100)
})

for (const initialState of ['inactive', 'background', null]) {
  test(`Usage observations starting in ${initialState} do not read fixtures or navigate`, async () => {
    const f = fixture({ initialState }), rejected = assert.rejects(f.start(), /foreground/)
    await flush()
    if (f.routes.length) { f.commit(); f.presentations[0].resolve(rendered) }
    await rejected
    assert.equal(f.reads.length, 0)
    assert.equal(f.routes.length, 0)
  })
}

test('background and foreground during preflight invalidate the attempt before UI measurement starts', async () => {
  const preflight = deferred(), f = await readyFixture({ preflight }), rejected = assert.rejects(f.start(), /interrupted/)
  await flush()
  f.transition('background')
  f.transition('active')
  preflight.resolve()
  await flush()
  if (f.routes.length) { f.commit(); f.presentations[0].resolve(rendered) }
  await rejected
  assert.equal(f.routes.length, 0)
  assert.equal(f.presentations.length, 0)
  assert.equal(f.timers.size, 0)
})

for (const state of ['inactive', 'background']) {
  test(`${state} interrupts a pending native reply without treating it as ordinary Usage latency`, async () => {
    const f = await readyFixture(), first = f.start(), rejected = assert.rejects(first, /interrupted/)
    await flush()
    f.commit()
    f.transition(state)
    await flush()
    f.presentations[0].resolve(rendered)
    await rejected
    assert.equal(f.timers.size, 0)
    f.transition('active')
    const second = f.start()
    await flush()
    f.commit()
    f.presentations[1].resolve(rendered)
    const result = await second
    assert.equal(result.lifecycleScope, 'uninterrupted-active-app')
  })
}

test('a duplicate active event does not invalidate an uninterrupted Usage observation', async () => {
  const f = await readyFixture(), pending = f.start()
  await flush()
  f.transition('active')
  f.commit()
  f.presentations[0].resolve(rendered)
  await pending
  assert.equal(f.timers.size, 0)
})

test('a late ready callback in the interruption turn cannot dispatch a native presentation', async () => {
  const f = await readyFixture(), rejected = assert.rejects(f.start(), /interrupted/)
  await flush()
  f.transition('background')
  f.commit()
  await rejected
  assert.equal(f.presentations.length, 0)
})

for (const input of [{ sampleId: '', expectedRecords: 1 }, { sampleId: 'a'.repeat(161), expectedRecords: 1 },
  { sampleId: 'sample', expectedRecords: 0 }, { sampleId: 'sample', expectedRecords: 10001 }]) {
  test(`invalid bounded Usage input ${input.sampleId.length}/${input.expectedRecords} does not read or navigate`, async () => {
    const f = await readyFixture()
    await assert.rejects(f.start(input), /sample ID|1-10000/)
    assert.equal(f.reads.length, 0)
    assert.equal(f.routes.length, 0)
  })
}

test('qualification Usage refuses the production package and the non-app entry', async () => {
  assert.throws(() => fixture({ packageName: 'com.islemind.app' }), /non-isolated package/)
  const f = fixture({ mode: 'probe' })
  await assert.rejects(f.start(), /isolated full ExpoRoot/)
  assert.equal(f.reads.length, 0)
})

for (const [endAt, presented] of [[NaN, rendered], [9, rendered], [45, { ...rendered, activityElapsedMs: -1 }]]) {
  test(`invalid Usage timing ${endAt}/${presented.activityElapsedMs} is not a successful observation`, async () => {
    const f = await readyFixture(), pending = f.start()
    const rejected = assert.rejects(pending, /timing|clock/)
    await flush()
    f.commit()
    f.setClock(endAt)
    f.presentations[0].resolve(presented)
    await rejected
  })
}

function stagedUsageCommit() {
  const ast = parseTypeScriptModule(instrumentQualificationUsageScreen(screenSource), screenFile)
  const screen = ast.program.body.find(node => node.type === 'ExportNamedDeclaration' && node.declaration?.id?.name === 'UsageStatisticsScreen').declaration
  const effect = screen.body.body.find(node => node.type === 'ExpressionStatement'
    && node.expression?.callee?.name === 'useLayoutEffect'
    && JSON.stringify(node).includes('__stage9UsageCommitted'))
  const generate = require('@babel/generator').default
  const body = transformTypeScriptModule(generate(effect).code, screenFile)
  return new Function('useLayoutEffect', 'globalThis', 'stage9CommandId', 'screenState', 'pricingState', 'activeTab', 'queryKey', 'snapshot', body)
}

test('the staged real Usage screen announces its committed query/data/pricing and returns synchronous cleanup', () => {
  const execute = stagedUsageCommit(), effects = [], observations = []
  const dispose = () => undefined
  execute(work => effects.push(work), { __stage9UsageCommitted(detail) { observations.push(detail); return dispose } },
    'command', 'ready', 'ready', 'overview', overviewKey, { records: { total: 125 }, summary: { requestCount: 123 },
      requests: { total: 115, requests: Array(100).fill({}) } })
  assert.equal(observations.length, 0)
  assert.equal(effects.length, 1)
  assert.equal(effects[0](), dispose)
  assert.deepEqual(observations[0], { commandId: 'command', state: 'ready', pricingState: 'ready',
    activeTab: 'overview', queryKey: overviewKey, totalRecords: 125, attemptCount: 123, totalRequests: 115, pageRecords: 100 })
})

test('the staged real Usage route binds the same current command ID to screen key and callback prop', () => {
  const ast = parseTypeScriptModule(instrumentQualificationUsageRoute(routeSource), routeFile)
  let element
  require('@babel/traverse').default(ast, { JSXOpeningElement(node) {
    if (node.node.name.name === 'UsageStatisticsScreen') element = node.node
  } })
  const generate = require('@babel/generator').default
  for (const value of ['command', undefined, ['not-a-single-value']]) {
    const props = Object.fromEntries(['key', 'stage9CommandId'].map(name => {
      const expression = element.attributes.find(attribute => attribute.name.name === name).value.expression
      return [name, new Function('params', `return ${generate(expression).code}`)({ stage9CommandId: value })]
    }))
    assert.deepEqual(props, { key: typeof value === 'string' ? value : undefined, stage9CommandId: typeof value === 'string' ? value : undefined })
  }
})

test('Usage staging rejects changed, duplicated and already instrumented anchors without changing line endings', () => {
  const screenAnchor = '  useEffect(() => { void refreshPricing() }, [refreshPricing])'
  const routeAnchor = '<UsageStatisticsScreen initialFilters={initial.filters}'
  for (const [source, anchor, instrument] of [[screenSource, screenAnchor, instrumentQualificationUsageScreen],
    [routeSource, routeAnchor, instrumentQualificationUsageRoute]]) {
    assert.throws(() => instrument(source.replace(anchor, '')), /anchor changed/)
    assert.throws(() => instrument(source + '\n' + anchor), /anchor changed/)
    assert.throws(() => instrument(instrument(source)), /uninstrumented source|anchor changed/)
    const unix = instrument(source.replace(/\r\n/g, '\n'))
    assert.equal(unix.includes('\r\n'), false)
    const windows = instrument(source.replace(/\r?\n/g, '\r\n'))
    assert.equal(/(?<!\r)\n/.test(windows), false)
  }
})

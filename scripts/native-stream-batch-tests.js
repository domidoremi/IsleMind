const test = require('node:test')
const assert = require('node:assert/strict')
const { collectStreamHistoryBatch, validateStreamObservation } = require('./native-stream-batch')

const status = Object.freeze({ state: 'ready', package: 'com.islemind.stage9', mode: 'app', hermes: true,
  dev: false, runId: 'stream-history-test', processStartUptimeMs: 900 })
const startup = Object.freeze({ name: 'startup', id: status.runId, value: {
  startupPhase: 'root-navigation-presented', bootstrapReady: true, fontsReady: true, fontsLoaded: true,
  hermes: true, dev: false, initialErrors: 0, startupInterrupted: false, clock: 'android-uptime', pid: 42,
  activityElapsedMs: 50, processElapsedMs: 100, uptimeMs: 1000, jsElapsedMs: 1,
} })
const history = Object.freeze({ fixtureId: 'a'.repeat(32), expectedMessages: 20 })
const usage = Object.freeze({ fixtureId: 'b'.repeat(32), expectedRecords: 100, seededAt: 123456 })
const startupReference = { runId: status.runId, clock: 'android-uptime', pid: 42, uptimeMs: 1000,
  processStartUptimeMs: 900, fontsLoaded: true }
const projection = { conversationId: 'stage9-history-v1-' + history.fixtureId + '-' + history.expectedMessages,
  activeMessages: history.expectedMessages, historyRows: 1 }

function shell(command) {
  if (command === 'pidof com.islemind.stage9') return '42'
  if (command === "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'") return 'mResumedActivity: ActivityRecord{123 u0 com.islemind.stage9/.MainActivity t1}'
  throw new Error('unexpected shell command: ' + command)
}

function inspection(name) {
  if (name === 'history-fixture-inspect') return { schema: 'islemind.native-history-fixture.v1', nativeQualified: false,
    state: 'verified', fixtureId: history.fixtureId, expectedMessages: history.expectedMessages, runId: status.runId,
    processStartUptimeMs: 900, conversationId: projection.conversationId, activeMessages: 20, historyRows: 1, historyMessages: 20,
    startupReference }
  return { schema: 'islemind.native-usage-fixture.v1', nativeQualified: false, state: 'verified', fixtureId: usage.fixtureId,
    expectedRecords: 100, seededAt: usage.seededAt, usageRecords: 100, runId: status.runId, processStartUptimeMs: 900,
    startupReference }
}

function streamReceipt(args, index) {
  const sampleId = args.sampleId
  const uptimeMs = 1500 + index * 550
  const commandId = sampleId + '-' + (index + 1)
  const workload = { historyMessages: 20, usageRecords: 100, streamEvents: 1000 }
  return { schema: 'islemind.native-stream-ui-observation.v1', nativeQualified: false,
    scope: 'isolated-streaming-history-tail', runId: status.runId, processStartUptimeMs: 900, sampleId,
    commandId, startupReference: { ...startupReference }, history: { ...projection },
    usage: { seededAt: usage.seededAt, expectedRecords: 100, fixtureId: usage.fixtureId }, visibleIndex: 19, displayedMessages: 20,
    fixture: 'island-text-v1', batches: 25, eventsPerBatch: 40, batchDelayMs: 16, renderedCodeUnits: 1000,
    finalTextVerified: true, intermediateLayouts: 1, firstIntermediateLayoutBatch: 1, firstIntermediateVisibleIndex: 19,
    presented: { commandId, clock: 'android-uptime', pid: 42, uptimeMs, activityElapsedMs: uptimeMs - 950,
      processElapsedMs: uptimeMs - 900 },
    androidObservation: { scenario: 'stream-refresh', pidBefore: 42, pidAfter: 42,
      start: { clock: 'android-uptime', phase: 'stream-refresh-start', atMs: uptimeMs - 500 },
      end: { clock: 'android-uptime', phase: 'stream-last-batch-presented', atMs: uptimeMs },
      memorySampler: 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)', memorySampleIntervalMs: 100,
      memorySamples: [{ clock: 'android-uptime', atMs: uptimeMs - 500, bytes: 2048 }], workload } }
}

function harness(change) {
  const calls = [], records = []
  let streamIndex = 0
  async function command(name, args) {
    calls.push({ name, args })
    if (name === 'history-fixture-inspect' || name === 'usage-fixture-inspect') {
      assert.deepEqual(args, name === 'history-fixture-inspect' ? history : { fixtureId: usage.fixtureId, expectedRecords: 100 })
      const receipt = inspection(name)
      change?.(receipt, name, streamIndex)
      return receipt
    }
    assert.equal(name, 'stream-history-observe')
    assert.deepEqual(args.history, projection)
    assert.deepEqual(args.usage, usage)
    const receipt = streamReceipt(args, streamIndex++)
    change?.(receipt, name, streamIndex)
    return receipt
  }
  const options = { status, startup, pid: 42, command, shell, history, usage, record: value => records.push(value) }
  return { calls, records, run: overrides => collectStreamHistoryBatch({ ...options, ...overrides }) }
}

test('a single stream observation is bound to the app history and the preceding warm presentation', () => {
  const sampleId = 'stream-' + 'c'.repeat(32) + '-0'
  const receipt = streamReceipt({ sampleId }, 1)
  const context = { sampleId, startupReference, activityStart: 950, history: projection, usage, previousEnd: 1550, sequence: 0 }
  const original = structuredClone({ receipt, context })
  assert.deepEqual(validateStreamObservation(receipt, context), {
    sample: { ...receipt.androidObservation, runId: status.runId, sampleId, hermesHeapEndpoints: null },
    metrics: { latencyMs: 500, maxObservedMemoryBytes: 2048, maxUnobservedGapMs: 500 }, attempt: 2,
  })
  assert.deepEqual({ receipt, context }, original)
  for (const overrides of [{ history: undefined }, { usage: undefined }, { activityStart: undefined },
    { previousEnd: 1551 }, { sequence: 2 }]) {
    assert.throws(() => validateStreamObservation(receipt, { ...context, ...overrides }))
  }
  const bench = { ...receipt, scope: 'isolated-streaming-message-bubble',
    androidObservation: { ...receipt.androidObservation, workload: { streamEvents: 1000 } } }
  assert.throws(() => validateStreamObservation(bench, { ...context, history: undefined, usage: undefined }))
})

test('PSS weights each stream window once even if one has many more readings', async () => {
  const h = harness((receipt, name, index) => {
    if (name !== 'stream-history-observe' || index !== 5) return
    const observation = receipt.androidObservation
    observation.memorySamples = [0, 110, 220, 330, 440].map(offset => ({
      clock: 'android-uptime', atMs: observation.start.atMs + offset, bytes: 8192 }))
  })
  const result = await h.run()
  assert.equal(result.maxObservedMemoryBytes, 8192)
  assert.equal(result.memoryObservation.sampleCount, 34)
  assert.equal(result.memoryObservation.singleReadingWindows, 29)
  assert.deepEqual(result.memoryObservation.windowMaxima, { p50Bytes: 2048, p95Bytes: 2048,
    percentileMethod: 'nearest-rank', maxSampleId: h.calls[6].args.sampleId })
})

test('collects a serial app-mode history and Usage stream batch', async () => {
  const h = harness()
  const result = await h.run()
  assert.equal(result.samples, 30)
  assert.equal(result.nativeQualified, false)
  assert.equal(result.scope, 'isolated-streaming-history-tail')
  assert.equal(result.visibleIndex, 19)
  assert.equal(result.hermesHeapEndpoints.validPairs, 0)
  assert.equal(result.hermesHeapEndpoints.missingPairs, 30)
  assert.equal(result.hermesHeapEndpoints.maxDelta, null)
  assert.equal(result.displayedMessages, 20)
  assert.deepEqual(result.history, projection)
  assert.deepEqual(result.usage, usage)
  assert.deepEqual(result.workload, { historyMessages: 20, usageRecords: 100, streamEvents: 1000 })
  assert.deepEqual(result.startupReference, startupReference)
  assert.equal(result.latency.count, 30)
  assert.equal(result.latency.p95Ms, 500)
  const checks = ['history-fixture-inspect', 'usage-fixture-inspect']
  assert.deepEqual(h.calls.map(call => call.name), [...checks, ...Array(30).fill('stream-history-observe'), ...checks])
  assert.equal(new Set(h.calls.slice(2, -2).map(call => call.args.sampleId)).size, 30)
  assert.equal(h.records.length, 35)
})

for (const [fault, overrides] of Object.entries({
  'odd history': { history: { ...history, expectedMessages: 19 } },
  'missing history': { history: undefined }, 'missing Usage': { usage: undefined },
  'wrong PID': { pid: 43 }, 'wrong mode': { status: { ...status, mode: 'bench' } },
  'invalid startup': { startup: { ...startup, value: { ...startup.value, initialErrors: 1 } } },
})) {
  test('rejects before contacting the app: ' + fault, async () => {
    const h = harness()
    await assert.rejects(h.run(overrides))
    assert.equal(h.calls.length, 0)
  })
}

for (const [fault, change] of Object.entries({
  'development bundle without heap readings': r => { r.hermes = true; r.dev = true },
  'non-Hermes bundle without heap readings': r => { r.hermes = false; r.dev = false },
  'incomplete runtime flags without heap readings': r => { r.hermes = true },
  'wrong workload': r => { r.androidObservation.workload.usageRecords-- },
  'missing history count': r => { delete r.androidObservation.workload.historyMessages },
  'different history': r => { r.history.conversationId += '-old' },
  'different Usage snapshot': r => { r.usage.seededAt++ },
  'tail not visible': r => { r.visibleIndex-- },
  'missing intermediate visibility': r => { delete r.firstIntermediateVisibleIndex },
  'intermediate tail not visible': r => { r.firstIntermediateVisibleIndex-- },
  'truncated list': r => { r.displayedMessages-- },
  'different launch': r => { r.startupReference.uptimeMs-- },
  'replacement Activity since startup': r => { r.presented.activityElapsedMs-- },
  'observation started before startup presentation': r => { r.androidObservation.start.atMs-- },
})) {
  test('stops at first bad history stream sample: ' + fault, async () => {
    const h = harness((receipt, name) => { if (name === 'stream-history-observe') change(receipt) })
    await assert.rejects(h.run())
    assert.equal(h.calls.length, 3)
    assert.equal(h.records.at(-1).stage, h.calls.at(-1).args.sampleId)
    assert.ok(h.records.at(-1).error)
  })
}

for (const fixture of ['history', 'usage']) {
  test('withholds summary when final inspection changes: ' + fixture, async () => {
    const h = harness((receipt, name, count) => {
      if (name === fixture + '-fixture-inspect' && count === 30) receipt.state = 'changed'
    })
    await assert.rejects(h.run(), /inspection did not verify/)
    assert.equal(h.calls.at(-1).name, fixture + '-fixture-inspect')
  })
}

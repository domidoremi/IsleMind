// Isolated foreground streaming: one bench bubble or a verified app history tail.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { assertQualificationStartupReady, qualificationProfile } = require('./native-availability-qualification')
const { expectedHistory, verifyHistory, expectedUsage, verifyUsage } = require('./native-startup-measurement')
const { androidPss, measureNativeInterval } = require('./provider-native-performance-measurements')
const { summarize } = require('./provider-performance-baseline')

function historyContext({ status, startup, pid, command, record, shell, history, usage }) {
  assert(startup?.name === 'startup' && startup.id === status.runId && !startup.error && typeof shell === 'function',
    'Stream history requires the current root-startup receipt')
  assertQualificationStartupReady(startup.value)
  const { clock, uptimeMs, processElapsedMs, activityElapsedMs, fontsLoaded } = startup.value
  const startupReference = { runId: status.runId, clock, pid, uptimeMs, processStartUptimeMs: uptimeMs - processElapsedMs, fontsLoaded }
  assert(startup.value.pid === pid && startupReference.processStartUptimeMs === status.processStartUptimeMs,
    'Stream history status and startup processes differ')
  const expected = expectedHistory(history, command), retained = expectedUsage(usage, command)
  assert(expected && retained && expected.input.expectedMessages % 2 === 0,
    'Stream history requires an even history fixture (2-10000 messages) and a retained Usage fixture')
  return {
    startupReference, activityStart: uptimeMs - activityElapsedMs,
    fixtures: { history: expected.projection, usage: { ...retained.input, seededAt: retained.seededAt } },
    async inspect(stage) {
      record({ stage: 'history-' + stage, receipt: await verifyHistory(expected, startupReference, command, shell) })
      record({ stage: 'usage-' + stage, receipt: await verifyUsage(retained, startupReference, command, shell) })
    },
  }
}

async function runStreamBatch(options, mode) {
  const { status, pid, command, record } = options
  const { runId, processStartUptimeMs } = status ?? {}
  assert(status?.package === qualificationProfile(false).package && status.state === 'ready' && status.mode === mode
    && status.hermes === true && status.dev === false && typeof runId === 'string' && runId.trim() && runId !== 'manual'
    && Number.isSafeInteger(processStartUptimeMs) && processStartUptimeMs >= 0 && Number.isSafeInteger(pid) && pid > 0,
  'Expected a running optimized offline ' + mode)
  const app = mode === 'app' ? historyContext(options) : undefined
  // Verify both borrowed fixtures outside all native intervals. Never seed or remove them here.
  if (app) await app.inspect('before')
  const scope = { schema: 'islemind.native-stream-batch.v1', nativeQualified: false, scenario: 'stream-refresh',
    scope: app ? 'isolated-streaming-history-tail' : 'isolated-streaming-message-bubble',
    runId, processStartUptimeMs, pid, batchId: randomBytes(16).toString('hex'),
    ...(app && { startupReference: app.startupReference, ...app.fixtures }),
    fixture: 'island-text-v1', samples: 30, batches: 25, eventsPerBatch: 40, batchDelayMs: 16,
    ...androidPss }
  const workload = { streamEvents: scope.batches * scope.eventsPerBatch,
    ...(app && { historyMessages: scope.history.activeMessages, usageRecords: scope.usage.expectedRecords }) }
  record({ stage: 'begin', ...scope, ...(app && { workload }) })
  const metrics = []
  let previousEnd = app?.startupReference.uptimeMs ?? processStartUptimeMs, sequence = 0, activityStart = app?.activityStart
  let visibleIndex, displayedMessages
  for (let index = 0; index < scope.samples; index++) {
    const sampleId = 'stream-' + scope.batchId + '-' + index
    try {
      const receipt = await command(app ? 'stream-history-observe' : 'stream-ui-observe', { sampleId, ...app?.fixtures })
      record({ stage: sampleId, receipt })
      assert(receipt?.schema === 'islemind.native-stream-ui-observation.v1' && receipt.nativeQualified === false
        && receipt.scope === scope.scope && receipt.runId === runId && receipt.processStartUptimeMs === processStartUptimeMs
        && receipt.sampleId === sampleId, 'Stream sample or launch mismatch')
      if (app) {
        assert.deepEqual(receipt.startupReference, app.startupReference, 'Stream history startup changed')
        assert.deepEqual(receipt.history, scope.history, 'Stream history fixture changed')
        assert.deepEqual(receipt.usage, scope.usage, 'Stream Usage fixture changed')
        visibleIndex = receipt.visibleIndex
        displayedMessages = receipt.displayedMessages
        assert(displayedMessages === workload.historyMessages && visibleIndex === displayedMessages - 1,
          'Expected the complete list with its last message visible')
      }
      const attempt = typeof receipt.commandId === 'string' && Number(receipt.commandId.slice(sampleId.length + 1))
      assert(Number.isSafeInteger(attempt) && attempt > sequence && receipt.commandId === sampleId + '-' + attempt,
        'Stream attempt mismatch')
      const { presented, androidObservation: observation } = receipt
      assert(receipt.fixture === scope.fixture && receipt.batches === scope.batches && receipt.eventsPerBatch === scope.eventsPerBatch
        && receipt.batchDelayMs === scope.batchDelayMs && receipt.renderedCodeUnits === 1000 && receipt.finalTextVerified === true
        && Number.isSafeInteger(receipt.intermediateLayouts) && receipt.intermediateLayouts > 0 && receipt.intermediateLayouts < 1000
        && Number.isSafeInteger(receipt.firstIntermediateLayoutBatch)
        && receipt.firstIntermediateLayoutBatch > 0 && receipt.firstIntermediateLayoutBatch < scope.batches, 'Stream workload mismatch')
      assert.deepEqual(observation?.workload, workload, 'Stream native workload mismatch')
      assert(presented?.commandId === receipt.commandId && presented.clock === 'android-uptime' && presented.pid === pid
        && [presented.uptimeMs, presented.activityElapsedMs, presented.processElapsedMs].every(Number.isSafeInteger)
        && presented.uptimeMs - presented.processElapsedMs === processStartUptimeMs && presented.activityElapsedMs >= 0
        && presented.activityElapsedMs <= presented.processElapsedMs && observation.scenario === scope.scenario
        && observation.pidBefore === pid && observation.start?.clock === presented.clock
        && Number.isSafeInteger(observation.start.atMs) && observation.start.atMs >= previousEnd
        && observation.end?.atMs === presented.uptimeMs && observation.memorySampler === scope.memorySampler
        && observation.memorySampleIntervalMs === scope.memorySampleIntervalMs, 'Wrong or overlapping native stream observation')
      activityStart ??= presented.uptimeMs - presented.activityElapsedMs
      assert(activityStart === presented.uptimeMs - presented.activityElapsedMs && activityStart <= observation.start.atMs
        && presented.uptimeMs - observation.start.atMs < 30000, 'Stream activity changed or sampler expired')
      metrics.push(measureNativeInterval({ ...observation, sampleId, runId }))
      previousEnd = presented.uptimeMs
      sequence = attempt
    } catch (error) {
      record({ stage: sampleId, error: String(error) })
      throw error
    }
  }
  if (app) await app.inspect('after')
  return { ...scope, ...(app && { workload, visibleIndex, displayedMessages }), latency: summarize(metrics.map(item => item.latencyMs)),
    maxObservedMemoryBytes: Math.max(...metrics.map(item => item.maxObservedMemoryBytes)),
    maxUnobservedGapMs: Math.max(...metrics.map(item => item.maxUnobservedGapMs)) }
}

function collectStreamBatch(options) { return runStreamBatch(options, 'bench') }
function collectStreamHistoryBatch(options) { return runStreamBatch(options, 'app') }

module.exports = { collectStreamBatch, collectStreamHistoryBatch }

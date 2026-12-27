// Isolated foreground streaming: one bench bubble or a verified app history tail.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { assertQualificationStartupReady, qualificationProfile } = require('./native-availability-qualification')
const { expectedHistory, verifyHistory, expectedUsage, verifyUsage } = require('./native-startup-measurement')
const { androidPss, measureUiOperation, summarizeUiBatch } = require('./provider-native-performance-measurements')

const historyScope = 'isolated-streaming-history-tail', benchScope = 'isolated-streaming-message-bubble'
const streamProfile = { scenario: 'stream-refresh', fixture: 'island-text-v1', batches: 25, eventsPerBatch: 40,
  batchDelayMs: 16, ...androidPss }

function streamWorkload(history, usage) {
  return { streamEvents: streamProfile.batches * streamProfile.eventsPerBatch,
    ...(history && { historyMessages: history.activeMessages, usageRecords: usage.expectedRecords }) }
}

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

// Imported observations must be from the full app. Only a standalone bench
// batch may establish the Activity clock from its first bubble presentation.
function validateStreamObservation(receipt, context) {
  assert(context?.history && context.usage && context.startupReference && typeof context.sampleId === 'string'
    && Number.isSafeInteger(context.activityStart) && Number.isSafeInteger(context.previousEnd) && Number.isSafeInteger(context.sequence),
  'Stream observation requires app history, retained Usage and the current launch interval')
  return checkStreamObservation(receipt, context)
}

function checkStreamObservation(receipt, { sampleId, startupReference, activityStart, history, usage, previousEnd, sequence }) {
  const { runId, processStartUptimeMs, pid } = startupReference
  assert(receipt?.schema === 'islemind.native-stream-ui-observation.v1' && receipt.nativeQualified === false
    && receipt.scope === (history ? historyScope : benchScope) && receipt.runId === runId && receipt.processStartUptimeMs === processStartUptimeMs
    && receipt.sampleId === sampleId, 'Stream sample or launch mismatch')
  // Older stream receipts omitted both flags. A reported runtime must agree
  // with the optimized launch even when neither heap endpoint is available.
  assert((receipt.hermes === undefined && receipt.dev === undefined) || (receipt.hermes === true && receipt.dev === false),
    'Stream observation requires optimized Hermes')
  if (history) {
    assert.deepEqual(receipt.startupReference, startupReference, 'Stream history startup changed')
    assert.deepEqual(receipt.history, history, 'Stream history fixture changed')
    assert.deepEqual(receipt.usage, usage, 'Stream Usage fixture changed')
    assert(receipt.displayedMessages === history.activeMessages && receipt.visibleIndex === receipt.displayedMessages - 1,
      'Expected the complete list with its last message visible')
    assert(receipt.firstIntermediateVisibleIndex === receipt.visibleIndex,
      'Expected the last message to be visible during the first intermediate streaming layout')
  }
  const attempt = typeof receipt.commandId === 'string' && Number(receipt.commandId.slice(sampleId.length + 1))
  assert(Number.isSafeInteger(attempt) && attempt > sequence && receipt.commandId === sampleId + '-' + attempt,
    'Stream attempt mismatch')
  const { presented, androidObservation: observation } = receipt
  assert(receipt.fixture === streamProfile.fixture && receipt.batches === streamProfile.batches && receipt.eventsPerBatch === streamProfile.eventsPerBatch
    && receipt.batchDelayMs === streamProfile.batchDelayMs && receipt.renderedCodeUnits === 1000 && receipt.finalTextVerified === true
    && Number.isSafeInteger(receipt.intermediateLayouts) && receipt.intermediateLayouts > 0 && receipt.intermediateLayouts < 1000
    && Number.isSafeInteger(receipt.firstIntermediateLayoutBatch)
    && receipt.firstIntermediateLayoutBatch > 0 && receipt.firstIntermediateLayoutBatch < streamProfile.batches, 'Stream workload mismatch')
  assert.deepEqual(observation?.workload, streamWorkload(history, usage), 'Stream native workload mismatch')
  assert(presented?.commandId === receipt.commandId && presented.clock === 'android-uptime' && presented.pid === pid
    && [presented.uptimeMs, presented.activityElapsedMs, presented.processElapsedMs].every(Number.isSafeInteger)
    && presented.uptimeMs - presented.processElapsedMs === processStartUptimeMs && presented.activityElapsedMs >= 0
    && presented.activityElapsedMs <= presented.processElapsedMs && observation.scenario === streamProfile.scenario
    && observation.pidBefore === pid && observation.start?.clock === presented.clock
    && Number.isSafeInteger(observation.start.atMs) && observation.start.atMs >= previousEnd
    // The fixture plays 25 timed batches before the final native presentation.
    && observation.start.atMs < presented.uptimeMs
    && observation.end?.atMs === presented.uptimeMs && observation.memorySampler === streamProfile.memorySampler
    && observation.memorySampleIntervalMs === streamProfile.memorySampleIntervalMs, 'Wrong or overlapping native stream observation')
  const presentedActivityStart = presented.uptimeMs - presented.activityElapsedMs
  assert((activityStart === undefined || activityStart === presentedActivityStart) && presentedActivityStart <= observation.start.atMs,
    'Stream activity changed')
  return { ...measureUiOperation(receipt), attempt }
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
  const scope = { schema: 'islemind.native-stream-batch.v1', nativeQualified: false, ...streamProfile,
    scope: app ? historyScope : benchScope,
    runId, processStartUptimeMs, pid, batchId: randomBytes(16).toString('hex'),
    ...(app && { startupReference: app.startupReference, ...app.fixtures }),
    samples: 30 }
  const workload = streamWorkload(scope.history, scope.usage)
  const launch = app?.startupReference ?? { runId, processStartUptimeMs, pid }
  record({ stage: 'begin', ...scope, ...(app && { workload }) })
  const observations = []
  let previousEnd = app?.startupReference.uptimeMs ?? processStartUptimeMs, sequence = 0, activityStart = app?.activityStart
  let visibleIndex, displayedMessages
  for (let index = 0; index < scope.samples; index++) {
    const sampleId = 'stream-' + scope.batchId + '-' + index
    try {
      const receipt = await command(app ? 'stream-history-observe' : 'stream-ui-observe', { sampleId, ...app?.fixtures })
      record({ stage: sampleId, receipt })
      const result = checkStreamObservation(receipt, { sampleId, startupReference: launch, activityStart,
        ...app?.fixtures, previousEnd, sequence })
      if (app) {
        visibleIndex = receipt.visibleIndex
        displayedMessages = receipt.displayedMessages
      }
      activityStart ??= receipt.presented.uptimeMs - receipt.presented.activityElapsedMs
      observations.push(result)
      previousEnd = result.sample.end.atMs
      sequence = result.attempt
    } catch (error) {
      record({ stage: sampleId, error: String(error) })
      throw error
    }
  }
  if (app) await app.inspect('after')
  return { ...scope, ...(app && { workload, visibleIndex, displayedMessages }), ...summarizeUiBatch(observations) }
}

function collectStreamBatch(options) { return runStreamBatch(options, 'bench') }
function collectStreamHistoryBatch(options) { return runStreamBatch(options, 'app') }

module.exports = { collectStreamBatch, collectStreamHistoryBatch, validateStreamObservation }

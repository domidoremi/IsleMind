// Foreground, isolated, one streaming bubble. No startup, storage or network benchmark.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { qualificationProfile } = require('./native-availability-qualification')
const { androidPss, measureNativeInterval } = require('./provider-native-performance-measurements')
const { summarize } = require('./provider-performance-baseline')

async function collectStreamBatch({ status, pid, command, record }) {
  const { runId, processStartUptimeMs } = status ?? {}
  assert(status?.package === qualificationProfile(false).package && status.state === 'ready' && status.mode === 'bench'
    && status.hermes === true && status.dev === false && typeof runId === 'string' && runId.trim() && runId !== 'manual'
    && Number.isSafeInteger(processStartUptimeMs) && processStartUptimeMs >= 0 && Number.isSafeInteger(pid) && pid > 0,
  'Expected a running optimized offline benchmark')
  const scope = { schema: 'islemind.native-stream-batch.v1', nativeQualified: false, scenario: 'stream-refresh',
    scope: 'isolated-streaming-message-bubble', runId, processStartUptimeMs, pid, batchId: randomBytes(16).toString('hex'),
    fixture: 'island-text-v1', samples: 30, batches: 25, eventsPerBatch: 40, batchDelayMs: 16,
    ...androidPss }
  record({ stage: 'begin', ...scope })
  const metrics = []
  let previousEnd = processStartUptimeMs, sequence = 0, activityStart
  for (let index = 0; index < scope.samples; index++) {
    const sampleId = 'stream-' + scope.batchId + '-' + index
    try {
      const receipt = await command('stream-ui-observe', { sampleId })
      record({ stage: sampleId, receipt })
      assert(receipt?.schema === 'islemind.native-stream-ui-observation.v1' && receipt.nativeQualified === false
        && receipt.scope === scope.scope && receipt.runId === runId && receipt.processStartUptimeMs === processStartUptimeMs
        && receipt.sampleId === sampleId, 'Stream sample or launch mismatch')
      const attempt = typeof receipt.commandId === 'string' && Number(receipt.commandId.slice(sampleId.length + 1))
      assert(Number.isSafeInteger(attempt) && attempt > sequence && receipt.commandId === sampleId + '-' + attempt,
        'Stream attempt mismatch')
      const { presented, androidObservation: observation } = receipt
      assert(receipt.fixture === scope.fixture && receipt.batches === scope.batches && receipt.eventsPerBatch === scope.eventsPerBatch
        && receipt.batchDelayMs === scope.batchDelayMs && receipt.renderedCodeUnits === 1000 && receipt.finalTextVerified === true
        && Number.isSafeInteger(receipt.intermediateLayouts) && receipt.intermediateLayouts > 0 && receipt.intermediateLayouts < 1000
        && Number.isSafeInteger(receipt.firstIntermediateLayoutBatch)
        && receipt.firstIntermediateLayoutBatch > 0 && receipt.firstIntermediateLayoutBatch < scope.batches
        && observation?.workload?.streamEvents === scope.batches * scope.eventsPerBatch, 'Stream workload mismatch')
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
  return { ...scope, latency: summarize(metrics.map(item => item.latencyMs)),
    maxObservedMemoryBytes: Math.max(...metrics.map(item => item.maxObservedMemoryBytes)),
    maxUnobservedGapMs: Math.max(...metrics.map(item => item.maxUnobservedGapMs)) }
}

module.exports = { collectStreamBatch }

// Host orchestration only. No device launch, install, process stop or production-data access.
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { assertQualificationStartupReady, qualificationProfile } = require('./native-availability-qualification')
const { expectedHistory, verifyHistory, expectedUsage, verifyUsage } = require('./native-startup-measurement')
const { androidPss, measureNativeInterval } = require('./provider-native-performance-measurements')
const { summarize } = require('./provider-performance-baseline')

function checkFixture(receipt, fixture, state) {
  assert(receipt?.schema === 'islemind.native-usage-fixture.v1' && receipt.nativeQualified === false
    && receipt.fixtureId === fixture.fixtureId && receipt.expectedRecords === fixture.expectedRecords
    && Number.isSafeInteger(receipt.seededAt) && receipt.seededAt > 0 && receipt.state === state,
  'Mismatched Usage fixture receipt: ' + state)
}

// Only the standalone batch may omit history or create its own Usage snapshot.
function validateUsageObservation(receipt, context) {
  assert(context?.history && context.usage && context.startupReference && typeof context.sampleId === 'string'
    && Number.isSafeInteger(context.activityStart) && Number.isSafeInteger(context.previousEnd) && Number.isSafeInteger(context.sequence),
  'Usage observation requires app history, retained Usage and the current launch interval')
  return checkUsageObservation(receipt, context)
}

function checkUsageObservation(receipt, { sampleId, startupReference, activityStart, history, usage, previousEnd, sequence }) {
  const { runId, pid, clock } = startupReference
  const { expectedRecords } = usage
  const workload = { usageRecords: expectedRecords, ...(history && { historyMessages: history.activeMessages }) }
  assert(receipt?.schema === 'islemind.native-usage-ui-observation.v1' && receipt.nativeQualified === false
    && receipt.runId === runId && receipt.sampleId === sampleId && receipt.fixtureId === usage.fixtureId
    && receipt.seededAt === usage.seededAt && receipt.fixtureVerification === 'seeded-row-and-request-identities'
    && receipt.totalRecords === expectedRecords && receipt.attemptCount === expectedRecords
    && receipt.totalRequests === expectedRecords && receipt.pageRecords === Math.min(100, expectedRecords),
  'Usage receipt does not match this sample and fixture')
  assert.deepEqual(receipt.startupReference, startupReference, 'Usage launch changed')
  assert(receipt.scope === 'actual-usage-page-on-isolated-package' && receipt.activeTab === 'overview'
    && receipt.pricingState === 'ready' && receipt.fixturePreflightExcluded === true && receipt.hermes === true && receipt.dev === false
    && receipt.lifecycleScope === 'uninterrupted-active-app', 'Missing foreground Usage overview presentation')
  const query = JSON.parse(receipt.queryKey)
  assert(Number.isSafeInteger(query?.[0]?.endAt) && query[0].endAt > 0, 'Missing Usage overview interval')
  assert.deepEqual(query, [{ endAt: query[0].endAt, includeEstimated: false }, 0], 'Expected unfiltered first Usage page')
  // The fixture's newest request starts 10 ms before seededAt. SQLite
  // excludes a request starting exactly at the end of the queried range.
  assert(query[0].endAt > usage.seededAt - 10, 'Usage overview excludes the newest seeded request')
  const { presented, androidObservation: observation } = receipt
  const commandId = presented?.commandId
  const attempt = typeof commandId === 'string' && Number(commandId.slice(sampleId.length + 1))
  assert(Number.isSafeInteger(attempt) && attempt > sequence && commandId === sampleId + '-' + attempt,
    'Usage presentation does not match this attempt')
  assert.deepEqual(receipt.history, history, 'Usage history changed during the sample')
  assert.deepEqual(observation?.workload, workload, 'Unexpected Usage workload')
  assert(observation.scenario === 'usage-load'
    && observation.pidBefore === pid && observation.start?.clock === clock && observation.start.atMs >= previousEnd
    && observation.end?.atMs === presented.uptimeMs && presented.pid === pid && presented.clock === clock
    && presented.processElapsedMs === presented.uptimeMs - startupReference.processStartUptimeMs,
  'Wrong or overlapping Android Usage observation')
  // Android can recreate the Activity between commands without changing the PID.
  assert(presented.activityElapsedMs === presented.uptimeMs - activityStart
    && presented.uptimeMs - observation.start.atMs < 30000, 'Usage Activity changed or sampler expired')
  const { memorySampler, memorySampleIntervalMs } = observation
  assert.deepEqual({ memorySampler, memorySampleIntervalMs }, androidPss, 'Unexpected Usage PSS sampler')
  const sample = { ...observation, runId, sampleId }
  return { sample, metrics: measureNativeInterval(sample), attempt }
}

async function collectUsageBatch({ status, startup, expectedRecords, command, record, shell, history, usage }) {
  const runId = status?.runId
  assert(status?.package === qualificationProfile(false).package && status.state === 'ready' && status.mode === 'app'
    && typeof runId === 'string' && runId.trim() && runId !== 'manual' && status.hermes === true && status.dev === false
    && startup?.name === 'startup' && startup.id === runId && !startup.error,
  'Start a fresh offline full app and wait for its startup receipt before collecting Usage')
  assertQualificationStartupReady(startup.value)
  assert(Number.isSafeInteger(expectedRecords) && expectedRecords > 0 && expectedRecords <= 10000, 'Expected 1-10000 Usage records')
  const { clock, pid, uptimeMs, processElapsedMs, activityElapsedMs, fontsLoaded } = startup.value
  const startupReference = { runId, clock, pid, uptimeMs, processStartUptimeMs: uptimeMs - processElapsedMs, fontsLoaded }
  assert.equal(status.processStartUptimeMs, startupReference.processStartUptimeMs, 'Usage status and startup processes differ')
  const expected = expectedHistory(history, command)
  const retained = expectedUsage(usage, command)
  if (retained) assert.equal(retained.input.expectedRecords, expectedRecords, 'Retained Usage size differs from the requested batch')
  // No usage write or cleanup if the app never hydrated the requested chat.
  // Full snapshot reads bracket the batch, outside every native interval.
  if (expected) {
    const receipt = await verifyHistory(expected, startupReference, command, shell)
    record({ stage: 'history-before', receipt })
  }
  const activityStart = uptimeMs - activityElapsedMs
  const batchId = randomBytes(16).toString('hex')
  const fixture = retained?.input ?? { fixtureId: batchId, expectedRecords }
  const samples = 30, metrics = [], errors = []
  const scope = { schema: 'islemind.native-usage-batch.v1', nativeQualified: false, scenario: 'usage-load',
    samples, fixture, startupReference, ...(expected && { history: expected.input }),
    ...(retained && { retainedSeededAt: retained.seededAt }) }
  // Preserve the cleanup identity even when a seed commits but its reply is lost.
  record({ stage: 'begin', ...scope })
  let stage = retained ? 'usage-before' : 'seed', seed, previousEnd = uptimeMs, sequence = 0
  function failed(error) {
    errors.push(error)
    try { record({ stage, error: String(error) }) } catch (writeError) { errors.push(writeError) }
  }
  try {
    seed = retained ? await verifyUsage(retained, startupReference, command, shell) : await command('usage-fixture-seed', fixture)
    record({ stage, receipt: seed })
    if (!retained) checkFixture(seed, fixture, 'seeded')
    const snapshot = { ...fixture, seededAt: seed.seededAt }
    for (let index = 0; index < samples; index++) {
      const sampleId = 'usage-' + batchId + '-' + index
      stage = sampleId
      const receipt = await command('usage-ui-observe', { ...fixture, sampleId, ...(expected && { history: expected.projection }) })
      record({ stage, receipt })
      const result = checkUsageObservation(receipt, { sampleId, startupReference, activityStart, history: expected?.projection,
        usage: snapshot, previousEnd, sequence })
      metrics.push(result.metrics)
      previousEnd = result.sample.end.atMs
      sequence = result.attempt
    }
    if (expected) {
      stage = 'history-after'
      record({ stage, receipt: await verifyHistory(expected, startupReference, command, shell) })
    }
    if (retained) {
      stage = 'usage-after'
      record({ stage, receipt: await verifyUsage(retained, startupReference, command, shell) })
    }
  } catch (error) { failed(error) }
  finally {
    // Only clean up a snapshot this batch tried to create, never a borrowed one.
    if (!retained) {
      stage = 'remove'
      try {
        const removed = await command('usage-fixture-remove', fixture)
        record({ stage, receipt: removed })
        checkFixture(removed, fixture, 'removed')
        if (seed) assert.equal(removed.seededAt, seed.seededAt, 'Usage cleanup changed fixture identity')
      } catch (error) { failed(error) }
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Usage collection or cleanup failed: ' + errors.map(String).join('; '))
  return { ...scope, ...androidPss, latency: summarize(metrics.map(value => value.latencyMs)),
    maxObservedMemoryBytes: Math.max(...metrics.map(value => value.maxObservedMemoryBytes)),
    maxUnobservedGapMs: Math.max(...metrics.map(value => value.maxUnobservedGapMs)) }
}

module.exports = { collectUsageBatch, validateUsageObservation }

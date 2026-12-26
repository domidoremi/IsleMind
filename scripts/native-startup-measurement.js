// Single cold/manual-warm observations of the offline qualification app.
// Never stop a running process or claim a full native workload here.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { assertQualificationStartupReady, assertQualificationAppStateTransition,
  qualificationProfile } = require('./native-availability-qualification')
const { androidPss, measureNativeInterval } = require('./provider-native-performance-measurements')
const STARTUP_PSS_TIMEOUT_MS = 30_000 // Stage9ProcessSampler.TIMEOUT_MS
const WARM_START_TIMEOUT_MS = STARTUP_PSS_TIMEOUT_MS

function assertForeground(shell, pkg) {
  const resumed = shell('dumpsys activity activities | grep mResumedActivity')
  const components = resumed.split(/\s+/)
  assert(components.includes(`${pkg}/.MainActivity`) || components.includes(`${pkg}/${pkg}.MainActivity`), 'Offline app is not in front')
}

function summarizeStartup(sample) {
  return { schema: `islemind.native-${sample.scenario}.v1`, nativeQualified: false, sample,
    ...measureNativeInterval(sample), firstSampleDelayMs: sample.memorySamples[0].atMs - sample.start.atMs }
}

function historyFixture(history) {
  assert(typeof history?.fixtureId === 'string' && /^[a-f0-9]{32}$/.test(history.fixtureId)
    && Number.isSafeInteger(history.expectedMessages) && history.expectedMessages > 0 && history.expectedMessages <= 10000,
  'Startup history requires --history-fixture <32 hex digits> and --history-messages <1-10000>')
  const { fixtureId, expectedMessages } = history
  return { input: { fixtureId, expectedMessages }, projection: {
    conversationId: 'stage9-history-v1-' + fixtureId + '-' + expectedMessages, activeMessages: expectedMessages, historyRows: 1,
  } }
}

function usageFixture(usage) {
  assert(typeof usage?.fixtureId === 'string' && /^[a-f0-9]{32}$/.test(usage.fixtureId)
    && Number.isSafeInteger(usage.expectedRecords) && usage.expectedRecords > 0 && usage.expectedRecords <= 10000
    && Number.isSafeInteger(usage.seededAt) && usage.seededAt > 0,
  'Retained Usage requires --usage-fixture <32 hex digits>, --records <1-10000> and --usage-seeded-at <ms>')
  const { fixtureId, expectedRecords, seededAt } = usage
  return { input: { fixtureId, expectedRecords }, seededAt }
}

function expectedHistory(history, command) {
  if (history === undefined) return
  assert.equal(typeof command, 'function', 'Startup history requires an inspection command')
  return historyFixture(history)
}

function expectedUsage(usage, command) {
  if (usage === undefined) return
  assert.equal(typeof command, 'function', 'Retained Usage requires an inspection command')
  return usageFixture(usage)
}

function checkInspectionProcess(startup, shell, label) {
  const pkg = qualificationProfile(false).package
  assert.equal(shell('pidof ' + pkg), String(startup.pid), 'Process changed during ' + label.toLowerCase() + ' inspection')
  assertForeground(shell, pkg)
}

function validateHistoryInspection(receipt, { input, projection }, startup) {
  assert(receipt?.schema === 'islemind.native-history-fixture.v1' && receipt.nativeQualified === false && receipt.state === 'verified'
    && receipt.fixtureId === input.fixtureId && receipt.expectedMessages === input.expectedMessages
    && receipt.runId === startup.runId && receipt.processStartUptimeMs === startup.processStartUptimeMs
    && receipt.conversationId === projection.conversationId && receipt.activeMessages === projection.activeMessages
    && receipt.historyRows === projection.historyRows && receipt.historyMessages === projection.activeMessages,
  'History inspection did not verify the loaded and persisted startup workload')
  assert.deepEqual(receipt.startupReference, startup, 'History inspection belongs to another startup')
  return receipt
}

function validateUsageInspection(receipt, { input, seededAt }, startup) {
  assert(receipt?.schema === 'islemind.native-usage-fixture.v1' && receipt.nativeQualified === false && receipt.state === 'verified'
    && receipt.fixtureId === input.fixtureId && receipt.expectedRecords === input.expectedRecords
    && receipt.seededAt === seededAt && receipt.usageRecords === input.expectedRecords,
  'Usage inspection did not verify the retained snapshot')
  assert.deepEqual(receipt.startupReference, startup, 'Usage inspection belongs to another startup')
  return receipt
}

// Inspect the database only after both native endpoints and PSS have settled.
// The opaque fixture ID is not proof of either stored or loaded message count.
async function verifyHistory(expected, startup, command, shell) {
  const receipt = await command('history-fixture-inspect', expected.input)
  validateHistoryInspection(receipt, expected, startup)
  checkInspectionProcess(startup, shell, 'History')
  return receipt
}

async function verifyUsage(retained, startup, command, shell) {
  const receipt = await command('usage-fixture-inspect', retained.input)
  validateUsageInspection(receipt, retained, startup)
  checkInspectionProcess(startup, shell, 'Usage')
  return receipt
}

function startupWorkload(history, usage) {
  return { ...(history && { historyMessages: history.historyMessages }), ...(usage && { usageRecords: usage.usageRecords }) }
}

function validateStartupWorkload(raw, expected, retained, startup) {
  return startupWorkload(validateHistoryInspection(raw.history, expected, startup), validateUsageInspection(raw.usage, retained, startup))
}

async function collectStartupWorkload({ expected, retained, startup, command, shell, raw, record }) {
  const history = expected && await verifyHistory(expected, startup, command, shell)
  const usage = retained && await verifyUsage(retained, startup, command, shell)
  record({ ...raw, ...(history && { history }), ...(usage && { usage }) })
  return startupWorkload(history, usage)
}

function assertColdRunId(runId) {
  assert(typeof runId === 'string' && /^[a-zA-Z0-9-]+$/.test(runId) && runId !== 'manual', 'Missing cold launch identity')
}

function assertAbsentProcess(before) {
  // Only a silent no-match is evidence of absence. A disconnected adb,
  // missing pidof or a diagnostic is not an observed cold launch.
  assert.equal(before, 'status=1', 'Cold launch requires an absent offline process')
}

function assertColdLaunch(launch) {
  assert.equal(typeof launch, 'string', 'Missing Android launch result')
  const markers = launch.split('\n').map(line => line.trim()).filter(line => /^(Status|LaunchState):/.test(line))
  assert(markers.includes('Status: ok') && markers.every(line => line === 'Status: ok' || line === 'LaunchState: COLD'),
    'Expected a successful cold Android launch')
}

function coldPresentation({ runId, receipt }) {
  assert(receipt?.id === runId && receipt.name === 'startup' && !receipt.error, 'Missing successful cold launch receipt')
  const value = receipt.value
  assertQualificationStartupReady(value)
  const { clock, pid, uptimeMs, processElapsedMs, activityElapsedMs, memorySampleIntervalMs, memorySamples } = value
  assert.equal(memorySampleIntervalMs, androidPss.memorySampleIntervalMs, 'Unexpected startup PSS interval')
  const sample = { scenario: 'cold-start', runId, sampleId: 'cold-' + runId, pidBefore: null, pidAfter: pid,
    start: { clock, phase: 'process-start', atMs: uptimeMs - processElapsedMs },
    end: { clock, phase: value.startupPhase, atMs: uptimeMs },
    ...androidPss, memorySamples }
  const summary = summarizeStartup(sample)
  const activityStart = uptimeMs - activityElapsedMs
  assert(memorySamples[0].atMs >= activityStart, 'Startup PSS sampling cannot precede activity creation')
  // The sampler starts after Activity creation but no later than its first
  // completed read. Only the latter gives a lower bound on elapsed sampling.
  assert(uptimeMs - memorySamples[0].atMs < STARTUP_PSS_TIMEOUT_MS, 'Startup PSS sampler expired before presentation')
  const startupReference = { runId, clock, pid, uptimeMs, processStartUptimeMs: sample.start.atMs, fontsLoaded: value.fontsLoaded }
  return { summary, startupReference, activityStart }
}

// Paired observations require both inspections; standalone live measurements
// may intentionally have only one or neither. Never infer a missing workload.
function validateColdObservation(raw, { history, usage }) {
  assertColdRunId(raw.runId)
  assertAbsentProcess(raw.before)
  assertColdLaunch(raw.launch)
  const { summary: { sample }, startupReference, activityStart } = coldPresentation(raw)
  sample.workload = validateStartupWorkload(raw, historyFixture(history), usageFixture(usage), startupReference)
  return { sample, startupReference, activityStart }
}

async function collectColdStartup({ runId, shell, waitForStartup, record, history, usage, command }) {
  const expected = expectedHistory(history, command)
  const retained = expectedUsage(usage, command)
  const pkg = qualificationProfile(false).package
  assertColdRunId(runId)
  assert.equal(shell(`run-as ${pkg} pwd`), `/data/user/0/${pkg}`, 'Unexpected offline storage')
  const before = shell(`pidof ${pkg} 2>&1; echo status=$?`)
  assertAbsentProcess(before)
  const launch = shell(`am start -W -n ${pkg}/.MainActivity --es stage9Mode app --es stage9RunId ${runId} --es stage9StartupPss 1`)
  assertColdLaunch(launch)
  const receipt = await waitForStartup(runId)
  const raw = { runId, before, launch, receipt }
  record(raw)
  const { summary, startupReference: startup } = coldPresentation(raw)
  assert.equal(shell(`pidof ${pkg}`), String(startup.pid), 'Cold launch process changed')
  assertForeground(shell, pkg)
  if (expected || retained) {
    summary.sample.workload = await collectStartupWorkload({ expected, retained, startup, command, shell, raw, record })
  }
  return summary
}

function validateWarmStatus(status) {
  const pkg = qualificationProfile(false).package
  assert(status?.state === 'ready' && status.package === pkg && status.hermes === true && status.dev === false
    && status.mode === 'app' && Number.isSafeInteger(status.processStartUptimeMs) && status.processStartUptimeMs >= 0
    && typeof status.runId === 'string' && status.runId.trim() && status.runId !== 'manual', 'Warm start needs the ready offline Hermes app')
  return pkg
}

function assertRunningProcess(before) {
  assert(/^[1-9]\d*$/.test(before) && Number.isSafeInteger(Number(before)), 'Warm start requires one running offline process')
}

function validateWarmArm({ status, sampleId, before, armed }) {
  const { runId } = status
  assert(typeof sampleId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(sampleId), 'Invalid warm sample ID')
  const prefix = 'warm-' + sampleId + '-'
  const attempt = typeof armed?.commandId === 'string' && Number(armed.commandId.slice(prefix.length))
  assert(armed?.runId === runId && armed.sampleId === sampleId && Number.isSafeInteger(attempt)
    && attempt > 0 && armed.commandId === prefix + attempt, 'Missing current warm-start arm receipt')
  const startup = armed.startupReference
  assert(startup?.runId === runId && startup.clock === 'android-uptime' && startup.fontsLoaded === true
    && Number.isSafeInteger(startup.pid) && startup.pid > 0
    && startup.processStartUptimeMs === status.processStartUptimeMs
    && Number.isSafeInteger(startup.uptimeMs) && startup.uptimeMs >= startup.processStartUptimeMs,
  'Missing successful warm-start process reference')
  assert.equal(before, String(startup.pid), 'Warm start process changed before arming')
  assert(Number.isSafeInteger(armed.armedAtMs) && armed.armedAtMs >= startup.uptimeMs, 'Warm start was armed before startup')
  const previous = armed.lifecycle
  assert(Array.isArray(previous) && previous.length > 0 && previous.at(-1)?.state === 'active'
    && previous.every((event, index) => event?.runId === runId && event.processStartUptimeMs === startup.processStartUptimeMs
      && Number.isSafeInteger(event.at) && ((index === 0 && event.state === null)
        || (typeof event.state === 'string' && event.state.trim()))),
  'Warm start requires the current active AppState history')
  return startup
}

function warmPresentation({ status: { runId }, sampleId, before, armed, receipt }, expected) {
  const { startupReference: startup, lifecycle: previous } = armed
  assert(receipt?.runId === runId && receipt.sampleId === sampleId && receipt.commandId === armed.commandId,
    'Missing current warm-start presentation receipt')
  assert(receipt.error === undefined, `Warm-start presentation failed: ${receipt.error}`)
  assert(Array.isArray(receipt.lifecycle) && receipt.lifecycle.length === previous.length + 2,
    'Warm start requires exactly one new background/active pair')
  const hidden = receipt.lifecycle.slice(0, -1)
  assertQualificationAppStateTransition(runId, previous, hidden, 'background')
  assertQualificationAppStateTransition(runId, hidden, receipt.lifecycle, 'active')
  const presented = receipt.presented
  assert(presented?.commandId === armed.commandId && presented.clock === startup.clock && presented.pid === startup.pid,
    'Warm-start presentation changed its command, clock or process')
  const { clock, pid, uptimeMs, processElapsedMs, activityElapsedMs, resumeUptimeMs,
    memorySampleIntervalMs, memorySamples } = presented
  assert([uptimeMs, processElapsedMs, activityElapsedMs, resumeUptimeMs].every(Number.isSafeInteger)
    && 0 <= activityElapsedMs && activityElapsedMs <= processElapsedMs && processElapsedMs <= uptimeMs
    && uptimeMs - processElapsedMs === startup.processStartUptimeMs
    && uptimeMs - activityElapsedMs <= startup.uptimeMs
    && armed.armedAtMs <= resumeUptimeMs && resumeUptimeMs <= uptimeMs
    && uptimeMs - armed.armedAtMs < WARM_START_TIMEOUT_MS, 'Invalid or expired warm-start native timing')
  assert.equal(memorySampleIntervalMs, androidPss.memorySampleIntervalMs, 'Unexpected warm-start PSS interval')
  const sample = { scenario: 'warm-start', runId, sampleId, pidBefore: Number(before), pidAfter: pid,
    start: { clock, phase: 'foreground-resume', atMs: resumeUptimeMs },
    end: { clock, phase: 'root-navigation-presented', atMs: uptimeMs },
    ...androidPss, memorySamples }
  const summary = summarizeStartup(sample)
  if (expected) assert.deepEqual(receipt.history, expected.projection, 'Warm start did not retain the hydrated history')
  return { summary, activityStart: uptimeMs - activityElapsedMs }
}

function validateWarmObservation(raw, { history, usage, startupReference, activityStart }) {
  const expected = historyFixture(history), retained = usageFixture(usage)
  validateWarmStatus(raw.status)
  assertRunningProcess(raw.before)
  const startup = validateWarmArm(raw)
  assert.deepEqual(startup, startupReference, 'Warm observation belongs to another cold startup')
  const { summary: { sample }, activityStart: resumedActivity } = warmPresentation(raw, expected)
  assert.equal(resumedActivity, activityStart, 'Warm observation changed the cold startup Activity')
  sample.workload = validateStartupWorkload(raw, expected, retained, startup)
  return { sample }
}

async function collectWarmStartup({ status, shell, command, waitForWarmStartup, record, prompt, history, usage }) {
  const expected = expectedHistory(history, command)
  const retained = expectedUsage(usage, command)
  const pkg = validateWarmStatus(status)
  const { runId } = status, sampleId = crypto.randomUUID()
  assert.equal(shell(`run-as ${pkg} pwd`), `/data/user/0/${pkg}`, 'Unexpected offline storage')
  const before = shell(`pidof ${pkg}`)
  assertRunningProcess(before)
  assertForeground(shell, pkg)
  const armed = await command('warm-start-arm', expected ? { sampleId, history: expected.projection } : { sampleId })
  const arm = { status, sampleId, before, armed }
  record(arm)
  const startup = validateWarmArm(arm)
  prompt({ runId, sampleId, commandId: armed.commandId, timeoutMs: WARM_START_TIMEOUT_MS })
  const receipt = await waitForWarmStartup(runId, sampleId, WARM_START_TIMEOUT_MS)
  const raw = { ...arm, receipt }
  record(raw)
  const { summary } = warmPresentation(raw, expected)
  assert.equal(shell(`pidof ${pkg}`), before, 'Warm start process changed after presentation')
  assertForeground(shell, pkg)
  if (expected || retained) {
    summary.sample.workload = await collectStartupWorkload({ expected, retained, startup, command, shell, raw, record })
  }
  return summary
}

module.exports = { collectColdStartup, collectWarmStartup, WARM_START_TIMEOUT_MS, expectedHistory, verifyHistory, expectedUsage, verifyUsage,
  historyFixture, usageFixture, validateHistoryInspection, validateUsageInspection, validateColdObservation, validateWarmObservation }

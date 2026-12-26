// Single cold/manual-warm observations of the offline qualification app.
// Never stop a running process or claim a full native workload here.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { assertQualificationStartupReady, assertQualificationAppStateTransition,
  qualificationProfile } = require('./native-availability-qualification')
const { androidPss, measureNativeInterval } = require('./provider-native-performance-measurements')
const WARM_START_TIMEOUT_MS = 30_000

function assertForeground(shell, pkg) {
  const resumed = shell('dumpsys activity activities | grep mResumedActivity')
  const components = resumed.split(/\s+/)
  assert(components.includes(`${pkg}/.MainActivity`) || components.includes(`${pkg}/${pkg}.MainActivity`), 'Offline app is not in front')
}

function summarizeStartup(sample) {
  return { schema: `islemind.native-${sample.scenario}.v1`, nativeQualified: false, sample,
    ...measureNativeInterval(sample), firstSampleDelayMs: sample.memorySamples[0].atMs - sample.start.atMs }
}

function expectedHistory(history, command) {
  if (history === undefined) return
  assert(typeof command === 'function' && typeof history?.fixtureId === 'string' && /^[a-f0-9]{32}$/.test(history.fixtureId)
    && Number.isSafeInteger(history.expectedMessages) && history.expectedMessages > 0 && history.expectedMessages <= 10000,
  'Startup history requires --history-fixture <32 hex digits> and --history-messages <1-10000>')
  const { fixtureId, expectedMessages } = history
  return { input: { fixtureId, expectedMessages }, projection: {
    conversationId: 'stage9-history-v1-' + fixtureId + '-' + expectedMessages, activeMessages: expectedMessages, historyRows: 1,
  } }
}

function expectedUsage(usage, command) {
  if (usage === undefined) return
  assert(typeof command === 'function' && typeof usage?.fixtureId === 'string' && /^[a-f0-9]{32}$/.test(usage.fixtureId)
    && Number.isSafeInteger(usage.expectedRecords) && usage.expectedRecords > 0 && usage.expectedRecords <= 10000
    && Number.isSafeInteger(usage.seededAt) && usage.seededAt > 0,
  'Retained Usage requires --usage-fixture <32 hex digits>, --records <1-10000> and --usage-seeded-at <ms>')
  const { fixtureId, expectedRecords, seededAt } = usage
  return { input: { fixtureId, expectedRecords }, seededAt }
}

function checkInspection(receipt, startup, shell, label) {
  assert.deepEqual(receipt.startupReference, startup, label + ' inspection belongs to another startup')
  const pkg = qualificationProfile(false).package
  assert.equal(shell('pidof ' + pkg), String(startup.pid), 'Process changed during ' + label.toLowerCase() + ' inspection')
  assertForeground(shell, pkg)
}

// Inspect the database only after both native endpoints and PSS have settled.
// The opaque fixture ID is not proof of either stored or loaded message count.
async function verifyHistory(expected, startup, command, shell) {
  const { input, projection } = expected
  const receipt = await command('history-fixture-inspect', input)
  assert(receipt?.schema === 'islemind.native-history-fixture.v1' && receipt.nativeQualified === false && receipt.state === 'verified'
    && receipt.fixtureId === input.fixtureId && receipt.expectedMessages === input.expectedMessages
    && receipt.runId === startup.runId && receipt.processStartUptimeMs === startup.processStartUptimeMs
    && receipt.conversationId === projection.conversationId && receipt.activeMessages === projection.activeMessages
    && receipt.historyRows === projection.historyRows && receipt.historyMessages === projection.activeMessages,
  'History inspection did not verify the loaded and persisted startup workload')
  checkInspection(receipt, startup, shell, 'History')
  return receipt
}

async function verifyUsage({ input, seededAt }, startup, command, shell) {
  const receipt = await command('usage-fixture-inspect', input)
  assert(receipt?.schema === 'islemind.native-usage-fixture.v1' && receipt.nativeQualified === false && receipt.state === 'verified'
    && receipt.fixtureId === input.fixtureId && receipt.expectedRecords === input.expectedRecords
    && receipt.seededAt === seededAt && receipt.usageRecords === input.expectedRecords,
  'Usage inspection did not verify the retained snapshot')
  checkInspection(receipt, startup, shell, 'Usage')
  return receipt
}

async function startupWorkload({ expected, retained, startup, command, shell, raw, record }) {
  const history = expected && await verifyHistory(expected, startup, command, shell)
  const usage = retained && await verifyUsage(retained, startup, command, shell)
  record({ ...raw, ...(history && { history }), ...(usage && { usage }) })
  return { ...(history && { historyMessages: history.historyMessages }), ...(usage && { usageRecords: usage.usageRecords }) }
}

async function collectColdStartup({ runId, shell, waitForStartup, record, history, usage, command }) {
  const expected = expectedHistory(history, command)
  const retained = expectedUsage(usage, command)
  const pkg = qualificationProfile(false).package
  assert(typeof runId === 'string' && /^[a-zA-Z0-9-]+$/.test(runId) && runId !== 'manual', 'Missing cold launch identity')
  assert.equal(shell(`run-as ${pkg} pwd`), `/data/user/0/${pkg}`, 'Unexpected offline storage')
  // Only a silent no-match is evidence of absence. A disconnected adb,
  // missing pidof or a diagnostic is not an observed cold launch.
  const before = shell(`pidof ${pkg} 2>&1; echo status=$?`)
  assert.equal(before, 'status=1', 'Cold launch requires an absent offline process')
  const launch = shell(`am start -W -n ${pkg}/.MainActivity --es stage9Mode app --es stage9RunId ${runId} --es stage9StartupPss 1`)
  const receipt = await waitForStartup(runId)
  const raw = { runId, before, launch, receipt }
  record(raw)
  assert(receipt?.id === runId && receipt.name === 'startup' && !receipt.error, 'Missing successful cold launch receipt')
  const value = receipt.value
  assertQualificationStartupReady(value)
  const { clock, pid, uptimeMs, processElapsedMs, activityElapsedMs, memorySampleIntervalMs, memorySamples } = value
  assert.equal(shell(`pidof ${pkg}`), String(pid), 'Cold launch process changed')
  assertForeground(shell, pkg)
  assert.equal(memorySampleIntervalMs, androidPss.memorySampleIntervalMs, 'Unexpected startup PSS interval')
  const sample = { scenario: 'cold-start', runId, sampleId: 'cold-' + runId, pidBefore: null, pidAfter: pid,
    start: { clock, phase: 'process-start', atMs: uptimeMs - processElapsedMs },
    end: { clock, phase: value.startupPhase, atMs: uptimeMs },
    ...androidPss, memorySamples }
  const result = summarizeStartup(sample)
  assert(memorySamples[0].atMs >= uptimeMs - activityElapsedMs, 'Startup PSS sampling cannot precede activity creation')
  if (expected || retained) {
    const startup = { runId, clock, pid, uptimeMs, processStartUptimeMs: sample.start.atMs, fontsLoaded: value.fontsLoaded }
    sample.workload = await startupWorkload({ expected, retained, startup, command, shell, raw, record })
  }
  return result
}

async function collectWarmStartup({ status, shell, command, waitForWarmStartup, record, prompt, history, usage }) {
  const expected = expectedHistory(history, command)
  const retained = expectedUsage(usage, command)
  const pkg = qualificationProfile(false).package
  assert(status?.state === 'ready' && status.package === pkg && status.hermes === true && status.dev === false
    && status.mode === 'app' && Number.isSafeInteger(status.processStartUptimeMs) && status.processStartUptimeMs >= 0
    && typeof status.runId === 'string' && status.runId.trim() && status.runId !== 'manual', 'Warm start needs the ready offline Hermes app')
  const { runId } = status, sampleId = crypto.randomUUID()
  assert.equal(shell(`run-as ${pkg} pwd`), `/data/user/0/${pkg}`, 'Unexpected offline storage')
  const before = shell(`pidof ${pkg}`)
  assert(/^[1-9]\d*$/.test(before) && Number.isSafeInteger(Number(before)), 'Warm start requires one running offline process')
  assertForeground(shell, pkg)
  const armed = await command('warm-start-arm', expected ? { sampleId, history: expected.projection } : { sampleId })
  record({ status, sampleId, before, armed })
  assert(armed?.runId === runId && armed.sampleId === sampleId
    && typeof armed.commandId === 'string' && armed.commandId.trim(), 'Missing current warm-start arm receipt')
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
  prompt({ runId, sampleId, commandId: armed.commandId, timeoutMs: WARM_START_TIMEOUT_MS })
  const receipt = await waitForWarmStartup(runId, sampleId, WARM_START_TIMEOUT_MS)
  const raw = { status, sampleId, before, armed, receipt }
  record(raw)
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
  const result = summarizeStartup(sample)
  assert.equal(shell(`pidof ${pkg}`), before, 'Warm start process changed after presentation')
  assertForeground(shell, pkg)
  if (expected) assert.deepEqual(receipt.history, expected.projection, 'Warm start did not retain the hydrated history')
  if (expected || retained) {
    sample.workload = await startupWorkload({ expected, retained, startup, command, shell, raw, record })
  }
  return result
}

module.exports = { collectColdStartup, collectWarmStartup, WARM_START_TIMEOUT_MS, expectedHistory, verifyHistory, expectedUsage, verifyUsage }

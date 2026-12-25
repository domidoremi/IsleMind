// Single cold/manual-warm observations of the offline qualification app.
// Never stop a running process or claim a full native workload here.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { assertQualificationStartupReady, assertQualificationAppStateTransition,
  qualificationProfile } = require('./native-availability-qualification')
const { measureNativeInterval } = require('./provider-native-performance-measurements')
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

async function collectColdStartup({ runId, shell, waitForStartup, record }) {
  const pkg = qualificationProfile(false).package
  assert(typeof runId === 'string' && /^[a-zA-Z0-9-]+$/.test(runId) && runId !== 'manual', 'Missing cold launch identity')
  assert.equal(shell(`run-as ${pkg} pwd`), `/data/user/0/${pkg}`, 'Unexpected offline storage')
  // Only a silent no-match is evidence of absence. A disconnected adb,
  // missing pidof or a diagnostic is not an observed cold launch.
  const before = shell(`pidof ${pkg} 2>&1; echo status=$?`)
  assert.equal(before, 'status=1', 'Cold launch requires an absent offline process')
  const launch = shell(`am start -W -n ${pkg}/.MainActivity --es stage9Mode app --es stage9RunId ${runId} --es stage9StartupPss 1`)
  const receipt = await waitForStartup(runId)
  record({ runId, before, launch, receipt })
  assert(receipt?.id === runId && receipt.name === 'startup' && !receipt.error, 'Missing successful cold launch receipt')
  const value = receipt.value
  assertQualificationStartupReady(value)
  const { clock, pid, uptimeMs, processElapsedMs, activityElapsedMs, memorySampleIntervalMs, memorySamples } = value
  assert.equal(shell(`pidof ${pkg}`), String(pid), 'Cold launch process changed')
  assertForeground(shell, pkg)
  assert(Number.isSafeInteger(memorySampleIntervalMs) && memorySampleIntervalMs > 0, 'Missing startup PSS interval')
  const sample = { scenario: 'cold-start', runId, sampleId: 'cold-' + runId, pidBefore: null, pidAfter: pid,
    start: { clock, phase: 'process-start', atMs: uptimeMs - processElapsedMs },
    end: { clock, phase: value.startupPhase, atMs: uptimeMs },
    memorySampler: 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)',
    memorySampleIntervalMs, memorySamples }
  const result = summarizeStartup(sample)
  assert(memorySamples.every(point => Number.isSafeInteger(point.atMs) && point.atMs >= uptimeMs - activityElapsedMs),
    'Startup PSS sampling cannot precede activity creation or use fractional uptime')
  return result
}

async function collectWarmStartup({ status, shell, command, waitForWarmStartup, record, prompt }) {
  const pkg = qualificationProfile(false).package
  assert(status?.state === 'ready' && status.package === pkg && status.hermes === true && status.dev === false
    && typeof status.runId === 'string' && status.runId.trim() && status.runId !== 'manual', 'Warm start needs the ready offline Hermes app')
  const { runId } = status, sampleId = crypto.randomUUID()
  assert.equal(shell(`run-as ${pkg} pwd`), `/data/user/0/${pkg}`, 'Unexpected offline storage')
  const before = shell(`pidof ${pkg}`)
  assert(/^[1-9]\d*$/.test(before) && Number.isSafeInteger(Number(before)), 'Warm start requires one running offline process')
  assertForeground(shell, pkg)
  const armed = await command('warm-start-arm', { sampleId })
  record({ status, sampleId, before, armed })
  assert(armed?.runId === runId && armed.sampleId === sampleId
    && typeof armed.commandId === 'string' && armed.commandId.trim(), 'Missing current warm-start arm receipt')
  const startup = armed.startupReference
  assert(startup?.runId === runId && startup.clock === 'android-uptime'
    && Number.isSafeInteger(startup.pid) && startup.pid > 0
    && Number.isSafeInteger(startup.processStartUptimeMs) && startup.processStartUptimeMs >= 0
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
  record({ status, sampleId, before, armed, receipt })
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
  assert(Number.isSafeInteger(memorySampleIntervalMs) && memorySampleIntervalMs > 0, 'Missing warm-start PSS interval')
  const sample = { scenario: 'warm-start', runId, sampleId, pidBefore: Number(before), pidAfter: pid,
    start: { clock, phase: 'foreground-resume', atMs: resumeUptimeMs },
    end: { clock, phase: 'root-navigation-presented', atMs: uptimeMs },
    memorySampler: 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)',
    memorySampleIntervalMs, memorySamples }
  const result = summarizeStartup(sample)
  assert(memorySamples.every(point => Number.isSafeInteger(point.atMs)), 'Warm-start PSS needs integer native uptime')
  assert.equal(shell(`pidof ${pkg}`), before, 'Warm start process changed after presentation')
  assertForeground(shell, pkg)
  return result
}

module.exports = { collectColdStartup, collectWarmStartup, WARM_START_TIMEOUT_MS }

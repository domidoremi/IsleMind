// A single opt-in cold launch of the offline qualification app. Never stop a
// running process to obtain a sample or claim a full native workload here.
const assert = require('node:assert/strict')
const { assertQualificationStartupReady, qualificationProfile } = require('./native-availability-qualification')
const { measureNativeInterval } = require('./provider-native-performance-measurements')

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
  const resumed = shell('dumpsys activity activities | grep mResumedActivity')
  const components = resumed.split(/\s+/)
  assert(components.includes(`${pkg}/.MainActivity`) || components.includes(`${pkg}/${pkg}.MainActivity`), 'Offline app is not in front')
  assert(Number.isSafeInteger(memorySampleIntervalMs) && memorySampleIntervalMs > 0, 'Missing startup PSS interval')
  const sample = { scenario: 'cold-start', runId, sampleId: 'cold-' + runId, pidBefore: null, pidAfter: pid,
    start: { clock, phase: 'process-start', atMs: uptimeMs - processElapsedMs },
    end: { clock, phase: value.startupPhase, atMs: uptimeMs },
    memorySampler: 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)',
    memorySampleIntervalMs, memorySamples }
  const metrics = measureNativeInterval(sample)
  assert(memorySamples.every(point => Number.isSafeInteger(point.atMs) && point.atMs >= uptimeMs - activityElapsedMs),
    'Startup PSS sampling cannot precede activity creation or use fractional uptime')
  return { schema: 'islemind.native-cold-start.v1', nativeQualified: false, sample,
    ...metrics, firstSampleDelayMs: memorySamples[0].atMs - sample.start.atMs }
}

module.exports = { collectColdStartup }

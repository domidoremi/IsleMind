// One ordered observation per scenario, all on a single cold launch. The
// collector only borrows fixtures from a previous launch and never stops an app.
const assert = require('node:assert/strict')
const { qualificationProfile } = require('./native-availability-qualification')
const { collectColdStartup, collectWarmStartup, historyFixture, usageFixture, verifyHistory, verifyUsage,
  validateColdObservation, validateWarmObservation, validateHistoryInspection, validateUsageInspection } = require('./native-startup-measurement')
const { validateStreamObservation } = require('./native-stream-batch')
const { validateUsageObservation } = require('./native-usage-batch')

const SCHEMA = 'islemind.native-performance-launch.v1'
const LAUNCH_FILE = 'native-performance-launch.json'
const profile = qualificationProfile(false)

function performanceIdentity(build, apk, environment) {
  assert(build?.schema === 'islemind.native-availability-build.v1' && build.productionRelease === false
    && build.buildType === profile.buildType && build.profile === profile.name && build.package === profile.package
    && build.apkSha256 === apk.sha256 && apk.profile === profile.name && apk.package === profile.package
    && apk.internet === false && apk.backup === false && apk.sharedUid === false,
  'Expected the inspected offline qualification build and matching APK')
  return {
    source: { revision: build.sourceRevision, inputFingerprintSha256: build.inputFingerprintSha256,
      apkSha256: apk.sha256, installedApkSha256: apk.installedApkSha256, signingCertificateSha256: apk.certificateSha256 },
    device: { serial: environment.serial, model: environment.model, osBuild: environment.fingerprint, abi: environment.abi },
  }
}

function launchContext({ source, device, history, usage }, runId) {
  assert(typeof runId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(runId), 'Missing launch UUID')
  assert(typeof source?.revision === 'string' && /^[a-f0-9]{40}$/i.test(source.revision)
    && [source.inputFingerprintSha256, source.apkSha256, source.signingCertificateSha256].every(value =>
      typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)) && source.installedApkSha256 === source.apkSha256,
  'Missing qualification inputs or different installed APK')
  assert(['serial', 'model', 'osBuild', 'abi'].every(key => typeof device?.[key] === 'string' && device[key].trim()),
    'Missing native device identity')
  const expected = historyFixture(history), retained = usageFixture(usage)
  assert(expected.input.expectedMessages % 2 === 0, 'Only even histories end with an assistant response')
  const suffix = runId.replaceAll('-', '') + '-0'
  return { expected, retained, streamId: 'stream-' + suffix, usageId: 'usage-' + suffix }
}

function checkCold(raw) {
  const cold = validateColdObservation(raw.cold, raw)
  const { display, fixtureSettings } = raw.cold.receipt.value
  assert(fixtureSettings?.autoUpdateCheckEnabled === false, 'Run prepare-startup on an earlier isolated offline bench launch to disable update checks')
  assert([display?.refreshRateHz, display?.fontScale].every(value => Number.isFinite(value) && value > 0)
    && [display.densityDpi, display.widthPx, display.heightPx].every(value => Number.isSafeInteger(value) && value > 0),
  'Missing Android display conditions at presentation')
  return { ...cold, display }
}

function checkFirstWarmArm({ armed, sampleId }) {
  // The command count excludes unmeasured resumes. Only the initial AppState
  // snapshot may precede foreground activation without interrupting this launch.
  assert(armed.commandId === 'warm-' + sampleId + '-1'
    && armed.lifecycle.every(({ state }, index) => state === 'active' || (index === 0 && (state === null || state === 'background'))),
  'Expected the first warm start since cold start')
}

function checkWarm(raw, cold) {
  const { sample } = validateWarmObservation(raw.warm, { history: raw.history, usage: raw.usage,
    startupReference: cold.startupReference, activityStart: cold.activityStart })
  checkFirstWarmArm(raw.warm)
  assert.deepEqual(raw.warm.receipt.presented.display, cold.display, 'Warm start display changed')
  return sample
}

function checkOperation(raw, key, cold, previous, context) {
  const receipt = raw[key], stream = key === 'stream'
  const validate = stream ? validateStreamObservation : validateUsageObservation
  const { sample, attempt } = validate(receipt, { sampleId: stream ? context.streamId : context.usageId,
    startupReference: cold.startupReference, activityStart: cold.activityStart, history: context.expected.projection,
    usage: raw.usage, sequence: 0, previousEnd: previous.end.atMs })
  assert.equal(attempt, 1, 'Expected the first operation of this type since cold start')
  assert.deepEqual(receipt.presented.display, cold.display, 'Operation display changed')
  if (!stream) {
    assert(receipt.scope === 'actual-usage-page-on-isolated-package' && receipt.activeTab === 'overview'
      && receipt.pricingState === 'ready' && receipt.fixturePreflightExcluded === true && receipt.hermes === true && receipt.dev === false
      && receipt.lifecycleScope === 'uninterrupted-active-app', 'Missing foreground Usage overview presentation')
    const query = JSON.parse(receipt.queryKey)
    assert(Number.isSafeInteger(query?.[0]?.endAt) && query[0].endAt > 0, 'Missing Usage overview interval')
    assert.deepEqual(query, [{ endAt: query[0].endAt, includeEstimated: false }, 0], 'Expected unfiltered first Usage page')
    // The fixture's newest request starts 10 ms before seededAt. SQLite
    // excludes a request starting exactly at the end of the queried range.
    assert(query[0].endAt > raw.usage.seededAt - 10, 'Usage overview excludes the newest seeded request')
  }
  return sample
}

// Recompute exclusively from raw native observations; no summary or declared
// stream count is ever substituted for the same launch's visible tail.
function validatePerformanceLaunch(raw) {
  assert(raw?.schema === SCHEMA && raw.nativeQualified === false, 'Unknown paired Android launch')
  const context = launchContext(raw, raw.cold?.runId)
  const cold = checkCold(raw), warm = checkWarm(raw, cold)
  const stream = checkOperation(raw, 'stream', cold, warm, context)
  const overview = checkOperation(raw, 'overview', cold, stream, context)
  validateHistoryInspection(raw.after?.history, context.expected, cold.startupReference)
  validateUsageInspection(raw.after?.usage, context.retained, cold.startupReference)
  assert.equal(raw.after?.installedApkSha256, raw.source.apkSha256, 'Installed qualification APK changed during collection')
  return { source: raw.source, device: raw.device, history: raw.history, usage: raw.usage,
    conditions: { ...cold.display, ...stream.workload, memorySampler: stream.memorySampler,
      memorySampleIntervalMs: stream.memorySampleIntervalMs }, samples: [cold.sample, warm, stream, overview] }
}

async function collectPerformanceLaunch({ runId, history, usage, identity, shell, command, record,
  waitForStartup, readStatus, waitForWarmStartup, prompt, installedHash }) {
  const raw = { schema: SCHEMA, nativeQualified: false, ...identity, history, usage }
  const context = launchContext(raw, runId)
  const { expected, retained, streamId, usageId } = context
  const save = key => value => { raw[key] = value; record(raw) }
  await collectColdStartup({ runId, shell, command, waitForStartup, history, usage, record: save('cold') })
  const cold = checkCold(raw)
  const status = readStatus()
  assert(status?.runId === runId && status.processStartUptimeMs === cold.startupReference.processStartUptimeMs,
    'Expected current foreground launch before arming warm start')
  await collectWarmStartup({ status, shell, command, waitForWarmStartup, history, usage, record: save('warm'),
    prompt(detail) {
      checkFirstWarmArm(raw.warm)
      prompt(detail)
    } })
  const warm = checkWarm(raw, cold)
  function checkProcess() {
    assert.equal(shell('pidof ' + profile.package), String(cold.startupReference.pid), 'Offline process changed between observations')
  }
  // Usage navigation leaves Home, so the stream must precede it.
  checkProcess()
  save('stream')(await command('stream-history-observe', { sampleId: streamId, history: expected.projection, usage }, 45000))
  const stream = checkOperation(raw, 'stream', cold, warm, context)
  checkProcess()
  save('overview')(await command('usage-ui-observe', { sampleId: usageId, history: expected.projection, ...retained.input }, 45000))
  checkOperation(raw, 'overview', cold, stream, context)
  checkProcess()
  save('after')({ history: await verifyHistory(expected, cold.startupReference, command, shell),
    usage: await verifyUsage(retained, cold.startupReference, command, shell), installedApkSha256: installedHash() })
  assert.equal(raw.after.installedApkSha256, raw.source.apkSha256, 'Installed qualification APK changed during collection')
  return raw
}

module.exports = { LAUNCH_FILE, performanceIdentity, collectPerformanceLaunch, validatePerformanceLaunch }

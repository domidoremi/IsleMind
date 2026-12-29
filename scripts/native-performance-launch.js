// One ordered observation per scenario, all on a single cold launch. The
// collector only borrows fixtures from a previous launch and never stops an app.
const assert = require('node:assert/strict')
const { assertAppStateOwner, qualificationProfile } = require('./native-availability-qualification')
const { collectColdStartup, collectWarmStartup, historyFixture, usageFixture, verifyHistory, verifyUsage,
  validateColdObservation, validateWarmObservation, validateHistoryInspection, validateUsageInspection } = require('./native-startup-measurement')
const { validateStreamObservation } = require('./native-stream-batch')
const { validateUsageObservation } = require('./native-usage-batch')

const SCHEMA = 'islemind.native-performance-launch.v2'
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

function checkInspectionOrder({ history, usage }, first) {
  assert(history.inspectionSequence === first && usage.inspectionSequence === first + 1,
    'Unexpected fixture inspection order: expected history #' + first + ' and Usage #' + (first + 1))
}

function checkCold(raw) {
  const cold = validateColdObservation(raw.cold, raw)
  checkInspectionOrder(raw.cold, 1)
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
  checkInspectionOrder(raw.warm, 3)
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
  return sample
}

function checkAfter(raw, { runId, processStartUptimeMs }) {
  checkInspectionOrder(raw.after, 5)
  // The two operation guards cover only their own measurements. A return in
  // either gap can refresh the UI without changing the process or Activity.
  const previous = raw.warm.receipt.lifecycle, current = raw.after.lifecycle
  assertAppStateOwner(runId, processStartUptimeMs, current)
  assert.deepEqual(current.slice(0, previous.length), previous, 'Warm AppState history changed')
  assert(current.slice(previous.length).every(event => event.state === 'active'),
    'Unexpected interruption or unmeasured resume after warm presentation')
  assert.equal(raw.after.installedApkSha256, raw.source.apkSha256, 'Installed qualification APK changed during collection')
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
  checkAfter(raw, cold.startupReference)
  return { source: raw.source, device: raw.device, history: raw.history, usage: raw.usage,
    conditions: { ...cold.display, ...stream.workload, memorySampler: stream.memorySampler,
      memorySampleIntervalMs: stream.memorySampleIntervalMs }, samples: [cold.sample, warm, stream, overview] }
}

async function collectPerformanceLaunch({ runId, history, usage, identity, shell, command, record,
  waitForStartup, readStatus, waitForWarmStartup, readLifecycle, prompt, installedHash }) {
  const raw = { schema: SCHEMA, nativeQualified: false, ...identity, history, usage }
  const context = launchContext(raw, runId)
  const { expected, retained, streamId, usageId } = context
  const save = key => value => { raw[key] = value; record(raw) }
  await collectColdStartup({ runId, shell, command, waitForStartup, history, usage, record: save('cold') })
  const cold = checkCold(raw)
  const status = readStatus()
  assert(status?.runId === runId && status.processStartUptimeMs === cold.startupReference.processStartUptimeMs,
    'Expected current foreground launch before arming warm start')
  await collectWarmStartup({ status, cold, shell, command, waitForWarmStartup, history, usage, record: save('warm'),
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
  save('after')({ lifecycle: readLifecycle(), history: await verifyHistory(expected, cold.startupReference, command, shell),
    usage: await verifyUsage(retained, cold.startupReference, command, shell), installedApkSha256: installedHash() })
  checkAfter(raw, cold.startupReference)
  return raw
}

module.exports = { LAUNCH_FILE, performanceIdentity, collectPerformanceLaunch, validatePerformanceLaunch }

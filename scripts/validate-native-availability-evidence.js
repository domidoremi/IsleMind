#!/usr/bin/env node
// Pure, repeatable evidence gate. No ADB, provider, installation or data mutation.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { stripVTControlCharacters } = require('node:util')
const { C4_ACCEPTANCE, assertC4Preservation, assertQualificationStartupReady,
  assertAppStateOwner, assertQualificationAppStateTransition } = require('./native-availability-qualification')
const base = path.resolve(process.argv[2])
const load = name => JSON.parse(fs.readFileSync(path.join(base, name), 'utf8').replace(/^\uFEFF/, ''))
if (process.argv.includes('--qualification')) {
  const { validateQualificationProbe } = require('./native-availability-qualification')
  const result = validateQualificationProbe(load('qualification.json'))
  fs.writeFileSync(path.join(base, 'qualification-verdict.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
  return
}
function stats(values) {
  const a = [...values].sort((a, b) => a - b)
  // FrameMetrics returns a negative sentinel for an unavailable duration. Keep
  // it out of passing sample counts/percentiles by rejecting, not filtering it.
  assert(a.length && a.every(value => Number.isFinite(value) && value >= 0), 'Missing/non-finite/negative native measurements')
  return { n: a.length, min: a[0], median: a[Math.ceil(a.length * .5) - 1], p95: a[Math.ceil(a.length * .95) - 1], max: a.at(-1) }
}
const final = load('final/measurements.json'), startup = load('startup-qualified/measurements.json'), recovery = load('recovery/measurements.json')
const installation = load('qualified-install/installation.json'), gates = load('gates/gates.json')
const baseline = load('install/preservation-before.json'), preserved = load('preservation/preservation-final.json')
const retention = load('retention/measurements.json')
const checks = [], metrics = {}, policy = final.protocol.acceptance
assert.deepEqual(policy, C4_ACCEPTANCE, 'Receipt acceptance budgets do not match the C4 policy')
const check = (name, pass, evidence) => checks.push({ name, passed: Boolean(pass), evidence })
function trials(prefix, length) {
  return Array.from({ length }, (_, index) => `${prefix}-${index}`)
}
function hasTrials(observations, expected) {
  return observations.length === expected.length && observations.every(({ name }, index) => name === expected[index])
}
function distinctLaunches(launches) {
  return launches.every(({ runId }) => typeof runId === 'string' && runId.trim() && runId !== 'manual')
    && new Set(launches.map(item => item.runId)).size === launches.length
}
function get(receipt, name) {
  const matches = receipt.observations.filter(item => item.name === name)
  assert(matches.length === 1, `Missing or duplicate required measurement: ${name}`)
  return matches[0].value
}
// Match the device recorded at installation, not just the model. Thermal,
// battery and display readings can legitimately change between samples.
const device = load('qualified-install/device-environment.json')
const identityFields = ['serial', 'model', 'fingerprint', 'android', 'sdk', 'abi']
const sameDevice = environment => identityFields.every(key => environment?.[key] === device[key])
const apkSha256 = installation.identity.sha256
check('final APK identity and authorized hardware', typeof apkSha256 === 'string' && /^[a-f0-9]{64}$/i.test(apkSha256)
  && identityFields.every(key => typeof device?.[key] === 'string' && device[key].trim())
  && device.model === 'M2007J3SC' && device.android === '12' && ['31', '32'].includes(device.sdk) && device.abi.split(',').includes('arm64-v8a')
  && [final, startup, recovery, retention].every(r => r.completedAt && r.apkSha256 === apkSha256
    && sameDevice(r.environmentBefore) && sameDevice(r.environmentAfter)), installation.identity)
check('separate UID, no network, no restore', installation.uid !== baseline.identity.userId
  && installation.identity.internet === false && installation.identity.backup === false && installation.identity.sharedUid === false, installation.uid)
check('original private files and installed code unchanged', assertC4Preservation(baseline, preserved),
{ files: baseline.files.length, sha256: preserved.manifestSha256 })
check('23 required host gates plus combined unit suite', gates.length === 24 && gates.every(g => g.exitCode === 0), gates)
const jest = load('gates/jest.json')
check('no skipped/failed Jest tests', jest.success === true && jest.wasInterrupted === false
  && jest.numFailedTests === 0 && jest.numPendingTests === 0 && jest.numTodoTests === 0
  && jest.numFailedTestSuites === 0 && jest.numPendingTestSuites === 0 && jest.numRuntimeErrorTestSuites === 0
  && Number.isSafeInteger(jest.numPassedTests) && jest.numPassedTests > 0 && jest.numPassedTests === jest.numTotalTests
  && Number.isSafeInteger(jest.numPassedTestSuites) && jest.numPassedTestSuites > 0 && jest.numPassedTestSuites === jest.numTotalTestSuites,
  { suites: jest.numPassedTestSuites, totalSuites: jest.numTotalTestSuites, failedSuites: jest.numFailedTestSuites,
    passed: jest.numPassedTests, total: jest.numTotalTests, pending: jest.numPendingTests, todo: jest.numTodoTests,
    interrupted: jest.wasInterrupted, success: jest.success })

// The combined log includes Jest after Bun. Require one complete run of the
// current SQLite partition and keep the original 30-test minimum.
const sqliteTargets = require('../package.json').scripts['test:sqlite'].split(/\s+/)
  .filter(arg => arg.startsWith('./src/')).map(arg => arg.slice(2))
const unitLines = stripVTControlCharacters(fs.readFileSync(path.join(base, 'gates/test.log'), 'utf8'))
  .split(/\r?\n/).map(line => line.trim().replaceAll('\\', '/'))
const sqliteFiles = unitLines.filter(line => /^(?:\.\/)?src\/.+\.test\.ts:$/.test(line))
  .map(line => line.replace(/^\.\//, '').slice(0, -1)).sort()
const filesMatch = new Set(sqliteTargets).size === sqliteTargets.length && sqliteFiles.length === sqliteTargets.length
  && sqliteTargets.sort().every((file, index) => file === sqliteFiles[index])
const totals = unitLines.map(line => /^Ran (\d+) tests? across (\d+) files?\.?(?: \[.+\])?$/.exec(line)).filter(Boolean)
const counts = unitLines.map(line => /^(\d+) (pass|fail|skip|todo)$/.exec(line)).filter(Boolean)
function count(label, missing = null) {
  const rows = counts.filter(match => match[2] === label)
  if (!rows.length) return missing
  return rows.length === 1 ? Number(rows[0][1]) : null
}
const passed = count('pass'), failed = count('fail'), skipped = count('skip', 0), todo = count('todo', 0)
const suites = totals.length === 1 ? Number(totals[0][2]) : null
check('real SQLite partition ran without failures/skips', filesMatch && suites > 0 && suites === sqliteTargets.length
  && failed === 0 && skipped === 0 && todo === 0
  && Number.isSafeInteger(passed) && passed >= 30 && passed === Number(totals[0][1]),
  { suites, passed, failed, skipped, todo, expectedSuites: sqliteTargets.length, filesMatch, summaries: totals.length })
const query = get(final, 'queries')
for (const [field, limit] of [['first', policy.detailSqlP95Ms], ['detail', policy.detailSqlP95Ms],
  ['filtered', policy.filteredSqlP95Ms], ['aggregates', policy.aggregateP95Ms]]) {
  metrics[field] = stats(query[field])
  check(`${field} latency`, query[field].length >= 30 && metrics[field].p95 <= limit, { ...metrics[field], limitMs: limit })
}
metrics.renderedFirstPage = stats(get(final, 'ui').samples.map(sample => sample.elapsedMs))
check('rendered first page', metrics.renderedFirstPage.n >= 10 && metrics.renderedFirstPage.p95 <= policy.uiFirstPageP95Ms, metrics.renderedFirstPage)
const starts = startup.observations.filter(o => /^startup-/.test(o.name))
for (const observation of starts) assertQualificationStartupReady(observation.value)
const empty = starts.filter(o => o.name.startsWith('startup-0-')).map(o => o.value.activityElapsedMs)
const full = starts.filter(o => o.name.startsWith('startup-500-')).map(o => o.value.activityElapsedMs)
// Preserve the collector's ABBA order and check a new Android process per launch.
const expectedStartups = [0, 500, 500, 0].flatMap((rows, block) => trials(`startup-${rows}-${block}`, 5))
const launches = starts.map(o => o.value)
metrics.startup = { empty: stats(empty), populated: stats(full) }
metrics.startup.medianIncreaseMs = metrics.startup.populated.median - metrics.startup.empty.median
check('startup impact and no eager history reads', hasTrials(starts, expectedStartups) && distinctLaunches(launches)
  && launches.every((item, i) => !i || item.uptimeMs - item.processElapsedMs > launches[i - 1].uptimeMs)
  && metrics.startup.medianIncreaseMs <= policy.startupPopulatedMedianIncreaseMs
  && launches.every(item => Array.isArray(item.availabilityHistoryReads) && item.availabilityHistoryReads.length === 0), metrics.startup)
check('restart preserves preference and offline fixture setting', starts.every(o => o.value.fixtureSettings.autoUpdateCheckEnabled === false
  && o.value.fixtureSettings.lastPreferredModel?.model === 'fixture-preferred-model'), { starts: starts.length })
const refreshObservations = final.observations.filter(o => /^refresh-\d+$/.test(o.name) || o.name === 'refresh-while-scrolling')
const refreshes = refreshObservations.map(o => o.value)
metrics.refresh = { elapsed: stats(refreshes.map(r => r.elapsedMs)), writeBatches: stats(refreshes.flatMap(r => r.commits)),
  cleanupBatches: stats(refreshes.flatMap(r => r.cleanups)) }
const jsFrames = refreshes.flatMap(r => r.frameIntervalsMs)
metrics.jsFrameIntervals = { ...stats(jsFrames), over50MsFraction: jsFrames.filter(ms => ms > 50).length / jsFrames.length }
check('JS frame responsiveness during refresh', metrics.jsFrameIntervals.n > 100 && metrics.jsFrameIntervals.p95 <= policy.scrollingFrameP95Ms
  && metrics.jsFrameIntervals.over50MsFraction <= policy.scrollingFramesOver50MsFraction, metrics.jsFrameIntervals)
check('refresh writes and bounded retention', hasTrials(refreshObservations, ['refresh-while-scrolling', ...trials('refresh', 10)])
  && metrics.refresh.writeBatches.p95 <= policy.writeBatchP95Ms
  && refreshes.every(r => r.after.history.count <= 500), metrics.refresh)
const cleanupObservations = final.observations.filter(o => /^cleanup-\d+$/.test(o.name))
const cleanups = cleanupObservations.map(o => o.value)
metrics.cleanup = { elapsed: stats(cleanups.map(r => r.elapsedMs)), batches: stats(cleanups.flatMap(r => r.samples)), removed: cleanups.map(r => r.total) }
check('bounded age/count cleanup', hasTrials(cleanupObservations, trials('cleanup', 5))
  && metrics.cleanup.batches.p95 <= policy.cleanupBatchP95Ms
  && cleanups.every(r => r.after.history.count <= 500 && r.total > 0 && r.integrity.foreignKeyViolations.length === 0), metrics.cleanup)
const ageOnly = get(retention, 'age-only-cleanup')
check('seven-day age boundary independent of count ceiling', ageOnly.before.history.count === 64
  && ageOnly.total === 28 && ageOnly.after.history.count === 36,
{ before: 64, removed: ageOnly.total, after: ageOnly.after.history.count, batches: stats(ageOnly.samples) })
// Hermes returns null when memory is unavailable. Arithmetic would silently count it as zero bytes.
function assertHeapSample(sample, location) {
  assert(Number.isFinite(sample?.usedJSHeapSize) && sample.usedJSHeapSize > 0
    && Number.isFinite(sample.totalJSHeapSize) && sample.totalJSHeapSize > 0, `Invalid Hermes heap sample: ${location}`)
}
const maximumQuery = get(final, 'maximum-payload-queries')
// Query commands capture endpoints only. Compare each workload with its own
// baseline and keep intermediate sample counts and refresh peaks separate.
function queryHeapDelta(name, value) {
  assertHeapSample(value.memoryBefore, `${name}.memoryBefore`)
  assertHeapSample(value.memoryAfter, `${name}.memoryAfter`)
  return value.memoryAfter.usedJSHeapSize - value.memoryBefore.usedJSHeapSize
}
for (const { name, value } of refreshObservations) {
  assertHeapSample(value.memoryBefore, `${name}.memoryBefore`)
  assertHeapSample(value.memoryAfter, `${name}.memoryAfter`)
  assert(Array.isArray(value.heapSamples), `Missing Hermes heap samples: ${name}`)
  value.heapSamples.forEach((sample, index) => assertHeapSample(sample, `${name}.heapSamples[${index}]`))
}
const deltas = refreshes.map(r => Math.max(r.memoryAfter.usedJSHeapSize, ...r.heapSamples.map(s => s.usedJSHeapSize)) - r.memoryBefore.usedJSHeapSize)
deltas.push(queryHeapDelta('queries', query), queryHeapDelta('maximum-payload-queries', maximumQuery))
const refreshHeap = refreshes.flatMap(r => [r.memoryBefore, ...r.heapSamples, r.memoryAfter])
metrics.memory = { operationPeakIncreaseBytes: Math.max(...deltas),
  absoluteRefreshPeakUsedBytes: Math.max(...refreshHeap.map(s => s.usedJSHeapSize)),
  heapCapacityPeakBytes: Math.max(...refreshHeap.map(s => s.totalJSHeapSize)),
  sampleCount: refreshes.reduce((sum, r) => sum + r.heapSamples.length, 0) }
check('Hermes JS memory (not PSS)', deltas.every(Number.isFinite) && metrics.memory.sampleCount > 10
  && metrics.memory.operationPeakIncreaseBytes <= policy.additionalUsedJsHeapBytes, metrics.memory)
metrics.storage = refreshes.map(r => ({ dbBytes: r.after.dbBytes, walBytes: r.after.walBytes, history: r.after.history.count, current: r.after.current.count }))
check('actual DB/WAL sizes and unchanged durability', refreshes.every(r => r.after.dbBytes > 0 && r.after.walBytes > 0
  && r.after.journalMode.journal_mode === 'wal' && r.after.synchronous.synchronous === 2 && r.after.foreignKeys.foreign_keys === 1
  && r.after.autoCheckpoint.wal_autocheckpoint === 1000), metrics.storage)
for (const name of ['scroll-frames', 'refresh-scroll-frames']) {
  const captured = get(final, name).native
  const durations = captured.frames.filter(f => !f.firstDraw).map(f => f.totalMs)
  metrics[name] = { ...stats(durations), over50MsFraction: durations.filter(ms => ms > 50).length / durations.length, droppedReports: captured.droppedReports }
  // Android 12 can report an unfinished GPU fence as a Long.MAX_VALUE-like
  // completion. Retain these raw values and conservatively count them as slow
  // in the unchanged gate; never describe the sentinel as an actual long stall.
  const usable = captured.frames.filter(f => !f.firstDraw && f.totalMs < f.intendedVsyncNs / 1e6).map(f => f.totalMs)
  metrics[name].unusableDurationSamples = durations.length - usable.length
  metrics[name].usableMaximumMs = Math.max(...usable)
  check(name, durations.length >= 100 && metrics[name].p95 <= policy.scrollingFrameP95Ms
    && metrics[name].over50MsFraction <= policy.scrollingFramesOver50MsFraction, metrics[name])
}
for (const kind of ['between', 'transaction']) {
  const r = get(recovery, `recovery-${kind}`)
  check(`interrupted refresh: ${kind}`, r.interruption === kind && r.after.database === `stage9-${kind}.db`
    && r.completed && r.orderAdvanced && r.trustedEvidencePreserved && r.falseSuccessPrevented, r)
}
const background = get(recovery, 'background-result'), foreground = get(recovery, 'actual-foreground')
const pause = get(recovery, 'pause-background'), hidden = get(recovery, 'actual-background')
assert(pause.state === 'paused' && pause.kind === 'background', 'Missing background AppState barrier')
assertQualificationAppStateTransition(pause.runId, pause.lifecycle, hidden, 'background')
assertQualificationAppStateTransition(pause.runId, hidden, foreground.events, 'active')
assert.deepEqual(background.lifecycle, foreground.events, 'Refresh completion belongs to a different AppState history')
check('actual background/foreground transition and completion',
  background.storage.current.count === 201 && background.storage.history.count === 204, foreground)
const restartObservations = recovery.observations.filter(o => /^restart-/.test(o.name))
const restarts = restartObservations.map(o => o.value)
const owners = [background.lifecycle[0]]
for (const { lifecycle } of restarts) {
  const owner = lifecycle?.[0]
  assertAppStateOwner(owner?.runId, owner?.processStartUptimeMs, lifecycle)
  owners.push(owner)
}
// Compare against the recovered transaction, not a possibly truncated first restart.
const recovered = get(recovery, 'recovery-transaction').after
const rows = recovered.history.count
check('five restart/recovery integrity checks', hasTrials(restartObservations, trials('restart', 5)) && distinctLaunches(owners)
  && owners.every((item, i) => !i || item.processStartUptimeMs > owners[i - 1].processStartUptimeMs)
  && Number.isSafeInteger(rows) && rows > 0 && recovered.current.count === 201
  && restarts.every(r => r.storage.database === recovered.database && r.storage.history.count === rows
    && r.storage.current.count === 201 && r.integrity.integrity[0].integrity_check === 'ok' && r.integrity.foreignKeyViolations.length === 0),
{ count: restarts.length, rows, observedRows: restarts.map(r => r.storage.history.count) })
check('native UTF-8 boundary rejects atomically', get(final, 'payload-boundary').atomic, get(final, 'payload-boundary'))
const maximum = get(final, 'maximum-payload-seed')
metrics.maximumPayload = { observedNormalizedBytes: maximum.maxNormalizedBytes, storage: maximum.storage,
  query: stats(maximumQuery.detail) }
check('maximum-length Unicode workload', maximum.spec.payload === 'maximum' && maximum.maxNormalizedBytes > 3000
  && maximum.maxNormalizedBytes <= 8192 && metrics.maximumPayload.query.n === 30, metrics.maximumPayload)
const result = { schema: 'islemind.native-availability-verdict.v1', at: new Date().toISOString(), passed: checks.every(c => c.passed),
  checks, metrics, profile: load('selected-profile.json'), limitations: [
    ...(final.protocol.uiScope === 'isolated-model-evidence-inspector'
      ? ['Rendered page measurements cover the qualification-only SQL inspector; the production model availability page has been removed.'] : []),
    'One Android 12 ARM64 M2007J3SC; not cross-OEM/API/ABI or 16-KiB-page certification.',
    'Optimized bundled JS with native debuggability for evidence, not the production signed APK.',
    'Startup compares retained versus empty data in the same implementation; update checks disabled only in fixture settings.',
    'Process force-stop is not physical power loss/LMK/Doze testing.',
    'JS memory is sampled allocation/capacity without forced GC, not retained-object heap analysis.',
    'History bounds do not cap discovery/current catalogs; file high-water/free pages remain allocated after cleanup.',
  ] }
fs.writeFileSync(path.join(base, 'stage9-verdict.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ passed: result.passed, failedChecks: checks.filter(c => !c.passed), metrics }, null, 2))
if (!result.passed) process.exitCode = 1

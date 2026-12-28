// Pure raw-sample preparation/checking. Never launches, builds or installs an app.
// Association with supplied telemetry is not proof of a real device measurement.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { sha256, inside } = require('./dependency-advisory-audit')
const { NATIVE_SCHEMA, nativeScenarioIds, summarize, validateNativeReceipt,
  validateNativeEvidence } = require('./provider-performance-baseline')

const RAW_SCHEMA = 'islemind.provider-native-performance-samples.v1'
const MEASUREMENT_SCOPE = 'native-latency-and-sampled-memory-association'
const ANDROID_PSS_TIMEOUT_MS = 30_000 // Stage9ProcessSampler.TIMEOUT_MS
const androidPss = Object.freeze({
  memorySampler: 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)',
  memorySampleIntervalMs: 100,
})
const boundaries = Object.freeze({
  'cold-start': ['process-start', 'root-navigation-presented'],
  'warm-start': ['foreground-resume', 'root-navigation-presented'],
  'usage-load': ['usage-load-start', 'usage-data-presented'],
  'stream-refresh': ['stream-refresh-start', 'stream-last-batch-presented'],
})
const workloadFields = ['historyMessages', 'usageRecords', 'streamEvents']
const processId = value => Number.isSafeInteger(value) && value > 0
const time = value => Number.isFinite(value) && value >= 0

// Shared with isolated single-scenario collectors. This checks only the
// observation, not workload coverage or association with the full run.
function measureNativeInterval(sample, sampler = sample) {
  assert(sample && nativeScenarioIds.includes(sample.scenario), 'Unknown native sample scenario')
  for (const field of ['sampleId', 'runId']) {
    assert(typeof sample[field] === 'string' && sample[field].trim(), `Missing sample ${field}`)
  }
  const [startPhase, endPhase] = boundaries[sample.scenario]
  assert(sample.start?.phase === startPhase && sample.end?.phase === endPhase, `${sample.sampleId}: wrong measurement endpoints`)
  const clock = sample.start.clock
  assert(['android-uptime', 'hermes-performance-now'].includes(clock) && sample.end.clock === clock,
    `${sample.sampleId}: endpoints need the same monotonic clock`)
  assert(time(sample.start.atMs) && time(sample.end.atMs) && sample.end.atMs >= sample.start.atMs,
    `${sample.sampleId}: invalid monotonic interval`)
  if (['cold-start', 'warm-start'].includes(sample.scenario)) {
    assert.equal(clock, 'android-uptime', 'Startup samples need native uptime, not a JS or host start clock')
    // Presentation follows two Choreographer callbacks, even for an immediate resume.
    assert(sample.end.atMs > sample.start.atMs, sample.sampleId + ': expected a positive startup interval')
  }
  assert(processId(sample.pidAfter), `${sample.sampleId}: missing observed process identity`)
  if (sample.scenario === 'cold-start') {
    assert((sample.pidBefore === null || processId(sample.pidBefore)) && sample.pidBefore !== sample.pidAfter,
      `${sample.sampleId}: cold start needs a changed or initially absent PID`)
  } else assert(processId(sample.pidBefore) && sample.pidBefore === sample.pidAfter,
    `${sample.sampleId}: warm/operation samples need the same observed PID`)
  assert(Array.isArray(sample.memorySamples) && sample.memorySamples.length, `${sample.sampleId}: missing raw memory observations`)
  const fixedPss = sampler?.memorySampler === androidPss.memorySampler
  if (fixedPss) {
    assert(clock === 'android-uptime' && Number.isSafeInteger(sample.start.atMs)
      && Number.isSafeInteger(sample.end.atMs) && Number.isSafeInteger(sampler.memorySampleIntervalMs)
      && sampler.memorySampleIntervalMs > 0, `${sample.sampleId}: invalid PSS clock or fixed delay`)
  }
  let lastAtMs = sample.start.atMs, maxObservedMemoryBytes = 0, maxUnobservedGapMs = 0
  for (const [index, memory] of sample.memorySamples.entries()) {
    assert(memory && memory.clock === clock && time(memory.atMs) && memory.atMs >= lastAtMs
      && memory.atMs <= sample.end.atMs && Number.isSafeInteger(memory.bytes) && memory.bytes > 0,
    `${sample.sampleId}: invalid, unordered or differently clocked memory observation`)
    if (fixedPss) {
      assert(Number.isSafeInteger(memory.atMs) && memory.bytes % 1024 === 0,
        `${sample.sampleId}: expected PSS in whole KiB and integer uptime`)
      // Stage9ProcessSampler posts the first read immediately and delays only
      // between completed reads. Neither edge of the window is a sample.
      assert(index === 0 || memory.atMs - lastAtMs >= sampler.memorySampleIntervalMs,
        `${sample.sampleId}: PSS reads violate the fixed delay`)
    }
    maxObservedMemoryBytes = Math.max(maxObservedMemoryBytes, memory.bytes)
    maxUnobservedGapMs = Math.max(maxUnobservedGapMs, memory.atMs - lastAtMs)
    lastAtMs = memory.atMs
  }
  if (fixedPss && sampler.memorySampleIntervalMs === androidPss.memorySampleIntervalMs) {
    // Cold sampling starts after process creation, no later than its first
    // read. UI operations start at sampling; warm resume is already inside
    // the stricter arm-to-presentation deadline checked on the full receipt.
    const cold = sample.scenario === 'cold-start'
    const latestStart = cold ? sample.memorySamples[0].atMs : sample.start.atMs
    assert(sample.end.atMs - latestStart < ANDROID_PSS_TIMEOUT_MS,
      sample.sampleId + ': ' + (cold ? 'Startup ' : '') + 'PSS sampler expired before presentation')
  }
  return { latencyMs: sample.end.atMs - sample.start.atMs,
    maxObservedMemoryBytes, maxUnobservedGapMs: Math.max(maxUnobservedGapMs, sample.end.atMs - lastAtMs) }
}

const heapScope = 'Hermes heap at operation endpoints; does not observe in-operation peaks'

// Old stream receipts have no heap readings. Hermes can also return null;
// neither absence nor an incomplete pair is a zero-byte observation.
function readHeapEndpoints({ memoryBefore, memoryAfter, memoryScope, hermes, dev, sampleId }) {
  if (memoryBefore == null && memoryAfter == null) return null
  assert(memoryScope === heapScope && hermes === true && dev === false, sampleId + ': unexpected Hermes heap scope')
  function used(point) {
    if (point == null) return null
    const { usedJSHeapSize, totalJSHeapSize } = point
    assert([usedJSHeapSize, totalJSHeapSize].every(value => value === null || (Number.isSafeInteger(value) && value > 0)),
      sampleId + ': invalid Hermes heap endpoint')
    return usedJSHeapSize
  }
  const beforeUsedBytes = used(memoryBefore), afterUsedBytes = used(memoryAfter)
  return beforeUsedBytes === null || afterUsedBytes === null ? null : { beforeUsedBytes, afterUsedBytes }
}

function measureUiOperation(receipt) {
  const { androidObservation, sampleId, runId } = receipt
  const sample = { ...androidObservation, runId, sampleId, hermesHeapEndpoints: readHeapEndpoints(receipt) }
  return { sample, metrics: measureNativeInterval(sample) }
}

function summarizeHeapEndpoints(samples) {
  let validPairs = 0, maxDelta = null
  for (const { sampleId, hermesHeapEndpoints: pair } of samples) {
    if (!pair) continue
    validPairs++
    const deltaBytes = pair.afterUsedBytes - pair.beforeUsedBytes
    if (!maxDelta || deltaBytes > maxDelta.deltaBytes) maxDelta = { sampleId, ...pair, deltaBytes }
  }
  return { scope: heapScope, validPairs, missingPairs: samples.length - validPairs, maxDelta }
}

// One observed maximum per window, not one vote per read. Longer intervals
// should not dominate the percentiles. These are not continuous peak samples.
function summarizeMemoryWindows(windows) {
  const maxima = windows.map(value => value.maxObservedMemoryBytes)
  const { p50Ms: p50Bytes, p95Ms: p95Bytes, maxMs: maxBytes, percentileMethod } = summarize(maxima)
  const maxSampleId = windows[maxima.indexOf(maxBytes)].sample.sampleId
  return { sampleCount: windows.reduce((total, value) => total + value.sample.memorySamples.length, 0),
    singleReadingWindows: windows.filter(value => value.sample.memorySamples.length === 1).length,
    windowMaxima: { p50Bytes, p95Bytes, percentileMethod, maxSampleId } }
}

function summarizeUiBatch(observations) {
  const samples = observations.map(value => value.sample)
  checkLaunchWindows(samples)
  const metrics = observations.map(({ sample, metrics }) => ({ sample, ...metrics }))
  return { latency: summarize(metrics.map(value => value.latencyMs)),
    memoryObservation: summarizeMemoryWindows(metrics),
    maxObservedMemoryBytes: Math.max(...metrics.map(value => value.maxObservedMemoryBytes)),
    maxUnobservedGapMs: Math.max(...metrics.map(value => value.maxUnobservedGapMs)),
    hermesHeapEndpoints: summarizeHeapEndpoints(samples) }
}

function validateSample(sample, conditions) {
  const metrics = measureNativeInterval(sample, conditions)
  for (const field of workloadFields) {
    assert(Number.isSafeInteger(sample.workload?.[field]) && sample.workload[field] > 0
      && sample.workload[field] === conditions?.[field], `${sample.sampleId}: actual workload does not match ${field}`)
  }
  // Earlier samples specify the sampler only on the run. Never silently
  // relabel a sample that carries its own method or interval.
  if (Object.hasOwn(sample, 'memorySampler') || Object.hasOwn(sample, 'memorySampleIntervalMs')) {
    assert(sample.memorySampler === conditions.memorySampler && sample.memorySampleIntervalMs === conditions.memorySampleIntervalMs,
      `${sample.sampleId}: memory sampler does not match the run conditions`)
  }
  return metrics
}

// runId identifies one app launch. Its commands run serially; changing a
// sampleId cannot turn one observation into multiple latency measurements.
function checkLaunchWindows(samples) {
  for (const launch of Map.groupBy(samples, sample => sample.runId).values()) {
    if (launch.length === 1) continue
    assert(launch.every(sample => sample.pidAfter === launch[0].pidAfter), 'One launch cannot span different processes')
  }
  // Android uptime spans launches, even when a PID is reused. Hermes clocks
  // restart per launch. Sort only the groups to preserve input reference order.
  const timelines = Map.groupBy(samples, sample => sample.start.clock === 'android-uptime'
    ? 'android:' + sample.pidAfter : 'hermes:' + sample.runId)
  for (const windows of timelines.values()) {
    if (windows.length === 1) continue
    windows.sort((a, b) => a.start.atMs - b.start.atMs || a.end.atMs - b.end.atMs)
    const launches = new Set()
    const kind = windows[0].start.clock === 'android-uptime' ? 'Android process' : 'Hermes'
    for (let i = 1; i < windows.length; i++) {
      const previous = windows[i - 1], current = windows[i]
      launches.add(previous.runId)
      assert(current.scenario !== 'cold-start' || !launches.has(current.runId),
        'Only the first observation of a launch can be a cold start')
      assert(current.runId === previous.runId || !launches.has(current.runId),
        current.sampleId + ': a previous launch cannot resume after Android PID reuse')
      assert(current.start.atMs >= previous.end.atMs && current.end.atMs > previous.start.atMs,
        current.sampleId + ': overlapping or repeated ' + kind + ' window')
    }
  }
}

// Both protocols supply their own checked workload and evidence association.
// Only the interval aggregation and window/ID invariants are shared.
function summarizeNativeMeasurements(observations) {
  const seen = new Set(), measured = new Map(nativeScenarioIds.map(id => [id, []]))
  for (const value of observations) {
    const { sample } = value
    assert(!seen.has(sample.sampleId), `Duplicate sample ID: ${sample.sampleId}`)
    seen.add(sample.sampleId)
    measured.get(sample.scenario).push(value)
  }
  checkLaunchWindows(observations.map(value => value.sample))
  return nativeScenarioIds.map(id => {
    const samples = measured.get(id), latencySamplesMs = samples.map(value => value.latencyMs)
    return { id, latencySamplesMs, ...summarize(latencySamplesMs),
      peakMemoryBytes: samples.reduce((max, value) => Math.max(max, value.maxObservedMemoryBytes), 0),
      memoryObservation: { ...summarizeMemoryWindows(samples),
        maxUnobservedGapMs: samples.reduce((max, value) => Math.max(max, value.maxUnobservedGapMs), 0) },
      sampleReferences: samples.map(value => value.reference) }
  })
}

function buildNativeMeasurementReceipt(raw, evidencePath, evidenceSha256) {
  assert(raw?.schema === RAW_SCHEMA && raw.measurementScope === MEASUREMENT_SCOPE, 'Unknown raw native measurement protocol/scope')
  assert(Array.isArray(raw.samples) && raw.samples.length, 'Missing raw native samples')
  const scenarios = summarizeNativeMeasurements(raw.samples.map(sample => ({ sample, ...validateSample(sample, raw.conditions),
    reference: { path: evidencePath, sampleId: sample.sampleId } })))
  const receipt = { schema: NATIVE_SCHEMA, source: raw.source, device: raw.device, conditions: raw.conditions,
    nativeQualified: false, measurementScope: MEASUREMENT_SCOPE, scenarios,
    evidence: [{ path: evidencePath, sha256: evidenceSha256 }] }
  const result = validateNativeReceipt(receipt)
  assert(result.validContract, result.issues.join('; '))
  return receipt
}

function validateNativeMeasurements(receipt, directory) {
  const result = { ...validateNativeEvidence(receipt, directory), nativeQualified: false, measurementAssociationVerified: false,
    qualification: 'Raw latency/memory association only; device truth, UI endpoints, sampling gaps and acceptance still require independent review' }
  if (!result.validContract) return result
  try {
    assert.equal(receipt.measurementScope, MEASUREMENT_SCOPE, 'Missing explicit raw-measurement association scope')
    assert.equal(receipt.nativeQualified, false, 'This checker cannot certify native qualification')
    assert.equal(receipt.evidence.length, 1, 'This raw-sample protocol requires one complete four-scenario telemetry document')
    const base = fs.realpathSync(directory), evidence = receipt.evidence[0]
    const file = fs.realpathSync(path.join(base, evidence.path))
    assert(inside(base, file), 'Raw samples are outside the receipt directory')
    const bytes = fs.readFileSync(file)
    assert.equal(sha256(bytes), evidence.sha256, 'Raw sample digest changed during checking')
    const raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    const expected = buildNativeMeasurementReceipt(raw, evidence.path, evidence.sha256)
    for (const field of ['source', 'device', 'conditions']) {
      assert(isDeepStrictEqual(receipt[field], expected[field]), `Raw samples do not match receipt ${field}`)
    }
    for (const scenario of expected.scenarios) {
      const supplied = receipt.scenarios.find(value => value.id === scenario.id)
      // Only the paired launch protocol verifies Hermes heap readings at UI endpoints.
      assert(!Object.hasOwn(supplied, 'hermesHeapEndpoints'), `${scenario.id}: raw samples do not establish Hermes heap endpoints`)
      for (const field of ['latencySamplesMs', 'peakMemoryBytes', 'memoryObservation', 'sampleReferences']) {
        assert(isDeepStrictEqual(supplied[field], scenario[field]), `${scenario.id}: ${field} does not match raw telemetry`)
      }
      for (const field of ['count', 'p50Ms', 'p95Ms', 'minMs', 'maxMs', 'percentileMethod']) {
        if (Object.hasOwn(supplied, field)) assert(isDeepStrictEqual(supplied[field], scenario[field]),
          `${scenario.id}: ${field} does not match raw telemetry`)
      }
    }
    result.metrics = expected.scenarios.map(({ id, count, p50Ms, p95Ms, peakMemoryBytes, memoryObservation }) => ({ id, count, p50Ms, p95Ms,
      maxObservedMemoryBytes: peakMemoryBytes, memoryObservation }))
  } catch (error) { result.issues.push(error.message) }
  result.validContract = !result.issues.length
  result.measurementAssociationVerified = result.validContract
  return result
}

function main(args = process.argv.slice(2)) {
  assert(args.length === 1 && /^--(?:raw|validate)=.+$/.test(args[0]), 'Use exactly one --raw=<telemetry.json> or --validate=<receipt.json>')
  const filename = path.resolve(args[0].slice(args[0].indexOf('=') + 1))
  const bytes = fs.readFileSync(filename), value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
  if (args[0].startsWith('--raw=')) {
    console.log(JSON.stringify(buildNativeMeasurementReceipt(value, path.basename(filename), sha256(bytes)), null, 2))
    return 0
  }
  const result = validateNativeMeasurements(value, path.dirname(filename))
  console.log(JSON.stringify(result, null, 2))
  return result.measurementAssociationVerified ? 0 : 1
}

if (require.main === module) {
  try { process.exitCode = main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}

module.exports = { RAW_SCHEMA, MEASUREMENT_SCOPE, ANDROID_PSS_TIMEOUT_MS, androidPss, boundaries,
  measureNativeInterval, summarizeNativeMeasurements, measureUiOperation, summarizeUiBatch, summarizeHeapEndpoints,
  buildNativeMeasurementReceipt, validateNativeMeasurements, main }

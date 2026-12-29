// Offline only. Give each --mode performance-launch collection a separate
// <root>/launches/<name>/ output directory. Save --paired=<root> stdout next
// to launches/ for --validate=<root>/receipt.json. Never skip a partial run.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { sha256, inside } = require('./dependency-advisory-audit')
const { NATIVE_SCHEMA, validateNativeReceipt } = require('./provider-performance-baseline')
const { measureNativeInterval, summarizeNativeMeasurements, summarizeHeapEndpoints } = require('./provider-native-performance-measurements')
const { LAUNCH_FILE, validatePerformanceLaunch } = require('./native-performance-launch')

const PAIRED_SCOPE = 'same-android-launch-with-visible-stream'
const parse = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))

function readLaunches(directory) {
  const base = fs.realpathSync(directory), launches = path.join(base, 'launches')
  assert(fs.lstatSync(launches).isDirectory() && inside(base, fs.realpathSync(launches)), 'Expected a local launches directory')
  const entries = fs.readdirSync(launches, { withFileTypes: true })
  assert(entries.length >= 30, 'Paired measurements need at least 30 independent launches')
  return entries.map(entry => {
    assert(entry.isDirectory() && !entry.name.includes('\\'), 'Expected one directory per launch: ' + entry.name)
    const relative = path.posix.join('launches', entry.name, LAUNCH_FILE)
    const file = path.join(base, relative)
    assert(!fs.existsSync(path.join(path.dirname(file), 'collector-failure.json')), 'Collector failed: ' + entry.name)
    assert(fs.lstatSync(file).isFile() && inside(launches, fs.realpathSync(file)), 'Expected local launch evidence: ' + relative)
    const bytes = fs.readFileSync(file)
    try {
      return { ...validatePerformanceLaunch(parse(bytes)), evidence: { path: relative, sha256: sha256(bytes) } }
    } catch (error) { throw new Error(relative + ': ' + error.message) }
  })
}

function buildPairedNativeReceipt(directory) {
  const launches = readLaunches(directory).sort((a, b) => a.samples[0].start.atMs - b.samples[0].start.atMs)
  const first = launches[0], seen = new Set(), observations = []
  let previousEnd = -1
  for (const launch of launches) {
    for (const field of ['source', 'device', 'history', 'usage', 'conditions']) {
      assert(isDeepStrictEqual(launch[field], first[field]), launch.evidence.path + ': different ' + field)
    }
    const [cold, , stream, overview] = launch.samples
    assert(!seen.has(cold.runId), 'Duplicate launch ID: ' + cold.runId)
    seen.add(cold.runId)
    // All four intervals use Android uptime. Renaming the run and sample IDs
    // cannot turn the same process window into a second independent launch.
    assert(cold.start.atMs > previousEnd, 'Overlapping or repeated Android launch: ' + launch.evidence.path)
    previousEnd = overview.end.atMs
    for (const sample of launch.samples) {
      observations.push({ sample, ...measureNativeInterval(sample), reference: { path: launch.evidence.path,
        sampleId: sample.sampleId, runId: sample.runId, streamSampleId: stream.sampleId } })
    }
  }
  const scenarios = summarizeNativeMeasurements(observations)
  for (const scenario of scenarios) {
    if (scenario.id !== 'usage-load' && scenario.id !== 'stream-refresh') continue
    const samples = observations.filter(item => item.sample.scenario === scenario.id).map(item => item.sample)
    scenario.hermesHeapEndpoints = summarizeHeapEndpoints(samples)
  }
  const receipt = { schema: NATIVE_SCHEMA, measurementScope: PAIRED_SCOPE, nativeQualified: false,
    source: first.source, device: first.device, fixtures: { history: first.history, usage: first.usage },
    conditions: { ...first.conditions, streamEventsFrom: 'same-launch-stream-refresh' },
    scenarios, evidence: launches.map(launch => launch.evidence) }
  const contract = validateNativeReceipt(receipt)
  assert(contract.validContract, contract.issues.join('; '))
  return receipt
}

function validatePairedNativeReceipt(receipt, directory) {
  const result = { ...validateNativeReceipt(receipt), nativeQualified: false, measurementAssociationVerified: false,
    qualification: 'Paired raw latency and memory observations only; device truth, UI endpoints, sampling gaps and acceptance require independent review' }
  if (!result.validContract) return result
  try {
    assert.equal(receipt.measurementScope, PAIRED_SCOPE, 'Missing paired native measurement scope')
    assert.equal(receipt.nativeQualified, false, 'Paired checker cannot certify native qualification')
    // Re-enumerate every launch instead of trusting a selected list of paths.
    // This checks the byte digests as well as all associations and summaries.
    const expected = buildPairedNativeReceipt(directory)
    for (const field of ['evidence', 'source', 'device', 'fixtures', 'conditions', 'scenarios']) {
      assert(isDeepStrictEqual(receipt[field], expected[field]), 'Paired ' + field + ' does not match raw launches')
    }
    result.metrics = expected.scenarios.map(({ id, count, p50Ms, p95Ms, peakMemoryBytes, memoryObservation, hermesHeapEndpoints }) =>
      ({ id, count, p50Ms, p95Ms, maxObservedMemoryBytes: peakMemoryBytes, memoryObservation,
        ...(hermesHeapEndpoints && { hermesHeapEndpoints }) }))
  } catch (error) { result.issues.push(error.message) }
  result.validContract = !result.issues.length
  result.measurementAssociationVerified = result.validContract
  return result
}

function main(args = process.argv.slice(2)) {
  assert(args.length === 1 && /^--(?:paired|validate)=.+$/.test(args[0]),
    'Use exactly one --paired=<root> or --validate=<root>/receipt.json')
  const filename = path.resolve(args[0].slice(args[0].indexOf('=') + 1))
  if (args[0].startsWith('--paired=')) {
    console.log(JSON.stringify(buildPairedNativeReceipt(filename), null, 2))
    return 0
  }
  const result = validatePairedNativeReceipt(parse(fs.readFileSync(filename)), path.dirname(filename))
  console.log(JSON.stringify(result, null, 2))
  return result.measurementAssociationVerified ? 0 : 1
}

if (require.main === module) {
  try { process.exitCode = main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}

module.exports = { PAIRED_SCOPE, buildPairedNativeReceipt, validatePairedNativeReceipt, main }

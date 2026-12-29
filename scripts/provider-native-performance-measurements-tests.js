const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const test = require('node:test')
const { sha256 } = require('./dependency-advisory-audit')
const { validateNativeEvidence, nativeScenarioIds } = require('./provider-performance-baseline')
const { RAW_SCHEMA, MEASUREMENT_SCOPE, boundaries, buildNativeMeasurementReceipt,
  validateNativeMeasurements, measureUiOperation, summarizeUiBatch } = require('./provider-native-performance-measurements')

function fixture() {
  const conditions = { historyMessages: 1000, usageRecords: 1000, streamEvents: 1000, refreshRateHz: 60, fontScale: 1,
    memorySampler: 'synthetic bytes for contract tests, not device evidence', memorySampleIntervalMs: 100 }
  return { schema: RAW_SCHEMA, measurementScope: MEASUREMENT_SCOPE,
    source: { revision: 'a'.repeat(40), apkSha256: 'b'.repeat(64), signingCertificateSha256: 'c'.repeat(64), inputFingerprintSha256: 'd'.repeat(64) },
    device: { serial: 'synthetic-not-a-real-device', model: 'synthetic', osBuild: 'synthetic', abi: 'synthetic' }, conditions,
    samples: nativeScenarioIds.flatMap(scenario => Array.from({ length: 30 }, (_, index) => {
      const clock = ['cold-start', 'warm-start'].includes(scenario) ? 'android-uptime' : 'hermes-performance-now'
      const start = 1000 + index * 100, end = start + index + 1
      return { sampleId: `${scenario}-${index}`, runId: `synthetic-${scenario}-${index}`, scenario,
        pidBefore: scenario === 'cold-start' ? null : 500, pidAfter: scenario === 'cold-start' ? 200 + index : 500,
        start: { clock, phase: boundaries[scenario][0], atMs: start }, end: { clock, phase: boundaries[scenario][1], atMs: end },
        workload: { historyMessages: 1000, usageRecords: 1000, streamEvents: 1000 },
        memorySamples: [{ clock, atMs: start, bytes: 1024 }, { clock, atMs: end, bytes: 2048 + index }] }
    })) }
}

function prepare(raw = fixture()) {
  const text = JSON.stringify(raw)
  return { text, receipt: buildNativeMeasurementReceipt(raw, 'raw.json', sha256(text)) }
}

function withEvidence(work, raw = fixture()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'islemind-native-performance-contract-'))
  try {
    const { text, receipt } = prepare(raw)
    fs.writeFileSync(path.join(directory, 'raw.json'), text, 'utf8')
    return work(receipt, directory)
  } finally { fs.rmSync(directory, { recursive: true }) }
}

test('computes all four latency/memory scenarios from 120 raw records without certifying native measurement truth', () => {
  const { receipt } = prepare()
  assert.equal(receipt.nativeQualified, false)
  assert.deepEqual(receipt.scenarios.map(value => value.id), nativeScenarioIds)
  for (const scenario of receipt.scenarios) {
    assert.equal(scenario.count, 30)
    assert.equal(scenario.p50Ms, 15)
    assert.equal(scenario.p95Ms, 29)
    assert.equal(scenario.peakMemoryBytes, 2077)
    assert.deepEqual(scenario.memoryObservation, { sampleCount: 60, singleReadingWindows: 0, maxUnobservedGapMs: 30,
      windowMaxima: { p50Bytes: 2062, p95Bytes: 2076, percentileMethod: 'nearest-rank', maxSampleId: scenario.id + '-29' } })
    assert.equal(scenario.sampleReferences.length, 30)
    assert.deepEqual(scenario.sampleReferences[0], { path: 'raw.json', sampleId: `${scenario.id}-0` })
  }
  withEvidence((receipt, directory) => {
    const result = validateNativeMeasurements(receipt, directory)
    assert.equal(result.validContract, true)
    assert.equal(result.measurementAssociationVerified, true)
    assert.equal(result.nativeQualified, false)
    assert.match(result.qualification, /independent review/)
  })
})

test('one launch supports successive samples in arbitrary file order without comparing different clocks', () => {
  const raw = fixture(), warm = raw.samples.filter(sample => sample.scenario === 'warm-start')
  for (const sample of warm) sample.runId = 'app-launch'
  const cold = raw.samples[0]
  cold.runId = 'app-launch'
  cold.pidAfter = warm[0].pidAfter
  cold.start.atMs = cold.memorySamples[0].atMs = 950
  cold.end.atMs = cold.memorySamples[1].atMs = warm[0].start.atMs
  // Equal timestamps on Hermes performance.now and Android uptime are unrelated.
  raw.samples.find(sample => sample.scenario === 'usage-load').runId = cold.runId
  raw.samples.reverse()
  const before = structuredClone(raw.samples)
  const result = prepare(raw).receipt.scenarios.find(value => value.id === 'warm-start')
  assert.equal(result.count, 30)
  assert.equal(result.sampleReferences[0].sampleId, warm.at(-1).sampleId)
  assert.deepEqual(raw.samples, before)
})

for (const scenario of nativeScenarioIds) {
  test('renaming one ' + scenario + ' observation cannot count it as 30 samples', () => {
    const raw = fixture(), first = raw.samples.find(sample => sample.scenario === scenario)
    raw.samples = raw.samples.map(sample => sample.scenario === scenario
      ? { ...structuredClone(first), sampleId: sample.sampleId } : sample)
    assert.throws(() => prepare(raw), /cold start|overlapping/i)
  })

  test('distinct sample and launch IDs cannot multiply a single Android ' + scenario + ' window', () => {
    const raw = fixture(), clock = 'android-uptime'
    const first = raw.samples.find(sample => sample.scenario === scenario)
    first.start.clock = first.end.clock = clock
    first.end.atMs = first.start.atMs + 500
    first.memorySamples = [10, 120, 230, 340].map(offset => ({ clock, atMs: first.start.atMs + offset, bytes: 4096 }))
    raw.samples = raw.samples.map(sample => sample.scenario === scenario
      ? { ...structuredClone(first), sampleId: sample.sampleId, runId: sample.runId } : sample)
    assert.throws(() => prepare(raw), /repeated Android/i)
  })
}

for (const scenario of ['usage-load', 'stream-refresh']) {
  test('standalone ' + scenario + ' batches reject repeated instants but allow adjacent windows', () => {
    const clock = 'android-uptime'
    const sample = (sampleId, start, end) => measureUiOperation({ sampleId, runId: 'one-launch',
      androidObservation: { scenario, pidBefore: 500, pidAfter: 500,
        start: { clock, phase: boundaries[scenario][0], atMs: start }, end: { clock, phase: boundaries[scenario][1], atMs: end },
        memorySamples: [{ clock, atMs: start, bytes: 4096 }] } })
    const adjacent = Array.from({ length: 30 }, (_, i) => sample('a' + i, 1000 + i * 500, 1500 + i * 500))
    assert.equal(summarizeUiBatch(adjacent).latency.count, 30)
    const repeated = Array.from({ length: 30 }, (_, i) => sample('b' + i, 1500, 1500))
    assert.throws(() => summarizeUiBatch(repeated), /repeated/i)
  })
}

test('Android windows on a reused PID can touch but not overlap across launch IDs, in either file order', () => {
  const raw = fixture(), [first, next] = raw.samples.filter(sample => sample.scenario === 'warm-start')
  first.end.atMs = next.start.atMs + 1
  assert.throws(() => prepare(raw), /overlapping/i)
  raw.samples.reverse()
  first.end.atMs = next.end.atMs + 1
  assert.throws(() => prepare(raw), /overlapping/i)
  first.end.atMs = next.start.atMs
  const warm = prepare(raw).receipt.scenarios.find(result => result.id === 'warm-start')
  assert.equal(warm.count, 30)
  assert.equal(warm.sampleReferences.at(-1).sampleId, first.sampleId)
})

test('PID reuse cannot mask a second cold start in the original launch', () => {
  const raw = fixture(), [first, middle, last] = raw.samples
  middle.pidAfter = last.pidAfter = first.pidAfter
  last.runId = first.runId
  assert.throws(() => prepare(raw), /cold start/i)
})

for (const scenario of ['warm-start', 'usage-load', 'stream-refresh']) {
  test('a ' + scenario + ' window cannot return to the previous launch after Android PID reuse', () => {
    const raw = fixture(), [first, replacement] = raw.samples
    const later = raw.samples.filter(sample => sample.scenario === scenario)[2]
    replacement.pidAfter = later.pidBefore = later.pidAfter = first.pidAfter
    later.start.clock = later.end.clock = 'android-uptime'
    for (const point of later.memorySamples) point.clock = later.start.clock
    raw.samples.reverse()
    later.runId = replacement.runId
    assert.equal(prepare(raw).receipt.scenarios.find(value => value.id === scenario).count, 30)
    later.runId = first.runId
    assert.throws(() => prepare(raw), /PID reuse/i)
  })
}

test('different PIDs, later windows of a reused PID and independent Hermes clocks remain distinct', () => {
  const raw = fixture(), [cold, second, third] = raw.samples
  raw.samples[1] = { ...structuredClone(cold), pidAfter: second.pidAfter, sampleId: second.sampleId, runId: second.runId }
  third.pidAfter = cold.pidAfter
  const [first, next] = raw.samples.filter(sample => sample.scenario === 'usage-load')
  Object.assign(next, structuredClone(first), { sampleId: next.sampleId, runId: next.runId })
  assert.deepEqual(prepare(raw).receipt.scenarios.map(result => result.count), [30, 30, 30, 30])
})

test('receipt validation rejects a warm-start window reused for Usage even with matching metrics and digest', () => {
  const raw = fixture()
  withEvidence((receipt, directory) => {
    const usage = raw.samples.find(sample => sample.scenario === 'usage-load')
    usage.start.clock = usage.end.clock = 'android-uptime'
    for (const point of usage.memorySamples) point.clock = 'android-uptime'
    const text = JSON.stringify(raw)
    fs.writeFileSync(path.join(directory, 'raw.json'), text, 'utf8')
    receipt.evidence[0].sha256 = sha256(text)
    const result = validateNativeMeasurements(receipt, directory)
    assert.equal(result.measurementAssociationVerified, false)
    assert.match(result.issues.join(';'), /repeated Android/i)
  }, raw)
})

test('a launch cannot mix processes, record two cold starts or overlap serial operation windows', () => {
  const raw = fixture(), [cold, another] = raw.samples
  another.runId = cold.runId
  assert.throws(() => prepare(raw), /process/i)
  another.pidAfter = cold.pidAfter
  assert.throws(() => prepare(raw), /cold start/i)
  another.runId = 'independent'
  const [first, next] = raw.samples.filter(sample => sample.scenario === 'usage-load')
  next.runId = first.runId
  first.end.atMs = next.start.atMs + 1
  assert.throws(() => prepare(raw), /overlapping/i)
  first.end.atMs = next.start.atMs
  assert.equal(prepare(raw).receipt.nativeQualified, false)
})

function pssFixture() {
  const raw = fixture()
  raw.conditions.memorySampler = 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)'
  const clock = 'android-uptime'
  for (const sample of raw.samples) {
    if (sample.scenario === 'usage-load') sample.pidBefore = sample.pidAfter = 501
    if (sample.scenario === 'stream-refresh') sample.pidBefore = sample.pidAfter = 502
    sample.start.clock = sample.end.clock = clock
    sample.memorySamples = [{ clock, atMs: sample.start.atMs, bytes: 1024 }]
  }
  return raw
}

for (const scenario of ['cold-start', 'warm-start']) {
  test('raw ' + scenario + ' needs a positive startup interval, even with a valid endpoint PSS read', () => {
    const raw = pssFixture(), sample = raw.samples.find(value => value.scenario === scenario)
    sample.memorySamples[0].atMs = sample.end.atMs
    assert.equal(prepare(raw).receipt.scenarios.find(value => value.id === scenario).count, 30)
    sample.start.atMs = sample.end.atMs
    assert.throws(() => prepare(raw), /positive startup interval/)
  })
}

for (const scenario of nativeScenarioIds) {
  test('raw ' + scenario + ' enforces the Stage9 PSS deadline at the observable sampling boundary', () => {
    const raw = pssFixture()
    const sample = raw.samples.findLast(value => value.scenario === scenario)
    const first = sample.memorySamples[0]
    first.atMs = sample.start.atMs + 10
    const limit = (scenario === 'cold-start' ? first.atMs : sample.start.atMs) + 30_000
    sample.end.atMs = limit - 1
    assert.equal(prepare(raw).receipt.scenarios.find(value => value.id === scenario).maxMs, limit - 1 - sample.start.atMs)
    sample.end.atMs = limit
    assert.throws(() => prepare(raw), /PSS sampler expired/)
  })
}

test('other sampling profiles do not inherit the Stage9 timeout', () => {
  const raw = pssFixture()
  const sample = raw.samples.findLast(value => value.scenario === 'warm-start')
  sample.end.atMs = sample.start.atMs + 30_000
  raw.conditions.memorySampleIntervalMs = 250
  assert.equal(prepare(raw).receipt.nativeQualified, false)
  raw.conditions.memorySampleIntervalMs = 100
  raw.conditions.memorySampler = 'other sampler'
  assert.equal(prepare(raw).receipt.nativeQualified, false)
})

test('fixed-delay PSS validates adjacent completed reads, not leading or trailing gaps, even on run-only metadata', () => {
  const raw = pssFixture(), clock = 'android-uptime'
  const sample = raw.samples.findLast(value => value.scenario === 'stream-refresh')
  const start = sample.start.atMs
  sample.end.atMs = start + 110
  const second = { clock, atMs: start + 100, bytes: 4096 }
  sample.memorySamples.push(second)
  const stream = prepare(raw).receipt.scenarios.find(value => value.id === 'stream-refresh')
  assert.equal(stream.peakMemoryBytes, 4096)
  assert.deepEqual(stream.memoryObservation, { sampleCount: 31, singleReadingWindows: 29, maxUnobservedGapMs: 100,
    windowMaxima: { p50Bytes: 1024, p95Bytes: 1024, percentileMethod: 'nearest-rank', maxSampleId: sample.sampleId } })
  for (const offset of [0, 99]) {
    second.atMs = start + offset
    assert.throws(() => prepare(raw), /PSS.*delay/)
  }
  second.atMs = start + 101
  assert.equal(prepare(raw).receipt.nativeQualified, false)
  sample.end.atMs += 0.5
  assert.throws(() => prepare(raw), /PSS clock/)
  sample.end.atMs -= 0.5
  second.bytes++
  assert.throws(() => prepare(raw), /PSS.*KiB/)
})

test('an Android Usage fragment needs observed companion workloads and a consistent sampler before association', () => {
  const raw = fixture(), sample = raw.samples.find(value => value.scenario === 'usage-load')
  sample.pidBefore = sample.pidAfter = 501
  sample.start.clock = sample.end.clock = 'android-uptime'
  for (const point of sample.memorySamples) point.clock = 'android-uptime'
  sample.memorySampler = raw.conditions.memorySampler
  sample.memorySampleIntervalMs = raw.conditions.memorySampleIntervalMs
  const complete = sample.workload
  sample.workload = { usageRecords: complete.usageRecords }
  assert.throws(() => prepare(raw), /actual workload does not match historyMessages/)
  sample.workload = complete
  assert.equal(prepare(raw).receipt.nativeQualified, false)
  sample.memorySampleIntervalMs++
  assert.throws(() => prepare(raw), /memory sampler/)
  sample.memorySampleIntervalMs = raw.conditions.memorySampleIntervalMs
  sample.memorySampler = 'different sampler'
  assert.throws(() => prepare(raw), /memory sampler/)
  delete sample.memorySampler
  assert.throws(() => prepare(raw), /memory sampler/)
})

for (const [name, mutate] of [
  ['unknown scenario', raw => { raw.samples[0].scenario = 'scheduled-task' }],
  ['too few samples', raw => { raw.samples.shift() }],
  ['duplicate sample ID', raw => { raw.samples[1].sampleId = raw.samples[0].sampleId }],
  ['missing run ID', raw => { raw.samples[0].runId = '' }],
  ['wrong endpoint', raw => { raw.samples[0].end.phase = 'bootstrap-complete' }],
  ['mixed clocks', raw => { raw.samples[0].end.clock = 'hermes-performance-now' }],
  ['host startup timer', raw => { raw.samples[0].start.clock = raw.samples[0].end.clock = 'performance.now' }],
  ['nonfinite interval', raw => { raw.samples[0].end.atMs = Infinity }],
  ['reversed interval', raw => { raw.samples[0].end.atMs = 999 }],
  ['cold same PID', raw => { raw.samples[0].pidBefore = raw.samples[0].pidAfter }],
  ['warm changed PID', raw => { raw.samples[30].pidAfter++ }],
  ['changed workload', raw => { raw.samples[0].workload.usageRecords-- }],
  ['missing memory samples', raw => { raw.samples[0].memorySamples = [] }],
  ['memory clock mismatch', raw => { raw.samples[0].memorySamples[0].clock = 'hermes-performance-now' }],
  ['memory outside interval', raw => { raw.samples[0].memorySamples[0].atMs = 999 }],
  ['out of order memory', raw => { raw.samples[0].memorySamples.reverse() }],
  ['negative memory', raw => { raw.samples[0].memorySamples[0].bytes = -1 }],
  ['fractional byte count', raw => { raw.samples[0].memorySamples[0].bytes = 1.5 }],
  ['missing APK identity', raw => { raw.source.apkSha256 = '' }],
]) {
  test(`raw preparation rejects ${name} rather than generating a passing receipt`, () => {
    const raw = fixture()
    mutate(raw)
    assert.throws(() => prepare(raw))
  })
}

for (const [name, mutate] of [
  ['declared native qualification', receipt => { receipt.nativeQualified = true }],
  ['missing association scope', receipt => { delete receipt.measurementScope }],
  ['source identity mismatch', receipt => { receipt.source.apkSha256 = 'e'.repeat(64) }],
  ['device identity mismatch', receipt => { receipt.device.model = 'different' }],
  ['condition mismatch', receipt => { receipt.conditions.fontScale = 2 }],
  ['latency mismatch', receipt => { receipt.scenarios[0].latencySamplesMs[0] = 99 }],
  ['memory maximum mismatch', receipt => { receipt.scenarios[0].peakMemoryBytes = 1 }],
  ['unsupported Hermes heap endpoints', receipt => {
    receipt.scenarios.find(s => s.id === 'stream-refresh').hermesHeapEndpoints = { validPairs: 30, missingPairs: 0 }
  }],
  ['sampling gap mismatch', receipt => { receipt.scenarios[0].memoryObservation.maxUnobservedGapMs = 0 }],
  ['window percentile mismatch', receipt => { receipt.scenarios[0].memoryObservation.windowMaxima.p95Bytes++ }],
  ['single-reading count mismatch', receipt => { receipt.scenarios[0].memoryObservation.singleReadingWindows++ }],
  ['summary mismatch', receipt => { receipt.scenarios[0].p95Ms = 1 }],
  ['missing references', receipt => { delete receipt.scenarios[0].sampleReferences }],
  ['reordered reference', receipt => { receipt.scenarios[0].sampleReferences.reverse() }],
  ['unknown sample reference', receipt => { receipt.scenarios[0].sampleReferences[0].sampleId = 'missing' }],
]) {
  test(`association checking rejects ${name} despite intact raw-file digests`, () => {
    withEvidence((receipt, directory) => {
      mutate(receipt)
      assert.equal(validateNativeEvidence(receipt, directory).validContract, true)
      const result = validateNativeMeasurements(receipt, directory)
      assert.equal(result.validContract, false)
      assert.equal(result.measurementAssociationVerified, false)
      assert.equal(result.nativeQualified, false)
    })
  })
}

test('unchanged v1 schema/digest validation is not silently promoted to raw association', () => {
  withEvidence((receipt, directory) => {
    fs.writeFileSync(path.join(directory, 'raw.json'), 'synthetic unrelated raw evidence', 'utf8')
    receipt.evidence[0].sha256 = sha256('synthetic unrelated raw evidence')
    assert.equal(validateNativeEvidence(receipt, directory).validContract, true)
    const result = validateNativeMeasurements(receipt, directory)
    assert.equal(result.measurementAssociationVerified, false)
    assert.equal(result.nativeQualified, false)
  })
})

test('raw-file mutation fails digest checking before sample association', () => {
  withEvidence((receipt, directory) => {
    fs.appendFileSync(path.join(directory, 'raw.json'), '\nchanged', 'utf8')
    const result = validateNativeMeasurements(receipt, directory)
    assert.equal(result.validContract, false)
    assert.equal(result.measurementAssociationVerified, false)
    assert.match(result.issues.join(';'), /digest mismatch/)
  })
})

test('sparse observations expose leading/trailing gaps rather than certifying unobserved peak memory', () => {
  const raw = fixture(), sample = raw.samples[0]
  sample.end.atMs = 3000
  sample.memorySamples = [{ clock: sample.start.clock, atMs: 1100, bytes: 1024 },
    { clock: sample.start.clock, atMs: 1200, bytes: 2048 }]
  withEvidence((receipt, directory) => {
    const result = validateNativeMeasurements(receipt, directory)
    assert.equal(result.measurementAssociationVerified, true)
    assert.equal(result.nativeQualified, false)
    assert.equal(result.metrics[0].memoryObservation.maxUnobservedGapMs, 1800)
    assert.match(result.qualification, /sampling gaps/)
  }, raw)
})

test('CLI only reads raw/receipt files, emits exact associations and never requires host or device runners', () => {
  withEvidence((receipt, directory) => {
    const script = path.join(__dirname, 'provider-native-performance-measurements.js')
    const guard = path.join(__dirname, 'offline-provider-test-guard.js')
    const execute = arg => spawnSync(process.execPath, ['--require', guard, script, arg], { encoding: 'utf8', windowsHide: true })
    const produced = execute(`--raw=${path.join(directory, 'raw.json')}`)
    assert.equal(produced.status, 0, produced.stderr)
    assert.deepEqual(JSON.parse(produced.stdout), receipt)
    fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify(receipt), 'utf8')
    const checked = execute(`--validate=${path.join(directory, 'receipt.json')}`)
    assert.equal(checked.status, 0, checked.stderr)
    assert.equal(JSON.parse(checked.stdout).measurementAssociationVerified, true)
    receipt.scenarios[0].peakMemoryBytes = 1
    fs.writeFileSync(path.join(directory, 'receipt.json'), JSON.stringify(receipt), 'utf8')
    assert.equal(execute(`--validate=${path.join(directory, 'receipt.json')}`).status, 1)
    assert.equal(execute('--validate-native=anything').status, 1)
    assert.deepEqual(fs.readdirSync(directory).sort(), ['raw.json', 'receipt.json'])
  })
})

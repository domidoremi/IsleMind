const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { sha256 } = require('./dependency-advisory-audit')
const { qualificationInputFingerprint } = require('./native-availability-qualification')
const { LAUNCH_FILE, performanceIdentity, collectPerformanceLaunch, validatePerformanceLaunch } = require('./native-performance-launch')
const { androidPss, boundaries, validateNativeMeasurements } = require('./provider-native-performance-measurements')
const { PAIRED_SCOPE, buildPairedNativeReceipt, validatePairedNativeReceipt } = require('./provider-native-performance-paired')

const pkg = 'com.islemind.stage9'
const build = { schema: 'islemind.native-availability-build.v1', productionRelease: false, buildType: 'qualification',
  profile: 'offline', package: pkg, sourceRevision: 'a'.repeat(40), apkSha256: 'b'.repeat(64), inputFingerprintSha256: 'c'.repeat(64) }
const apk = { profile: 'offline', package: pkg, internet: false, backup: false, sharedUid: false, certificateSha256: 'd'.repeat(64),
  sha256: build.apkSha256, installedApkSha256: build.apkSha256 }
const env = { serial: 'synthetic-not-a-device', model: 'fixture', fingerprint: 'syntheticOS', abi: 'synthetic-abi' }
const history = { fixtureId: '0a'.repeat(16), expectedMessages: 1000 }
const usage = { fixtureId: 'b'.repeat(32), expectedRecords: 10000, seededAt: 1798100000000 }
const projection = { conversationId: 'stage9-history-v1-' + history.fixtureId + '-1000', activeMessages: 1000, historyRows: 1 }
const display = { refreshRateHz: 60, fontScale: 1, widthPx: 1080, heightPx: 2340, densityDpi: 440 }
const clock = 'android-uptime'
const heapScope = 'Hermes heap at operation endpoints; does not observe in-operation peaks'
const mib = 1024 * 1024

test('disposable input fingerprint covers copied paths and content but not its own build marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage9-inputs-'))
  const one = path.join(dir, 'one'), two = path.join(dir, 'two'), marker = path.join(dir, 'stage9-build.json')
  try {
    fs.writeFileSync(one, '1')
    const first = qualificationInputFingerprint(dir)
    assert.match(first, /^[0-9a-f]{64}$/)
    fs.writeFileSync(marker, 'generated')
    assert.equal(qualificationInputFingerprint(dir), first)
    fs.writeFileSync(one, '2')
    assert.notEqual(qualificationInputFingerprint(dir), first)
    fs.unlinkSync(one)
    fs.writeFileSync(two, '1')
    assert.notEqual(qualificationInputFingerprint(dir), first)
  } finally {
    for (const file of [one, two, marker]) if (fs.existsSync(file)) fs.unlinkSync(file)
    fs.rmdirSync(dir)
  }
})

// Exercise the host collectors, substituting only the offline device transport.
// The same messages, retained database and display survive every cold launch.
function host(index = 1) {
  const runId = '12345678-1111-4111-a111-' + String(index).padStart(12, '0')
  const pid = 1234 + index, base = 10000 * index
  const startupReference = { runId, pid, clock, processStartUptimeMs: base, uptimeMs: base + 100 + index, fontsLoaded: true }
  const status = { runId, processStartUptimeMs: base, state: 'ready', package: pkg, mode: 'app', dev: false, hermes: true }
  const event = state => ({ state, at: base, runId, processStartUptimeMs: base })
  const present = end => ({ clock, pid, uptimeMs: base + end, processElapsedMs: end, activityElapsedMs: end - 20, display })
  const memory = at => [{ clock, atMs: base + at, bytes: 1024 * index }]
  const commands = [], calls = [], records = []
  let armed, inspectionSequence = 0
  function operation(sampleId, scenario, start, end, workload) {
    const [from, to] = boundaries[scenario]
    return { sampleId, runId, nativeQualified: false, startupReference, history: projection,
      hermes: true, dev: false, memoryScope: heapScope,
      memoryBefore: { usedJSHeapSize: 32 * mib, totalJSHeapSize: 64 * mib },
      memoryAfter: { usedJSHeapSize: 32 * mib, totalJSHeapSize: 64 * mib },
      presented: { commandId: sampleId + '-1', ...present(end) },
      androidObservation: { scenario, pidBefore: pid, pidAfter: pid, ...androidPss, workload,
        start: { clock, atMs: base + start, phase: from }, end: { clock, atMs: base + end, phase: to }, memorySamples: memory(start + 10) } }
  }
  const options = { runId, history, usage, identity: performanceIdentity(build, apk, env),
    shell(name) {
      calls.push(name)
      switch (name) {
        case 'run-as ' + pkg + ' pwd': return '/data/user/0/' + pkg
        case 'pidof ' + pkg + ' 2>&1; echo status=$?': return 'status=1'
        case 'pidof ' + pkg: return String(pid)
        case "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'": return 'topResumedActivity=ActivityRecord{123 u0 ' + pkg + '/.MainActivity t1}'
        case 'am start -W -n ' + pkg + '/.MainActivity --es stage9Mode app --es stage9RunId ' + runId + ' --es stage9StartupPss 1':
          return 'Status: ok\nLaunchState: COLD'
        default: throw new Error('Unexpected device command: ' + name)
      }
    },
    command(name, args) {
      commands.push(name)
      const { sampleId } = args, commandId = sampleId + '-1'
      switch (name) {
        case 'history-fixture-inspect':
          assert.deepEqual(args, history)
          return { schema: 'islemind.native-history-fixture.v1', nativeQualified: false, runId, processStartUptimeMs: base,
            inspectionSequence: ++inspectionSequence, startupReference, state: 'verified', ...projection, ...history, historyMessages: 1000 }
        case 'usage-fixture-inspect':
          assert.deepEqual(args, { fixtureId: usage.fixtureId, expectedRecords: 10000 })
          return { schema: 'islemind.native-usage-fixture.v1', nativeQualified: false, ...usage,
            inspectionSequence: ++inspectionSequence, startupReference, state: 'verified', usageRecords: 10000 }
        case 'warm-start-arm':
          assert.deepEqual(args.history, projection)
          armed = { runId, sampleId, commandId: 'warm-' + commandId, startupReference, lifecycle: [event('active')], armedAtMs: base + 150 }
          return armed
        case 'stream-history-observe':
          assert.deepEqual(args, { sampleId: 'stream-' + runId.replaceAll('-', '') + '-0', history: projection, usage })
          return { schema: 'islemind.native-stream-ui-observation.v1', scope: 'isolated-streaming-history-tail',
            commandId, processStartUptimeMs: base, usage, displayedMessages: 1000, visibleIndex: 999,
            fixture: 'island-text-v1', batches: 25, eventsPerBatch: 40, batchDelayMs: 16, renderedCodeUnits: 1000,
            finalTextVerified: true, intermediateLayouts: 4, firstIntermediateLayoutBatch: 2, firstIntermediateVisibleIndex: 999,
            ...operation(sampleId, 'stream-refresh', 1000, 1500, { historyMessages: 1000, usageRecords: 10000, streamEvents: 1000 }) }
        case 'usage-ui-observe':
          assert.deepEqual(args, { sampleId: 'usage-' + runId.replaceAll('-', '') + '-0', history: projection,
            fixtureId: usage.fixtureId, expectedRecords: 10000 })
          return { schema: 'islemind.native-usage-ui-observation.v1', scope: 'actual-usage-page-on-isolated-package',
            activeTab: 'overview', pricingState: 'ready', fixturePreflightExcluded: true, hermes: true, dev: false,
            fixtureId: usage.fixtureId, seededAt: usage.seededAt, fixtureVerification: 'seeded-row-and-request-identities',
            queryKey: JSON.stringify([{ endAt: usage.seededAt + 1, includeEstimated: false }, 0]), lifecycleScope: 'uninterrupted-active-app',
            totalRecords: 10000, attemptCount: 10000, totalRequests: 10000, pageRecords: 100,
            ...operation(sampleId, 'usage-load', 1600, 1800, { historyMessages: 1000, usageRecords: 10000 }) }
        default: throw new Error('Unexpected offline command: ' + name)
      }
    },
    waitForStartup(id) {
      return { id, name: 'startup', value: { startupPhase: 'root-navigation-presented', bootstrapReady: true,
        fontsReady: true, fontsLoaded: true, hermes: true, dev: false, jsElapsedMs: 1, initialErrors: 0, startupInterrupted: false,
        fixtureSettings: { autoUpdateCheckEnabled: false }, ...present(100 + index), memorySampleIntervalMs: 100, memorySamples: memory(90) } }
    },
    readStatus: () => status,
    readLifecycle: () => [event('active'), event('background'), event('active')],
    prompt(value) { assert.equal(value.commandId, armed.commandId) },
    waitForWarmStartup(id, sampleId) {
      return { runId: id, sampleId, commandId: armed.commandId, history: projection,
        lifecycle: [event('active'), event('background'), event('active')], presented: { commandId: armed.commandId,
          ...present(600), resumeUptimeMs: base + 500, memorySampleIntervalMs: 100, memorySamples: memory(560) } }
    },
    installedHash: () => apk.sha256,
    record(raw) { records.push(JSON.parse(JSON.stringify(raw))) },
  }
  return { commands, calls, records, options, collect: overrides => collectPerformanceLaunch({ ...options, ...overrides }) }
}

test('one cold process produces four ordered measurements with no fixture writes, stops or invented stream counts', async () => {
  const h = host(), result = await h.collect(), raw = h.records.at(-1)
  assert.deepEqual(result, raw)
  assert.equal(raw.nativeQualified, false)
  const inspections = ['history-fixture-inspect', 'usage-fixture-inspect']
  assert.deepEqual(h.commands, [...inspections, 'warm-start-arm', ...inspections, 'stream-history-observe', 'usage-ui-observe', ...inspections])
  assert.equal(h.calls.filter(call => call.startsWith('am ')).length, 1)
  for (const incomplete of h.records.slice(0, -1)) assert.throws(() => validatePerformanceLaunch(incomplete))
  const { samples, conditions } = validatePerformanceLaunch(raw)
  assert.deepEqual(samples.map(sample => sample.scenario), ['cold-start', 'warm-start', 'stream-refresh', 'usage-load'])
  assert.deepEqual(samples.map(sample => sample.workload.streamEvents), [undefined, undefined, 1000, undefined])
  assert.deepEqual(conditions, { ...display, ...androidPss, usageRecords: 10000, historyMessages: 1000, streamEvents: 1000 })
  assert.deepEqual(result, raw)
})

test('pairing allows initial AppState hydration but not an earlier unmeasured resume', async () => {
  for (const initial of [null, 'background', 'active']) {
    const raw = await host().collect()
    const { armed, receipt } = raw.warm
    const first = { ...armed.lifecycle[0], state: initial }
    armed.lifecycle.unshift(first)
    receipt.lifecycle.unshift(first)
    raw.after.lifecycle.unshift(first)
    assert.doesNotThrow(() => validatePerformanceLaunch(raw))

    armed.lifecycle = structuredClone(receipt.lifecycle)
    receipt.lifecycle.push(...receipt.lifecycle.slice(-2))
    assert.throws(() => validatePerformanceLaunch(raw), /first warm start/)
  }
})

test('paired operations reject an extra resume after warm presentation even in the same process', async () => {
  const h = host(), events = h.options.readLifecycle(), active = events.at(-1)
  const interrupted = [...events, { ...active, state: 'background' }, active]
  await assert.rejects(h.collect({ readLifecycle: () => interrupted }), /unmeasured resume/)
  const raw = h.records.at(-1)
  assert.deepEqual(raw.after.lifecycle, interrupted)
  assert.throws(() => validatePerformanceLaunch(raw), /unmeasured resume/)
  raw.after.lifecycle = [...events, active]
  assert.doesNotThrow(() => validatePerformanceLaunch(raw))
  for (const lifecycle of [undefined, events.slice(1), [...events, { ...active, processStartUptimeMs: 1 }],
    [{ ...events[0], at: 0 }, ...events.slice(1)], [...events, { ...active, state: 'inactive' }]]) {
    raw.after.lifecycle = lifecycle
    assert.throws(() => validatePerformanceLaunch(raw), /AppState|unmeasured resume/)
  }
})

test('an interrupted launch stops paired collection before prompting for another resume', async () => {
  const h = host()
  await assert.rejects(h.collect({ command(name, args) {
    const reply = h.options.command(name, args)
    if (name === 'warm-start-arm') {
      const [active] = reply.lifecycle
      reply.lifecycle.push({ ...active, state: 'inactive' }, active)
    }
    return reply
  }, prompt() { assert.fail('Unexpected foreground prompt') } }), /first warm start/)
  assert.equal(h.commands.at(-1), 'warm-start-arm')
  assert.equal(h.records.at(-1).warm.armed.lifecycle.length, 3)
})

test('paired collection checks the cold PID before sending the warm arm command', async () => {
  const h = host()
  let arming = false
  await assert.rejects(h.collect({
    readStatus() { arming = true; return h.options.readStatus() },
    shell(name) { return arming && name === 'pidof ' + pkg ? '9876' : h.options.shell(name) },
  }), /process changed before arming/)
  assert(!h.commands.includes('warm-start-arm'))
})

test('paired collection rejects a different cold presentation before asking for a resume', async () => {
  const h = host()
  await assert.rejects(h.collect({
    command(name, args) {
      const reply = h.options.command(name, args)
      if (name !== 'warm-start-arm') return reply
      const { startupReference } = reply
      return { ...reply, startupReference: { ...startupReference, uptimeMs: startupReference.uptimeMs + 1 } }
    },
    prompt() { assert.fail('Unexpected foreground prompt') },
    waitForWarmStartup() { assert.fail('Unexpected wait for resume') },
  }), /another cold startup/)
  assert.equal(h.commands.at(-1), 'warm-start-arm')
  assert.equal(h.records.at(-1).warm.receipt, undefined)
})

test('paired collection rejects a changed Activity before inspecting the resumed workload', async () => {
  const h = host()
  await assert.rejects(h.collect({ waitForWarmStartup(...args) {
    const receipt = h.options.waitForWarmStartup(...args)
    receipt.presented.activityElapsedMs--
    return receipt
  } }), /changed the cold startup Activity/)
  assert.equal(h.commands.at(-1), 'warm-start-arm')
  assert.throws(() => validatePerformanceLaunch(h.records.at(-1)), /changed the cold startup Activity/)
})

test('refuse the wrong APK, missing build revision or partial fixture before launching anything', async () => {
  for (const override of [{ productionRelease: true }, { apkSha256: '0'.repeat(64) }, { profile: 'network' }]) {
    assert.throws(() => performanceIdentity({ ...build, ...override }, apk, env))
  }
  const h = host()
  for (const override of [{ history: undefined }, { history: { ...history, expectedMessages: 3 } }, { usage: undefined },
    { identity: performanceIdentity({ ...build, sourceRevision: null }, apk, env) },
    { identity: performanceIdentity(build, { ...apk, installedApkSha256: '0'.repeat(64) }, env) }]) {
    await assert.rejects(h.collect(override))
  }
  assert.deepEqual(h.calls, [])
})

test('a stopped or stale startup never arms; failed stream never opens Usage', async () => {
  const h = host()
  await assert.rejects(h.collect({ readStatus: () => ({ runId: 'other' }) }), /before arming/)
  assert(!h.commands.includes('warm-start-arm'))
  const next = host()
  await assert.rejects(next.collect({ command(name, args) {
    const reply = next.options.command(name, args)
    if (name === 'stream-history-observe') reply.visibleIndex--
    return reply
  } }), /last message visible/)
  assert.equal(next.commands.at(-1), 'stream-history-observe')
  assert.throws(() => validatePerformanceLaunch(next.records.at(-1)))
})

test('paired collection stops before streaming when warm verification reuses the cold Usage receipt', async () => {
  const h = host()
  let firstUsage
  await assert.rejects(h.collect({ command(name, args) {
    const reply = h.options.command(name, args)
    if (name !== 'usage-fixture-inspect') return reply
    firstUsage ??= reply
    return structuredClone(firstUsage)
  } }), /inspection order/)
  assert.equal(h.commands.at(-1), 'usage-fixture-inspect')
  assert(!h.commands.includes('stream-history-observe'))
})

test('replay requires six distinct ordered fixture inspections across the same launch', async () => {
  const original = await host().collect()
  for (const mutate of [
    raw => { raw.warm.usage = structuredClone(raw.cold.usage) },
    raw => { raw.after.history = structuredClone(raw.cold.history) },
    raw => { delete raw.cold.history.inspectionSequence },
    raw => { raw.after.history.inspectionSequence = 6; raw.after.usage.inspectionSequence = 5 },
  ]) {
    const raw = structuredClone(original)
    mutate(raw)
    assert.throws(() => validatePerformanceLaunch(raw), /inspection order/, String(mutate))
  }
})

test('the exclusive Usage upper bound must include the newest seeded request on page one', async () => {
  const raw = await host().collect()
  const newest = raw.usage.seededAt - 10
  const query = endAt => JSON.stringify([{ endAt, includeEstimated: false }, 0])
  raw.overview.queryKey = query(newest)
  assert.throws(() => validatePerformanceLaunch(raw), /newest seeded request/)
  raw.overview.queryKey = query(newest + 1)
  assert.doesNotThrow(() => validatePerformanceLaunch(raw))
})

test('replay rejects a zero-duration stream even when the PSS reading is inside the interval', async () => {
  const raw = await host().collect()
  const { start, end, memorySamples } = raw.stream.androidObservation
  start.atMs = end.atMs
  memorySamples[0].atMs = end.atMs
  assert.throws(() => validatePerformanceLaunch(raw), /stream observation/i)
})

test('collection rejects a zero-duration Usage presentation before the final inspections', async () => {
  const h = host()
  await assert.rejects(h.collect({ command(name, args) {
    const receipt = h.options.command(name, args)
    if (name === 'usage-ui-observe') {
      const { start, end, memorySamples } = receipt.androidObservation
      start.atMs = memorySamples[0].atMs = end.atMs
    }
    return receipt
  } }), /Usage observation/)
  assert.equal(h.commands.at(-1), 'usage-ui-observe')
})

test('Usage replay requires positive elapsed time but permits an endpoint PSS reading', async () => {
  const raw = await host().collect()
  const { start, end, memorySamples } = raw.overview.androidObservation
  memorySamples[0].atMs = end.atMs
  start.atMs = end.atMs - 1
  assert.doesNotThrow(() => validatePerformanceLaunch(raw))
  start.atMs = end.atMs
  assert.throws(() => validatePerformanceLaunch(raw), /Usage observation/)
})

test('replay rejects mismatched launches, UI, fixture provenance, sampling, and changed installed state', async () => {
  const h = host()
  await h.collect()
  for (const mutate of [
    raw => { raw.nativeQualified = true }, raw => { raw.source.revision = '' }, raw => { raw.device.osBuild = '' },
    raw => { delete raw.cold.receipt.value.display }, raw => { raw.cold.receipt.value.fixtureSettings.autoUpdateCheckEnabled = true },
    raw => { raw.warm.receipt.presented.display.fontScale = 1.5 }, raw => { raw.warm.receipt.presented.activityElapsedMs-- },
    raw => { raw.warm.armed.commandId = raw.warm.receipt.commandId = raw.warm.receipt.presented.commandId = 'warm-' + raw.warm.sampleId + '-2' },
    raw => { raw.stream.presented.display.refreshRateHz = 120 }, raw => { raw.stream.scope = 'isolated-streaming-message-bubble' },
    raw => { delete raw.stream.firstIntermediateVisibleIndex }, raw => { raw.stream.firstIntermediateVisibleIndex-- },
    raw => { raw.stream.androidObservation.start.atMs -= 401 }, raw => { raw.stream.startupReference.pid++ },
    raw => { raw.stream.commandId = raw.stream.presented.commandId = raw.stream.sampleId + '-2' },
    raw => { raw.stream.memoryBefore.usedJSHeapSize = '1024' }, raw => { raw.stream.memoryScope = 'sampled peak' },
    raw => { raw.overview.memoryAfter.usedJSHeapSize = -1 }, raw => { raw.overview.memoryBefore.totalJSHeapSize = 0 },
    raw => { raw.overview.androidObservation.start.atMs -= 101 }, raw => { raw.overview.androidObservation.workload.streamEvents = 1000 },
    raw => { raw.overview.queryKey = JSON.stringify([{ endAt: raw.usage.seededAt, includeEstimated: false }, 100]) },
    raw => { raw.overview.presented.display.widthPx++ }, raw => { raw.overview.activeTab = 'details' },
    raw => { raw.after.usage.seededAt-- }, raw => { raw.after.history.state = 'changed' }, raw => { raw.after.installedApkSha256 = 'bad' },
  ]) {
    const raw = structuredClone(h.records.at(-1))
    mutate(raw)
    assert.throws(() => validatePerformanceLaunch(raw), assert.AssertionError, String(mutate))
  }
  await assert.rejects(host().collect({ installedHash: () => 'changed' }), /Installed qualification APK changed/)
})

async function series(t, count = 30) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stage9-launches-'))
  const launches = path.join(directory, 'launches'), receiptFile = path.join(directory, 'receipt.json')
  fs.mkdirSync(launches)
  const files = []
  t.after(() => {
    if (fs.existsSync(receiptFile)) fs.unlinkSync(receiptFile)
    for (const file of files) {
      if (fs.existsSync(file)) fs.unlinkSync(file)
      fs.rmdirSync(path.dirname(file))
    }
    fs.rmdirSync(launches)
    fs.rmdirSync(directory)
  })
  async function add() {
    const index = files.length + 1, h = host(index)
    const file = path.join(launches, 'run-' + index, LAUNCH_FILE)
    fs.mkdirSync(path.dirname(file))
    files.push(file)
    await h.collect()
    fs.writeFileSync(file, JSON.stringify(h.records.at(-1)) + '\n')
  }
  for (let i = 0; i < count; i++) await add()
  return { directory, files, receiptFile, add }
}

test('offline CLI pairs all 120 observations by actual launch, retaining the exact evidence and PSS gaps', async t => {
  const { directory, files, receiptFile, add } = await series(t, 29)
  const execute = arg => spawnSync(process.execPath, ['--require', path.join(__dirname, 'offline-provider-test-guard.js'),
    path.join(__dirname, 'provider-native-performance-paired.js'), arg], { encoding: 'utf8', windowsHide: true })
  assert.throws(() => buildPairedNativeReceipt(directory), /30 independent/)
  await add()
  const produced = execute('--paired=' + directory)
  assert.equal(produced.status, 0, produced.stderr)
  const receipt = JSON.parse(produced.stdout)
  assert.equal(receipt.nativeQualified, false)
  assert.equal(receipt.measurementScope, PAIRED_SCOPE)
  assert.equal(receipt.conditions.streamEventsFrom, 'same-launch-stream-refresh')
  assert.deepEqual(receipt.fixtures, { history, usage })
  const [cold, warm, overview, stream] = receipt.scenarios
  assert.deepEqual(receipt.scenarios.map(sample => [sample.id, sample.count, sample.p50Ms, sample.p95Ms]),
    [['cold-start', 30, 115, 129], ['warm-start', 30, 100, 100], ['usage-load', 30, 200, 200], ['stream-refresh', 30, 500, 500]])
  for (const [scenario, gap] of [[stream, 490], [cold, 90]]) {
    assert.deepEqual(scenario.memoryObservation, { sampleCount: 30, singleReadingWindows: 30, maxUnobservedGapMs: gap,
      windowMaxima: { p50Bytes: 15 * 1024, p95Bytes: 29 * 1024, percentileMethod: 'nearest-rank',
        maxSampleId: scenario.sampleReferences[29].sampleId } })
  }
  for (const scenario of receipt.scenarios) assert.equal(scenario.peakMemoryBytes, 30720)
  for (const [i, file] of files.entries()) {
    const bytes = fs.readFileSync(file), raw = JSON.parse(bytes)
    const relative = 'launches/run-' + (i + 1) + '/' + LAUNCH_FILE
    assert.deepEqual(receipt.evidence[i], { path: relative, sha256: sha256(bytes) })
    const ids = ['cold-' + raw.cold.runId, raw.warm.sampleId, raw.overview.sampleId, raw.stream.sampleId]
    for (const [j, scenario] of [cold, warm, overview, stream].entries()) {
      assert.deepEqual(scenario.sampleReferences[i], { path: relative, runId: raw.cold.runId, sampleId: ids[j], streamSampleId: ids[3] })
    }
  }
  fs.writeFileSync(receiptFile, produced.stdout, 'utf8')
  const checked = execute('--validate=' + receiptFile)
  assert.equal(checked.status, 0, checked.stderr)
  const result = JSON.parse(checked.stdout)
  assert(result.validContract && result.measurementAssociationVerified && !result.nativeQualified)
  assert.equal(result.metrics[0].p95Ms, 129)
  assert.equal(validateNativeMeasurements(receipt, directory).measurementAssociationVerified, false)
  fs.appendFileSync(files[3], '\n')
  assert.equal(execute('--validate=' + receiptFile).status, 1)
  assert.match(validatePairedNativeReceipt(receipt, directory).issues.join(';'), /evidence/)
})

test('paired PSS distinguishes isolated and repeat high windows with identical peaks and sample counts', async t => {
  const { directory, files } = await series(t)
  function seriesWithHighReadings(everyLaunch) {
    for (const [index, file] of files.entries()) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')), stream = raw.stream.androidObservation
      stream.memorySamples = [10, 120, 230, 340, 450].map(offset => ({ clock, atMs: stream.start.atMs + offset,
        bytes: (offset === 230 && (everyLaunch || index === 4) ? 256 : 96) * mib }))
      fs.writeFileSync(file, JSON.stringify(raw))
    }
    const receipt = buildPairedNativeReceipt(directory)
    const checked = validatePairedNativeReceipt(receipt, directory)
    assert(checked.measurementAssociationVerified && !checked.nativeQualified)
    const summary = checked.metrics[3]
    assert.equal(summary.maxObservedMemoryBytes, 256 * mib)
    assert.equal(summary.memoryObservation.sampleCount, 150)
    assert.equal(summary.memoryObservation.singleReadingWindows, 0)
    const expectedBytes = (everyLaunch ? 256 : 96) * mib
    assert.deepEqual(summary.memoryObservation.windowMaxima, { p50Bytes: expectedBytes, p95Bytes: expectedBytes,
      percentileMethod: 'nearest-rank', maxSampleId: receipt.scenarios[3].sampleReferences[everyLaunch ? 0 : 4].sampleId })
    return receipt
  }
  const isolated = seriesWithHighReadings(false), sustained = seriesWithHighReadings(true)
  sustained.scenarios[3].memoryObservation.windowMaxima = isolated.scenarios[3].memoryObservation.windowMaxima
  assert.equal(validatePairedNativeReceipt(sustained, directory).measurementAssociationVerified, false)
})

test('paired Hermes endpoint deltas preserve one outlier and a missing pair independently of PSS', async t => {
  const { directory, files } = await series(t)
  function edit(index, change) {
    const raw = JSON.parse(fs.readFileSync(files[index], 'utf8'))
    change(raw)
    fs.writeFileSync(files[index], JSON.stringify(raw))
  }
  edit(6, raw => { raw.overview.memoryAfter = { usedJSHeapSize: 288 * mib, totalJSHeapSize: 300 * mib } })
  edit(9, raw => { raw.overview.memoryBefore.usedJSHeapSize = null })
  edit(17, raw => { raw.stream.memoryAfter.usedJSHeapSize = 35 * mib })
  const receipt = buildPairedNativeReceipt(directory)
  const [cold, warm, usage, stream] = receipt.scenarios
  assert.equal(cold.hermesHeapEndpoints, undefined)
  assert.equal(warm.hermesHeapEndpoints, undefined)
  assert.deepEqual(usage.hermesHeapEndpoints, { scope: heapScope, validPairs: 29, missingPairs: 1,
    maxDelta: { sampleId: usage.sampleReferences[6].sampleId, beforeUsedBytes: 32 * mib, afterUsedBytes: 288 * mib,
      deltaBytes: 256 * mib } })
  assert.equal(stream.hermesHeapEndpoints.validPairs, 30)
  assert.equal(stream.hermesHeapEndpoints.maxDelta.sampleId, stream.sampleReferences[17].sampleId)
  assert.equal(stream.hermesHeapEndpoints.maxDelta.deltaBytes, 3 * mib)
  assert.equal(usage.peakMemoryBytes, 30720)
  const checked = validatePairedNativeReceipt(receipt, directory)
  assert(checked.measurementAssociationVerified && !checked.nativeQualified)
  assert.deepEqual(checked.metrics[2].hermesHeapEndpoints, usage.hermesHeapEndpoints)
  for (const mutate of [value => { value.missingPairs = 0 }, value => { value.maxDelta.deltaBytes = 0 },
    value => { value.maxDelta.sampleId = usage.sampleReferences[0].sampleId }]) {
    const edited = structuredClone(receipt)
    mutate(edited.scenarios[2].hermesHeapEndpoints)
    assert.equal(validatePairedNativeReceipt(edited, directory).measurementAssociationVerified, false)
  }
})

test('all launches must share a source, device, display and fixtures, without reused samples or overlapping uptime', async t => {
  const { directory, files } = await series(t)
  const first = fs.readFileSync(files[0], 'utf8'), second = fs.readFileSync(files[1], 'utf8')
  const a = JSON.parse(first), b = JSON.parse(second)
  for (const [changed, reason] of [
    [first, /Duplicate launch/],
    [second.replaceAll(b.warm.sampleId, a.warm.sampleId), /Duplicate sample/],
    [first.replaceAll(a.cold.runId, b.cold.runId).replaceAll(a.cold.runId.replaceAll('-', ''), b.cold.runId.replaceAll('-', ''))
      .replaceAll(a.warm.sampleId, b.warm.sampleId), /Overlapping/],
    [second.replace(build.inputFingerprintSha256, 'f'.repeat(64)), /different source/],
    [second.replace(env.fingerprint, 'differentOS'), /different device/],
    [second.replaceAll('"refreshRateHz":60', '"refreshRateHz":120'), /different conditions/],
    [second.replaceAll(history.fixtureId, 'e'.repeat(32)), /different history/],
    [second.replaceAll(String(usage.seededAt), String(usage.seededAt - 1)), /different usage/],
    [JSON.stringify({ ...b, warm: a.warm }), /another cold startup/],
    [JSON.stringify({ ...b, after: undefined }), /History inspection/],
    [JSON.stringify({ scenarios: [] }), /Unknown paired/],
  ]) {
    fs.writeFileSync(files[1], changed)
    assert.throws(() => buildPairedNativeReceipt(directory), reason)
  }
})

test('revalidation will not accept edited associations, claim qualification, or discard an extra failed attempt', async t => {
  const { directory, files, add } = await series(t)
  const receipt = buildPairedNativeReceipt(directory)
  for (const mutate of [
    value => { value.nativeQualified = true }, value => { value.measurementScope = 'standalone' },
    value => { value.source.revision = 'f'.repeat(40) }, value => { value.fixtures.usage.seededAt++ },
    value => { value.conditions.streamEvents-- }, value => { value.evidence[0].path = '../other.json' },
    value => { value.scenarios[0].sampleReferences[0].streamSampleId = value.scenarios[3].sampleReferences[1].sampleId },
    value => { value.scenarios[1].latencySamplesMs[3]++ }, value => { value.scenarios[2].p95Ms-- },
    value => { value.scenarios[3].memoryObservation.maxUnobservedGapMs = 0 },
  ]) {
    const edited = structuredClone(receipt)
    mutate(edited)
    const result = validatePairedNativeReceipt(edited, directory)
    assert(!result.validContract && !result.measurementAssociationVerified && !result.nativeQualified, String(mutate))
  }
  await add()
  assert.equal(buildPairedNativeReceipt(directory).scenarios[0].count, 31)
  assert.equal(validatePairedNativeReceipt(receipt, directory).measurementAssociationVerified, false)
  const failed = path.join(path.dirname(files.at(-1)), 'collector-failure.json')
  fs.writeFileSync(failed, '{}')
  try { assert.throws(() => buildPairedNativeReceipt(directory), /Collector failed/) } finally { fs.unlinkSync(failed) }
  fs.unlinkSync(files.at(-1))
  assert.throws(() => buildPairedNativeReceipt(directory), /ENOENT/)
  assert.equal(validatePairedNativeReceipt(receipt, directory).measurementAssociationVerified, false)
})

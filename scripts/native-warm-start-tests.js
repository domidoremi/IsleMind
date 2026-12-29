const assert = require('node:assert/strict')
const test = require('node:test')
const { collectWarmStartup, WARM_START_TIMEOUT_MS } = require('./native-startup-measurement')
const { createQualificationShell } = require('./native-availability-qualification')

const pkg = 'com.islemind.stage9'
const event = (state, at = 1000) => ({ state, at, runId: 'synthetic-warm-run', processStartUptimeMs: 70 })
const front = `mResumedActivity: ActivityRecord{123 u0 ${pkg}/.MainActivity t1}`

function host(options = {}) {
  const status = { state: 'ready', package: pkg, mode: 'app', processStartUptimeMs: 70,
    hermes: true, dev: false, runId: 'synthetic-warm-run', ...options.status }
  const calls = [], commands = [], raw = [], prompts = [], waits = [], arms = []
  let lifecycle = structuredClone(options.lifecycle ?? [event('active')]), count = 0, pidRead = 0, frontRead = 0
  const collect = () => collectWarmStartup({ status,
    shell(text) {
      calls.push('shell')
      commands.push(text)
      switch (text) {
        case `run-as ${pkg} pwd`: return options.storage ?? `/data/user/0/${pkg}`
        case `pidof ${pkg}`: return (pidRead++ % 2 === 0 ? options.before : options.after) ?? '42'
        case "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'":
          return (frontRead++ % 2 === 0 ? options.frontBefore : options.frontAfter) ?? front
        default: throw new Error('Unexpected device command: ' + text)
      }
    },
    async command(name, args) {
      calls.push('arm')
      assert.equal(name, 'warm-start-arm')
      assert.deepEqual(Object.keys(args), ['sampleId'])
      assert.match(args.sampleId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
      const delta = count++ * 1000
      const armed = { runId: status.runId, sampleId: args.sampleId, commandId: `warm-${args.sampleId}-${count}`,
        armedAtMs: 120 + delta, lifecycle: structuredClone(lifecycle),
        startupReference: { runId: status.runId, clock: 'android-uptime', pid: 42, uptimeMs: 100, processStartUptimeMs: 70, fontsLoaded: true } }
      const value = options.arm ? options.arm(armed) : armed
      arms.push(value)
      return value
    },
    prompt(value) { calls.push('prompt'); prompts.push(value) },
    async waitForWarmStartup(runId, sampleId, timeout) {
      calls.push('wait')
      waits.push({ runId, sampleId, timeout })
      if (options.waitError) throw options.waitError
      const armed = arms.at(-1), delta = (count - 1) * 1000
      const receipt = { runId, sampleId, commandId: armed.commandId,
        lifecycle: [...structuredClone(armed.lifecycle), event('background', 1100), event('active', 1200)],
        presented: { commandId: armed.commandId, clock: 'android-uptime', pid: 42,
          uptimeMs: 270 + delta, processElapsedMs: 200 + delta, activityElapsedMs: 190 + delta, resumeUptimeMs: 150 + delta,
          memorySampleIntervalMs: 100, memorySamples: [
            { clock: 'android-uptime', atMs: 160 + delta, bytes: 4096 },
            { clock: 'android-uptime', atMs: 260 + delta, bytes: 8192 },
          ] } }
      const value = options.receipt ? options.receipt(receipt) : receipt
      lifecycle = structuredClone(value.lifecycle)
      return value
    },
    record(value) { calls.push('record'); raw.push(structuredClone(value)) },
  })
  return { collect, calls, commands, raw, prompts, waits, arms }
}

test('manual warm start keeps one PID, native interval and raw receipts without inventing a workload', async () => {
  const f = host(), result = await f.collect()
  assert.equal(result.schema, 'islemind.native-warm-start.v1')
  assert.equal(result.nativeQualified, false)
  assert.equal(result.sample.scenario, 'warm-start')
  assert.equal(result.sample.pidBefore, 42)
  assert.equal(result.sample.pidAfter, 42)
  assert.deepEqual(result.sample.start, { clock: 'android-uptime', phase: 'foreground-resume', atMs: 150 })
  assert.deepEqual(result.sample.end, { clock: 'android-uptime', phase: 'root-navigation-presented', atMs: 270 })
  assert.equal(result.sample.workload, undefined)
  assert.equal(result.sample.memorySampleIntervalMs, 100)
  assert.equal(result.latencyMs, 120)
  assert.equal(result.firstSampleDelayMs, 10)
  assert.equal(result.maxUnobservedGapMs, 100)
  assert.equal(result.maxObservedMemoryBytes, 8192)
  assert.equal(f.raw.length, 2)
  assert.deepEqual(f.raw[1].receipt.presented.memorySamples, result.sample.memorySamples)
  assert.equal(f.raw[0].sampleId, result.sample.sampleId)
  assert.deepEqual(f.waits, [{ runId: result.sample.runId, sampleId: result.sample.sampleId, timeout: 30_000 }])
  assert.equal(WARM_START_TIMEOUT_MS, 30_000)
  assert.equal(f.calls.indexOf('prompt') > f.calls.indexOf('arm'), true)
  assert.equal(f.calls.indexOf('wait') > f.calls.indexOf('prompt'), true)
  assert.equal(f.commands.some(text => /^(?:am |input )/.test(text)), false)
})

test('the same running app accepts another manual sample with a fresh ID and cumulative lifecycle', async () => {
  const f = host(), first = await f.collect(), second = await f.collect()
  assert.notEqual(first.sample.sampleId, second.sample.sampleId)
  assert.notEqual(f.arms[0].commandId, f.arms[1].commandId)
  assert.equal(f.arms[1].lifecycle.length, 3)
  assert.equal(first.sample.pidAfter, second.sample.pidBefore)
  assert.equal(second.latencyMs, first.latencyMs)
  assert.equal(f.commands.some(text => text.includes('stage9-result.json')), false)
})

test('the initial React Native unknown state can precede the active startup history and repeated measurements', async () => {
  const f = host({ lifecycle: [event(null, 900), event('active')] })
  assert.equal((await f.collect()).nativeQualified, false)
  assert.equal((await f.collect()).nativeQualified, false)
  assert.equal(f.arms[1].lifecycle[0].state, null)
})

for (const status of [{ state: 'starting' }, { package: 'com.islemind.stage9.network' }, { package: 'com.islemind.app' },
  { mode: 'bench' }, { processStartUptimeMs: undefined }, { processStartUptimeMs: -1 },
  { hermes: false }, { dev: true }, { runId: '' }, { runId: ' ' }, { runId: null }, { runId: 'manual' }]) {
  test('warm status is rejected before any command: ' + JSON.stringify(status), async () => {
    const f = host({ status })
    await assert.rejects(f.collect(), /ready offline Hermes/)
    assert.deepEqual(f.commands, [])
    assert.deepEqual(f.arms, [])
  })
}

test('warm status from a prior process cannot prompt, even when PID and run ID were reused', async () => {
  const f = host({ status: { processStartUptimeMs: 69 } })
  await assert.rejects(f.collect(), /process/i)
  assert.equal(f.raw.length, 1)
  assert.equal(f.prompts.length, 0)
  assert.equal(f.waits.length, 0)
})

test('manual sampling requires the offline storage and one existing process', async () => {
  for (const options of [{ storage: '/data/user/0/other' }, ...['', '42 43', 'error', '0', '9007199254740992'].map(before => ({ before }))]) {
    const f = host(options)
    await assert.rejects(f.collect(), assert.AssertionError)
    assert.equal(f.arms.length, 0)
    assert.equal(f.prompts.length, 0)
  }
})

const top = 'topResumedActivity=ActivityRecord{456 u0 com.islemind.stage9/com.islemind.stage9.MainActivity t2}'
const other = 'mResumedActivity: ActivityRecord{987 u0 com.islemind.stage9.network/.MainActivity t3}'

test('warm sampling accepts the explicit top activity before and after resume, including top-only dumps', async () => {
  const f = host({ frontBefore: top, frontAfter: other + '\r\n  ' + top.replace('=', ': ') })
  assert.equal((await f.collect()).nativeQualified, false)
  assert.equal(f.arms.length, 1)
})

test('a merely resumed window cannot authorize warm sampling or validate the return', async () => {
  const otherTop = other.replace('mResumedActivity', 'topResumedActivity')
  for (const frontBefore of [front + '\r\n  ' + otherTop, 'topResumedActivity=null\n' + front,
    otherTop + '\n' + top, front + '\n' + other, top.replace('u0', 'u10')]) {
    const f = host({ frontBefore })
    await assert.rejects(f.collect(), /not in front/)
    assert.equal(f.arms.length, 0)
  }
  const f = host({ frontAfter: otherTop + '\n' + front })
  await assert.rejects(f.collect(), /not in front/)
  assert.equal(f.arms.length, 1)
})

test('lifecycle HOME and performance swipes must recheck the isolated foreground before each input', () => {
  const inputs = [], home = 'input keyevent KEYCODE_HOME', swipe = 'input swipe 1 2 3 4 350'
  const replies = [top, front + '\n' + other.replace('mResumedActivity', 'topResumedActivity'), other, front]
  const shell = createQualificationShell(([kind, text]) => {
    assert.equal(kind, 'shell')
    if (text.startsWith('input ')) { inputs.push(text); return '' }
    assert.equal(text, "dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'")
    return replies.shift()
  }, pkg)
  shell(home)
  assert.throws(() => shell(home), /not in front/)
  assert.throws(() => shell(swipe), /not in front/)
  shell(swipe)
  assert.deepEqual(inputs, [home, swipe])
  assert.equal(replies.length, 0)
})

test('foreground matching is exact and both observed PIDs must remain unchanged', async () => {
  for (const frontBefore of [other, front.replace(pkg, 'other.' + pkg), front.replace('.MainActivity', '.OtherActivity'), '']) {
    const f = host({ frontBefore })
    await assert.rejects(f.collect(), /not in front/)
    assert.equal(f.arms.length, 0)
  }
  for (const options of [{ before: '43' }, { after: '43' }, { frontAfter: other }]) {
    const f = host(options)
    await assert.rejects(f.collect(), /process changed|not in front/)
  }
  assert.equal((await host({ frontAfter: top.replace('topResumedActivity', 'mResumedActivity') }).collect()).nativeQualified, false)
})

for (const change of [
  armed => ({ ...armed, runId: 'old' }), armed => ({ ...armed, sampleId: 'old' }), armed => ({ ...armed, commandId: ' ' }),
  armed => ({ ...armed, startupReference: undefined }),
  ...[{ runId: 'old' }, { clock: 'host' }, { pid: 0 }, { pid: 43 }, { processStartUptimeMs: -1 }, { fontsLoaded: false }, { fontsLoaded: undefined },
    { processStartUptimeMs: 101 }, { uptimeMs: 70 }, { uptimeMs: 100.5 }].map(patch => armed => ({ ...armed, startupReference: { ...armed.startupReference, ...patch } })),
  armed => ({ ...armed, armedAtMs: 99 }), armed => ({ ...armed, armedAtMs: 120.5 }),
  armed => ({ ...armed, lifecycle: [] }), armed => ({ ...armed, lifecycle: [event('background')] }),
  armed => ({ ...armed, lifecycle: [event('active'), event(null), event('active')] }),
  ...[{ runId: 'old' }, { processStartUptimeMs: 71 }, { at: 1.5 }].map(patch => armed => ({ ...armed, lifecycle: [{ ...event('active'), ...patch }] })),
]) {
  test('invalid arm identity, process, timing or baseline cannot prompt for a transition ' + change.toString(), async () => {
    const f = host({ arm: change })
    await assert.rejects(f.collect(), assert.AssertionError)
    assert.equal(f.raw.length, 1)
    assert.equal(f.prompts.length, 0)
    assert.equal(f.waits.length, 0)
  })
}

for (const patch of [{ runId: 'old' }, { sampleId: 'old' }, { commandId: 'old' }, { error: 'interrupted' }, { presented: undefined }]) {
  test('stale or failed warm replies are retained and rejected: ' + JSON.stringify(patch), async () => {
    const f = host({ receipt: receipt => ({ ...receipt, ...patch }) })
    await assert.rejects(f.collect(), assert.AssertionError)
    assert.equal(f.raw.length, 2)
    assert.deepEqual(f.raw[1].receipt, { ...f.raw[1].receipt, ...patch })
  })
}

for (const lifecycle of [
  previous => previous,
  previous => [...previous, event('active'), event('background')],
  previous => [...previous, event('inactive'), event('background'), event('active')],
  previous => [...previous, event('background'), event('active'), event('background'), event('active')],
  previous => [{ ...previous[0], at: 999 }, event('background'), event('active')],
  previous => [...previous, { ...event('background'), runId: 'old' }, event('active')],
  previous => [...previous, event('background'), { ...event('active'), processStartUptimeMs: 71 }],
]) {
  test('only the exact arm history plus one same-process background/active pair can pass ' + lifecycle.toString(), async () => {
    const f = host({ receipt: receipt => ({ ...receipt, lifecycle: lifecycle(receipt.lifecycle.slice(0, -2)) }) })
    await assert.rejects(f.collect(), assert.AssertionError)
    assert.equal(f.raw.length, 2)
  })
}

test('ordered AppState records do not require monotonically increasing wall-clock timestamps', async () => {
  const f = host({ receipt: receipt => ({ ...receipt, lifecycle: [receipt.lifecycle[0], event('background', 900), event('active', 800)] }) })
  assert.equal((await f.collect()).latencyMs, 120)
})

for (const presented of [{ commandId: 'old' }, { clock: 'host' }, { pid: 43 },
  { resumeUptimeMs: 119 }, { resumeUptimeMs: 271 }, { resumeUptimeMs: 150.5 }, { uptimeMs: 270.5 },
  { processElapsedMs: 199 }, { activityElapsedMs: 201 }, { activityElapsedMs: -1 }, { activityElapsedMs: 169 },
  { uptimeMs: 30120, processElapsedMs: 30050, activityElapsedMs: 30040 },
  { memorySampleIntervalMs: 0 }, { memorySampleIntervalMs: 1.5 }, { memorySampleIntervalMs: undefined },
  { memorySampleIntervalMs: 99 }, { memorySampleIntervalMs: '100' }, { memorySamples: undefined }, { memorySamples: [] }]) {
  test('warm native timing, identity and sampling method are checked: ' + JSON.stringify(presented), async () => {
    const f = host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented, ...presented } }) })
    await assert.rejects(f.collect(), assert.AssertionError)
    assert.equal(f.raw.length, 2)
  })
}

test('a positive warm presentation is required even if PSS lands on the presentation frame', async () => {
  const collect = resumeUptimeMs => host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented,
    resumeUptimeMs, memorySamples: [{ clock: 'android-uptime', atMs: 270, bytes: 4096 }] } }) }).collect()
  assert.equal((await collect(269)).latencyMs, 1)
  await assert.rejects(collect(270), /warm-start native timing/)
})

test('warm native timing includes the arm deadline but excludes the manual background wait from latency', async () => {
  const f = host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented,
    uptimeMs: 30119, processElapsedMs: 30049, activityElapsedMs: 30039 } }) })
  const result = await f.collect()
  assert.equal(result.latencyMs, 30119 - 150)
  assert.equal(result.maxUnobservedGapMs, 30119 - 260)
  const immediate = host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented, resumeUptimeMs: 120 } }) })
  assert.equal((await immediate.collect()).latencyMs, 150)
  const originalActivity = host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented, activityElapsedMs: 170 } }) })
  assert.equal((await originalActivity.collect()).latencyMs, 120)
})

for (const point of [{ atMs: 149 }, { atMs: 271 }, { atMs: 160.5 }, { clock: 'wall' }, { bytes: 0 },
  { bytes: 1.5 }, { bytes: 9007199254740992 }]) {
  test('PSS points must be positive and in the same integer native interval: ' + JSON.stringify(point), async () => {
    const f = host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented,
      memorySamples: [{ ...receipt.presented.memorySamples[0], ...point }] } }) })
    await assert.rejects(f.collect(), assert.AssertionError)
  })
}

test('PSS points must remain ordered and arm evidence survives a missing manual transition', async () => {
  const f = host({ receipt: receipt => ({ ...receipt, presented: { ...receipt.presented,
    memorySamples: [...receipt.presented.memorySamples].reverse() } }) })
  await assert.rejects(f.collect(), assert.AssertionError)
  const timeout = host({ waitError: new Error('Timed out: manual transition') })
  await assert.rejects(timeout.collect(), /Timed out/)
  assert.equal(timeout.raw.length, 1)
  assert.equal(timeout.raw[0].armed.commandId, timeout.prompts[0].commandId)
})

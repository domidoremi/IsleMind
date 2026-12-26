const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { transformTypeScriptModule } = require('./node-ts-support')
const { instrumentQualificationStreamText } = require('./native-availability-qualification')
const { collectStreamBatch } = require('./native-stream-batch')

function compile(relative) {
  const file = path.resolve(__dirname, relative)
  return new vm.Script(transformTypeScriptModule(fs.readFileSync(file, 'utf8'), file), { filename: file })
}
const entry = compile('native-availability-entry.tsx'), fixture = compile('native-stream-fixture.ts')
const buffer = compile('../src/modules/providers/providerStreamEventBuffer.ts')
const sampleId = 'stream-' + 'a'.repeat(32) + '-0'
const flush = () => new Promise(resolve => setImmediate(resolve))
const clock = 'android-uptime'
const layout = text => ({ nativeEvent: { lines: [{ text: text.slice(0, 17) }, { text: text.slice(17) }] } })

// Exercise the actual staged streaming Text binding, not a second copy of the hook.
test('only staged streaming text binds the listener of the rendering attempt', () => {
  const file = path.resolve(__dirname, '../src/components/chat/MessageContent.tsx')
  const source = fs.readFileSync(file, 'utf8')
  const staged = instrumentQualificationStreamText(source)
  assert.throws(() => instrumentQualificationStreamText(staged))
  assert.throws(() => instrumentQualificationStreamText(''))
  const jsx = (type, props) => ({ type, props })
  const mocks = {
    react: { useMemo: work => work(), memo: work => work, useState: () => [null] },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-i18next': { useTranslation: () => ({}) },
    '@/components/ui/AppText': { Text: 'Text' },
    '@/hooks/useAppTheme': { useAppTheme: () => ({ colors: { ui: { message: {}, code: {}, semantic: { chrome: {} } } } }) },
  }
  const context = vm.createContext({ exports: {}, require: name => mocks[name] ?? {} })
  vm.runInContext(transformTypeScriptModule(staged, file), context)
  const handler = () => {}
  context.__stage9StreamTextLayout = handler
  const row = context.RichMarkdown({ content: 'text', isStreaming: true }).props.children[0]
  delete context.__stage9StreamTextLayout
  assert.equal(row.type, 'Text')
  assert.equal(row.props.onTextLayout, handler)
  assert.equal(row.props.children, 'text')
  assert.equal(context.RichMarkdown({ content: 'text', isStreaming: true }).props.children[0].props.onTextLayout, undefined)
})

function host() {
  const timers = new Map(), starts = [], stops = [], frames = [], texts = []
  let next = 0, at = 100, screen, listener
  const time = {
    setTimeout(work, ms) { const id = next++; timers.set(id, { work, ms }); return id },
    clearTimeout(id) { timers.delete(id) },
  }
  const tick = ms => {
    const [id, timer] = [...timers].find(([, value]) => value.ms === ms)
    timers.delete(id)
    timer.work()
  }
  const status = { state: 'ready', package: 'com.islemind.stage9', mode: 'bench', hermes: true, dev: false,
    runId: 'stream-test', processStartUptimeMs: 50 }
  const appState = { currentState: 'active', addEventListener(name, work) { listener = work } }
  const native = {
    packageName: status.package, mode: status.mode, runId: status.runId, processStartUptimeMs: 50,
    async startUsageSampling(commandId) {
      starts.push(commandId)
      return { commandId, clock, uptimeMs: at, pid: 42, memorySampleIntervalMs: 100 }
    },
    stopUsageSampling(commandId) { stops.push(commandId) },
    usagePresented(commandId) {
      const point = { clock, atMs: at + 100, bytes: 2048 }
      at += 600
      const frame = { commandId, clock, uptimeMs: at, pid: 42, activityElapsedMs: at - 80,
        processElapsedMs: at - 50, memorySamples: [point] }
      return new Promise(resolve => frames.push((change = {}) => resolve({ ...frame, ...change })))
    },
  }
  const bufferExports = {}, fixtureExports = {}
  buffer.runInNewContext({ exports: bufferExports, require(name) { assert.equal(name, '@/core'); return {} } })
  fixture.runInNewContext({ ...time, exports: fixtureExports, require(name) {
    assert.equal(name, '../src/modules/providers/providerStreamEventBuffer'); return bufferExports
  } })
  const imports = {
    react: {}, 'react/jsx-runtime': {}, 'react-native': { AppState: appState, NativeModules: { Stage9: native } },
    expo: { registerRootComponent() {} }, 'expo-file-system': { File: class { write() {} }, Paths: {} },
    '../src/i18n': { initI18n() {} }, './native-stream-fixture': fixtureExports,
  }
  const context = vm.createContext({ ...time, performance: { now: () => 0 }, HermesInternal: {}, __DEV__: false,
    require(name) { assert(Object.hasOwn(imports, name), 'Unexpected dependency: ' + name); return imports[name] },
    setTestScreen(value) { screen = value?.stream },
  })
  entry.runInContext(context)
  vm.runInContext('ui = setTestScreen', context)
  return { starts, stops, frames, texts, context, native, status, tick,
    get screen() { return screen },
    start(input = { sampleId }) { return context.command('stream-ui-observe', input) },
    async mount() { screen.ready(text => texts.push(text)); await flush() },
    change(value) { appState.currentState = value; listener(value) },
    layout(text) { context.__stage9StreamTextLayout(layout(text)) },
    drain() { for (let i = 1; i < 25; i++) tick(16) },
    clean() {
      assert.equal(screen, undefined)
      assert.equal(context.__stage9StreamTextLayout, undefined)
      assert.deepEqual(starts, stops)
      assert.equal(timers.size, 0)
    },
    async observe(name, input) {
      assert.equal(name, 'stream-ui-observe')
      const result = this.start(input)
      await this.mount()
      this.layout(texts.at(-1))
      this.drain()
      this.layout(texts.at(-1))
      await flush()
      frames.shift()()
      const receipt = await result
      this.clean()
      return JSON.parse(JSON.stringify(receipt))
    },
  }
}

test('a drained 1000-event buffer is not a presentation until the full text layout and native frames arrive', async () => {
  const h = host(), result = h.start()
  assert.equal(h.starts.length, 0)
  await h.mount()
  assert.equal(h.texts[0].length, 40)
  const first = h.texts[0].slice(0, 32)
  h.layout(first)
  h.layout(first)
  h.drain()
  assert.deepEqual(h.texts.map(text => text.length), Array.from({ length: 25 }, (_, i) => 40 * (i + 1)))
  h.layout(h.texts.at(-1).slice(0, -1))
  await flush()
  assert.equal(h.frames.length, 0)
  h.layout(h.texts.at(-1))
  await flush()
  assert.equal(h.stops.length, 0)
  h.frames.shift()()
  const reply = await result
  assert.equal(reply.intermediateLayouts, 2)
  assert.equal(reply.firstIntermediateLayoutBatch, 1)
  assert.equal(reply.androidObservation.workload.streamEvents, 1000)
  assert.deepEqual(Object.keys(reply.androidObservation.workload), ['streamEvents'])
  assert.equal(reply.nativeQualified, false)
  h.clean()
})

test('a coalesced layout is still timely just before the last input batch', async () => {
  const h = host(), result = h.start()
  await h.mount()
  for (let i = 1; i < 24; i++) h.tick(16)
  h.layout(h.texts.at(-1))
  h.tick(16)
  h.layout(h.texts.at(-1))
  await flush()
  h.frames.shift()()
  const reply = await result
  assert.equal(reply.firstIntermediateLayoutBatch, 24)
  assert.equal(reply.intermediateLayouts, 1)
  h.clean()
})

test('catch-up layouts after the final input batch do not demonstrate streaming refresh', async () => {
  const h = host(), rejected = assert.rejects(h.start(), /streaming refresh workload/)
  await h.mount()
  h.drain()
  const full = h.texts.at(-1)
  h.layout(full.slice(0, 550))
  h.layout(full.slice(0, 798))
  h.layout(full)
  await flush()
  assert.equal(h.frames.length, 0)
  await rejected
  h.clean()
})

test('wrong package, host, lifecycle and sample identity never start a sampler', async () => {
  for (const change of [{ packageName: 'com.islemind.stage9.network' }, { mode: 'app' }, { runId: 'manual' }]) {
    const h = host()
    Object.assign(h.native, change)
    await assert.rejects(h.start(), /offline benchmark/)
    h.clean()
  }
  const h = host()
  await assert.rejects(h.start({ sampleId: 'other' }), /sample ID/)
  h.change('background')
  await assert.rejects(h.start(), /offline benchmark/)
  h.clean()
})

for (const fault of ['font', 'lost-start', 'unmount', 'wrong-text', 'no-intermediate', 'background', 'timeout', 'late-frame']) {
  test('discard interrupted or incomplete layout: ' + fault, async () => {
    const h = host()
    if (fault === 'lost-start') h.native.startUsageSampling = key => { h.starts.push(key); return new Promise(() => {}) }
    const failed = assert.rejects(h.start(), /failed|interrupted|timed out|text layout|workload/)
    if (fault === 'font') h.screen.fail(new Error('font failed'))
    else {
      await h.mount()
      if (fault === 'unmount') h.screen.fail(new Error('unmount failed'))
      if (fault === 'wrong-text') h.layout('wrong')
      if (fault === 'no-intermediate') { h.drain(); h.layout(h.texts.at(-1)) }
      if (fault === 'timeout' || fault === 'lost-start') h.tick(30000)
      if (fault === 'late-frame') { h.layout(h.texts[0]); h.drain(); h.layout(h.texts.at(-1)); await flush() }
      if (fault === 'background' || fault === 'late-frame') { h.change('background'); h.change('active') }
    }
    await failed
    h.clean()
    if (fault === 'late-frame') {
      const next = h.start()
      await h.mount()
      h.frames.shift()()
      await flush()
      assert.equal(h.stops.length, 1)
      h.layout(h.texts.at(-1)); h.drain(); h.layout(h.texts.at(-1)); await flush()
      h.frames.shift()()
      assert.equal((await next).commandId, sampleId + '-2')
      h.clean()
    }
  })
}

test('30 serial host samples retain raw receipts and summarize the single-bubble scope only', async () => {
  const h = host(), log = []
  const result = await collectStreamBatch({ status: h.status, pid: 42, command: h.observe.bind(h), record: event => log.push(event) })
  assert.equal(log.length, 31)
  assert.equal(new Set(log.slice(1).map(event => event.receipt.sampleId)).size, 30)
  assert.equal(result.nativeQualified, false)
  assert.equal(result.latency.count, 30)
  assert.equal(result.latency.p95Ms, 600)
  assert.equal(result.maxObservedMemoryBytes, 2048)
  assert.equal(result.maxUnobservedGapMs, 500)
})

for (const [fault, change] of Object.entries({
  run: r => { r.runId = 'old' }, attempt: r => { r.commandId += 'x' },
  final: r => { r.finalTextVerified = false }, events: r => { r.androidObservation.workload.streamEvents = 25 },
  'unobserved input': r => { delete r.firstIntermediateLayoutBatch },
  'before input': r => { r.firstIntermediateLayoutBatch = 0 },
  'after input': r => { r.firstIntermediateLayoutBatch = r.batches },
  frames: r => { r.presented.commandId = 'another' }, pid: r => { r.androidObservation.pidAfter++ },
  activity: r => { r.presented.activityElapsedMs-- },
  overlap: r => { r.androidObservation.start.atMs-- }, sampler: r => { r.androidObservation.memorySampleIntervalMs++ },
  memory: r => { r.androidObservation.memorySamples[0].atMs = 0 },
  'early PSS read': r => {
    const [first] = r.androidObservation.memorySamples
    r.androidObservation.memorySamples.push({ ...first, atMs: first.atMs + 99, bytes: 4096 })
  },
})) {
  test('host records and stops at first inconsistent stream receipt: ' + fault, async () => {
    const h = host(), log = []
    await assert.rejects(collectStreamBatch({ status: h.status, pid: 42, record: event => log.push(event),
      async command(name, input) {
        const reply = await h.observe(name, input)
        if (h.starts.length === 2) change(reply)
        return reply
      },
    }))
    assert.equal(h.starts.length, 2)
    assert.equal(log[2].receipt.sampleId, log[3].stage)
    assert.ok(log[3].error)
  })
}

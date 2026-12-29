const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { transformTypeScriptModule } = require('./node-ts-support')
const { instrumentQualificationStreamText, instrumentQualificationHistoryHome,
  instrumentQualificationHistoryStreamList } = require('./native-availability-qualification')
const { collectStreamBatch, collectStreamHistoryBatch } = require('./native-stream-batch')

function compile(relative, instrument = source => source) {
  const file = path.resolve(__dirname, relative)
  return new vm.Script(transformTypeScriptModule(instrument(fs.readFileSync(file, 'utf8')), file), { filename: file })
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

function host(mode = 'bench') {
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
  const status = { state: 'ready', package: 'com.islemind.stage9', mode, hermes: true, dev: false,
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
  const context = vm.createContext({ ...time, performance: { now: () => 0 }, HermesInternal: {}, __DEV__: false, AbortController,
    require(name) { assert(Object.hasOwn(imports, name), 'Unexpected dependency: ' + name); return imports[name] },
    setTestScreen(value) { screen = value?.stream },
  })
  entry.runInContext(context)
  if (mode === 'bench') vm.runInContext('ui = setTestScreen', context)
  return { starts, stops, frames, texts, context, native, status, tick, imports,
    get screen() { return screen },
    start(input = { sampleId }) { return context.command('stream-ui-observe', input) },
    async mount() { screen.ready(text => texts.push(text)); await flush() },
    change(value) { appState.currentState = value; listener(value) },
    layout(text) { context.__stage9StreamTextLayout(layout(text)) },
    frame() {
      // Advance both producer and bubble once. Their newly queued work belongs to the next frame.
      for (const [id, timer] of [...timers]) if (timer.ms === 16 && timers.delete(id)) timer.work()
    },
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

const homeScript = compile('../src/components/main/HomeScreenContent.tsx', instrumentQualificationHistoryHome)
const listScript = compile('../src/components/chat/ChatActiveMessageVirtualList.tsx', instrumentQualificationHistoryStreamList)
const speechScript = compile('../src/components/chat/useChatMessageSpeech.ts')
const streamScript = compile('native-history-stream.ts'), historyScript = compile('native-history-fixture.ts')
const usageScript = compile('native-usage-fixture.ts')
const React = require('react')
const { act } = React
const { createRoot } = require('test-renderer')
const { createStore } = require('zustand/vanilla')
globalThis.IS_REACT_ACT_ENVIRONMENT = true

test('history instrumentation rejects changed anchors or a second application', () => {
  for (const [file, instrument, anchors] of [
    ['main/HomeScreenContent.tsx', instrumentQualificationHistoryHome, ['<ChatWorkspace', 'onSettings={onSettings}']],
    ['chat/ChatActiveMessageVirtualList.tsx', instrumentQualificationHistoryStreamList,
      ['{ messages, groupsBySelectedId }', 'onLoad={handleListLoad}', '<ChatActiveMessageItem']],
  ]) {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/components', file), 'utf8')
    assert.throws(() => instrument(instrument(source)))
    for (const anchor of anchors) assert.throws(() => instrument(source.replace(anchor, '')))
  }
})

// Run the staged Home/list, React hooks, command and 25 real buffer batches.
// Only the native viewport, presentation events and storage are supplied here.
async function historyHost(t, { lateBodies = false } = {}) {
  const h = host('app'), stream = {}, usageFixture = {}, historyFixture = {}
  const historyContext = vm.createContext({ exports: historyFixture, require(name) {
    assert.equal(name, '../src/modules/conversations')
    return { sameConversationReplacementSnapshot: (a, b) => JSON.stringify(a) === JSON.stringify(b) }
  } })
  historyScript.runInContext(historyContext)
  const conversation = historyContext.historyRecord('b'.repeat(32), 1000)
  const chat = { currentId: conversation.id, conversations: [conversation], draftConversationIds: new Set(),
    hasLoadedHistoryPage: true, historyRows: [{ id: conversation.id }] }
  const history = historyFixture.captureStartupHistory(chat), key = conversation.id + ':' + conversation.messages.at(-1).id
  const identity = { fixtureId: 'c'.repeat(32), expectedRecords: 1000 }
  usageScript.runInNewContext({ exports: usageFixture })
  let snapshot
  const { seededAt } = await usageFixture.changeUsageFixture({
    load: () => ({ schema: 'islemind.usage-portable-snapshot.v2', legacyConversationUsageImported: false,
      records: [], dailyRollups: [], pricingEntries: [] }),
    replace(value) { snapshot = value },
  }, 'seed', identity, new AbortController().signal)
  const usage = { ...identity, seededAt }, reads = []
  const repository = { load({ signal }) { reads.push(signal); return snapshot } }
  const store = createStore(() => ({ streamingText: new Map([['other', 'preserve']]), streamingTraces: new Map(),
    activeStreams: new Map(), persistTimers: new Map() }))
  store.subscribe(state => { if (state.streamingText.has(key)) h.texts.push(state.streamingText.get(key)) })
  const range = { startIndex: 988, endIndex: 999 }
  const listRef = { current: { computeVisibleIndices: () => range } }
  const display = { messages: conversation.messages.slice(), groupsBySelectedId: new Map() }
  const list = {}, home = {}, commits = []
  const mocks = {
    react: React, 'react/jsx-runtime': require('react/jsx-runtime'), 'react-native': { View: 'View' },
    '../src/store/chatStreamingStore': { useChatStreamingStore: store }, '../../../scripts/native-history-stream': stream,
    '@/store/chatStore': { useChatStore: select => select(chat) },
    '@/store/settingsStore': { useSettingsStore: select => select({ settings: {} }) },
    '@/hooks/useAppScrollIndicatorStyle': { useAppScrollIndicatorStyle: () => 'default' },
    './useChatMessageSpeech': {},
    './ChatActiveMessageItem': { ChatActiveMessageItem: 'Item' },
    './ChatReplyFallbackNotice': { ChatReplyFallbackNotice: 'Fallback' },
    './ChatActiveMessageEmptyState': { ChatActiveMessageEmptyState: 'Empty' },
    './chatScreenFrame': { renderConversationHeaderSpacer: () => null },
    '@shopify/flash-list': { FlashList(props) { React.useLayoutEffect(() => { commits.push(props) }); return null } },
    '@/components/chat/ChatWorkspace': { ChatWorkspace: props => React.createElement(list.ChatActiveMessageVirtualList,
      { ...props, display, listRef, messageListLayout: {}, feedState: { messageListAccessibility: {}, rewindingMessageIds: new Set() } }) },
  }
  for (const [script, exports] of [[streamScript, stream], [speechScript, mocks['./useChatMessageSpeech']], [listScript, list], [homeScript, home]]) {
    script.runInNewContext({ exports, require: name => mocks[name] ?? {} })
  }
  Object.assign(h.imports, {
    './native-history-stream': stream, './native-history-fixture': historyFixture, './native-usage-fixture': usageFixture,
    '../src/store/chatStore': { useChatStore: { getState: () => chat } },
    '../src/store/settingsStore': { useSettingsStore: { getState: () => ({ settings: {} }) } },
    '../src/bootstrap/usageStatisticsRuntime': { usagePortableSnapshotRepository: repository },
    '../src/bootstrap/conversationPersistence': { conversationPersistence: { loadReplacementSnapshot: () => [conversation] } },
    '../src/bootstrap/conversationStorePersistence': { conversationStorePersistence: { readActiveSelection: () => conversation.id } },
  })
  const writes = []
  h.imports['expo-file-system'].File.prototype.write = value => writes.push(JSON.parse(value))
  h.native.presented = () => ({ clock, pid: 42, startupInterrupted: false, uptimeMs: 95, activityElapsedMs: 15, processElapsedMs: 45 })
  const stage9Bootstrap = { initialErrors: 0 }
  if (lateBodies) chat.conversations = [{ ...conversation, messages: conversation.messages.map(m => ({ ...m, content: '' })) }]
  h.context.__stage9BootstrapReady(stage9Bootstrap, chat)
  const unmountRoot = h.context.__stage9AppReady({ bootstrapReady: true, fontsReady: true, fontsLoaded: true, stage9Bootstrap })
  await flush()
  if (lateBodies) chat.conversations = [conversation]
  const root = createRoot()
  const render = active => root.render(React.createElement(home.HomeScreenContent, { active }))
  t.after(async () => { await act(async () => root.unmount()) })
  await act(async () => render(true))
  return Object.assign(h, { history, usage, range, display, conversation, snapshot, store, key, reads, commits, repository,
    render, unmountRoot, startup: writes[0],
    async begin(error, overrides = {}) {
      await act(async () => {
        const pending = h.context.command('stream-history-observe', { sampleId, history, usage, ...overrides })
        h.result = error ? assert.rejects(pending, error) : pending
        await flush()
      })
    },
    async commit() { commits.at(-1).onCommitLayoutEffect(); await flush() },
    async play() { h.layout(h.texts.at(-1)); h.drain(); h.layout(h.texts.at(-1)); await flush() },
    async finish() {
      let receipt
      await act(async () => { h.frames.shift()(); receipt = await h.result })
      return receipt && JSON.parse(JSON.stringify(receipt))
    },
    restored() {
      h.clean()
      assert.equal(store.getState().streamingText.size, 1)
      assert.equal(store.getState().streamingText.get('other'), 'preserve')
      assert.equal(commits.at(-1).data, display.messages)
    },
  })
}

test('the host consumes 30 consecutive app receipts from the same mounted history and retained Usage snapshot', async t => {
  const h = await historyHost(t), events = []
  const summary = await collectStreamHistoryBatch({ status: h.status, startup: h.startup, pid: 42,
    history: { fixtureId: 'b'.repeat(32), expectedMessages: 1000 }, usage: h.usage,
    record: event => events.push(event),
    shell: name => name === 'pidof com.islemind.stage9' ? '42' : 'mResumedActivity: ActivityRecord{123 u0 com.islemind.stage9/.MainActivity t1}',
    async command(name, args) {
      if (name !== 'stream-history-observe') return JSON.parse(JSON.stringify(await h.context.command(name, args)))
      await h.begin(undefined, args)
      h.context.performance.memory = { usedJSHeapSize: 1024, totalJSHeapSize: 4096 }
      await h.commit()
      await h.play()
      h.context.performance.memory.usedJSHeapSize += h.starts.length
      const receipt = await h.finish()
      h.restored()
      return receipt
    },
  })
  assert.equal(summary.latency.count, 30)
  assert.equal(summary.visibleIndex, 999)
  assert.equal(summary.hermesHeapEndpoints.validPairs, 30)
  assert.deepEqual(summary.hermesHeapEndpoints.maxDelta, { sampleId: events.at(-3).receipt.sampleId,
    beforeUsedBytes: 1024, afterUsedBytes: 1054, deltaBytes: 30 })
  assert.equal(summary.nativeQualified, false)
  assert.equal(h.reads.length, 62)
  assert.equal(events.length, 35)
})

test('a complete history loaded after presentation cannot stand in for empty startup message bodies', async t => {
  const h = await historyHost(t, { lateBodies: true })
  assert.equal(h.startup.value.startupPhase, 'root-navigation-presented')
  const input = { fixtureId: 'b'.repeat(32), expectedMessages: 1000 }
  await assert.rejects(h.context.command('history-fixture-inspect', input), /lost its active history/)
  await h.begin(/lost its active history/)
  await h.result
  assert.equal(h.starts.length, 0)
  h.restored()
})

test('the app streams into one visible row without rewriting history or rerendering the list per batch', async t => {
  const h = await historyHost(t), original = JSON.stringify(h.conversation)
  const read = h.repository.load
  h.repository.load = options => { assert.equal(h.starts.length, h.stops.length); return read(options) }
  await h.begin()
  assert.equal(h.reads.length, 1)
  assert.deepEqual(h.texts, [''])
  assert.equal(h.starts.length, 0)
  const props = h.commits.at(-1), tail = props.data.at(-1)
  assert.equal(props.data.length, 1000)
  assert.ok(props.data.slice(0, -1).every((m, index) => m === h.display.messages[index]))
  assert.equal(tail.status, 'streaming')
  assert.equal(tail.content, '')
  assert.equal(props.renderItem({ item: tail, index: 999 }).props.children.key, sampleId + '-1')
  assert.equal(props.renderItem({ item: props.data[0], index: 0 }).props.children.key, null)
  await h.commit()
  await h.play()
  assert.equal(h.commits.at(-1), props)
  assert.deepEqual(h.texts.map(text => text.length), Array.from({ length: 26 }, (_, i) => 40 * i))
  assert.equal(h.reads.length, 1)
  const reply = await h.finish()
  assert.equal(h.reads.length, 2)
  assert.equal(reply.scope, 'isolated-streaming-history-tail')
  assert.equal(reply.nativeQualified, false)
  assert.equal(reply.visibleIndex, 999)
  assert.equal(reply.firstIntermediateVisibleIndex, 999)
  assert.equal(reply.displayedMessages, 1000)
  assert.equal(reply.startupReference.uptimeMs, 95)
  assert.deepEqual(reply.usage, h.usage)
  assert.deepEqual(reply.androidObservation.workload, { streamEvents: 1000, usageRecords: 1000, historyMessages: 1000 })
  assert.doesNotMatch(JSON.stringify(reply), /Offline sample/)
  assert.equal(JSON.stringify(h.conversation), original)
  h.restored()
})

test('the history receipt waits for the throttled bubble and staged Text to catch up after the last batch', async t => {
  const h = await historyHost(t), layouts = []
  const mocks = {
    react: React, 'react/jsx-runtime': require('react/jsx-runtime'), 'react-native': { View: 'View' },
    'react-i18next': { useTranslation: () => ({}) },
    '@/hooks/useAppTheme': { useAppTheme: () => ({ colors: { ui: { message: {}, code: {}, semantic: { chrome: {} } } } }) },
    './theme-surfaces/ChatThemeSurfaces': { MessageContentThemeSurface: 'Surface' },
    '@/components/ui/isle/ThemeExpressionSurface': { ThemeExpressionSurface: 'Theme' },
    '@/components/ui/AppText': { Text({ children, onTextLayout }) {
      React.useLayoutEffect(() => {
        layouts.push(children)
        onTextLayout(layout(children))
      }, [children, onTextLayout])
      return null
    } },
  }
  const imports = name => mocks[name] ?? {}
  const bubble = vm.createContext({ exports: {}, require: imports,
    setTimeout: h.context.setTimeout, clearTimeout: h.context.clearTimeout })
  compile('../src/components/chat/MessageBubble.tsx').runInContext(bubble)
  const content = {}
  await h.begin()
  compile('../src/components/chat/MessageContent.tsx', instrumentQualificationStreamText).runInNewContext({
    exports: content, require: imports, __stage9StreamTextLayout: h.context.__stage9StreamTextLayout,
  })
  // Use the projected row's live store key. Only report text committed by React,
  // never the producer's (potentially much longer) latest buffer directly.
  function Tail({ conversationId, message }) {
    const text = React.useSyncExternalStore(h.store.subscribe,
      () => h.store.getState().streamingText.get(conversationId + ':' + message.id) ?? '')
    const frame = bubble.useThrottledStreamingText(text, message.status === 'streaming')
    return frame ? React.createElement(content.MessageContent, { content: frame, isStreaming: true }) : null
  }
  const root = createRoot(), list = h.commits.at(-1)
  t.after(async () => { await act(async () => root.unmount()) })
  const row = list.renderItem({ item: list.data.at(-1), index: list.data.length - 1 }).props.children
  await act(async () => root.render(React.createElement(Tail, row.props)))
  await act(async () => h.commit())
  for (let i = 1; i < 25; i++) await act(async () => h.frame())
  assert.equal(h.texts.at(-1).length, 1000)
  assert.ok(layouts.length > 0 && layouts.at(-1).length < 1000)
  assert.equal(h.frames.length, 0)
  for (let i = 0; i < 10 && !h.frames.length; i++) await act(async () => h.frame())
  assert.equal(layouts.at(-1), h.texts.at(-1))
  assert.equal(h.frames.length, 1)
  const reply = await h.finish()
  assert.ok(reply.firstIntermediateLayoutBatch < reply.batches)
  assert.equal(reply.renderedCodeUnits, 1000)
  assert.equal(reply.nativeQualified, false)
  h.restored()
})

test('a matching history count and tail cannot qualify stale or reordered list rows', async t => {
  const h = await historyHost(t)
  await h.begin()
  await h.commit()
  await h.play()
  await h.finish()
  h.restored()

  const rows = h.conversation.messages
  const stale = rows.slice(), reordered = rows.slice()
  stale[990] = { ...stale[990], content: '' }
  reordered[0] = rows[2]
  reordered[2] = rows[0]
  for (const messages of [stale, reordered]) {
    h.display.messages = messages
    await h.begin(/visible streaming tail/)
    await act(async () => {
      await h.commit()
      assert.equal(h.starts.length, 1)
      await h.result
    })
    h.restored()
  }

  h.display.messages = rows.slice()
  await h.begin()
  await h.commit()
  await h.play()
  assert.equal((await h.finish()).displayedMessages, 1000)
  h.restored()
})

for (const phase of ['first', 'later', 'final']) {
  test('reject an offscreen ' + phase + ' growing layout even when the tail returns before presentation', async t => {
    const h = await historyHost(t)
    await h.begin(/visible streaming tail/)
    await h.commit()
    await act(async () => {
      if (phase !== 'first') h.layout(h.texts.at(-1).slice(0, 20))
      if (phase === 'final') h.drain()
      // The cached row can lay out without a FlashList commit while scrolled away.
      h.range.endIndex--
      h.layout(h.texts.at(-1))
      h.range.endIndex++
      if (phase !== 'final') { h.drain(); h.layout(h.texts.at(-1)) }
      await flush()
      const frame = h.frames.shift()
      frame?.()
      await h.result
      assert.equal(frame, undefined)
    })
    h.restored()
  })
}

for (const fault of ['hidden', 'unmount', 'background', 'timeout', 'offscreen', 'history', 'usage']) {
  test('discard the history attempt and remove only its overlay: ' + fault, async t => {
    const h = await historyHost(t)
    await h.begin(/active Home|interrupted|timed out|visible streaming tail|fixture changed|fixture identity/)
    await h.commit()
    await assert.rejects(h.context.command('usage-fixture-inspect', {}), /stream measurement/)
    if (['history', 'usage', 'offscreen'].includes(fault)) {
      await h.play()
      if (fault === 'history') h.conversation.messages[0].content += '!'
      if (fault === 'usage') h.snapshot.records[0].id += '!'
      if (fault === 'offscreen') h.range.endIndex--
      await h.finish()
    } else await act(async () => {
      if (fault === 'hidden') h.render(false)
      if (fault === 'unmount') h.unmountRoot()
      if (fault === 'background') h.change('background')
      if (fault === 'timeout') h.tick(30000)
      await flush()
    })
    await h.result
    h.restored()
  })
}

test('late list commits and text layouts cannot start or finish the next attempt', async t => {
  const h = await historyHost(t)
  await h.begin(/timed out/)
  const oldCommit = h.commits.at(-1).onCommitLayoutEffect, oldLayout = h.context.__stage9StreamTextLayout
  await act(async () => { h.tick(30000); await h.result })
  h.restored()
  await h.begin()
  oldCommit()
  await flush()
  assert.equal(h.starts.length, 0)
  await h.commit()
  oldLayout(layout('wrong'))
  await h.play()
  assert.equal((await h.finish()).commandId, sampleId + '-2')
  h.restored()
})

test('a hidden Home, stale Usage or occupied tail cannot start native sampling', async t => {
  const h = await historyHost(t)
  await act(async () => h.render(false))
  await h.begin(/active Home/)
  await h.result
  await act(async () => h.render(true))
  await h.begin(/retained Usage/, { usage: { ...h.usage, seededAt: h.usage.seededAt + 1 } })
  await h.result
  for (const field of ['activeStreams', 'streamingText', 'streamingTraces', 'persistTimers']) {
    const occupied = h.store.getState()[field]
    occupied.set(h.key, 'reserved')
    await h.begin(/live streaming state/)
    await h.result
    assert.equal(occupied.get(h.key), 'reserved')
    occupied.delete(h.key)
  }
  assert.equal(h.starts.length, 0)
  h.restored()
})

test('a stream taking over the same tail between batches stops synthetic writes immediately', async t => {
  const h = await historyHost(t)
  await h.begin(/Stream lost its history tail/)
  await h.commit()
  const first = h.texts.at(-1)
  assert.equal(first.length, 40)
  // setStreaming reserves the key before the next owner produces any text.
  h.store.setState({ activeStreams: new Map([[h.key, true]]) })
  await act(async () => {
    h.tick(16)
    assert.equal(h.store.getState().streamingText.get(h.key), first)
    await h.result
  })
  h.clean()
  assert.equal(h.store.getState().activeStreams.get(h.key), true)
  assert.equal(h.store.getState().streamingText.get(h.key), first)
  assert.equal(h.commits.at(-1).data, h.display.messages)
})

for (const phase of ['presentation', 'final inspection']) {
  test('reject a tail takeover during ' + phase + ' without removing matching replacement text', async t => {
    const h = await historyHost(t)
    await h.begin(/Stream lost its history list/)
    await h.commit()
    await h.play()
    const text = h.texts.at(-1)
    const takeOver = () => h.store.setState(state => ({
      activeStreams: new Map([[h.key, true]]), streamingText: new Map(state.streamingText).set(h.key, text),
    }))
    if (phase === 'presentation') takeOver()
    else h.repository.load = async () => { takeOver(); return h.snapshot }
    await h.finish()
    h.clean()
    assert.equal(h.store.getState().streamingText.get(h.key), text)
    assert.equal(h.store.getState().streamingText.get('other'), 'preserve')
    assert.equal(h.store.getState().activeStreams.get(h.key), true)
    assert.equal(h.commits.at(-1).data, h.display.messages)
  })
}

test('wrong history text during the final fixture read invalidates the presented sample', async t => {
  const h = await historyHost(t)
  await h.begin(/Unexpected streaming text layout/)
  await h.commit()
  await h.play()
  h.repository.load = () => { h.layout('wrong'); return h.snapshot }
  await h.finish()
  h.restored()
})

for (const phase of ['presentation', 'final inspection']) {
  test('reject a shortened final history layout during ' + phase, async t => {
    const h = await historyHost(t)
    await h.begin(/Unexpected streaming text layout/)
    await h.commit()
    await h.play()
    const full = h.texts.at(-1)
    assert.equal(full.length, 1000)
    if (phase === 'presentation') h.layout(full.slice(0, 40))
    else h.repository.load = () => { h.layout(full.slice(0, -1)); return h.snapshot }
    await h.finish()
    h.restored()
  })
}

test('background during a pending preflight aborts the read and never mounts an overlay', async t => {
  const h = await historyHost(t)
  let signal, reply
  h.repository.load = options => { signal = options.signal; return new Promise(resolve => { reply = resolve }) }
  await h.begin(/interrupted/)
  h.change('background')
  await h.result
  assert.equal(signal.aborted, true)
  reply(h.snapshot)
  await flush()
  assert.deepEqual(h.texts, [])
  assert.equal(h.starts.length, 0)
  h.restored()
})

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
  h.layout(h.texts.at(-1)) // A repeated final layout while awaiting presentation is valid.
  h.frames.shift()()
  const reply = await result
  assert.equal(reply.intermediateLayouts, 2)
  assert.equal(reply.firstIntermediateLayoutBatch, 1)
  assert.equal(reply.androidObservation.workload.streamEvents, 1000)
  assert.deepEqual(Object.keys(reply.androidObservation.workload), ['streamEvents'])
  assert.equal(reply.nativeQualified, false)
  h.clean()
})

test('wrong text after the full layout invalidates a pending native presentation', async () => {
  const h = host(), rejected = assert.rejects(h.start(), /Unexpected streaming text layout/)
  await h.mount()
  h.layout(h.texts[0])
  h.drain()
  h.layout(h.texts.at(-1))
  await flush()
  assert.equal(h.frames.length, 1)
  h.layout('wrong')
  h.frames.shift()()
  await rejected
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
  assert.equal(result.hermesHeapEndpoints.missingPairs, 30)
  assert.equal(result.hermesHeapEndpoints.maxDelta, null)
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

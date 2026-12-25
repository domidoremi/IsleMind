import { act, renderHook } from '@testing-library/react-native'
import { AppState, Platform } from 'react-native'
import { assistantExecutionHost } from '@/bootstrap/assistantExecutionHostRuntime'
import { st } from '@/i18n/service'
import { createAssistantStreamProjectionPolicy } from '@/modules/assistant-runtime'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { abortAllStreams, setActiveStream } from '@/services/chatStreamLifecycle'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import { useAssistantExecutionVisibility } from './useAssistantExecutionVisibility'

jest.mock('@/bootstrap/assistantExecutionHostRuntime', () => ({
  assistantExecutionHost: { start: jest.fn(), setVisible: jest.fn(), stop: jest.fn() },
}))
jest.mock('@/store/chatStore', () => ({ useChatStore: require('zustand').create(() => ({
  transitionMessageLifecycle: jest.fn(), persistStreamingContentSnapshot: jest.fn(), setError: jest.fn(),
})) }))

const appState = jest.mocked(AppState.addEventListener)
const initialState = AppState.currentState
const host = jest.mocked(assistantExecutionHost)
const { persistStreamingContentSnapshot: persist, setError } = jest.mocked(useChatStore.getState())
const store = useChatStreamingStore.getState()
const remove = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers()
  jest.replaceProperty(Platform, 'OS', 'android')
  AppState.currentState = 'active'
  appState.mockReturnValue({ remove })
})

afterEach(() => {
  abortAllStreams()
  AppState.currentState = initialState
  jest.useRealTimers()
  jest.restoreAllMocks()
})

it('drains both projection layers before Android can pause a reply and preserves the prefix for a leased stream', async () => {
  await renderHook(() => useAssistantExecutionVisibility(true))
  const [, notify] = appState.mock.calls[0]
  const conversationId = 'chat:1', messageId = 'reply:1'
  const projection = createAssistantStreamProjectionPolicy({
    schedule(callback, delay) {
      const timer = setTimeout(callback, delay)
      return () => clearTimeout(timer)
    },
    appendContent: ({ text }) => store.appendContent(conversationId, messageId, text),
    upsertTrace: jest.fn(), clampTraceContent: text => text,
  }).start({ conversationId, responseMessageId: messageId })
  store.setStreaming(conversationId, messageId)
  setActiveStream(conversationId, { controller: new AbortController(), messageId, flush: projection.flush })
  projection.pushText('first')
  jest.advanceTimersByTime(100)
  projection.pushText(' tail')
  expect(store.getStreamingText(conversationId, messageId)).toBe('first')
  expect(persist).not.toHaveBeenCalled()
  await act(async () => { notify('inactive'); notify('background') })
  expect(persist.mock.calls).toEqual([[conversationId, messageId, 'first tail']])
  expect(persist.mock.invocationCallOrder[0]).toBeLessThan(host.setVisible.mock.invocationCallOrder[1])
  expect(useChatStreamingStore.getState().activeStreams.has('chat:1:reply:1')).toBe(true)
  projection.pushText(' continued')
  jest.advanceTimersByTime(420)
  expect(persist).toHaveBeenCalledTimes(1)
  jest.advanceTimersByTime(100)
  expect(persist).toHaveBeenLastCalledWith(conversationId, messageId, 'first tail continued')
  expect(persist).toHaveBeenCalledTimes(2)
  await act(async () => notify('active'))
  expect(host.setVisible.mock.calls).toEqual([[true], [false], [false], [true]])
})

it('isolates failed, aborted and replaced projections from other active replies', async () => {
  await renderHook(() => useAssistantExecutionVisibility(true))
  const [, notify] = appState.mock.calls[0]
  const messageId = 'reply'
  const stopped = new AbortController()
  stopped.abort()
  const flush = jest.fn()
  setActiveStream('aborted', { controller: stopped, messageId, flush })
  setActiveStream('error', { controller: new AbortController(), messageId, flush() { throw new Error('private') } })
  setActiveStream('changed', { controller: new AbortController(), messageId, flush() {
    setActiveStream('changed', { controller: new AbortController(), messageId })
    store.appendContent('changed', messageId, 'new owner')
  } })
  setActiveStream('plain', { controller: new AbortController(), messageId })
  store.appendContent('plain', messageId, 'plain reply')
  await act(async () => notify('background'))
  expect(flush).not.toHaveBeenCalled()
  expect(setError).toHaveBeenCalledWith(st('storage.sqliteSyncFailed', { message: st('error.unknownError') }))
  expect(persist.mock.calls).toEqual([['plain', messageId, 'plain reply']])
  expect(host.setVisible).toHaveBeenLastCalledWith(false)
  jest.advanceTimersByTime(420)
  expect(persist).toHaveBeenLastCalledWith('changed', messageId, 'new owner')
})

it('skips projections during restore and never checkpoints an old revision or handles late events after teardown', async () => {
  const screen = await renderHook(useAssistantExecutionVisibility, { initialProps: false })
  expect(host.start).not.toHaveBeenCalled()
  await screen.rerender(true)
  const [, notify] = appState.mock.calls[0]
  const flush = jest.fn()
  setActiveStream('chat', { controller: new AbortController(), messageId: 'reply', flush })
  store.appendContent('chat', 'reply', 'old text')
  await withConversationStoreRestore(async () => { await act(async () => notify('background')) })
  expect(flush).not.toHaveBeenCalled()
  await act(async () => { notify('active'); notify('background') })
  expect(flush).toHaveBeenCalledTimes(1)
  expect(persist).not.toHaveBeenCalled()
  await screen.unmount()
  expect(remove).toHaveBeenCalledTimes(1)
  expect(host.stop).toHaveBeenCalledTimes(1)
  notify('active')
  notify('background')
  expect(host.setVisible).toHaveBeenCalledTimes(4)
  expect(flush).toHaveBeenCalledTimes(1)
})

it('leaves iOS execution ownership unchanged', async () => {
  jest.replaceProperty(Platform, 'OS', 'ios')
  await renderHook(() => useAssistantExecutionVisibility(true))
  expect(appState).not.toHaveBeenCalled()
  expect(host.start).not.toHaveBeenCalled()
})

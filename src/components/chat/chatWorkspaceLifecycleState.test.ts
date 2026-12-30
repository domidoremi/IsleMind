import { act, renderHook } from '@testing-library/react-native'
import { AppState, BackHandler, Keyboard, Platform } from 'react-native'

import { st } from '@/i18n/service'
import { recoverStaleConversationMessages } from '@/presentation/features/conversations/conversationControlCommand'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'

import { useChatWorkspaceConversationRecovery, useChatWorkspaceOverlayNavigation } from './chatWorkspaceLifecycleState'

jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({ recoverStaleConversationMessages: jest.fn() }))
jest.mock('@/store/chatStore', () => ({ useChatStore: require('zustand').create(() => ({ setError: jest.fn() })) }))
jest.mock('./chatStreamingIntentActions', () => ({ cancelStreamingIntentDraft: jest.fn() }))

const options = { active: true, conversationId: 'first', onConversationActivated: jest.fn() }
const recover = jest.mocked(recoverStaleConversationMessages)
const appState = jest.mocked(AppState.addEventListener)
const { setError } = useChatStore.getState()

beforeEach(() => {
  jest.clearAllMocks()
  useChatStore.setState({ currentId: options.conversationId })
  recover.mockResolvedValue(undefined)
})

afterEach(() => jest.restoreAllMocks())

it('locks pager gestures during search and handles Android back before leaving the conversation', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined)
  const listener = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const close = jest.fn(), navigate = jest.fn(), setPagerGestureLocked = jest.fn()
  const props = { active: true, keyboardVisible: true, composerPanel: null, intentDraft: null, showOptions: false,
    workspaceReviewOpen: false, onCloseWorkspaceReview: jest.fn(), setShowOptions: jest.fn(), setComposerPanel: jest.fn(),
    setIntentDraft: jest.fn(), onCloseMessageSearch: close, onUnhandledAndroidBack: navigate, setPagerGestureLocked }
  const { result, rerender } = await renderHook(useChatWorkspaceOverlayNavigation, { initialProps: props })
  const back = () => act(() => { expect(listener.mock.calls.at(-1)![1]({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(true) })
  await back()
  expect(dismiss).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
  await rerender({ ...props, keyboardVisible: false })
  expect(result.current.overlayLocked).toBe(true)
  expect(setPagerGestureLocked).toHaveBeenLastCalledWith(true)
  await back()
  expect(close).toHaveBeenCalledTimes(1)
  expect(navigate).not.toHaveBeenCalled()
  await rerender({ ...props, keyboardVisible: false, onCloseMessageSearch: undefined })
  expect(setPagerGestureLocked).toHaveBeenLastCalledWith(false)
  await back()
  expect(navigate).toHaveBeenCalledTimes(1)
})

async function resume() {
  const [, notify] = appState.mock.calls[appState.mock.calls.length - 1]
  await act(async () => {
    notify('background')
    notify('active')
    notify('active')
  })
}

it.each(['android', 'ios'] as const)('reports only the latest recovery failure when %s resumes repeatedly', async os => {
  jest.replaceProperty(Platform, 'OS', os)
  const activation = Promise.withResolvers<void>()
  const firstResume = Promise.withResolvers<void>()
  recover.mockReturnValueOnce(activation.promise).mockReturnValueOnce(firstResume.promise).mockRejectedValueOnce(new Error('latest'))
  await renderHook(useChatWorkspaceConversationRecovery, { initialProps: options })
  await resume()
  await resume()
  expect(recover.mock.calls).toEqual([['first'], ['first'], ['first']])
  expect(options.onConversationActivated).toHaveBeenCalledTimes(1)
  expect(setError).toHaveBeenCalledWith(st('storage.sqliteRestoreFailed', { message: 'latest' }))
  await act(async () => {
    firstResume.reject(new Error('previous resume'))
    activation.reject(new Error('activation'))
  })
  expect(setError).toHaveBeenCalledTimes(1)
})

it.each(['selection change', 'switch back', 'deactivation', 'unmount'] as const)(
  'ignores a late recovery failure after %s', async exit => {
    const pending = Promise.withResolvers<void>()
    const remove = jest.fn()
    appState.mockReturnValueOnce({ remove })
    recover.mockReturnValueOnce(pending.promise)
    const screen = await renderHook(useChatWorkspaceConversationRecovery, { initialProps: options })
    if (exit === 'selection change') useChatStore.setState({ currentId: 'second' })
    if (exit === 'switch back') {
      useChatStore.setState({ currentId: 'second' })
      await screen.rerender({ ...options, conversationId: 'second' })
      useChatStore.setState({ currentId: 'first' })
      recover.mockRejectedValueOnce(new Error('current'))
      await screen.rerender(options)
      expect(setError).toHaveBeenCalledWith(st('storage.sqliteRestoreFailed', { message: 'current' }))
    }
    if (exit === 'deactivation') await screen.rerender({ ...options, active: false })
    if (exit === 'unmount') await screen.unmount()
    if (exit !== 'selection change') expect(remove).toHaveBeenCalledTimes(1)
    await act(async () => pending.reject(new Error('previous activation')))
    expect(setError).toHaveBeenCalledTimes(exit === 'switch back' ? 1 : 0)
  },
)

it('ignores pre-restore failures and reports new failures for the same conversation ID', async () => {
  const pending = Promise.withResolvers<void>()
  recover.mockReturnValueOnce(pending.promise)
  await renderHook(useChatWorkspaceConversationRecovery, { initialProps: options })
  await withConversationStoreRestore(async () => undefined)
  await act(async () => pending.reject(new Error('before restore')))
  expect(setError).not.toHaveBeenCalled()
  recover.mockRejectedValueOnce(new Error('after restore'))
  await resume()
  expect(setError).toHaveBeenCalledTimes(1)
  expect(setError).toHaveBeenCalledWith(st('storage.sqliteRestoreFailed', { message: 'after restore' }))
})

import { act, renderHook } from '@testing-library/react-native'
import { AppState, Platform } from 'react-native'

import { st } from '@/i18n/service'
import { recoverStaleConversationMessages } from '@/presentation/features/conversations/conversationControlCommand'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'

import { useChatWorkspaceConversationRecovery } from './chatWorkspaceLifecycleState'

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

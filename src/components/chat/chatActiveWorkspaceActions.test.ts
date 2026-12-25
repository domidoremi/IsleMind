import { act, renderHook } from '@testing-library/react-native'
import { isSupersededConversationStop } from '@/presentation/features/conversations/conversationControlController'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import { confirmActionForMessage, deleteChatMessageWithConfirmation, repairAgentEvidenceDraft } from './chatMessageBubbleActions'
import { confirmConversationModelSwitch } from './chatModelActions'
import type { Conversation, Message } from '@/types/chatContracts'

const mockStop = jest.fn()
const mockError = jest.fn()
const mockChat = { currentId: 'conversation', setError: mockError, conversations: [] as Pick<Conversation, 'id' | 'commandRefs'>[] }
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({
  stopConversationMessage: (...args: unknown[]) => mockStop(...args),
}))
jest.mock('@/presentation/features/conversations/conversationControlController', () => ({
  isSupersededConversationStop: jest.fn(() => false),
}))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => mockChat } }))
jest.mock('./chatModelActions', () => ({ confirmConversationModelSwitch: jest.fn() }))
jest.mock('./chatMessageBubbleActions', () => ({ confirmActionForMessage: jest.fn(), deleteChatMessageWithConfirmation: jest.fn(), repairAgentEvidenceDraft: jest.fn() }))

beforeEach(() => {
  jest.clearAllMocks()
  mockChat.currentId = 'conversation'
  mockChat.conversations = []
})

function workspaceOptions(): Parameters<typeof useChatActiveWorkspaceActions>[0] {
  return {
    active: true, activeConversation: { id: 'conversation', title: 'Fixture', providerId: 'fixture', model: 'fixture',
      systemPrompt: '', temperature: 0, maxTokens: 128, generationParameterOverrides: {}, messages: [], createdAt: 1, updatedAt: 1 },
    removeMessage: jest.fn(), dialog: {} as Parameters<typeof useChatActiveWorkspaceActions>[0]['dialog'], modelAccessSettings: {},
    onApplyStarter: jest.fn(), setShowOptions: jest.fn(), switchConversationModel: jest.fn(), updateConversation: jest.fn(),
    t: ((key: string) => key) as Parameters<typeof useChatActiveWorkspaceActions>[0]['t'],
  }
}

it('keeps only the latest twelve @ identities, including repeat choices before the next render', async () => {
  const options = workspaceOptions()
  mockChat.conversations = [options.activeConversation]
  options.updateConversation = jest.fn((id: string, updates: Partial<Conversation>) => {
    mockChat.conversations = [{ id, ...updates }]
  })
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const remember = view.result.current.rememberCommandReference
  const memory = { id: '11', type: 'memory' as const, label: 'Excerpt', value: 'Full text', metadata: { status: 'active' } }
  for (let i = 0; i < 12; i++) remember({ ...memory, id: String(i) })
  remember({ ...memory, type: 'knowledge' })
  remember(memory)
  remember(memory)
  expect(mockChat.conversations[0].commandRefs).toEqual([
    { type: 'memory', id: '11' }, { type: 'knowledge', id: '11' },
    ...Array.from({ length: 10 }, (_, i) => ({ id: String(10 - i), type: 'memory' })),
  ])
  expect(options.updateConversation).toHaveBeenCalledTimes(14)
})

it('does not remember a reference from a deselected or restored workspace', async () => {
  const options = workspaceOptions()
  mockChat.conversations = [options.activeConversation]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const remember = view.result.current.rememberCommandReference
  const reference = { id: 'doc', type: 'knowledge' as const, label: 'Notes', value: 'doc' }
  mockChat.currentId = 'other'
  remember(reference)
  mockChat.currentId = 'conversation'
  await act(() => withConversationStoreRestore(async () => undefined))
  remember(reference)
  expect(options.updateConversation).not.toHaveBeenCalled()
  view.result.current.rememberCommandReference(reference)
  expect(options.updateConversation).toHaveBeenCalledTimes(1)
})

it.each(['covered', 'changed conversation', 'unmounted'] as const)(
  'retires single-message deletion and evidence repair when the workspace is %s', async navigation => {
    const options = workspaceOptions()
    const view = await renderHook((props: typeof options) => useChatActiveWorkspaceActions(props), { initialProps: options })
    const message = { id: 'message' } as Message
    try {
      const oldDelete = view.result.current.deleteMessage
      const oldRepair = view.result.current.repairAgentEvidenceFromMessage
      oldDelete(message)
      const initial = jest.mocked(deleteChatMessageWithConfirmation).mock.calls[0][0]
      expect(initial).toEqual(expect.objectContaining({ conversationId: 'conversation', message, removeMessage: options.removeMessage, signal: expect.any(AbortSignal) }))
      expect(initial.signal?.aborted).toBe(false)
      if (navigation === 'unmounted') await view.unmount()
      else await view.rerender({ ...options, active: navigation !== 'covered',
        activeConversation: { ...options.activeConversation, id: navigation === 'changed conversation' ? 'other' : 'conversation' } })
      expect(initial.signal?.aborted).toBe(true)
      oldDelete(message)
      oldRepair(message)
      expect(repairAgentEvidenceDraft).not.toHaveBeenCalled()
      expect(deleteChatMessageWithConfirmation).toHaveBeenCalledTimes(1)
      if (navigation === 'unmounted') return
      if (navigation === 'covered') {
        view.result.current.deleteMessage(message)
        view.result.current.repairAgentEvidenceFromMessage(message)
        expect(deleteChatMessageWithConfirmation).toHaveBeenCalledTimes(1)
      }
      await view.rerender(options)
      oldDelete(message)
      oldRepair(message)
      expect(repairAgentEvidenceDraft).not.toHaveBeenCalled()
      view.result.current.repairAgentEvidenceFromMessage(message)
      expect(repairAgentEvidenceDraft).toHaveBeenCalledTimes(1)
      expect(repairAgentEvidenceDraft).toHaveBeenCalledWith(expect.objectContaining({ message, onApplyStarter: options.onApplyStarter }))
      expect(deleteChatMessageWithConfirmation).toHaveBeenCalledTimes(1)
      view.result.current.deleteMessage(message)
      const current = jest.mocked(deleteChatMessageWithConfirmation).mock.calls[1][0]
      expect(current.signal?.aborted).toBe(false)
      expect(current.signal).not.toBe(initial.signal)
    } finally { await view.unmount() }
  },
)

it('does not draft evidence for a conversation that lost selection before the view switched', async () => {
  const options = { activeConversation: { id: 'conversation' } } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  mockChat.currentId = 'other'
  view.result.current.repairAgentEvidenceFromMessage({ id: 'message' } as Message)
  expect(repairAgentEvidenceDraft).not.toHaveBeenCalled()
})

it('does not start single-message deletion from an initially inactive workspace', async () => {
  const options = { active: false, activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  try {
    view.result.current.deleteMessage({ id: 'message' } as Message)
    expect(deleteChatMessageWithConfirmation).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each([true, false])('returns the actual model-selection outcome to callers (%s)', async success => {
  jest.mocked(confirmConversationModelSwitch).mockReturnValue(success)
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  expect(view.result.current.confirmSwitchModel({ id: 'next' } as never, 'model')).toBe(success)
})

it.each([true, false])('acknowledges asynchronous Stop only after persistence settles (%s)', async success => {
  let finish!: () => void
  let fail!: (error: Error) => void
  mockStop.mockReturnValue(new Promise<void>((resolve, reject) => { finish = resolve; fail = reject }))
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  let settled = false
  const stopped = view.result.current.safeStopMessage('conversation').then(value => { settled = true; return value })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(mockStop).toHaveBeenCalledWith('conversation')
  if (success) finish()
  else fail(new Error('durable cancellation failed'))
  await expect(stopped).resolves.toBe(success)
  if (success) expect(mockError).not.toHaveBeenCalled()
  else expect(mockError).toHaveBeenCalledWith('chat.stopFailedMessage', {
    conversationId: 'conversation', restoreRevision: expect.any(Number),
  })
})

it('blocks dependent actions without reporting a superseded Stop as a current failure', async () => {
  const pending = Promise.withResolvers<void>()
  mockStop.mockReturnValueOnce(pending.promise)
  jest.mocked(isSupersededConversationStop).mockImplementationOnce(operation => operation === pending.promise)
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const onSuperseded = jest.fn()
  const stopped = view.result.current.safeStopMessage('conversation', onSuperseded)
  pending.reject(new Error('Late lookup failure'))
  await expect(stopped).resolves.toBe(false)
  expect(onSuperseded).toHaveBeenCalledTimes(1)
  expect(mockError).not.toHaveBeenCalled()
})

it.each(['switched', 'restored', 'unmounted'] as const)('ignores a late Stop failure after the workspace is %s', async change => {
  let reject!: (error: Error) => void
  mockStop.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail }))
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const stop = view.result.current.safeStopMessage
  const stopped = stop('conversation')
  if (change === 'switched') mockChat.currentId = 'other'
  if (change === 'restored') await act(() => withConversationStoreRestore(async () => undefined))
  if (change === 'unmounted') await view.unmount()
  reject(new Error('Previous Stop failed'))
  await expect(stopped).resolves.toBe(false)
  expect(mockError).not.toHaveBeenCalled()
  if (change === 'unmounted') {
    await expect(stop('conversation')).resolves.toBe(false)
    expect(mockStop).toHaveBeenCalledTimes(1)
  }
})

it('retires old message callbacks before restore work and permits a new review on the same route', async () => {
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const message = { id: 'response' } as Message
  const previous = view.result.current
  const signal = previous.getMessageActionSignal()
  try {
    expect(signal.aborted).toBe(false)
    await act(() => withConversationStoreRestore(async () => {
      expect(signal.aborted).toBe(true)
      previous.confirmActionFromMessage(message)
      previous.repairAgentEvidenceFromMessage(message)
      previous.deleteMessage(message)
    }))
    previous.deleteMessage(message)
    previous.confirmActionFromMessage(message)
    previous.repairAgentEvidenceFromMessage(message)
    expect(repairAgentEvidenceDraft).not.toHaveBeenCalled()
    expect(deleteChatMessageWithConfirmation).not.toHaveBeenCalled()
    expect(confirmActionForMessage).not.toHaveBeenCalled()
    const current = view.result.current
    expect(current.getMessageActionSignal().aborted).toBe(false)
    current.confirmActionFromMessage(message)
    current.repairAgentEvidenceFromMessage(message)
    expect(repairAgentEvidenceDraft).toHaveBeenCalledTimes(1)
    expect(confirmActionForMessage).toHaveBeenCalledWith(expect.objectContaining({ signal: current.getMessageActionSignal() }))
  } finally { await view.unmount() }
})

it('binds pending-action dialogs to the active conversation and aborts the old lifetime on navigation', async () => {
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook((props: typeof options) => useChatActiveWorkspaceActions(props), { initialProps: options })
  const message = { id: 'response' } as Message
  const previous = view.result.current.confirmActionFromMessage
  previous(message)
  const first = jest.mocked(confirmActionForMessage).mock.calls[0][0]
  expect(first.signal).toBeInstanceOf(AbortSignal)
  expect(first.signal?.aborted).toBe(false)
  await view.rerender({ ...options, activeConversation: { ...options.activeConversation, id: 'next-conversation' } })
  expect(first.signal?.aborted).toBe(true)
  previous(message)
  expect(confirmActionForMessage).toHaveBeenCalledTimes(1)
  view.result.current.confirmActionFromMessage(message)
  const next = jest.mocked(confirmActionForMessage).mock.calls[1][0]
  expect(next.conversationId).toBe('next-conversation')
  expect(next.signal?.aborted).toBe(false)
  await view.unmount()
  expect(next.signal?.aborted).toBe(true)
})

it('does not invoke a saved confirmation callback after unmount', async () => {
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const callback = view.result.current.confirmActionFromMessage
  await view.unmount()
  callback({ id: 'response' } as Message)
  expect(confirmActionForMessage).not.toHaveBeenCalled()
})

it('rejects a saved model-selection callback after unmount', async () => {
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  const callback = view.result.current.confirmSwitchModel
  await view.unmount()
  expect(callback({ id: 'next' } as never, 'model')).toBe(false)
  expect(confirmConversationModelSwitch).not.toHaveBeenCalled()
})

it('does not revive an old callback when navigating back to the same conversation', async () => {
  const options = { activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook((props: typeof options) => useChatActiveWorkspaceActions(props), { initialProps: options })
  const oldCallback = view.result.current.confirmActionFromMessage
  await view.rerender({ ...options, activeConversation: { ...options.activeConversation, id: 'other' } })
  await view.rerender(options)
  oldCallback({ id: 'old-response' } as Message)
  expect(confirmActionForMessage).not.toHaveBeenCalled()
  view.result.current.confirmActionFromMessage({ id: 'current-response' } as Message)
  expect(confirmActionForMessage).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('retires a covered route confirmation without reviving saved callbacks on return', async () => {
  jest.mocked(confirmConversationModelSwitch).mockReturnValue(true)
  const options = { active: true, activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook((props: typeof options) => useChatActiveWorkspaceActions(props), { initialProps: options })
  try {
    const oldConfirm = view.result.current.confirmActionFromMessage
    const oldSwitch = view.result.current.confirmSwitchModel
    const message = { id: 'response' } as Message
    oldConfirm(message)
    const first = jest.mocked(confirmActionForMessage).mock.calls[0][0]
    await view.rerender({ ...options, active: false })
    expect(first.signal?.aborted).toBe(true)
    oldConfirm(message)
    view.result.current.confirmActionFromMessage(message)
    expect(oldSwitch({ id: 'next' } as never, 'model')).toBe(false)
    expect(view.result.current.confirmSwitchModel({ id: 'next' } as never, 'model')).toBe(false)
    expect(confirmActionForMessage).toHaveBeenCalledTimes(1)
    expect(confirmConversationModelSwitch).not.toHaveBeenCalled()
    await view.rerender(options)
    oldConfirm(message)
    expect(oldSwitch({ id: 'next' } as never, 'model')).toBe(false)
    expect(confirmActionForMessage).toHaveBeenCalledTimes(1)
    view.result.current.confirmActionFromMessage(message)
    expect(view.result.current.confirmSwitchModel({ id: 'next' } as never, 'model')).toBe(true)
    const current = jest.mocked(confirmActionForMessage).mock.calls[1][0]
    expect(current.signal?.aborted).toBe(false)
    expect(current.signal).not.toBe(first.signal)
  } finally {
    await view.unmount()
  }
})

it('does not start a confirmation or model switch from an initially inactive route', async () => {
  const options = { active: false, activeConversation: { id: 'conversation' }, t: (key: string) => key } as Parameters<typeof useChatActiveWorkspaceActions>[0]
  const view = await renderHook(() => useChatActiveWorkspaceActions(options))
  try {
    view.result.current.confirmActionFromMessage({ id: 'response' } as Message)
    expect(view.result.current.confirmSwitchModel({ id: 'next' } as never, 'model')).toBe(false)
    expect(confirmActionForMessage).not.toHaveBeenCalled()
    expect(confirmConversationModelSwitch).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
  }
})

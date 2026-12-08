import { act, renderHook } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import type { Conversation, Message } from '@/types/chatContracts'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import {
  bindConversationStorePersistence,
  loadConversationRecord,
  releaseConversationStorePersistence,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { lockConversation } from '@/services/conversationLock'
import { useChatStore } from '@/store/chatStore'
import { useChatMessageSelectionController } from './chatMessageSelectionState'

const mockEdit = jest.fn()
const mockUser = { id: 'user', role: 'user' as const, content: 'Draft', timestamp: 1, status: 'done' as const }
const mockConversation = { id: 'conversation', messages: [mockUser] } as Conversation
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({ cancelAllConversationAssistantDetachedWork: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('expo-linking', () => ({ createURL: () => 'islemind://chat' }))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({ makeDirectoryAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn() }))
jest.mock('./chatMessageDraftActions', () => ({
  ...jest.requireActual('./chatMessageDraftActions'),
  editUserChatMessageDraft: (...args: unknown[]) => mockEdit(...args),
}))

beforeEach(() => {
  jest.clearAllMocks()
  useChatStore.setState({ conversations: [mockConversation], draftConversationIds: new Set(), currentId: mockConversation.id })
})

it.each(['user', 'assistant'] as const)('inserts a well-formed long %s quote without changing the saved transcript', async role => {
  const prefix = '中'.repeat(5999)
  const body = `${prefix}\u{1F30A}tail`
  const message: Message = { ...mockUser, role, content: body, responseText: role === 'assistant' ? body : undefined }
  const conversation = { ...mockConversation, messages: [message] }
  const original = JSON.stringify(conversation)
  useChatStore.setState({ conversations: [conversation] })
  const onApplyStarter = jest.fn(), updateConversation = jest.fn(), safeStopMessage = jest.fn()
  const setActiveActionMessageId = jest.fn(), toast = jest.fn()
  const options = { conversation, onApplyStarter, updateConversation, safeStopMessage, setActiveActionMessageId,
    dialog: { toast }, t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(message))
    expect(view.result.current.selectedMessages).toEqual([message])
    await act(() => view.result.current.quoteMessage(message))
    expect(onApplyStarter).toHaveBeenCalledTimes(1)
    const [draft, attachments, restoreIfEmpty] = onApplyStarter.mock.calls[0]
    const expected = `messageBubble.quoteDraftHeader\n> ${prefix}\n> \n> …\n\n`
    expect({ matches: draft === expected, length: draft.length, tail: draft.slice(-18), attachments, restoreIfEmpty })
      .toEqual({ matches: true, length: expected.length, tail: expected.slice(-18), attachments: undefined, restoreIfEmpty: false })
    expect(view.result.current.multiSelectActive).toBe(false)
    expect(view.result.current.selectedMessages).toEqual([])
    expect(setActiveActionMessageId).toHaveBeenLastCalledWith(null)
    expect(toast).toHaveBeenCalledWith({ title: 'messageBubble.quoteInserted', tone: 'mint' })
    expect(updateConversation).not.toHaveBeenCalled()
    expect(safeStopMessage).not.toHaveBeenCalled()
    expect(JSON.stringify(conversation)).toBe(original)
    expect(JSON.stringify(useChatStore.getState().conversations[0])).toBe(original)
  } finally { await view.unmount() }
})

it.each(['success', 'failure', 'unmounted', 'restored'] as const)('does not trim history before Stop or after an abandoned edit (%s)', async outcome => {
  let finish!: (success: boolean) => void
  const stopping = new Promise<boolean>(resolve => { finish = resolve })
  const options = {
    conversation: mockConversation, safeStopMessage: jest.fn(() => stopping),
    setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(),
    dialog: { toast: jest.fn() }, onApplyStarter: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook(() => useChatMessageSelectionController(options))
  const editing = view.result.current.editUserMessage(mockUser)
  await Promise.resolve()
  expect(mockEdit).not.toHaveBeenCalled()
  if (outcome === 'unmounted') await view.unmount()
  if (outcome === 'restored') {
    await withConversationStoreRestore(async () => {
      useChatStore.setState({ conversations: [{ ...mockConversation, messages: [{ ...mockUser, content: 'Restored text' }] }] })
    })
  }
  await act(async () => { finish(outcome !== 'failure'); await editing })
  expect(mockEdit).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0)
  if (outcome === 'success') expect(mockEdit).toHaveBeenCalledWith(expect.objectContaining({ conversation: mockConversation, message: mockUser }))
})

it.each([false, true])('uses the transcript at invocation for a retained edit while protecting later arrivals (new arrival during Stop: %s)', async newArrival => {
  jest.useFakeTimers()
  const reply: Message = { id: 'reply', role: 'assistant', content: 'Initial answer', timestamp: 2, status: 'done' }
  const initial = { ...mockConversation, messages: [mockUser, reply] }
  const latest = { ...initial, messages: [mockUser, { ...reply, content: 'Updated answer' },
    { ...mockUser, id: 'follow-up', content: 'New follow-up', timestamp: 3 }] }
  const original = JSON.stringify({ initial, latest })
  useChatStore.setState({ conversations: [initial] })
  let finishStop!: (success: boolean) => void
  const stopping = new Promise<boolean>(resolve => { finishStop = resolve })
  const safeStopMessage = jest.fn(() => stopping), onApplyStarter = jest.fn(), updateConversation = jest.fn()
  const options = { conversation: initial, safeStopMessage, onApplyStarter, updateConversation,
    dialog: { toast: jest.fn() }, setActiveActionMessageId: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
  mockEdit.mockImplementation(editUserChatMessageDraft)
  const view = await renderHook((conversation: Conversation) => useChatMessageSelectionController({ ...options, conversation }), { initialProps: initial })
  let editing: Promise<void> | undefined
  try {
    const retainedEdit = view.result.current.editUserMessage
    await act(() => useChatStore.setState({ conversations: [latest] }))
    await view.rerender(latest)
    await act(() => { editing = retainedEdit(mockUser) })
    expect(safeStopMessage).toHaveBeenCalledTimes(1)
    expect(mockEdit).not.toHaveBeenCalled()
    if (newArrival) {
      const arriving = { ...latest, messages: [...latest.messages, { ...reply, id: 'new-arrival', content: 'Arrived during Stop', timestamp: 4 }] }
      await act(() => useChatStore.setState({ conversations: [arriving] }))
      await view.rerender(arriving)
    }
    await act(async () => { finishStop(true); await editing })
    await act(() => jest.runOnlyPendingTimers())
    expect(onApplyStarter).toHaveBeenCalledTimes(newArrival ? 0 : 1)
    expect(updateConversation).toHaveBeenCalledTimes(newArrival ? 0 : 1)
    if (!newArrival) {
      expect(onApplyStarter).toHaveBeenCalledWith(mockUser.content, undefined, false)
      expect(updateConversation).toHaveBeenCalledWith(initial.id, expect.objectContaining({ messages: [] }))
    }
    expect(view.result.current.rewindingMessageIds.size).toBe(0)
    expect(JSON.stringify({ initial, latest })).toBe(original)
  } finally {
    finishStop(false)
    await editing
    await view.unmount()
    mockEdit.mockReset()
    jest.useRealTimers()
  }
})

it.each([false, true])('settles the rewind animation without committing an outdated edit (restore: %s)', async restored => {
  jest.useFakeTimers()
  try {
    const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
    mockEdit.mockImplementationOnce(editUserChatMessageDraft)
    const dialog = { toast: jest.fn() }
    const onApplyStarter = jest.fn()
    const updateConversation = jest.fn()
    const options = {
      conversation: mockConversation, safeStopMessage: async () => true,
      setActiveActionMessageId: jest.fn(), updateConversation, dialog, onApplyStarter, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const view = await renderHook(() => useChatMessageSelectionController(options))
    await act(() => view.result.current.editUserMessage(mockUser))
    expect(view.result.current.rewindingMessageIds).toEqual(new Set([mockUser.id]))

    if (restored) await withConversationStoreRestore(async () => undefined)
    await act(() => jest.runOnlyPendingTimers())

    expect(view.result.current.rewindingMessageIds.size).toBe(0)
    if (restored) {
      expect(updateConversation).not.toHaveBeenCalled()
      expect(onApplyStarter).not.toHaveBeenCalled()
      expect(dialog.toast).not.toHaveBeenCalled()
    } else {
      expect(updateConversation).toHaveBeenCalledWith(mockConversation.id, { messages: [] })
      expect(onApplyStarter).toHaveBeenCalledWith(mockUser.content, undefined, false)
      expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.editInserted', tone: 'mint' })
    }
  } finally {
    jest.useRealTimers()
  }
})

it.each(['deleted earlier', 'updated earlier', 'deleted target', 'updated target', 'new send', 'pending send', 'locked'] as const)(
  'preserves newer transcript changes during the rewind animation (%s)', async outcome => {
    const first: Message = { ...mockUser, id: 'first', content: 'Earlier question' }
    const earlier: Message = { ...mockUser, id: 'earlier', role: 'assistant', content: 'Earlier answer' }
    const reply: Message = { ...mockUser, id: 'reply', role: 'assistant', content: 'Reply to the edited turn' }
    const followUp: Message = { ...mockUser, id: 'follow-up', content: 'New question' }
    const conversation: Conversation = {
      ...mockConversation, title: 'Synthetic conversation', createdAt: 1, updatedAt: 2,
      messages: [first, earlier, mockUser, reply],
    }
    useChatStore.setState({ conversations: [conversation] })
    let stored = conversation
    const saveRecord = jest.fn(async (record: Conversation) => { stored = record })
    const persistence: ConversationStorePersistencePort = {
      loadHistoryPage: async () => ({ rows: [], hasMore: false }), loadRecord: async () => stored,
      saveRecord, deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => conversation.id, writeActiveSelection: jest.fn(),
    }
    const dialog = { toast: jest.fn() }
    const onApplyStarter = jest.fn()
    const store = useChatStore.getState()
    const options = {
      conversation, safeStopMessage: async () => true, dialog, onApplyStarter,
      setActiveActionMessageId: jest.fn(), updateConversation: store.updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    let unlock: (() => void) | undefined
    let finishWrite: (() => void) | undefined
    let sending: Promise<Conversation> | undefined

    jest.useFakeTimers()
    bindConversationStorePersistence(persistence)
    try {
      const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
      mockEdit.mockImplementationOnce(editUserChatMessageDraft)
      const view = await renderHook(() => useChatMessageSelectionController(options))
      await act(() => view.result.current.editUserMessage(mockUser))
      expect(view.result.current.rewindingMessageIds).toEqual(new Set(['user', 'reply']))
      expect(saveRecord).not.toHaveBeenCalled()

      let expectedHistory: Message[]
      switch (outcome) {
        case 'deleted earlier':
          store.removeMessages(conversation.id, new Set([earlier.id]))
          expectedHistory = [first]
          break
        case 'updated earlier': {
          const changed = { ...earlier, content: 'Updated earlier answer' }
          store.updateMessage(conversation.id, earlier.id, { content: changed.content })
          expectedHistory = [first, changed]
          break
        }
        case 'deleted target':
          store.removeMessages(conversation.id, new Set([mockUser.id]))
          expectedHistory = [first, earlier, reply]
          break
        case 'updated target': {
          const changed = { ...mockUser, content: 'A different draft' }
          store.updateMessage(conversation.id, mockUser.id, { content: changed.content })
          expectedHistory = [first, earlier, changed, reply]
          break
        }
        case 'new send':
          await store.commitUserMessage(conversation.id, followUp)
          expectedHistory = [first, earlier, mockUser, reply, followUp]
          break
        case 'pending send': {
          const waiting = new Promise<void>(resolve => { finishWrite = resolve })
          saveRecord.mockImplementationOnce(async record => { await waiting; stored = record })
          sending = store.commitUserMessage(conversation.id, followUp)
          expect(useChatStore.getState().conversations[0]?.messages).not.toContainEqual(followUp)
          expectedHistory = [first, earlier, mockUser, reply, followUp]
          break
        }
        case 'locked':
          unlock = lockConversation(conversation.id)
          expectedHistory = conversation.messages
          break
      }

      await act(() => jest.runOnlyPendingTimers())
      finishWrite?.()
      await sending

      const rows = (messages?: Message[]) => messages?.map(({ id, content }) => [id, content])
      expect(view.result.current.rewindingMessageIds.size).toBe(0)
      expect(rows(useChatStore.getState().conversations[0]?.messages)).toEqual(rows(expectedHistory))
      expect(rows((await loadConversationRecord(conversation.id))?.messages)).toEqual(rows(expectedHistory))
      if (outcome === 'deleted earlier' || outcome === 'updated earlier') {
        expect(onApplyStarter).toHaveBeenCalledWith(mockUser.content, undefined, false)
        expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.editInserted', tone: 'mint' })
      } else {
        expect(onApplyStarter).not.toHaveBeenCalled()
        expect(dialog.toast).not.toHaveBeenCalled()
      }
    } finally {
      finishWrite?.()
      await sending
      unlock?.()
      releaseConversationStorePersistence(persistence)
      jest.useRealTimers()
    }
  },
)

it.each(['confirm', 'cancel', 'locked'] as const)('preserves live reply updates during multi-select deletion (%s)', async outcome => {
  const reply: Message = { id: 'reply', role: 'assistant', content: 'Partial reply', timestamp: 2, status: 'streaming' }
  const conversation = {
    ...mockConversation, title: 'Synthetic conversation', providerId: 'synthetic', model: 'synthetic',
    messages: [mockUser, reply], createdAt: 1, updatedAt: 2,
  }
  useChatStore.setState({ conversations: [conversation] })
  let stored: Conversation = conversation
  const saveRecord = jest.fn(async (record: Conversation) => { stored = record })
  const persistence: ConversationStorePersistencePort = {
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), loadRecord: async () => stored,
    saveRecord, deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => conversation.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  let confirm!: (accepted: boolean) => void
  const dialog = { toast: jest.fn(), confirm: jest.fn(() => new Promise<boolean>(resolve => { confirm = resolve })) }
  const options = {
    conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}`,
    updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  let unlock: (() => void) | undefined
  try {
    const view = await renderHook(() => useChatMessageSelectionController(options))
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    expect(view.result.current.selectedMessages.map(message => message.id)).toEqual(['user'])
    const deleting = view.result.current.deleteSelectedMessages()
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(saveRecord).not.toHaveBeenCalled()

    useChatStore.getState().updateMessage(conversation.id, reply.id, { content: 'Completed reply', status: 'done' })
    await useChatStore.getState().addMessage(conversation.id, { id: 'new', role: 'user', content: 'Follow-up', timestamp: 3, status: 'done' })
    const beforeDelete = await loadConversationRecord(conversation.id)
    saveRecord.mockClear()
    if (outcome === 'locked') unlock = lockConversation(conversation.id)
    await act(async () => {
      confirm(outcome !== 'cancel')
      expect(await deleting).toBe(outcome === 'confirm' ? 1 : 0)
    })

    const messages = useChatStore.getState().conversations[0].messages
    const expectedIds = outcome === 'confirm' ? ['reply', 'new'] : ['user', 'reply', 'new']
    expect(messages.map(message => message.id)).toEqual(expectedIds)
    expect(messages.find(message => message.id === reply.id)).toMatchObject({ content: 'Completed reply', status: 'done' })
    const afterDelete = await loadConversationRecord(conversation.id)
    expect(afterDelete?.messages.map(message => message.id)).toEqual(expectedIds)
    expect(afterDelete?.messages.find(message => message.id === reply.id)).toEqual(beforeDelete?.messages.find(message => message.id === reply.id))
    expect(saveRecord).toHaveBeenCalledTimes(outcome === 'confirm' ? 1 : 0)
    if (outcome === 'confirm') {
      expect(dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'messageBubble.multiSelectDeletedMessage:1' }))
    } else if (outcome === 'locked') {
      expect(dialog.toast).toHaveBeenCalledTimes(1)
      expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.multiSelectDeleteFailed', tone: 'amber' })
    } else {
      expect(dialog.toast).not.toHaveBeenCalled()
    }
  } finally {
    unlock?.()
    releaseConversationStorePersistence(persistence)
  }
})

it.each(['in progress', 'completed'] as const)('preserves replaced messages when an old deletion confirmation crosses a restore (%s)', async phase => {
  const conversation: Conversation = {
    ...mockConversation, title: 'Synthetic conversation', providerId: 'synthetic', model: 'synthetic',
    systemPrompt: '', temperature: 0.7, maxTokens: 512, generationParameterOverrides: {}, createdAt: 1, updatedAt: 2,
  }
  const replacement: Conversation = {
    ...conversation, title: 'Restored conversation', updatedAt: 3,
    messages: [{ ...mockUser, content: 'Restored text with the same message ID' }],
  }
  const original = JSON.stringify(replacement)
  useChatStore.setState({ conversations: [conversation], currentId: conversation.id })
  let stored = conversation
  const saveRecord = jest.fn(async (record: Conversation) => { stored = record })
  const persistence: ConversationStorePersistencePort = {
    loadHistoryPage: async () => ({ rows: [{ id: stored.id, title: stored.title, updatedAt: stored.updatedAt, preview: '' }], hasMore: false }),
    loadRecord: async () => stored, saveRecord, deleteRecord: jest.fn(),
    replaceRecords: async records => { stored = records[0] },
    readActiveSelection: async () => conversation.id, writeActiveSelection: jest.fn(),
  }
  let confirm!: (accepted: boolean) => void
  const dialog = { toast: jest.fn(), confirm: jest.fn(() => new Promise<boolean>(resolve => { confirm = resolve })) }
  const options = {
    conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string) => key, updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  let finishRestore!: () => void
  let projectionReady!: () => void
  const waiting = new Promise<void>(resolve => { finishRestore = resolve })
  const ready = new Promise<void>(resolve => { projectionReady = resolve })
  let restoring: Promise<void> | undefined
  let deleting: Promise<number> | undefined
  bindConversationStorePersistence(persistence)
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    deleting = view.result.current.deleteSelectedMessages()
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(saveRecord).not.toHaveBeenCalled()

    restoring = withConversationStoreRestore(async () => {
      await persistence.replaceRecords([replacement])
      await useChatStore.getState().load({ afterReplacement: true })
      projectionReady()
      await waiting
    })
    await ready
    expect(useChatStore.getState().conversations[0]).toEqual(replacement)
    if (phase === 'completed') { finishRestore(); await restoring }

    await act(async () => {
      confirm(true)
      expect(await deleting).toBe(0)
    })
    expect(JSON.stringify(useChatStore.getState().conversations[0])).toBe(original)
    expect(JSON.stringify(await loadConversationRecord(conversation.id))).toBe(original)
    expect(saveRecord).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
  } finally {
    confirm?.(false)
    finishRestore()
    await deleting
    await restoring
    await view.unmount()
    releaseConversationStorePersistence(persistence)
  }
})

it('does not open a deletion confirmation while a conversation restore is active', async () => {
  const dialog = { toast: jest.fn(), confirm: jest.fn(async () => true) }
  const options = {
    conversation: mockConversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string) => key, updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const original = JSON.stringify(useChatStore.getState().conversations)
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    await withConversationStoreRestore(async () => {
      await act(async () => { expect(await view.result.current.deleteSelectedMessages()).toBe(0) })
    })
    expect(dialog.confirm).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
  } finally { await view.unmount() }
})

it.each(['covered', 'changed conversation', 'unmounted'] as const)(
  'rejects a late deletion result and saved callback after its owner is %s', async departure => {
    let confirm!: (accepted: boolean) => void
    const dialog = { toast: jest.fn(), confirm: jest.fn((_options: { signal?: AbortSignal }) => new Promise<boolean>(resolve => { confirm = resolve })) }
    const options = {
      active: true, conversation: mockConversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
      setActiveActionMessageId: jest.fn(), updateConversation: useChatStore.getState().updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    const original = JSON.stringify(useChatStore.getState().conversations)
    let deleting: Promise<number> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const oldDelete = view.result.current.deleteSelectedMessages
      deleting = oldDelete()
      const signal = dialog.confirm.mock.calls[0][0].signal as AbortSignal
      expect(signal.aborted).toBe(false)
      if (departure === 'unmounted') await view.unmount()
      else {
        const changed = departure === 'covered'
          ? { ...options, active: false }
          : { ...options, conversation: { ...mockConversation, id: 'next' } }
        await view.rerender(changed)
        if (departure === 'covered') {
          expect(await view.result.current.deleteSelectedMessages()).toBe(0)
          expect(dialog.confirm).toHaveBeenCalledTimes(1)
        }
        await view.rerender(options)
      }
      expect(signal.aborted).toBe(true)
      expect(await oldDelete()).toBe(0)
      expect(dialog.confirm).toHaveBeenCalledTimes(1)
      // The owner check also rejects adapters that return true after cancellation.
      await act(async () => { confirm(true); expect(await deleting).toBe(0) })
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(dialog.toast).not.toHaveBeenCalled()
    } finally {
      confirm?.(false)
      await deleting
      if (departure !== 'unmounted') await view.unmount()
    }
  },
)

it.each(['covered', 'changed conversation', 'unmounted'] as const)(
  'rejects late export consent and a saved callback after its owner is %s', async departure => {
    let confirm!: (accepted: boolean) => void
    const dialog = { toast: jest.fn(), confirm: jest.fn((_options: { signal?: AbortSignal }) => new Promise<boolean>(resolve => { confirm = resolve })) }
    const message = { ...mockUser, citations: [{ id: 'source', type: 'knowledge' as const, title: 'Synthetic source' }] }
    const conversation = { ...mockConversation, messages: [message] }
    useChatStore.setState({ conversations: [conversation] })
    const options = {
      active: true, conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
      setActiveActionMessageId: jest.fn(), updateConversation: useChatStore.getState().updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    const original = JSON.stringify(useChatStore.getState().conversations)
    let exporting: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(message))
      const oldExport = view.result.current.exportSelectedMessages
      exporting = oldExport()
      const signal = dialog.confirm.mock.calls[0][0].signal as AbortSignal
      expect(signal.aborted).toBe(false)
      if (departure === 'unmounted') await view.unmount()
      else {
        const changed = departure === 'covered'
          ? { ...options, active: false }
          : { ...options, conversation: { ...conversation, id: 'next' } }
        await view.rerender(changed)
        if (departure === 'covered') {
          expect(await view.result.current.exportSelectedMessages()).toBe(false)
          expect(dialog.confirm).toHaveBeenCalledTimes(1)
        }
        await view.rerender(options)
      }
      expect(signal.aborted).toBe(true)
      expect(await oldExport()).toBe(false)
      expect(dialog.confirm).toHaveBeenCalledTimes(1)
      await act(async () => { confirm(true); expect(await exporting).toBe(false) })
      expect(dialog.toast).not.toHaveBeenCalled()
      expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
      expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
      expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
      expect(Sharing.shareAsync).not.toHaveBeenCalled()
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    } finally {
      confirm?.(false)
      await exporting
      if (departure !== 'unmounted') await view.unmount()
    }
  },
)

it.each((['messages', 'link'] as const).flatMap(action =>
  (['covered', 'changed conversation', 'unmounted'] as const).map(departure => ({ action, departure })),
))('rejects a saved copy $action callback after $departure, including after returning', async ({ action, departure }) => {
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  const dialog = { toast: jest.fn(), confirm: jest.fn() }
  const options = {
    active: true, conversation: mockConversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
    setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
  const original = JSON.stringify(useChatStore.getState().conversations)
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    const oldCopy = action === 'messages' ? view.result.current.copySelectedMessages : view.result.current.copyConversationLink
    if (departure === 'unmounted') await view.unmount()
    else {
      await view.rerender(departure === 'covered' ? { ...options, active: false } : { ...options, conversation: { ...mockConversation, id: 'next' } })
      if (departure === 'covered') {
        await (action === 'messages' ? view.result.current.copySelectedMessages() : view.result.current.copyConversationLink())
        expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      }
      await view.rerender(options)
    }
    await oldCopy()
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(options.updateConversation).not.toHaveBeenCalled()
    expect(options.onApplyStarter).not.toHaveBeenCalled()
    if (departure !== 'unmounted') {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      await act(async () => { await (action === 'messages' ? view.result.current.copySelectedMessages() : view.result.current.copyConversationLink()) })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).toHaveBeenCalledTimes(1)
    }
  } finally {
    if (departure !== 'unmounted') await view.unmount()
  }
})

it.each((['covered', 'changed conversation', 'unmounted'] as const).flatMap(departure =>
  (['rewinding', 'waiting for stop'] as const).map(phase => ({ departure, phase })),
))(
  'abandons an edit $phase and rejects its saved callback after $departure', async ({ departure, phase }) => {
    let finishStop!: () => void
    const stopping = new Promise<boolean>(resolve => { finishStop = () => resolve(true) })
    const safeStopMessage = jest.fn(() => phase === 'rewinding' ? Promise.resolve(true) : stopping)
    const dialog = { toast: jest.fn() }, onApplyStarter = jest.fn(), updateConversation = jest.fn()
    const options = {
      active: true, conversation: mockConversation, dialog, onApplyStarter, safeStopMessage,
      setActiveActionMessageId: jest.fn(), updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const original = JSON.stringify(useChatStore.getState().conversations)
    const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
    mockEdit.mockImplementation(editUserChatMessageDraft)
    jest.useFakeTimers()
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    let editing: Promise<void> | undefined, staleEdit: Promise<void> | undefined, hiddenEdit: Promise<void> | undefined
    try {
      const oldEdit = view.result.current.editUserMessage
      await act(() => { editing = oldEdit(mockUser) })
      if (phase === 'rewinding') {
        await editing
        expect(view.result.current.rewindingMessageIds).toEqual(new Set([mockUser.id]))
      } else expect(mockEdit).not.toHaveBeenCalled()

      if (departure === 'unmounted') await view.unmount()
      else {
        await view.rerender(departure === 'covered'
          ? { ...options, active: false }
          : { ...options, conversation: { ...mockConversation, id: 'next' } })
        if (departure === 'covered') hiddenEdit = view.result.current.editUserMessage(mockUser)
        await view.rerender(options)
      }
      staleEdit = oldEdit(mockUser)
      expect(safeStopMessage).toHaveBeenCalledTimes(1)
      await act(async () => { finishStop(); await Promise.all([editing, staleEdit, hiddenEdit]) })
      await act(() => jest.runOnlyPendingTimers())
      expect(mockEdit).toHaveBeenCalledTimes(phase === 'rewinding' ? 1 : 0)
      expect(onApplyStarter).not.toHaveBeenCalled()
      expect(updateConversation).not.toHaveBeenCalled()
      expect(dialog.toast).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      if (departure !== 'unmounted') expect(view.result.current.rewindingMessageIds.size).toBe(0)
    } finally {
      finishStop()
      await Promise.all([editing, staleEdit, hiddenEdit])
      if (departure !== 'unmounted') await view.unmount()
      mockEdit.mockReset()
      jest.useRealTimers()
    }
  },
)

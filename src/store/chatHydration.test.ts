import type { Conversation } from '@/types/chatContracts'
import { ConversationRepositoryDataError, type ConversationHistoryPage, type ConversationStorePersistencePort } from '@/modules/conversations'
import {
  bindConversationStorePersistence,
  releaseConversationStorePersistence,
  saveConversationRecord,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from './chatStore'

jest.mock('./settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) },
}))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('yaml', () => ({ parseDocument: () => { throw new Error('Hydration must not import a Skill') } }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({
  cancelAllConversationAssistantDetachedWork: jest.fn(),
  cancelConversationAssistantDetachedWork: jest.fn(),
}))

function conversation(id: string): Conversation {
  return {
    id, title: id, providerId: 'fixture-provider', model: 'fixture-model',
    systemPrompt: '', temperature: 0.3, maxTokens: 512, generationParameterOverrides: {},
    messages: [{ id: `${id}-answer`, role: 'assistant', content: 'Retained partial answer.',
      responseText: 'Retained partial answer.', status: 'cancelled', timestamp: 2 }],
    createdAt: 1, updatedAt: 2,
  }
}

function historyRow({ id, title, updatedAt }: Conversation) {
  return { id, title, updatedAt, preview: 'Short excerpt' }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

let persistence: ConversationStorePersistencePort
let loadHistoryPage: jest.Mock
let loadRecord: jest.Mock
let readActiveSelection: jest.Mock
let writeActiveSelection: jest.Mock
let retained: Conversation

beforeEach(() => {
  retained = conversation('retained')
  loadHistoryPage = jest.fn().mockResolvedValue({ rows: [historyRow(retained)], hasMore: false })
  loadRecord = jest.fn(async (id: string) => id === retained.id ? retained : undefined)
  readActiveSelection = jest.fn().mockResolvedValue(retained.id)
  writeActiveSelection = jest.fn().mockResolvedValue(undefined)
  persistence = {
    loadHistoryPage, loadRecord, readActiveSelection, writeActiveSelection,
    saveRecord: jest.fn().mockResolvedValue(undefined),
    deleteRecord: jest.fn(async () => undefined), replaceRecords: jest.fn().mockResolvedValue(undefined),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({
    conversations: [], draftConversationIds: new Set(), currentId: null,
    isLoading: false, error: null, historyRows: [], hasLoadedHistoryPage: false,
    historyCursor: null, historyHasMore: false, historyLoadingMore: false,
    historyPageFailed: false,
  })
})

afterEach(() => releaseConversationStorePersistence(persistence))

it.each(['page', 'selection', 'active-record'] as const)(
  'settles a failed %s read without erasing records, drafts, selection or unrelated errors',
  async stage => {
    const existing = conversation('existing')
    const draft = { ...conversation('draft'), messages: [] }
    const previous = {
      conversations: [existing, draft], draftConversationIds: new Set([draft.id]), currentId: draft.id,
      historyRows: [historyRow(existing)], hasLoadedHistoryPage: true,
      historyCursor: 'retained-cursor', historyHasMore: true, error: 'An unrelated operation failed.',
    }
    useChatStore.setState(previous)
    const failure = new Error(`${stage} unavailable`)
    if (stage === 'page') loadHistoryPage.mockRejectedValueOnce(failure)
    else if (stage === 'selection') readActiveSelection.mockRejectedValueOnce(failure)
    else {
      readActiveSelection.mockResolvedValueOnce('outside-first-page')
      loadRecord.mockRejectedValueOnce(failure)
    }
    await expect(useChatStore.getState().load()).rejects.toBe(failure)
    expect(useChatStore.getState()).toMatchObject({ ...previous, isLoading: false })
    expect(useChatStore.getState().conversations).toBe(previous.conversations)
    expect(useChatStore.getState().draftConversationIds).toBe(previous.draftConversationIds)
    expect(writeActiveSelection).not.toHaveBeenCalled()
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
  },
)

it('allows a fresh attempt after rejection and reconstructs terminal content without replay or false success', async () => {
  loadHistoryPage.mockRejectedValueOnce(new Error('temporary lock conflict'))
  await expect(useChatStore.getState().load()).rejects.toThrow('temporary lock conflict')
  expect(useChatStore.getState()).toMatchObject({ historyPageFailed: true, hasLoadedHistoryPage: false })
  await useChatStore.getState().load()
  expect(loadHistoryPage).toHaveBeenCalledTimes(2)
  expect(loadRecord.mock.calls).toEqual([[retained.id]])
  expect(useChatStore.getState()).toMatchObject({ isLoading: false, currentId: retained.id, conversations: [retained] })
  const restored = useChatStore.getState().conversations[0].messages
  const terminalOutput = (record: Conversation['messages'][number]) => ({
    id: record.id, content: record.content, responseText: record.responseText, status: record.status,
  })
  expect(restored.map(terminalOutput)).toEqual(retained.messages.map(terminalOutput))
  expect(restored[0].responseLifecycle?.stage).toBe('cancelled')
  expect(writeActiveSelection).toHaveBeenCalledWith(retained.id)
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
})

it('retains modern accounting ownership without creating usage for an empty stopped response', async () => {
  retained.messages[0] = { id: 'unmeasured', role: 'assistant', status: 'cancelled', content: '', timestamp: 2,
    durationMs: 10, usageAccounting: 'provider-attempts' }
  await useChatStore.getState().load()
  const message = useChatStore.getState().conversations[0].messages[0]
  expect(message.usageAccounting).toBe('provider-attempts')
  expect(message.usage).toBeUndefined()
  expect(message.tokenCount).toBeUndefined()
})

it('keeps the original completion when adding metadata to a restored reply', async () => {
  const answer = retained.messages[0]
  answer.status = 'done'
  answer.startedAt = 100
  answer.completedAt = 500
  await useChatStore.getState().load()
  const restored = useChatStore.getState().conversations[0].messages[0]
  expect(restored.responseLifecycle?.completedAt).toBe(500)

  const clock = jest.spyOn(Date, 'now').mockReturnValue(9_000)
  try {
    useChatStore.getState().updateMessage(retained.id, answer.id, { usageAccounting: 'provider-attempts' })
    const updated = useChatStore.getState().conversations[0].messages[0]
    expect(updated.usageAccounting).toBe('provider-attempts')
    expect(updated.completedAt).toBe(500)
    expect(updated.responseLifecycle).toEqual(restored.responseLifecycle)
  } finally {
    clock.mockRestore()
  }
})

it('shares one in-flight hydration between concurrent callers rather than publishing competing snapshots', async () => {
  const page = deferred<ConversationHistoryPage>()
  loadHistoryPage.mockReturnValue(page.promise)
  const first = useChatStore.getState().load()
  const second = useChatStore.getState().load()
  expect(first).toBe(second)
  expect(useChatStore.getState().isLoading).toBe(true)
  page.resolve({ rows: [historyRow(retained)], hasMore: false })
  await Promise.all([first, second])
  expect(loadHistoryPage).toHaveBeenCalledTimes(1)
  expect(readActiveSelection).toHaveBeenCalledTimes(1)
  expect(writeActiveSelection).toHaveBeenCalledTimes(1)
  expect(useChatStore.getState()).toMatchObject({ isLoading: false, conversations: [retained] })
})

it('still represents a successfully read empty database as empty, not as a startup failure', async () => {
  loadHistoryPage.mockResolvedValue({ rows: [], hasMore: false })
  readActiveSelection.mockResolvedValue('missing')
  useChatStore.setState({ conversations: [conversation('stale')], currentId: 'stale' })
  await useChatStore.getState().load()
  expect(useChatStore.getState()).toMatchObject({ conversations: [], historyRows: [], hasLoadedHistoryPage: true, currentId: null, isLoading: false, error: null })
  expect(loadHistoryPage).toHaveBeenCalledTimes(1)
  expect(loadRecord.mock.calls).toEqual([['missing']])
  expect(writeActiveSelection).toHaveBeenCalledWith(null)
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
})

it('keeps the cursor and earlier records after a page read fails, and retries it only on request', async () => {
  const older = { ...conversation('older'), updatedAt: retained.updatedAt - 1 }
  loadHistoryPage.mockResolvedValueOnce({ rows: [historyRow(retained)], hasMore: true, nextCursor: 'retained-cursor' })
    .mockRejectedValueOnce(new Error('temporary lock conflict'))
    .mockResolvedValueOnce({ rows: [historyRow(retained), historyRow(older)], hasMore: false })
  const chat = useChatStore.getState
  await chat().load()
  chat().setError('Unrelated chat error')

  expect(await chat().loadMore()).toBe(false)
  expect(chat()).toMatchObject({ historyPageFailed: true, historyHasMore: true, historyCursor: 'retained-cursor',
    historyLoadingMore: false, conversations: [retained], historyRows: [historyRow(retained)], currentId: retained.id, error: 'Unrelated chat error' })
  expect(await chat().loadMore()).toBe(false)
  expect(loadHistoryPage).toHaveBeenCalledTimes(2)

  expect(await chat().loadMore({ retry: true })).toBe(true)
  expect(loadHistoryPage).toHaveBeenLastCalledWith({ limit: 40, cursor: 'retained-cursor' })
  expect(chat()).toMatchObject({ historyPageFailed: false, historyHasMore: false, historyCursor: null,
    historyLoadingMore: false, currentId: retained.id, error: 'Unrelated chat error' })
  expect(chat().historyRows).toEqual([historyRow(retained), historyRow(older)])
  expect(chat().conversations.map(({ id }) => id)).toEqual([retained.id])
  expect(loadRecord.mock.calls).toEqual([[retained.id]])
  expect(persistence.saveRecord).not.toHaveBeenCalled()
})

it('keeps startup and browsing projections separate from full records, restoring a saved chat outside the page', async () => {
  const saved = conversation('older-active')
  const paged = conversation('second-page')
  loadHistoryPage.mockResolvedValueOnce({ rows: [historyRow(retained)], hasMore: true, nextCursor: 'next' })
    .mockResolvedValueOnce({ rows: [historyRow(paged)], hasMore: false })
  readActiveSelection.mockResolvedValue(saved.id)
  loadRecord.mockImplementation(async id => id === saved.id ? saved : id === paged.id ? paged : undefined)
  const chat = useChatStore.getState
  await chat().load()
  const cache = chat().conversations
  expect(chat()).toMatchObject({ currentId: saved.id, conversations: [saved], historyRows: [historyRow(retained)] })
  expect(await chat().loadMore()).toBe(true)
  expect(chat().conversations).toBe(cache)
  expect(loadRecord.mock.calls).toEqual([[saved.id]])

  expect(await chat().ensureLoaded(paged.id)).toBe(true)
  expect(loadRecord.mock.calls).toEqual([[saved.id], [paged.id]])
  expect(chat().conversations).toMatchObject([saved, paged])
  expect(chat().historyRows).toEqual([historyRow(retained), historyRow(paged)])
  expect(writeActiveSelection.mock.calls).toEqual([[saved.id]])
  expect(persistence.saveRecord).not.toHaveBeenCalled()
})

it('recovers from a missing selection and a damaged newest chat without treating History as empty', async () => {
  const damaged = conversation('damaged')
  readActiveSelection.mockResolvedValue('missing')
  loadHistoryPage.mockResolvedValue({ rows: [historyRow(damaged), historyRow(retained)], hasMore: false })
  loadRecord.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ConversationRepositoryDataError())
  await useChatStore.getState().load()
  expect(loadRecord.mock.calls).toEqual([['missing'], [damaged.id], [retained.id]])
  expect(useChatStore.getState()).toMatchObject({ currentId: retained.id, historyRows: [historyRow(damaged), historyRow(retained)] })
  expect(writeActiveSelection.mock.calls).toEqual([[retained.id]])
})

it('does not discard a new unsent draft selected during a first-page read', async () => {
  const page = deferred<ConversationHistoryPage>()
  loadHistoryPage.mockReturnValueOnce(page.promise)
  const chat = useChatStore.getState
  const loading = chat().load()
  const id = chat().createDraft('fixture-provider', 'fixture-model')
  page.resolve({ rows: [historyRow(retained)], hasMore: false })
  await loading
  expect(chat()).toMatchObject({ currentId: id, historyRows: [historyRow(retained)], hasLoadedHistoryPage: true })
  expect(chat().draftConversationIds.has(id)).toBe(true)
  expect(chat().conversations.map(item => item.id)).toEqual([id])
  expect(writeActiveSelection).not.toHaveBeenCalled()
})

it('invalidates old first pages and writable same-ID records as soon as durable replacement refresh begins', async () => {
  const oldPage = deferred<ConversationHistoryPage>()
  const freshPage = deferred<ConversationHistoryPage>()
  const restored = { ...conversation(retained.id), title: 'Restored title', messages: [] }
  loadHistoryPage.mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(freshPage.promise)
  loadRecord.mockResolvedValueOnce(restored)
  const chat = useChatStore.getState
  useChatStore.setState({ conversations: [retained], historyRows: [historyRow(retained)], currentId: retained.id })
  const before = chat().load()
  const replacing = chat().load({ afterReplacement: true })
  expect(chat()).toMatchObject({ conversations: [], historyRows: [], currentId: null, hasLoadedHistoryPage: false })
  const opening = chat().ensureLoaded(retained.id)
  freshPage.resolve({ rows: [historyRow(restored)], hasMore: false })
  await replacing
  expect(await opening).toBe(true)

  oldPage.resolve({ rows: [historyRow(retained)], hasMore: true, nextCursor: 'stale' })
  await before
  expect(chat()).toMatchObject({ conversations: [restored], historyRows: [historyRow(restored)], hasLoadedHistoryPage: true,
    historyCursor: null, historyHasMore: false, isLoading: false, currentId: restored.id })
  expect(loadRecord.mock.calls).toEqual([[restored.id]])
})

it('does not make pre-replacement records editable again when the replacement refresh fails', async () => {
  const chat = useChatStore.getState
  useChatStore.setState({ conversations: [retained], currentId: retained.id, historyRows: [historyRow(retained)], hasLoadedHistoryPage: true })
  loadHistoryPage.mockRejectedValueOnce(new Error('Read failed after restore'))
  await expect(chat().load({ afterReplacement: true })).rejects.toThrow('Read failed after restore')
  expect(chat()).toMatchObject({ conversations: [], currentId: null, historyRows: [], hasLoadedHistoryPage: false, historyPageFailed: true })
  expect(await chat().loadMore({ retry: true })).toBe(true)
  expect(chat()).toMatchObject({ conversations: [], historyRows: [historyRow(retained)], hasLoadedHistoryPage: true, historyPageFailed: false })
  expect(loadRecord).not.toHaveBeenCalled()
  expect(writeActiveSelection).not.toHaveBeenCalled()
})

it('loads only an addressed older conversation without selecting, writing or expanding the history page', async () => {
  const older = conversation('older')
  loadRecord.mockResolvedValue(older)
  useChatStore.setState({ conversations: [retained], currentId: retained.id, historyCursor: 'cursor', historyHasMore: true })
  expect(await useChatStore.getState().ensureLoaded(older.id)).toBe(true)
  expect(loadRecord).toHaveBeenCalledWith(older.id)
  expect(loadHistoryPage).not.toHaveBeenCalled()
  expect(useChatStore.getState()).toMatchObject({ currentId: retained.id, historyCursor: 'cursor', historyHasMore: true })
  expect(useChatStore.getState().conversations.map(value => value.id)).toEqual([retained.id, older.id])
  expect(writeActiveSelection).not.toHaveBeenCalled()
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
})

it('retains a loaded draft and rejects a missing or mismatched addressed record', async () => {
  useChatStore.setState({ conversations: [retained], draftConversationIds: new Set([retained.id]) })
  expect(await useChatStore.getState().ensureLoaded(retained.id)).toBe(true)
  expect(loadRecord).not.toHaveBeenCalled()
  expect(await useChatStore.getState().ensureLoaded('missing')).toBe(false)
  loadRecord.mockResolvedValueOnce(conversation('different'))
  expect(await useChatStore.getState().ensureLoaded('addressed')).toBe(false)
  expect(useChatStore.getState().conversations).toEqual([retained])
})

it.each(['cancel', 'delete', 'clear-all'] as const)('does not publish an older read after %s', async action => {
  const pending = deferred<Conversation | undefined>()
  const started = deferred<void>()
  loadRecord.mockImplementationOnce(() => { started.resolve(undefined); return pending.promise })
  const controller = new AbortController()
  const read = useChatStore.getState().ensureLoaded('older', controller.signal)
  await started.promise
  if (action === 'cancel') controller.abort()
  else if (action === 'delete') await useChatStore.getState().delete('older')
  else await useChatStore.getState().clearAll()
  pending.resolve(conversation('older'))
  expect(await read).toBe(false)
  expect(useChatStore.getState().conversations).toEqual([])
})

it('cancels an in-flight addressed read through the bound persistence port and can retry it', async () => {
  const older = conversation('older')
  const controller = new AbortController()
  const started = deferred<void>()
  loadRecord.mockImplementationOnce((_id: string, signal?: AbortSignal) => {
    started.resolve(undefined)
    if (!signal) return Promise.resolve(older)
    return new Promise<Conversation>((_, reject) => {
      signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('Cancelled addressed read'), { name: 'AbortError' }))
      }, { once: true })
    })
  })
  useChatStore.setState({ conversations: [retained], currentId: retained.id })
  const read = useChatStore.getState().ensureLoaded(older.id, controller.signal)
  await started.promise
  expect(loadRecord.mock.calls[0][1]).toBe(controller.signal)
  controller.abort()
  await expect(read).resolves.toBe(false)
  expect(useChatStore.getState()).toMatchObject({ conversations: [retained], currentId: retained.id, error: null })

  loadRecord.mockResolvedValueOnce(older)
  expect(await useChatStore.getState().ensureLoaded(older.id)).toBe(true)
  expect(loadRecord).toHaveBeenLastCalledWith(older.id)
  expect(useChatStore.getState().conversations.map(({ id }) => id)).toEqual([retained.id, older.id])
})

it('retains a newer local version that appears while its addressed read is pending', async () => {
  const pending = deferred<Conversation | undefined>()
  loadRecord.mockReturnValue(pending.promise)
  const read = useChatStore.getState().ensureLoaded('older')
  const newer = { ...conversation('older'), title: 'Local edit' }
  useChatStore.setState({ conversations: [newer] })
  pending.resolve(conversation('older'))
  expect(await read).toBe(true)
  expect(useChatStore.getState().conversations).toEqual([newer])
})

it.each(['same', 'unrelated'] as const)('keeps an addressed open current when a %s record is renamed during decode', async target => {
  const older = conversation('older')
  const unrelated = conversation('unrelated')
  const persisted = new Map([[older.id, older], [unrelated.id, unrelated]])
  const renamedId = target === 'same' ? older.id : unrelated.id
  const title = 'Committed title'
  const renameRecord = jest.fn(async (id: string, title: string, updatedAt: number) => {
    const record = persisted.get(id)
    if (!record) return false
    persisted.set(id, { ...record, title, updatedAt })
    return true
  })
  persistence.renameRecord = renameRecord
  const started = deferred<void>()
  const decoded = deferred<void>()
  loadRecord.mockImplementation((id: string) => Promise.resolve(persisted.get(id)))
  loadRecord.mockImplementationOnce((id: string) => {
    const snapshot = persisted.get(id)
    started.resolve(undefined)
    return decoded.promise.then(() => snapshot)
  })
  useChatStore.setState({ conversations: [retained], currentId: retained.id })
  const opening = useChatStore.getState().ensureLoaded(older.id)
  await started.promise
  const now = jest.spyOn(Date, 'now').mockReturnValue(older.updatedAt)
  try {
    expect(await useChatStore.getState().rename(renamedId, title)).toBe(true)
    expect(useChatStore.getState().conversations).toEqual([retained])
  } finally {
    now.mockRestore()
    decoded.resolve(undefined)
  }

  expect(await opening).toBe(true)
  expect(renameRecord.mock.calls).toEqual([[renamedId, title, older.updatedAt]])
  expect(loadRecord.mock.calls).toEqual(target === 'same' ? [[older.id], [older.id]] : [[older.id]])
  expect(useChatStore.getState()).toMatchObject({ conversations: [retained, persisted.get(older.id)], currentId: retained.id })
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(writeActiveSelection).not.toHaveBeenCalled()
})

it('rereads an addressed conversation when a direct save commits during decode', async () => {
  const older = conversation('older')
  const updated: Conversation = { ...older,
    contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.65 } }
  let persisted = older
  const saveRecord = jest.fn(async (record: Conversation) => { persisted = record })
  persistence.saveRecord = saveRecord
  const started = deferred<void>()
  const decoded = deferred<void>()
  loadRecord.mockImplementation(() => Promise.resolve(persisted))
  loadRecord.mockImplementationOnce(() => {
    const snapshot = persisted
    started.resolve(undefined)
    return decoded.promise.then(() => snapshot)
  })

  const opening = useChatStore.getState().ensureLoaded(older.id)
  await started.promise
  try {
    await saveConversationRecord(updated)
    expect(useChatStore.getState().conversations).toEqual([])
  } finally {
    decoded.resolve(undefined)
  }

  expect(await opening).toBe(true)
  expect(loadRecord.mock.calls).toEqual([[older.id], [older.id]])
  expect(useChatStore.getState().conversations).toMatchObject([updated])
  expect(saveRecord.mock.calls).toEqual([[updated]])
})

it('reports an addressed read failure to the caller and permits retry without erasing state', async () => {
  loadRecord.mockRejectedValueOnce(new Error('read unavailable'))
  await expect(useChatStore.getState().ensureLoaded('older')).rejects.toThrow('read unavailable')
  loadRecord.mockResolvedValueOnce(conversation('older'))
  expect(await useChatStore.getState().ensureLoaded('older')).toBe(true)
})

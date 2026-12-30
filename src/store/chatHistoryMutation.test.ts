import type { Conversation } from '@/types/chatContracts'
import type { Settings } from '@/types/settingsContracts'
import type { ProcessTrace } from '@/core'
import {
  createConversationChatWorkflowReplyStarter,
  type ConversationChatWorkflowReplyStartDependencies,
  type ConversationHistoryPage,
  type ConversationStorePersistencePort,
} from '@/modules/conversations'
import { DEFAULT_WORKFLOW_RUN_LIMITS } from '@/modules/tasks'
import { sendConversationMessage } from '@/presentation/features/conversations/conversationMessageCommand'
import { dispatchConversationMessageRuntime } from '@/presentation/features/conversations/conversationMessageRuntimeBinding'
import { createConversationReplyDispatchController } from '@/presentation/features/conversations/conversationReplyDispatchController'
import {
  bindConversationStorePersistence,
  loadConversationRecord,
  releaseConversationStorePersistence,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { lockConversation } from '@/services/conversationLock'
import { useChatStore } from './chatStore'

jest.mock('./settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('yaml', () => ({ parseDocument: jest.fn() }))
jest.mock('@/services/chatStreamLifecycle', () => ({ abortAllStreams: jest.fn(), abortStream: jest.fn(), hasActiveStream: () => false }))
jest.mock('@/presentation/features/conversations/conversationMessageRuntimeBinding', () => ({
  captureConversationMessageAttachments: async () => [], dispatchConversationMessageRuntime: jest.fn(async () => undefined),
}))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({
  cancelAllConversationAssistantDetachedWork: jest.fn(), cancelConversationAssistantDetachedWork: jest.fn(),
}))

const record = (index: number): Conversation => ({
  id: `c-${index}`, title: `Conversation ${index}`, providerId: 'fixture', model: 'model', systemPrompt: '',
  temperature: 0.3, maxTokens: 512, generationParameterOverrides: {}, createdAt: index, updatedAt: index,
  messages: [{ id: `m-${index}`, role: 'user', content: `Original history ${index}`, timestamp: index, status: 'done' }],
})
const row = ({ id, title, updatedAt }: Conversation) => ({ id, title, updatedAt, preview: 'Fixture excerpt' })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
async function settled() { for (let index = 0; index < 30; index++) await Promise.resolve() }
let persistence: ConversationStorePersistencePort
let renameRecord: jest.Mock<Promise<boolean>, [id: string, title: string, updatedAt: number]>
let database: Map<string, Conversation>
let original: string

beforeEach(() => {
  jest.mocked(dispatchConversationMessageRuntime).mockClear()
  database = new Map(Array.from({ length: 81 }, (_, index) => { const value = record(index); return [value.id, value] }))
  original = JSON.stringify([...database])
  renameRecord = jest.fn(async (id, title, updatedAt) => {
    const conversation = database.get(id)
    if (!conversation) return false
    database.set(id, { ...conversation, title, updatedAt })
    return true
  })
  persistence = {
    loadHistoryPage: jest.fn(async () => ({ rows: [...database.values()].slice(0, 40).map(row), hasMore: true, nextCursor: 'older' })),
    loadRecord: jest.fn(async id => database.get(id)),
    saveRecord: jest.fn(async value => { database.set(value.id, value) }),
    renameRecord,
    deleteRecord: jest.fn(async id => { database.delete(id) }),
    replaceRecords: jest.fn(async values => { database = new Map(values.map(value => [value.id, value])) }),
    readActiveSelection: jest.fn(async () => 'c-0'),
    writeActiveSelection: jest.fn(async () => undefined),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [database.get('c-0')!], draftConversationIds: new Set(),
    pinnedConversationIds: new Set(),
    currentId: 'c-0', isLoading: false, error: null, historyRows: [...database.values()].slice(0, 40).map(row),
    hasLoadedHistoryPage: true, historyCursor: 'older', historyHasMore: true, historyLoadingMore: false, historyPageFailed: false })
})
afterEach(async () => { await settled(); releaseConversationStorePersistence(persistence) })

function expectNoHydrationOrFullWrite(loaded: Conversation[]) {
  const state = useChatStore.getState()
  expect(state.conversations).toBe(loaded)
  expect(state).toMatchObject({ currentId: 'c-0', historyCursor: 'older', historyHasMore: true, historyLoadingMore: false, historyPageFailed: false })
  expect(persistence.loadRecord).not.toHaveBeenCalled()
  expect(persistence.loadHistoryPage).not.toHaveBeenCalled()
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
}

describe('local history pins', () => {
  const chat = useChatStore.getState
  const ordered = Array.from({ length: 81 }, (_, index) => row(record(80 - index)))

  it('loads deep pins without changing the startup choice or cursor, and deduplicates later pages', async () => {
    jest.mocked(persistence.readActiveSelection).mockResolvedValue(null)
    persistence.loadPinnedHistoryRows = jest.fn(async () => [ordered[2], ordered[56], ordered[80]])
    jest.mocked(persistence.loadHistoryPage)
      .mockResolvedValueOnce({ rows: ordered.slice(0, 40), hasMore: true, nextCursor: 'first' })
      .mockResolvedValueOnce({ rows: ordered.slice(40, 80), hasMore: true, nextCursor: 'second' })
      .mockResolvedValueOnce({ rows: ordered.slice(80), hasMore: false })
    await chat().load()
    const pinned = new Set(['c-78', 'c-24', 'c-0'])
    expect(chat().pinnedConversationIds).toEqual(pinned)
    expect(chat().historyRows).toEqual([...ordered.slice(0, 40), ordered[56], ordered[80]])
    expect(chat().currentId).toBe('c-80')
    expect(persistence.writeActiveSelection).toHaveBeenCalledWith('c-80')
    expect(await chat().loadMore()).toBe(true)
    expect(await chat().loadMore()).toBe(true)
    expect(chat().historyRows).toEqual(ordered)
    expect(chat().pinnedConversationIds).toEqual(pinned)
    expect(chat()).toMatchObject({ currentId: 'c-80', historyCursor: null, historyHasMore: false })
    expect(jest.mocked(persistence.loadHistoryPage).mock.calls.map(([input]) => input?.cursor)).toEqual([undefined, 'first', 'second'])
    expect(persistence.loadPinnedHistoryRows).toHaveBeenCalledTimes(1)
    expect(jest.mocked(persistence.loadRecord).mock.calls).toEqual([['c-80']])
  })

  it('pins and unpins an unopened search result without saving, hydrating or touching the timestamp', async () => {
    const before = chat()
    persistence.setHistoryPin = jest.fn(async (id) => row(database.get(id)!))
    await expect(before.setPinned('c-80', true)).resolves.toBe('saved')
    const pinned = chat().pinnedConversationIds
    expect(pinned).toEqual(new Set(['c-80']))
    expect(before.pinnedConversationIds.size).toBe(0)
    expect(chat().historyRows[0]).toEqual(row(record(80)))
    await expect(chat().setPinned('c-80', false)).resolves.toBe('saved')
    expect(chat().pinnedConversationIds.size).toBe(0)
    expect(pinned.size).toBe(1)
    expect(chat().historyRows.filter(item => item.id === 'c-80')).toEqual([row(record(80))])
    expect(jest.mocked(persistence.setHistoryPin).mock.calls).toEqual([['c-80', true], ['c-80', false]])
    expect(JSON.stringify([...database])).toBe(original)
    expectNoHydrationOrFullWrite(before.conversations)
  })

  it('does not pin drafts, locked records or chats under restore, and distinguishes capacity from failed writes', async () => {
    persistence.setHistoryPin = jest.fn<ReturnType<NonNullable<ConversationStorePersistencePort['setHistoryPin']>>, []>()
      .mockResolvedValueOnce('limit').mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('write failed'))
    const draft = chat().createDraft('fixture', 'model')
    expect(await chat().setPinned(draft, true)).toBe('failed')
    const unlock = lockConversation('c-30')
    try { expect(await chat().setPinned('c-30', true)).toBe('failed') } finally { unlock() }
    await withConversationStoreRestore(async () => {
      expect(await chat().setPinned('c-30', true)).toBe('failed')
    })
    expect(persistence.setHistoryPin).not.toHaveBeenCalled()
    const rows = chat().historyRows
    expect(await chat().setPinned('c-80', true)).toBe('limit')
    expect(await chat().setPinned('missing', true)).toBe('failed')
    expect(chat().error).toBeNull()
    expect(await chat().setPinned('c-80', true)).toBe('failed')
    expect(chat().error).toBe('storage.sqliteSyncFailed')
    expect(chat().historyRows).toBe(rows)
    expect(chat().pinnedConversationIds.size).toBe(0)
  })

  it('ignores stale startup pin reads and retries the snapshot after a committed change', async () => {
    const started = deferred<void>()
    const stale = deferred<typeof ordered>()
    persistence.loadPinnedHistoryRows = jest.fn(async () => [ordered[0]])
      .mockImplementationOnce(() => { started.resolve(); return stale.promise })
    persistence.setHistoryPin = jest.fn(async () => ordered[0])
    const loading = chat().load()
    await started.promise
    expect(await chat().setPinned('c-80', true)).toBe('saved')
    stale.resolve([])
    await loading
    expect(persistence.loadPinnedHistoryRows).toHaveBeenCalledTimes(2)
    expect(chat().pinnedConversationIds).toEqual(new Set(['c-80']))
    expect(chat().historyRows).toContainEqual(ordered[0])
  })

  it('does not restart an in-flight transcript read when a preference changes', async () => {
    const started = deferred<void>()
    const opening = deferred<Conversation>()
    jest.mocked(persistence.loadRecord).mockImplementationOnce(() => { started.resolve(); return opening.promise })
    persistence.setHistoryPin = jest.fn(async () => ordered[0])
    const loading = chat().ensureLoaded('c-80')
    await started.promise
    expect(await chat().setPinned('c-80', true)).toBe('saved')
    opening.resolve(record(80))
    expect(await loading).toBe(true)
    expect(persistence.loadRecord).toHaveBeenCalledTimes(1)
  })

  it('keeps a pending pin on failed clear and removes it only after successful deletion', async () => {
    const committed = deferred<typeof ordered[number]>()
    persistence.setHistoryPin = jest.fn(() => committed.promise)
    jest.mocked(persistence.replaceRecords).mockRejectedValueOnce(new Error('clear failed'))
    const pinning = chat().setPinned('c-80', true)
    const clearing = chat().clearAll()
    expect(await chat().setPinned('c-30', true)).toBe('failed')
    expect(chat().pinnedConversationIds.size).toBe(0)
    committed.resolve(ordered[0])
    expect(await pinning).toBe('saved')
    await expect(clearing).rejects.toThrow('clear failed')
    expect(chat().pinnedConversationIds).toEqual(new Set(['c-80']))
    expect(chat().historyRows).toContainEqual(ordered[0])
    jest.mocked(persistence.deleteRecord).mockRejectedValueOnce(new Error('delete failed'))
    expect(await chat().delete('c-80')).toBe(false)
    expect(chat().pinnedConversationIds.has('c-80')).toBe(true)
    expect(await chat().delete('c-80')).toBe(true)
    expect(chat().pinnedConversationIds.size).toBe(0)
    expect(chat().historyRows).not.toContainEqual(ordered[0])
  })

  it('clears superseded pins before replacement and restores only verified identities on a first-page retry', async () => {
    useChatStore.setState({ pinnedConversationIds: new Set(['c-80', 'c-0']) })
    persistence.loadPinnedHistoryRows = jest.fn(async () => [ordered[80]])
    jest.mocked(persistence.loadHistoryPage).mockRejectedValueOnce(new Error('busy'))
    await expect(chat().load({ afterReplacement: true })).rejects.toThrow('busy')
    expect(chat().pinnedConversationIds.size).toBe(0)
    expect(await chat().loadMore({ retry: true })).toBe(true)
    expect(chat().pinnedConversationIds).toEqual(new Set(['c-0']))
    await chat().clearAll()
    expect(chat().pinnedConversationIds.size).toBe(0)
  })

  it('re-reads local pins after full snapshot replacement rather than inheriting every reused ID', async () => {
    useChatStore.setState({ pinnedConversationIds: new Set(['c-80', 'c-0']) })
    persistence.loadPinnedHistoryRows = jest.fn(async () => [ordered[80]])
    chat().importData([record(0), { ...record(80), createdAt: 90 }])
    expect(chat().pinnedConversationIds.size).toBe(0)
    await settled()
    expect(chat().pinnedConversationIds).toEqual(new Set(['c-0']))
  })
})

const recoveredTrace: ProcessTrace = {
  id: 'workspace-writeback:run-fixture', type: 'system', title: 'Workspace writeback', status: 'done',
  startedAt: 12, completedAt: 12, durationMs: 0,
  metadata: { assistantRunId: 'run-fixture', workspaceId: 'scope-fixture', origin: 'recovered',
    status: 'applied', repositoryAuthorityRevision: 1, authorityRevision: 2 },
}

it('awaits the durable trace for a loaded assistant message, without changing lifecycle or history', async () => {
  const committed = deferred<void>()
  const persisted = { ...recoveredTrace, title: 'Saved wording', content: 'token=synthetic-test-value' }
  persistence.persistRecoveredWorkspaceWritebackTrace = jest.fn(async () => {
    await committed.promise
    return { outcome: 'unchanged' as const, trace: persisted }
  })
  const state = useChatStore.getState()
  const target = { ...state.conversations[0], messages: [{ ...state.conversations[0].messages[0], role: 'assistant' as const }] }
  useChatStore.setState({ conversations: [target] })
  const signal = new AbortController().signal
  const pending = state.persistRecoveredWorkspaceWritebackTrace(target.id, target.messages[0].id, recoveredTrace, signal)
  await settled()
  expect(persistence.persistRecoveredWorkspaceWritebackTrace).toHaveBeenCalledWith(target.id, target.messages[0].id, recoveredTrace, signal)
  expect(useChatStore.getState().conversations[0]).toBe(target)
  committed.resolve()
  await expect(pending).resolves.toBe('unchanged')
  const current = useChatStore.getState()
  expect(current.conversations[0]).toEqual({ ...target, messages: [{ ...target.messages[0], retrievalTrace: [{ ...persisted, content: '[redacted]' }] }] })
  expect(current.historyRows).toBe(state.historyRows)
  expectNoHydrationOrFullWrite(current.conversations)
})

it('keeps trace recovery addressed when the conversation is unloaded or gone', async () => {
  const write = jest.fn<ReturnType<NonNullable<ConversationStorePersistencePort['persistRecoveredWorkspaceWritebackTrace']>>, []>()
    .mockResolvedValueOnce({ outcome: 'projected', trace: recoveredTrace })
    .mockResolvedValueOnce({ outcome: 'missing' })
  persistence.persistRecoveredWorkspaceWritebackTrace = write
  const state = useChatStore.getState()
  const signal = new AbortController().signal
  await expect(state.persistRecoveredWorkspaceWritebackTrace('c-80', 'answer', recoveredTrace, signal)).resolves.toBe('projected')
  await expect(state.persistRecoveredWorkspaceWritebackTrace('deleted', 'answer', recoveredTrace, signal)).resolves.toBe('missing')
  expect(write).toHaveBeenNthCalledWith(1, 'c-80', 'answer', recoveredTrace, signal)
  expect(write).toHaveBeenNthCalledWith(2, 'deleted', 'answer', recoveredTrace, signal)
  expectNoHydrationOrFullWrite(state.conversations)
})

it('does not start a cancelled trace write queued behind an existing conversation mutation', async () => {
  const held = deferred<boolean>()
  renameRecord.mockReturnValueOnce(held.promise)
  persistence.persistRecoveredWorkspaceWritebackTrace = jest.fn()
  const state = useChatStore.getState()
  const controller = new AbortController()
  const earlier = state.rename('c-80', 'Waiting for the rename')
  const pending = state.persistRecoveredWorkspaceWritebackTrace('c-80', 'answer', recoveredTrace, controller.signal)
  controller.abort()
  held.resolve(false)
  await earlier
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(persistence.persistRecoveredWorkspaceWritebackTrace).not.toHaveBeenCalled()
  expectNoHydrationOrFullWrite(state.conversations)
})

it('lets a queued deletion settle before attempting an addressed recovery write', async () => {
  const deleting = deferred<void>()
  jest.mocked(persistence.deleteRecord).mockImplementationOnce(async id => {
    await deleting.promise
    database.delete(id)
  })
  const write = jest.fn(async id => database.has(id)
    ? { outcome: 'projected' as const, trace: recoveredTrace }
    : { outcome: 'missing' as const })
  persistence.persistRecoveredWorkspaceWritebackTrace = write
  const state = useChatStore.getState()
  const deleted = state.delete('c-80')
  const pending = state.persistRecoveredWorkspaceWritebackTrace('c-80', 'answer', recoveredTrace, new AbortController().signal)
  await settled()
  expect(write).not.toHaveBeenCalled()
  deleting.resolve()
  await expect(deleted).resolves.toBe(true)
  await expect(pending).resolves.toBe('missing')
  expect(write).toHaveBeenCalledTimes(1)
  expect(database.has('c-80')).toBe(false)
  expectNoHydrationOrFullWrite(state.conversations)
})

it.each(['c-30', 'c-80'])('renames only unloaded %s metadata and patches an existing browse row, without hydrating it', async id => {
  const title = 'Updated archive title'
  const updatedAt = 5_000
  const state = useChatStore.getState()
  const stored = database.get(id)!
  const expected = new Map(database).set(id, { ...stored, title, updatedAt })
  const clock = jest.spyOn(Date, 'now').mockReturnValue(updatedAt)
  try {
    await expect(state.rename(id, title)).resolves.toBe(true)
  } finally {
    clock.mockRestore()
  }

  expect(renameRecord.mock.calls).toEqual([[id, title, updatedAt]])
  expect(database).toEqual(expected)
  expect(useChatStore.getState().historyRows.find(item => item.id === id)).toEqual(id === 'c-30'
    ? { ...row(stored), title, updatedAt } : undefined)
  expect(database.get(id)?.messages).toEqual(stored.messages)
  expectNoHydrationOrFullWrite(state.conversations)
})

it.each([5_000, 0])('keeps a renamed search result in history across a failed next page (new timestamp %i)', async updatedAt => {
  const ordered = [...database.values()].slice(2, 42).reverse()
  const target = { ...record(1), id: 'c-\u{1f30a}' }
  const last = { ...record(0), id: 'c-\ue000' }
  ordered.push(target, last)
  database = new Map(ordered.map(conversation => [conversation.id, conversation]))
  const firstPage = ordered.slice(0, 40).map(row)
  const boundary = firstPage[39]
  const chat = useChatStore.getState
  useChatStore.setState({ currentId: ordered[0].id, conversations: [ordered[0]], historyRows: firstPage })
  persistence.renameRecordWithHistoryRow = jest.fn(async (id, title, timestamp) => {
    if (!await renameRecord(id, title, timestamp)) return false
    return row(database.get(id)!)
  })
  jest.mocked(persistence.loadHistoryPage)
    .mockRejectedValueOnce(new Error('database unavailable'))
    .mockImplementation(async () => ({
      rows: [last, database.get(target.id)!].filter(conversation => conversation.updatedAt < boundary.updatedAt).map(row),
      hasMore: false,
    }))

  const clock = jest.spyOn(Date, 'now').mockReturnValue(updatedAt)
  try {
    expect(await chat().loadMore()).toBe(false)
    expect(await chat().rename(target.id, 'Found and renamed')).toBe(true)
  } finally { clock.mockRestore() }
  const renamed = row(database.get(target.id)!)
  expect(chat().historyRows).toEqual(updatedAt ? [renamed, ...firstPage] : [...firstPage, renamed])
  expect(chat()).toMatchObject({ historyCursor: 'older', historyHasMore: true, historyPageFailed: true })
  expect(await chat().loadMore({ retry: true })).toBe(true)

  expect(chat().historyRows).toEqual(updatedAt ? [renamed, ...firstPage, row(last)] : [...firstPage, row(last), renamed])
  expect(chat()).toMatchObject({ historyHasMore: false, historyPageFailed: false })
  expect(persistence.loadHistoryPage).toHaveBeenNthCalledWith(2, { cursor: 'older', limit: 40 })
  expect(persistence.loadRecord).not.toHaveBeenCalled()
})

it.each(['missing', 'locked', 'persistence error'] as const)('does not acknowledge an unloaded rename with %s', async reason => {
  const id = reason === 'missing' ? 'missing' : 'c-80'
  const title = 'Uncommitted title'
  const state = useChatStore.getState()
  const unlock = reason === 'locked' ? lockConversation(id) : undefined
  if (reason === 'persistence error') renameRecord.mockRejectedValueOnce(new Error('database unavailable'))
  try {
    await expect(state.rename(id, title)).resolves.toBe(false)
  } finally {
    unlock?.()
  }

  if (reason === 'locked') expect(renameRecord).not.toHaveBeenCalled()
  else expect(renameRecord.mock.calls).toEqual([[id, title, expect.any(Number)]])
  expect(useChatStore.getState().error).toBe(reason === 'persistence error' ? 'storage.sqliteSyncFailed' : null)
  expect(JSON.stringify([...database])).toBe(original)
  expectNoHydrationOrFullWrite(state.conversations)
})

it.each(['normal', 'guide'] as const)('preserves all 81 stored histories when creating and deleting a %s conversation with a partial list', async kind => {
  const id = kind === 'normal' ? useChatStore.getState().create('fixture', 'model') : useChatStore.getState().createLocalSetupConversation()
  await settled()
  expect(database.size).toBe(82)
  expect(JSON.stringify([...database].filter(([key]) => key !== id))).toBe(original)
  expect(useChatStore.getState().conversations).toHaveLength(2)
  useChatStore.getState().delete(id)
  await settled()
  expect(JSON.stringify([...database])).toBe(original)
  expect(useChatStore.getState().conversations).toHaveLength(1)
  expect(useChatStore.getState().historyRows).toHaveLength(40)
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
  expect(persistence.saveRecord).toHaveBeenCalledTimes(1)
  expect(persistence.deleteRecord).toHaveBeenCalledWith(id)
  expect(useChatStore.getState()).toMatchObject({ historyHasMore: true, historyCursor: 'older' })
})

it.each(['c-0', 'c-30', 'c-80'])('deletes only the addressed %s record, whether loaded, listed or outside the page', async id => {
  const expected = JSON.stringify([...database].filter(([key]) => key !== id))
  await expect(useChatStore.getState().delete(id)).resolves.toBe(true)
  expect(JSON.stringify([...database])).toBe(expected)
  expect(database.size).toBe(80)
  expect(useChatStore.getState().historyRows.some(item => item.id === id)).toBe(false)
  expect(persistence.loadRecord).not.toHaveBeenCalled()
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
  expect(persistence.saveRecord).not.toHaveBeenCalled()
})

it('serializes a new record and its immediate deletion without retaining an orphan', async () => {
  const id = useChatStore.getState().create('fixture', 'model')
  useChatStore.getState().delete(id)
  await settled()
  expect(JSON.stringify([...database])).toBe(original)
  expect(persistence.saveRecord).toHaveBeenCalledTimes(1)
  expect(persistence.deleteRecord).toHaveBeenCalledWith(id)
})

it('discards an unsent draft without persisting it or the next draft selection', async () => {
  const next = useChatStore.getState().createDraft('fixture', 'model')
  const discarded = useChatStore.getState().createDraft('fixture', 'model')
  useChatStore.getState().delete(discarded)
  await settled()
  expect(useChatStore.getState().currentId).toBe(next)
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
  expect(persistence.deleteRecord).not.toHaveBeenCalled()
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
  expect(JSON.stringify([...database])).toBe(original)
})

it.each(['initial', 'older-page'] as const)('retries an in-flight %s with the same cursor after deleting a listed chat', async source => {
  const page = deferred<ConversationHistoryPage>()
  const started = deferred<void>()
  const stale = [...database.values()].slice(10, 50).map(row)
  jest.mocked(persistence.loadHistoryPage).mockImplementationOnce(() => { started.resolve(); return page.promise })
  const chat = useChatStore.getState
  const loading = source === 'initial' ? chat().load() : chat().loadMore()
  await started.promise
  await expect(chat().delete('c-30')).resolves.toBe(true)
  page.resolve({ rows: stale, hasMore: true, nextCursor: 'stale' })
  await loading
  expect(database.size).toBe(80)
  expect(chat().historyRows.some(value => value.id === 'c-30')).toBe(false)
  expect(chat().historyRows.some(value => value.id === 'c-1')).toBe(true)
  expect(chat()).toMatchObject({ isLoading: false, historyLoadingMore: false, historyCursor: 'older' })
  const input = source === 'initial' ? { limit: 40 } : { cursor: 'older', limit: 40 }
  expect(jest.mocked(persistence.loadHistoryPage).mock.calls).toEqual([[input], [input]])
  expect(database.get('c-80')?.messages[0].content).toBe('Original history 80')
})

it('does not accept a stale old title when an unloaded row is renamed while its page is read', async () => {
  const page = deferred<ConversationHistoryPage>()
  const started = deferred<void>()
  const stale = row(database.get('c-30')!)
  const browse = jest.mocked(persistence.loadHistoryPage)
  browse.mockImplementationOnce(() => { started.resolve(); return page.promise })
  const chat = useChatStore.getState
  const paging = chat().loadMore()
  await started.promise
  await expect(chat().rename(stale.id, 'Persisted new title')).resolves.toBe(true)
  page.resolve({ rows: [stale], hasMore: false })
  expect(await paging).toBe(true)
  expect(chat().historyRows.find(item => item.id === stale.id)?.title).toBe('Persisted new title')
  expect(browse.mock.calls).toEqual([[{ limit: 40, cursor: 'older' }], [{ limit: 40, cursor: 'older' }]])
  expect(persistence.loadRecord).not.toHaveBeenCalled()
})

it.each([0, 1, 2, 3, 4])('does not reinsert a deleted row when page and write settle %i microtasks apart', async gap => {
  const id = 'c-41'
  const stale = row(database.get(id)!)
  const page = deferred<ConversationHistoryPage>()
  const readStarted = deferred<void>()
  const deleteStarted = deferred<void>()
  const commit = deferred<void>()
  jest.mocked(persistence.loadHistoryPage).mockImplementationOnce(() => { readStarted.resolve(); return page.promise })
  jest.mocked(persistence.deleteRecord).mockImplementationOnce(async id => {
    deleteStarted.resolve()
    await commit.promise
    database.delete(id)
  })

  const chat = useChatStore.getState
  const paging = chat().loadMore()
  await readStarted.promise
  const deleting = chat().delete(id)
  await deleteStarted.promise
  page.resolve({ rows: [stale], hasMore: false })
  for (let step = 0; step < gap; step++) await Promise.resolve()
  commit.resolve()
  await Promise.all([paging, deleting])
  expect(database.has(id)).toBe(false)
  expect(chat().historyRows.some(item => item.id === id)).toBe(false)
})

it('retains the saved title when a rename and regular history refresh both fail', async () => {
  const failure = new Error('database unavailable')
  const chat = useChatStore.getState
  const current = chat().getCurrent()!
  const renameStarted = deferred<void>()
  const commit = deferred<void>()
  renameRecord.mockImplementationOnce(async () => {
    renameStarted.resolve()
    await commit.promise
    throw failure
  })
  jest.mocked(persistence.loadHistoryPage).mockRejectedValueOnce(failure)

  const renaming = chat().rename(current.id, 'Uncommitted title')
  await renameStarted.promise
  expect(chat().getCurrent()?.title).toBe(current.title)
  const refreshing = chat().load().catch(error => error)
  commit.resolve()
  expect(await renaming).toBe(false)
  expect(await refreshing).toBe(failure)
  expect(chat().getCurrent()?.title).toBe(current.title)
  expect(database.get(current.id)?.title).toBe(current.title)
})

it.each([false, true])('saves the final answer with only a committed rename (commits: %s)', async commits => {
  const state = useChatStore.getState
  const initial = database.get('c-0')!
  const streaming = { ...initial, messages: [{ ...initial.messages[0], role: 'assistant' as const, status: 'streaming' as const }] }
  database.set(streaming.id, streaming)
  useChatStore.setState({ conversations: [streaming] })
  const started = deferred<void>()
  const finish = deferred<void>()
  renameRecord.mockImplementationOnce(async (id, title, updatedAt) => {
    started.resolve()
    await finish.promise
    if (!commits) throw new Error('database temporarily unavailable')
    database.set(id, { ...streaming, title, updatedAt })
    return true
  })
  const requestedTitle = 'Renamed while waiting for the answer'
  const clock = jest.spyOn(Date, 'now').mockReturnValue(10_000)
  try {
    const renaming = state().rename(streaming.id, requestedTitle)
    await started.promise
    clock.mockReturnValue(10_100)
    state().updateMessage(streaming.id, streaming.messages[0].id, { status: 'done', content: 'The completed answer' })
    finish.resolve()
    await expect(renaming).resolves.toBe(commits)
    const reopened = await loadConversationRecord(streaming.id)
    const title = commits ? requestedTitle : streaming.title
    for (const conversation of [state().getCurrent(), reopened]) {
      expect(conversation).toMatchObject({ title, updatedAt: 10_100,
        messages: [{ content: 'The completed answer', status: 'done' }] })
    }
    expect(state().historyRows.find(row => row.id === streaming.id)?.title).toBe(title)
    expect(renameRecord).toHaveBeenCalledTimes(1)
    expect(persistence.saveRecord).toHaveBeenCalledTimes(1)
    expect(persistence.loadRecord).toHaveBeenCalledTimes(1) // only the explicit reopen
  } finally { clock.mockRestore() }
})

it.each(['update', 'trim', 'trim at end'] as const)('leaves history untouched for a no-op message %s', async action => {
  const state = useChatStore.getState()
  const chat = state.getCurrent()!
  if (action === 'update') state.updateMessage(chat.id, 'removed-answer', { content: 'Late reply', status: 'done' })
  else state.trimAfterMessage(chat.id, action === 'trim' ? 'removed-answer' : chat.messages[0].id)

  const reopened = await loadConversationRecord(chat.id)
  expect(reopened?.updatedAt).toBe(chat.updatedAt)
  expect(useChatStore.getState().conversations).toBe(state.conversations)
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(JSON.stringify([...database])).toBe(original)
})

it('ignores edits targeting a pending user turn until its first save commits', async () => {
  const state = useChatStore.getState()
  const chat = state.getCurrent()!
  const message = record(1).messages[0]
  const sending = state.commitUserMessage(chat.id, message)
  state.updateMessage(chat.id, message.id, { content: 'Premature edit' })
  state.trimAfterMessage(chat.id, message.id)
  await sending

  const reopened = await loadConversationRecord(chat.id)
  expect(reopened?.messages).toEqual([...chat.messages, message])
  expect(useChatStore.getState().getCurrent()?.messages.at(-1)).toBe(message)
  expect(persistence.saveRecord).toHaveBeenCalledTimes(1)
})

it('discards a pending turn when trimming to the last visible message', async () => {
  const state = useChatStore.getState()
  const chat = state.getCurrent()!
  const sending = state.commitUserMessage(chat.id, record(1).messages[0])
  state.trimAfterMessage(chat.id, chat.messages[0].id)
  await sending

  const reopened = await loadConversationRecord(chat.id)
  expect(reopened?.messages).toEqual(chat.messages)
  expect(useChatStore.getState().getCurrent()?.messages).toEqual(chat.messages)
  expect(persistence.saveRecord).toHaveBeenCalledTimes(2)
})

it('persists a trimmed transcript without replacing unloaded history', async () => {
  const first = record(0)
  const conversation = { ...first, messages: [...first.messages, ...record(1).messages] }
  database.set(first.id, conversation)
  useChatStore.setState({ conversations: [conversation] })
  const otherRecords = [...database.values()].slice(1)

  useChatStore.getState().trimAfterMessage(first.id, first.messages[0].id)
  const reopened = await loadConversationRecord(first.id)
  expect(reopened?.messages).toEqual(first.messages)
  expect(useChatStore.getState().getCurrent()?.messages).toEqual(first.messages)
  expect(persistence.saveRecord).toHaveBeenCalledTimes(1)
  expect(persistence.saveRecord).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }))
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
  expect([...database.values()].slice(1)).toEqual(otherRecords)
})

it('saves a queued first turn with the last successful title when the next rename fails', async () => {
  const state = useChatStore.getState
  const chat = { ...database.get('c-0')!, title: '', messages: [] }
  database.set(chat.id, chat)
  useChatStore.setState({ conversations: [chat] })
  const started = deferred<void>()
  const finish = deferred<void>()
  renameRecord.mockImplementationOnce(async (id, title, updatedAt) => {
    started.resolve()
    await finish.promise
    database.set(id, { ...chat, title, updatedAt })
    return true
  }).mockRejectedValueOnce(new Error('database temporarily unavailable'))

  const committedTitle = 'Chosen title'
  const first = state().rename(chat.id, committedTitle)
  await started.promise
  const second = state().rename(chat.id, 'Failed title')
  const message = { id: 'new-turn', role: 'user', content: 'First message', timestamp: Date.now(), status: 'done' } as const
  const sending = state().commitUserMessage(chat.id, message)
  finish.resolve()
  const [renamed, failed, saved] = await Promise.all([first, second, sending])
  expect([renamed, failed]).toEqual([true, false])
  for (const conversation of [saved, database.get(chat.id), state().getCurrent()]) {
    expect(conversation).toMatchObject({ title: committedTitle, messages: [message] })
  }
  expect(persistence.saveRecord).toHaveBeenCalledTimes(1)
  expect(persistence.loadRecord).not.toHaveBeenCalled()
})

it('restores the committed title if clearing history after an admitted rename fails', async () => {
  const state = useChatStore.getState
  const chat = state().getCurrent()!
  const started = deferred<void>()
  const finish = deferred<void>()
  renameRecord.mockImplementationOnce(async (id, title, updatedAt) => {
    started.resolve()
    await finish.promise
    database.set(id, { ...chat, title, updatedAt })
    return true
  })
  const failure = new Error('clear failed')
  jest.mocked(persistence.replaceRecords).mockRejectedValueOnce(failure)
  const title = 'Title before clear'
  const renaming = state().rename(chat.id, title)
  await started.promise
  const clearing = state().clearAll().catch(error => error)
  finish.resolve()
  await expect(renaming).resolves.toBe(true)
  await expect(clearing).resolves.toBe(failure)
  expect(state().getCurrent()).toEqual(database.get(chat.id))
  expect(state().historyRows.find(row => row.id === chat.id)?.title).toBe(title)
})

it('does not copy a queued rename to later saves of a replacement record with the same ID', async () => {
  const state = useChatStore.getState
  const chat = state().getCurrent()!
  const started = deferred<void>()
  const finish = deferred<void>()
  renameRecord.mockImplementationOnce(async (id, title, updatedAt) => {
    started.resolve()
    await finish.promise
    database.set(id, { ...chat, title, updatedAt })
    return true
  })

  const renaming = state().rename(chat.id, 'Title of old conversation')
  await started.promise
  const replacement = { ...chat, title: 'Replacement title', messages: [{ ...chat.messages[0], id: 'replacement-message' }] }
  state().importData([replacement])
  state().updateMessage(chat.id, 'replacement-message', { content: 'Edited replacement' })
  finish.resolve()
  await expect(renaming).resolves.toBe(true)
  const reopened = await loadConversationRecord(chat.id)
  for (const conversation of [reopened, state().getCurrent()]) {
    expect(conversation).toMatchObject({ title: replacement.title,
      messages: [{ id: 'replacement-message', content: 'Edited replacement' }] })
  }
})

it('keeps an unloaded browse row unchanged when its rename or delete fails', async () => {
  const failure = new Error('database unavailable')
  const chat = useChatStore.getState
  const before = chat().historyRows
  renameRecord.mockRejectedValueOnce(failure)
  jest.mocked(persistence.deleteRecord).mockRejectedValueOnce(failure)
  await expect(chat().rename('c-30', 'Unsaved title')).resolves.toBe(false)
  await expect(chat().delete('c-30')).resolves.toBe(false)
  expect(chat().historyRows).toBe(before)
  expect(persistence.loadRecord).not.toHaveBeenCalled()
})

it('keeps the selected conversation visible after a failed delete and permits retry without reloading', async () => {
  const id = 'c-0'
  const selected = useChatStore.getState().getCurrent()
  jest.mocked(persistence.deleteRecord).mockRejectedValueOnce(new Error('database unavailable'))
  await expect(useChatStore.getState().delete(id)).resolves.toBe(false)
  expect(useChatStore.getState()).toMatchObject({ currentId: id, error: 'storage.sqliteSyncFailed' })
  expect(useChatStore.getState().conversations.find(value => value.id === id)).toEqual(selected)
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
  expect(JSON.stringify([...database])).toBe(original)

  const expected = JSON.stringify([...database].filter(([key]) => key !== id))
  await expect(useChatStore.getState().delete(id)).resolves.toBe(true)
  expect(database.size).toBe(80)
  expect(JSON.stringify([...database])).toBe(expected)
  expect(useChatStore.getState().conversations.some(value => value.id === id)).toBe(false)
  expect(persistence.deleteRecord).toHaveBeenCalledTimes(2)
  expect(persistence.loadHistoryPage).not.toHaveBeenCalled()
  expect(persistence.loadRecord).not.toHaveBeenCalled()
})

it('does not replace a selection the user makes while a durable delete is pending', async () => {
  const started = deferred<void>()
  const commit = deferred<void>()
  jest.mocked(persistence.deleteRecord).mockImplementationOnce(async id => {
    started.resolve()
    await commit.promise
    database.delete(id)
  })

  const deletion = useChatStore.getState().delete('c-0')
  await started.promise
  useChatStore.setState({ conversations: [...useChatStore.getState().conversations, database.get('c-2')!] })
  useChatStore.getState().select('c-2')
  commit.resolve()
  await expect(deletion).resolves.toBe(true)
  await settled()

  expect(useChatStore.getState().currentId).toBe('c-2')
  expect(jest.mocked(persistence.writeActiveSelection).mock.calls).toEqual([['c-2']])
  expect(useChatStore.getState().conversations.some(value => value.id === 'c-0')).toBe(false)
})

it.each(['locked', 'missing'] as const)('rejects configuration edits without saving a %s conversation', async reason => {
  const state = useChatStore.getState()
  const id = reason === 'locked' ? 'c-0' : 'missing'
  const unlock = reason === 'locked' ? lockConversation(id) : undefined
  try {
    expect(state.updateConversation(id, { systemPrompt: 'Rejected skill' })).toBe(false)
    await settled()
    expectNoHydrationOrFullWrite(state.conversations)
  } finally { unlock?.() }
})

it('blocks optimistic transcript and configuration edits during a restore that rolls back', async () => {
  const chat = useChatStore.getState
  const current = chat().getCurrent()!
  const writeStarted = deferred<void>()
  const releaseWrite = deferred<void>()
  const restoreStarted = deferred<void>()
  const rollBack = deferred<void>()
  const failure = new Error('restore rolled back')
  const save = jest.mocked(persistence.saveRecord)
  save.mockImplementationOnce(async value => {
    writeStarted.resolve()
    await releaseWrite.promise
    database.set(value.id, value)
  })

  chat().updateConversation(current.id, { systemPrompt: 'Saved before restore' })
  await writeStarted.promise
  const restore = jest.fn(async () => {
    restoreStarted.resolve()
    await rollBack.promise
    throw failure
  })
  const restoring = withConversationStoreRestore(restore).catch(error => error)
  try {
    await settled()
    expect(restore).not.toHaveBeenCalled()
    releaseWrite.resolve()
    await restoreStarted.promise

    const before = chat().getCurrent()!
    const stored = database.get(current.id)!
    expect(stored.systemPrompt).toBe('Saved before restore')
    expect(chat().updateConversation(current.id, { systemPrompt: 'Blocked configuration' })).toBe(false)
    chat().updateMessage(current.id, current.messages[0].id, { content: 'Blocked transcript edit' })
    expect(chat().getCurrent()).toMatchObject({ systemPrompt: before.systemPrompt, messages: before.messages })
    expect(save).toHaveBeenCalledTimes(1)

    rollBack.resolve()
    expect(await restoring).toBe(failure)
    expect(chat().updateConversation(current.id, { maxTokens: 768 })).toBe(true)
    await expect(loadConversationRecord(current.id)).resolves.toMatchObject({
      maxTokens: 768, systemPrompt: stored.systemPrompt, messages: stored.messages,
    })
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    releaseWrite.resolve()
    rollBack.resolve()
    await restoring
    await loadConversationRecord(current.id)
  }
})

it.each([
  ['single delete', true], ['single delete', false], ['bulk clear', true], ['bulk clear', false],
] as const)('acknowledges a durable user turn before %s settles (commits: %s)', async (kind, commits) => {
  const writeStarted = deferred<void>()
  const releaseWrite = deferred<void>()
  const removalStarted = deferred<void>()
  const releaseRemoval = deferred<void>()
  const failure = new Error('removal failed')
  const conversation = useChatStore.getState().getCurrent()!
  const content = 'A single durable turn'
  const draftSubmissionId = 'composer-overlapping-history-removal'
  const onUserMessageCommitted = jest.fn<void, [string]>()
  jest.mocked(persistence.saveRecord).mockImplementationOnce(async value => {
    writeStarted.resolve()
    await releaseWrite.promise
    database.set(value.id, value)
  })
  const finishRemoval = async () => {
    removalStarted.resolve()
    await releaseRemoval.promise
    if (!commits) throw failure
  }
  jest.mocked(persistence.deleteRecord).mockImplementationOnce(async id => {
    await finishRemoval()
    database.delete(id)
  })
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async () => {
    await finishRemoval()
    database.clear()
  })

  let sendSettled = false
  const sending = sendConversationMessage({ conversation, content, draftSubmissionId, onUserMessageCommitted })
    .then(() => undefined, (error: unknown) => error)
    .finally(() => { sendSettled = true })
  await writeStarted.promise
  const removing = kind === 'single delete' ? useChatStore.getState().delete(conversation.id)
    : useChatStore.getState().clearAll().then(() => true, () => false)
  await settled()
  const acknowledgedBeforeWrite = onUserMessageCommitted.mock.calls.length
  releaseWrite.resolve()
  await removalStarted.promise
  await settled()
  const acknowledgementsBeforeRemoval = [...onUserMessageCommitted.mock.calls]
  const settledBeforeRemoval = sendSettled
  const dispatchedBeforeRemoval = jest.mocked(dispatchConversationMessageRuntime).mock.calls.length
  releaseRemoval.resolve()
  const [removed, sendResult] = await Promise.all([removing, sending])

  expect(removed).toBe(commits)
  expect(acknowledgedBeforeWrite).toBe(0)
  expect(acknowledgementsBeforeRemoval).toEqual([[draftSubmissionId]])
  expect(onUserMessageCommitted).toHaveBeenCalledTimes(1)
  expect(settledBeforeRemoval).toBe(false)
  expect(dispatchedBeforeRemoval).toBe(0)
  if (commits) {
    expect(sendResult).toEqual(new Error('conversation_user_projection_missing'))
    expect(dispatchConversationMessageRuntime).not.toHaveBeenCalled()
    expect(database.has(conversation.id)).toBe(false)
  } else {
    expect(sendResult).toBeUndefined()
    expect(dispatchConversationMessageRuntime).toHaveBeenCalledTimes(1)
    expect(database.get(conversation.id)?.messages.filter(message => message.id === draftSubmissionId))
      .toEqual([expect.objectContaining({ role: 'user', content })])
  }
})

it.each(['structured', 'ordinary'] as const)('acknowledges a saved %s turn without dispatching it for a newer question', async mode => {
  const chat = useChatStore.getState
  const conversation = chat().getCurrent()!
  const writing = deferred<void>(), release = deferred<void>()
  jest.mocked(persistence.saveRecord).mockImplementationOnce(async value => {
    writing.resolve()
    await release.promise
    database.set(value.id, value)
  })
  const onUserMessageCommitted = jest.fn()
  const sending = sendConversationMessage({ conversation, content: 'Earlier request', draftSubmissionId: 'first',
    onUserMessageCommitted, requestedOutput: mode === 'structured' ? 'work-artifact' : 'reply' })
  await writing.promise
  const later = chat().addMessage(conversation.id, {
    id: 'second', role: 'user', content: 'Different question', timestamp: 2, status: 'done',
  })
  release.resolve()
  await expect(sending).rejects.toThrow('conversation_answer_target_changed')
  await later
  expect(onUserMessageCommitted.mock.calls).toEqual([['first']])
  expect(dispatchConversationMessageRuntime).not.toHaveBeenCalled()
  expect((await loadConversationRecord(conversation.id))?.messages.slice(-2).map(item => item.id)).toEqual(['first', 'second'])
})

it.each(['structured', 'ordinary'] as const)('uses edited history for a %s reply queued behind a held user save', async mode => {
  const chat = useChatStore.getState
  const conversation: Conversation = { ...chat().getCurrent()!, messages: [
    { id: 'old-user', role: 'user', content: 'Earlier request', timestamp: 1, status: 'done' },
    { id: 'old-answer', role: 'assistant', content: 'Earlier answer', timestamp: 2, status: 'done' },
  ] }
  database.set(conversation.id, conversation)
  useChatStore.setState({ conversations: [conversation] })
  const writeStarted = deferred<void>()
  const releaseWrite = deferred<void>()
  jest.mocked(persistence.saveRecord).mockImplementationOnce(async value => {
    writeStarted.resolve()
    await releaseWrite.promise
    database.set(value.id, value)
  })

  const decisionMessageIds: string[][] = []
  const ordinaryMessageIds: string[][] = []
  const reportError = jest.fn((message: string) => chat().setError(message))
  const startAssistantReply = jest.fn(async (conversationId: string) => {
    ordinaryMessageIds.push(chat().conversations.find(value => value.id === conversationId)!.messages.map(message => message.id))
  })
  const startChatWorkflowRun = jest.fn<
    ReturnType<ConversationChatWorkflowReplyStartDependencies['startChatWorkflowRun']>,
    Parameters<ConversationChatWorkflowReplyStartDependencies['startChatWorkflowRun']>
  >().mockReturnValue({
    runId: 'workflow-run', completion: Promise.resolve({ ok: true, value: { status: 'succeeded' } }),
  } as unknown as ReturnType<ConversationChatWorkflowReplyStartDependencies['startChatWorkflowRun']>)
  const dependencies: ConversationChatWorkflowReplyStartDependencies = {
    clock: { now: () => 3 }, createMessageId: () => 'new-answer', createAbortController: () => new AbortController(),
    stopConversation: jest.fn(), addMessage: (id, message) => { void chat().addMessage(id, message) },
    getConversation: id => chat().conversations.find(value => value.id === id),
    getMessage: (id, messageId) => chat().conversations.find(value => value.id === id)?.messages.find(message => message.id === messageId),
    updateMessage: (id, messageId, updates) => chat().updateMessage(id, messageId, updates),
    removeMessage: (id, messageId) => chat().removeMessage(id, messageId),
    startConversationTaskActivity: jest.fn(), bindConversationTaskCancellation: () => () => undefined,
    finishConversationTaskActivity: jest.fn(), getActiveStream: () => undefined,
    setActiveStream: jest.fn(), clearActiveStream: jest.fn(), commitStreamingText: jest.fn(),
    commitStreamingTraces: jest.fn(), clearStreaming: jest.fn(), readSettings: () => ({} as Settings),
    resolveRunLimits: () => DEFAULT_WORKFLOW_RUN_LIMITS, retrieveContext: jest.fn(),
    createChatWorkflowRuntime: () => ({ workflowCheckpoints: {} }) as ReturnType<ConversationChatWorkflowReplyStartDependencies['createChatWorkflowRuntime']>,
    startChatWorkflowRun, resolveChatWorkflowReply: jest.fn(), startOrdinaryReply: startAssistantReply,
    classifyChatError: () => 'unknown', toUserFacingError: value => value, sendFailedFallback: () => 'reply-start-failed',
    reportError, buildEstimatedUsage: jest.fn(), estimateTextTokens: () => 1,
  }
  const dispatch = createConversationReplyDispatchController({
    normalizeContent: content => content.trim(), readSettings: dependencies.readSettings,
    resolveDecisionContext: async value => {
      decisionMessageIds.push(value.messages.map(message => message.id))
      return {}
    },
    resolveWorkflowRunLimits: dependencies.resolveRunLimits,
    startWorkflowReply: createConversationChatWorkflowReplyStarter(dependencies),
    startAssistantReply, reportError, sendFailedFallback: dependencies.sendFailedFallback,
  })
  jest.mocked(dispatchConversationMessageRuntime).mockImplementationOnce(input => dispatch.dispatch(input))

  const sending = sendConversationMessage({ conversation, content: 'Current request', draftSubmissionId: 'new-user',
    ...(mode === 'structured' ? { requestedOutput: 'work-artifact' as const } : {}) })
  await writeStarted.promise
  const removed = chat().removeMessages(conversation.id, new Set(['old-user']))
  releaseWrite.resolve()
  await expect(sending).resolves.toBeUndefined()
  await settled()
  const stored = await loadConversationRecord(conversation.id)
  const latestIds = ['old-answer', 'new-user']

  expect(removed).toBe(1)
  expect(stored?.messages.filter(message => message.id !== 'new-answer').map(message => message.id)).toEqual(latestIds)
  expect(chat().getCurrent()?.messages.filter(message => message.id !== 'new-answer').map(message => message.id)).toEqual(latestIds)
  expect({
    decisionMessageIds,
    workflowStarts: startChatWorkflowRun.mock.calls.map(([input]) => ({
      conversationMessageIds: input.conversationMessageIds, requestMessageId: input.requestMessageId,
    })),
    ordinaryMessageIds,
    errors: reportError.mock.calls.map(([message]) => message),
  }).toEqual({
    decisionMessageIds: mode === 'structured' ? [latestIds] : [],
    workflowStarts: mode === 'structured' ? [{ conversationMessageIds: latestIds, requestMessageId: 'new-user' }] : [],
    ordinaryMessageIds: mode === 'ordinary' ? [latestIds] : [],
    errors: [],
  })
})

it('does not resurrect a deleted record when a rename and message save arrive during deletion', async () => {
  const id = 'c-0'
  const started = deferred<void>()
  const commit = deferred<void>()
  jest.mocked(persistence.deleteRecord).mockImplementationOnce(async conversationId => {
    started.resolve()
    await commit.promise
    database.delete(conversationId)
  })

  const deletion = useChatStore.getState().delete(id)
  await started.promise
  const rename = useChatStore.getState().rename(id, 'Late title')
  useChatStore.getState().updateMessage(id, 'm-0', { content: 'Late message update' })
  commit.resolve()
  await expect(deletion).resolves.toBe(true)
  await expect(rename).resolves.toBe(false)
  await settled()

  expect(database.has(id)).toBe(false)
  expect(useChatStore.getState().conversations.some(value => value.id === id)).toBe(false)
})

it('does not publish a first page requested after clear starts but before it commits', async () => {
  const replacementStarted = deferred<void>()
  const finishReplacement = deferred<void>()
  const finishPage = deferred<void>()
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async records => {
    replacementStarted.resolve()
    await finishReplacement.promise
    database = new Map(records.map(value => [value.id, value]))
  })
  jest.mocked(persistence.loadHistoryPage).mockImplementationOnce(async () => {
    const rows = [...database.values()].slice(0, 40).map(row)
    await finishPage.promise
    return { rows, hasMore: rows.length > 0 }
  })

  const clearing = useChatStore.getState().clearAll()
  await replacementStarted.promise
  const refresh = useChatStore.getState().load()
  let refreshSettled = false
  void refresh.then(() => { refreshSettled = true })
  await settled()
  const settledWhileClearing = refreshSettled
  finishReplacement.resolve()
  await clearing
  finishPage.resolve()
  await refresh

  expect(database.size).toBe(0)
  expect(useChatStore.getState().conversations.map(value => value.id)).toEqual([])
  expect(useChatStore.getState()).toMatchObject({ currentId: null, isLoading: false, historyHasMore: false })
  expect(persistence.writeActiveSelection).not.toHaveBeenCalledWith('c-0')
  expect(settledWhileClearing).toBe(false)
  expect(persistence.loadHistoryPage).not.toHaveBeenCalled()

  // A separate refresh after clear is a real read, not a permanently latched no-op.
  await useChatStore.getState().load()
  expect(persistence.loadHistoryPage).toHaveBeenCalledTimes(1)
})

it('preserves a draft restored by a failed clear when a refresh was requested during it', async () => {
  const draft = useChatStore.getState().createDraft('fixture', 'model')
  const replacementStarted = deferred<void>()
  const finishReplacement = deferred<void>()
  const failure = new Error('database unavailable')
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async () => {
    replacementStarted.resolve()
    await finishReplacement.promise
    throw failure
  })

  const clearing = useChatStore.getState().clearAll().catch(error => error)
  await replacementStarted.promise
  const refresh = useChatStore.getState().load()
  finishReplacement.resolve()
  expect(await clearing).toBe(failure)
  await refresh

  expect(useChatStore.getState().currentId).toBe(draft)
  expect(useChatStore.getState().draftConversationIds.has(draft)).toBe(true)
  expect(useChatStore.getState().conversations.some(value => value.id === draft)).toBe(true)
  expect(useChatStore.getState().error).toBe('storage.sqliteSyncFailed')
  expect(JSON.stringify([...database])).toBe(original)
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
  expect(persistence.loadHistoryPage).not.toHaveBeenCalled()
})

it.each(['commits', 'rejects'] as const)('resolves addressed and paged reads against the settled clear when it %s', async outcome => {
  const replacementStarted = deferred<void>()
  const finishReplacement = deferred<void>()
  const finishSelection = deferred<void>()
  const selectionStarted = deferred<void>()
  const failure = new Error('database unavailable')
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async records => {
    replacementStarted.resolve()
    await finishReplacement.promise
    if (outcome === 'rejects') throw failure
    database = new Map(records.map(value => [value.id, value]))
  })
  jest.mocked(persistence.writeActiveSelection).mockImplementationOnce(async () => {
    selectionStarted.resolve()
    await finishSelection.promise
  })
  jest.mocked(persistence.loadHistoryPage).mockImplementationOnce(async input => ({
    rows: input?.cursor === 'older' ? [...database.values()].slice(40, 80).map(row) : [], hasMore: false,
  }))

  const clearing = useChatStore.getState().clearAll().catch(error => error)
  await replacementStarted.promise
  const opening = useChatStore.getState().ensureLoaded('c-80')
  const paging = useChatStore.getState().loadMore()
  const abortedOpen = new AbortController()
  const cancelled = useChatStore.getState().ensureLoaded('c-79', abortedOpen.signal)
  abortedOpen.abort()
  finishReplacement.resolve()
  if (outcome === 'commits') await selectionStarted.promise
  await settled()
  const readBeforeClearFinished = jest.mocked(persistence.loadRecord).mock.calls.length
    + jest.mocked(persistence.loadHistoryPage).mock.calls.length
  finishSelection.resolve()
  const [clearResult, opened, paged, cancelledOpen] = await Promise.all([clearing, opening, paging, cancelled])

  if (outcome === 'commits') expect(readBeforeClearFinished).toBe(0)
  else expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
  expect(cancelledOpen).toBe(false)
  expect(persistence.loadRecord).not.toHaveBeenCalledWith('c-79', expect.anything())
  expect(clearResult).toBe(outcome === 'rejects' ? failure : undefined)
  expect(opened).toBe(outcome === 'rejects')
  expect(paged).toBe(outcome === 'rejects')
  expect(useChatStore.getState().historyPageFailed).toBe(false)
  expect(useChatStore.getState().conversations.some(value => value.id === 'c-80')).toBe(outcome === 'rejects')
  expect(useChatStore.getState().conversations.some(value => value.id === 'c-40')).toBe(false)
  expect(useChatStore.getState().historyRows.some(value => value.id === 'c-40')).toBe(outcome === 'rejects')
})

it('allows a fresh first page after clear without waiting for an older in-flight page', async () => {
  const oldPage = deferred<ConversationHistoryPage>()
  const freshPage = deferred<ConversationHistoryPage>()
  const stale = [row(database.get('c-0')!)]
  const earlyReadStarted = deferred<void>()
  const nextReadStarted = deferred<void>()
  jest.mocked(persistence.loadHistoryPage)
    .mockImplementationOnce(() => { earlyReadStarted.resolve(); return oldPage.promise })
    .mockImplementationOnce(() => { nextReadStarted.resolve(); return freshPage.promise })
  const beforeClear = useChatStore.getState().load()
  await earlyReadStarted.promise
  await useChatStore.getState().clearAll()
  const afterClear = useChatStore.getState().load()
  await nextReadStarted.promise
  const reads = jest.mocked(persistence.loadHistoryPage).mock.calls.length

  oldPage.resolve({ rows: stale, hasMore: true, nextCursor: 'stale' })
  await beforeClear
  const isFreshPageStillLoading = useChatStore.getState().isLoading
  freshPage.resolve({ rows: [], hasMore: false })
  await afterClear

  expect(reads).toBe(2)
  expect(isFreshPageStillLoading).toBe(true)
  expect(useChatStore.getState()).toMatchObject({ historyRows: [], currentId: null, historyHasMore: false, isLoading: false })
  expect(useChatStore.getState().conversations).toEqual([])
})

it('reports a failed new-record save without replacing any older history', async () => {
  ;(persistence.saveRecord as jest.Mock).mockRejectedValueOnce(new Error('database unavailable'))
  useChatStore.getState().create('fixture', 'model')
  await settled()
  expect(useChatStore.getState().error).toBe('storage.sqliteSyncFailed')
  expect(JSON.stringify([...database])).toBe(original)
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
})

import type { Conversation } from '@/types/chatContracts'
import type { ConversationHistoryPage, ConversationStorePersistencePort } from '@/modules/conversations'
import { bindConversationStorePersistence, releaseConversationStorePersistence } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from './chatStore'
import { abortAllStreams, hasActiveStream, registerStreamAborter, setActiveStream } from '@/services/chatStreamLifecycle'
import { cancelAllConversationAssistantDetachedWork } from '@/bootstrap/conversationAssistantDetachedWorkRegistry'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { useChatStreamingStore } from './chatStreamingStore'

jest.mock('./settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('yaml', () => ({ parseDocument: jest.fn() }))
jest.mock('@/services/chatStreamLifecycle', () => ({
  ...jest.requireActual('@/services/chatStreamLifecycle'),
  abortAllStreams: jest.fn(), abortStream: jest.fn(),
}))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({
  cancelAllConversationAssistantDetachedWork: jest.fn(), cancelConversationAssistantDetachedWork: jest.fn(),
}))

const record = (id: string): Conversation => ({
  id, title: id, providerId: 'fixture', model: 'model', systemPrompt: '', temperature: 0.3, maxTokens: 512,
  generationParameterOverrides: {}, messages: [{ id: id + '-message', role: 'user', content: 'Fixture', timestamp: 1, status: 'done' }],
  createdAt: 1, updatedAt: 1,
})
const row = ({ id, title, updatedAt }: Conversation) => ({ id, title, updatedAt, preview: 'Fixture' })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
let persistence: ConversationStorePersistencePort
let database: Conversation[]

beforeEach(() => {
  jest.clearAllMocks()
  database = [record('visible'), record('not-loaded')]
  persistence = {
    loadHistoryPage: jest.fn(async () => ({ rows: database.slice(0, 1).map(row), hasMore: database.length > 1 })),
    loadRecord: jest.fn(async id => database.find(item => item.id === id)),
    saveRecord: jest.fn(async record => { database = [...database.filter(item => item.id !== record.id), record] }),
    deleteRecord: jest.fn(async () => undefined), replaceRecords: jest.fn(async records => { database = [...records] }),
    readActiveSelection: jest.fn(async () => 'visible'),
    writeActiveSelection: jest.fn(async () => undefined),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [database[0]], draftConversationIds: new Set(), currentId: 'visible',
    historyRows: [row(database[0])], hasLoadedHistoryPage: true, isLoading: false, error: 'previous chat error',
    historyCursor: 'next', historyHasMore: true, historyLoadingMore: false, historyPageFailed: false })
})
afterEach(() => {
  registerStreamAborter(null)
  jest.requireActual<typeof import('@/services/chatStreamLifecycle')>('@/services/chatStreamLifecycle').abortAllStreams()
  releaseConversationStorePersistence(persistence)
})

function startBufferedReply(): AbortController {
  const conversation: Conversation = { ...database[0], messages: [...database[0].messages, {
    id: 'live-response', role: 'assistant', content: 'Saved prefix', responseText: 'Saved prefix',
    timestamp: 2, startedAt: 2, status: 'streaming',
  }] }
  database = [conversation, ...database.slice(1)]
  useChatStore.setState({ conversations: [conversation] })
  const controller = new AbortController()
  registerStreamAborter(stopConversationMessage)
  setActiveStream(conversation.id, { controller, messageId: 'live-response' })
  const streaming = useChatStreamingStore.getState()
  streaming.setStreaming(conversation.id, 'live-response')
  streaming.appendContent(conversation.id, 'live-response', 'Saved prefix and the buffered ending')
  streaming.upsertTrace(conversation.id, 'live-response', {
    id: 'buffered-trace', type: 'system', title: 'Buffered progress', status: 'done', startedAt: 2,
  })
  jest.mocked(abortAllStreams).mockImplementationOnce(
    jest.requireActual<typeof import('@/services/chatStreamLifecycle')>('@/services/chatStreamLifecycle').abortAllStreams,
  )
  return controller
}

it('deletes records beyond the loaded page, stops active work, and waits for durable deletion', async () => {
  const commit = deferred<void>()
  const replace = persistence.replaceRecords as jest.Mock
  replace.mockImplementationOnce(async () => { await commit.promise; database = [] })
  let settled = false
  const deletion = useChatStore.getState().clearAll().then(() => { settled = true })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(database).toHaveLength(2)
  const selectionWritesBeforeCommit = jest.mocked(persistence.writeActiveSelection).mock.calls.length
  expect(abortAllStreams).toHaveBeenCalledTimes(1)
  expect(cancelAllConversationAssistantDetachedWork).toHaveBeenCalledTimes(1)
  commit.resolve()
  await deletion
  expect(selectionWritesBeforeCommit).toBe(0)
  expect(database).toEqual([])
  expect(replace).toHaveBeenCalledWith([])
  expect(persistence.writeActiveSelection).toHaveBeenCalledWith(null)
  expect(useChatStore.getState()).toMatchObject({ conversations: [], historyRows: [], hasLoadedHistoryPage: true,
    currentId: null, historyHasMore: false, historyCursor: null, error: null })
})

it('waits for the explicit local-data reset instead of using ordinary history replacement', async () => {
  const reset = jest.fn(async () => { database = [] })
  persistence.resetRecords = reset
  reset.mockRejectedValueOnce(new Error('receipt reset unavailable'))

  await expect(useChatStore.getState().clearAll('local-data-reset')).rejects.toThrow('receipt reset unavailable')
  expect(database).toHaveLength(2)
  expect(persistence.replaceRecords).not.toHaveBeenCalled()
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()

  await useChatStore.getState().clearAll('local-data-reset')
  expect(database).toEqual([])
  expect(reset).toHaveBeenCalledTimes(2)
  expect(persistence.writeActiveSelection).toHaveBeenCalledWith(null)
})

it.each(['initial', 'older-page'] as const)('does not resurrect deleted records from a pending %s read', async source => {
  const page = deferred<ConversationHistoryPage>()
  const started = deferred<void>()
  const stale = database.map(row)
  jest.mocked(persistence.loadHistoryPage).mockImplementationOnce(() => { started.resolve(); return page.promise })
  const loading = source === 'initial' ? useChatStore.getState().load() : useChatStore.getState().loadMore()
  await started.promise
  await useChatStore.getState().clearAll()
  page.resolve({ rows: stale, hasMore: true, nextCursor: 'old-page' })
  await loading
  expect(database).toEqual([])
  expect(useChatStore.getState()).toMatchObject({ conversations: [], historyRows: [], currentId: null, isLoading: false, historyHasMore: false })
})

it('reports a failed transaction and keeps the visible history available to retry', async () => {
  ;(persistence.replaceRecords as jest.Mock).mockRejectedValueOnce(new Error('database unavailable'))
  await expect(useChatStore.getState().clearAll()).rejects.toThrow('database unavailable')
  expect(database).toHaveLength(2)
  expect(useChatStore.getState()).toMatchObject({ currentId: 'visible', historyRows: [row(database[0])], historyHasMore: true })
  expect(useChatStore.getState().conversations.map(item => item.id)).toEqual(['visible'])
  expect(useChatStore.getState().error).toBe('storage.sqliteSyncFailed')
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
})

it.each([undefined, 'local-data-reset'] as const)('keeps the stopped reply and buffered ending when clear fails (mode: %s)', async mode => {
  const controller = startBufferedReply()
  const failure = new Error('database unavailable')
  if (mode) persistence.resetRecords = jest.fn(async () => { throw failure })
  else jest.mocked(persistence.replaceRecords).mockRejectedValueOnce(failure)

  await expect(useChatStore.getState().clearAll(mode)).rejects.toBe(failure)

  expect(controller.signal.aborted).toBe(true)
  expect(hasActiveStream('visible')).toBe(false)
  expect(useChatStreamingStore.getState().streamingText.size).toBe(0)
  const restored = useChatStore.getState().conversations[0].messages.at(-1)
  expect(restored).toMatchObject({
    id: 'live-response', status: 'cancelled', content: 'Saved prefix and the buffered ending',
    responseText: 'Saved prefix and the buffered ending', responseLifecycle: { stage: 'cancelled' },
    completedAt: expect.any(Number),
  })
  expect(restored?.retrievalTrace).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'buffered-trace' })]))
  expect(database.find(item => item.id === 'visible')?.messages.at(-1)).toEqual(restored)
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
})

it('does not restore a stopped reply after clearing its durable records successfully', async () => {
  const controller = startBufferedReply()
  await useChatStore.getState().clearAll()
  expect(controller.signal.aborted).toBe(true)
  expect(hasActiveStream('visible')).toBe(false)
  expect(useChatStreamingStore.getState().streamingText.size).toBe(0)
  expect(database).toEqual([])
  expect(useChatStore.getState()).toMatchObject({ conversations: [], currentId: null, historyRows: [] })
})

it('restores the durable browse page when clear fails even if the user has started a new draft', async () => {
  const started = deferred<void>()
  const finish = deferred<void>()
  const failure = new Error('database unavailable')
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async () => {
    started.resolve()
    await finish.promise
    throw failure
  })

  const chat = useChatStore.getState
  const previousRows = chat().historyRows
  const clearing = chat().clearAll().catch(error => error)
  await started.promise
  const draft = chat().createDraft('fixture', 'model')
  finish.resolve()
  expect(await clearing).toBe(failure)
  expect(chat()).toMatchObject({ currentId: draft, historyCursor: 'next', historyHasMore: true })
  expect(chat().historyRows).toBe(previousRows)
  expect(chat().conversations.map(item => item.id)).toEqual([draft])
  expect(chat().draftConversationIds.has(draft)).toBe(true)
  expect(database).toHaveLength(2)
})

it('refuses single deletes for both loaded and other IDs until a failed clear has finished', async () => {
  const replacementStarted = deferred<void>()
  const finishReplace = deferred<void>()
  const failure = new Error('database unavailable')
  const original = [...database]
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async () => {
    replacementStarted.resolve()
    await finishReplace.promise
    throw failure
  })
  jest.mocked(persistence.deleteRecord).mockImplementation(async id => {
    database = database.filter(item => item.id !== id)
  })

  const clearing = useChatStore.getState().clearAll().catch(error => error)
  await replacementStarted.promise
  const deletion = useChatStore.getState().delete('visible')
  const otherDeletion = useChatStore.getState().delete('not-loaded')
  finishReplace.resolve()
  const results = await Promise.all([deletion, otherDeletion])
  expect(await clearing).toBe(failure)

  expect(results).toEqual([false, false])
  expect(persistence.deleteRecord).not.toHaveBeenCalled()
  expect(database).toEqual(original)
  expect(useChatStore.getState()).toMatchObject({ conversations: [original[0]], currentId: 'visible' })
})

it.each([false, true])('keeps a newly saved selection when clear finishes (then opened a draft: %s)', async openDraft => {
  const beforeCommit = deferred<void>()
  const commit = deferred<void>()
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async () => {
    beforeCommit.resolve()
    await commit.promise
    database = []
  })

  const clearing = useChatStore.getState().clearAll()
  await beforeCommit.promise
  const newId = useChatStore.getState().create('fixture', 'model')
  const visibleId = openDraft ? useChatStore.getState().createDraft('fixture', 'model') : newId
  commit.resolve()
  await clearing

  expect(jest.mocked(persistence.writeActiveSelection).mock.calls).toEqual([[newId]])
  expect(useChatStore.getState().currentId).toBe(visibleId)
  expect(database.map(item => item.id)).toEqual([newId])
})

it('does not roll back to a record whose pending single deletion commits before a failed clear', async () => {
  const deletionStarted = deferred<void>()
  const finishDeletion = deferred<void>()
  const failure = new Error('database unavailable')
  const [deleted, retained] = database
  useChatStore.setState({ conversations: [deleted, retained] })
  const events: string[] = []
  jest.mocked(persistence.deleteRecord).mockImplementationOnce(async id => {
    deletionStarted.resolve()
    await finishDeletion.promise
    database = database.filter(item => item.id !== id)
    events.push('single delete committed')
  })
  jest.mocked(persistence.replaceRecords).mockImplementationOnce(async () => {
    events.push('bulk clear failed')
    throw failure
  })

  const deletion = useChatStore.getState().delete(deleted.id)
  await deletionStarted.promise
  const clearing = useChatStore.getState().clearAll().catch(error => error)
  finishDeletion.resolve()
  expect(await deletion).toBe(true)
  expect(await clearing).toBe(failure)

  expect(events).toEqual(['single delete committed', 'bulk clear failed'])
  expect(database).toEqual([retained])
  expect(useChatStore.getState()).toMatchObject({ conversations: [retained], currentId: retained.id })
})

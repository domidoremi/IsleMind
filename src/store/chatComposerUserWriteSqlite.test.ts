import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { clearConversationComposerDraftPersistence, initializeConversationComposerDraftPersistence } from '@/bootstrap/conversationComposerDrafts'
import { conversationStorePersistence } from '@/bootstrap/conversationStorePersistence'
import { createSqliteConversationRepository } from '@/modules/conversations'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { sendConversationMessage } from '@/presentation/features/conversations/conversationMessageCommand'
import { recoverStaleConversationMessages } from '@/presentation/features/conversations/conversationControlCommand'
import {
  appendToConversationComposerDraft, loadConversationComposerDraft, readConversationDraftRecovery,
  retainConversationDraftRecovery, saveConversationComposerDraft,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import {
  dispatchConversationMessageRuntime,
  getLatestConversationResponseRunRuntime,
  startConversationReplyAfterHistoryProjectionRuntime,
} from '@/presentation/features/conversations/conversationMessageRuntimeBinding'
import {
  bindConversationStorePersistence,
  loadConversationRecord,
  releaseConversationStorePersistence,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { Conversation } from '@/types/chatContracts'
import { useChatStore } from './chatStore'
import { useChatStreamingStore } from './chatStreamingStore'

let mockRepository: ReturnType<typeof createSqliteConversationRepository>
jest.mock('@/bootstrap/conversationPersistence', () => ({ get conversationPersistence() { return mockRepository } }))
jest.mock('@/bootstrap/portableImportRecovery', () => ({}))
jest.mock('./settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('yaml', () => ({ parseDocument: jest.fn() }))
jest.mock('@/services/chatStreamLifecycle', () => ({
  abortAllStreams: jest.fn(), abortStream: jest.fn(), hasActiveStream: () => false, registerStreamStateCleaner: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/conversationMessageRuntimeBinding', () => ({
  captureConversationMessageAttachments: async () => [], dispatchConversationMessageRuntime: jest.fn(async () => undefined),
  getLatestConversationResponseRunRuntime: jest.fn(), startConversationReplyAfterHistoryProjectionRuntime: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/plainChatProjection', () => ({ recoverChatProjection: jest.fn() }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({
  cancelAllConversationAssistantDetachedWork: jest.fn(), cancelConversationAssistantDetachedWork: jest.fn(),
}))

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function openSqliteFixture(rejectFirst: boolean, databasePath = ':memory:') {
  const { DatabaseSync } = require('node:sqlite')
  const native = new DatabaseSync(databasePath)
  const firstId = 'composer-first'
  const started = signal()
  const resume = signal()
  let paused = false
  let rejectionRemaining = rejectFirst
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      if (!paused && /INSERT[\s\S]*INTO conversation_message_records\b/.test(sql) && values.includes(firstId)) {
        paused = true
        started.resolve()
        await resume.promise
      }
      const result = native.prepare(sql).run(...values)
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return (native.prepare(sql).get(...values) ?? null) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.prepare(sql).all(...values) as Row[]
    },
  }
  const database: SqliteDatabase = { ...executor, async transaction(work) {
    native.exec('BEGIN IMMEDIATE')
    try { const result = await work(executor); native.exec('COMMIT'); return result }
    catch (error) { native.exec('ROLLBACK'); throw error }
  } }
  mockRepository = createSqliteConversationRepository({ get: async () => database })
  const chat: Conversation = {
    id: 'config-fixture', title: 'Fixture chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0.3, maxTokens: 512, createdAt: 1, updatedAt: 1, messages: [],
  }
  await mockRepository.save(chat)
  native.function('reject_fixture_first_insert', () => {
    if (!rejectionRemaining) return 0
    rejectionRemaining = false
    return 1
  })
  native.exec(`CREATE TEMP TRIGGER fixture_reject_first_user BEFORE INSERT ON conversation_message_records
    WHEN NEW.id = 'composer-first' AND reject_fixture_first_insert()
    BEGIN SELECT RAISE(ABORT, 'fixture: first user insert failed'); END;`)
  bindConversationStorePersistence(conversationStorePersistence)
  const previous = useChatStore.getState()
  useChatStore.setState({ conversations: [chat], draftConversationIds: new Set(), currentId: chat.id, error: null })
  jest.mocked(dispatchConversationMessageRuntime).mockClear()
  jest.mocked(getLatestConversationResponseRunRuntime).mockClear()
  jest.mocked(startConversationReplyAfterHistoryProjectionRuntime).mockClear()
  return {
    chat, firstId, started: started.promise, resume: resume.resolve,
    makeReadOnly() { native.exec('PRAGMA query_only = ON') },
    async reopen() {
      useChatStreamingStore.getState().clearAllStreaming()
      useChatStore.setState({ conversations: [], currentId: null })
      native.close()
      native.open()
      mockRepository = createSqliteConversationRepository({ get: async () => database })
      expect(await useChatStore.getState().ensureLoaded(chat.id)).toBe(true)
    },
    close() {
      releaseConversationStorePersistence(conversationStorePersistence)
      useChatStore.setState(previous, true)
      if (native.isOpen) native.close()
    },
  }
}

it('keeps the same answer before and after reopening SQLite when rapid switches cannot be written', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'islemind-answer-recovery-'))
  const path = join(directory, 'reply.db')
  const { chat, makeReadOnly, reopen, close } = await openSqliteFixture(false, path)
  const store = useChatStore.getState()
  try {
    await store.addMessage(chat.id, { id: 'q', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
    await store.addMessage(chat.id, { id: 'a', role: 'assistant', content: 'First', status: 'done', timestamp: 2 })
    await store.addMessage(chat.id, { id: 'b', role: 'assistant', content: 'Second', status: 'done', timestamp: 3 }, { answerVersionOf: 'a' })
    await store.selectAnswerVersion(chat.id, 'a')
    makeReadOnly()
    const results = await Promise.allSettled([store.selectAnswerVersion(chat.id, 'b'), store.selectAnswerVersion(chat.id, 'a')])
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(store.getCurrent()?.answerVersionSelections).toEqual({ a: 'a' })
    await reopen()
    expect(useChatStore.getState().conversations[0].answerVersionSelections).toEqual({ a: 'a' })
    await store.selectAnswerVersion(chat.id, 'b')
    await reopen()
    expect(useChatStore.getState().conversations[0].answerVersionSelections).toEqual({ a: 'b' })
  } finally {
    close()
    unlinkSync(path)
    rmdirSync(directory)
  }
})

it.each([false, true])('recovers the last checkpoint without restarting the reply after reopening SQLite twice (background: %s)', async background => {
  const directory = mkdtempSync(join(tmpdir(), 'islemind-reply-recovery-'))
  const path = join(directory, 'reply.db')
  const { chat, reopen, close } = await openSqliteFixture(false, path)
  const streaming = useChatStreamingStore.getState(), store = useChatStore.getState()
  const lookup = jest.mocked(getLatestConversationResponseRunRuntime)
  jest.useFakeTimers()
  try {
    await store.addMessage(chat.id, { id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
    await store.addMessage(chat.id, { id: 'reply', role: 'assistant', status: 'streaming', content: '', timestamp: 2 })
    streaming.setStreaming(chat.id, 'reply')
    streaming.appendContent(chat.id, 'reply', '已保存 🚀')
    jest.advanceTimersByTime(420)
    await loadConversationRecord(chat.id)
    streaming.appendContent(chat.id, 'reply', '尾段')
    if (background) {
      streaming.checkpointStreamingText(chat.id, 'reply')
      await loadConversationRecord(chat.id)
    }
    await reopen()
    const content = background ? '已保存 🚀尾段' : '已保存 🚀'
    const checkpoint = { id: 'reply', content, responseText: content }
    expect(useChatStore.getState().conversations[0].messages[1]).toMatchObject({ ...checkpoint, status: 'streaming' })

    // An unavailable runtime is not evidence that the message has no owner.
    lookup.mockRejectedValueOnce(new Error('journal unavailable')).mockResolvedValueOnce(undefined)
    await expect(recoverStaleConversationMessages(chat.id)).rejects.toThrow('journal unavailable')
    expect((await loadConversationRecord(chat.id))?.messages[1]).toMatchObject({ ...checkpoint, status: 'streaming' })
    await recoverStaleConversationMessages(chat.id)
    await reopen()
    await recoverStaleConversationMessages(chat.id)
    expect((await loadConversationRecord(chat.id))?.messages).toMatchObject([
      { id: 'question', status: 'done' },
      { ...checkpoint, status: 'cancelled', responseLifecycle: { stage: 'cancelled' },
        retrievalTrace: [{ id: expect.stringMatching(/^recovered-stream-/), status: 'done' }] },
    ])
    expect(lookup.mock.calls).toEqual([[chat.id, 'reply'], [chat.id, 'reply']])
    expect(dispatchConversationMessageRuntime).not.toHaveBeenCalled()
    expect(startConversationReplyAfterHistoryProjectionRuntime).not.toHaveBeenCalled()
  } finally {
    streaming.clearAllStreaming()
    jest.useRealTimers()
    close()
    unlinkSync(path)
    rmdirSync(directory)
  }
})

it('keeps the latest streaming checkpoint in SQLite across subsequent metadata saves without final flush', async () => {
  const { chat, close } = await openSqliteFixture(false)
  const streaming = useChatStreamingStore.getState(), store = useChatStore.getState()
  jest.useFakeTimers()
  try {
    await store.addMessage(chat.id, { id: 'reply', role: 'assistant', status: 'streaming', content: '', timestamp: 2 })
    const writes = jest.spyOn(mockRepository, 'save')
    streaming.setStreaming(chat.id, 'reply')
    for (const token of 'abcdef') {
      streaming.appendContent(chat.id, 'reply', token)
      jest.advanceTimersByTime(100)
    }
    const prefix = { content: 'abcde', responseText: 'abcde', status: 'streaming' }
    expect((await loadConversationRecord(chat.id))?.messages).toMatchObject([prefix])
    expect(writes).toHaveBeenCalledTimes(1)
    store.updateConversation(chat.id, { systemPrompt: 'Changed during generation' })
    expect(await loadConversationRecord(chat.id)).toMatchObject({ systemPrompt: 'Changed during generation', messages: [prefix] })
    jest.advanceTimersByTime(420)
    expect((await loadConversationRecord(chat.id))?.messages).toMatchObject([{ content: 'abcdef', status: 'streaming' }])
  } finally {
    streaming.clearAllStreaming()
    jest.useRealTimers()
    await loadConversationRecord(chat.id)
    close()
  }
})

it.each(['terminal', 'paused', 'cancelled', 'restore'])('ignores an earlier scheduled streaming snapshot after %s', async boundary => {
  const { chat, close } = await openSqliteFixture(false)
  const streaming = useChatStreamingStore.getState(), store = useChatStore.getState()
  jest.useFakeTimers()
  try {
    await store.addMessage(chat.id, { id: 'reply', role: 'assistant', status: 'streaming', content: 'baseline', timestamp: 2 })
    streaming.appendContent(chat.id, 'reply', 'obsolete')
    if (boundary === 'terminal') store.updateMessage(chat.id, 'reply', { content: 'final', responseText: 'final', status: 'done' })
    else if (boundary === 'restore') await withConversationStoreRestore(async () => undefined)
    else store.transitionMessageLifecycle(chat.id, 'reply', boundary === 'paused' ? 'paused' : 'cancelled')
    jest.advanceTimersByTime(500)
    expect((await loadConversationRecord(chat.id))?.messages[0].content).toBe(boundary === 'terminal' ? 'final' : 'baseline')
  } finally {
    streaming.clearAllStreaming()
    jest.useRealTimers()
    await loadConversationRecord(chat.id)
    close()
  }
})

it('does not revisit earlier messages on each text batch after normalizing a generating reply', async () => {
  const { chat, close } = await openSqliteFixture(false)
  const streaming = useChatStreamingStore.getState(), store = useChatStore.getState()
  jest.useFakeTimers()
  try {
    let historyReads = 0
    const history = Array.from({ length: 1000 }, (_, index) => ({
      get id() { historyReads++; return String(index) },
      role: 'user' as const, content: 'earlier', status: 'done' as const, timestamp: index,
    }))
    useChatStore.setState({ conversations: [{ ...chat, messages: history }] })
    await store.addMessage(chat.id, {
      id: 'reply', role: 'assistant', status: 'streaming', content: '', timestamp: 1000,
      responseLifecycle: { stage: 'generating', startedAt: 1000, stageStartedAt: 1010, history: [] },
    }, { persist: false })
    const lifecycle = () => useChatStore.getState().conversations[0].messages.at(-1)?.responseLifecycle
    streaming.appendContent(chat.id, 'reply', 'first')
    expect(lifecycle()?.history).toEqual([{ stage: 'generating', startedAt: 1010 }])
    const initial = lifecycle()
    historyReads = 0
    for (let index = 0; index < 25; index++) streaming.appendContent(chat.id, 'reply', 'x'.repeat(40))
    expect(historyReads).toBe(0)
    expect(lifecycle()).toBe(initial)
    expect(streaming.getStreamingText(chat.id, 'reply')).toBe('first' + 'x'.repeat(1000))

    store.transitionMessageLifecycle(chat.id, 'reply', 'generating', { summary: 'Still writing', traceId: 'trace' })
    expect(lifecycle()?.history.at(-1)).toMatchObject({ startedAt: 1010, summary: 'Still writing', traceId: 'trace' })
    store.transitionMessageLifecycle(chat.id, 'reply', 'tool_calling')
    expect(lifecycle()?.stage).toBe('tool_calling')
    streaming.appendContent(chat.id, 'reply', 'next')
    expect(lifecycle()?.history.map(entry => entry.stage)).toEqual(['generating', 'tool_calling', 'generating'])
    await streaming.flushStreamingMessage(chat.id, 'reply')
    expect((await loadConversationRecord(chat.id))?.messages.at(-1)?.content).toBe('first' + 'x'.repeat(1000) + 'next')
  } finally {
    streaming.clearAllStreaming()
    jest.useRealTimers()
    close()
  }
})

it('checkpoints the reply without moving a newer tool stage back to generating', async () => {
  const { chat, close } = await openSqliteFixture(false)
  const streaming = useChatStreamingStore.getState(), store = useChatStore.getState()
  jest.useFakeTimers()
  try {
    await store.addMessage(chat.id, { id: 'reply', role: 'assistant', status: 'streaming', content: '', timestamp: 2 })
    streaming.appendContent(chat.id, 'reply', 'partial')
    jest.advanceTimersByTime(200)
    store.transitionMessageLifecycle(chat.id, 'reply', 'tool_calling', { traceId: 'tool-1' })
    jest.advanceTimersByTime(220)
    expect((await loadConversationRecord(chat.id))?.messages[0]).toMatchObject({
      content: 'partial', responseLifecycle: { stage: 'tool_calling' },
    })
    streaming.appendContent(chat.id, 'reply', ' continued')
    await streaming.flushStreamingMessage(chat.id, 'reply')
    expect((await loadConversationRecord(chat.id))?.messages[0]).toMatchObject({
      content: 'partial continued', responseLifecycle: { stage: 'generating' },
    })
  } finally {
    streaming.clearAllStreaming()
    jest.useRealTimers()
    await loadConversationRecord(chat.id)
    close()
  }
})

it.each([true, false])('keeps a queued configuration save consistent with the first Composer insert (reject first: %s)', async rejectFirst => {
  const { chat, firstId, started, resume, close } = await openSqliteFixture(rejectFirst)
  const getState = useChatStore.getState
  const content = 'One explicit send'
  const sent = jest.fn()
  const result = sendConversationMessage({ conversation: chat, content, draftSubmissionId: firstId, onUserMessageCommitted: sent })
    .then(() => undefined, (error: unknown) => error)
  try {
    // Bound the wait if the send rejects before reaching the intended SQLite statement.
    await Promise.race([started, result.then(() => { throw new Error('Send did not reach the SQLite insert') })])
    const pending = getState().getCurrent()?.messages.map(message => message.id)
    const pendingDispatches = jest.mocked(dispatchConversationMessageRuntime).mock.calls.length
    getState().updateConversation(chat.id, { systemPrompt: 'Queued preference' })
    resume()
    const firstResult = await result
    const queued = await loadConversationRecord(chat.id)

    if (rejectFirst) {
      expect(firstResult).toEqual(expect.objectContaining({ message: expect.stringContaining('first user insert failed') }))
      expect({ stored: queued?.messages.map(message => message.id), preference: queued?.systemPrompt })
        .toEqual({ stored: [], preference: 'Queued preference' })
      expect(getState().getCurrent()?.messages).toEqual([])
      expect(sent).not.toHaveBeenCalled()
      expect(dispatchConversationMessageRuntime).not.toHaveBeenCalled()
      await expect(mockRepository.hasAcceptedComposerSubmission(firstId, chat.id)).resolves.toBe(false)

      getState().updateConversation(chat.id, { maxTokens: 768 })
      expect(await loadConversationRecord(chat.id)).toMatchObject({ systemPrompt: 'Queued preference', maxTokens: 768, messages: [] })
      const retryId = 'composer-explicit-retry'
      await sendConversationMessage({ conversation: getState().getCurrent()!, content, draftSubmissionId: retryId, onUserMessageCommitted: sent })
      const retried = await loadConversationRecord(chat.id)
      expect(retried).toMatchObject({ systemPrompt: 'Queued preference', maxTokens: 768 })
      expect(retried?.messages).toMatchObject([{ id: retryId, role: 'user', content }])
      expect(getState().getCurrent()?.messages).toMatchObject([{ id: retryId, role: 'user', content }])
      expect(sent.mock.calls).toEqual([[retryId]])
      await expect(mockRepository.hasAcceptedComposerSubmission(retryId, chat.id)).resolves.toBe(true)
    } else {
      expect(firstResult).toBeUndefined()
      expect(queued?.systemPrompt).toBe('Queued preference')
      expect(queued?.messages).toMatchObject([{ id: firstId, role: 'user', content }])
      expect(getState().getCurrent()?.messages).toMatchObject([{ id: firstId, role: 'user', content }])
      expect(sent.mock.calls).toEqual([[firstId]])
    }
    expect(pending).toEqual([])
    expect(pendingDispatches).toBe(0)
    expect(dispatchConversationMessageRuntime).toHaveBeenCalledTimes(1)
  } finally {
    resume()
    await result
    await loadConversationRecord(chat.id).catch(() => undefined)
    close()
  }
})

const branchOutcomes = ['select', 'delete', 'clear rollback', 'commit', 'sent only', 'failed send', 'failed after leaving'] as const
it.each(branchOutcomes)('isolates an independent editor until its branch is saved or discarded via %s', async outcome => {
  const { chat, firstId, started, resume, makeReadOnly, close } = await openSqliteFixture(outcome.startsWith('failed'))
  const state = useChatStore.getState
  const stored = jest.mocked(AsyncStorage.setItem)
  const storage = new Map<string, string>()
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => storage.get(key) ?? null)
  stored.mockImplementation(async (key, value) => { storage.set(key, value) })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => { storage.delete(key) })
  const selected = [{ id: 'saved-document:note', documentId: 'note', name: 'Note' }]
  let sending: Promise<unknown> | undefined
  try {
    initializeConversationComposerDraftPersistence(useChatStore)
    await clearConversationComposerDraftPersistence()
    await state().addMessage(chat.id, { id: 'q', role: 'user', content: 'Original', status: 'done', timestamp: 1 })
    await saveConversationComposerDraft('__setup__', 'Unrelated new chat', selected)
    const setupId = state().createDraft('fixture', 'fixture')
    expect(state().setupDraftId).toBe(setupId)
    state().select(chat.id)
    const branch = state().createBranchDraft(chat.id, 'q')!
    expect(branch).toBeTruthy()
    expect(state().setupDraftId).not.toBe(branch)
    stored.mockClear()
    await expect(loadConversationComposerDraft(branch)).resolves.toBeNull()
    await saveConversationComposerDraft(branch, 'Branch only', selected)
    await appendToConversationComposerDraft(branch, 'Excerpt')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    await expect(loadConversationComposerDraft(branch)).resolves.toMatchObject({ content: expect.stringContaining('Excerpt'), documents: selected })
    expect(stored.mock.calls.some(([key]) => key === '@islemind/composer-drafts')).toBe(false)
    await expect(loadConversationRecord(branch)).resolves.toBeUndefined()
    if (outcome === 'clear rollback') {
      makeReadOnly()
      await expect(state().clearAll()).rejects.toThrow()
      expect(state().currentId).toBe(branch)
      await expect(loadConversationComposerDraft(branch)).resolves.toMatchObject({ content: expect.stringContaining('Excerpt'), documents: selected })
      state().select(chat.id)
      await expect(loadConversationComposerDraft(branch)).resolves.toBeNull()
    } else if (outcome === 'select' || outcome === 'delete') {
      retainConversationDraftRecovery(branch, { attachments: [{ type: 'image', id: 'pic', uri: 'blob:pic', name: 'Photo', mimeType: 'image/png', size: 4 }] })
      if (outcome === 'select') state().select(chat.id)
      else await expect(state().delete(branch)).resolves.toBe(true)
      expect(readConversationDraftRecovery(branch)).toBeUndefined()
      await expect(loadConversationComposerDraft(branch)).resolves.toBeNull()
    } else {
      await saveConversationComposerDraft(branch, 'Send this', selected, firstId)
      sending = sendConversationMessage({ conversation: state().getCurrent()!, content: 'Send this', draftSubmissionId: firstId })
        .then(() => undefined, (error: unknown) => error)
      await Promise.race([started, sending.then(() => { throw new Error('Send did not reach SQLite') })])
      if (outcome === 'commit' || outcome === 'failed after leaving') await saveConversationComposerDraft(branch, 'Next edit', [])
      if (outcome !== 'failed send') state().select(chat.id)
      expect(state().draftConversationIds.has(branch)).toBe(true)
      resume()
      if (outcome === 'sent only') {
        await expect(sending).resolves.toBeUndefined()
        await expect(loadConversationComposerDraft(branch)).resolves.toBeNull()
        expect(stored.mock.calls.some(([key]) => key === '@islemind/composer-drafts')).toBe(false)
      } else if (outcome === 'commit') {
        await expect(sending).resolves.toBeUndefined()
        await expect(loadConversationComposerDraft(branch)).resolves.toMatchObject({ content: 'Next edit' })
        expect(stored.mock.calls.some(([key, data]) => key === '@islemind/composer-drafts' && data.includes('Next edit'))).toBe(true)
        expect((await loadConversationRecord(branch))?.messages.map(message => message.content)).toEqual(['Original', 'Send this'])
      } else {
        await expect(sending).resolves.toMatchObject({ message: expect.stringContaining('first user insert failed') })
        await expect(loadConversationRecord(branch)).resolves.toBeUndefined()
        if (outcome === 'failed after leaving') {
          expect(state().currentId).toBe(chat.id)
          state().select(null)
        } else {
          // Changing tabs can leave the hidden home editor selected until a history row is opened.
          expect(state().currentId).toBe(branch)
          state().select(chat.id)
        }
        expect(state().failedDraftIds).toContain(branch)
        expect(await state().ensureLoaded(branch)).toBe(true)
        state().select(branch)
        await expect(loadConversationComposerDraft(branch)).resolves.toMatchObject(outcome === 'failed after leaving'
          ? { content: 'Next edit' } : { content: 'Send this', documents: selected })
        expect(state().failedDraftIds).not.toContain(branch)
        state().select(chat.id)
        await expect(loadConversationComposerDraft(branch)).resolves.toBeNull()
      }
    }
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    await expect(loadConversationComposerDraft('__setup__')).resolves.toMatchObject({ content: 'Unrelated new chat', documents: selected })
  } finally {
    resume()
    await sending
    jest.mocked(AsyncStorage.getItem).mockReset()
    stored.mockReset()
    jest.mocked(AsyncStorage.removeItem).mockReset()
    close()
  }
})

it('does not persist an empty draft when a message update arrives during a failed first insert', async () => {
  const { firstId, started, resume, close } = await openSqliteFixture(true)
  const getState = useChatStore.getState
  const id = getState().createDraft('fixture', 'fixture')
  const sending = sendConversationMessage({
    conversation: getState().getCurrent()!, content: 'First question', draftSubmissionId: firstId,
  }).then(() => undefined, (error: unknown) => error)
  try {
    await Promise.race([started, sending.then(() => { throw new Error('Send did not reach the SQLite insert') })])
    getState().updateMessage(id, firstId, { content: 'Premature edit' })
    resume()
    await expect(sending).resolves.toMatchObject({ message: expect.stringContaining('first user insert failed') })
    await expect(loadConversationRecord(id)).resolves.toBeUndefined()
    expect(getState().draftConversationIds.has(id)).toBe(true)
    expect(getState().getCurrent()?.messages).toEqual([])
    expect(dispatchConversationMessageRuntime).not.toHaveBeenCalled()
  } finally {
    resume()
    await sending
    await loadConversationRecord(id).catch(() => undefined)
    close()
  }
})

it('deletes a transient chat after its queued first Composer insert without starting a reply', async () => {
  const { chat: existing, firstId, started, resume, close } = await openSqliteFixture(false)
  const getState = useChatStore.getState
  const id = getState().createDraft('fixture', 'fixture')
  const sent = jest.fn()
  let sending: Promise<unknown> | undefined
  let deleting: Promise<boolean> | undefined
  try {
    const draft = getState().getCurrent()!
    expect(draft.id).toBe(id)
    expect(getState().draftConversationIds.has(id)).toBe(true)
    await expect(loadConversationRecord(id)).resolves.toBeUndefined()
    sending = sendConversationMessage({
      conversation: draft, content: 'First message of a transient chat', draftSubmissionId: firstId, onUserMessageCommitted: sent,
    }).then(() => undefined, (error: unknown) => error)
    await Promise.race([started, sending.then(() => { throw new Error('Send did not reach the SQLite insert') })])

    deleting = getState().delete(id)
    expect(getState().draftConversationIds.has(id)).toBe(true)
    expect(getState().getCurrent()?.messages).toEqual([])
    expect(sent).not.toHaveBeenCalled()
    resume()

    await expect(deleting).resolves.toBe(true)
    await sending
    await expect(loadConversationRecord(id)).resolves.toBeUndefined()
    expect(getState().draftConversationIds.has(id)).toBe(false)
    expect(getState().conversations.map(conversation => conversation.id)).toEqual([existing.id])
    expect(getState().currentId).toBe(existing.id)
    expect(sent.mock.calls).toEqual([[firstId]])
    await expect(mockRepository.hasAcceptedComposerSubmission(firstId, id)).resolves.toBe(true)
    expect(dispatchConversationMessageRuntime).not.toHaveBeenCalled()
  } finally {
    resume()
    await Promise.allSettled([sending, deleting])
    await loadConversationRecord(id).catch(() => undefined)
    close()
  }
})

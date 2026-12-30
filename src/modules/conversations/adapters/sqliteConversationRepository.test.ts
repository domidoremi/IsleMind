import { describe, expect, it } from '@jest/globals'
import { createProviderCitationSupportBinder, isProviderCitationSupportCurrent } from '@/core'
import { scheduleSqliteDatabaseOperation } from '@/platform/storage/expoSqliteDatabase'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import type { Conversation } from '@/types/chatContracts'
import type { ModelRoutingPlan, ProcessTrace } from '@/core'
import { createConversationMessageController } from '@/presentation/features/conversations/conversationMessageController'
import {
  appendToConversationComposerDraft, bindConversationComposerDraftPersistence, deferConversationComposerDraft,
  holdQueuedConversationComposerDraft, loadConversationComposerDraft,
  loadDeferredConversationComposerDraft, promoteDeferredConversationComposerDraft, releaseConversationComposerDraftPersistence,
  prepareConversationDraftRetirement, readConversationDraftRecovery, removeConversationDraftRecovery,
  resetConversationComposerDrafts, retainConversationDraftRecovery, saveConversationComposerDraft,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { draftDocumentSelections, restoreDraftDocumentSelections } from '@/presentation/features/conversations/conversationDraftDocuments'
import {
  bindConversationStorePersistence, deleteConversationRecord, releaseConversationStorePersistence, replaceConversationRecords,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS, CONVERSATION_COMPOSER_DRAFT_TTL_MS, createConversationComposerDraftPersistence,
  type ConversationComposerDraftEnvelope,
} from '../application/conversationComposerDraft'
import { captureConversationTextAttachments } from '../application/conversationTextAttachmentCapture'
import { CONVERSATION_HISTORY_PIN_LIMIT, ConversationSearchChangedError } from '../contracts'
import { createSqliteConversationRepository } from './sqliteConversationRepository'

it.each([8_640_000_000_000_001, -8_640_000_000_000_001, 0, 8_640_000_000_000_000, -8_640_000_000_000_000])(
  'preserves historical finite message timestamp %s through SQLite read and reopen', async timestamp => {
    const { native, repository, provider } = referenceDatabase()
    const record = referenceRecord('historical-message-time')
    record.messages[0].timestamp = timestamp
    const original = JSON.stringify(record)
    try {
      await repository.save(record)
      const reopened = createSqliteConversationRepository(provider)
      const loaded = await reopened.loadRecord(record.id)
      expect(JSON.stringify(loaded)).toBe(original)
      expect(loaded?.messages[0].timestamp).toBe(timestamp)
      expect(JSON.stringify(record)).toBe(original)
    } finally { native.close() }
  },
)

it.each(['save', 'replaceAll'] as const)('omits live files from both normalized and deferred legacy rows on %s', async method => {
  const { native, repository, provider } = referenceDatabase()
  try {
    native.exec(`CREATE TABLE conversation_records (id TEXT PRIMARY KEY, title TEXT NOT NULL,
      providerId TEXT NOT NULL, model TEXT NOT NULL, updatedAt INTEGER NOT NULL, payloadJson TEXT NOT NULL);`)
    native.query('INSERT INTO conversation_records VALUES (?, ?, ?, ?, ?, ?)').run('legacy', 'Legacy', 'p', 'm', 1, '{unresolved')
    const record = referenceRecord('new-chat')
    const file = { id: 'pdf', type: 'pdf' as const, name: 'Note.pdf', uri: 'file:///fixture/Note.pdf', base64: 'YWJj', mimeType: 'application/pdf', size: 3 }
    record.messages[0].attachments = [file]
    const original = JSON.stringify(record)
    if (method === 'save') await repository.save(record)
    else await repository.replaceAll([record])
    const expected = [{ ...file, uri: '', base64: undefined }]
    const mirror = native.query('SELECT payloadJson FROM conversation_records WHERE id = ?').get(record.id)
    const row = native.query('SELECT messageJson FROM conversation_message_records WHERE conversationId = ?').get(record.id)
    expect(JSON.parse(row.messageJson).attachments).toEqual(expected)
    expect(JSON.parse(mirror.payloadJson).messages[0].attachments).toEqual(expected)
    expect((await createSqliteConversationRepository(provider).loadRecord(record.id))?.messages[0].attachments).toEqual(expected)
    expect(JSON.stringify(record)).toBe(original)
  } finally { native.close() }
})

it('keeps document snapshot text through real SQLite reads and rejects uncaptured handles and invalid snapshots', async () => {
  const { native, repository, provider } = referenceDatabase()
  try {
    const record = referenceRecord('captured-document')
    const snapshot = { schema: 'islemind.document-attachment.v1' as const, documentId: 'doc', revision: 'saved-r1',
      title: 'At send', text: 'Original 日本語 😀', updatedAt: 2 }
    record.messages = [{ id: 'u', role: 'user', content: 'Question', status: 'done', timestamp: 2,
      attachments: [{ id: 'a', type: 'text', name: snapshot.title, uri: '', mimeType: 'text/plain', size: 25, textSnapshot: snapshot }] }]
    await repository.save(record)
    const loaded = await repository.loadRecord(record.id)
    expect(loaded?.messages[0].attachments?.[0].textSnapshot).toEqual(snapshot)
    const reopened = createSqliteConversationRepository(provider)
    expect(await reopened.loadSearchPage()).toMatchObject({
      conversations: [{ id: record.id, messages: [{ id: 'u', attachments: [{ textSnapshot: snapshot }] }] }],
      unreadable: 0, hasMore: false,
    })
    expect((await repository.get(record.id))?.messages[0].text).toContain(snapshot.text)
    record.messages[0].attachments![0].savedDocumentId = 'doc'
    await expect(repository.save(record)).rejects.toThrow('uncaptured')
    expect((await repository.loadRecord(record.id))?.messages[0].attachments?.[0].textSnapshot).toEqual(snapshot)
    native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?')
      .run(JSON.stringify({ ...loaded!.messages[0], attachments: [{ ...loaded!.messages[0].attachments![0], textSnapshot: { ...snapshot, schema: 'future' } }] }), record.id)
    await expect(repository.loadRecord(record.id)).rejects.toThrow()
  } finally { native.close() }
})

it('reconciles a restored document draft only against its exact committed user message', async () => {
  let failLookup = false
  const { native, repository, provider } = referenceDatabase(sql => {
    if (failLookup && sql.includes('FROM conversation_composer_submission_receipts')) {
      throw new Error('fixture: message storage unreadable')
    }
  })
  let stored: string | null = null
  let cleanupAttempts = 0
  const storage = {
    read: async () => stored === null ? null : JSON.parse(stored),
    write: async (value: unknown) => { stored = JSON.stringify(value) },
    remove: async () => {
      cleanupAttempts++
      throw new Error('fixture: draft cleanup failed')
    },
  }
  const openDrafts = () => {
    const reopened = createSqliteConversationRepository(provider)
    return createConversationComposerDraftPersistence({ storage, now: () => 100,
      hasAcceptedSubmission: (key, id) => reopened.hasAcceptedComposerSubmission(id, key === '__setup__' ? undefined : key) })
  }
  let chat = referenceRecord('accepted-document-chat')
  const content = 'Review the attached note.'
  const documents = [{ id: 'selection', documentId: 'doc', name: 'Old title' }]
  const attachments = restoreDraftDocumentSelections(documents)
  const draftSubmissionId = 'composer-accepted'
  const unsentId = 'composer-unsent'
  const snapshot = { schema: 'islemind.document-attachment.v1' as const, documentId: 'doc', revision: 'r2',
    title: 'Renamed before send', text: 'Latest committed body', updatedAt: 2 }
  let dispatches = 0
  const controller = createConversationMessageController({
    prepareAttachments: items => captureConversationTextAttachments(items, async () => snapshot),
    createMessageId: () => 'wrong-message-id', now: () => 2, normalizeContent: text => text,
    estimateTextTokens: () => 1, buildEstimatedUsage: () => ({} as never),
    dispatchLegacyMessage: async () => { dispatches++ },
    store: {
      async commitUserMessage(id, message) {
        expect(id).toBe(chat.id)
        const submitted = { ...chat, messages: [...chat.messages, message] }
        await repository.save(submitted)
        chat = submitted
        return submitted
      },
      getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError() {},
    },
  })
  try {
    const drafts = openDrafts()
    await drafts.save(chat.id, content, undefined, draftDocumentSelections(attachments), draftSubmissionId)
    await controller.send({ conversation: chat, content, attachments, draftSubmissionId })
    const persisted = await createSqliteConversationRepository(provider).loadRecord(chat.id)
    expect(persisted?.messages.at(-1)).toMatchObject({ id: draftSubmissionId, content, attachments: [{ textSnapshot: snapshot }] })
    expect(dispatches).toBe(1)
    await expect(drafts.remove(chat.id, draftSubmissionId)).rejects.toThrow('draft cleanup failed')

    failLookup = true
    const acceptedEnvelope = stored
    await expect(openDrafts().load(chat.id)).rejects.toThrow('message storage unreadable')
    expect(stored).toBe(acceptedEnvelope)
    expect(cleanupAttempts).toBe(1)
    failLookup = false

    const recovered = openDrafts()
    await expect(recovered.load(chat.id)).resolves.toBeNull()
    expect(cleanupAttempts).toBe(2)
    expect(JSON.parse(stored!).drafts[0].submissionId).toBe(draftSubmissionId)

    await recovered.save('unrelated-chat', content, 100, documents, draftSubmissionId)
    await expect(openDrafts().load('unrelated-chat')).resolves.toMatchObject({ content, documents })
    await recovered.save('__setup__', content, 100, documents, draftSubmissionId)
    await expect(recovered.load('__setup__')).resolves.toBeNull()

    native.exec(`CREATE TRIGGER reject_draft_send BEFORE INSERT ON conversation_message_records
      WHEN NEW.id = 'composer-unsent' BEGIN SELECT RAISE(ABORT, 'fixture: message transaction failed'); END;`)
    await recovered.save(chat.id, content, undefined, documents, unsentId)
    await expect(controller.send({ conversation: chat, content, attachments, draftSubmissionId: unsentId }))
      .rejects.toThrow('message transaction failed')
    failLookup = true
    const unsentEnvelope = stored
    await expect(openDrafts().load(chat.id)).rejects.toThrow('message storage unreadable')
    expect(stored).toBe(unsentEnvelope)
    failLookup = false
    await expect(openDrafts().load(chat.id)).resolves.toMatchObject({ content, documents, submissionId: unsentId })
    expect((await repository.loadRecord(chat.id))?.messages.some(message => message.id === unsentId)).toBe(false)
    expect(dispatches).toBe(1)
  } finally { native.close() }
})

it.each(['with caption', 'photo only'] as const)(
  'excludes a sent photo from an excerpt when SQLite commits before the draft lock opens: %s', async kind => {
    const { native, repository } = referenceDatabase()
    const chat = referenceRecord('excerpt-receipt')
    const id = 'composer-photo'
    const content = kind === 'with caption' ? 'First question' : ''
    const photo = { id: 'image', type: 'image' as const, uri: 'blob:photo', name: 'Note.png', size: 4, mimeType: 'image/png' }
    let stored: unknown = null
    let beforeLock: (() => Promise<void>) | undefined
    let retiring: Promise<void> | undefined
    const drafts = createConversationComposerDraftPersistence({
      hasAcceptedSubmission: (key, submission) => repository.hasAcceptedComposerSubmission(submission, key),
      storage: {
        read: async () => stored,
        write: async value => { stored = value },
        remove: async () => { stored = null },
        async runExclusive(work) {
          const enter = beforeLock
          beforeLock = undefined
          await enter?.()
          return work()
        },
      },
    })
    bindConversationComposerDraftPersistence(drafts)
    try {
      await drafts.save(chat.id, content, undefined, [], id)
      retainConversationDraftRecovery(chat.id, { attachments: [photo], submissionId: id })
      const retire = prepareConversationDraftRetirement(chat.id, id)
      beforeLock = async () => {
        await repository.save({ ...chat, messages: [...chat.messages,
          { id, role: 'user', content, attachments: [photo], timestamp: 2, status: 'done' }] })
        retiring = retire()
      }
      await appendToConversationComposerDraft(chat.id, '> New excerpt')
      await retiring
      await expect(repository.hasAcceptedComposerSubmission(id, chat.id)).resolves.toBe(true)
      await expect(drafts.load(chat.id)).resolves.toEqual({ key: chat.id, content: '> New excerpt', updatedAt: expect.any(Number) })
      expect(readConversationDraftRecovery(chat.id)).toBeUndefined()
    } finally {
      await retiring
      removeConversationDraftRecovery(chat.id)
      releaseConversationComposerDraftPersistence(drafts)
      native.close()
    }
  },
)

it('does not recover a held queue after SQLite commits its message even if reply start and cleanup fail', async () => {
  const { native, repository, provider } = referenceDatabase()
  let stored: unknown = null
  let rejectDraftWrites = false
  let cleanupFailures = 0
  const storage = {
    read: async () => stored,
    write: async (value: unknown) => {
      if (rejectDraftWrites) { cleanupFailures++; throw new Error('fixture: draft cleanup failed') }
      stored = value
    },
    remove: async () => {
      if (rejectDraftWrites) throw new Error('fixture: draft cleanup failed')
      stored = null
    },
  }
  const openDrafts = () => {
    const reopened = createSqliteConversationRepository(provider)
    return createConversationComposerDraftPersistence({ storage,
      hasAcceptedSubmission: (key, id) => reopened.hasAcceptedComposerSubmission(id, key) })
  }
  let chat = referenceRecord('parked-receipt-chat')
  const priorMessages = chat.messages
  const id = 'composer-queued-send'
  const newerId = 'composer-newer-draft'
  const content = 'Review the queued report.'
  const documents = [{ id: 'saved-document:doc', documentId: 'doc', name: 'Saved report' }]
  const attachments = restoreDraftDocumentSelections(documents)
  const snapshot = { schema: 'islemind.document-attachment.v1' as const, documentId: 'doc', revision: 'r2',
    title: 'Latest report', text: 'Latest saved report body', updatedAt: 2 }
  const controller = createConversationMessageController({
    prepareAttachments: items => captureConversationTextAttachments(items, async () => snapshot),
    createMessageId: () => 'fixture-message', now: () => 2, normalizeContent: text => text,
    estimateTextTokens: () => 1, buildEstimatedUsage: () => ({} as never),
    dispatchLegacyMessage: async () => { throw new Error('fixture: reply did not start') },
    store: {
      async commitUserMessage(_key, message) {
        const submitted = { ...chat, messages: [...chat.messages, message] }
        await repository.save(submitted)
        chat = submitted
        return submitted
      },
      getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError() {},
    },
  })
  const drafts = openDrafts()
  bindConversationComposerDraftPersistence(drafts)
  try {
    await drafts.save(chat.id, content, undefined, documents, id)
    const release = await holdQueuedConversationComposerDraft(chat.id, id, content, attachments, () => true)
    expect(release).toBeDefined()
    await expect(loadDeferredConversationComposerDraft(chat.id)).resolves.toBeNull()
    await expect(drafts.loadDeferred!(chat.id)).resolves.toMatchObject({ submissionId: id })
    await drafts.save(chat.id, 'Keep working on the next question.', undefined, [], newerId)

    await expect(controller.send({ conversation: chat, content, attachments, draftSubmissionId: id, onUserMessageCommitted(messageId) {
      expect(messageId).toBe(id)
      rejectDraftWrites = true
      release!(true)
    } }))
      .rejects.toThrow('reply did not start')
    await expect(drafts.load(chat.id)).resolves.toMatchObject({ submissionId: newerId })
    expect(cleanupFailures).toBe(1)
    const reopened = createSqliteConversationRepository(provider)
    await expect(reopened.hasAcceptedComposerSubmission(id, chat.id)).resolves.toBe(true)
    expect((await reopened.loadRecord(chat.id))?.messages).toEqual([
      ...priorMessages,
      expect.objectContaining({ id, content, attachments: [expect.objectContaining({ textSnapshot: snapshot })] }),
    ])

    const failedCleanup = openDrafts()
    await expect(failedCleanup.loadDeferred!(chat.id)).rejects.toThrow('draft cleanup failed')
    await expect(failedCleanup.promoteDeferred!(chat.id, id, undefined, 'composer-adoption'))
      .rejects.toThrow('draft cleanup failed')
    await expect(openDrafts().load(chat.id)).resolves.toMatchObject({ submissionId: newerId })

    rejectDraftWrites = false
    await expect(openDrafts().promoteDeferred!(chat.id, id, undefined, 'composer-adoption')).resolves.toBeNull()
    await expect(openDrafts().loadDeferred!(chat.id)).resolves.toBeNull()
    await expect(openDrafts().load(chat.id)).resolves.toMatchObject({ submissionId: newerId })
  } finally {
    releaseConversationComposerDraftPersistence(drafts)
    native.close()
  }
})

it.each([
  ['parked', 'conversation deletion', 'restart'],
  ['promoted', 'conversation deletion', 'restart'],
  ['legacy parked', 'history clear', 'restart'],
  ['parked', 'conversation deletion', 'same process'],
] satisfies [state: 'parked' | 'promoted' | 'legacy parked', action: 'conversation deletion' | 'history clear', run: 'restart' | 'same process'][])(
  'keeps a %s draft retired through %s, failed cleanup and same-ID backup restore (%s)', async (state, action, run) => {
    const { native, repository, provider } = referenceDatabase()
    const chat = referenceRecord('restored-draft-owner')
    const other = referenceRecord('other-draft-owner')
    const documents = [{ id: 'saved-document:doc', documentId: 'doc', name: 'Saved report' }]
    const attachments = restoreDraftDocumentSelections(documents)
    let stored: string | null = null
    let rejectDraftWrites = false
    let failedCleanup = 0
    const persist = async (value: unknown) => {
      if (rejectDraftWrites) { failedCleanup++; throw new Error('fixture: draft cleanup failed') }
      stored = value === null ? null : JSON.stringify(value)
    }
    const storage = { read: async () => stored === null ? null : JSON.parse(stored), write: persist, remove: () => persist(null) }
    const open = (repo: typeof repository) => createConversationComposerDraftPersistence({ storage, now: () => 100,
      readDraftOwner: key => repo.readComposerDraftOwner(key) })
    const before = state === 'legacy parked' ? createConversationComposerDraftPersistence({ storage, now: () => 100 }) : open(repository)
    const port = {
      loadHistoryPage: repository.loadHistoryPage, loadRecord: repository.loadRecord, saveRecord: repository.save,
      deleteRecord: repository.remove, replaceRecords: repository.replaceAll,
      readActiveSelection: async () => null, writeActiveSelection: async () => undefined,
    }
    bindConversationStorePersistence(port)
    bindConversationComposerDraftPersistence(before)
    let cold: ReturnType<typeof open> | undefined
    try {
      await repository.save(chat)
      await repository.save(other)
      const backup = await repository.loadReplacementSnapshot()
      await before.save(other.id, 'Keep this unrelated draft.', undefined, documents)
      await before.save('__setup__', 'Keep this setup draft.')
      const id = 'composer-removed-question'
      await expect(deferConversationComposerDraft(chat.id, id, 'Review the old report.', attachments, () => true)).resolves.toBe(true)
      if (state === 'promoted') {
        await expect(promoteDeferredConversationComposerDraft(chat.id, id, 'composer-old-adoption'))
          .resolves.toMatchObject({ record: { content: 'Review the old report.' } })
      }
      rejectDraftWrites = true
      if (action === 'history clear') await replaceConversationRecords([])
      else await deleteConversationRecord(chat.id)
      await expect(loadConversationComposerDraft(chat.id)).resolves.toBeNull()
      expect(failedCleanup).toBe(1)
      expect(stored!).toContain('Review the old report.')
      if (run === 'restart') releaseConversationComposerDraftPersistence(before)

      const reopened = createSqliteConversationRepository(provider)
      await expect(reopened.loadRecord(chat.id)).resolves.toBeUndefined()
      await expect(reopened.compareAndReplaceSnapshot(backup, [action === 'history clear' ? [] : [other]], async () => {})).resolves.toBe(true)
      const drafts = run === 'restart' ? open(reopened) : before
      cold = drafts
      bindConversationComposerDraftPersistence(drafts)
      await expect(loadConversationComposerDraft(chat.id)).resolves.toBeNull()
      await expect(loadDeferredConversationComposerDraft(chat.id)).resolves.toBeNull()
      if (action === 'history clear') await expect(loadConversationComposerDraft(other.id)).resolves.toBeNull()
      else await expect(loadConversationComposerDraft(other.id)).resolves.toMatchObject({ content: 'Keep this unrelated draft.', documents })
      await expect(loadConversationComposerDraft('__setup__')).resolves.toMatchObject({ content: 'Keep this setup draft.' })

      rejectDraftWrites = false
      await drafts.append!(chat.id, 'Fresh question after restore.')
      await expect(loadConversationComposerDraft(chat.id)).resolves.toMatchObject({ content: 'Fresh question after restore.' })
      expect(await loadConversationComposerDraft(chat.id)).not.toHaveProperty('documents')
      await expect(deferConversationComposerDraft(chat.id, 'composer-new-question', 'New recovery.', attachments, () => true)).resolves.toBe(true)
      await expect(loadDeferredConversationComposerDraft(chat.id)).resolves.toMatchObject({ content: 'New recovery.', documents })
    } finally {
      releaseConversationComposerDraftPersistence(cold ?? before)
      releaseConversationStorePersistence(port)
      native.close()
    }
  },
)

it.each(['autosave', 'source append', 'legacy save'] as const)(
  'does not restore an ordinary %s from a deleted conversation when its ID returns from a backup', async savedBy => {
    const { native, repository, provider } = referenceDatabase()
    const chat = referenceRecord('retired-primary-chat')
    const other = referenceRecord('unrelated-primary-chat')
    const documents = [{ id: 'saved-document:doc', documentId: 'doc', name: 'Saved report' }]
    let stored: unknown = null
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    const open = (repo: typeof repository) => createConversationComposerDraftPersistence({ storage,
      readDraftOwner: key => repo.readComposerDraftOwner(key) })
    let drafts = open(repository)
    const port = {
      loadHistoryPage: repository.loadHistoryPage, loadRecord: repository.loadRecord, saveRecord: repository.save,
      deleteRecord: repository.remove, replaceRecords: repository.replaceAll, resetRecords: repository.clear,
      readActiveSelection: async () => null, writeActiveSelection: async () => undefined,
    }
    bindConversationStorePersistence(port)
    bindConversationComposerDraftPersistence(drafts)
    try {
      await repository.save(chat)
      await repository.save(other)
      if (savedBy === 'legacy save') {
        const legacy = createConversationComposerDraftPersistence({ storage })
        await legacy.save(chat.id, 'Old unsent text.', undefined, documents)
      } else await saveConversationComposerDraft(chat.id, 'Old unsent text.', documents)
      if (savedBy === 'source append') await appendToConversationComposerDraft(chat.id, 'Old appended source.')
      await saveConversationComposerDraft(other.id, 'Unrelated draft.', documents)
      const oldContent = savedBy === 'source append' ? 'Old unsent text.\n\nOld appended source.' : 'Old unsent text.'
      const backup = await repository.loadReplacementSnapshot()

      native.exec(`CREATE TRIGGER reject_primary_chat_delete BEFORE DELETE ON conversation_records
        WHEN OLD.id = 'retired-primary-chat' BEGIN SELECT RAISE(ABORT, 'fixture: delete failed'); END;`)
      await expect(deleteConversationRecord(chat.id)).rejects.toThrow('fixture: delete failed')
      await expect(loadConversationComposerDraft(chat.id)).resolves.toMatchObject({ content: oldContent, documents })
      native.exec('DROP TRIGGER reject_primary_chat_delete')

      await deleteConversationRecord(chat.id)
      await expect(loadConversationComposerDraft(chat.id)).resolves.toBeNull()
      releaseConversationComposerDraftPersistence(drafts)

      const reopened = createSqliteConversationRepository(provider)
      await expect(reopened.compareAndReplaceSnapshot(backup, [[other]], async () => {})).resolves.toBe(true)
      drafts = open(reopened)
      bindConversationComposerDraftPersistence(drafts)
      await expect(loadConversationComposerDraft(chat.id)).resolves.toBeNull()
      await expect(loadConversationComposerDraft(other.id)).resolves.toMatchObject({ content: 'Unrelated draft.', documents })

      if (savedBy === 'source append') await appendToConversationComposerDraft(chat.id, 'Fresh text after restore.')
      else await saveConversationComposerDraft(chat.id, 'Fresh text after restore.')
      const fresh = await open(reopened).load(chat.id)
      expect(fresh).toMatchObject({ content: 'Fresh text after restore.' })
      expect(fresh).not.toHaveProperty('documents')

      if (savedBy === 'autosave') {
        // Local reset clears the draft store before its owning records and generations.
        await resetConversationComposerDrafts(() => drafts.clear())
        await replaceConversationRecords([], 'local-data-reset')
        await reopened.save(chat)
        await expect(open(reopened).load(chat.id)).resolves.toBeNull()
        await saveConversationComposerDraft(chat.id, 'New draft after local reset.')
        await expect(open(reopened).load(chat.id)).resolves.toMatchObject({ content: 'New draft after local reset.' })
      }
    } finally {
      releaseConversationComposerDraftPersistence(drafts)
      releaseConversationStorePersistence(port)
      native.close()
    }
  },
)

it.each(['save', 'append', 'promote'] as const)(
  'reclaims a deleted chat’s slot instead of evicting the oldest live draft (%s)', async action => {
    const { native, repository, provider, queries } = referenceDatabase()
    const removed = referenceRecord('retired')
    let stored: ConversationComposerDraftEnvelope | null = null
    const storage = { read: async () => stored, write: async (value: ConversationComposerDraftEnvelope) => { stored = value }, remove: async () => { stored = null } }
    const open = (repo = repository) => createConversationComposerDraftPersistence({
      storage, now: () => 100, readDraftOwner: repo.readComposerDraftOwner, readDraftOwners: repo.readComposerDraftOwners,
    })
    try {
      await repository.save(removed)
      const drafts = open()
      await drafts.save('oldest', 'Unsent note', 1)
      for (let index = 2; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
        await drafts.save('live-' + index, 'Other draft', index)
      }
      const writer = action === 'promote' ? createConversationComposerDraftPersistence({ storage, now: () => 100 }) : drafts
      await writer.save(removed.id, 'Retired note', 90)
      await repository.remove(removed.id)
      if (action !== 'save') await repository.save(removed)
      const next = action === 'save' ? drafts : open(createSqliteConversationRepository(provider))
      await expect(next.load(removed.id)).resolves.toBeNull()
      queries.length = 0
      if (action === 'promote') {
        await next.defer!('new', 'composer-queued', 'New work', [])
        await next.promoteDeferred!('new', 'composer-queued')
      } else await next[action]!('new', 'New work')

      expect(queries.filter(sql => sql.includes('conversation_composer_draft_deletions') && sql.includes('json_each'))).toHaveLength(1)
      const keys = (await storage.read())?.drafts.map(record => record.key)
      expect(keys).toHaveLength(CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS)
      expect(keys).not.toContain(removed.id)
      const reopened = open()
      await expect(reopened.load('oldest')).resolves.toMatchObject({ content: 'Unsent note' })
      await expect(reopened.load('new')).resolves.toMatchObject({ content: 'New work' })
    } finally { native.close() }
  },
)

function draftCapacityFixture() {
  const { native, repository, provider } = referenceDatabase()
  let stored: ConversationComposerDraftEnvelope | null = null
  const storage = { read: async () => stored, write: async (value: ConversationComposerDraftEnvelope) => { stored = value }, remove: async () => { stored = null } }
  const open = () => {
    const repo = createSqliteConversationRepository(provider)
    return createConversationComposerDraftPersistence({
      storage, now: () => 100,
      readDraftOwner: key => key === '__setup__' ? Promise.resolve({ generation: '0', acceptsUnversionedPrimary: true }) : repo.readComposerDraftOwner(key),
      readDraftOwners: keys => repo.readComposerDraftOwners(keys.filter(key => key !== '__setup__')),
      hasAcceptedSubmission: (key, id) => repo.hasAcceptedComposerSubmission(id, key === '__setup__' ? undefined : key),
    })
  }
  return { native, repository, storage, open }
}

it.each(['save', 'append', 'promote'] as const)(
  'reclaims a committed setup submission at draft capacity without opening setup first (%s)', async action => {
    const { native, repository, storage, open } = draftCapacityFixture()
    const chat = referenceRecord('first-turn')
    const id = 'composer-setup'
    try {
      const drafts = open()
      await drafts.save('oldest', 'Unsent note', 1)
      for (let index = 2; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
        await drafts.save('live-' + index, 'Other draft', index)
      }
      await drafts.save('__setup__', 'First turn', 90, [], id)
      await repository.save({ ...chat, messages: [{ id, role: 'user', content: 'First turn', timestamp: 90, status: 'done' }] })
      // Restart after the message commits but before the setup editor clears its submission.
      const next = open()
      if (action === 'promote') {
        await next.defer!(chat.id, 'composer-queued', 'Next turn', [])
        await next.promoteDeferred!(chat.id, 'composer-queued')
      } else await next[action]!(chat.id, 'Next turn')

      const reopened = open()
      await expect(reopened.load('oldest')).resolves.toMatchObject({ content: 'Unsent note' })
      await expect(reopened.load(chat.id)).resolves.toMatchObject({ content: 'Next turn' })
      const keys = (await storage.read())?.drafts.map(record => record.key)
      expect(keys).toHaveLength(CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS)
      expect(keys).not.toContain('__setup__')
    } finally { native.close() }
  },
)

it.each(['deleted and restored', 'committed'] as const)(
  'reclaims only the obsolete parked turn at draft capacity (%s)', async reason => {
    const { native, repository, storage, open } = draftCapacityFixture()
    const chat = referenceRecord('previous')
    const id = 'composer-shared'
    try {
      await repository.save(chat)
      const drafts = open()
      await drafts.defer!('unrelated', id, 'Still queued', [])
      for (let index = 0; index < 22; index++) await drafts.defer!('busy', 'composer-' + index, 'Queued ' + index, [])
      const live = (await storage.read())!.deferredDrafts!
      await drafts.defer!(chat.id, id, 'Previous turn', [])
      if (reason === 'committed') {
        await repository.save({ ...chat, messages: [...chat.messages, { id, role: 'user', content: 'Previous turn', timestamp: 90, status: 'done' }] })
      } else {
        await repository.remove(chat.id)
        await repository.save(chat)
      }

      await open().defer!('new', 'composer-next', 'New turn', [])
      expect((await storage.read())?.deferredDrafts).toEqual([...live, expect.objectContaining({ key: 'new', submissionId: 'composer-next' })])
      const reopened = open()
      await expect(reopened.loadDeferred!('unrelated')).resolves.toMatchObject({ submissionId: id, content: 'Still queued' })
      await expect(reopened.loadDeferred!('new')).resolves.toMatchObject({ content: 'New turn' })
    } finally { native.close() }
  },
)

it('preserves an unversioned primary created after a deletion and restore on the previous schema', async () => {
  const { native, repository, provider } = referenceDatabase()
  const chat = referenceRecord('legacy-same-id')
  let stored: unknown = null
  const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
  try {
    await repository.save(chat)
    // Seed the preceding on-disk schema and an already-restored conversation.
    native.exec(`ALTER TABLE conversation_composer_draft_deletions DROP COLUMN retiresUnversionedPrimary;
      DELETE FROM platform_schema_migrations WHERE scope = 'conversations' AND version = 8;
      INSERT INTO conversation_composer_draft_deletions (conversationId, revision)
      SELECT 'legacy-same-id', revision FROM conversation_search_revision WHERE id = 1;`)
    const legacy = createConversationComposerDraftPersistence({ storage })
    await legacy.save(chat.id, 'Still-current note saved by the previous version.')
    await legacy.save('unknown-to-history', 'Legacy draft with no deletion evidence.')
    const upgraded = createSqliteConversationRepository(provider)
    const drafts = createConversationComposerDraftPersistence({
      storage, readDraftOwner: upgraded.readComposerDraftOwner, readDraftOwners: upgraded.readComposerDraftOwners,
    })
    for (let index = 0; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS - 1; index++) {
      await drafts.save('other-' + index, 'Other draft', Date.now() - 1_000)
    }

    await expect(drafts.load(chat.id)).resolves.toMatchObject({ content: 'Still-current note saved by the previous version.' })
    await expect(drafts.load('unknown-to-history')).resolves.toMatchObject({ content: 'Legacy draft with no deletion evidence.' })
  } finally { native.close() }
})

it.each(['message deletion', 'conversation deletion', 'history clear', 'backup replacement'] as const)(
  'keeps an accepted setup draft retired after %s but removes its receipt on an explicit reset', async action => {
    const { native, repository, provider } = referenceDatabase()
    const chat = referenceRecord('receipt-owner')
    const id = 'composer-local-submission'
    const content = 'Local draft'
    const documents = [{ id: 'selection', documentId: 'doc', name: 'Local note' }]
    const before = { ...chat, messages: [...chat.messages] }
    let stored: unknown = null
    const storage = {
      read: async () => stored,
      write: async (value: unknown) => { stored = value },
      remove: async () => { throw new Error('fixture: draft cleanup failed') },
    }
    try {
      const drafts = createConversationComposerDraftPersistence({ storage })
      await drafts.save('__setup__', content, undefined, documents, id)
      await repository.save({ ...chat, messages: [...chat.messages, { id, role: 'user', content, timestamp: 2, status: 'done' }] })
      await expect(drafts.remove('__setup__', id)).rejects.toThrow('draft cleanup failed')

      if (action === 'message deletion') await repository.save(before)
      if (action === 'conversation deletion') await repository.remove(chat.id)
      if (action === 'history clear') await repository.replaceAll([])
      if (action === 'backup replacement') {
        const source = await repository.loadReplacementSnapshot()
        await expect(repository.compareAndReplaceSnapshot([before], [source], async () => {})).resolves.toBe(true)
      }

      const cold = createSqliteConversationRepository(provider)
      expect((await cold.loadRecord(chat.id))?.messages.some(message => message.id === id)).not.toBe(true)
      await expect(cold.hasAcceptedComposerSubmission(id, chat.id)).resolves.toBe(true)
      await expect(cold.hasAcceptedComposerSubmission(id, 'unrelated-chat')).resolves.toBe(false)
      const coldDrafts = createConversationComposerDraftPersistence({ storage,
        hasAcceptedSubmission: (key, submissionId) => cold.hasAcceptedComposerSubmission(submissionId, key === '__setup__' ? undefined : key) })
      await expect(coldDrafts.load('__setup__')).resolves.toBeNull()

      await cold.clear()
      await expect(cold.hasAcceptedComposerSubmission(id)).resolves.toBe(false)
      expect(native.query('SELECT COUNT(*) AS count FROM conversation_composer_submission_receipts').get()).toEqual({ count: 0 })
    } finally { native.close() }
  },
)

it('only keeps current locally committed Composer user submissions and rolls back a failed receipt write', async () => {
  const { native, repository } = referenceDatabase()
  const chat = referenceRecord('receipt-policy')
  const user = (id: string) => ({ id, role: 'user' as const, content: 'local draft', timestamp: 2, status: 'done' as const })
  const receiptCount = () => native.query('SELECT COUNT(*) AS count FROM conversation_composer_submission_receipts').get()
  try {
    const imported = user('composer-imported-only')
    await repository.replaceAll([{ ...chat, messages: [imported] }])
    await expect(repository.hasAcceptedComposerSubmission(imported.id, chat.id)).resolves.toBe(true) // Legacy live-message fallback.
    await repository.replaceAll([])
    await expect(repository.hasAcceptedComposerSubmission(imported.id, chat.id)).resolves.toBe(false)

    const id = 'composer-actual'
    const assistant = { ...user('composer-assistant'), role: 'assistant' as const }
    const first = { ...chat, messages: [user(id), user('ordinary-id'), assistant] }
    const nowBefore = Date.now()
    await repository.save(first)
    expect(receiptCount()).toEqual({ count: 1 })
    const receipt = native.query('SELECT expiresAt FROM conversation_composer_submission_receipts WHERE submissionId = ?').get(id) as { expiresAt: number }
    expect(receipt.expiresAt).toBeGreaterThanOrEqual(nowBefore + CONVERSATION_COMPOSER_DRAFT_TTL_MS)
    expect(receipt.expiresAt).toBeLessThanOrEqual(Date.now() + CONVERSATION_COMPOSER_DRAFT_TTL_MS)
    await expect(repository.hasAcceptedComposerSubmission(assistant.id)).resolves.toBe(false)
    await expect(repository.hasAcceptedComposerSubmission('ordinary-id')).resolves.toBe(false)

    await repository.remove(chat.id)
    native.query('UPDATE conversation_composer_submission_receipts SET expiresAt = 1').run()
    await expect(repository.hasAcceptedComposerSubmission(id)).resolves.toBe(false)

    const nextSubmission = user('composer-next')
    const next = { ...chat, messages: [nextSubmission] }
    native.exec(`CREATE TRIGGER reject_composer_receipt BEFORE INSERT ON conversation_composer_submission_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture receipt write failed'); END;`)
    await expect(repository.save(next)).rejects.toThrow('fixture receipt write failed')
    await expect(repository.loadRecord(chat.id)).resolves.toBeUndefined()
    await expect(repository.hasAcceptedComposerSubmission(nextSubmission.id)).resolves.toBe(false)
    native.exec('DROP TRIGGER reject_composer_receipt')

    await repository.save(next)
    expect(receiptCount()).toEqual({ count: 1 })
    await expect(repository.hasAcceptedComposerSubmission(nextSubmission.id, chat.id)).resolves.toBe(true)
    await expect(repository.hasAcceptedComposerSubmission(id)).resolves.toBe(false)

    native.exec(`CREATE TRIGGER reject_composer_receipt_removal BEFORE DELETE ON conversation_composer_submission_receipts
      BEGIN SELECT RAISE(ABORT, 'fixture receipt reset failed'); END;`)
    await expect(repository.clear()).rejects.toThrow('fixture receipt reset failed')
    expect(await repository.loadRecord(chat.id)).toEqual(next)
    await expect(repository.hasAcceptedComposerSubmission(nextSubmission.id, chat.id)).resolves.toBe(true)
  } finally { native.close() }
})

describe('provider citation metadata in conversation records (host SQLite)', () => {
  it('retains the exact answer association through save, adapter reconstruction, paging and snapshot replacement', async () => {
    const { Database } = require('bun:sqlite')
    const native = new Database(':memory:')
    const executor: SqliteExecutor = {
      async exec(sql) { native.exec(sql) },
      async run(sql, values = []) {
        const result = native.query(sql).run(...values)
        return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
      },
      async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).get(...values) as Row | null },
      async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).all(...values) as Row[] },
    }
    const db: SqliteDatabase = { ...executor, async transaction(work) {
      native.exec('BEGIN IMMEDIATE')
      try { const result = await work(executor); native.exec('COMMIT'); return result }
      catch (error) { native.exec('ROLLBACK'); throw error }
    } }
    const provider: SqliteDatabaseProvider = { get: async () => db }
    const answer = 'Answer 日本語 😀\r\n'
    const providerSupport = createProviderCitationSupportBinder(answer)([{ text: '日本語 😀', partIndex: 1, startByte: 8, endByte: 22 }])!
    const record: Conversation = {
      id: 'citation-record', title: 'Synthetic citation persistence', providerId: 'fixture', model: 'fixture',
      systemPrompt: '', temperature: 0, maxTokens: 10, createdAt: 1, updatedAt: 2,
      messages: [{ id: 'answer', role: 'assistant', content: answer, responseText: answer, status: 'done', timestamp: 1,
        citations: [{ id: 'https://example.test/a', type: 'web', title: 'Source', url: 'https://example.test/a', providerSupport }] }],
    }
    try {
      await createSqliteConversationRepository(provider).save(record)
      const reopened = createSqliteConversationRepository(provider)
      const loaded = (await reopened.loadRecord(record.id))!
      expect(loaded.messages[0].citations).toEqual(record.messages[0].citations)
      expect(loaded.messages[0].responseText).toBe(answer)
      expect((await reopened.loadPage({ limit: 1 })).conversations[0].messages[0].citations).toEqual(record.messages[0].citations)
      const snapshot = JSON.parse(JSON.stringify(await reopened.loadReplacementSnapshot())) as Conversation[]
      await reopened.replaceAll(snapshot)
      expect((await createSqliteConversationRepository(provider).loadAll())[0].messages[0].citations).toEqual(record.messages[0].citations)
      loaded.messages[0].responseText = `${answer}Later continuation`
      await reopened.save(loaded)
      const changed = (await reopened.loadRecord(record.id))!.messages[0]
      expect(changed.citations?.[0].providerSupport).toEqual(providerSupport)
      expect(isProviderCitationSupportCurrent(changed.citations![0].providerSupport!, changed.responseText!)).toBe(false)
      expect(await db.getFirst('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' })
    } finally { native.close() }
  })
})

function referenceDatabase(afterRead?: (sql: string, rows: readonly object[], values: readonly SqliteValue[]) => void | Promise<void>) {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  const queries: string[] = []
  const queueKey = `conversation-reference-${crypto.randomUUID()}`
  const schedule = <Value>(operation: () => Promise<Value>) => scheduleSqliteDatabaseOperation(queueKey, operation)
  let onTransactionQueued: (() => void) | undefined
  const executor: SqliteExecutor = {
    async exec(sql) { queries.push(sql); native.exec(sql) },
    async run(sql, values = []) {
      queries.push(sql); const result = native.query(sql).run(...values)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      queries.push(sql)
      const row = native.query(sql).get(...values) as Row | null
      await afterRead?.(sql, row ? [row] : [], values)
      return row
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      queries.push(sql)
      const rows = native.query(sql).all(...values) as Row[]
      await afterRead?.(sql, rows, values)
      return rows
    },
  }
  const database: SqliteDatabase = {
    exec: sql => schedule(() => executor.exec(sql)),
    run: (sql, values) => schedule(() => executor.run(sql, values)),
    getFirst: (sql, values) => schedule(() => executor.getFirst(sql, values)),
    getAll: (sql, values) => schedule(() => executor.getAll(sql, values)),
    transaction(work) {
      const pending = schedule(async () => {
        native.exec('BEGIN')
        try { const result = await work(executor); native.exec('COMMIT'); return result }
        catch (error) { native.exec('ROLLBACK'); throw error }
      })
      const queued = onTransactionQueued
      onTransactionQueued = undefined
      queued?.()
      return pending
    },
  }
  const provider: SqliteDatabaseProvider = { get: async () => database }
  return {
    native, queries, provider, repository: createSqliteConversationRepository(provider),
    nextTransactionQueued: () => new Promise<void>(resolve => { onTransactionQueued = resolve }),
  }
}

const recoveredWritebackTrace: ProcessTrace = {
  id: 'workspace-writeback:run-fixture', type: 'system', title: 'Workspace writeback', status: 'done',
  startedAt: 12, completedAt: 12, durationMs: 0,
  metadata: { assistantRunId: 'run-fixture', workspaceId: 'scope-fixture', origin: 'recovered',
    status: 'applied', repositoryAuthorityRevision: 1, authorityRevision: 2 },
}

it('persists an unloaded message writeback once without moving the history row or replacing equivalent live evidence', async () => {
  const { native, queries, repository, provider } = referenceDatabase()
  try {
    const record = referenceRecord('receipted-chat')
    const user: Conversation['messages'][number] = { id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 }
    const answer: Conversation['messages'][number] = { id: 'answer', role: 'assistant', content: 'Answer', status: 'done', timestamp: 2 }
    const live = { ...recoveredWritebackTrace, title: 'Earlier language', startedAt: 8, completedAt: 13, durationMs: 5,
      metadata: { ...recoveredWritebackTrace.metadata, origin: 'returned', status: 'replayed' } }
    record.messages = [user, answer, { ...answer, id: 'live', retrievalTrace: [live] }]
    await repository.save(record)
    const revision = () => native.query('SELECT snapshotRevision FROM conversation_record_state WHERE conversationId = ?').get(record.id).snapshotRevision
    const originalRevision = revision()
    const history = await repository.loadHistoryPage()
    const reopened = createSqliteConversationRepository(provider)
    await reopened.loadHistoryPage()
    queries.length = 0
    const signal = new AbortController().signal
    const trace = { ...recoveredWritebackTrace, content: 'token=synthetic-test-value' }
    expect(await reopened.persistRecoveredWorkspaceWritebackTrace(record.id, answer.id, trace, signal))
      .toMatchObject({ outcome: 'projected', trace: { content: '[redacted]' } })
    expect(queries.filter(sql => /SELECT .*messageJson/i.test(sql))).toEqual([
      expect.stringContaining('WHERE message.conversationId = ? AND message.id = ?'),
    ])
    expect(revision()).toBeGreaterThan(originalRevision)
    const projectedRevision = revision()
    expect(await reopened.persistRecoveredWorkspaceWritebackTrace(record.id, answer.id, recoveredWritebackTrace, signal))
      .toMatchObject({ outcome: 'unchanged', trace: { content: '[redacted]' } })
    expect(await reopened.persistRecoveredWorkspaceWritebackTrace(record.id, 'live', recoveredWritebackTrace, signal))
      .toEqual({ outcome: 'unchanged', trace: live })
    expect(await reopened.persistRecoveredWorkspaceWritebackTrace(record.id, user.id, trace, signal)).toEqual({ outcome: 'missing' })
    expect(revision()).toBe(projectedRevision)
    expect(await reopened.loadHistoryPage()).toEqual(history)
    const loaded = await reopened.loadRecord(record.id)
    expect(loaded?.updatedAt).toBe(record.updatedAt)
    expect(loaded?.messages).toEqual([user, { ...answer, retrievalTrace: [{ ...recoveredWritebackTrace, content: '[redacted]' }] },
      { ...answer, id: 'live', retrievalTrace: [live] }])
  } finally { native.close() }
})

it('does not resurrect a deleted writeback target and rolls back when the snapshot stamp fails', async () => {
  const { native, repository } = referenceDatabase()
  try {
    const record = referenceRecord('faulted-receipted-chat')
    const answer: Conversation['messages'][number] = { id: 'answer', role: 'assistant', content: 'Answer', status: 'done', timestamp: 2 }
    record.messages = [answer]
    await repository.save(record)
    const signal = new AbortController().signal
    native.exec(`CREATE TRIGGER reject_writeback_revision BEFORE UPDATE OF messageCount ON conversation_record_state
      BEGIN SELECT RAISE(ABORT, 'Snapshot stamp fault'); END;`)
    await expect(repository.persistRecoveredWorkspaceWritebackTrace(record.id, answer.id, recoveredWritebackTrace, signal))
      .rejects.toThrow('Snapshot stamp fault')
    expect((await repository.loadRecord(record.id))?.messages).toEqual([answer])
    native.exec('DROP TRIGGER reject_writeback_revision')
    await repository.save({ ...record, messages: [] })
    expect(await repository.persistRecoveredWorkspaceWritebackTrace(record.id, answer.id, recoveredWritebackTrace, signal))
      .toEqual({ outcome: 'missing' })
    expect((await repository.loadRecord(record.id))?.messages).toEqual([])
    await repository.remove(record.id)
    expect(await repository.persistRecoveredWorkspaceWritebackTrace(record.id, answer.id, recoveredWritebackTrace, signal))
      .toEqual({ outcome: 'missing' })
    expect(await repository.loadRecord(record.id)).toBeUndefined()
  } finally { native.close() }
})

it.each(['absent', 'unconfirmed'] as const)('retains a committed writeback after a queued save with %s evidence', async (kind) => {
  let queueStaleSave: (() => Promise<void>) | undefined
  const { native, repository, nextTransactionQueued, provider } = referenceDatabase((sql) => {
    if (!sql.includes('WHERE message.conversationId = ? AND message.id = ?')) return
    return queueStaleSave?.()
  })
  try {
    const record = referenceRecord('stale-writeback-snapshot')
    const answer: Conversation['messages'][number] = { id: 'answer', role: 'assistant', content: 'Before edit', status: 'done', timestamp: 2 }
    record.messages = [answer]
    await repository.save(record)
    const stale = (await repository.loadRecord(record.id))!
    const unrelated: ProcessTrace = { id: 'other-tool', type: 'system', title: 'Unrelated update', status: 'done' }
    const unresolved: ProcessTrace = { ...recoveredWritebackTrace, status: 'error',
      metadata: { ...recoveredWritebackTrace.metadata, status: 'unknown', origin: 'thrown' } }
    const edited = { ...stale, updatedAt: 10, messages: [{ ...stale.messages[0], content: 'Edited after recovery started',
      retrievalTrace: kind === 'absent' ? [unrelated] : [unrelated, unresolved] }] }
    let saving: Promise<void> | undefined
    queueStaleSave = () => {
      queueStaleSave = undefined
      const queued = nextTransactionQueued()
      saving = repository.save(edited)
      return queued
    }
    const result = await repository.persistRecoveredWorkspaceWritebackTrace(
      record.id, answer.id, recoveredWritebackTrace, new AbortController().signal,
    )
    expect(result.outcome).toBe('projected')
    expect(saving).toBeDefined()
    await saving
    const reopened = createSqliteConversationRepository(provider)
    expect(await reopened.loadRecord(record.id)).toMatchObject({ ...edited,
      messages: [{ ...edited.messages[0], retrievalTrace: [unrelated, recoveredWritebackTrace] }] })

    // Importing a replacement with the same IDs must not carry evidence across snapshots.
    await reopened.replaceAll([edited])
    expect(await reopened.loadRecord(record.id)).toMatchObject(edited)

    // Removing a message, then adding a new message with that ID, must not carry evidence either.
    expect((await reopened.persistRecoveredWorkspaceWritebackTrace(
      record.id, answer.id, recoveredWritebackTrace, new AbortController().signal,
    )).outcome).toBe('projected')
    await reopened.save({ ...edited, messages: [] })
    await reopened.save(edited)
    expect(await reopened.loadRecord(record.id)).toMatchObject(edited)
  } finally { native.close() }
})

const referenceRoute: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'route', name: 'Route', mode: 'fallback',
  primary: { providerId: 'other', model: 'Primary' }, backup: { providerId: 'A', model: 'Requested-Alias' }, crossProvider: 'ask' }
function referenceRecord(id: string, updatedAt = 1): Conversation {
  return { id, title: id, providerId: 'other', model: 'Primary', routingPlan: referenceRoute,
    systemPrompt: 'PRIVATE PROMPT MUST NOT ESCAPE', temperature: 0, maxTokens: 10, createdAt: 1, updatedAt,
    messages: [{ id: `${id}-message`, role: 'user', content: 'PRIVATE HISTORY MUST NOT ESCAPE', timestamp: 1, status: 'done' }] }
}

const middleMarker = 'Archived copper lantern'

function longRecord(): Conversation {
  const record = referenceRecord('long-conversation')
  record.messages = Array.from({ length: 4096 }, (_, index) => ({
    id: `message-${index}`, role: 'user', status: 'done', timestamp: index,
    content: index === 2048 ? middleMarker : 'Routine note',
  }))
  return record
}

function withChangedEndpoints(record: Conversation, marker: string): Conversation {
  const messages = record.messages.slice()
  messages[0] = { ...messages[0], content: `First ${marker}` }
  messages[messages.length - 1] = { ...messages[messages.length - 1], content: `Last ${marker}` }
  return { ...record, messages }
}

function includesMessage(batch: readonly object[], conversationId: string, messageId: string) {
  return batch.some(row => 'conversationId' in row && row.conversationId === conversationId && 'id' in row && row.id === messageId)
}

const messageBatchByteLimit = 2 * 1024 * 1024

function transferredMessages(rows: readonly object[]) {
  return rows.flatMap(row => (
    'conversationId' in row && typeof row.conversationId === 'string' && 'id' in row && typeof row.id === 'string' &&
    'messageJson' in row && typeof row.messageJson === 'string'
      ? [{ conversationId: row.conversationId, id: row.id, bytes: Buffer.byteLength(row.messageJson, 'utf8') }]
      : []
  ))
}

function multibyteRecord(id: string, updatedAt: number, count: number, repeats = 130_000): Conversation {
  const record = referenceRecord(id, updatedAt)
  const body = '\u4e2d\u{1f680}'.repeat(repeats)
  record.messages = Array.from({ length: count }, (_, index) => ({
    id: `${id}-${index}`, role: 'user', status: 'done', timestamp: index,
    content: `${body}\nUnique ending ${id}-${index}`,
  }))
  return record
}

describe('conversation snapshot reads through host SQLite', () => {
  it.each(['get', 'loadRecord', 'loadPage', 'loadSearchPage'] as const)('%s keeps a consistent record while a save adds a message', async method => {
    const target = referenceRecord('target', 2)
    const older = referenceRecord('older', 1)
    const updated: Conversation = { ...target, title: 'Updated', updatedAt: 3, messages: [
      ...target.messages, { id: 'next', role: 'user', content: 'New message', status: 'done', timestamp: 3 },
    ] }
    let onStateRead: (() => Promise<void>) | undefined
    const { native, repository, nextTransactionQueued } = referenceDatabase(sql => {
      if (!sql.includes('stateJson') || !/^(?:SELECT|WITH)\b/.test(sql)) return
      const read = onStateRead
      onStateRead = undefined
      return read?.()
    })
    let writing: Promise<void> | undefined
    try {
      await repository.replaceAll([target, older])
      onStateRead = () => {
        // Queue the writer before the next message query can be requested. Do not
        // wait for the commit here: the reader still holds the file queue slot.
        const queued = nextTransactionQueued()
        writing = repository.save(updated)
        return queued
      }

      if (method === 'loadPage') {
        const page = await repository.loadPage({ limit: 1 })
        expect(page.conversations).toEqual([target])
        expect(page.hasMore).toBe(true)
        expect(page.nextCursor).toEqual(expect.any(String))
        expect(await repository.loadPage({ limit: 1, cursor: page.nextCursor })).toEqual({ conversations: [older], hasMore: false })
      } else if (method === 'loadSearchPage') {
        const page = await repository.loadSearchPage({ limit: 1 })
        expect(page).toEqual({ conversations: [target], unreadable: 0, hasMore: true, nextCursor: expect.any(String) })
        await writing
        await expect(repository.loadSearchPage({ limit: 1, cursor: page.nextCursor })).rejects.toBeInstanceOf(ConversationSearchChangedError)
      } else if (method === 'get') {
        expect((await repository.get(target.id))?.messages).toMatchObject([{ id: target.messages[0].id }])
      } else {
        expect(await repository.loadRecord(target.id)).toEqual(target)
      }
      expect(writing).toBeDefined()
      await writing
      expect(await repository.loadRecord(target.id)).toEqual(updated)
    } finally {
      try { await writing } finally { native.close() }
    }
  })

  it('lets a queued save commit during a long addressed read without mixing message revisions', async () => {
    const record = longRecord()
    const updated = withChangedEndpoints(record, 'committed during open')
    const lastId = record.messages[record.messages.length - 1].id
    let onBatch: ((rows: readonly object[]) => Promise<void> | undefined) | undefined
    const { native, repository, provider, nextTransactionQueued } = referenceDatabase((sql, rows) => {
      // The save's incremental lookup selects message JSON without conversationId.
      if (sql.includes('messageJson') && rows.some(row => 'conversationId' in row)) return onBatch?.(rows)
    })
    const writer = createSqliteConversationRepository(provider)
    let writing: Promise<void> | undefined
    try {
      const other = referenceRecord('other')
      await repository.replaceAll([other, record])
      await writer.loadRecord(other.id)
      const batchSizes: number[] = []
      const order: string[] = []
      onBatch = rows => {
        batchSizes.push(rows.length)
        if (includesMessage(rows, record.id, lastId)) order.push('read tail')
        if (writing) return
        // Wait for the save to enter the file queue, not to finish inside our read transaction.
        const queued = nextTransactionQueued()
        writing = writer.save(updated).then(() => { order.push('saved') })
        return queued
      }

      const loaded = await repository.loadRecord(record.id)
      expect(writing).toBeDefined()
      await writing
      expect(batchSizes[0]).toBe(2_048)
      expect(Math.max(...batchSizes)).toBeLessThanOrEqual(2_048)
      expect(order).toEqual(['saved', 'read tail'])
      expect(loaded).toEqual(updated)
    } finally {
      try { await writing } finally { native.close() }
    }
  })

  it('continues a long addressed read without restarting when another conversation is renamed', async () => {
    const record = longRecord()
    const other = referenceRecord('other')
    const lastId = record.messages[record.messages.length - 1].id
    const renamedTitle = 'Renamed'
    let headReads = 0
    const tailReads: { inTransaction: boolean; row: unknown }[] = []
    let onBatch: ((rows: readonly object[]) => Promise<void> | undefined) | undefined
    const { native, repository, provider, nextTransactionQueued } = referenceDatabase((sql, rows) => {
      if (sql.includes('messageJson')) return onBatch?.(rows)
    })
    const writer = createSqliteConversationRepository(provider)
    let writing: Promise<boolean> | undefined
    try {
      await repository.replaceAll([other, record])
      await writer.loadRecord(other.id)
      onBatch = rows => {
        if (includesMessage(rows, record.id, lastId)) {
          tailReads.push({ inTransaction: native.inTransaction,
            row: native.query('SELECT title FROM conversation_records WHERE id = ?').get(other.id) })
        }
        if (!includesMessage(rows, record.id, record.messages[0].id)) return
        headReads++
        if (writing) return
        const queued = nextTransactionQueued()
        writing = writer.renameRecord(other.id, renamedTitle, 2)
        return queued
      }

      expect(await repository.loadRecord(record.id)).toEqual(record)
      expect(await writing).toBe(true)
      expect(headReads).toBe(1)
      expect(tailReads).toEqual([{ inTransaction: false, row: { title: renamedTitle } }])
    } finally {
      try { await writing } finally { native.close() }
    }
  })

  it('restarts a long addressed read when an atomic replacement recreates the same conversation ID', async () => {
    const record = longRecord()
    const replacement = withChangedEndpoints(record, 'recreated during open')
    const other = referenceRecord('other')
    const lastId = record.messages[record.messages.length - 1].id
    const order: string[] = []
    let onBatch: ((rows: readonly object[]) => Promise<void> | undefined) | undefined
    const { native, repository, provider, nextTransactionQueued } = referenceDatabase((sql, rows) => {
      if (sql.includes('messageJson')) return onBatch?.(rows)
    })
    const writer = createSqliteConversationRepository(provider)
    let writing: Promise<void> | undefined
    try {
      await repository.replaceAll([other, record])
      await writer.loadRecord(other.id)
      onBatch = rows => {
        if (includesMessage(rows, record.id, lastId)) order.push('read tail')
        if (!includesMessage(rows, record.id, record.messages[0].id)) return
        order.push('read head')
        if (writing) return
        const queued = nextTransactionQueued()
        writing = writer.replaceAll([other, replacement]).then(() => { order.push('replaced') })
        return queued
      }

      expect(await repository.loadRecord(record.id)).toEqual(replacement)
      await writing
      expect(order).toEqual(['read head', 'replaced', 'read head', 'read tail'])
    } finally {
      try { await writing } finally { native.close() }
    }
  })

  it('stops addressed message reads after cancellation and releases the file for another record', async () => {
    const record = longRecord()
    const controller = new AbortController()
    const batchSizes: number[] = []
    let reading = false
    const { native, repository } = referenceDatabase((sql, rows) => {
      if (!reading || !sql.includes('messageJson')) return
      batchSizes.push(rows.length)
      controller.abort()
    })
    try {
      await repository.save(record)
      reading = true
      await expect(repository.loadRecord(record.id, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(batchSizes).toEqual([2_048])
      expect(native.inTransaction).toBe(false)

      reading = false
      const other = referenceRecord('other')
      await repository.save(other)
      expect(await repository.loadRecord(other.id)).toEqual(other)
    } finally { native.close() }
  })

  it('rejects corruption in an addressed continuation rather than returning a partial conversation', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const record = longRecord()
      const other = referenceRecord('other')
      await repository.replaceAll([other, record])
      native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ? AND id = ?')
        .run('{broken', record.id, record.messages[record.messages.length - 1].id)

      await expect(repository.loadRecord(record.id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      expect(native.inTransaction).toBe(false)
      expect(await repository.loadRecord(other.id)).toEqual(other)
    } finally { native.close() }
  })

  it('distinguishes an absent record from partially stored records and skips a bad page entry without losing the cursor', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const valid = referenceRecord('valid', 1)
      await repository.replaceAll([valid, referenceRecord('broken', 2), referenceRecord('missing-state', 3), referenceRecord('orphaned-state', 4)])
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run('missing-state')
      native.query('DELETE FROM conversation_records WHERE id = ?').run('orphaned-state')
      native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?').run('{broken', 'broken')

      expect(await repository.get('absent')).toBeUndefined()
      expect(await repository.loadRecord('absent')).toBeUndefined()
      for (const id of ['missing-state', 'orphaned-state', 'broken']) {
        await expect(repository.get(id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
        await expect(repository.loadRecord(id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      }
      const first = await repository.loadPage({ limit: 1 })
      expect(first).toEqual({ conversations: [], hasMore: true, nextCursor: expect.any(String) })
      expect(await repository.loadPage({ limit: 1, cursor: first.nextCursor })).toEqual({ conversations: [valid], hasMore: false })
    } finally { native.close() }
  })
})

describe('addressed conversation context summaries through host SQLite', () => {
  it('reads only the selected settings metadata even when the transcript is unreadable', async () => {
    const { native, repository, queries } = referenceDatabase()
    const selected = referenceRecord('selected')
    selected.contextPolicyOverride = { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.65 }
    selected.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', tools: 'selected', knowledge: 'none' }
    selected.enabledTools = ['synthetic-tool']
    selected.knowledgeSources = []
    const other = { ...referenceRecord('other', 2), providerId: null, model: null, routingPlan: undefined }
    try {
      await repository.replaceAll([selected, other])
      native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?').run('{broken', selected.id)
      queries.length = 0
      expect(await repository.loadContextSummary(selected.id)).toStrictEqual({
        id: selected.id, title: selected.title, providerId: selected.providerId, model: selected.model,
        contextPolicyOverride: selected.contextPolicyOverride,
      })
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/conversation_message_records|messageJson|payloadJson/i)
      queries.length = 0
      expect(await repository.loadResourceSummary(selected.id)).toStrictEqual({
        id: selected.id, resourceScopeOverride: selected.resourceScopeOverride,
        enabledTools: selected.enabledTools, knowledgeSources: [],
      })
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/conversation_message_records|messageJson|payloadJson/i)
      expect(await repository.loadContextSummary(other.id)).toStrictEqual({
        id: other.id, title: other.title, providerId: null, model: null,
      })
      await expect(repository.loadRecord(selected.id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
    } finally { native.close() }
  })

  it('uses the editable state rather than stale index fields and retains historical policy values', async () => {
    const { native, repository } = referenceDatabase()
    const record = referenceRecord('legacy')
    record.contextPolicyOverride = { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 3 }
    try {
      await repository.save(record)
      native.query('UPDATE conversation_records SET providerId = ? WHERE id = ?').run('stale', record.id)
      expect(await repository.loadContextSummary(record.id)).toMatchObject({
        providerId: record.providerId, contextPolicyOverride: record.contextPolicyOverride,
      })
    } finally { native.close() }
  })

  it('distinguishes absent context from incomplete or invalid metadata', async () => {
    const { native, repository } = referenceDatabase()
    const ids = ['missing-state', 'orphan', 'broken', 'wrong-id', 'invalid-count', 'missing-title']
    try {
      await repository.replaceAll(ids.map(id => referenceRecord(id)))
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run('missing-state')
      native.query('DELETE FROM conversation_records WHERE id = ?').run('orphan')
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?').run('{broken', 'broken')
      native.query("UPDATE conversation_record_state SET stateJson = json_set(stateJson, '$.id', 'other') WHERE conversationId = ?").run('wrong-id')
      native.query('UPDATE conversation_record_state SET messageCount = -1 WHERE conversationId = ?').run('invalid-count')
      native.query("UPDATE conversation_record_state SET stateJson = json_remove(stateJson, '$.title') WHERE conversationId = ?").run('missing-title')
      expect(await repository.loadContextSummary('absent')).toBeUndefined()
      expect(await repository.loadResourceSummary('absent')).toBeUndefined()
      for (const id of ids) {
        await expect(repository.loadContextSummary(id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
        await expect(repository.loadResourceSummary(id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      }
    } finally { native.close() }
  })

  it.each(['loadContextSummary', 'loadResourceSummary'] as const)('%s passes cancellation to the queued read and stops before decoding a late result', async lookup => {
    const { native, repository, queries, provider } = referenceDatabase()
    const controller = new AbortController()
    try {
      await repository.save(referenceRecord('selected'))
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?').run('{broken', 'selected')
      const db = await provider.get()
      const read = db.getFirst
      db.getFirst = async <Row extends object>(sql: string, values?: readonly SqliteValue[], signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal)
        const row = await read<Row>(sql, values, signal)
        controller.abort()
        return row
      }
      await expect(repository[lookup]('selected', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      queries.length = 0
      await expect(repository[lookup]('selected', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries).toEqual([])
    } finally { native.close() }
  })
})

describe('addressed conversation titles through host SQLite', () => {
  it('updates only the target title and order without replacing messages written by a queued save', async () => {
    const { native, repository, queries, nextTransactionQueued } = referenceDatabase()
    try {
      const target = referenceRecord('target', 2)
      const other = referenceRecord('other', 5)
      await repository.replaceAll([target, other])
      const current = { ...target, systemPrompt: 'Changed prompt', messages: [...target.messages,
        { id: 'queued-message', role: 'user' as const, status: 'done' as const, timestamp: 3, content: 'New message' }] }
      const saveQueued = nextTransactionQueued()
      const saving = repository.save(current)
      await saveQueued
      const title = 'Renamed: "Japanese \u65E5\u672C\u8A9E"'
      const renaming = repository.renameRecord(target.id, title, 10)
      expect(await Promise.all([saving, renaming])).toEqual([undefined, true])

      const expected = { ...current, title, updatedAt: 10 }
      expect(await repository.loadRecord(target.id)).toEqual(expected)
      expect(await repository.loadRecord(other.id)).toEqual(other)
      expect(await repository.loadSearchPage()).toEqual({ conversations: [expected, other], hasMore: false, unreadable: 0 })
      expect((await repository.loadSummaryPage({ query: 'renamed' })).summaries).toEqual([{ id: target.id, title, updatedAt: 10 }])

      const messageRows = () => native.query('SELECT * FROM conversation_message_records ORDER BY conversationId, ordinal').all()
      const before = messageRows()
      queries.length = 0
      expect(await repository.renameRecord(target.id, title, 10)).toBe(true)
      expect(messageRows()).toEqual(before)
      expect(queries.every(sql => !sql.includes('conversation_message_records'))).toBe(true)
    } finally { native.close() }
  })

  it('does not recreate missing records or update canonical rows with absent or corrupt state', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const records = ['deleted', 'missing-state', 'corrupt-state', 'unusable-state'].map(id => referenceRecord(id))
      await repository.replaceAll(records)
      await repository.remove('deleted')
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run('missing-state')
      const update = native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?')
      update.run('{broken', 'corrupt-state')
      update.run(JSON.stringify({ id: 'mismatched', title: 'Invalid', createdAt: 1, updatedAt: 1 }), 'unusable-state')
      const snapshot = () => ['conversation_records', 'conversation_record_state', 'conversation_message_records']
        .map(table => native.query(`SELECT * FROM ${table} ORDER BY rowid`).all())
      const before = snapshot()

      expect(await repository.renameRecord('deleted', 'New title', 10)).toBe(false)
      for (const id of ['missing-state', 'corrupt-state', 'unusable-state']) {
        await expect(repository.renameRecord(id, 'New title', 10)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      }
      expect(snapshot()).toEqual(before)
    } finally { native.close() }
  })

  it('returns the saved history preview and status when renaming a conversation outside the first page', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const first = referenceRecord('first', 3)
      const target = referenceRecord('target', 2)
      target.messages.push({ id: 'answer', role: 'assistant', status: 'streaming', timestamp: 2,
        content: '', responseText: '  Latest\nanswer  ' })
      await repository.replaceAll([first, target])
      const before = await repository.loadHistoryPage({ limit: 1 })
      expect(before.rows.map(row => row.id)).toEqual([first.id])

      const renamed = await repository.renameRecordWithHistoryRow(target.id, 'Search result renamed', 4)
      expect(renamed).toEqual({ id: target.id, title: 'Search result renamed', updatedAt: 4,
        preview: 'Latest answer', status: 'streaming' })
      expect((await repository.loadHistoryPage({ limit: 1 })).rows).toEqual([renamed])
      expect(await repository.loadHistoryPage({ limit: 1, cursor: before.nextCursor })).toEqual({ rows: [], hasMore: false })
      expect(await repository.renameRecordWithHistoryRow('missing', 'Missing', 4)).toBe(false)
      expect((await repository.loadRecord(target.id))?.messages).toEqual(target.messages)
    } finally { native.close() }
  })

  it('rolls back a rename when its history row cannot be read in the write transaction', async () => {
    const { native, repository } = referenceDatabase(sql => {
      if (sql.includes('WITH history_page AS MATERIALIZED')) throw new Error('fixture history projection failure')
    })
    try {
      const target = referenceRecord('target')
      await repository.save(target)
      await expect(repository.renameRecordWithHistoryRow(target.id, 'Pending title', 2)).rejects.toThrow('fixture history projection failure')
      expect(native.query('SELECT title, updatedAt FROM conversation_records WHERE id = ?').get(target.id))
        .toEqual({ title: target.title, updatedAt: target.updatedAt })
      expect(await repository.loadRecord(target.id)).toEqual(target)
    } finally { native.close() }
  })

  it('rolls back the title index if updating normalized state fails and preserves a deferred legacy mirror', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const target = referenceRecord('target')
      const backup = JSON.stringify(target)
      native.exec(`CREATE TABLE conversation_records (id TEXT PRIMARY KEY, title TEXT NOT NULL,
        providerId TEXT NOT NULL, model TEXT NOT NULL, updatedAt INTEGER NOT NULL, payloadJson TEXT NOT NULL);`)
      const insert = native.query('INSERT INTO conversation_records VALUES (?, ?, ?, ?, ?, ?)')
      insert.run(target.id, target.title, target.providerId, target.model, target.updatedAt, backup)
      insert.run('legacy', 'Legacy', 'p', 'm', 3, '{unresolved')
      expect(await repository.loadRecord(target.id)).toEqual(target)
      native.exec(`CREATE TRIGGER fail_title_update BEFORE UPDATE OF stateJson ON conversation_record_state
        BEGIN SELECT RAISE(ABORT, 'fixture rename failure'); END;`)
      const index = () => native.query('SELECT title, updatedAt, payloadJson FROM conversation_records WHERE id = ?').get(target.id)
      await expect(repository.renameRecord(target.id, 'New title', 10)).rejects.toThrow('fixture rename failure')
      expect(index()).toEqual({ title: target.title, updatedAt: target.updatedAt, payloadJson: backup })
      expect(await repository.loadRecord(target.id)).toEqual(target)

      native.exec('DROP TRIGGER fail_title_update')
      expect(await repository.renameRecord(target.id, 'New title', 10)).toBe(true)
      expect(index()).toEqual({ title: 'New title', updatedAt: 10, payloadJson: backup })
      expect(await repository.loadRecord(target.id)).toEqual({ ...target, title: 'New title', updatedAt: 10 })
    } finally { native.close() }
  })

  it('can save and replace records after another repository completes a deferred mirror removal', async () => {
    const { native, provider, repository } = referenceDatabase()
    try {
      native.exec(`CREATE TABLE conversation_records (id TEXT PRIMARY KEY, title TEXT NOT NULL,
        providerId TEXT NOT NULL, model TEXT NOT NULL, updatedAt INTEGER NOT NULL, payloadJson TEXT NOT NULL);`)
      native.query('INSERT INTO conversation_records VALUES (?, ?, ?, ?, ?, ?)').run('legacy', 'Legacy', 'p', 'm', 1, '{unresolved')
      expect(await repository.loadAll()).toEqual([])
      expect(native.query('SELECT payloadJson FROM conversation_records WHERE id = ?').get('legacy')).toEqual({ payloadJson: '{unresolved' })
      await repository.remove('legacy')

      const reopened = createSqliteConversationRepository(provider)
      expect(await reopened.loadAll()).toEqual([])
      expect(native.query('PRAGMA table_info(conversation_records)').all()).not.toContainEqual(expect.objectContaining({ name: 'payloadJson' }))

      const saved = referenceRecord('saved')
      await repository.save(saved)
      expect(await reopened.loadRecord(saved.id)).toEqual(saved)
      const replacement = referenceRecord('replacement')
      await repository.replaceAll([replacement])
      expect(await reopened.loadAll()).toEqual([replacement])
    } finally { native.close() }
  })
})

describe('dedicated conversation search pages through host SQLite', () => {
  it('rejects the stale cursor when an unread record moves above it, then finds all records on restart', async () => {
    const { native, repository, queries } = referenceDatabase()
    const newest = referenceRecord('newest', 3)
    const moved = referenceRecord('moved', 2)
    const older = referenceRecord('older', 1)
    try {
      await repository.replaceAll([newest, moved, older])
      const initial = await repository.loadSearchPage({ limit: 1 })
      expect(initial.conversations).toEqual([newest])
      expect(initial.nextCursor).toEqual(expect.any(String))

      expect(await repository.renameRecord(moved.id, 'Moved above the cursor', 4)).toBe(true)
      queries.length = 0
      await expect(repository.loadSearchPage({ limit: 1, cursor: initial.nextCursor })).rejects.toBeInstanceOf(ConversationSearchChangedError)
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/messageJson/)

      expect(await repository.loadSearchPage()).toEqual({
        conversations: [{ ...moved, title: 'Moved above the cursor', updatedAt: 4 }, newest, older], unreadable: 0, hasMore: false,
      })
    } finally { native.close() }
  })

  it('checks the revision even when a write leaves no rows after the cursor', async () => {
    const { native, repository, queries } = referenceDatabase()
    const record = referenceRecord('first', 2)
    const unread = referenceRecord('unread', 1)
    try {
      await repository.replaceAll([record, unread])
      const { nextCursor } = await repository.loadSearchPage({ limit: 1 })
      expect(nextCursor).toEqual(expect.any(String))
      await repository.remove(unread.id)

      queries.length = 0
      await expect(repository.loadSearchPage({ cursor: nextCursor })).rejects.toBeInstanceOf(ConversationSearchChangedError)
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/messageJson/)
      expect(await repository.loadSearchPage()).toEqual({ conversations: [record], unreadable: 0, hasMore: false })
    } finally { native.close() }
  })

  it('invalidates continuation after a message-only save with the same ordering timestamp', async () => {
    const { native, repository, queries } = referenceDatabase()
    const newest = referenceRecord('first', 2)
    const unread = referenceRecord('unread', 1)
    const updated = { ...unread, messages: [{ ...unread.messages[0], content: 'New message content' }] }
    try {
      await repository.replaceAll([newest, unread])
      const { nextCursor } = await repository.loadSearchPage({ limit: 1 })
      expect(nextCursor).toEqual(expect.any(String))
      await repository.save(updated)

      queries.length = 0
      await expect(repository.loadSearchPage({ cursor: nextCursor })).rejects.toBeInstanceOf(ConversationSearchChangedError)
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/messageJson/)
      expect(await repository.loadSearchPage()).toEqual({ conversations: [newest, updated], unreadable: 0, hasMore: false })
    } finally { native.close() }
  })

  it('round-trips a large exact revision through multiple healthy continuations', async () => {
    const { native, repository, queries } = referenceDatabase()
    const records = [referenceRecord('first:\u4e88\u7b97', 2), referenceRecord('second', 1), referenceRecord('third', -1)]
    try {
      await repository.replaceAll(records)
      native.query('UPDATE conversation_search_revision SET revision = CAST(? AS INTEGER) WHERE id = 1').run('9007199254740993')
      const first = await repository.loadSearchPage({ limit: 1 })
      expect(first).toEqual({ conversations: records.slice(0, 1), unreadable: 0, hasMore: true,
        nextCursor: 'search-v1:9007199254740993:2:first%3A%E4%BA%88%E7%AE%97' })

      queries.length = 0
      const second = await repository.loadSearchPage({ limit: 1, cursor: first.nextCursor })
      expect(second).toEqual({ conversations: records.slice(1, 2), unreadable: 0, hasMore: true, nextCursor: 'search-v1:9007199254740993:1:second' })
      expect(queries).toHaveLength(2)
      expect(await repository.loadSearchPage({ limit: 1, cursor: second.nextCursor })).toEqual({
        conversations: records.slice(2), unreadable: 0, hasMore: false,
      })
    } finally { native.close() }
  })

  it('rejects old and malformed search cursors without changing ordinary pagination', async () => {
    const { native, repository, queries } = referenceDatabase()
    const newest = referenceRecord('newest', 2)
    const older = referenceRecord('older', 1)
    try {
      await repository.replaceAll([newest, older])
      const browse = await repository.loadPage({ limit: 1 })
      const summary = await repository.loadSummaryPage({ limit: 1 })
      expect(browse.nextCursor).toBe('2:newest')
      expect(summary.nextCursor).toBe(browse.nextCursor)

      queries.length = 0
      for (const cursor of [browse.nextCursor!, 'search-v2:1:2:newest', 'search-v1:01:2:newest', 'search-v1:-1:2:newest',
        'search-v1:9223372036854775808:2:newest', 'search-v1:1:9007199254740993:newest', 'search-v1:1:2:%GG', 'search-v1:1:2:']) {
        await expect(repository.loadSearchPage({ cursor })).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      }
      expect(queries).toHaveLength(0)
    } finally { native.close() }
  })

  it('bounds raw UTF-8 message bytes while retaining message and page order', async () => {
    const batches: ReturnType<typeof transferredMessages>[] = []
    let reading = false
    const { native, repository, queries } = referenceDatabase((_sql, rows) => {
      if (!reading) return
      const transferred = transferredMessages(rows)
      if (transferred.length) batches.push(transferred)
    })
    try {
      const newer = multibyteRecord('z-newer', 3, 2)
      const firstTie = multibyteRecord('a-tie', 2, 3)
      const nextTie = multibyteRecord('b-tie', 2, 1)
      const messages = [...firstTie.messages, ...newer.messages]
      // The first page fits both the row cap and a mistaken UTF-16 code-unit cap.
      expect(messages.length).toBeLessThan(2_048)
      expect(messages.reduce((sum, message) => sum + JSON.stringify(message).length, 0)).toBeLessThan(messageBatchByteLimit)
      await repository.replaceAll([nextTie, firstTie, newer])

      queries.length = 0
      reading = true
      const page = await repository.loadSearchPage({ limit: 2 })
      expect(batches.length).toBeGreaterThan(1)
      expect(batches.every(batch => batch.reduce((sum, message) => sum + message.bytes, 0) <= messageBatchByteLimit)).toBe(true)
      expect(batches.some(batch => new Set(batch.map(message => message.conversationId)).size > 1)).toBe(true)
      expect(batches.flat().map(message => message.id)).toEqual(messages.map(message => message.id))
      // One metadata read plus productive message batches, with no empty tail probe.
      expect(queries).toHaveLength(1 + batches.length)
      expect(page).toEqual({ conversations: [newer, firstTie], unreadable: 0, hasMore: true, nextCursor: expect.stringMatching(/^search-v1:\d+:2:a-tie$/) })

      batches.length = 0
      expect(await repository.loadSearchPage({ limit: 2, cursor: page.nextCursor })).toEqual({
        conversations: [nextTie], unreadable: 0, hasMore: false,
      })
      expect(batches.flat().map(message => message.id)).toEqual([nextTie.messages[0].id])
    } finally { native.close() }
  })

  it.each(['byte limit', 'row limit'] as const)('uses lookahead at the exact %s without probing for an empty batch', async limit => {
    const batches: ReturnType<typeof transferredMessages>[] = []
    let reading = false
    const { native, repository, queries } = referenceDatabase((_sql, rows) => {
      if (!reading) return
      const transferred = transferredMessages(rows)
      if (transferred.length) batches.push(transferred)
    })
    try {
      const record = longRecord()
      const atBoundary = limit === 'byte limit' ? 2 : 2_048
      record.messages.length = atBoundary
      if (limit === 'byte limit') {
        const rawBytes = record.messages.reduce((sum, message) => sum + Buffer.byteLength(JSON.stringify(message), 'utf8'), 0)
        record.messages[1].content += 'x'.repeat(messageBatchByteLimit - rawBytes)
      }

      await repository.save(record)
      queries.length = 0
      reading = true
      expect(await repository.loadSearchPage()).toEqual({ conversations: [record], unreadable: 0, hasMore: false })
      expect(batches.map(batch => batch.length)).toEqual([atBoundary])
      if (limit === 'byte limit') expect(batches[0].reduce((sum, message) => sum + message.bytes, 0)).toBe(messageBatchByteLimit)
      expect(queries).toHaveLength(2)

      reading = false
      const tail = { ...record.messages[0], id: 'beyond-boundary', content: 'One more message' }
      record.messages.push(tail)
      await repository.save(record)
      batches.length = queries.length = 0
      reading = true
      expect(await repository.loadSearchPage()).toEqual({ conversations: [record], unreadable: 0, hasMore: false })
      expect(batches.map(batch => batch.length)).toEqual([atBoundary, 1])
      expect(batches[1][0].id).toBe(tail.id)
      expect(queries).toHaveLength(3)
    } finally { native.close() }
  })

  it.each(['loadRecord', 'loadSearchPage'] as const)('%s reads an oversized message whole and alone, then continues', async method => {
    const batches: ReturnType<typeof transferredMessages>[] = []
    let reading = false
    const { native, repository } = referenceDatabase((_sql, rows) => {
      if (!reading) return
      const transferred = transferredMessages(rows)
      if (transferred.length) batches.push(transferred)
    })
    try {
      const record = referenceRecord('oversized')
      const oversized = { ...multibyteRecord('oversized-body', 1, 1, 310_000).messages[0], timestamp: 2 }
      record.messages.push(oversized, { ...record.messages[0], id: 'after-oversized', timestamp: 3, content: 'Unique final message' })
      await repository.save(record)

      reading = true
      const loaded = method === 'loadRecord' ? await repository.loadRecord(record.id)
        : (await repository.loadSearchPage()).conversations[0]
      const oversizedBatch = batches.find(batch => batch.some(message => message.id === oversized.id))
      expect(oversizedBatch).toHaveLength(1)
      expect(oversizedBatch?.[0].bytes).toBeGreaterThan(messageBatchByteLimit)
      expect(batches.flat().map(message => message.id)).toEqual(record.messages.map(message => message.id))
      expect(loaded).toEqual(record)
    } finally { native.close() }
  })

  it('lets an independent task cancel a byte-limited search after its first batch', async () => {
    const controller = new AbortController()
    const record = multibyteRecord('cancel-between-batches', 1, 4)
    const batches: ReturnType<typeof transferredMessages>[] = []
    let reading = false
    let checkpoint: Promise<{ inTransaction: boolean; count: number }> | undefined
    const { native, repository } = referenceDatabase((_sql, rows) => {
      if (!reading) return
      const transferred = transferredMessages(rows)
      if (!transferred.length) return
      batches.push(transferred)
      checkpoint ??= new Promise(resolve => {
        setTimeout(() => {
          const observation = { inTransaction: native.inTransaction, count: batches.length }
          controller.abort()
          resolve(observation)
        }, 0)
      })
    })
    try {
      await repository.save(record)
      reading = true
      const [result] = await Promise.allSettled([repository.loadSearchPage({ signal: controller.signal })])
      expect(await checkpoint).toEqual({ inTransaction: false, count: 1 })
      expect(batches).toHaveLength(1)
      expect(batches[0].length).toBeLessThan(record.messages.length)
      expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })

      reading = false
      const title = 'Saved after cancellation'
      expect(await repository.renameRecord(record.id, title, 2)).toBe(true)
      expect(await repository.loadSearchPage()).toEqual({ conversations: [{ ...record, title, updatedAt: 2 }], unreadable: 0, hasMore: false })
    } finally {
      try { await checkpoint } finally { native.close() }
    }
  })

  it('retains the middle message of a long conversation and matches ordinary paging', async () => {
    const batchSizes: number[] = []
    let crossesConversationBoundary = false
    const { native, repository } = referenceDatabase((sql, rows) => {
      if (!sql.includes('messageJson')) return
      batchSizes.push(rows.length)
      const ids = new Set(rows.map(row => 'conversationId' in row ? row.conversationId : undefined))
      crossesConversationBoundary ||= ids.size > 1
    })
    try {
      const record = longRecord()
      const before = referenceRecord('a-before', 2)
      const after = referenceRecord('z-after', 3)
      const empty = { ...referenceRecord('m-empty', 4), messages: [] }
      await repository.replaceAll([before, record, empty, after])
      const ordinary = await repository.loadPage()
      batchSizes.length = 0
      crossesConversationBoundary = false
      const search = await repository.loadSearchPage()
      expect(batchSizes.filter(rows => rows > 0).length).toBeGreaterThan(1)
      expect(crossesConversationBoundary).toBe(true)
      expect(batchSizes.reduce((sum, rows) => sum + rows, 0)).toBe(before.messages.length + record.messages.length + after.messages.length)
      expect(search).toEqual({ ...ordinary, unreadable: 0 })
      expect(search.conversations.map(conversation => conversation.id)).toEqual([empty.id, after.id, before.id, record.id])
      const messages = search.conversations[3].messages
      expect(messages).toHaveLength(4096)
      expect(messages[2048]).toMatchObject({ id: 'message-2048', content: middleMarker })
    } finally { native.close() }
  })

  it.each(['first page', 'continuation'] as const)('handles a save between message batches on the %s', async stage => {
    const record = longRecord()
    record.updatedAt = 2
    const updated = withChangedEndpoints(record, 'committed during search')
    const newer = referenceRecord('newer', 3)
    const older = referenceRecord('older', 1)
    let onBatch: ((rows: readonly object[]) => Promise<void> | undefined) | undefined
    const { native, repository, provider, queries, nextTransactionQueued } = referenceDatabase((sql, rows) => {
      if (sql.includes('messageJson')) return onBatch?.(rows)
    })
    const writer = createSqliteConversationRepository(provider)
    let writing: Promise<void> | undefined
    try {
      await repository.replaceAll(stage === 'first page' ? [record, older] : [newer, record, older])
      await writer.loadRecord(older.id)
      const cursor = stage === 'continuation' ? (await repository.loadSearchPage({ limit: 1 })).nextCursor : undefined
      if (stage === 'continuation') expect(cursor).toEqual(expect.any(String))
      queries.length = 0
      let firstBatchSize = 0
      let oldTailRead = false
      let savedBeforeOldTail = false
      const lastId = record.messages[record.messages.length - 1].id
      onBatch = (rows) => {
        oldTailRead ||= includesMessage(rows, record.id, lastId)
        if (writing || !includesMessage(rows, record.id, record.messages[0].id)) return
        firstBatchSize = rows.length
        const queued = nextTransactionQueued()
        writing = writer.save(updated).then(() => { savedBeforeOldTail = !oldTailRead })
        return queued
      }

      const read = repository.loadSearchPage({ cursor, limit: 1 })
      if (stage === 'continuation') {
        await expect(read).rejects.toBeInstanceOf(ConversationSearchChangedError)
        expect(queries.filter(sql => /FROM conversation_records AS record/.test(sql))).toHaveLength(1)
        expect(oldTailRead).toBe(false)
      } else {
        const page = await read
        expect(page).toEqual({ conversations: [updated], unreadable: 0, hasMore: true, nextCursor: expect.stringMatching(/^search-v1:\d+:2:long-conversation$/) })
        expect(await repository.loadSearchPage({ cursor: page.nextCursor, limit: 1 })).toEqual({
          conversations: [older], unreadable: 0, hasMore: false,
        })
      }
      expect(writing).toBeDefined()
      await writing
      expect(firstBatchSize).toBeGreaterThan(0)
      expect(firstBatchSize).toBeLessThan(record.messages.length)
      expect(savedBeforeOldTail).toBe(true)
    } finally {
      try { await writing } finally { native.close() }
    }
  })

  it('propagates a message batch I/O failure without retrying the page or classifying it as unreadable', async () => {
    const record = longRecord()
    const failure = new Error('fixture continuation read failed')
    let reading = false
    let reads = 0
    const { native, repository } = referenceDatabase((sql, rows) => {
      if (reading && sql.includes('messageJson') && rows.some(row => 'messageJson' in row && typeof row.messageJson === 'string') && ++reads === 2) throw failure
    })
    try {
      await repository.save(record)
      reading = true
      await expect(repository.loadSearchPage()).rejects.toBe(failure)
      expect(reads).toBe(2)
      expect(native.inTransaction).toBe(false)
      reading = false
      expect(await repository.loadSearchPage()).toEqual({ conversations: [record], unreadable: 0, hasMore: false })
    } finally { native.close() }
  })

  it('rejects a page after three consecutive snapshot conflicts', async () => {
    const record = longRecord()
    const writes: Promise<void>[] = []
    let onBatch: ((rows: readonly object[]) => Promise<void> | undefined) | undefined
    const { native, repository, provider, nextTransactionQueued } = referenceDatabase((sql, rows) => {
      if (sql.includes('messageJson')) return onBatch?.(rows)
    })
    const writer = createSqliteConversationRepository(provider)
    try {
      await repository.save(record)
      await writer.loadRecord(record.id)
      let attempts = 0
      onBatch = (rows) => {
        if (!includesMessage(rows, record.id, record.messages[0].id) || ++attempts > 3) return
        const queued = nextTransactionQueued()
        writes.push(writer.save(withChangedEndpoints(record, `write ${attempts}`)))
        return queued
      }
      await expect(repository.loadSearchPage()).rejects.toBeInstanceOf(ConversationSearchChangedError)
      expect(attempts).toBe(3)
      await Promise.all(writes)
      onBatch = undefined
      expect(await repository.loadSearchPage()).toEqual({
        conversations: [withChangedEndpoints(record, 'write 3')], unreadable: 0, hasMore: false,
      })
    } finally {
      try { await Promise.allSettled(writes) } finally { native.close() }
    }
  })

  it('releases the database before a long search page can be cancelled in a later task', async () => {
    const record = longRecord()
    record.messages.pop() // The final batch is non-empty without a trailing boundary probe.
    const controller = new AbortController()
    let onTailRead: (() => void) | undefined
    const lastId = record.messages[record.messages.length - 1].id
    const { native, repository } = referenceDatabase((sql, rows) => {
      if (!onTailRead || !sql.includes('messageJson') || !includesMessage(rows, record.id, lastId)) return
      const ready = onTailRead
      onTailRead = undefined
      ready()
    })
    try {
      await repository.save(record)
      let settled = false
      const title = 'Updated after the snapshot'
      const writer = new Promise<void>((resolve, reject) => {
        onTailRead = () => {
          setTimeout(() => {
            void (async () => {
              try {
                expect(settled).toBe(false)
                expect(native.inTransaction).toBe(false)
                expect(await repository.renameRecord(record.id, title, 2)).toBe(true)
              } finally {
                controller.abort()
              }
            })().then(resolve, reject)
          }, 0)
        }
      })
      const pending = repository.loadSearchPage({ signal: controller.signal }).finally(() => { settled = true })
      // Let both operations finish before closing SQLite, even when a regression fails an assertion.
      const [writeResult, pageResult] = await Promise.allSettled([writer, pending])
      if (writeResult.status === 'rejected') throw writeResult.reason
      expect(pageResult).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
      expect(await repository.loadSearchPage()).toEqual({
        conversations: [{ ...record, title, updatedAt: 2 }], unreadable: 0, hasMore: false,
      })
    } finally { native.close() }
  })

  it('does not request more message batches after cancellation in the read transaction', async () => {
    const controller = new AbortController()
    const batchSizes: number[] = []
    let searching = false
    const { native, repository } = referenceDatabase((sql, rows) => {
      if (!searching || !sql.includes('messageJson')) return
      batchSizes.push(rows.length)
      controller.abort()
    })
    try {
      const record = longRecord()
      await repository.save(record)
      searching = true
      await expect(repository.loadSearchPage({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
      expect(batchSizes).toHaveLength(1)
      expect(batchSizes[0]).toBeGreaterThan(0)
      expect(batchSizes[0]).toBeLessThan(record.messages.length)
      expect(native.inTransaction).toBe(false)
    } finally { native.close() }
  })

  it('reports canonical unreadable records and advances past a damaged boundary with two reads per page', async () => {
    const { native, repository, queries } = referenceDatabase()
    try {
      const records = Array.from({ length: 43 }, (_, index) => referenceRecord(`chat-${index.toString().padStart(2, '0')}`, 5))
      await repository.replaceAll(records.toReversed())
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run('chat-37')
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?').run('{broken', 'chat-38')
      native.query('UPDATE conversation_record_state SET messageCount = 2 WHERE conversationId = ?').run('chat-39')
      native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?').run('{broken', 'chat-40')
      queries.length = 0

      const first = await repository.loadSearchPage()
      expect(first).toEqual({ conversations: records.slice(0, 37), unreadable: 3, hasMore: true, nextCursor: expect.stringMatching(/^search-v1:\d+:5:chat-39$/) })
      expect(queries).toHaveLength(2)
      queries.length = 0
      expect(await repository.loadSearchPage({ cursor: first.nextCursor })).toEqual({ conversations: records.slice(41), unreadable: 1, hasMore: false })
      expect(queries).toHaveLength(2)

      const ordinaryFirst = await repository.loadPage()
      expect(ordinaryFirst).toEqual({ conversations: records.slice(0, 37), hasMore: true, nextCursor: '5:chat-40' })
      expect(await repository.loadPage({ cursor: ordinaryFirst.nextCursor })).toEqual({ conversations: records.slice(41), hasMore: false })
    } finally { native.close() }
  })

  it('reports a page consisting entirely of unresolved legacy records without reading their messages', async () => {
    const { native, repository, queries } = referenceDatabase()
    try {
      native.exec(`CREATE TABLE conversation_records (id TEXT PRIMARY KEY, title TEXT NOT NULL,
        providerId TEXT NOT NULL, model TEXT NOT NULL, updatedAt INTEGER NOT NULL, payloadJson TEXT NOT NULL);`)
      native.query('INSERT INTO conversation_records VALUES (?, ?, ?, ?, ?, ?)').run('legacy', 'Legacy', 'p', 'm', 3, '{unresolved')
      expect(await repository.loadPage()).toEqual({ conversations: [], hasMore: false })
      queries.length = 0
      expect(await repository.loadSearchPage()).toEqual({ conversations: [], unreadable: 1, hasMore: false })
      expect(queries).toHaveLength(1)
      expect(native.query("SELECT payloadJson FROM conversation_records WHERE id = 'legacy'").get().payloadJson).toBe('{unresolved')
    } finally { native.close() }
  })

  it('accepts supported legacy message text while reporting malformed persisted search fields', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const legacy = referenceRecord('legacy', 3)
      const responseOnly = referenceRecord('response', 2)
      const bad = referenceRecord('bad', 1)
      await repository.replaceAll([legacy, responseOnly, bad])
      const update = native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?')
      update.run(JSON.stringify({ ...legacy.messages[0], content: undefined, text: 'Older retained text' }), legacy.id)
      update.run(JSON.stringify({ ...responseOnly.messages[0], role: 'assistant', content: undefined, responseText: 'Older assistant text' }), responseOnly.id)
      update.run(JSON.stringify({ ...bad.messages[0], responseText: {} }), bad.id)

      expect(await repository.loadSearchPage()).toEqual({
        conversations: [
          { ...legacy, messages: [{ ...legacy.messages[0], content: 'Older retained text', text: 'Older retained text' }] },
          { ...responseOnly, messages: [{ ...responseOnly.messages[0], role: 'assistant', content: 'Older assistant text', responseText: 'Older assistant text' }] },
        ],
        unreadable: 1, hasMore: false,
      })
    } finally { native.close() }
  })

  it.each(['stateJson', 'messageJson'])('checks active cancellation after reading %s and allows a later retry', async readStage => {
    let abortDuringRead: AbortController | undefined
    const { native, repository, queries } = referenceDatabase(sql => {
      if (sql.includes(readStage)) abortDuringRead?.abort()
    })
    try {
      const record = referenceRecord('valid')
      await repository.save(record)
      queries.length = 0
      const preAborted = new AbortController()
      preAborted.abort()
      await expect(repository.loadSearchPage({ signal: preAborted.signal })).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries).toHaveLength(0)
      await expect(repository.loadSearchPage({ cursor: 'malformed' })).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      expect(queries).toHaveLength(0)

      abortDuringRead = new AbortController()
      await expect(repository.loadSearchPage({ signal: abortDuringRead.signal })).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries).toHaveLength(readStage === 'stateJson' ? 1 : 2)

      abortDuringRead = undefined
      expect(await repository.loadSearchPage()).toEqual({ conversations: [record], unreadable: 0, hasMore: false })
    } finally { native.close() }
  })

  it.each(['loadPage', 'loadHistoryPage'] as const)('%s rejects pre-cancelled reads before requesting SQLite', async method => {
    const { native, provider, repository, queries } = referenceDatabase()
    const getDatabase = provider.get.bind(provider)
    let databaseRequests = 0
    provider.get = async () => {
      databaseRequests++
      return getDatabase()
    }
    const controller = new AbortController()
    controller.abort()

    try {
      const read = method === 'loadPage'
        ? repository.loadPage({ signal: controller.signal })
        : repository.loadHistoryPage({ signal: controller.signal })
      await expect(read).rejects.toMatchObject({ name: 'AbortError' })
      expect(databaseRequests).toBe(0)
      expect(queries).toEqual([])
    } finally { native.close() }
  })

  it('does not query history after cancellation while the database provider is opening', async () => {
    const { native, provider, repository, queries } = referenceDatabase()
    const getDatabase = provider.get.bind(provider)
    await repository.loadHistoryPage()
    queries.length = 0

    let open!: (database: SqliteDatabase) => void
    provider.get = () => new Promise(resolve => { open = resolve })
    const controller = new AbortController()
    const pending = repository.loadHistoryPage({ signal: controller.signal })
    controller.abort()

    try {
      open(await getDatabase())
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries).toEqual([])
    } finally { native.close() }
  })
})

describe('conversation summaries through host SQLite', () => {
  const isSummaryRead = (sql: string) => /SELECT record\.id, record\.title, record\.updatedAt/.test(sql)

  it('reads a 24-row page plus one lookahead and keeps titles and ordering synchronized with saved records', async () => {
    const readSizes: number[] = []
    const { native, repository, queries } = referenceDatabase((sql, rows) => {
      if (isSummaryRead(sql)) readSizes.push(rows.length)
    })
    try {
      const records = Array.from({ length: 25 }, (_, index) => referenceRecord(`chat-${index.toString().padStart(2, '0')}`))
      await repository.replaceAll(records.toReversed())
      const history = await repository.loadPage({ limit: 24 })
      queries.length = 0
      const page = await repository.loadSummaryPage()
      const summary = ({ id, title, updatedAt }: Conversation) => ({ id, title, updatedAt })
      expect(page).toEqual({ summaries: history.conversations.map(summary), hasMore: true, nextCursor: history.nextCursor })
      expect(readSizes).toEqual([25])
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/stateJson|messageJson|conversation_message_records|payloadJson/)

      expect(await repository.loadSummaryPage({ cursor: page.nextCursor })).toEqual({ summaries: [summary(records[24])], hasMore: false })
      const renamed = { ...records[24], title: 'Renamed conversation', updatedAt: 100 }
      await repository.save(renamed)
      expect((await repository.loadSummaryPage({ limit: 1 })).summaries).toEqual([summary(renamed)])
      expect((await repository.loadRecord(renamed.id))?.title).toBe(renamed.title)
      expect((await repository.loadPage({ limit: 1 })).conversations.map(summary)).toEqual([summary(renamed)])
    } finally { native.close() }
  })

  it('finds older titles using Unicode and literal substring rules, with pagination based only on actual matches', async () => {
    const { native, repository, queries } = referenceDatabase()
    try {
      const recent = Array.from({ length: 81 }, (_, index) => referenceRecord(`recent-${index}`, 100 + index))
      await repository.replaceAll([
        ...recent,
        { ...referenceRecord('first:预算', 10), title: '预算 ÉTÉ\u3000総会 100%_完了' },
        { ...referenceRecord('second:日本語', 10), title: '预算 été\t総会' },
        { ...referenceRecord('older', 1), title: '预算 A Bxyz完了' },
        { ...referenceRecord('blank', 1), title: ' \u3000\t ' },
      ])
      queries.length = 0
      const first = await repository.loadSummaryPage({ query: '  ÉTÉ  総会 ', limit: 1 })
      expect(first.summaries.map(row => row.id)).toEqual(['first:预算'])
      expect(first.hasMore).toBe(true)
      const second = await repository.loadSummaryPage({ query: 'ÉTÉ 総会', cursor: first.nextCursor, limit: 1 })
      expect(second).toEqual({ summaries: [{ id: 'second:日本語', title: '预算 été\t総会', updatedAt: 10 }], hasMore: false })
      expect((await repository.loadSummaryPage({ query: '预算' })).summaries.map(row => row.id)).toEqual(['first:预算', 'second:日本語', 'older'])
      expect((await repository.loadSummaryPage({ query: '%_完' })).summaries.map(row => row.id)).toEqual(['first:预算'])
      expect(await repository.loadSummaryPage({ query: 'PRIVATE HISTORY MUST NOT ESCAPE' })).toEqual({ summaries: [], hasMore: false })
      for (const [untitledTitle, query] of [['Untitled chat', 'UNTITLED'], ['未命名对话', '未命名'], ['無題の会話', '無題']]) {
        expect((await repository.loadSummaryPage({ query, untitledTitle })).summaries.map(row => row.id)).toEqual(['blank'])
      }
      expect(queries.length).toBeGreaterThan(8)
      expect(queries.every(isSummaryRead)).toBe(true)
      expect(queries.join('\n')).not.toMatch(/stateJson|messageJson|conversation_message_records|payloadJson/)
    } finally { native.close() }
  })

  it.each([
    { name: 'NFC titles with an NFD query', title: 'Caf\u00e9', query: 'Cafe\u0301' },
    { name: 'NFD titles with an NFC query', title: 'Cafe\u0301', query: 'Caf\u00e9' },
  ])('finds $name without changing stored titles or ignoring accents', async ({ title, query }) => {
    const { native, repository, queries } = referenceDatabase()
    try {
      const saved = { ...referenceRecord('accented'), title }
      await repository.replaceAll([saved, { ...referenceRecord('plain'), title: 'Cafe' }])
      queries.length = 0
      expect(await repository.loadSummaryPage({ query })).toEqual({
        summaries: [{ id: saved.id, title, updatedAt: saved.updatedAt }], hasMore: false,
      })
      expect(queries.length).toBeGreaterThan(0)
      expect(queries.every(isSummaryRead)).toBe(true)
      expect(queries.join('\n')).not.toMatch(/stateJson|messageJson|conversation_message_records|payloadJson/)
      expect((await repository.loadRecord(saved.id))?.title).toBe(title)
      expect(saved.title).toBe(title)
    } finally { native.close() }
  })

  it('lists migrated legacy records but leaves unresolved legacy titles and payloads out of browsing and search', async () => {
    const { native, repository } = referenceDatabase()
    try {
      native.exec(`CREATE TABLE conversation_records (id TEXT PRIMARY KEY, title TEXT NOT NULL,
        providerId TEXT NOT NULL, model TEXT NOT NULL, updatedAt INTEGER NOT NULL, payloadJson TEXT NOT NULL);`)
      const insert = native.query('INSERT INTO conversation_records VALUES (?, ?, ?, ?, ?, ?)')
      const valid = referenceRecord('migrated', 2)
      insert.run(valid.id, valid.title, valid.providerId, valid.model, valid.updatedAt, JSON.stringify(valid))
      insert.run('unresolved', 'Unresolved legacy source', 'p', 'm', 3, '{broken')

      expect(await repository.loadSummaryPage()).toEqual({ summaries: [{ id: valid.id, title: valid.title, updatedAt: 2 }], hasMore: false })
      expect(await repository.loadSummaryPage({ query: 'legacy source' })).toEqual({ summaries: [], hasMore: false })
      expect((await repository.loadPage()).conversations).toEqual([valid])
      expect(native.query("SELECT payloadJson FROM conversation_records WHERE id = 'unresolved'").get().payloadJson).toBe('{broken')
    } finally { native.close() }
  })

  it('aborts before reading and between search batches, then allows retry without swallowing storage errors', async () => {
    const controller = new AbortController()
    let onRead: (() => void) | undefined
    const { native, repository, queries } = referenceDatabase(sql => { if (isSummaryRead(sql)) onRead?.() })
    try {
      await repository.replaceAll(Array.from({ length: 81 }, (_, index) => referenceRecord(`chat-${index}`, index)))
      const preAborted = new AbortController()
      preAborted.abort()
      queries.length = 0
      await expect(repository.loadSummaryPage({ signal: preAborted.signal })).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries).toEqual([])

      onRead = () => controller.abort()
      await expect(repository.loadSummaryPage({ query: 'chat-0', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries.filter(isSummaryRead)).toHaveLength(1)

      onRead = () => { throw new Error('temporary SQLite failure') }
      await expect(repository.loadSummaryPage({ query: 'chat-0' })).rejects.toThrow('temporary SQLite failure')
      onRead = undefined
      expect(await repository.loadSummaryPage({ query: 'chat-0' })).toEqual({ summaries: [{ id: 'chat-0', title: 'chat-0', updatedAt: 0 }], hasMore: false })
    } finally { native.close() }
  })
})

it.each(['history', 'search', 'summary', 'lightweight history'] as const)('seeks the ID suffix of a shared timestamp in %s pagination', async kind => {
  const plans: string[] = []
  let inspecting = false
  const { native, repository } = referenceDatabase((sql, _rows, values) => {
    if (!inspecting || !sql.includes('FROM conversation_records AS record')) return
    const plan = native.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]
    plans.push(...plan.map(row => row.detail))
  })
  const page = async (cursor: string) => {
    const input = { cursor, limit: 3 }
    if (kind === 'summary') {
      const { summaries, ...rest } = await repository.loadSummaryPage(input)
      return { ids: summaries.map(record => record.id), ...rest }
    }
    if (kind === 'lightweight history') {
      const { rows, ...rest } = await repository.loadHistoryPage(input)
      expect(plans.some(detail => /SEARCH .*\(conversationId=\? AND ordinal=\?\)/i.test(detail))).toBe(true)
      return { ids: rows.map(record => record.id), ...rest }
    }
    const result = kind === 'search' ? await repository.loadSearchPage(input) : await repository.loadPage(input)
    return { ids: result.conversations.map(record => record.id), hasMore: result.hasMore,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}) }
  }
  try {
    const tied = Array.from({ length: 130 }, (_, index) => referenceRecord(`tied-${String(index).padStart(3, '0')}`, 5))
    await repository.replaceAll([
      referenceRecord('older:b', 4.5), ...tied.toReversed(), referenceRecord('older:a', 4.5),
      referenceRecord('oldest', 4), referenceRecord('newer', 6),
    ])
    let cursor = '5:tied-127'
    if (kind === 'search') {
      const initial = await repository.loadSearchPage({ limit: 100 })
      expect(initial.nextCursor).toEqual(expect.any(String))
      const beforeTarget = await repository.loadSearchPage({ cursor: initial.nextCursor, limit: 29 })
      expect(beforeTarget.conversations.at(-1)?.id).toBe('tied-127')
      expect(beforeTarget.nextCursor).toEqual(expect.any(String))
      cursor = beforeTarget.nextCursor!
    }
    inspecting = true
    const first = await page(cursor)
    expect(first).toEqual({ ids: ['tied-128', 'tied-129', 'older:a'], hasMore: true,
      nextCursor: kind === 'search' ? expect.stringMatching(/^search-v1:\d+:4\.5:older%3Aa$/) : '4.5:older%3Aa',
    })
    expect(plans).toEqual(expect.arrayContaining([
      expect.stringMatching(/SEARCH .*conversation_records_history_order \(updatedAt=\? AND id>\?\)/i),
      expect.stringMatching(/SEARCH .*conversation_records_history_order \(updatedAt<\?\)/i),
    ]))
    expect(await page(first.nextCursor!)).toEqual({ ids: ['older:b', 'oldest'], hasMore: false })
  } finally { native.close() }
})

describe('device-local history pins through host SQLite', () => {
  it('projects deep pins in history order across reopen without changing records, pagination or search', async () => {
    let inspecting = false
    const transfer: object[] = []
    const plans: string[] = []
    const { native, repository, provider } = referenceDatabase((sql, rows, values) => {
      if (!inspecting) return
      transfer.push(...rows)
      if (sql.includes('WITH history_page') && sql.includes('conversation_history_pins')) {
        const plan = native.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]
        plans.push(...plan.map(row => row.detail))
      }
    })
    try {
      const target = { ...referenceRecord('old:chat', 1), createdAt: 0 }
      target.messages.push({ id: 'last', role: 'assistant', timestamp: 2, status: 'streaming',
        content: 'PRIVATE RAW', responseText: `Head ${'x'.repeat(2000)} PRIVATE MIDDLE ${'y'.repeat(2000)} Tail` })
      const tied = ['\uE000', '\u{1F30A}'].map(id => ({ ...referenceRecord(id, 2), messages: [] }))
      const recent = Array.from({ length: 80 }, (_, i) => referenceRecord(`recent-${i}`, 5 + i))
      await repository.replaceAll([target, ...tied, ...recent])
      const first = await repository.loadHistoryPage()
      const second = await repository.loadHistoryPage({ cursor: first.nextCursor })
      const last = await repository.loadHistoryPage({ cursor: second.nextCursor })
      const search = await repository.loadSearchPage({ limit: 1 })
      const stored = () => ['conversation_records', 'conversation_record_state', 'conversation_message_records', 'conversation_search_revision']
        .map(table => native.query(`SELECT * FROM ${table} ORDER BY rowid`).all())
      const before = stored()
      expect(last.rows.map(row => row.id)).toEqual([tied[0].id, tied[1].id, target.id])
      expect(last.rows[2]).toMatchObject({ status: 'streaming', preview: expect.stringMatching(/^Head .* Tail$/) })

      inspecting = true
      expect(await repository.setHistoryPin(target.id, true)).toEqual(last.rows[2])
      await repository.setHistoryPin(tied[1].id, true)
      await repository.setHistoryPin(tied[0].id, true)
      expect(await repository.loadPinnedHistoryRows()).toEqual(last.rows)
      inspecting = false
      expect(JSON.stringify(transfer)).not.toMatch(/messageJson|stateJson|PRIVATE/)
      expect(plans).toContainEqual(expect.stringMatching(/SEARCH .*\(conversationId=\? AND ordinal=\?\)/i))
      expect(plans.some(detail => /SCAN (record|state|tail)\b/i.test(detail))).toBe(false)
      const reopened = createSqliteConversationRepository(provider)
      expect(await reopened.loadPinnedHistoryRows()).toEqual(last.rows)
      expect(await reopened.loadHistoryPage()).toEqual(first)
      expect(await reopened.loadHistoryPage({ cursor: second.nextCursor })).toEqual(last)
      expect(await reopened.setHistoryPin(tied[0].id, false)).toEqual(last.rows[0])
      expect(stored()).toEqual(before)
      expect((await reopened.loadSearchPage({ limit: 1, cursor: search.nextCursor })).conversations[0].id).toBe(first.rows[1].id)

      await reopened.save({ ...target, messages: [target.messages[0]] })
      const renamed = await reopened.renameRecordWithHistoryRow(target.id, 'Renamed', 99)
      expect(renamed).toMatchObject({ title: 'Renamed', preview: target.messages[0].content, status: 'done' })
      expect(await reopened.loadPinnedHistoryRows()).toEqual([renamed, last.rows[1]])
    } finally { native.close() }
  })

  it('serializes the last slot, accepts idempotent writes and frees slots on removal without resurrecting pins', async () => {
    const { native, repository } = referenceDatabase()
    try {
      const records = Array.from({ length: CONVERSATION_HISTORY_PIN_LIMIT + 1 }, (_, i) => referenceRecord(`pin-${i}`, i))
      const [first, second, ...others] = records
      await repository.replaceAll(records)
      for (const { id } of others) await repository.setHistoryPin(id, true)
      expect(await Promise.all([repository.setHistoryPin(first.id, true), repository.setHistoryPin(second.id, true)]))
        .toEqual([expect.objectContaining({ id: first.id }), 'limit'])
      expect(await repository.loadPinnedHistoryRows()).toHaveLength(20)
      const changes = () => native.query('SELECT total_changes() AS count').get().count
      const before = changes()
      expect(await repository.setHistoryPin(first.id, true)).toMatchObject({ id: first.id })
      expect(await repository.setHistoryPin(second.id, false)).toMatchObject({ id: second.id })
      expect(await repository.setHistoryPin('missing', true)).toBe(false)
      expect(changes()).toBe(before)

      await repository.remove(first.id)
      expect(await repository.setHistoryPin(first.id, false)).toBe(false)
      await repository.save(first)
      expect(await repository.setHistoryPin(second.id, true)).toMatchObject({ id: second.id })
      const pins = await repository.loadPinnedHistoryRows()
      expect(pins).toHaveLength(20)
      expect(pins.map(row => row.id)).not.toContain(first.id)
    } finally { native.close() }
  })

  it('hides mismatched identities during reversible restore and prunes only after commit', async () => {
    const { native, repository, provider } = referenceDatabase()
    try {
      const kept = referenceRecord('kept', 3)
      const changed = { ...referenceRecord('changed', 2), createdAt: 0.5 }
      const removed = referenceRecord('removed', 1)
      const source = [kept, changed, removed]
      const target = [{ ...kept, title: 'Restored' }, { ...changed, createdAt: 1 }]
      await repository.replaceAll(source)
      for (const record of source) await repository.setHistoryPin(record.id, true)
      const original = await repository.loadPinnedHistoryRows()
      expect(await repository.compareAndReplaceSnapshot(target, [source], async () => {})).toBe(true)
      const reopened = createSqliteConversationRepository(provider)
      expect(await reopened.loadPinnedHistoryRows()).toEqual([{ ...original[0], title: 'Restored' }])
      expect(await reopened.compareAndReplaceSnapshot(source, [target], async () => {})).toBe(true)
      expect(await reopened.loadPinnedHistoryRows()).toEqual(original)

      expect(await reopened.compareAndReplaceSnapshot(target, [source], async () => {})).toBe(true)
      await reopened.pruneHistoryPins()
      await reopened.pruneHistoryPins()
      expect(await reopened.compareAndReplaceSnapshot(source, [target], async () => {})).toBe(true)
      expect(await reopened.loadPinnedHistoryRows()).toEqual([original[0]])

      await reopened.setHistoryPin(changed.id, true)
      await reopened.setHistoryPin(removed.id, true)
      await reopened.replaceAll(target)
      await reopened.replaceAll(source)
      expect(await reopened.loadPinnedHistoryRows()).toEqual([original[0]])
      await reopened.clear()
      await reopened.save(kept)
      expect(await reopened.loadPinnedHistoryRows()).toEqual([])
    } finally { native.close() }
  })

  it('rolls back on projection failure, isolates corrupt owners and respects cancellation', async () => {
    let fail = false
    let cancel: AbortController | undefined
    const { native, repository, queries } = referenceDatabase(sql => {
      if (!sql.includes('WITH history_page')) return
      if (fail) throw new Error('fixture pin preview failure')
      cancel?.abort()
    })
    try {
      await repository.replaceAll([referenceRecord('valid'), referenceRecord('broken')])
      fail = true
      await expect(repository.setHistoryPin('valid', true)).rejects.toThrow('fixture pin preview failure')
      fail = false
      expect(await repository.loadPinnedHistoryRows()).toEqual([])
      await repository.setHistoryPin('broken', true)
      const row = await repository.setHistoryPin('valid', true)
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?').run('{bad', 'broken')
      expect(await repository.loadPinnedHistoryRows()).toEqual([row])
      await expect(repository.setHistoryPin('broken', true)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      cancel = new AbortController()
      await expect(repository.loadPinnedHistoryRows(cancel.signal)).rejects.toMatchObject({ name: 'AbortError' })
      const before = queries.length
      await expect(repository.loadPinnedHistoryRows(cancel.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(queries.length).toBe(before)
    } finally { native.close() }
  })
})

describe('lightweight conversation history through host SQLite', () => {
  it('returns bounded last-message previews and never transfers full transcript or state JSON', async () => {
    const projections: object[] = []
    let inspecting = false
    const { native, repository } = referenceDatabase((_sql, rows) => {
      if (inspecting) projections.push(...rows)
    })
    const record = longRecord()
    record.messages[4095] = { ...record.messages[4095], role: 'assistant', status: 'cancelled',
      content: 'REPLACED RESPONSE', responseText: `Visible head\n${'a'.repeat(3_000)} PRIVATE MIDDLE ${'b'.repeat(3_000)}\tVisible tail`,
      reasoning: [{ id: 'trace', type: 'reasoning', status: 'done', title: 'Internal trace', content: 'PRIVATE REASONING' }],
    }
    const empty = { ...referenceRecord('empty', 3), messages: [] }
    try {
      await repository.replaceAll([record, empty])
      inspecting = true
      const page = await repository.loadHistoryPage({ limit: 2 })
      inspecting = false

      expect(page).toEqual({ rows: [
        { id: empty.id, title: empty.title, updatedAt: empty.updatedAt, preview: '' },
        { id: record.id, title: record.title, updatedAt: record.updatedAt, status: 'cancelled',
          preview: expect.stringMatching(/^Visible head a+ \.\.\. b+ Visible tail$/) },
      ], hasMore: false })
      expect(page.rows[1].preview.length).toBeLessThanOrEqual(180)
      expect(projections).toHaveLength(2)
      expect(JSON.stringify(projections)).not.toMatch(/messageJson|stateJson|PRIVATE|REPLACED RESPONSE/)
      expect(JSON.stringify(projections).length).toBeLessThan(1_600)
      expect((await repository.loadRecord(record.id))?.messages).toHaveLength(4_096)
    } finally { native.close() }
  })

  it('suppresses internal assistant diagnostics even when their marker is outside the visible excerpt', async () => {
    const { native, repository } = referenceDatabase()
    const hidden = referenceRecord('diagnostic', 4)
    hidden.messages[0] = { ...hidden.messages[0], role: 'assistant',
      content: `${'a'.repeat(3_000)} \"contextPrompt\": \"INTERNAL DATA\" ${'b'.repeat(3_000)}`,
      responseText: 'Apparently public response' }
    const structured = referenceRecord('structured', 3)
    structured.messages[0] = { ...structured.messages[0], role: 'assistant',
      content: '\uFEFF ```json\n{"opened":true,"target":"alarm","hour":6,"minutes":30}\n```' }
    const user = referenceRecord('user', 2)
    user.messages[0] = { ...user.messages[0], content: '{"contextPrompt":"User typed this"}' }
    const pending = referenceRecord('pending', 1)
    pending.messages[0] = { ...pending.messages[0], role: 'assistant', status: 'streaming', content: 'Already written' }
    try {
      await repository.replaceAll([user, hidden, structured, pending])
      expect((await repository.loadHistoryPage()).rows.map(({ id, preview, status }) => ({ id, preview, status }))).toEqual([
        { id: hidden.id, preview: '', status: 'done' },
        { id: structured.id, preview: '', status: 'done' },
        { id: user.id, preview: '{"contextPrompt":"User typed this"}', status: 'done' },
        { id: pending.id, preview: 'Already written', status: 'streaming' },
      ])
    } finally { native.close() }
  })

  it('suppresses tagged assistant internals before transferring excerpts while retaining literal user markup', async () => {
    const transfer: object[] = []
    const { native, repository } = referenceDatabase((_sql, rows) => { transfer.push(...rows) })
    const toolExample = '<islemind_tool_call>Literal user example</islemind_tool_call>'
    const spacedToolExample = '<\u3000\tIsLeMiNd_ToOl_CaLl>Literal user example</islemind_tool_call>'
    const records: { id: string; content?: string; responseText?: string; role?: Conversation['messages'][number]['role']; preview: string }[] = [
      { id: 'tool', responseText: 'Public <tool_call>INTERNAL FIXTURE</tool_call> tail', preview: '' },
      { id: 'model-tool', responseText: 'Public <islemind_tool_call>INTERNAL FIXTURE</islemind_tool_call> tail', preview: '' },
      { id: 'delegation', responseText: '<islemind_delegate>{"tasks":[{"agentId":"child","task":"INTERNAL FIXTURE"}]}</islemind_delegate>', preview: '' },
      { id: 'delegation-stream', content: '< IsLeMiNd_DeLeGaTe>INTERNAL FIXTURE', preview: '' },
      { id: 'model-tool-spaced', responseText: `Head ${'a'.repeat(1_300)} <\u3000\tIsLeMiNd_ToOl_CaLl>${'b'.repeat(1_300)} INTERNAL FIXTURE`, preview: '' },
      { id: 'thinking', content: '<ThInK>INTERNAL FIXTURE from an unfinished response', preview: '' },
      { id: 'thinking-spaced', content: '<\u00a0THINK>INTERNAL FIXTURE', preview: '' },
      { id: 'thought', responseText: 'Public <thought name="raw">INTERNAL FIXTURE</thought>', preview: '' },
      { id: 'reasoning', responseText: `Head ${'a'.repeat(1_300)} <reasoning>INTERNAL FIXTURE ${'b'.repeat(1_300)}`, preview: '' },
      { id: 'whitespace', content: 'Public <\u3000\tIsLeMiNd_McP_CaLl id="fixture">INTERNAL FIXTURE', preview: '' },
      { id: 'channel', content: '<|channel|>analysis<|message|>INTERNAL FIXTURE', preview: '' },
      { id: 'channel-spaced', content: '<\t|channel|>analysis<|message|>INTERNAL FIXTURE', preview: '' },
      { id: 'user', role: 'user', content: toolExample, preview: toolExample },
      { id: 'user-delegation', role: 'user', content: '<islemind_delegate>Example</islemind_delegate>', preview: '<islemind_delegate>Example</islemind_delegate>' },
      { id: 'user-spaced', role: 'user', content: spacedToolExample, preview: '< IsLeMiNd_ToOl_CaLl>Literal user example</islemind_tool_call>' },
      { id: 'visible', content: '<think>INTERNAL FIXTURE</think>', responseText: 'Visible note \u{1f30a}', preview: 'Visible note \u{1f30a}' },
      { id: 'plain', content: 'Use the tool_call name in the example \u{1f30a}', preview: 'Use the tool_call name in the example \u{1f30a}' },
    ]
    try {
      await repository.replaceAll(records.map(({ id, content, responseText, role = 'assistant' }, index) => {
        const record = referenceRecord(id, records.length - index)
        record.messages[0] = { ...record.messages[0], role, content: content ?? 'Original answer', responseText, status: 'streaming' }
        return record
      }))
      transfer.length = 0

      expect((await repository.loadHistoryPage()).rows.map(({ id, preview, status }) => ({ id, preview, status })))
        .toEqual(records.map(({ id, preview }) => ({ id, preview, status: 'streaming' })))
      expect(JSON.stringify(transfer)).not.toContain('INTERNAL FIXTURE')
      expect(transfer).toContainEqual(expect.objectContaining({ id: 'user-spaced', excerpt: spacedToolExample }))
    } finally { native.close() }
  })

  it('skips unresolved legacy rows and leaves malformed tails to exact hydration', async () => {
    const { native, repository } = referenceDatabase()
    const unresolved = referenceRecord('unresolved', 4)
    const damaged = referenceRecord('damaged:tail', 3)
    const valid = referenceRecord('valid', 2)
    try {
      await repository.replaceAll([unresolved, damaged, valid])
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run(unresolved.id)
      native.query('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?').run('{broken', damaged.id)

      expect(await repository.loadHistoryPage({ limit: 1 })).toEqual({
        rows: [{ id: damaged.id, title: damaged.title, updatedAt: damaged.updatedAt, preview: '' }],
        hasMore: true, nextCursor: '3:damaged%3Atail',
      })
      await expect(repository.loadRecord(damaged.id)).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
      expect(await repository.loadHistoryPage({ limit: 1, cursor: '3:damaged%3Atail' })).toEqual({
        rows: [{ id: valid.id, title: valid.title, updatedAt: valid.updatedAt, preview: valid.messages[0].content, status: 'done' }],
        hasMore: false,
      })
    } finally { native.close() }
  })
})

describe('provider conversation recency through host SQLite', () => {
  it('aggregates canonical saved provider timestamps across all history without reading messages', async () => {
    const reads: { rows: readonly object[]; values: readonly SqliteValue[] }[] = []
    let inspecting = false
    const { native, repository, queries } = referenceDatabase((_sql, rows, values) => {
      if (inspecting) reads.push({ rows, values })
    })
    const records = [
      ...Array.from({ length: 43 }, (_, index) => referenceRecord(`other-${index}`, 100 + index)),
      { ...referenceRecord('newer-first', 40), providerId: 'first', messages: longRecord().messages },
      { ...referenceRecord('older-first', 30), providerId: 'first' },
      { ...referenceRecord('second', 20), providerId: 'provider:日本語' },
      { ...referenceRecord('negative', -1), providerId: 'negative' },
      { ...referenceRecord('setup', 200), providerId: 'local-setup' },
      { ...referenceRecord('broken', 300), providerId: 'first' },
      { ...referenceRecord('absent-state', 400), providerId: 'first' },
      { ...referenceRecord('non-numeric-time', 500), providerId: 'first' },
    ]
    try {
      await repository.replaceAll(records)
      native.query('UPDATE conversation_records SET providerId = ?, updatedAt = ? WHERE id = ?').run('other', 10, 'newer-first')
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?').run('{broken', 'broken')
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run('absent-state')
      native.query("UPDATE conversation_record_state SET stateJson = json_set(stateJson, '$.updatedAt', ?) WHERE conversationId = ?")
        .run('500', 'non-numeric-time')
      expect((await repository.loadHistoryPage()).rows.every(row => row.updatedAt >= 100)).toBe(true)
      queries.length = 0
      inspecting = true
      const result = await repository.loadProviderConversationRecency([
        'first', 'first', 'provider:日本語', 'negative', 'local-setup', '', '  ',
        ...Array.from({ length: 1_100 }, (_, index) => `not-saved-${index}`),
      ])
      expect(result).toEqual(new Map([['first', 40], ['provider:日本語', 20], ['negative', 0]]))
      expect(queries).toHaveLength(1)
      expect(queries[0]).not.toMatch(/messageJson|conversation_message_records|payloadJson/)
      expect(reads).toHaveLength(1)
      expect(reads[0].values).toHaveLength(1)
      expect(reads[0].rows).toHaveLength(3)
      expect(JSON.stringify(reads[0].rows)).not.toMatch(/stateJson|PRIVATE/)
    } finally { native.close() }
  })

  it('returns no recency without initializing storage when the scope is empty or only local setup', async () => {
    const { native, repository, queries } = referenceDatabase()
    try {
      expect(await repository.loadProviderConversationRecency([])).toEqual(new Map())
      expect(await repository.loadProviderConversationRecency(['local-setup', '', '  '])).toEqual(new Map())
      expect(queries).toHaveLength(0)
    } finally { native.close() }
  })
})

it('looks up only addressed normalized conversation titles and observes committed rename and deletion', async () => {
  const parameters: (readonly SqliteValue[])[] = []
  let inspecting = false
  const { native, repository, queries } = referenceDatabase((_sql, _rows, values) => {
    if (inspecting) parameters.push(values)
  })
  const target = { ...referenceRecord("conversation:'日本語"), title: 'Original title', messages: longRecord().messages }
  const unresolved = referenceRecord('legacy-index-only')
  try {
    await repository.replaceAll([target, unresolved, referenceRecord('outside-scope')])
    native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run(unresolved.id)
    queries.length = 0
    inspecting = true
    const ids = [target.id, target.id, unresolved.id, '', ...Array.from({ length: 1_100 }, (_, index) => `absent-${index}`)]
    expect(await repository.loadConversationTitles(ids)).toEqual(new Map([[target.id, target.title]]))
    expect(await repository.loadConversationTitles([])).toEqual(new Map())
    inspecting = false

    expect(queries).toHaveLength(1)
    expect(queries[0]).not.toMatch(/stateJson|messageJson|payloadJson|conversation_message_records/)
    expect(parameters).toHaveLength(1)
    expect(parameters[0]).toHaveLength(1)
    expect(await repository.renameRecord(target.id, 'Renamed title', 3)).toBe(true)
    expect(await repository.loadConversationTitles([target.id])).toEqual(new Map([[target.id, 'Renamed title']]))
    await repository.remove(target.id)
    expect(await repository.loadConversationTitles([target.id])).toEqual(new Map())
  } finally { native.close() }
})

it('round-trips answer versions, exact citations and request references while projecting a single provider transcript', async () => {
  const { native, repository } = referenceDatabase()
  const record = referenceRecord('versions')
  record.messages.push(...['answer-v1', 'answer-v2'].map((id, index) => ({ id, role: 'assistant' as const,
    content: id, status: 'done' as const, timestamp: index + 2, ...(index ? { answerVersionOf: 'answer-v1' } : {}),
    citations: [{ id: `source-${id}`, type: 'web' as const, title: id, url: `https://example.test/${id}` }],
    usageExecution: { schema: 'islemind.message-usage-reference.v1' as const, responseExecutionId: `run-${id}`, requestIds: [`request-${id}`] },
    usageAccounting: 'provider-attempts' as const,
  })))
  record.answerVersionSelections = { 'answer-v1': 'answer-v1' }
  try {
    await repository.save(record)
    expect(await repository.loadRecord(record.id)).toEqual(record)
    expect((await repository.loadPage({ limit: 1 })).conversations[0]).toEqual(record)
    await repository.replaceAll(JSON.parse(JSON.stringify(await repository.loadReplacementSnapshot())))
    expect(await repository.loadRecord(record.id)).toEqual(record)
    const snapshot = await repository.get(record.id)
    expect(snapshot?.messages.map(message => message.id)).toEqual(['versions-message', 'answer-v1'])
    record.messages.push({ id: 'attempt', answerVersionOf: 'answer-v1', role: 'assistant', content: 'partial', status: 'streaming', timestamp: 5 })
    await repository.save(record)
    expect((await repository.get(record.id))?.messages.map(message => message.id)).toEqual(['versions-message'])
    expect((await repository.loadRecord(record.id))?.messages).toEqual(record.messages)
    native.query('UPDATE conversation_message_records SET messageJson = ? WHERE id = ?').run(
      JSON.stringify({ ...record.messages.at(-1), answerVersionOf: 'missing' }), 'attempt')
    await expect(repository.loadRecord(record.id)).rejects.toThrow()
  } finally { native.close() }
})

describe('connection references through the existing host SQLite adapter', () => {
  it('removes only one addressed history outside the visible page and treats identifiers as parameters', async () => {
    const { native, repository } = referenceDatabase()
    try {
      for (let index = 0; index < 81; index++) await repository.save(referenceRecord(`c-${index}`, index))
      const page = await repository.loadPage({ limit: 40 })
      expect(page.conversations.some(value => value.id === 'c-0')).toBe(false)
      const before = JSON.stringify(native.query('SELECT * FROM conversation_message_records WHERE conversationId != ? ORDER BY conversationId, ordinal').all('c-0'))
      await repository.remove("c-0'); DELETE FROM conversation_records; --")
      expect(native.query('SELECT COUNT(*) AS count FROM conversation_records').get().count).toBe(81)
      await repository.remove('c-0')
      expect(await repository.loadRecord('c-0')).toBeUndefined()
      expect(native.query('SELECT COUNT(*) AS count FROM conversation_record_state').get().count).toBe(80)
      expect(native.query('SELECT COUNT(*) AS count FROM conversation_records').get().count).toBe(80)
      expect(JSON.stringify(native.query('SELECT * FROM conversation_message_records ORDER BY conversationId, ordinal').all())).toBe(before)
      expect((await repository.readProviderReferences({ providerIds: ['A'] })).references).toHaveLength(80)
      expect(native.query('PRAGMA integrity_check').get().integrity_check).toBe('ok')
    } finally { native.close() }
  })

  it('rolls back messages and state when scoped deletion fails, then permits retry', async () => {
    const { native, repository } = referenceDatabase()
    try {
      await repository.save(referenceRecord('kept'))
      await repository.save(referenceRecord('target'))
      const snapshot = () => JSON.stringify(['conversation_records', 'conversation_record_state', 'conversation_message_records']
        .map(table => native.query(`SELECT * FROM ${table} ORDER BY rowid`).all()))
      const before = snapshot()
      native.exec("CREATE TRIGGER reject_deletion BEFORE DELETE ON conversation_records WHEN OLD.id = 'target' BEGIN SELECT RAISE(ABORT, 'fixture deletion failure'); END")
      await expect(repository.remove('target')).rejects.toThrow('fixture deletion failure')
      expect(snapshot()).toBe(before)
      await expect(repository.readComposerDraftOwner('target')).resolves.toMatchObject({ generation: '0' })
      native.exec('DROP TRIGGER reject_deletion')
      await repository.remove('target')
      expect(await repository.loadRecord('target')).toBeUndefined()
      await expect(repository.readComposerDraftOwner('target')).resolves.toBeNull()
      expect((await repository.loadRecord('kept'))?.messages[0].content).toBe('PRIVATE HISTORY MUST NOT ESCAPE')
      expect(native.query('PRAGMA integrity_check').get().integrity_check).toBe('ok')
    } finally { native.close() }
  })

  it('finds references beyond the 40-row history page using only projected metadata and leaves storage unchanged', async () => {
    const { native, repository, queries } = referenceDatabase()
    try {
      for (let index = 0; index < 81; index++) await repository.save(referenceRecord(`c-${index.toString().padStart(3, '0')}`, index))
      const page = await repository.loadPage({ limit: 40 })
      const changes = native.query('SELECT total_changes() AS count').get().count
      queries.length = 0
      const report = await repository.readProviderReferences({ providerIds: ['A'], excludeConversationIds: page.conversations.map(item => item.id) })
      expect(report.inspected).toBe(41)
      expect(report.references).toHaveLength(41)
      expect(report.remaining).toBe(0)
      expect(report.unreadable).toBe(0)
      expect(report.references[0].targets).toEqual([{ providerId: 'A', model: 'Requested-Alias', role: 'backup' }])
      expect(JSON.stringify(report)).not.toMatch(/PRIVATE|messages|systemPrompt/)
      expect(queries.some(sql => /conversation_message_records|systemPrompt|skillVariables|payloadJson/.test(sql))).toBe(false)
      expect(native.query('SELECT total_changes() AS count').get().count).toBe(changes)
      expect(native.query('PRAGMA integrity_check').get().integrity_check).toBe('ok')
    } finally { native.close() }
  })

  it('reports scan limits, corrupt or missing states and orphaned metadata without hiding them as no references', async () => {
    const { native, repository } = referenceDatabase()
    try {
      for (let index = 0; index < 5; index++) await repository.save(referenceRecord(`c-${index}`, index))
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?').run('{bad json', 'c-4')
      native.query('DELETE FROM conversation_record_state WHERE conversationId = ?').run('c-3')
      native.query('INSERT INTO conversation_record_state (conversationId, stateJson, messageCount) VALUES (?, ?, ?)').run('orphan', '{}', 0)
      const partial = await repository.readProviderReferences({ providerIds: ['A'], limit: 2 })
      expect(partial).toEqual({ references: [], inspected: 2, remaining: 3, unreadable: 3 })
      const all = await repository.readProviderReferences({ providerIds: ['A'] })
      expect(all.references).toHaveLength(3)
      expect(all.unreadable).toBe(3)
      expect(all.remaining).toBe(0)
    } finally { native.close() }
  })

  it('rejects unsupported route metadata and mismatched IDs and does not perform message recovery', async () => {
    const { native, repository, queries } = referenceDatabase()
    try {
      await repository.save(referenceRecord('future'))
      await repository.save(referenceRecord('mismatch'))
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?')
        .run(JSON.stringify({ ...referenceRecord('future'), routingPlan: { ...referenceRoute, schema: 'future' } }), 'future')
      native.query('UPDATE conversation_record_state SET stateJson = ? WHERE conversationId = ?')
        .run(JSON.stringify(referenceRecord('other-id')), 'mismatch')
      queries.length = 0
      expect(await repository.readProviderReferences({ providerIds: ['A'] })).toEqual({ references: [], inspected: 2, remaining: 0, unreadable: 2 })
      expect(queries.some(sql => /conversation_message_records/.test(sql))).toBe(false)
    } finally { native.close() }
  })

  it('keeps scope values as SQL parameters and validates the read budget', async () => {
    const { native, repository } = referenceDatabase()
    try {
      await repository.save(referenceRecord('kept'))
      expect((await repository.readProviderReferences({ providerIds: ["A'); DROP TABLE conversation_records; --"] })).references).toEqual([])
      expect((await repository.readProviderReferences({ providerIds: ['A'], excludeConversationIds: ["kept'); DROP TABLE conversation_records; --"] })).references).toHaveLength(1)
      await expect(repository.readProviderReferences({ providerIds: ['A'], limit: 2001 })).rejects.toThrow('budget')
      expect(native.query('SELECT COUNT(*) AS count FROM conversation_records').get().count).toBe(1)
    } finally { native.close() }
  })
})

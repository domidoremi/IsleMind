import { describe, expect, it } from '@jest/globals'
import { captureConversationTextAttachments, createConversationComposerDraftPersistence, type ConversationComposerDraftEnvelope } from '@/modules/conversations'
import { restoreDraftDocumentSelections } from '@/presentation/features/conversations/conversationDraftDocuments'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { DOCUMENT_BODY_LIMIT, DOCUMENT_REVIEW_TEXT_LIMIT, DOCUMENT_TITLE_LIMIT, SAVED_DOCUMENT_SCHEMA, DocumentConflictError, DocumentRecoveryCursor, documentDraftFromMessage, parseDocumentReviewContext, parseSavedDocument, parseSavedDocuments, type DocumentDraft, type DocumentRecoveryContent, type DocumentReviewContext } from '../document'
import { DocumentRecoveryConflictError, documentRecoveryKey } from '../documentRecovery'
import { readSavedDocumentAttachment } from '../documentAttachment'
import type { DocumentPageExitStorage } from './documentPageExitJournal'
import { createSqliteDocumentRepository } from './sqliteDocumentRepository'

function memoryPageExitStorage(): DocumentPageExitStorage {
  const entries = new Map<string, string>()
  return {
    get length() { return entries.size },
    key: index => [...entries.keys()][index] ?? null,
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, value) },
    removeItem: key => { entries.delete(key) },
  }
}

function fixture() {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  let sequence = 0
  let queue: Promise<unknown> = Promise.resolve()
  let afterRun: ((sql: string) => void) | undefined
  const tx: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, parameters = []) {
      const result = native.query(sql).run(...parameters)
      afterRun?.(sql)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, parameters: readonly SqliteValue[] = []) { return native.query(sql).get(...parameters) as Row | null },
    async getAll<Row extends object>(sql: string, parameters: readonly SqliteValue[] = []) { return native.query(sql).all(...parameters) as Row[] },
  }
  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => undefined).then(work)
    queue = next
    return next
  }
  const db: SqliteDatabase = {
    exec: (sql) => enqueue(() => tx.exec(sql)),
    run: (sql, values) => enqueue(() => tx.run(sql, values)),
    getFirst: (sql, values) => enqueue(() => tx.getFirst(sql, values)),
    getAll: (sql, values) => enqueue(() => tx.getAll(sql, values)),
    transaction: (work) => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const value = await work(tx); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }),
  }
  const provider: SqliteDatabaseProvider = { get: async () => db }
  const repository = (databaseProvider: SqliteDatabaseProvider = provider, pageExitStorage?: () => DocumentPageExitStorage) =>
    createSqliteDocumentRepository({ databaseProvider, createId: () => `document-${++sequence}`, now: () => 10, pageExitStorage })
  return { repository, db, setAfterRun: (callback?: typeof afterRun) => { afterRun = callback }, close: () => native.close() }
}

const source = {
  id: 'answer', role: 'assistant' as const, status: 'cancelled' as const, timestamp: 9,
  content: 'old body', responseText: '## Draft\n\nRetain this exact answer.  \n', model: 'captured-model',
  citations: [{ id: 'source-1', type: 'knowledge' as const, title: 'Source', excerpt: 'Captured quote', documentId: 'knowledge-1', sourceUri: 'unretained-private-location' }],
}

const review: DocumentReviewContext = {
  acceptedAt: 10, title: 'Reviewed proposal', body: 'Proposal [S1], then [S2].\n',
  sources: [
    { citationId: 'source-2', type: 'knowledge', documentId: 'knowledge-2', title: 'Second selected first', updatedAt: 8, text: 'Exact source text.  \n' },
    { citationId: 'memory-1', type: 'memory', title: 'Preference', updatedAt: 9, text: '繁體中文 · 日本語' },
  ],
}

describe('saved document ownership and persistence (host SQLite)', () => {
  it('captures terminal text/status and reference order, never execution traces or source-body locations', () => {
    const draft = documentDraftFromMessage({ id: 'chat', title: 'Draft report' }, source)
    expect(draft.body).toBe(source.responseText)
    expect(draft.origin?.originalText).toBe(source.responseText)
    expect(draft.origin?.messageStatus).toBe('cancelled')
    expect(draft.origin?.citations[0]).not.toHaveProperty('sourceUri')
    for (const status of ['sending', 'streaming'] as const) {
      expect(() => documentDraftFromMessage({ id: 'chat', title: 'Draft' }, { ...source, status })).toThrow()
    }
    expect(() => documentDraftFromMessage({ id: 'chat', title: 'Draft' }, { ...source, role: 'user' })).toThrow()
    expect(() => documentDraftFromMessage({ id: 'chat', title: 'Draft' }, { ...source, responseText: 'x'.repeat(DOCUMENT_BODY_LIMIT + 1) })).toThrow()
  })

  it('keeps the same full-character answer title in the library and saved document', async () => {
    const f = fixture()
    try {
      const title = 'x'.repeat(DOCUMENT_TITLE_LIMIT - 1)
      const body = `${title}\u{1F4C4}\n\nKeep the full answer.`
      const draft = documentDraftFromMessage({ id: 'chat', title: '' }, { ...source, responseText: body })
      const repo = f.repository()
      const saved = await repo.create(draft)
      expect(await repo.list()).toEqual([expect.objectContaining({ id: saved.id, title })])
      expect(await repo.get(saved.id)).toMatchObject({ title, body, origin: { originalText: body } })
    } finally { f.close() }
  })

  it('acknowledges detached content after commit and reconstructs edits with unchanged provenance in another adapter', async () => {
    const f = fixture()
    try {
      const draft = documentDraftFromMessage({ id: 'chat', title: 'Draft report' }, source)
      const repo = f.repository()
      const pending = repo.create(draft)
      draft.body = 'late caller mutation'
      draft.origin!.citations[0].title = 'late source mutation'
      const saved = await pending
      const revised = await repo.save(saved.id, saved.revision, { title: 'Edited report', body: 'Human repair\n' })
      expect(revised.origin).toEqual(saved.origin)
      expect(revised.origin?.citations[0].title).toBe('Source')
      expect(revised.origin?.originalText).toBe(source.responseText)
      expect(revised.origin?.messageStatus).toBe('cancelled')
      expect(revised.updatedAt).toBeGreaterThan(saved.updatedAt)
      const reopened = f.repository()
      expect(await reopened.get(saved.id)).toEqual(revised)
      expect(await reopened.list()).toHaveLength(1)
      expect(await f.db.getAll('SELECT * FROM platform_schema_migrations WHERE scope = ?', ['saved-documents'])).toHaveLength(2)
      expect(await f.db.getFirst('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' })
    } finally { f.close() }
  })

  it.each(['list', 'get', 'loadSnapshot', 'replaceSnapshot'] as const)('does not access saved documents when %s is cancelled during database open', async (operation) => {
    const f = fixture()
    try {
      const saved = await f.repository().create({ title: 'Saved document', body: 'Body' })
      const controller = new AbortController()
      let open!: (db: SqliteDatabase) => void
      const repo = f.repository({ get: () => new Promise(resolve => { open = resolve }) })
      const pending = operation === 'list'
        ? repo.list({ signal: controller.signal })
        : operation === 'get'
          ? repo.get(saved.id, { signal: controller.signal })
          : operation === 'loadSnapshot'
            ? repo.loadSnapshot({ signal: controller.signal })
            : repo.replaceSnapshot([], [[saved]], { signal: controller.signal })
      controller.abort()

      let documentQueries = 0
      let transactions = 0
      open({ ...f.db,
        transaction: work => {
          transactions += 1
          return f.db.transaction(work)
        },
        getFirst: (sql, parameters) => {
          if (sql.includes('FROM saved_documents')) documentQueries += 1
          return f.db.getFirst(sql, parameters)
        },
        getAll: (sql, parameters) => {
          if (sql.includes('FROM saved_documents')) documentQueries += 1
          return f.db.getAll(sql, parameters)
        },
      })
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(documentQueries).toBe(0)
      expect(transactions).toBe(0)
    } finally { f.close() }
  })

  it('allows one concurrent edit winner and prevents stale deletion or recreation after deletion', async () => {
    const f = fixture()
    try {
      const a = f.repository(); const b = f.repository()
      const saved = await a.create({ title: 'Original', body: 'body' })
      const results = await Promise.allSettled([
        a.save(saved.id, saved.revision, { title: 'A', body: 'winner A' }),
        b.save(saved.id, saved.revision, { title: 'B', body: 'winner B' }),
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: expect.any(DocumentConflictError) })
      await expect(a.remove(saved.id, saved.revision)).rejects.toBeInstanceOf(DocumentConflictError)
      const winner = (await a.get(saved.id))!
      await a.remove(winner.id, winner.revision)
      await expect(b.save(winner.id, winner.revision, { title: 'Stale', body: 'not recreated' })).rejects.toBeInstanceOf(DocumentConflictError)
      expect(await a.get(saved.id)).toBeUndefined()
    } finally { f.close() }
  })

  it('captures the renamed revision for a cold-restored reference without substituting a recreated title', async () => {
    const f = fixture()
    try {
      const library = f.repository()
      const original = await library.create({ title: 'Status report', body: 'Old report text.' })
      let stored: ConversationComposerDraftEnvelope | null = null
      const storage = { read: async () => stored, write: async (value: ConversationComposerDraftEnvelope) => { stored = value }, remove: async () => { stored = null } }
      const openDrafts = () => createConversationComposerDraftPersistence({ storage })
      const selection = { id: `saved-document:${original.id}`, documentId: original.id, name: original.title }
      await openDrafts().save('chat', 'Review the report.', undefined, [selection])
      const renamed = await library.save(original.id, original.revision, { title: 'Renamed report', body: 'New committed report text.' })

      const restored = restoreDraftDocumentSelections((await openDrafts().load('chat'))?.documents)
      expect(restored).toMatchObject([{ name: original.title, savedDocumentId: original.id }])
      const reopenedLibrary = f.repository()
      const capture = () => captureConversationTextAttachments(restored, (id, options) => readSavedDocumentAttachment(reopenedLibrary, id, options))
      await expect(capture()).resolves.toMatchObject([{
        id: selection.id, name: renamed.title,
        textSnapshot: { documentId: original.id, revision: renamed.revision, title: renamed.title, text: renamed.body },
      }])

      await library.remove(renamed.id, renamed.revision)
      const recreated = await library.create({ title: original.title, body: 'Different document with the old title.' })
      expect(recreated.id).not.toBe(original.id)
      await expect(capture()).rejects.toMatchObject({ reason: 'missing', documentId: original.id })
    } finally { f.close() }
  })

  it('atomically retains detached review text in v2, preserving order, origin and older context across ordinary edits', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create(documentDraftFromMessage({ id: 'chat', title: 'Report' }, source))
      const selected = parseDocumentReviewContext(review)
      const pending = repo.save(saved.id, saved.revision, { title: review.title, body: review.body, reviewContext: selected })
      selected.sources[0].text = 'late mutation'
      const accepted = await pending
      expect(accepted.schema).toBe('islemind.saved-document.v2')
      expect(accepted.reviewContext).toEqual(review)
      expect(accepted.origin).toEqual(saved.origin)
      expect(await f.repository().get(saved.id)).toEqual(accepted)
      const humanEdit = await repo.save(accepted.id, accepted.revision, { title: 'Later edit', body: 'Human text' })
      expect(humanEdit.reviewContext).toEqual(review)
      // A copy keeps the independently retained review, without fetching sources.
      const copy = await repo.create(humanEdit)
      expect(copy.id).not.toBe(humanEdit.id)
      expect(copy.reviewContext).toEqual(review)
      const removed = await repo.save(humanEdit.id, humanEdit.revision, { title: humanEdit.title, body: humanEdit.body, reviewContext: null })
      expect(removed.reviewContext).toBeUndefined()
      expect(removed.origin).toEqual(saved.origin)
      expect((await repo.get(copy.id))!.reviewContext).toEqual(review)
    } finally { f.close() }
  })

  it('does not acknowledge partial body/context writes and fences stale removal and rollback', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ title: 'Previous', body: 'Previous body', reviewContext: review })
      const snapshot = await repo.loadSnapshot()
      f.setAfterRun((sql) => { if (sql.startsWith('UPDATE saved_documents')) throw new Error('post-write failure') })
      await expect(repo.save(saved.id, saved.revision, { title: 'New', body: 'New body', reviewContext: null })).rejects.toThrow('post-write failure')
      f.setAfterRun()
      expect(await repo.loadSnapshot()).toEqual(snapshot)
      const newReview = { ...review, body: 'New proposal', acceptedAt: 11 }
      const newer = await repo.save(saved.id, saved.revision, { title: review.title, body: newReview.body, reviewContext: newReview })
      await expect(repo.save(saved.id, saved.revision, { title: 'Stale', body: 'Stale', reviewContext: null })).rejects.toBeInstanceOf(DocumentConflictError)
      await expect(repo.replaceSnapshot(snapshot, [snapshot])).rejects.toBeInstanceOf(DocumentConflictError)
      expect(await repo.get(saved.id)).toEqual(newer)
      const replacement = [{ ...newer, revision: 'imported' }]
      await repo.replaceSnapshot(replacement, [[newer], replacement])
      await repo.replaceSnapshot(replacement, [[newer], replacement])
      await repo.replaceSnapshot([newer], [[newer], replacement])
      expect(await repo.loadSnapshot()).toEqual([newer])
    } finally { f.close() }
  })

  it('reads legacy v1 rows losslessly and writes only v2 without a parallel table or premature rewrite', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create(documentDraftFromMessage({ id: 'chat', title: 'Report' }, source))
      const legacy = { ...saved, schema: 'islemind.saved-document.v1' }
      const json = JSON.stringify(legacy)
      await f.db.run('UPDATE saved_documents SET payloadJson = ? WHERE id = ?', [json, saved.id])
      expect(await f.repository().get(saved.id)).toEqual(saved)
      expect(await f.db.getFirst('SELECT payloadJson FROM saved_documents WHERE id = ?', [saved.id])).toEqual({ payloadJson: json })
      expect(parseSavedDocument(legacy)).toEqual(saved)
      expect(() => parseSavedDocument({ ...legacy, reviewContext: review })).toThrow('Unsupported')
      const updated = await repo.save(saved.id, saved.revision, { title: review.title, body: review.body, reviewContext: review })
      expect(updated.schema).toBe(SAVED_DOCUMENT_SCHEMA)
      expect(updated.origin).toEqual(saved.origin)
      expect((await f.repository().get(saved.id))!.reviewContext).toEqual(review)
    } finally { f.close() }
  })

  it('strictly validates review sizes, source identity and primitive metadata instead of dropping malformed context', async () => {
    const first = review.sources[0]
    const invalid = [
      { ...review, acceptedAt: '10' }, { ...review, acceptedAt: -1 },
      { ...review, sources: [] }, { ...review, sources: Array(13).fill(first) },
      { ...review, sources: [first, first] },
      { ...review, sources: [first, { ...first, citationId: 'another-reference' }] },
      { ...review, sources: [{ ...first, type: ['knowledge'] }] },
      { ...review, sources: [{ ...first, documentId: undefined }] },
      { ...review, sources: [{ ...first, updatedAt: NaN }] },
      { ...review, sources: [{ ...first, type: 'memory' }] },
      { ...review, sources: [{ ...first, text: 'x'.repeat(DOCUMENT_REVIEW_TEXT_LIMIT) }] },
      { ...review, body: 'x'.repeat(DOCUMENT_REVIEW_TEXT_LIMIT + 1) },
    ]
    for (const value of invalid) expect(() => parseDocumentReviewContext(value)).toThrow()
    const valid = parseDocumentReviewContext({ ...review, effectAuthority: 'untrusted', sources: [{ ...first, secretLocation: 'untrusted' }] })
    expect(valid).not.toHaveProperty('effectAuthority')
    expect(valid.sources[0]).not.toHaveProperty('secretLocation')
    expect(parseDocumentReviewContext(review)).toEqual(review)
  })

  it('makes snapshot recovery idempotent and fences a newer editor from stale import/rollback', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ title: 'Source', body: 'body' })
      const sourceSnapshot = await repo.loadSnapshot()
      const target = [{ ...saved, revision: 'import-revision', body: 'imported' }]
      await repo.replaceSnapshot(target, [sourceSnapshot, target])
      await repo.replaceSnapshot(target, [sourceSnapshot, target])
      expect(await repo.loadSnapshot()).toEqual(target)
      await expect(repo.save(saved.id, saved.revision, { title: 'Stale', body: 'old editor' })).rejects.toBeInstanceOf(DocumentConflictError)
      await repo.replaceSnapshot(sourceSnapshot, [sourceSnapshot, target])
      expect(await repo.loadSnapshot()).toEqual(sourceSnapshot)
      const newer = await repo.save(saved.id, saved.revision, { title: 'Newer', body: 'authoritative edit' })
      await expect(repo.replaceSnapshot(target, [sourceSnapshot, target])).rejects.toBeInstanceOf(DocumentConflictError)
      expect(await repo.get(saved.id)).toEqual(newer)
    } finally { f.close() }
  })

  it.each([
    { time: 0, firstTime: 10, secondTime: 11 },
    { time: 8_640_000_000_000_000, firstTime: 8_640_000_000_000_001, secondTime: 8_640_000_000_000_002 },
    { time: Number.MAX_SAFE_INTEGER - 1, firstTime: Number.MAX_SAFE_INTEGER, secondTime: Number.MAX_SAFE_INTEGER },
    { time: Number.MAX_SAFE_INTEGER, firstTime: Number.MAX_SAFE_INTEGER, secondTime: Number.MAX_SAFE_INTEGER },
  ])('keeps a restored document editable at timestamp $time and fences stale writes by revision', async ({ time, firstTime, secondTime }) => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ ...documentDraftFromMessage({ id: 'chat', title: 'Source' }, source), reviewContext: review })
      const other = await repo.create({ title: 'Unrelated note', body: 'Keep this note intact.' })
      const initial = await repo.loadSnapshot()
      const restored = parseSavedDocument({ ...saved, revision: 'restored-revision', createdAt: 0, updatedAt: time })
      const target = [restored, other]
      const before = JSON.stringify(target)
      await repo.replaceSnapshot(target, [initial, target])
      expect(await repo.get(saved.id)).toEqual(restored)
      expect(await repo.loadSnapshot()).toEqual(target)
      const key = documentRecoveryKey({ id: saved.id })
      const store = repo.draftRecovery!
      const { cursor } = await store.load(key)
      await store.write(cursor, { initialDraft: restored, saved: restored, draft: { ...restored, body: 'First edit after restore.' } })

      const first = await repo.save(restored.id, restored.revision, { title: 'First edit', body: 'First edit after restore.' }, cursor)
      expect(first).toEqual({ ...restored, revision: expect.any(String), title: 'First edit', body: 'First edit after restore.', updatedAt: firstTime })
      expect(first.revision).not.toBe(restored.revision)
      expect((await store.load(key)).content).toBeNull()
      const second = await repo.save(first.id, first.revision, { title: 'Second edit', body: 'Second edit after restore.\n' })
      expect(second).toEqual({ ...first, revision: expect.any(String), title: 'Second edit', body: 'Second edit after restore.\n', updatedAt: secondTime })
      expect(second.revision).not.toBe(first.revision)
      await expect(repo.save(first.id, first.revision, { title: 'Stale edit', body: 'Do not overwrite.' })).rejects.toBeInstanceOf(DocumentConflictError)
      await expect(repo.remove(first.id, first.revision)).rejects.toBeInstanceOf(DocumentConflictError)
      await expect(repo.replaceSnapshot(target, [target])).rejects.toBeInstanceOf(DocumentConflictError)
      const reopened = f.repository()
      expect(await reopened.get(saved.id)).toEqual(second)
      expect(await reopened.loadSnapshot()).toEqual([second, other])
      expect(await reopened.list()).toContainEqual({ id: second.id, title: second.title, createdAt: 0, updatedAt: secondTime })
      expect(JSON.stringify(target)).toBe(before)
      await reopened.remove(second.id, second.revision)
      expect(await reopened.loadSnapshot()).toEqual([other])
    } finally { f.close() }
  })

  it('retries and rolls back a restore with distinct IDs that collate equally', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ title: 'Local note', body: 'Keep this note on rollback' })
      const before = await repo.loadSnapshot()
      const target = [
        { ...saved, id: 'caf\u00E9', revision: 'import:0', title: 'First imported note' },
        { ...saved, id: 'cafe\u0301', revision: 'import:1', title: 'Second imported note' },
      ]
      await repo.replaceSnapshot(target, [before, target])
      const reopened = f.repository()
      expect(await reopened.get(target[0].id)).toEqual(target[0])
      expect(await reopened.get(target[1].id)).toEqual(target[1])
      await reopened.replaceSnapshot(target, [before, target])
      await reopened.replaceSnapshot(before, [before, target])
      expect(await reopened.loadSnapshot()).toEqual(before)
    } finally { f.close() }
  })

  it('rolls back cancellation inside snapshot replacement without acknowledging a partial library', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ title: 'Retain me', body: 'body' })
      const snapshot = await repo.loadSnapshot()
      const controller = new AbortController()
      f.setAfterRun((sql) => { if (sql === 'DELETE FROM saved_documents') controller.abort() })
      await expect(repo.replaceSnapshot([{ ...saved, revision: 'replacement' }], [snapshot], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
      f.setAfterRun()
      expect(await repo.loadSnapshot()).toEqual(snapshot)
    } finally { f.close() }
  })

  it('rejects malformed/duplicate snapshots and fails a corrupt read instead of silently losing a document', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ title: 'Retain me', body: 'body' })
      expect(() => parseSavedDocuments([saved, saved])).toThrow('Duplicate')
      const captured = { ...saved, ...documentDraftFromMessage({ id: 'chat', title: 'Draft' }, source) }
      expect(() => parseSavedDocuments([{ ...captured, origin: { ...captured.origin, messageStatus: ['cancelled'] } }])).toThrow('origin status')
      expect(() => parseSavedDocuments([{ ...captured, origin: { ...captured.origin, citations: [{ ...captured.origin!.citations[0], type: ['knowledge'] }] } }])).toThrow('citation kind')
      await expect(repo.replaceSnapshot([{ ...saved, schema: 'invalid' } as never], [[saved]])).rejects.toThrow()
      await f.db.run('UPDATE saved_documents SET payloadJson = ? WHERE id = ?', ['{}', saved.id])
      await expect(repo.get(saved.id)).rejects.toThrow()
      await expect(repo.loadSnapshot()).rejects.toThrow()
      expect(await repo.list()).toHaveLength(1)
    } finally { f.close() }
  })
})

describe('document editor recovery (host SQLite)', () => {
  function editable({ title, body, origin, reviewContext }: DocumentDraft): DocumentDraft {
    return { title, body, ...(origin ? { origin } : {}), ...(reviewContext ? { reviewContext } : {}) }
  }

  function content(body = 'Unsaved body'): DocumentRecoveryContent {
    const initialDraft: DocumentDraft = { title: 'Untitled', body: '' }
    return { initialDraft, saved: null, draft: { title: 'Draft', body } }
  }

  it('rescues a recovered edit as a new document without modifying an unreadable original', async () => {
    const f = fixture()
    try {
      const repo = f.repository()
      const saved = await repo.create({ title: 'Original', body: 'Saved' })
      const key = documentRecoveryKey({ id: saved.id })
      const { cursor } = await repo.draftRecovery!.load(key)
      const draft = { title: 'Recovered', body: 'Unsaved text' }
      await repo.draftRecovery!.write(cursor, { saved, draft, initialDraft: editable(saved) })
      await f.db.run('UPDATE saved_documents SET payloadJson = ? WHERE id = ?', ['{}', saved.id])

      const reopened = f.repository()
      const restored = await reopened.draftRecovery!.load(key)
      await expect(reopened.get(saved.id)).rejects.toThrow()
      const copy = await reopened.create(restored.content!.draft, restored.cursor)
      expect(copy.id).not.toBe(saved.id)
      expect(await reopened.get(copy.id)).toMatchObject(draft)
      expect((await reopened.draftRecovery!.load(key)).content).toBeNull()
      expect(await reopened.list()).toHaveLength(2)
      expect(await f.db.getFirst('SELECT payloadJson FROM saved_documents WHERE id = ?', [saved.id])).toEqual({ payloadJson: '{}' })
    } finally { f.close() }
  })

  it('cold-restores one million Unicode characters with provenance and the original saved revision', async () => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!
      const imported = documentDraftFromMessage({ id: 'chat', title: '来源文档' }, source)
      const saved = await repo.create({ ...imported, reviewContext: review })
      const key = documentRecoveryKey({ id: saved.id, conversationId: 'chat', messageId: source.id })
      const { cursor } = await store.load(key)
      const draft = { ...editable(saved), title: '尚未保存的中文标题', body: '文档🙂'.repeat(DOCUMENT_BODY_LIMIT / 4) }
      const recovery = { draft, saved, initialDraft: editable(saved) }
      const expected = JSON.parse(JSON.stringify(recovery)) as DocumentRecoveryContent
      const pending = store.write(cursor, recovery)
      draft.body = 'Late caller mutation'
      saved.origin!.citations[0].title = 'Late provenance mutation'
      await pending
      const newer = await repo.save(saved.id, saved.revision, { title: 'Newer saved title', body: 'Keep this newer committed text.' })

      const reopened = f.repository(), restored = await reopened.draftRecovery!.load(key)
      expect(restored.content).toEqual(expected)
      expect(restored.content!.draft.body).toHaveLength(DOCUMENT_BODY_LIMIT)
      expect(restored.content!.draft.reviewContext).toBe(restored.content!.saved!.reviewContext)
      expect(restored.content!.saved!.revision).toBe(saved.revision)
      expect(restored.content!.saved!.revision).not.toBe(newer.revision)
      await expect(reopened.save(saved.id, restored.content!.saved!.revision, restored.content!.draft)).rejects.toBeInstanceOf(DocumentConflictError)
      expect(await reopened.get(saved.id)).toEqual(newer)
    } finally { f.close() }
  })

  it('isolates new, saved and source routes without decoding literal percent identities', async () => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!
      const saved = await repo.create({ title: 'Saved', body: 'Saved body' })
      const scopes = [
        {}, { id: saved.id }, { conversationId: 'chat%2Fone', messageId: 'answer%2Fone' },
        { conversationId: 'chat/one', messageId: 'answer/one' },
      ]
      const expected = scopes.map((scope, index) => ({ ...content(`Scope ${index}`),
        ...(scope.id ? { saved, initialDraft: editable(saved) } : {}) }))
      for (const [index, scope] of scopes.entries()) {
        const { cursor } = await store.load(documentRecoveryKey(scope))
        await store.write(cursor, expected[index])
      }
      const reopened = f.repository().draftRecovery!
      for (const [index, scope] of scopes.entries()) {
        expect((await reopened.load(documentRecoveryKey(scope))).content).toEqual(expected[index])
      }
      expect(await repo.get(saved.id)).toEqual(saved)
    } finally { f.close() }
  })

  it('reopens and deletes the same saved recovery from the source and library routes', async () => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!
      const sourceRoute = { conversationId: 'chat', messageId: source.id }
      const sourceKey = documentRecoveryKey(sourceRoute)
      const imported = documentDraftFromMessage({ id: sourceRoute.conversationId, title: 'Source draft' }, source)
      const { cursor: sourceCursor } = await store.load(sourceKey)
      await store.write(sourceCursor, { draft: imported, initialDraft: imported, saved: null })
      const saved = await repo.create(imported, sourceCursor)
      const sourceDocumentKey = documentRecoveryKey({ id: saved.id, ...sourceRoute })
      const { cursor: editorCursor } = await store.load(sourceDocumentKey)
      const recovery = { saved, initialDraft: imported, draft: { ...editable(saved), body: 'Edits after saving' } }
      await store.write(editorCursor, recovery)

      const reopened = f.repository(), libraryStore = reopened.draftRecovery!
      const fromLibrary = await libraryStore.load(documentRecoveryKey({ id: saved.id }))
      expect(fromLibrary.content).toEqual(recovery)
      expect((await libraryStore.load(sourceKey)).content).toBeNull()
      await reopened.remove(saved.id, saved.revision, fromLibrary.cursor)
      expect(await reopened.get(saved.id)).toBeUndefined()
      expect((await store.load(sourceDocumentKey)).content).toBeNull()
      await expect(store.write(editorCursor, recovery)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
    } finally { f.close() }
  })

  it.each(['', ' \t'])('recovers a transient title %p that cannot yet be saved', async title => {
    const f = fixture()
    try {
      const store = f.repository().draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key)
      const recovery = content()
      recovery.draft.title = title
      await store.write(cursor, recovery)
      expect((await f.repository().draftRecovery!.load(key)).content).toEqual(recovery)
      await expect(f.repository().create(recovery.draft)).rejects.toThrow()
    } finally { f.close() }
  })

  it('rejects oversized or mismatched recovery writes without replacing the last valid draft', async () => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key), original = content('Keep this draft')
      await store.write(cursor, original)
      const revision = cursor.revision
      await expect(store.write(cursor, content('x'.repeat(DOCUMENT_BODY_LIMIT + 1)))).rejects.toThrow()
      await expect(store.write(cursor, { ...original, draft: { ...original.draft, title: 'x'.repeat(DOCUMENT_TITLE_LIMIT + 1) } })).rejects.toThrow()
      const saved = await repo.create({ title: 'Saved', body: 'Saved body' })
      await expect(store.write(cursor, { ...original, saved })).rejects.toThrow('owner')
      expect(cursor.revision).toBe(revision)
      expect((await store.load(key)).content).toEqual(original)
    } finally { f.close() }
  })

  it.each(['{', '{}', JSON.stringify({ schema: 'islemind.document-recovery.v1', saved: null, initialDraft: { title: 'Initial', body: '' }, draft: { title: 'Draft', body: 'x'.repeat(DOCUMENT_BODY_LIMIT + 1) } })])('fails a corrupt recovery read instead of presenting an empty editor', async payload => {
    const f = fixture()
    try {
      const store = f.repository().draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key)
      await store.write(cursor, content())
      await f.db.run('UPDATE document_editor_recovery SET payloadJson = ? WHERE scope = ?', [payload, key])
      await expect(f.repository().draftRecovery!.load(key)).rejects.toThrow()
      expect(await f.db.getFirst('SELECT payloadJson FROM document_editor_recovery WHERE scope = ?', [key])).toEqual({ payloadJson: payload })
    } finally { f.close() }
  })

  it('recovers edits to a separate blank document without touching a corrupt new-draft record', async () => {
    const f = fixture()
    try {
      const key = documentRecoveryKey({}), payload = '{"draft":{"body":"unfinished'
      const store = f.repository().draftRecovery!
      const { cursor } = await store.load(key)
      await store.write(cursor, content())
      await f.db.run('UPDATE document_editor_recovery SET payloadJson = ? WHERE scope = ?', [payload, key])

      const repo = f.repository()
      await expect(repo.draftRecovery!.load(key)).rejects.toThrow()
      const saved = await repo.create({ title: 'Untitled', body: '' })
      const savedKey = documentRecoveryKey({ id: saved.id })
      const fresh = await repo.draftRecovery!.load(savedKey)
      expect(fresh.content).toBeNull()
      const edit = { saved, initialDraft: editable(saved), draft: { title: 'Renamed', body: 'New unsaved text' } }
      await repo.draftRecovery!.write(fresh.cursor, edit)

      const reopened = f.repository()
      expect(await reopened.get(saved.id)).toEqual(saved)
      expect((await reopened.draftRecovery!.load(savedKey)).content).toEqual(edit)
      expect(await f.db.getFirst('SELECT revision, payloadJson FROM document_editor_recovery WHERE scope = ?', [key]))
        .toEqual({ revision: cursor.revision, payloadJson: payload })
    } finally { f.close() }
  })

  it('allows one recovery writer and fences late writers across discard tombstones', async () => {
    const f = fixture()
    try {
      const first = f.repository().draftRecovery!, second = f.repository().draftRecovery!, key = documentRecoveryKey({})
      const a = await first.load(key), b = await second.load(key)
      await first.write(a.cursor, content('First writer'))
      await expect(second.write(b.cursor, content('Stale writer'))).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      const beforeDiscard = await second.load(key)
      await first.write(a.cursor, null)
      await expect(second.write(beforeDiscard.cursor, content('Late before discard'))).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      const afterDiscard = await second.load(key)
      expect(afterDiscard.content).toBeNull()
      expect(afterDiscard.cursor.revision).not.toBeNull()
      await second.write(afterDiscard.cursor, content('New edit after discard'))
      await expect(first.write(a.cursor, null)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      expect((await first.load(key)).content).toEqual(content('New edit after discard'))
    } finally { f.close() }
  })

  it('rolls back a failed recovery write and advances its cursor only after commit', async () => {
    const f = fixture()
    try {
      const store = f.repository().draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key)
      await store.write(cursor, content('Previous draft'))
      const revision = cursor.revision
      f.setAfterRun(sql => { if (sql.startsWith('INSERT INTO document_editor_recovery ')) throw Error('Recovery commit failed') })
      await expect(store.write(cursor, content('Unacknowledged draft'))).rejects.toThrow('Recovery commit failed')
      f.setAfterRun()
      expect(cursor.revision).toBe(revision)
      expect((await store.load(key)).content).toEqual(content('Previous draft'))
      await store.write(cursor, content('Retry succeeded'))
      expect((await store.load(key)).content).toEqual(content('Retry succeeded'))
    } finally { f.close() }
  })

  it.each(['commits', 'rolls back'] as const)('restores the newest page-exit edit when the pending SQLite write %s', async outcome => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const store = f.repository(undefined, pageExitStorage).draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key)
      const initial = content('Last committed draft'), writing = content('Pending SQLite draft'), latest = content('Latest page-exit draft')
      await store.write(cursor, initial)
      f.setAfterRun(sql => {
        if (!sql.startsWith('INSERT INTO document_editor_recovery ')) return
        f.setAfterRun()
        store.stagePageExit!(cursor, latest)
        if (outcome === 'rolls back') throw Error('Recovery write interrupted')
      })
      const pending = store.write(cursor, writing)
      if (outcome === 'rolls back') await expect(pending).rejects.toThrow('Recovery write interrupted')
      else await pending

      expect(storage.length).toBe(1)
      const withoutJournal = f.repository().draftRecovery!
      expect((await withoutJournal.load(key)).content).toEqual(outcome === 'commits' ? writing : initial)
      expect((await f.repository(undefined, pageExitStorage).draftRecovery!.load(key)).content).toEqual(latest)
      expect(storage.length).toBe(0)
      expect((await withoutJournal.load(key)).content).toEqual(latest)
    } finally { f.close() }
  })

  it('replays a staged clear only in its own editor scope', async () => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const store = f.repository(undefined, pageExitStorage).draftRecovery!, key = documentRecoveryKey({})
      const otherKey = documentRecoveryKey({ conversationId: 'chat', messageId: 'answer' })
      const { cursor } = await store.load(key), other = await store.load(otherKey)
      const otherDraft = content('A different draft')
      await store.write(cursor, content('Reverted draft'))
      await store.write(other.cursor, otherDraft)
      store.stagePageExit!(cursor, null)

      const reopened = f.repository(undefined, pageExitStorage).draftRecovery!
      expect((await reopened.load(otherKey)).content).toEqual(otherDraft)
      expect(storage.length).toBe(1)
      const cleared = await reopened.load(key)
      expect(cleared.content).toBeNull()
      expect(storage.length).toBe(0)
      expect((await f.repository().draftRecovery!.load(key)).content).toBeNull()
      await expect(store.write(cursor, content('Late writer before clear'))).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
    } finally { f.close() }
  })

  it('keeps a staged edit available when replay fails before the SQLite commit', async () => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const store = f.repository(undefined, pageExitStorage).draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key), old = content('Last committed draft'), latest = content('Unreplayed draft')
      await store.write(cursor, old)
      store.stagePageExit!(cursor, latest)
      const reopened = f.repository(undefined, pageExitStorage).draftRecovery!
      f.setAfterRun(sql => { if (sql.startsWith('INSERT INTO document_editor_recovery ')) throw Error('Replay commit interrupted') })
      await expect(reopened.load(key)).rejects.toThrow('Replay commit interrupted')
      f.setAfterRun()

      expect(storage.length).toBe(1)
      expect((await f.repository().draftRecovery!.load(key)).content).toEqual(old)
      expect((await reopened.load(key)).content).toEqual(latest)
      expect(storage.length).toBe(0)
    } finally { f.close() }
  })

  it('does not replay a page-exit edit over a newer SQLite revision from another writer', async () => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const store = f.repository(undefined, pageExitStorage).draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key)
      await store.write(cursor, content('Initial draft'))
      store.stagePageExit!(cursor, content('Superseded page-exit draft'))

      const other = f.repository().draftRecovery!, latest = content('Newer committed draft')
      await other.write((await other.load(key)).cursor, latest)
      expect((await f.repository(undefined, pageExitStorage).draftRecovery!.load(key)).content).toEqual(latest)
      expect(storage.length).toBe(0)
      expect((await other.load(key)).content).toEqual(latest)
    } finally { f.close() }
  })

  it('opens the committed SQLite draft when the staged page-exit record is corrupt', async () => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const store = f.repository(undefined, pageExitStorage).draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key), committed = content('Intact SQLite draft')
      await store.write(cursor, committed)
      store.stagePageExit!(cursor, content('Incomplete page-exit draft'))
      storage.setItem(storage.key(0)!, '{')

      const reopened = await f.repository(undefined, pageExitStorage).draftRecovery!.load(key)
      expect(reopened.content).toEqual(committed)
      expect(reopened.cursor.revision).toBe(cursor.revision)
      expect(storage.length).toBe(0)
    } finally { f.close() }
  })

  it('keeps a successful replay usable when the browser refuses to remove its stale record', async () => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const store = f.repository(undefined, pageExitStorage).draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key), latest = content('Replayed draft')
      store.stagePageExit!(cursor, latest)
      storage.removeItem = () => { throw Error('Session storage denied') }

      const reopened = f.repository(undefined, pageExitStorage).draftRecovery!
      const firstLoad = await reopened.load(key)
      expect(firstLoad.content).toEqual(latest)
      expect(firstLoad.cursor.revision).not.toBe(cursor.revision)
      expect(storage.length).toBe(1)
      const secondLoad = await reopened.load(key)
      expect(secondLoad.content).toEqual(latest)
      expect(secondLoad.cursor.revision).toBe(firstLoad.cursor.revision)
    } finally { f.close() }
  })

  it('does not restore entries from before a reset and clears only the document journal', async () => {
    const f = fixture(), storage = memoryPageExitStorage(), pageExitStorage = () => storage
    try {
      const repo = f.repository(undefined, pageExitStorage), store = repo.draftRecovery!, key = documentRecoveryKey({})
      const otherKey = documentRecoveryKey({ conversationId: 'chat', messageId: 'answer' })
      const { cursor } = await store.load(key)
      storage.setItem('unrelated-session-state', 'keep')
      store.stagePageExit!(cursor, content('Draft before reset'))

      // A reset in another tab cannot directly clear this tab's session storage.
      await f.repository().clear()
      expect(storage.length).toBe(2)
      const afterReset = await store.load(key)
      expect(afterReset.cursor.generation).not.toBe(cursor.generation)
      expect(afterReset.content).toBeNull()
      expect(storage.length).toBe(1)

      store.stagePageExit!(afterReset.cursor, content('Draft before local reset'))
      store.stagePageExit!((await store.load(otherKey)).cursor, content('Another draft before local reset'))
      expect(storage.length).toBe(3)
      await repo.clear()
      expect(storage.length).toBe(1)
      expect(storage.getItem('unrelated-session-state')).toBe('keep')
    } finally { f.close() }
  })

  it.each(['create', 'save', 'remove'] as const)('atomically commits %s with recovery cleanup and rolls back both on cleanup failure', async operation => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!
      const saved = await repo.create({ title: 'Saved title', body: 'Saved body' })
      const key = documentRecoveryKey(operation === 'create' ? {} : { id: saved.id })
      const { cursor } = await store.load(key)
      const recovery = operation === 'create' ? content('Unsaved new document')
        : { saved, initialDraft: editable(saved), draft: { ...editable(saved), title: 'Unsaved edit', body: 'Unsaved updated body' } }
      await store.write(cursor, recovery)
      const originalRevision = cursor.revision
      const stale = (await store.load(key)).cursor
      const invoke = () => operation === 'create' ? repo.create(recovery.draft, cursor)
        : operation === 'save' ? repo.save(saved.id, saved.revision, recovery.draft, cursor)
        : repo.remove(saved.id, saved.revision, cursor)
      f.setAfterRun(sql => { if (sql.startsWith('INSERT INTO document_editor_recovery ')) throw Error('Atomic cleanup failed') })
      await expect(invoke()).rejects.toThrow('Atomic cleanup failed')
      f.setAfterRun()
      expect(cursor.revision).toBe(originalRevision)
      expect(await repo.loadSnapshot()).toEqual([saved])
      expect((await store.load(key)).content).toEqual(recovery)

      const result = await invoke()
      expect(cursor.revision).not.toBe(originalRevision)
      expect((await store.load(key)).content).toBeNull()
      await expect(store.write(stale, recovery)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      if (operation === 'create') expect(await repo.loadSnapshot()).toEqual(expect.arrayContaining([saved, result]))
      else if (operation === 'save') expect(await repo.get(saved.id)).toEqual(result)
      else expect(await repo.get(saved.id)).toBeUndefined()
    } finally { f.close() }
  })

  it('rolls back document changes when a newer recovery writer owns the scope', async () => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!
      const saved = await repo.create({ title: 'Saved', body: 'Keep saved body' })
      const key = documentRecoveryKey({ id: saved.id })
      const stale = (await store.load(key)).cursor, current = (await store.load(key)).cursor
      const recovery = { saved, initialDraft: editable(saved), draft: { ...editable(saved), body: 'Newer recovery body' } }
      await store.write(current, recovery)
      await expect(repo.save(saved.id, saved.revision, { title: 'Stale', body: 'Stale save' }, stale)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      await expect(repo.remove(saved.id, saved.revision, stale)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      await expect(repo.create({ title: 'Stale copy', body: 'Stale create' }, stale)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      expect(await repo.loadSnapshot()).toEqual([saved])
      expect((await store.load(key)).content).toEqual(recovery)
    } finally { f.close() }
  })

  it('clears saved documents and recovery together and rejects every pre-reset cursor', async () => {
    const f = fixture()
    try {
      const repo = f.repository(), store = repo.draftRecovery!, key = documentRecoveryKey({})
      const emptyBeforeReset = (await store.load(documentRecoveryKey({ conversationId: 'chat', messageId: 'answer' }))).cursor
      const { cursor } = await store.load(key)
      await store.write(cursor, content('Draft before reset'))
      const saved = await repo.create({ title: 'Saved', body: 'Saved body' })
      f.setAfterRun(sql => { if (sql === 'DELETE FROM saved_documents') throw Error('Reset failed') })
      await expect(repo.clear()).rejects.toThrow('Reset failed')
      f.setAfterRun()
      expect(await repo.loadSnapshot()).toEqual([saved])
      expect((await store.load(key)).content).toEqual(content('Draft before reset'))
      await store.write(cursor, content('Still valid after rollback'))

      await repo.clear()
      expect(await repo.loadSnapshot()).toEqual([])
      const afterReset = await store.load(key)
      expect(afterReset.content).toBeNull()
      expect(afterReset.cursor.generation).not.toBe(cursor.generation)
      await expect(store.write(cursor, content('Late written draft'))).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      await expect(store.write(emptyBeforeReset, null)).rejects.toBeInstanceOf(DocumentRecoveryConflictError)
      await store.write(afterReset.cursor, content('New draft after reset'))
      expect((await store.load(key)).content).toEqual(content('New draft after reset'))
    } finally { f.close() }
  })

  it('rejects malformed scope keys for load and null cleanup without changing storage', async () => {
    const f = fixture()
    try {
      const store = f.repository().draftRecovery!, key = documentRecoveryKey({})
      const { cursor } = await store.load(key)
      await store.write(cursor, content())
      for (const invalid of ['{}', '[null,null]', '[null, null, null]', '["",null,null]', '["saved","chat","answer"]']) {
        await expect(store.load(invalid)).rejects.toThrow()
        await expect(store.write(new DocumentRecoveryCursor(invalid, cursor.generation, null), null)).rejects.toThrow()
      }
      expect((await store.load(key)).content).toEqual(content())
      expect(await f.db.getAll('SELECT scope FROM document_editor_recovery')).toEqual([{ scope: key }])
    } finally { f.close() }
  })
})

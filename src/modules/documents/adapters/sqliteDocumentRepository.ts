import { applySqliteMigrations, type SqliteDatabase, type SqliteDatabaseProvider, type SqliteExecutor } from '@/platform/storage'
import {
  DocumentConflictError,
  DocumentRecoveryCursor,
  SAVED_DOCUMENT_SCHEMA,
  SAVED_DOCUMENT_COUNT_LIMIT,
  parseDocumentDraft,
  parseDocumentReviewContext,
  parseSavedDocument,
  parseSavedDocuments,
  type DocumentRecoveryStore,
  type DocumentRepository,
  type DocumentSummary,
  type SavedDocument,
} from '../document'
import {
  DocumentRecoveryConflictError,
  encodeDocumentRecoveryContent,
  parseDocumentRecoveryContent,
  parseDocumentRecoveryKey,
} from '../documentRecovery'
import { createDocumentPageExitJournal, type DocumentPageExitStorage } from './documentPageExitJournal'

interface DocumentRow { id: string; revision: string; payloadJson: string }

export function createSqliteDocumentRepository({ databaseProvider, createId, now, pageExitStorage }: {
  databaseProvider: SqliteDatabaseProvider
  createId(): string
  now(): number
  pageExitStorage?: () => DocumentPageExitStorage
}): DocumentRepository {
  const pageExit = pageExitStorage && createDocumentPageExitJournal(pageExitStorage)
  const writingRevision = new WeakMap<DocumentRecoveryCursor, string>()
  let initialization: Promise<void> | undefined
  async function database() {
    const db = await databaseProvider.get()
    initialization ??= applySqliteMigrations(db, [{
      scope: 'saved-documents', version: 1, name: 'user-owned-editable-documents',
      async up(transaction) {
        await transaction.exec(`
          CREATE TABLE saved_documents (
            id TEXT PRIMARY KEY NOT NULL,
            revision TEXT NOT NULL,
            title TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            payloadJson TEXT NOT NULL
          );
          CREATE INDEX saved_documents_updated ON saved_documents(updatedAt DESC, id);
        `)
      },
    }, {
      scope: 'saved-documents', version: 2, name: 'document-editor-recovery',
      async up(transaction) {
        await transaction.exec(`
          CREATE TABLE document_editor_recovery (
            scope TEXT PRIMARY KEY NOT NULL,
            revision TEXT NOT NULL,
            payloadJson TEXT
          );
          CREATE TABLE document_editor_recovery_generation (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            generation TEXT NOT NULL
          );
        `)
        await transaction.run('INSERT INTO document_editor_recovery_generation (singleton, generation) VALUES (1, ?)', [createId()])
      },
    }]).catch((error) => { initialization = undefined; throw error })
    await initialization
    return db
  }

  async function writeRecovery(tx: SqliteExecutor, cursor: DocumentRecoveryCursor, payload: string | null, revision = createId()): Promise<string> {
    parseDocumentRecoveryKey(cursor.key)
    const generation = await tx.getFirst<{ generation: string }>('SELECT generation FROM document_editor_recovery_generation WHERE singleton = 1')
    const previous = await tx.getFirst<{ revision: string }>('SELECT revision FROM document_editor_recovery WHERE scope = ?', [cursor.key])
    if (generation?.generation !== cursor.generation || (previous?.revision ?? null) !== cursor.revision) throw new DocumentRecoveryConflictError()
    // A tombstone fences writers that still hold the revision from before a discard/save.
    await tx.run('INSERT INTO document_editor_recovery (scope, revision, payloadJson) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision, payloadJson = excluded.payloadJson', [cursor.key, revision, payload])
    return revision
  }

  const draftRecovery: DocumentRecoveryStore = {
    ...(pageExit ? { stagePageExit: (cursor, content) => pageExit.stage(cursor, writingRevision.get(cursor), content) } : {}),
    async load(key) {
      parseDocumentRecoveryKey(key)
      const db = await database()
      const staged = pageExit?.read(key)
      const result = await db.transaction(async tx => {
        const generation = await tx.getFirst<{ generation: string }>('SELECT generation FROM document_editor_recovery_generation WHERE singleton = 1')
        if (!generation) throw new TypeError('Missing document recovery generation.')
        const row = await tx.getFirst<{ revision: string; payloadJson: string | null }>('SELECT revision, payloadJson FROM document_editor_recovery WHERE scope = ?', [key])
        const cursor = new DocumentRecoveryCursor(key, generation.generation, row?.revision ?? null)
        if (staged) {
          const replay = staged.match(cursor)
          if (replay) {
            const content = replay.content
            cursor.revision = await writeRecovery(tx, cursor, content === null ? null : encodeDocumentRecoveryContent(content, key))
            return { cursor, content }
          }
        }
        return { cursor, content: row?.payloadJson == null ? null : parseDocumentRecoveryContent(JSON.parse(row.payloadJson), key) }
      })
      staged?.remove()
      return result
    },
    async write(cursor, content) {
      const payload = content === null ? null : encodeDocumentRecoveryContent(content, cursor.key)
      const revision = createId()
      if (pageExit) writingRevision.set(cursor, revision)
      try {
        const db = await database()
        cursor.revision = await db.transaction(tx => writeRecovery(tx, cursor, payload, revision))
      } finally {
        if (writingRevision.get(cursor) === revision) writingRevision.delete(cursor)
      }
    },
  }

  return {
    draftRecovery,
    async list(options = {}) {
      cancelled(options.signal)
      const db = await database()
      cancelled(options.signal)
      const rows = await db.getAll<DocumentSummary>(
        'SELECT id, title, createdAt, updatedAt FROM saved_documents ORDER BY updatedAt DESC, id',
        [],
        options.signal,
      )
      cancelled(options.signal)
      return [...rows]
    },
    async get(id, options = {}) {
      cancelled(options.signal)
      const db = await database()
      cancelled(options.signal)
      const row = await db.getFirst<DocumentRow>(
        'SELECT id, revision, payloadJson FROM saved_documents WHERE id = ?', [id], options.signal,
      )
      cancelled(options.signal)
      return row ? decode(row) : undefined
    },
    async create(draft, recovery) {
      // Validate and detach before the first await; callers cannot mutate a pending save.
      const value = parseDocumentDraft(draft)
      const time = now()
      const document = parseSavedDocument({ schema: SAVED_DOCUMENT_SCHEMA, id: createId(), revision: createId(), ...value, createdAt: time, updatedAt: time })
      const db = await database()
      const recoveryRevision = await db.transaction(async (tx) => {
        const count = await tx.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM saved_documents')
        if ((count?.count ?? 0) >= SAVED_DOCUMENT_COUNT_LIMIT) throw new TypeError('The document library is full.')
        await insert(tx, document)
        return recovery ? writeRecovery(tx, recovery, null) : undefined
      })
      if (recovery && recoveryRevision) recovery.revision = recoveryRevision
      return document
    },
    async save(id, revision, edit, recovery) {
      const value = parseDocumentDraft({ title: edit.title, body: edit.body })
      const reviewContext = edit.reviewContext === undefined || edit.reviewContext === null ? edit.reviewContext : parseDocumentReviewContext(edit.reviewContext)
      const db = await database()
      const result = await db.transaction(async (tx) => {
        const row = await tx.getFirst<DocumentRow>('SELECT id, revision, payloadJson FROM saved_documents WHERE id = ?', [id])
        if (!row || row.revision !== revision) throw new DocumentConflictError()
        const previous = decode(row)
        // Restored times can reach the safe integer limit; revisions still distinguish edits.
        const document = parseSavedDocument({ ...previous, ...value,
          reviewContext: reviewContext === undefined ? previous.reviewContext : reviewContext ?? undefined,
          revision: createId(), updatedAt: Math.max(now(), Math.min(Number.MAX_SAFE_INTEGER, previous.updatedAt + 1)) })
        const result = await tx.run('UPDATE saved_documents SET revision = ?, title = ?, updatedAt = ?, payloadJson = ? WHERE id = ? AND revision = ?',
          [document.revision, document.title, document.updatedAt, JSON.stringify(document), id, revision])
        if (result.changes !== 1) throw new DocumentConflictError()
        return { document, recoveryRevision: recovery ? await writeRecovery(tx, recovery, null) : undefined }
      })
      if (recovery && result.recoveryRevision) recovery.revision = result.recoveryRevision
      return result.document
    },
    async remove(id, revision, recovery) {
      const db = await database()
      const recoveryRevision = await db.transaction(async tx => {
        const result = await tx.run('DELETE FROM saved_documents WHERE id = ? AND revision = ?', [id, revision])
        if (result.changes !== 1) throw new DocumentConflictError()
        return recovery ? writeRecovery(tx, recovery, null) : undefined
      })
      if (recovery && recoveryRevision) recovery.revision = recoveryRevision
    },
    async loadSnapshot(options = {}) {
      cancelled(options.signal)
      const db = await database()
      cancelled(options.signal)
      const documents = await readSnapshot(db, options.signal)
      cancelled(options.signal)
      return documents
    },
    async replaceSnapshot(documents, expected, options = {}) {
      const replacement = parseSavedDocuments(documents)
      const allowed = expected.map((snapshot) => JSON.stringify(parseSavedDocuments(snapshot)))
      cancelled(options.signal)
      const db = await database()
      cancelled(options.signal)
      await db.transaction(async (tx) => {
        cancelled(options.signal)
        const current = JSON.stringify(await readSnapshot(tx))
        if (!allowed.includes(current)) throw new DocumentConflictError()
        if (current === JSON.stringify(replacement)) return
        await tx.run('DELETE FROM saved_documents')
        for (const document of replacement) {
          cancelled(options.signal)
          await insert(tx, document)
        }
        cancelled(options.signal)
      })
    },
    async clear() {
      const db = await database()
      await db.transaction(async tx => {
        await tx.run('UPDATE document_editor_recovery_generation SET generation = ? WHERE singleton = 1', [createId()])
        await tx.run('DELETE FROM document_editor_recovery')
        await tx.run('DELETE FROM saved_documents')
      })
      pageExit?.clear()
    },
  }
}

async function readSnapshot(db: Pick<SqliteDatabase, 'getAll'>, signal?: AbortSignal): Promise<SavedDocument[]> {
  const rows = await db.getAll<DocumentRow>('SELECT id, revision, payloadJson FROM saved_documents ORDER BY id', [], signal)
  cancelled(signal)
  return parseSavedDocuments(rows.map(decode))
}

function decode(row: DocumentRow): SavedDocument {
  const document = parseSavedDocument(JSON.parse(row.payloadJson))
  if (document.id !== row.id || document.revision !== row.revision) throw new TypeError('Inconsistent saved document record.')
  return document
}

async function insert(tx: SqliteExecutor, document: SavedDocument): Promise<void> {
  await tx.run('INSERT INTO saved_documents (id, revision, title, createdAt, updatedAt, payloadJson) VALUES (?, ?, ?, ?, ?, ?)',
    [document.id, document.revision, document.title, document.createdAt, document.updatedAt, JSON.stringify(document)])
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error('Document operation cancelled.')
    error.name = 'AbortError'
    throw error
  }
}

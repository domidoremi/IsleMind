import { systemClock, type Clock } from '@/core'
import {
  applySqliteMigrations,
  type SqliteDatabase,
  type SqliteDatabaseProvider,
  type SqliteExecutor,
  type SqliteValue,
} from '@/platform/storage'
import * as v from 'valibot'
import { KnowledgeRepositoryConflictError } from '../contracts'
import type {
  KnowledgeChunkRecord,
  KnowledgeDocumentRepository,
  KnowledgeRepositoryOperationOptions,
} from '../contracts'
import { createLocalKnowledgeEmbedding, tokenizeKnowledgeText } from '../domain/localVectorIndex'
import type { KnowledgeScope } from '../domain/knowledgeScope'
import { knowledgeReadinessTrigger, sqliteKnowledgeScope } from './sqliteKnowledgeScope'
import { assertKnowledgeChunkSourcesUnchanged, snapshotKnowledgeChunk } from '../domain/knowledgeMutationGuard'

const MIGRATION_SCOPE = 'knowledge-colbert-index'
const MIGRATION_VERSION = 3
const MODEL_ID = 'local-token-hash-v1'
const MAX_INDEX_TOKENS = 48
const MAX_QUERY_TOKENS = 24
const MAX_QUERY_LENGTH = 16_384
const MAX_LIMIT = 24

const matchedChunkRowSchema = v.object({
  chunkId: v.string(),
  matched: v.number(),
})

const searchHitRowSchema = v.object({
  id: v.string(),
  documentId: v.string(),
  title: v.string(),
  content: v.string(),
  ordinal: v.number(),
  chunkIndex: v.nullish(v.number()),
  createdAt: v.number(),
  sourceUri: v.nullish(v.string()),
  rawPath: v.nullish(v.string()),
})

export interface KnowledgeColbertSearchInput extends KnowledgeRepositoryOperationOptions {
  query: string
  limit: number
  knowledgeScope?: KnowledgeScope
}

export interface KnowledgeColbertSearchHit {
  id: string
  chunkId: string
  documentId: string
  type: 'knowledge'
  title: string
  content: string
  excerpt: string
  ordinal: number
  chunkIndex?: number
  createdAt: number
  sourceUri?: string
  rawPath?: string
  score: number
  similarityScore: number
  retrievalMode: 'hybrid'
  retrievalStage: 'colbert-lite'
  sourceReason: 'colbert-token-maxsim'
}

export interface KnowledgeColbertSynchronizationResult {
  documentCount: number
  chunkCount: number
  tokenCount: number
}

export interface KnowledgeColbertIndex {
  prepareDocumentDeletion(options?: KnowledgeRepositoryOperationOptions): Promise<void>
  synchronize(
    chunks: readonly KnowledgeChunkRecord[],
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<KnowledgeColbertSynchronizationResult>
  search(input: KnowledgeColbertSearchInput): Promise<readonly KnowledgeColbertSearchHit[]>
  deleteDocument(
    documentId: string,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<void>
  clear(options?: KnowledgeRepositoryOperationOptions): Promise<void>
}

export interface SqliteKnowledgeColbertIndexDependencies {
  repository: KnowledgeDocumentRepository
  clock?: Clock
}

export class KnowledgeColbertIndexDataError extends Error {
  constructor(message = 'Persisted ColBERT index data is invalid.') {
    super(message)
    this.name = 'KnowledgeColbertIndexDataError'
  }
}

export class KnowledgeColbertIndexCancelledError extends Error {
  constructor() {
    super('Knowledge ColBERT index operation was cancelled.')
    this.name = 'KnowledgeColbertIndexCancelledError'
  }
}

/** Owns the deterministic token-level index while preserving its legacy table format. */
export function createSqliteKnowledgeColbertIndex(
  databaseProvider: SqliteDatabaseProvider,
  dependencies: SqliteKnowledgeColbertIndexDependencies,
): KnowledgeColbertIndex {
  const clock = dependencies.clock ?? systemClock
  let initialized: Promise<SqliteDatabase> | undefined

  async function database(signal?: AbortSignal): Promise<SqliteDatabase> {
    throwIfAborted(signal)
    const pending: Promise<SqliteDatabase> = initialized ??= (async () => {
      await dependencies.repository.listDocuments()
      const value = await databaseProvider.get()
      await applySqliteMigrations(value, [{
        scope: MIGRATION_SCOPE,
        version: 1,
        name: 'target-colbert-lite-index',
        async up(transaction) {
          await transaction.exec(`
            CREATE TABLE IF NOT EXISTS colbert_embeddings (
              id TEXT PRIMARY KEY NOT NULL,
              chunkId TEXT NOT NULL,
              tokenIndex INTEGER NOT NULL,
              token TEXT NOT NULL,
              embeddingJson TEXT NOT NULL,
              model TEXT,
              updatedAt INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_colbert_embeddings_token
              ON colbert_embeddings(token);
            CREATE INDEX IF NOT EXISTS idx_colbert_embeddings_chunk
              ON colbert_embeddings(chunkId);
            CREATE TABLE IF NOT EXISTS indexing_jobs (
              id TEXT PRIMARY KEY NOT NULL,
              documentId TEXT,
              kind TEXT NOT NULL,
              status TEXT NOT NULL,
              progress REAL,
              error TEXT,
              createdAt INTEGER NOT NULL,
              updatedAt INTEGER NOT NULL
            );
          `)
        },
      }, {
        scope: MIGRATION_SCOPE,
        version: 2,
        name: 'source-bound-colbert-index',
        async up(transaction) {
          await transaction.exec(`
            CREATE TABLE knowledge_colbert_index_state (
              id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
              revision TEXT NOT NULL
            );
            INSERT INTO knowledge_colbert_index_state (id, revision) VALUES (1, lower(hex(randomblob(16))));
            CREATE TABLE knowledge_colbert_document_state (
              documentId TEXT PRIMARY KEY NOT NULL,
              sourceRevision TEXT NOT NULL,
              rebuildRequired INTEGER NOT NULL DEFAULT 0 CHECK (rebuildRequired IN (0, 1))
            );
            INSERT INTO knowledge_colbert_document_state (documentId, sourceRevision, rebuildRequired)
              SELECT document.id, lower(hex(randomblob(16))),
                CASE WHEN EXISTS (SELECT 1 FROM colbert_embeddings AS token
                  JOIN knowledge_chunks AS chunk ON chunk.id = token.chunkId WHERE chunk.documentId = document.id)
                  OR EXISTS (SELECT 1 FROM indexing_jobs WHERE documentId = document.id AND kind = 'colbert-lite' AND status = 'done')
                  THEN 1 ELSE 0 END
              FROM knowledge_documents AS document;
            DELETE FROM colbert_embeddings;
            DELETE FROM indexing_jobs WHERE kind = 'colbert-lite';
          `)
          const chunkSourceColumns = `id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd,
            semanticBoundary, headingPathJson, entitiesJson, relationsJson, parentChunkId, qualityScore,
            embeddingModelId, rerankSignalsJson, createdAt, retrievalRevision`
          for (const [name, event, table, documentIds, chunkIds] of [
            ['chunk_insert', 'INSERT', 'knowledge_chunks', 'NEW.documentId', 'NEW.id'],
            ['chunk_delete', 'DELETE', 'knowledge_chunks', 'OLD.documentId', 'OLD.id'],
            ['chunk_update', `UPDATE OF ${chunkSourceColumns}`, 'knowledge_chunks', 'OLD.documentId, NEW.documentId', 'OLD.id, NEW.id'],
            ['document_insert', 'INSERT', 'knowledge_documents', 'NEW.id', 'NULL'],
            ['document_delete', 'DELETE', 'knowledge_documents', 'OLD.id', 'NULL'],
            ['document_update', 'UPDATE OF id, title, sourceUri, rawPath, contentHash', 'knowledge_documents', 'OLD.id, NEW.id', 'NULL'],
          ]) {
            await transaction.exec(`
              CREATE TRIGGER knowledge_colbert_${name} AFTER ${event} ON ${table} BEGIN
                UPDATE knowledge_colbert_index_state SET revision = lower(hex(randomblob(16))) WHERE id = 1;
                INSERT INTO knowledge_colbert_document_state (documentId, sourceRevision)
                  SELECT id, lower(hex(randomblob(16))) FROM knowledge_documents WHERE id IN (${documentIds})
                    AND NOT EXISTS (SELECT 1 FROM knowledge_colbert_document_state WHERE documentId = knowledge_documents.id);
                UPDATE knowledge_colbert_document_state SET sourceRevision = lower(hex(randomblob(16)))
                  WHERE documentId IN (${documentIds});
                DELETE FROM knowledge_colbert_document_state WHERE documentId IN (${documentIds}) AND NOT EXISTS (
                  SELECT 1 FROM knowledge_documents WHERE knowledge_documents.id = knowledge_colbert_document_state.documentId
                );
                DELETE FROM colbert_embeddings WHERE chunkId IN (${chunkIds})
                  OR chunkId IN (SELECT id FROM knowledge_chunks WHERE documentId IN (${documentIds}));
                DELETE FROM indexing_jobs WHERE documentId IN (${documentIds}) AND kind = 'colbert-lite';
              END;
            `)
          }
        },
      }, {
        scope: MIGRATION_SCOPE,
        version: MIGRATION_VERSION,
        name: 'track-colbert-document-readiness',
        async up(transaction) {
          await transaction.exec(knowledgeReadinessTrigger('knowledge_colbert_index_state'))
        },
      }])
      const legacyDocuments = await value.getAll<{ documentId: string }>(
        'SELECT documentId FROM knowledge_colbert_document_state WHERE rebuildRequired = 1 ORDER BY documentId',
      )
      for (const { documentId } of legacyDocuments) {
        const chunks = await dependencies.repository.listChunks(documentId)
        await synchronizeDocument(value, documentId, chunks.map(snapshotKnowledgeChunk), undefined, true)
      }
      return value
    })().catch((error: unknown) => {
      if (initialized === pending) initialized = undefined
      throw error
    })
    try {
      const value = await (signal ? raceWithAbort(pending, signal) : pending)
      throwIfAborted(signal)
      return value
    } catch (error) {
      throwCancellationIfAborted(signal)
      throw error
    }
  }

  async function synchronize(
    chunks: readonly KnowledgeChunkRecord[],
    options: KnowledgeRepositoryOperationOptions = {},
  ): Promise<KnowledgeColbertSynchronizationResult> {
    throwIfAborted(options.signal)
    const sourceChunks = chunks.map(snapshotKnowledgeChunk)
    const byDocument = validateAndGroupChunks(sourceChunks)
    if (!byDocument.size) return { documentCount: 0, chunkCount: 0, tokenCount: 0 }
    const value = await database(options.signal)
    let tokenCount = 0

    for (const [documentId, documentChunks] of byDocument) {
      throwIfAborted(options.signal)
      tokenCount += await synchronizeDocument(value, documentId, documentChunks, options.signal)
    }
    return { documentCount: byDocument.size, chunkCount: sourceChunks.length, tokenCount }
  }

  async function synchronizeDocument(
    value: SqliteDatabase, documentId: string, chunks: readonly KnowledgeChunkRecord[],
    signal?: AbortSignal, restoringLegacy = false,
  ): Promise<number> {
    const initialState = await readDocumentState(value, documentId, signal)
    if (restoringLegacy && !initialState?.rebuildRequired) return 0
    if (!initialState) throw new KnowledgeRepositoryConflictError()
    const current = await dependencies.repository.listChunks(documentId, { signal })
    assertKnowledgeChunkSourcesUnchanged(current, chunks)
    const now = normalizeTimestamp(clock.now())
    const count = await value.transaction(async (transaction) => {
      const state = await readDocumentState(transaction, documentId, signal)
      if (restoringLegacy && !state?.rebuildRequired) return 0
      if (initialState.sourceRevision !== state?.sourceRevision) throw new KnowledgeRepositoryConflictError()
      await advanceIndexRevision(transaction, signal)
      await writeJob(transaction, documentId, 'running', 0, now, signal)
      await run(
        transaction,
        'DELETE FROM colbert_embeddings WHERE chunkId IN (SELECT id FROM knowledge_chunks WHERE documentId = ?)',
        [documentId],
        signal,
      )
      let tokenCount = 0
      for (const chunk of chunks) {
        throwIfAborted(signal)
        const tokens = uniqueTokens(chunk.content, MAX_INDEX_TOKENS)
        tokenCount += tokens.length
        for (const [tokenIndex, token] of tokens.entries()) {
          await run(
            transaction,
            `INSERT OR REPLACE INTO colbert_embeddings
              (id, chunkId, tokenIndex, token, embeddingJson, model, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              `colbert-${chunk.id}-${tokenIndex}`,
              chunk.id,
              tokenIndex,
              token,
              JSON.stringify(createLocalKnowledgeEmbedding(token)),
              MODEL_ID,
              now,
            ],
            signal,
          )
        }
      }
      await writeJob(transaction, documentId, 'done', 1, now, signal)
      await run(transaction, 'UPDATE knowledge_colbert_document_state SET rebuildRequired = 0 WHERE documentId = ?', [documentId], signal)
      return tokenCount
    })
    throwIfAborted(signal)
    return count
  }

  async function search(input: KnowledgeColbertSearchInput): Promise<readonly KnowledgeColbertSearchHit[]> {
    const query = normalizeQuery(input.query)
    const limit = normalizeLimit(input.limit)
    const tokens = uniqueTokens(query, MAX_QUERY_TOKENS)
    if (!tokens.length) return []
    const scope = sqliteKnowledgeScope(input.knowledgeScope)
    const value = await database(input.signal)
    const revision = await readIndexRevision(value, input.signal)
    const placeholders = tokens.map(() => '?').join(',')
    const candidateRows = await getAll(
      value,
      `SELECT chunkId, COUNT(DISTINCT token) AS matched
       FROM colbert_embeddings
       JOIN knowledge_chunks AS c ON c.id = colbert_embeddings.chunkId
       JOIN knowledge_documents AS d ON d.id = c.documentId
       WHERE token IN (${placeholders}) AND ${scope.sql}
       GROUP BY chunkId
       ORDER BY matched DESC
       LIMIT ?`,
      [...tokens, ...scope.parameters, Math.max(limit * 6, 24)],
      input.signal,
    )
    const matches = candidateRows.map(normalizeMatchedChunkRow)
    if (!matches.length) return []

    const chunkIds = matches.map((row) => row.chunkId)
    const chunkPlaceholders = chunkIds.map(() => '?').join(',')
    const hitRows = await getAll(
      value,
      `SELECT c.id, c.documentId, c.title, c.content, c.ordinal, c.chunkIndex, c.createdAt,
              d.sourceUri, d.rawPath
       FROM knowledge_chunks AS c
       LEFT JOIN knowledge_documents AS d ON d.id = c.documentId
       WHERE c.id IN (${chunkPlaceholders}) AND ${scope.sql}`,
      [...chunkIds, ...scope.parameters],
      input.signal,
    )
    const matchedByChunkId = new Map(matches.map((row) => [row.chunkId, row.matched] as const))
    const results = hitRows
      .map((row) => normalizeSearchHit(row, matchedByChunkId, tokens.length))
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
    return value.transaction(async transaction => revision === await readIndexRevision(transaction, input.signal) ? results : [])
  }

  async function deleteDocument(
    documentId: string,
    options: KnowledgeRepositoryOperationOptions = {},
  ): Promise<void> {
    const id = normalizeIdentifier(documentId, 'document id')
    const value = await database(options.signal)
    await value.transaction(async (transaction) => {
      await advanceIndexRevision(transaction, options.signal)
      await run(transaction, `UPDATE knowledge_colbert_document_state
        SET sourceRevision = lower(hex(randomblob(16))), rebuildRequired = 0 WHERE documentId = ?`, [id], options.signal)
      await run(
        transaction,
        'DELETE FROM colbert_embeddings WHERE chunkId IN (SELECT id FROM knowledge_chunks WHERE documentId = ?)',
        [id],
        options.signal,
      )
      await run(
        transaction,
        "DELETE FROM indexing_jobs WHERE documentId = ? AND kind = 'colbert-lite'",
        [id],
        options.signal,
      )
    })
    throwIfAborted(options.signal)
  }

  async function clear(options: KnowledgeRepositoryOperationOptions = {}): Promise<void> {
    const value = await database(options.signal)
    await value.transaction(async (transaction) => {
      await advanceIndexRevision(transaction, options.signal)
      await run(transaction, `UPDATE knowledge_colbert_document_state
        SET sourceRevision = lower(hex(randomblob(16))), rebuildRequired = 0`, [], options.signal)
      await run(transaction, 'DELETE FROM colbert_embeddings', [], options.signal)
      await run(transaction, "DELETE FROM indexing_jobs WHERE kind = 'colbert-lite'", [], options.signal)
    })
    throwIfAborted(options.signal)
  }

  async function prepareDocumentDeletion({ signal }: KnowledgeRepositoryOperationOptions = {}): Promise<void> {
    const value = await database(signal)
    const row = await value.getFirst<{ count: number }>(
      `SELECT count(*) AS count FROM sqlite_master WHERE type = 'trigger' AND (
        (name = 'knowledge_colbert_chunk_delete' AND tbl_name = 'knowledge_chunks') OR
        (name = 'knowledge_colbert_document_delete' AND tbl_name = 'knowledge_documents'))`,
    )
    throwIfAborted(signal)
    if (row?.count !== 2) throw new KnowledgeColbertIndexDataError('Missing colbert index deletion triggers.')
  }

  return { prepareDocumentDeletion, synchronize, search, deleteDocument, clear }
}

async function readIndexRevision(database: SqliteExecutor, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  const row = await database.getFirst<{ revision: string }>('SELECT revision FROM knowledge_colbert_index_state WHERE id = 1')
  throwIfAborted(signal)
  if (typeof row?.revision !== 'string' || !row.revision) throw new KnowledgeColbertIndexDataError()
  return row.revision
}

async function readDocumentState(
  database: SqliteExecutor, documentId: string, signal?: AbortSignal,
): Promise<{ sourceRevision: string; rebuildRequired: number } | undefined> {
  throwIfAborted(signal)
  const row = await database.getFirst<{ sourceRevision: string; rebuildRequired: number }>(
    'SELECT sourceRevision, rebuildRequired FROM knowledge_colbert_document_state WHERE documentId = ?', [documentId],
  )
  throwIfAborted(signal)
  if (!row) return undefined
  if (typeof row.sourceRevision !== 'string' || !row.sourceRevision
    || (row.rebuildRequired !== 0 && row.rebuildRequired !== 1)) throw new KnowledgeColbertIndexDataError()
  return row
}

async function advanceIndexRevision(database: SqliteExecutor, signal?: AbortSignal): Promise<void> {
  await run(database, 'UPDATE knowledge_colbert_index_state SET revision = lower(hex(randomblob(16))) WHERE id = 1', [], signal)
}

function validateAndGroupChunks(
  chunks: readonly KnowledgeChunkRecord[],
): Map<string, KnowledgeChunkRecord[]> {
  const byDocument = new Map<string, KnowledgeChunkRecord[]>()
  for (const chunk of chunks) {
    const id = normalizeIdentifier(chunk.id, 'chunk id')
    const documentId = normalizeIdentifier(chunk.documentId, 'document id')
    if (typeof chunk.content !== 'string') {
      throw new KnowledgeColbertIndexDataError(`Chunk ${id} content must be a string.`)
    }
    const current = byDocument.get(documentId) ?? []
    current.push(chunk)
    byDocument.set(documentId, current)
  }
  return byDocument
}

function normalizeMatchedChunkRow(row: Record<string, unknown>): { chunkId: string; matched: number } {
  const result = v.safeParse(matchedChunkRowSchema, row)
  if (!result.success) throw new KnowledgeColbertIndexDataError()
  return {
    chunkId: normalizeIdentifier(result.output.chunkId, 'persisted chunk id'),
    matched: normalizeNonNegativeInteger(result.output.matched, 'persisted match count'),
  }
}

function normalizeSearchHit(
  row: Record<string, unknown>,
  matchedByChunkId: ReadonlyMap<string, number>,
  queryTokenCount: number,
): KnowledgeColbertSearchHit {
  const result = v.safeParse(searchHitRowSchema, row)
  if (!result.success) throw new KnowledgeColbertIndexDataError()
  const value = result.output
  const id = normalizeIdentifier(value.id, 'persisted chunk id')
  const score = Math.min(1, (matchedByChunkId.get(id) ?? 0) / Math.max(1, queryTokenCount))
  return {
    id,
    chunkId: id,
    documentId: normalizeIdentifier(value.documentId, 'persisted document id'),
    type: 'knowledge',
    title: value.title,
    content: value.content,
    excerpt: value.content.slice(0, 180),
    ordinal: normalizeNonNegativeInteger(value.ordinal, 'persisted chunk ordinal'),
    ...(value.chunkIndex == null ? {} : { chunkIndex: normalizeNonNegativeInteger(value.chunkIndex, 'persisted chunk index') }),
    createdAt: normalizeTimestamp(value.createdAt),
    ...(value.sourceUri != null
      ? { sourceUri: value.sourceUri }
      : value.rawPath != null
        ? { sourceUri: value.rawPath }
        : {}),
    ...(value.rawPath == null ? {} : { rawPath: value.rawPath }),
    score,
    similarityScore: score,
    retrievalMode: 'hybrid',
    retrievalStage: 'colbert-lite',
    sourceReason: 'colbert-token-maxsim',
  }
}

async function writeJob(
  database: SqliteExecutor,
  documentId: string,
  status: 'running' | 'done',
  progress: 0 | 1,
  now: number,
  signal?: AbortSignal,
): Promise<void> {
  const id = `index-colbert-lite-${documentId}`
  await run(
    database,
    `INSERT OR REPLACE INTO indexing_jobs
      (id, documentId, kind, status, progress, error, createdAt, updatedAt)
     VALUES (?, ?, 'colbert-lite', ?, ?, NULL,
       COALESCE((SELECT createdAt FROM indexing_jobs WHERE id = ?), ?), ?)`,
    [id, documentId, status, progress, id, now, now],
    signal,
  )
}

function uniqueTokens(text: string, limit: number): string[] {
  return Array.from(new Set(tokenizeKnowledgeText(text))).slice(0, limit)
}

function normalizeQuery(query: string): string {
  if (typeof query !== 'string') throw new KnowledgeColbertIndexDataError('ColBERT query must be a string.')
  const value = query.trim()
  if (value.length > MAX_QUERY_LENGTH) {
    throw new KnowledgeColbertIndexDataError(`ColBERT query exceeds ${MAX_QUERY_LENGTH} characters.`)
  }
  return value
}

function normalizeLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new KnowledgeColbertIndexDataError('ColBERT search limit must be a positive integer.')
  }
  return Math.min(limit, MAX_LIMIT)
}

function normalizeIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KnowledgeColbertIndexDataError(`The ${label} must be a non-empty string.`)
  }
  return value
}

function normalizeNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new KnowledgeColbertIndexDataError(`The ${label} must be a non-negative integer.`)
  }
  return value
}

function normalizeTimestamp(value: number): number {
  return normalizeNonNegativeInteger(value, 'ColBERT index timestamp')
}

async function run(
  database: SqliteExecutor,
  source: string,
  parameters: readonly SqliteValue[],
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal)
  await database.run(source, parameters)
  throwIfAborted(signal)
}

async function getAll(
  database: SqliteExecutor,
  source: string,
  parameters: readonly SqliteValue[],
  signal?: AbortSignal,
): Promise<readonly Record<string, unknown>[]> {
  throwIfAborted(signal)
  const rows = await database.getAll<Record<string, unknown>>(source, parameters)
  throwIfAborted(signal)
  return rows
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(new KnowledgeColbertIndexCancelledError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { cleanup(); resolve(value) },
      error => { cleanup(); reject(error) },
    )
    if (signal.aborted) onAbort()
  })
}

function throwCancellationIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new KnowledgeColbertIndexCancelledError()
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new KnowledgeColbertIndexCancelledError()
}

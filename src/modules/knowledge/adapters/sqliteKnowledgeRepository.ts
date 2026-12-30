import { systemClock, type Clock, type IdGenerator } from '@/core'
import {
  applySqliteMigrations,
  type SqliteDatabaseProvider,
  type SqliteExecutor,
  type SqliteValue,
} from '@/platform/storage'
import * as v from 'valibot'
import type { KnowledgeImportMergeBase, KnowledgeRestoreRevisionOptions } from '../application/portableKnowledgeSnapshot'
import { sqliteKnowledgeScope } from './sqliteKnowledgeScope'
import { isSelfTestDocument } from '../domain/knowledgeScope'
import { KNOWLEDGE_MEMORY_TEXT_MAX_LENGTH, memoryCorrectionPreview, memoryCorrectionText } from '../domain/memoryTextCorrection'
import {
  assertKnowledgeDocumentUnchanged,
  assertKnowledgeChunkSourcesUnchanged,
  assertKnowledgeMemoryUnchanged,
  knowledgeFtsSourceMatches,
  knowledgeMemoryLogicalKey,
  snapshotKnowledgeMutationOptions,
} from '../domain/knowledgeMutationGuard'
import {
  KnowledgeRepositoryConflictError,
  KnowledgeSnapshotConflictError,
  LOCAL_USER_MEMORY_SCOPE_ID,
  KNOWLEDGE_CHUNK_METADATA_ITEM_MAX_LENGTH,
  KNOWLEDGE_CHUNK_RECORD_SCHEMA,
  KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH,
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  KNOWLEDGE_MEMORY_RECORD_SCHEMA,
  type KnowledgeChunkHitReference,
  type KnowledgeChunkRecord,
  type KnowledgeContextHits,
  type KnowledgeDocumentRecord,
  type KnowledgeDocumentMutationOptions,
  type KnowledgeDocumentClearOptions,
  type KnowledgeDocumentSaveOptions,
  type KnowledgeDocumentStatus,
  type KnowledgeDocumentStatusMutationOptions,
  type KnowledgeEmbeddingProvider,
  type KnowledgeFtsSearchHit,
  type KnowledgeFtsSearchInput,
  type KnowledgeMemoryListInput,
  type KnowledgeMemoryMutationOptions,
  type KnowledgeMemorySaveOptions,
  type KnowledgeMemoryTextMutationOptions,
  type KnowledgeMemoryClearOptions,
  type KnowledgeMemoryRecord,
  type KnowledgeMemoryScope,
  type KnowledgeMemorySearchHit,
  type KnowledgeMemorySearchInput,
  type KnowledgeMemorySensitivity,
  type KnowledgeMemorySourceKind,
  type KnowledgeMemoryScopeKind,
  type KnowledgeMemoryStatus,
  type KnowledgeMemoryWrite,
  type KnowledgeRepository,
  type KnowledgeRepositoryOperationOptions,
  type KnowledgeRepositorySnapshot,
  type KnowledgeSnapshotReplacementOptions,
  type KnowledgeLocalSource,
  type KnowledgeLocalSourceReference,
  type PendingMemoryCandidate,
} from '../contracts'

const MIGRATION_SCOPE = 'knowledge'
const MIGRATION_VERSION = 3
const MAX_MEMORY_CONTENT_LENGTH = KNOWLEDGE_MEMORY_TEXT_MAX_LENGTH
const MAX_MEMORY_FACT_FIELD_LENGTH = 512
const MAX_MEMORY_SOURCE_MESSAGE_IDS = 64
const MAX_DOCUMENT_TITLE_LENGTH = 512
const MAX_DOCUMENT_SOURCE_LENGTH = 2_048
const MAX_CHUNK_CONTENT_LENGTH = 24_000
const MAX_METADATA_ITEMS = 64
const MAX_FTS_QUERY_LENGTH = 16_384
const HIT_FILTER_BATCH_SIZE = 400
const IMPORT_COMPARE_BATCH_SIZE = 128

const DOCUMENT_SELECT_COLUMNS = `id, title, mimeType, size, chunkCount, status, error, sourceUri, rawPath, contentHash, createdAt, updatedAt`
const MEMORY_SELECT_COLUMNS = `id, content, status, scopeKind, scopeId, subject, factKey, factValue,
  sensitivity, sourceMessageIdsJson, validFrom, validUntil, supersedesId, conflictWithId,
  conversationId, sourceKind, sourceDetail, confidence, lastHitAt, lastConfirmedAt, createdAt, updatedAt`
const MEMORY_SEARCH_SELECT_COLUMNS = `memory.id, memory.content, memory.status, memory.scopeKind,
  memory.scopeId, memory.subject, memory.factKey, memory.factValue, memory.sensitivity,
  memory.sourceMessageIdsJson, memory.validFrom, memory.validUntil, memory.supersedesId,
  memory.conflictWithId, memory.conversationId, memory.sourceKind, memory.sourceDetail,
  memory.confidence, memory.lastHitAt, memory.lastConfirmedAt, memory.createdAt, memory.updatedAt,
  memory.retrievalRevision`

const memoryRowSchema = v.object({
  id: v.string(),
  content: v.string(),
  status: v.string(),
  scopeKind: v.nullish(v.string()),
  scopeId: v.nullish(v.string()),
  subject: v.nullish(v.string()),
  factKey: v.nullish(v.string()),
  factValue: v.nullish(v.string()),
  sensitivity: v.nullish(v.string()),
  sourceMessageIdsJson: v.nullish(v.string()),
  validFrom: v.nullish(v.number()),
  validUntil: v.nullish(v.number()),
  supersedesId: v.nullish(v.string()),
  conflictWithId: v.nullish(v.string()),
  conversationId: v.nullish(v.string()),
  sourceKind: v.nullish(v.string()),
  sourceDetail: v.nullish(v.string()),
  confidence: v.nullish(v.number()),
  lastHitAt: v.nullish(v.number()),
  lastConfirmedAt: v.nullish(v.number()),
  createdAt: v.number(),
  updatedAt: v.number(),
})

const memorySearchRowSchema = v.object({
  ...memoryRowSchema.entries,
  score: v.number(),
  retrievalRevision: v.string(),
})

const documentRowSchema = v.object({
  id: v.string(),
  title: v.string(),
  mimeType: v.string(),
  size: v.number(),
  chunkCount: v.number(),
  status: v.string(),
  error: v.nullish(v.string()),
  sourceUri: v.nullish(v.string()),
  rawPath: v.nullish(v.string()),
  contentHash: v.nullish(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
})

const chunkRowSchema = v.object({
  id: v.string(),
  documentId: v.string(),
  title: v.string(),
  content: v.string(),
  ordinal: v.number(),
  chunkIndex: v.nullish(v.number()),
  sentenceStart: v.nullish(v.number()),
  sentenceEnd: v.nullish(v.number()),
  semanticBoundary: v.nullish(v.string()),
  headingPathJson: v.nullish(v.string()),
  entitiesJson: v.nullish(v.string()),
  relationsJson: v.nullish(v.string()),
  summaryNodeId: v.nullish(v.string()),
  parentChunkId: v.nullish(v.string()),
  qualityScore: v.nullish(v.number()),
  embeddingModelId: v.nullish(v.string()),
  rerankSignalsJson: v.nullish(v.string()),
  embeddingProvider: v.nullish(v.string()),
  lastHitAt: v.nullish(v.number()),
  createdAt: v.number(),
})

const ftsSearchRowSchema = v.object({
  id: v.string(),
  retrievalRevision: v.string(),
  documentId: v.string(),
  title: v.string(),
  content: v.string(),
  ordinal: v.number(),
  chunkIndex: v.nullish(v.number()),
  sourceUri: v.nullish(v.string()),
  rawPath: v.nullish(v.string()),
  score: v.number(),
})

interface ColumnRow {
  name: string
}

type SqliteKnowledgeSearchMode = 'fts5' | 'plain'

type MemoryHitRevision = Pick<KnowledgeMemoryRecord, 'id' | 'validFrom' | 'validUntil'> & { retrievalRevision: string }

interface SqliteCompileOptionRow {
  enabled?: unknown
}

export interface SqliteKnowledgeRepositoryOptions {
  clock?: Clock
  ids?: IdGenerator
}

export class KnowledgeRepositoryDataError extends Error {
  constructor(message = 'A persisted knowledge record is invalid.') {
    super(message)
    this.name = 'KnowledgeRepositoryDataError'
  }
}

export class KnowledgeImportOwnershipError extends KnowledgeRepositoryDataError {
  constructor(record: 'memory' | 'chunk') {
    super(record === 'memory' ? 'A memory import ID conflicts with a different scope.' : 'A chunk import ID belongs to another document.')
    this.name = 'KnowledgeImportOwnershipError'
  }
}

export class KnowledgeRepositoryCancelledError extends Error {
  constructor() {
    super('The knowledge repository operation was cancelled.')
    this.name = 'KnowledgeRepositoryCancelledError'
  }
}

/**
 * Migration adapter for the existing local context database. It owns typed
 * records and validation while a later knowledge-index port replaces the
 * remaining legacy hybrid-index synchronization.
 */
export function createSqliteKnowledgeRepository(
  databaseProvider: SqliteDatabaseProvider,
  options: SqliteKnowledgeRepositoryOptions = {},
): KnowledgeRepository & {
  loadRestoreRevision(operation?: KnowledgeRestoreRevisionOptions): Promise<string>
} {
  const clock = options.clock ?? systemClock
  const ids = options.ids ?? createSystemIdGenerator(clock)
  let initialized: Promise<void> | undefined
  let searchMode: SqliteKnowledgeSearchMode = 'fts5'
  // Keep the storage revision and validity bound to the returned object, out of the public record.
  const memoryHitRevisions = new WeakMap<KnowledgeMemorySearchHit, MemoryHitRevision>()

  async function database(signal?: AbortSignal) {
    throwIfAborted(signal)
    const value = await databaseProvider.get()
    throwIfAborted(signal)
    initialized ??= (async () => {
      searchMode = await resolveSqliteKnowledgeSearchMode(value)
      await applySqliteMigrations(value, [])
      const legacyMarker = await value.getFirst<{ name: string }>(
        'SELECT name FROM platform_schema_migrations WHERE scope = ? AND version = ?',
        [MIGRATION_SCOPE, MIGRATION_VERSION],
      )
      // The old replay adapter could claim knowledge/v3 first. Repair only
      // that known collision, before v4 needs the base tables, and retain the
      // historical marker. Re-running v3 on healthy databases would rewrite
      // current memory scopes with the legacy conversion policy.
      const recordsScope = legacyMarker?.name === 'knowledge-rag-replay-snapshots'
        ? 'knowledge-records-repair'
        : MIGRATION_SCOPE
      await applySqliteMigrations(value, [
        {
          scope: recordsScope,
          version: MIGRATION_VERSION,
          name: 'structured-memory-facts-and-scoped-retrieval',
          async up(transaction) {
            await transaction.exec(`
              CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY NOT NULL,
                content TEXT NOT NULL,
                status TEXT NOT NULL,
                scopeKind TEXT NOT NULL DEFAULT 'user',
                scopeId TEXT NOT NULL DEFAULT '${LOCAL_USER_MEMORY_SCOPE_ID}',
                subject TEXT,
                normalizedSubject TEXT,
                factKey TEXT,
                normalizedKey TEXT,
                factValue TEXT,
                sensitivity TEXT NOT NULL DEFAULT 'normal',
                sourceMessageIdsJson TEXT NOT NULL DEFAULT '[]',
                validFrom INTEGER,
                validUntil INTEGER,
                supersedesId TEXT,
                conflictWithId TEXT,
                conversationId TEXT,
                sourceKind TEXT,
                sourceDetail TEXT,
                confidence REAL,
                lastHitAt INTEGER,
                lastConfirmedAt INTEGER,
                createdAt INTEGER NOT NULL,
                updatedAt INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS knowledge_documents (
                id TEXT PRIMARY KEY NOT NULL,
                title TEXT NOT NULL,
                mimeType TEXT NOT NULL,
                size INTEGER NOT NULL,
                chunkCount INTEGER NOT NULL,
                status TEXT NOT NULL,
                error TEXT,
                sourceUri TEXT,
                rawPath TEXT,
                contentHash TEXT,
                createdAt INTEGER NOT NULL,
                updatedAt INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS knowledge_chunks (
                id TEXT PRIMARY KEY NOT NULL,
                documentId TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                chunkIndex INTEGER,
                sentenceStart INTEGER,
                sentenceEnd INTEGER,
                semanticBoundary TEXT,
                headingPathJson TEXT,
                entitiesJson TEXT,
                relationsJson TEXT,
                summaryNodeId TEXT,
                parentChunkId TEXT,
                qualityScore REAL,
                embeddingModelId TEXT,
                rerankSignalsJson TEXT,
                embeddingProvider TEXT,
                lastHitAt INTEGER,
                createdAt INTEGER NOT NULL
              );
            `)
            await ensureLegacyColumns(transaction)
            await ensureStructuredMemoryIntegrity(transaction)
            await ensureKnowledgeSearchTables(transaction, searchMode)
          },
        },
      ])
      await applySqliteMigrations(value, [
        {
          scope: MIGRATION_SCOPE,
          version: 4,
          name: 'multilingual-fts-projections',
          up: rebuildMultilingualSearchIndexes,
        },
        {
          scope: MIGRATION_SCOPE,
          version: 5,
          name: 'local-retrieval-revisions',
          up: installRetrievalRevisions,
        },
        {
          scope: MIGRATION_SCOPE,
          version: 6,
          name: 'knowledge-import-source-lookup',
          up: transaction => transaction.exec(`
            CREATE INDEX IF NOT EXISTS knowledge_documents_source_idx ON knowledge_documents(contentHash, title);
            CREATE INDEX IF NOT EXISTS knowledge_chunks_document_ordinal_idx ON knowledge_chunks(documentId, ordinal);
          `),
        },
      ])
    })()
    try {
      await initialized
    } catch (error) {
      initialized = undefined
      throw error
    }
    throwIfAborted(signal)
    return value
  }

  async function listMemories<const Status extends KnowledgeMemoryStatus = KnowledgeMemoryStatus>(
    input: KnowledgeMemoryListInput<Status> = {},
  ): Promise<readonly (KnowledgeMemoryRecord & { status: Status })[]> {
    const statuses = normalizeMemoryStatuses(input.statuses)
    const placeholders = statuses.map(() => '?').join(', ')
    const rows = await (await database(input.signal)).getAll<Record<string, unknown>>(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM memories WHERE status IN (${placeholders}) ORDER BY updatedAt DESC`,
      statuses,
    )
    throwIfAborted(input.signal)
    return rows.map(normalizeMemoryRow) as unknown as readonly (KnowledgeMemoryRecord & { status: Status })[]
  }

  async function saveMemory(
    input: KnowledgeMemoryWrite,
    operation: KnowledgeMemorySaveOptions = {},
  ): Promise<KnowledgeMemoryRecord> {
    let record = normalizeMemoryWrite(input, clock, ids)
    const value = await database(operation.signal)
    await value.transaction(async (transaction) => {
      if (operation.createOnly && await readMemoryById(transaction, record.id, operation.signal)) {
        throw new KnowledgeRepositoryConflictError()
      }
      record = await resolveMemoryWrite(
        transaction,
        record,
        assertTimestamp(clock.now(), 'clock timestamp'),
        operation.signal,
      )
      await writeMemoryRecord(transaction, record, operation.signal)
    })
    throwIfAborted(operation.signal)
    return record
  }

  async function updateMemoryText(
    id: string,
    text: string,
    operation: KnowledgeMemoryTextMutationOptions,
  ): Promise<KnowledgeMemoryRecord> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const memoryId = normalizeIdentifier(id, 'memory id')
    const value = await database(operation.signal)
    const corrected = await value.transaction(async transaction => {
      const current = await readMemoryById(transaction, memoryId, operation.signal)
      assertKnowledgeMemoryUnchanged(current, operation.expectedMemory)
      if (current.status === 'superseded') throw new KnowledgeRepositoryConflictError()
      const nextText = normalizeRequiredText(text, 'memory correction', MAX_MEMORY_CONTENT_LENGTH)
      if (nextText === memoryCorrectionText(current)) return current
      const now = assertTimestamp(clock.now(), 'clock timestamp')
      const record = normalizeMemoryRecord({
        ...current, content: memoryCorrectionPreview(current, nextText),
        ...(current.value === undefined ? {} : { value: nextText }),
        sourceKind: 'manual', sourceDetail: undefined, confidence: undefined, lastHitAt: undefined,
        lastConfirmedAt: current.status === 'active' ? now : undefined, updatedAt: now,
      })
      // Do not use resolveMemoryWrite: an edit must not merge a pending record
      // into a competing active fact or grant it different authority.
      await writeMemoryRecord(transaction, record, operation.signal)
      return record
    })
    throwIfAborted(operation.signal)
    return corrected
  }

  async function updateMemoryStatus(
    id: string,
    status: KnowledgeMemoryStatus,
    operation: KnowledgeMemoryMutationOptions = {},
  ): Promise<void> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const memoryId = normalizeIdentifier(id, 'memory id')
    const normalizedStatus = normalizeMemoryStatus(status)
    const value = await database(operation.signal)
    const now = assertTimestamp(clock.now(), 'clock timestamp')
    await value.transaction(async (transaction) => {
      const target = await readMemoryById(transaction, memoryId, operation.signal)
      if (operation.expectedMemory !== undefined) {
        assertKnowledgeMemoryUnchanged(target, operation.expectedMemory)
      }
      if (!target) {
        await run(transaction,
          'UPDATE memories SET status = ?, updatedAt = ? WHERE id = ?',
          [normalizedStatus, now, memoryId],
          operation.signal,
        )
        return
      }
      if (normalizedStatus !== 'active') {
        await run(transaction,
          'UPDATE memories SET status = ?, updatedAt = ? WHERE id = ?',
          [normalizedStatus, now, memoryId],
          operation.signal,
        )
        return
      }

      const active = await readActiveMemoryForLogicalKey(transaction, target, operation.signal)
      if (operation.expectedMemory !== undefined || operation.expectedActiveMemory !== undefined) {
        if (operation.expectedActiveMemory) {
          assertKnowledgeMemoryUnchanged(active, operation.expectedActiveMemory)
        } else if (active) {
          throw new KnowledgeRepositoryConflictError()
        }
      }
      if (active && active.id !== target.id) {
        await writeMemoryRecord(transaction, {
          ...active,
          status: 'superseded',
          updatedAt: now,
        }, operation.signal)
      }
      const { conflictWithId: _conflictWithId, ...confirmed } = target
      await writeMemoryRecord(transaction, {
        ...confirmed,
        status: 'active',
        ...(active && active.id !== target.id ? { supersedesId: active.id } : {}),
        lastConfirmedAt: now,
        updatedAt: now,
      }, operation.signal)
    })
  }

  async function deleteMemory(id: string, operation: KnowledgeMemoryMutationOptions = {}): Promise<void> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const memoryId = normalizeIdentifier(id, 'memory id')
    const value = await database(operation.signal)
    await value.transaction(async (transaction) => {
      if (operation.expectedMemory !== undefined) {
        assertKnowledgeMemoryUnchanged(
          await readMemoryById(transaction, memoryId, operation.signal),
          operation.expectedMemory,
        )
      }
      await run(transaction, 'DELETE FROM memory_fts WHERE id = ?', [memoryId], operation.signal)
      await run(transaction, 'DELETE FROM memories WHERE id = ?', [memoryId], operation.signal)
    })
  }

  async function clearMemories(operation: KnowledgeMemoryClearOptions = {}): Promise<void> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const value = await database(operation.signal)
    await value.transaction(async (transaction) => {
      if (operation.expectedMemories !== undefined) {
        for (const expected of operation.expectedMemories) {
          const id = normalizeIdentifier(expected.id, 'memory id')
          assertKnowledgeMemoryUnchanged(
            await readMemoryById(transaction, id, operation.signal),
            expected,
          )
        }
        for (const expected of operation.expectedMemories) {
          await run(transaction, 'DELETE FROM memory_fts WHERE id = ?', [expected.id], operation.signal)
          await run(transaction, 'DELETE FROM memories WHERE id = ?', [expected.id], operation.signal)
        }
        return
      }
      await run(transaction, 'DELETE FROM memory_fts', [], operation.signal)
      await run(transaction, 'DELETE FROM memories', [], operation.signal)
    })
  }

  async function searchMemories(
    input: KnowledgeMemorySearchInput,
  ): Promise<readonly KnowledgeMemorySearchHit[]> {
    throwIfAborted(input.signal)
    const scopes = normalizeMemoryScopes(input.scopes)
    if (!scopes.length) return []
    const query = normalizeFtsSearchQuery(input.query)
    if (!query || input.limit <= 0 || !input.statuses.length) {
      throwIfAborted(input.signal)
      return []
    }
    const limit = assertPositiveInteger(input.limit, 'memory search limit')
    const statuses = Array.from(new Set(input.statuses.map(normalizeMemoryStatus)))
    const placeholders = statuses.map(() => '?').join(', ')
    const scopeClause = ` AND (${scopes.map(() => '(memory.scopeKind = ? AND memory.scopeId = ?)').join(' OR ')})`
    const scopeParameters = scopes.flatMap((scope) => [scope.kind, scope.id])
    const searchTerms = tokenizeFtsQuery(query).slice(0, 16)
    const ftsQuery = buildFtsQuery(query)
    if (!ftsQuery || !searchTerms.length) return []
    const value = await database(input.signal)
    const candidateLimit = Math.max(limit * 4, limit)
    const now = assertTimestamp(clock.now(), 'clock timestamp')
    const rows = searchMode === 'fts5'
      ? await value.getAll<Record<string, unknown>>(
        `SELECT ${MEMORY_SEARCH_SELECT_COLUMNS},
                bm25(memory_fts) AS score
         FROM memory_fts
         JOIN memories AS memory ON memory.id = memory_fts.id
         WHERE memory_fts MATCH ? AND memory.status IN (${placeholders})
           AND (memory.validFrom IS NULL OR memory.validFrom <= ?)
           AND (memory.validUntil IS NULL OR memory.validUntil > ?)
           ${scopeClause}
         ORDER BY score ASC
         LIMIT ?`,
        [ftsQuery, ...statuses, now, now, ...scopeParameters, candidateLimit],
      )
      : await value.getAll<Record<string, unknown>>(
        `SELECT ${MEMORY_SEARCH_SELECT_COLUMNS},
                0.0 AS score
         FROM memory_fts
         JOIN memories AS memory ON memory.id = memory_fts.id
         WHERE (${searchTerms.map(() => 'LOWER(memory_fts.content) LIKE ?').join(' OR ')})
           AND memory.status IN (${placeholders})
           AND (memory.validFrom IS NULL OR memory.validFrom <= ?)
           AND (memory.validUntil IS NULL OR memory.validUntil > ?)
           ${scopeClause}
         ORDER BY memory.updatedAt DESC
         LIMIT ?`,
        [...searchTerms.map(likeSearchPattern), ...statuses, now, now, ...scopeParameters, candidateLimit],
      )
    throwIfAborted(input.signal)
    const ranked = rows
      .map(normalizeMemorySearchRow)
      .sort((left, right) => memoryRankScore(left.hit, now) - memoryRankScore(right.hit, now))
      .slice(0, limit)
    await value.transaction(async (transaction) => {
      for (const { hit, retrievalRevision } of ranked) {
        await run(transaction,
          `UPDATE memories SET lastHitAt = ? WHERE id = ? AND retrievalRevision = ?
           AND (lastHitAt IS NULL OR lastHitAt < ?)`,
          [now, hit.id, retrievalRevision, now], input.signal)
      }
    })
    throwIfAborted(input.signal)
    return ranked.map(({ hit, retrievalRevision }) => {
      const { id, validFrom, validUntil } = hit
      memoryHitRevisions.set(hit, { id, validFrom, validUntil, retrievalRevision })
      return hit
    })
  }

  async function importMemories(
    memories: readonly KnowledgeMemoryWrite[],
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<readonly KnowledgeMemoryRecord[]> {
    if (!memories.length) {
      throwIfAborted(operation.signal)
      return []
    }
    const value = await database(operation.signal)
    const imported: KnowledgeMemoryRecord[] = []
    await value.transaction(async (transaction) => {
      const existingRows = await transaction.getAll<Record<string, unknown>>(
        `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories`,
      )
      const records = existingRows.map(normalizeMemoryRow)
      for (const input of memories) {
        throwIfAborted(operation.signal)
        const incoming = resolveMemoryCollectionWrite(
          records,
          normalizeMemoryWrite(input, clock, ids),
          assertTimestamp(clock.now(), 'clock timestamp'),
        )
        // Collection resolution changes the old fact in memory. Persist that
        // transition before the replacement to preserve the active-key index.
        const superseded = incoming.status === 'active' && incoming.supersedesId
          ? records.find((record) => record.id === incoming.supersedesId && record.status === 'superseded')
          : undefined
        if (superseded) await writeMemoryRecord(transaction, superseded, operation.signal)
        const duplicateIndex = findMemoryDuplicateIndex(records, incoming)
        const next = duplicateIndex < 0
          ? incoming
          : {
              ...mergeMemoryRecords(records[duplicateIndex], incoming, assertTimestamp(clock.now(), 'clock timestamp')),
              // Re-importing a duplicate must not undo a local review decision.
              status: records[duplicateIndex].status,
            }
        if (duplicateIndex < 0) records.push(next)
        else records[duplicateIndex] = next
        await writeMemoryRecord(transaction, next, operation.signal)
        imported.push(next)
      }
    })
    return imported
  }

  async function updateDocumentStatus(
    id: string,
    status: KnowledgeDocumentStatus,
    error?: string,
    operation: KnowledgeDocumentStatusMutationOptions = {},
  ): Promise<void> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const documentId = normalizeIdentifier(id, 'document id')
    const normalizedStatus = normalizeDocumentStatus(status)
    const normalizedError = optionalText(error, 'document error', KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH)
    const value = await database(operation.signal)
    await value.transaction(async transaction => {
      if (operation.expectedDocument !== undefined) {
        assertKnowledgeDocumentUnchanged(
          await readDocumentById(transaction, documentId, operation.signal), operation.expectedDocument,
        )
      }
      if (operation.expectedChunks !== undefined) {
        const rows = await transaction.getAll<Record<string, unknown>>(
          `SELECT id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd, semanticBoundary,
                  headingPathJson, entitiesJson, relationsJson, summaryNodeId, parentChunkId, qualityScore,
                  embeddingModelId, rerankSignalsJson, embeddingProvider, lastHitAt, createdAt
           FROM knowledge_chunks WHERE documentId = ? ORDER BY ordinal ASC`,
          [documentId],
        )
        throwIfAborted(operation.signal)
        assertKnowledgeChunkSourcesUnchanged(rows.map(normalizeChunkRow), operation.expectedChunks)
      }
      await run(
        transaction,
        'UPDATE knowledge_documents SET status = ?, error = ?, updatedAt = ? WHERE id = ?',
        [normalizedStatus, normalizedError ?? null, clock.now(), documentId],
        operation.signal,
      )
    })
  }

  async function saveDocument(
    document: KnowledgeDocumentRecord,
    chunks: readonly KnowledgeChunkRecord[],
    operation: KnowledgeDocumentSaveOptions = {},
  ): Promise<void | { existing: KnowledgeDocumentRecord }> {
    operation = { ...operation }
    const normalizedDocument = normalizeDocumentRecord(document)
    const normalizedChunks = chunks.map(normalizeChunkRecord)
    validateDocumentBundle(normalizedDocument, normalizedChunks)
    const value = await database(operation.signal)
    const result = await value.transaction(async (transaction) => {
      if (operation.reuseIdentical) {
        // Serialize the comparison and the insert, including while another import is still indexing.
        const existing = await findIdenticalImport(transaction, normalizedDocument, normalizedChunks, operation.signal)
        if (existing) return { existing }
        if (await readDocumentById(transaction, normalizedDocument.id, operation.signal)) throw new KnowledgeRepositoryConflictError()
      }
      await run(transaction, 'DELETE FROM knowledge_fts WHERE documentId = ?', [normalizedDocument.id], operation.signal)
      await run(transaction, 'DELETE FROM knowledge_chunks WHERE documentId = ?', [normalizedDocument.id], operation.signal)
      const fields = [
        normalizedDocument.title, normalizedDocument.mimeType, normalizedDocument.size, normalizedDocument.chunkCount,
        normalizedDocument.status, normalizedDocument.error ?? null, normalizedDocument.sourceUri ?? null,
        normalizedDocument.rawPath ?? null, normalizedDocument.contentHash ?? null,
        normalizedDocument.createdAt, normalizedDocument.updatedAt,
      ]
      // Preserve source recovery state even before older index triggers upgrade.
      // REPLACE deletes that state; an UPSERT can override a trigger's OR IGNORE.
      await run(transaction,
        `UPDATE knowledge_documents SET title = ?, mimeType = ?, size = ?, chunkCount = ?, status = ?, error = ?,
           sourceUri = ?, rawPath = ?, contentHash = ?, createdAt = ?, updatedAt = ? WHERE id = ?`,
        [...fields, normalizedDocument.id], operation.signal,
      )
      await run(transaction,
        `INSERT INTO knowledge_documents (
           id, title, mimeType, size, chunkCount, status, error, sourceUri, rawPath, contentHash, createdAt, updatedAt
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM knowledge_documents WHERE id = ?)`,
        [normalizedDocument.id, ...fields, normalizedDocument.id],
        operation.signal,
      )
      for (const chunk of normalizedChunks) {
        await run(transaction,
          `INSERT INTO knowledge_chunks (
             id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd, semanticBoundary,
             headingPathJson, entitiesJson, relationsJson, summaryNodeId, parentChunkId, qualityScore,
             embeddingModelId, rerankSignalsJson, embeddingProvider, lastHitAt, createdAt
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            chunk.id,
            chunk.documentId,
            chunk.title,
            chunk.content,
            chunk.ordinal,
            chunk.chunkIndex ?? null,
            chunk.sentenceStart ?? null,
            chunk.sentenceEnd ?? null,
            chunk.semanticBoundary ?? null,
            serializeOptionalStringArray(chunk.headingPath),
            serializeOptionalStringArray(chunk.entities),
            serializeOptionalStringArray(chunk.relations),
            chunk.summaryNodeId ?? null,
            chunk.parentChunkId ?? null,
            chunk.qualityScore ?? null,
            chunk.embeddingModelId ?? null,
            serializeOptionalNumberRecord(chunk.rerankSignals),
            chunk.embeddingProvider ?? null,
            chunk.lastHitAt ?? null,
            chunk.createdAt,
          ],
          operation.signal,
        )
        await run(transaction,
          'INSERT INTO knowledge_fts (id, documentId, title, content) VALUES (?, ?, ?, ?)',
          [chunk.id, chunk.documentId, chunk.title, toFtsIndexText(`${chunk.title}\n${chunk.content}`)],
          operation.signal,
        )
      }
    })
    throwIfAborted(operation.signal)
    return result
  }

  async function listDocuments(
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<readonly KnowledgeDocumentRecord[]> {
    const rows = await (await database(operation.signal)).getAll<Record<string, unknown>>(
      `SELECT ${DOCUMENT_SELECT_COLUMNS}
       FROM knowledge_documents ORDER BY updatedAt DESC`,
    )
    throwIfAborted(operation.signal)
    return rows.map(normalizeDocumentRow)
  }

  async function listChunks(
    documentId?: string,
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<readonly KnowledgeChunkRecord[]> {
    const normalizedDocumentId = documentId === undefined ? undefined : normalizeIdentifier(documentId, 'document id')
    const rows = await (await database(operation.signal)).getAll<Record<string, unknown>>(
      normalizedDocumentId
        ? `SELECT id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd, semanticBoundary,
                  headingPathJson, entitiesJson, relationsJson, summaryNodeId, parentChunkId, qualityScore,
                  embeddingModelId, rerankSignalsJson, embeddingProvider, lastHitAt, createdAt
           FROM knowledge_chunks WHERE documentId = ? ORDER BY ordinal ASC`
        : `SELECT id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd, semanticBoundary,
                  headingPathJson, entitiesJson, relationsJson, summaryNodeId, parentChunkId, qualityScore,
                  embeddingModelId, rerankSignalsJson, embeddingProvider, lastHitAt, createdAt
           FROM knowledge_chunks ORDER BY documentId ASC, ordinal ASC`,
      normalizedDocumentId ? [normalizedDocumentId] : [],
    )
    throwIfAborted(operation.signal)
    return rows.map(normalizeChunkRow)
  }

  async function readLocalSource(
    reference: KnowledgeLocalSourceReference,
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<KnowledgeLocalSource | undefined> {
    const value = await database(operation.signal)
    const source = await value.transaction(async (transaction): Promise<KnowledgeLocalSource | undefined> => {
      throwIfAborted(operation.signal)
      if (reference.type === 'memory') {
        const memoryId = normalizeIdentifier(reference.memoryId, 'memory id')
        const conversationId = normalizeIdentifier(reference.conversationId, 'conversation id')
        const row = await transaction.getFirst<Record<string, unknown>>(
          `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id = ?
           AND ((scopeKind = 'user' AND scopeId = ?) OR (scopeKind = 'conversation' AND scopeId = ?))`,
          [memoryId, LOCAL_USER_MEMORY_SCOPE_ID, conversationId],
        )
        return row ? { type: 'memory', memory: normalizeMemoryRow(row) } : undefined
      }
      const documentId = normalizeIdentifier(reference.documentId, 'document id')
      const row = await transaction.getFirst<Record<string, unknown>>(
        'SELECT * FROM knowledge_documents WHERE id = ?', [documentId],
      )
      if (!row) return undefined
      // Document replacement/deletion cannot interleave metadata from one revision
      // with chunks from another. This is a read through the existing owner queue.
      const chunks = await transaction.getAll<Record<string, unknown>>(
        'SELECT * FROM knowledge_chunks WHERE documentId = ? ORDER BY ordinal ASC, id ASC', [documentId],
      )
      return { type: 'knowledge', document: normalizeDocumentRow(row), chunks: chunks.map(normalizeChunkRow) }
    })
    throwIfAborted(operation.signal)
    return source
  }

  async function loadRestoreRevision({ signal, selective }: KnowledgeRestoreRevisionOptions = {}): Promise<string> {
    throwIfAborted(signal)
    if (selective && !selective.memories.length && !selective.documentIds.length) return snapshotValueKey([[], [], []])
    const value = await database(signal)
    if (!selective) {
      // Full replacement needs all revisions, but no memory or chunk text.
      const rows = await value.transaction(transaction => Promise.all([
        transaction.getAll('SELECT id, retrievalRevision FROM memories ORDER BY id'),
        transaction.getAll(`SELECT ${DOCUMENT_SELECT_COLUMNS} FROM knowledge_documents ORDER BY id`),
        transaction.getAll('SELECT id, retrievalRevision FROM knowledge_chunks ORDER BY id'),
      ]))
      throwIfAborted(signal)
      return snapshotValueKey(rows)
    }

    const imported = memoryReplacementsById(selective.memories.map(normalizeSnapshotMemory))
    const scopes = new Set([...imported.values()].map(memory => memory.scope.id))
    const memoryParameters = [JSON.stringify([...imported.keys()]), JSON.stringify([...scopes])]
    const documentIds = [JSON.stringify(selective.documentIds)]
    const chunkParameters = [...documentIds, JSON.stringify([...selective.chunkOwners.keys()])]
    const skipDocuments = !selective.documentIds.length
    const selected = 'IN (SELECT value FROM json_each(?))'
    const [rows, documents, chunks] = await value.transaction(transaction => Promise.all([
      // Match the merge base order: it breaks ties between otherwise equal duplicates.
      !imported.size ? [] : transaction.getAll<{ id: string; retrievalRevision: string }>(
        `SELECT ${MEMORY_SELECT_COLUMNS}, retrievalRevision FROM memories
         WHERE id ${selected} OR scopeId ${selected} ORDER BY updatedAt DESC, id ASC`,
        memoryParameters,
      ),
      skipDocuments ? [] : transaction.getAll(`SELECT ${DOCUMENT_SELECT_COLUMNS} FROM knowledge_documents WHERE id ${selected} ORDER BY id`, documentIds),
      // Replace the whole old chunk set; a new ID must not belong to another document.
      skipDocuments ? [] : transaction.getAll<{ id: string; documentId: string; retrievalRevision: string }>(
        `SELECT id, documentId, retrievalRevision FROM knowledge_chunks
         WHERE documentId ${selected} OR id ${selected} ORDER BY id`,
        chunkParameters,
      ),
    ]))
    throwIfAborted(signal)
    for (const chunk of chunks) assertMatchingChunkOwner(chunk, selective.chunkOwners)
    if (!rows.length) return snapshotValueKey([rows, documents, chunks])

    // After removing same-ID replacements, writes can interact only within one scoped
    // fact key or plain text. Skip incoming-only groups and do the work outside SQLite.
    const local = rows.map(normalizeMemoryRow)
    const groups = new Map<string, KnowledgeMemoryRecord[]>()
    for (const memory of local) {
      const replacement = imported.get(memory.id)
      if (replacement) {
        assertMatchingMemoryImportScope(memory, replacement)
        continue
      }
      const key = memoryMergeGroup(memory)
      const group = groups.get(key)
      if (group) group.push(memory)
      else groups.set(key, [memory])
    }
    if (groups.size) {
      for (const memory of imported.values()) {
        const group = groups.get(memoryMergeGroup(memory))
        if (group) mergeReplacementMemory(group, memory, selective.reviewedAt)
      }
    }
    // The merge replaces records by reference, leaving unchosen duplicates untouched.
    const retained = new Set([...groups.values()].flat())
    const memories = rows.flatMap(({ id, retrievalRevision }, index) => retained.has(local[index]) ? [] : [{ id, retrievalRevision }])
    return snapshotValueKey([memories, documents, chunks])
  }

  async function loadSnapshot(
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<KnowledgeRepositorySnapshot> {
    const value = await database(operation.signal)
    const snapshot = await value.transaction(transaction => readSnapshot(transaction, operation.signal))
    throwIfAborted(operation.signal)
    return snapshot
  }

  async function searchFts(input: KnowledgeFtsSearchInput): Promise<readonly KnowledgeFtsSearchHit[]> {
    const query = normalizeFtsSearchQuery(input.query)
    const limit = assertPositiveInteger(input.limit, 'FTS search limit')
    const searchTerms = tokenizeFtsQuery(query).slice(0, 16)
    const ftsQuery = buildFtsQuery(query)
    if (!ftsQuery || !searchTerms.length) return []

    const value = await database(input.signal)
    const candidateLimit = Math.max(limit * 4, 20)
    const scope = sqliteKnowledgeScope(input.knowledgeScope)
    const rows = searchMode === 'fts5'
      ? await value.getAll<Record<string, unknown>>(
        `SELECT c.id, c.documentId, c.title, c.content, c.ordinal, c.chunkIndex, c.retrievalRevision,
                d.sourceUri, d.rawPath, bm25(knowledge_fts) AS score
         FROM knowledge_fts
         JOIN knowledge_chunks AS c ON c.id = knowledge_fts.id
         JOIN knowledge_documents AS d ON d.id = c.documentId
         WHERE knowledge_fts MATCH ? AND ${scope.sql}
         ORDER BY score
         LIMIT ?`,
        [ftsQuery, ...scope.parameters, candidateLimit],
      )
      : await value.getAll<Record<string, unknown>>(
        `SELECT c.id, c.documentId, c.title, c.content, c.ordinal, c.chunkIndex, c.retrievalRevision,
                d.sourceUri, d.rawPath, 0.0 AS score
         FROM knowledge_fts
         JOIN knowledge_chunks AS c ON c.id = knowledge_fts.id
         JOIN knowledge_documents AS d ON d.id = c.documentId
         WHERE (${searchTerms.map(() => '(LOWER(knowledge_fts.title) LIKE ? OR LOWER(knowledge_fts.content) LIKE ?)').join(' OR ')}) AND ${scope.sql}
         ORDER BY c.ordinal ASC
         LIMIT ?`,
        [...searchTerms.flatMap((term) => [likeSearchPattern(term), likeSearchPattern(term)]), ...scope.parameters, candidateLimit],
      )
    throwIfAborted(input.signal)
    return rows.map(normalizeFtsSearchRow)
  }

  async function markFtsHits(
    hits: readonly KnowledgeChunkHitReference[],
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<void> {
    const uniqueHits = new Map(hits.map(({ id, retrievalRevision }) => {
      const chunkId = normalizeIdentifier(id, 'chunk id')
      return [JSON.stringify([chunkId, retrievalRevision]), { id: chunkId, retrievalRevision }] as const
    }))
    if (!uniqueHits.size) {
      throwIfAborted(operation.signal)
      return
    }
    const value = await database(operation.signal)
    const timestamp = assertTimestamp(clock.now(), 'clock timestamp')
    await value.transaction(async (transaction) => {
      for (const { id, retrievalRevision } of uniqueHits.values()) {
        await run(
          transaction,
          `UPDATE knowledge_chunks SET lastHitAt = ? WHERE id = ? AND retrievalRevision = ?
           AND EXISTS (SELECT 1 FROM knowledge_documents AS d WHERE d.id = knowledge_chunks.documentId AND d.status = 'ready')
           AND (lastHitAt IS NULL OR lastHitAt < ?)`,
          [timestamp, id, retrievalRevision, timestamp],
          operation.signal,
        )
      }
    })
    throwIfAborted(operation.signal)
  }

  async function filterCurrentFtsHits(
    hits: readonly KnowledgeFtsSearchHit[],
    operation: KnowledgeRepositoryOperationOptions = {},
  ): Promise<readonly KnowledgeFtsSearchHit[]> {
    const { ftsHits } = await filterCurrentContextHits({ ftsHits: hits, memoryHits: [], signal: operation.signal })
    return ftsHits
  }

  async function filterCurrentContextHits({
    ftsHits, memoryHits, signal,
  }: KnowledgeContextHits & KnowledgeRepositoryOperationOptions): Promise<KnowledgeContextHits> {
    throwIfAborted(signal)
    const candidates = ftsHits.map(hit => ({ ...hit, id: normalizeIdentifier(hit.id, 'chunk id') }))
    const chunkIds = [...new Set(candidates.map(hit => hit.id))]
    const memories = memoryHits.flatMap(hit => {
      const revision = memoryHitRevisions.get(hit)
      return revision && revision.id === hit.id ? [{ hit, revision }] : []
    })
    const memoryIds = [...new Set(memories.map(({ revision }) => revision.id))]
    if (!chunkIds.length && !memoryIds.length) return { ftsHits: [], memoryHits: [] }

    const value = await database(signal)
    const result = await value.transaction(async transaction => {
      const current = new Map<string, KnowledgeFtsSearchHit>()
      for (let offset = 0; offset < chunkIds.length; offset += HIT_FILTER_BATCH_SIZE) {
        throwIfAborted(signal)
        const batch = chunkIds.slice(offset, offset + HIT_FILTER_BATCH_SIZE)
        const rows = await transaction.getAll<Record<string, unknown>>(
          `SELECT c.id, c.documentId, c.title, c.content, c.ordinal, c.chunkIndex, c.retrievalRevision,
                  d.sourceUri, d.rawPath, 0.0 AS score
           FROM knowledge_chunks AS c
           JOIN knowledge_documents AS d ON d.id = c.documentId
           WHERE c.id IN (${batch.map(() => '?').join(', ')}) AND d.status = 'ready'`,
          batch,
        )
        throwIfAborted(signal)
        for (const row of rows) {
          const hit = normalizeFtsSearchRow(row)
          current.set(hit.id, hit)
        }
      }
      const retainedFts = candidates.filter(hit => knowledgeFtsSourceMatches(current.get(hit.id), hit))
      if (!memoryIds.length) return { ftsHits: retainedFts, memoryHits: [] }

      // Scope and source changes rotate the revision even if the ID and timestamps repeat.
      const currentMemories = new Map<string, string>()
      for (let offset = 0; offset < memoryIds.length; offset += HIT_FILTER_BATCH_SIZE) {
        throwIfAborted(signal)
        const batch = memoryIds.slice(offset, offset + HIT_FILTER_BATCH_SIZE)
        const rows = await transaction.getAll<{ id: string; retrievalRevision: string }>(
          `SELECT id, retrievalRevision FROM memories
           WHERE id IN (${batch.map(() => '?').join(', ')}) AND status = 'active'`,
          batch,
        )
        throwIfAborted(signal)
        for (const row of rows) currentMemories.set(row.id, row.retrievalRevision)
      }
      const now = assertTimestamp(clock.now(), 'clock timestamp')
      const retainedMemories = memories.filter(({ revision }) => (
        currentMemories.get(revision.id) === revision.retrievalRevision
        && (revision.validFrom === undefined || revision.validFrom <= now)
        && (revision.validUntil === undefined || revision.validUntil > now)
      )).map(({ hit }) => hit)
      return { ftsHits: retainedFts, memoryHits: retainedMemories }
    })
    throwIfAborted(signal)
    return result
  }

  async function deleteDocument(id: string, operation: KnowledgeDocumentMutationOptions = {}): Promise<void> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const documentId = normalizeIdentifier(id, 'document id')
    const value = await database(operation.signal)
    await value.transaction(async (transaction) => {
      if (operation.expectedDocument !== undefined) {
        assertKnowledgeDocumentUnchanged(
          await readDocumentById(transaction, documentId, operation.signal),
          operation.expectedDocument,
        )
      }
      await run(transaction, 'DELETE FROM knowledge_fts WHERE documentId = ?', [documentId], operation.signal)
      await run(transaction, 'DELETE FROM knowledge_chunks WHERE documentId = ?', [documentId], operation.signal)
      await run(transaction, 'DELETE FROM knowledge_documents WHERE id = ?', [documentId], operation.signal)
    })
  }

  async function clearDocuments(operation: KnowledgeDocumentClearOptions = {}): Promise<void> {
    operation = snapshotKnowledgeMutationOptions(operation)
    const value = await database(operation.signal)
    await value.transaction(async (transaction) => {
      if (operation.expectedDocuments !== undefined) {
        for (const expected of operation.expectedDocuments) {
          const id = normalizeIdentifier(expected.id, 'document id')
          assertKnowledgeDocumentUnchanged(
            await readDocumentById(transaction, id, operation.signal),
            expected,
          )
        }
        for (const expected of operation.expectedDocuments) {
          await run(transaction, 'DELETE FROM knowledge_fts WHERE documentId = ?', [expected.id], operation.signal)
          await run(transaction, 'DELETE FROM knowledge_chunks WHERE documentId = ?', [expected.id], operation.signal)
          await run(transaction, 'DELETE FROM knowledge_documents WHERE id = ?', [expected.id], operation.signal)
        }
        return
      }
      await run(transaction, 'DELETE FROM knowledge_fts', [], operation.signal)
      await run(transaction, 'DELETE FROM knowledge_chunks', [], operation.signal)
      await run(transaction, 'DELETE FROM knowledge_documents', [], operation.signal)
    })
  }

  async function replaceSnapshot(
    snapshot: KnowledgeRepositorySnapshot,
    { signal, expectedSnapshots, memoriesOnly }: KnowledgeSnapshotReplacementOptions = {},
  ): Promise<void> {
    throwIfAborted(signal)
    if (memoriesOnly) {
      // Check that the journal itself does not replace document data,
      // independently of any document edits made since it was prepared.
      const targetSources = knowledgeSnapshotKey({ ...snapshot, memories: [] }, 'readback')
      if (!expectedSnapshots?.length || expectedSnapshots.some(candidate =>
        knowledgeSnapshotKey({ ...candidate, memories: [] }, 'readback') !== targetSources)) {
        throw new KnowledgeSnapshotConflictError()
      }
    }
    const expected = expectedSnapshots?.map(snapshot => knowledgeSnapshotKey(snapshot, 'precondition', memoriesOnly))
    const prepared = expected === undefined ? prepareReplacementSnapshot(snapshot) : undefined
    const value = await database(signal)
    await value.transaction(async (transaction) => {
      let replacement = snapshot
      if (expected !== undefined) {
        const current = await readSnapshot(transaction, signal, memoriesOnly)
        if (!expected.includes(knowledgeSnapshotKey(current, 'precondition', memoriesOnly))) {
          throw new KnowledgeSnapshotConflictError()
        }
        if (memoriesOnly) {
          replacement = {
            ...current,
            memories: retainSnapshotHits(snapshot.memories, current.memories, memorySnapshotSource),
          }
        } else {
          replacement = retainKnowledgeHits(snapshot, current)
        }
      }
      // A recovery journal contains the intended records, including any duplicate
      // memories which were already durable. Import resolution only belongs to preparation.
      const target = expected === undefined ? undefined : knowledgeSnapshotKey(replacement, 'readback', memoriesOnly)
      const memories = prepared?.memories ?? replacement.memories.map(normalizeSnapshotMemory)
      const documents = memoriesOnly ? [] : prepared?.documents ?? replacement.documents.map(normalizeDocumentRecord)
      const chunks = memoriesOnly ? [] : prepared?.chunks ?? replacement.chunks.map(normalizeChunkRecord)
      await run(transaction, 'DELETE FROM memory_fts', [], signal)
      await run(transaction, 'DELETE FROM memories', [], signal)
      if (!memoriesOnly) {
        await run(transaction, 'DELETE FROM knowledge_fts', [], signal)
        await run(transaction, 'DELETE FROM knowledge_chunks', [], signal)
        await run(transaction, 'DELETE FROM knowledge_documents', [], signal)
      }
      for (const memory of memories) await writeMemoryRecord(transaction, memory, signal)
      for (const document of documents) await writeDocumentRecord(transaction, document, signal)
      for (const chunk of chunks) await writeChunkRecord(transaction, chunk, signal)
      if (target !== undefined &&
          knowledgeSnapshotKey(await readSnapshot(transaction, signal, memoriesOnly), 'readback', memoriesOnly) !== target) {
        throw new KnowledgeRepositoryDataError('The written knowledge snapshot could not be verified.')
      }
    })
    if (expected === undefined) throwIfAborted(signal)
  }

  function prepareReplacementSnapshot(
    snapshot: KnowledgeRepositorySnapshot,
    mergeBase?: KnowledgeImportMergeBase,
  ): KnowledgeRepositorySnapshot & { memories: readonly KnowledgeMemoryRecord[] } {
    const { documents, chunks } = prepareDocumentReplacement(snapshot, mergeBase)
    const imported = snapshot.memories.map(memory => normalizeMemoryWrite(memory, clock, ids))
    // Keep the last imported record for each ID, replacing the saved record
    // before checking incoming facts against the remaining local facts.
    const baseById = new Map(mergeBase?.memories.map(memory => {
      const record = normalizeSnapshotMemory(memory)
      return [record.id, record] as const
    }))
    const replacements = mergeBase ? memoryReplacementsById(imported) : undefined
    for (const incoming of replacements?.values() ?? []) {
      const existing = baseById.get(incoming.id)
      if (existing) assertMatchingMemoryImportScope(existing, incoming)
      baseById.delete(incoming.id)
    }
    const memories = [...baseById.values()]
    for (const input of replacements?.values() ?? imported) {
      mergeReplacementMemory(memories, input, mergeBase?.reviewedAt)
    }
    return { memories, documents, chunks }
  }

  function mergeReplacementMemory(memories: KnowledgeMemoryRecord[], input: KnowledgeMemoryRecord, reviewedAt?: number) {
    const incoming = resolveMemoryCollectionWrite(memories, input, assertTimestamp(reviewedAt ?? clock.now(), 'clock timestamp'))
    const duplicateIndex = findMemoryDuplicateIndex(memories, incoming)
    if (duplicateIndex < 0) {
      memories.push(incoming)
    } else {
      memories[duplicateIndex] = mergeMemoryRecords(
        memories[duplicateIndex], incoming, assertTimestamp(reviewedAt ?? clock.now(), 'clock timestamp'),
      )
    }
  }

  return {
    async listAll(operation) {
      const scope = operation?.scope ? normalizeMemoryScopeInput(operation.scope, undefined) : undefined
      return (await listMemories({ signal: operation?.signal }))
        .filter(memory => !scope || (memory.scope.kind === scope.kind && memory.scope.id === scope.id))
        .map(({ content }) => ({ content }))
    },

    async addPending(candidate: PendingMemoryCandidate, operation) {
      const memory = await saveMemory({
        content: candidate.content,
        status: 'pending',
        scope: candidate.scope,
        ...(candidate.subject === undefined ? {} : { subject: candidate.subject }),
        ...(candidate.key === undefined ? {} : { key: candidate.key }),
        ...(candidate.value === undefined ? {} : { value: candidate.value }),
        sensitivity: candidate.sensitivity,
        sourceMessageIds: candidate.sourceMessageIds,
        conversationId: candidate.conversationId,
        sourceKind: candidate.sourceKind,
        sourceDetail: candidate.sourceDetail,
        confidence: candidate.confidence,
      }, operation)
      return { content: memory.content }
    },

    listMemories,
    saveMemory,
    updateMemoryText,
    updateMemoryStatus,
    deleteMemory,
    clearMemories,
    searchMemories,
    importMemories,
    loadRestoreRevision,
    loadSnapshot,
    prepareReplacementSnapshot,
    saveDocument,
    updateDocumentStatus,
    listDocuments,
    listChunks,
    readLocalSource,
    searchFts,
    markFtsHits,
    filterCurrentFtsHits,
    filterCurrentContextHits,
    deleteDocument,
    clearDocuments,
    replaceSnapshot,
  }
}

async function installRetrievalRevisions(database: SqliteExecutor): Promise<void> {
  // Portable timestamps can repeat, and an ID can be reused. Keep the revision
  // local and rotate it on source writes, not on hits or derived-index updates.
  const revision = 'lower(hex(randomblob(16)))'
  const sources = [
    ['memories', `id, content, status, scopeKind, scopeId, subject, factKey, factValue, sensitivity,
      sourceMessageIdsJson, validFrom, validUntil, supersedesId, conflictWithId, conversationId,
      sourceKind, sourceDetail, confidence, lastConfirmedAt, createdAt, updatedAt`],
    ['knowledge_chunks', `id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd,
      semanticBoundary, headingPathJson, entitiesJson, relationsJson, parentChunkId, qualityScore,
      embeddingModelId, rerankSignalsJson, createdAt`],
  ] as const
  for (const [table, columns] of sources) {
    await database.exec(`
      ALTER TABLE ${table} ADD COLUMN retrievalRevision TEXT NOT NULL DEFAULT '';
      UPDATE ${table} SET retrievalRevision = ${revision};
      CREATE TRIGGER ${table}_retrieval_revision_insert AFTER INSERT ON ${table} BEGIN
        UPDATE ${table} SET retrievalRevision = ${revision} WHERE id = NEW.id;
      END;
      CREATE TRIGGER ${table}_retrieval_revision_update AFTER UPDATE OF ${columns} ON ${table} BEGIN
        UPDATE ${table} SET retrievalRevision = ${revision} WHERE id = NEW.id;
      END;
    `)
  }
}

async function ensureLegacyColumns(database: SqliteExecutor): Promise<void> {
  await ensureColumns(database, 'memories', [
    ['scopeKind', "TEXT NOT NULL DEFAULT 'user'"],
    ['scopeId', `TEXT NOT NULL DEFAULT '${LOCAL_USER_MEMORY_SCOPE_ID}'`],
    ['subject', 'TEXT'],
    ['normalizedSubject', 'TEXT'],
    ['factKey', 'TEXT'],
    ['normalizedKey', 'TEXT'],
    ['factValue', 'TEXT'],
    ['sensitivity', "TEXT NOT NULL DEFAULT 'normal'"],
    ['sourceMessageIdsJson', "TEXT NOT NULL DEFAULT '[]'"],
    ['validFrom', 'INTEGER'],
    ['validUntil', 'INTEGER'],
    ['supersedesId', 'TEXT'],
    ['conflictWithId', 'TEXT'],
    ['conversationId', 'TEXT'],
    ['sourceKind', 'TEXT'],
    ['sourceDetail', 'TEXT'],
    ['confidence', 'REAL'],
    ['lastHitAt', 'INTEGER'],
    ['lastConfirmedAt', 'INTEGER'],
  ])
  await ensureColumns(database, 'knowledge_documents', [
    ['sourceUri', 'TEXT'],
    ['rawPath', 'TEXT'],
    ['contentHash', 'TEXT'],
  ])
  await ensureColumns(database, 'knowledge_chunks', [
    ['chunkIndex', 'INTEGER'],
    ['sentenceStart', 'INTEGER'],
    ['sentenceEnd', 'INTEGER'],
    ['semanticBoundary', 'TEXT'],
    ['headingPathJson', 'TEXT'],
    ['entitiesJson', 'TEXT'],
    ['relationsJson', 'TEXT'],
    ['summaryNodeId', 'TEXT'],
    ['parentChunkId', 'TEXT'],
    ['qualityScore', 'REAL'],
    ['embeddingModelId', 'TEXT'],
    ['rerankSignalsJson', 'TEXT'],
    ['embeddingProvider', 'TEXT'],
    ['lastHitAt', 'INTEGER'],
  ])
}

async function ensureStructuredMemoryIntegrity(database: SqliteExecutor): Promise<void> {
  await database.exec(`
    UPDATE memories
    SET scopeKind = CASE
          WHEN conversationId IS NOT NULL AND TRIM(conversationId) <> '' THEN 'conversation'
          ELSE 'user'
        END,
        scopeId = CASE
          WHEN conversationId IS NOT NULL AND TRIM(conversationId) <> '' THEN conversationId
          ELSE '${LOCAL_USER_MEMORY_SCOPE_ID}'
        END;
    UPDATE memories
    SET status = 'pending'
    WHERE status = 'active'
      AND (subject IS NULL OR factKey IS NULL OR factValue IS NULL);
    WITH ranked_active_facts AS (
      SELECT id,
             ROW_NUMBER() OVER (
               PARTITION BY scopeKind, scopeId, normalizedSubject, normalizedKey
               ORDER BY COALESCE(lastConfirmedAt, updatedAt, createdAt) DESC,
                        updatedAt DESC,
                        createdAt DESC,
                        id DESC
             ) AS fact_rank
      FROM memories
      WHERE status = 'active'
        AND normalizedSubject IS NOT NULL
        AND normalizedKey IS NOT NULL
    )
    UPDATE memories
    SET status = 'superseded'
    WHERE id IN (
      SELECT id FROM ranked_active_facts WHERE fact_rank > 1
    );
    CREATE INDEX IF NOT EXISTS memories_scope_status_updated_idx
      ON memories(scopeKind, scopeId, status, updatedAt DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS memories_active_logical_key_idx
      ON memories(scopeKind, scopeId, normalizedSubject, normalizedKey)
      WHERE status = 'active'
        AND normalizedSubject IS NOT NULL
        AND normalizedKey IS NOT NULL;
  `)
}

async function ensureColumns(
  database: SqliteExecutor,
  table: 'memories' | 'knowledge_documents' | 'knowledge_chunks',
  columns: readonly (readonly [string, string])[],
): Promise<void> {
  const existing = await database.getAll<ColumnRow>(`PRAGMA table_info(${table})`)
  const names = new Set(existing.map((column) => column.name))
  for (const [name, definition] of columns) {
    if (names.has(name)) continue
    await database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
  }
}

function assertMatchingChunkOwner(chunk: Pick<KnowledgeChunkRecord, 'id' | 'documentId'>, owners: ReadonlyMap<string, string>) {
  const owner = owners.get(chunk.id)
  if (owner !== undefined && owner !== chunk.documentId) throw new KnowledgeImportOwnershipError('chunk')
}

function prepareDocumentReplacement(snapshot: KnowledgeRepositorySnapshot, base?: KnowledgeRepositorySnapshot) {
  const documents = snapshot.documents.map(normalizeDocumentRecord)
  const chunks = snapshot.chunks.map(normalizeChunkRecord)
  if (!base) return { documents, chunks }

  // A selected document replaces its entire chunk set, even if it now has no chunks.
  const byDocument = new Map<string, KnowledgeChunkRecord[]>()
  for (const document of documents) {
    if (byDocument.has(document.id)) throw new KnowledgeRepositoryDataError('A document import ID is repeated.')
    byDocument.set(document.id, [])
  }
  const owners = new Map<string, string>()
  for (const chunk of chunks) {
    const group = byDocument.get(chunk.documentId)
    if (!group || owners.has(chunk.id)) throw new KnowledgeRepositoryDataError('An imported chunk is orphaned or repeated.')
    group.push(chunk)
    owners.set(chunk.id, chunk.documentId)
  }
  for (const document of documents) validateDocumentBundle(document, byDocument.get(document.id) ?? [])

  for (const record of base.documents) {
    const document = normalizeDocumentRecord(record)
    if (!byDocument.has(document.id)) documents.push(document)
  }
  for (const record of base.chunks) {
    const chunk = normalizeChunkRecord(record)
    assertMatchingChunkOwner(chunk, owners)
    if (!byDocument.has(chunk.documentId)) chunks.push(chunk)
  }
  return { documents, chunks }
}

async function readSnapshot(
  transaction: SqliteExecutor,
  signal: AbortSignal | undefined,
  memoriesOnly = false,
): Promise<KnowledgeRepositorySnapshot> {
  throwIfAborted(signal)
  const [memoryRows, documentRows, chunkRows] = await Promise.all([
    transaction.getAll<Record<string, unknown>>(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM memories ORDER BY updatedAt DESC, id ASC`,
    ),
    memoriesOnly ? [] : transaction.getAll<Record<string, unknown>>(
      `SELECT ${DOCUMENT_SELECT_COLUMNS}
       FROM knowledge_documents ORDER BY updatedAt DESC, id ASC`,
    ),
    memoriesOnly ? [] : transaction.getAll<Record<string, unknown>>(
      `SELECT id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd, semanticBoundary,
              headingPathJson, entitiesJson, relationsJson, summaryNodeId, parentChunkId, qualityScore,
              embeddingModelId, rerankSignalsJson, embeddingProvider, lastHitAt, createdAt
       FROM knowledge_chunks ORDER BY documentId ASC, ordinal ASC, id ASC`,
    ),
  ])
  throwIfAborted(signal)
  return {
    memories: memoryRows.map(normalizeMemoryRow),
    documents: documentRows.map(normalizeDocumentRow),
    chunks: chunkRows.map(normalizeChunkRow),
  }
}

function compareSnapshotId(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function retainKnowledgeHits(
  replacement: KnowledgeRepositorySnapshot,
  current: KnowledgeRepositorySnapshot,
): KnowledgeRepositorySnapshot {
  return {
    ...replacement,
    memories: retainSnapshotHits(replacement.memories, current.memories, memorySnapshotSource),
    chunks: retainSnapshotHits(replacement.chunks, current.chunks, chunkSnapshotSource),
  }
}

function retainSnapshotHits<T extends { id?: string; lastHitAt?: number }>(
  replacement: readonly T[],
  current: readonly T[],
  source: (record: T) => unknown,
): T[] {
  const currentById = new Map(current.map(record => [record.id, record]))
  return replacement.map(record => {
    const saved = currentById.get(record.id)
    if (saved?.lastHitAt === undefined || (record.lastHitAt !== undefined && saved.lastHitAt <= record.lastHitAt)) return record
    return snapshotValueKey(source(record)) === snapshotValueKey(source(saved))
      ? { ...record, lastHitAt: saved.lastHitAt }
      : record
  })
}

function memorySnapshotSource({ lastHitAt: _hit, ...memory }: KnowledgeMemoryWrite) {
  return memory
}

function chunkSnapshotSource({ summaryNodeId: _summary, embeddingProvider: _embedding, lastHitAt: _hit, ...chunk }: KnowledgeChunkRecord) {
  return chunk
}

function knowledgeSnapshotKey(snapshot: KnowledgeRepositorySnapshot, mode: 'precondition' | 'readback', memoriesOnly = false): string {
  // Index rebuilds and retrieval can change metadata without editing the content.
  // Verify these fields immediately after our own writes, before any index can run.
  const memories = mode === 'precondition' ? snapshot.memories.map(memorySnapshotSource) : [...snapshot.memories]
  const chunks = memoriesOnly ? [] : mode === 'precondition' ? snapshot.chunks.map(chunkSnapshotSource) : [...snapshot.chunks]
  return snapshotValueKey({
    memories: memories.sort((left, right) =>
      (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || compareSnapshotId(left.id ?? '', right.id ?? '')),
    documents: memoriesOnly ? [] : [...snapshot.documents].sort((left, right) =>
      right.updatedAt - left.updatedAt || compareSnapshotId(left.id, right.id)),
    chunks: chunks.sort((left, right) =>
      compareSnapshotId(left.documentId, right.documentId) || left.ordinal - right.ordinal || compareSnapshotId(left.id, right.id)),
  })
}

function snapshotValueKey(data: unknown): string {
  // Normalize object key order, preserving nested array values and order.
  return JSON.stringify(data, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]))
  })
}

async function run(
  database: SqliteExecutor,
  source: string,
  parameters: readonly SqliteValue[],
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal)
  await database.run(source, parameters)
  throwIfAborted(signal)
}

async function writeMemoryRecord(
  database: SqliteExecutor,
  record: KnowledgeMemoryRecord,
  signal: AbortSignal | undefined,
): Promise<void> {
  const normalizedSubject = record.subject === undefined
    ? null
    : normalizeMemoryLogicalKey(record.subject, 'memory subject')
  const normalizedKey = record.key === undefined
    ? null
    : normalizeMemoryLogicalKey(record.key, 'memory key')
  await run(database,
    `INSERT INTO memories (
       id, content, status, scopeKind, scopeId, subject, normalizedSubject, factKey, normalizedKey,
       factValue, sensitivity, sourceMessageIdsJson, validFrom, validUntil, supersedesId, conflictWithId,
       conversationId, sourceKind, sourceDetail, confidence, lastHitAt, lastConfirmedAt, createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       content = excluded.content,
       status = excluded.status,
       scopeKind = excluded.scopeKind,
       scopeId = excluded.scopeId,
       subject = excluded.subject,
       normalizedSubject = excluded.normalizedSubject,
       factKey = excluded.factKey,
       normalizedKey = excluded.normalizedKey,
       factValue = excluded.factValue,
       sensitivity = excluded.sensitivity,
       sourceMessageIdsJson = excluded.sourceMessageIdsJson,
       validFrom = excluded.validFrom,
       validUntil = excluded.validUntil,
       supersedesId = excluded.supersedesId,
       conflictWithId = excluded.conflictWithId,
       conversationId = excluded.conversationId,
       sourceKind = excluded.sourceKind,
       sourceDetail = excluded.sourceDetail,
       confidence = excluded.confidence,
       lastHitAt = excluded.lastHitAt,
       lastConfirmedAt = excluded.lastConfirmedAt,
       createdAt = excluded.createdAt,
       updatedAt = excluded.updatedAt`,
    [
      record.id,
      record.content,
      record.status,
      record.scope.kind,
      record.scope.id,
      record.subject ?? null,
      normalizedSubject,
      record.key ?? null,
      normalizedKey,
      record.value ?? null,
      record.sensitivity,
      JSON.stringify(record.sourceMessageIds),
      record.validFrom ?? null,
      record.validUntil ?? null,
      record.supersedesId ?? null,
      record.conflictWithId ?? null,
      record.conversationId ?? null,
      record.sourceKind,
      record.sourceDetail ?? null,
      record.confidence ?? null,
      record.lastHitAt ?? null,
      record.lastConfirmedAt ?? null,
      record.createdAt,
      record.updatedAt,
    ],
    signal,
  )
  await run(database, 'DELETE FROM memory_fts WHERE id = ?', [record.id], signal)
  await run(
    database,
    'INSERT INTO memory_fts (id, content) VALUES (?, ?)',
    [record.id, toFtsIndexText(memorySearchText(record))],
    signal,
  )
}

async function writeDocumentRecord(
  database: SqliteExecutor,
  document: KnowledgeDocumentRecord,
  signal: AbortSignal | undefined,
): Promise<void> {
  await run(database,
    `INSERT OR REPLACE INTO knowledge_documents (
       id, title, mimeType, size, chunkCount, status, error, sourceUri, rawPath, contentHash, createdAt, updatedAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      document.id,
      document.title,
      document.mimeType,
      document.size,
      document.chunkCount,
      document.status,
      document.error ?? null,
      document.sourceUri ?? null,
      document.rawPath ?? null,
      document.contentHash ?? null,
      document.createdAt,
      document.updatedAt,
    ],
    signal,
  )
}

async function writeChunkRecord(
  database: SqliteExecutor,
  chunk: KnowledgeChunkRecord,
  signal: AbortSignal | undefined,
): Promise<void> {
  await run(database,
    `INSERT OR REPLACE INTO knowledge_chunks (
       id, documentId, title, content, ordinal, chunkIndex, sentenceStart, sentenceEnd, semanticBoundary,
       headingPathJson, entitiesJson, relationsJson, summaryNodeId, parentChunkId, qualityScore,
       embeddingModelId, rerankSignalsJson, embeddingProvider, lastHitAt, createdAt
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      chunk.id,
      chunk.documentId,
      chunk.title,
      chunk.content,
      chunk.ordinal,
      chunk.chunkIndex ?? null,
      chunk.sentenceStart ?? null,
      chunk.sentenceEnd ?? null,
      chunk.semanticBoundary ?? null,
      serializeOptionalStringArray(chunk.headingPath),
      serializeOptionalStringArray(chunk.entities),
      serializeOptionalStringArray(chunk.relations),
      chunk.summaryNodeId ?? null,
      chunk.parentChunkId ?? null,
      chunk.qualityScore ?? null,
      chunk.embeddingModelId ?? null,
      serializeOptionalNumberRecord(chunk.rerankSignals),
      chunk.embeddingProvider ?? null,
      chunk.lastHitAt ?? null,
      chunk.createdAt,
    ],
    signal,
  )
  await run(
    database,
    'DELETE FROM knowledge_fts WHERE id = ?',
    [chunk.id],
    signal,
  )
  await run(
    database,
    'INSERT INTO knowledge_fts (id, documentId, title, content) VALUES (?, ?, ?, ?)',
    [chunk.id, chunk.documentId, chunk.title, toFtsIndexText(`${chunk.title}\n${chunk.content}`)],
    signal,
  )
}

function normalizeMemoryWrite(input: KnowledgeMemoryWrite, clock: Clock, ids: IdGenerator): KnowledgeMemoryRecord {
  const now = assertTimestamp(clock.now(), 'clock timestamp')
  return normalizeMemoryRecord({
    ...input,
    id: input.id ?? ids.next('memory'),
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  })
}

function normalizeSnapshotMemory(input: KnowledgeMemoryWrite): KnowledgeMemoryRecord {
  if (input.id == null || input.createdAt == null || input.updatedAt == null) {
    throw new KnowledgeRepositoryDataError('A snapshot memory must include its ID and timestamps.')
  }
  return normalizeMemoryRecord({ ...input, id: input.id, createdAt: input.createdAt, updatedAt: input.updatedAt })
}

function normalizeMemoryRecord(
  input: KnowledgeMemoryWrite & Required<Pick<KnowledgeMemoryWrite, 'id' | 'createdAt' | 'updatedAt'>>,
): KnowledgeMemoryRecord {
  const scope = normalizeMemoryScopeInput(input.scope, input.conversationId)
  return normalizeMemoryRow({
    id: input.id,
    content: input.content,
    status: input.status,
    scopeKind: scope.kind,
    scopeId: scope.id,
    subject: input.subject,
    factKey: input.key,
    factValue: input.value,
    sensitivity: input.sensitivity,
    sourceMessageIdsJson: JSON.stringify(input.sourceMessageIds ?? []),
    validFrom: input.validFrom,
    validUntil: input.validUntil,
    supersedesId: input.supersedesId,
    conflictWithId: input.conflictWithId,
    conversationId: input.conversationId,
    sourceKind: input.sourceKind,
    sourceDetail: input.sourceDetail,
    confidence: input.confidence,
    lastHitAt: input.lastHitAt,
    lastConfirmedAt: input.lastConfirmedAt,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  })
}

function normalizeMemoryScopeInput(
  scope: KnowledgeMemoryScope | undefined,
  conversationId: string | undefined,
): KnowledgeMemoryScope {
  if (scope) {
    return normalizeMemoryScope(scope.kind, scope.id, conversationId)
  }
  const normalizedConversationId = conversationId?.trim()
  return normalizedConversationId
    ? { kind: 'conversation', id: normalizeIdentifier(normalizedConversationId, 'memory conversation scope id') }
    : { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID }
}

function normalizeMemoryScopes(scopes: readonly KnowledgeMemoryScope[]): KnowledgeMemoryScope[] {
  if (!Array.isArray(scopes)) {
    throw new KnowledgeRepositoryDataError('Memory retrieval requires explicit scopes.')
  }
  const byIdentity = new Map<string, KnowledgeMemoryScope>()
  for (const scope of scopes) {
    // Legacy row decoding may supply a default scope; a retrieval request must
    // never acquire that authority from missing or malformed input.
    if (!scope || (scope.kind !== 'user' && scope.kind !== 'conversation') || typeof scope.id !== 'string') {
      throw new KnowledgeRepositoryDataError('A memory retrieval scope is invalid.')
    }
    const normalized = normalizeMemoryScope(scope.kind, scope.id, undefined)
    byIdentity.set(`${normalized.kind}:${normalized.id}`, normalized)
  }
  return Array.from(byIdentity.values())
}

function normalizeMemoryScope(
  kind: string | null | undefined,
  id: string | null | undefined,
  conversationId: string | null | undefined,
): KnowledgeMemoryScope {
  if (kind === undefined || kind === null || !kind.trim()) {
    const normalizedConversationId = typeof conversationId === 'string' ? conversationId.trim() : ''
    return normalizedConversationId
      ? { kind: 'conversation', id: normalizeIdentifier(normalizedConversationId, 'memory conversation scope id') }
      : { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID }
  }
  if (kind !== 'user' && kind !== 'conversation') {
    throw new KnowledgeRepositoryDataError('A memory scope kind is invalid.')
  }
  return {
    kind,
    id: normalizeIdentifier(id ?? '', 'memory scope id'),
  }
}

function normalizeMemoryFactFields(
  subject: string | null | undefined,
  key: string | null | undefined,
  value: string | null | undefined,
): Pick<KnowledgeMemoryRecord, 'subject' | 'key' | 'value'> {
  const normalizedSubject = optionalText(subject, 'memory subject', MAX_MEMORY_FACT_FIELD_LENGTH)
  const normalizedKey = optionalText(key, 'memory key', MAX_MEMORY_FACT_FIELD_LENGTH)
  const normalizedValue = optionalText(value, 'memory value', MAX_MEMORY_CONTENT_LENGTH)
  const present = [normalizedSubject, normalizedKey, normalizedValue].filter((item) => item !== undefined).length
  if (present === 0) return {}
  if (present !== 3) throw new KnowledgeRepositoryDataError('A structured memory fact must include subject, key, and value.')
  return {
    subject: normalizedSubject,
    key: normalizedKey,
    value: normalizedValue,
  }
}

function parseMemorySourceMessageIds(value: string | null | undefined): readonly string[] {
  if (value === undefined || value === null || !value.trim()) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new KnowledgeRepositoryDataError('Memory source message IDs are invalid.')
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_MEMORY_SOURCE_MESSAGE_IDS) {
    throw new KnowledgeRepositoryDataError('Memory source message IDs are invalid.')
  }
  return Array.from(new Set(parsed.map((item) => {
    if (typeof item !== 'string') throw new KnowledgeRepositoryDataError('Memory source message IDs are invalid.')
    return normalizeIdentifier(item, 'memory source message id')
  })))
}

function normalizeMemorySensitivity(value: string | null | undefined): KnowledgeMemorySensitivity {
  if (value === undefined || value === null || !value.trim()) return 'normal'
  if (value === 'normal' || value === 'sensitive') return value
  throw new KnowledgeRepositoryDataError('A memory sensitivity value is invalid.')
}

function normalizeMemoryLogicalKey(value: string, label: string): string {
  const normalized = knowledgeMemoryLogicalKey(value)
  if (!normalized || normalized.length > MAX_MEMORY_FACT_FIELD_LENGTH) {
    throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  }
  return normalized
}

function normalizeMemoryComparableValue(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase()
}

function sameMemoryLogicalValue(left: KnowledgeMemoryRecord, right: KnowledgeMemoryRecord): boolean {
  if (!left.subject || !left.key || !right.subject || !right.key) return false
  return left.scope.kind === right.scope.kind &&
    left.scope.id === right.scope.id &&
    normalizeMemoryLogicalKey(left.subject, 'memory subject') === normalizeMemoryLogicalKey(right.subject, 'memory subject') &&
    normalizeMemoryLogicalKey(left.key, 'memory key') === normalizeMemoryLogicalKey(right.key, 'memory key') &&
    normalizeMemoryComparableValue(left.value ?? '') === normalizeMemoryComparableValue(right.value ?? '')
}

function clearMemoryRelations(record: KnowledgeMemoryRecord): KnowledgeMemoryRecord {
  const copy = { ...record }
  delete copy.supersedesId
  delete copy.conflictWithId
  return copy
}

function memorySearchText(record: KnowledgeMemoryRecord): string {
  return [record.content, record.subject, record.key, record.value].filter(Boolean).join('\n')
}

async function readMemoryById(
  database: SqliteExecutor,
  id: string,
  signal: AbortSignal | undefined,
): Promise<KnowledgeMemoryRecord | undefined> {
  const row = await database.getFirst<Record<string, unknown>>(
    `SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id = ? LIMIT 1`,
    [id],
  )
  throwIfAborted(signal)
  return row ? normalizeMemoryRow(row) : undefined
}

async function findIdenticalImport(
  transaction: SqliteExecutor, document: KnowledgeDocumentRecord, chunks: readonly KnowledgeChunkRecord[], signal?: AbortSignal,
): Promise<KnowledgeDocumentRecord | undefined> {
  if (!document.contentHash || !chunks.length || isSelfTestDocument(document.id)) return
  throwIfAborted(signal)
  const candidates = await transaction.getAll<Record<string, unknown>>(
    `SELECT ${DOCUMENT_SELECT_COLUMNS} FROM knowledge_documents
     WHERE contentHash = ? AND title = ? AND chunkCount = ? AND sourceUri IS ? AND rawPath IS ?
       AND chunkCount = (SELECT COUNT(*) FROM knowledge_chunks WHERE documentId = knowledge_documents.id)
     ORDER BY (status = 'ready') DESC, updatedAt DESC, id ASC`,
    [document.contentHash, document.title, chunks.length, document.sourceUri ?? null, document.rawPath ?? null],
  )
  throwIfAborted(signal)
  if (!candidates.length) return
  // The marker only narrows candidates. Compare the actual source in bounded, ordered reads;
  // retrieval hits, generated IDs and index metadata are not part of its identity.
  const ordered = [...chunks].sort((a, b) => a.ordinal - b.ordinal)
  for (const candidate of candidates) {
    const saved = normalizeDocumentRow(candidate)
    if (isSelfTestDocument(saved.id)) continue
    let offset = 0
    while (offset < ordered.length) {
      const count = Math.min(IMPORT_COMPARE_BATCH_SIZE, ordered.length - offset)
      const rows = await transaction.getAll<{ ordinal: number; title: string; content: string }>(
        'SELECT ordinal, title, content FROM knowledge_chunks WHERE documentId = ? AND ordinal >= ? ORDER BY ordinal ASC LIMIT ?',
        [saved.id, ordered[offset].ordinal, count],
      )
      throwIfAborted(signal)
      if (rows.length !== count || rows.some((row, index) => {
        const expected = ordered[offset + index]
        return row.ordinal !== expected.ordinal || row.title !== expected.title || row.content !== expected.content
      })) break
      offset += count
    }
    if (offset === ordered.length) return saved
  }
}

async function readDocumentById(
  database: SqliteExecutor,
  id: string,
  signal: AbortSignal | undefined,
): Promise<KnowledgeDocumentRecord | undefined> {
  const row = await database.getFirst<Record<string, unknown>>(
    `SELECT id, title, mimeType, size, chunkCount, status, error, sourceUri, rawPath,
            contentHash, createdAt, updatedAt
     FROM knowledge_documents WHERE id = ? LIMIT 1`,
    [id],
  )
  throwIfAborted(signal)
  return row ? normalizeDocumentRow(row) : undefined
}

async function readActiveMemoryForLogicalKey(
  database: SqliteExecutor,
  record: KnowledgeMemoryRecord,
  signal: AbortSignal | undefined,
): Promise<KnowledgeMemoryRecord | undefined> {
  if (!record.subject || !record.key) return undefined
  const row = await database.getFirst<Record<string, unknown>>(
    `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM memories
      WHERE status = 'active'
        AND scopeKind = ?
        AND scopeId = ?
        AND normalizedSubject = ?
        AND normalizedKey = ?
        AND id <> ?
      LIMIT 1`,
    [
      record.scope.kind,
      record.scope.id,
      normalizeMemoryLogicalKey(record.subject, 'memory subject'),
      normalizeMemoryLogicalKey(record.key, 'memory key'),
      record.id,
    ],
  )
  throwIfAborted(signal)
  return row ? normalizeMemoryRow(row) : undefined
}

async function resolveMemoryWrite(
  database: SqliteExecutor,
  incoming: KnowledgeMemoryRecord,
  now: number,
  signal: AbortSignal | undefined,
): Promise<KnowledgeMemoryRecord> {
  const active = await readActiveMemoryForLogicalKey(database, incoming, signal)
  if (!active) return incoming
  if (sameMemoryLogicalValue(active, incoming)) {
    return mergeMemoryRecords(active, {
      ...incoming,
      status: 'active',
      lastConfirmedAt: now,
    }, now)
  }
  if (incoming.status === 'active' && incoming.supersedesId === active.id) {
    await writeMemoryRecord(database, {
      ...active,
      status: 'superseded',
      updatedAt: now,
    }, signal)
    return {
      ...clearMemoryRelations(incoming),
      status: 'active',
      supersedesId: active.id,
      lastConfirmedAt: now,
      updatedAt: now,
    }
  }
  return {
    ...clearMemoryRelations(incoming),
    status: 'pending',
    conflictWithId: active.id,
  }
}

function resolveMemoryCollectionWrite(
  memories: KnowledgeMemoryRecord[],
  incoming: KnowledgeMemoryRecord,
  now: number,
): KnowledgeMemoryRecord {
  const activeIndex = incoming.subject && incoming.key
    ? memories.findIndex((memory) => memory.status === 'active' && memory.id !== incoming.id && sameMemoryLogicalValue(memory, incoming))
    : -1
  if (activeIndex >= 0) {
    const active = memories[activeIndex]
    if (sameMemoryLogicalValue(active, incoming)) {
      const merged = mergeMemoryRecords(active, { ...incoming, status: 'active', lastConfirmedAt: now }, now)
      memories[activeIndex] = merged
      return merged
    }
  }

  const conflictingIndex = incoming.subject && incoming.key
    ? memories.findIndex((memory) =>
      memory.status === 'active' &&
      memory.id !== incoming.id &&
      memory.subject !== undefined && memory.key !== undefined &&
      memory.scope.kind === incoming.scope.kind &&
      memory.scope.id === incoming.scope.id &&
      normalizeMemoryLogicalKey(memory.subject ?? '', 'memory subject') === normalizeMemoryLogicalKey(incoming.subject!, 'memory subject') &&
      normalizeMemoryLogicalKey(memory.key ?? '', 'memory key') === normalizeMemoryLogicalKey(incoming.key!, 'memory key'))
    : -1
  if (conflictingIndex < 0) return incoming
  const active = memories[conflictingIndex]
  if (incoming.status === 'active' && incoming.supersedesId === active.id) {
    memories[conflictingIndex] = { ...active, status: 'superseded', updatedAt: now }
    return { ...clearMemoryRelations(incoming), status: 'active', supersedesId: active.id, lastConfirmedAt: now, updatedAt: now }
  }
  return { ...clearMemoryRelations(incoming), status: 'pending', conflictWithId: active.id }
}

function normalizeMemoryRow(value: unknown): KnowledgeMemoryRecord {
  const parsed = v.safeParse(memoryRowSchema, value)
  if (!parsed.success) throw new KnowledgeRepositoryDataError('A persisted memory record is invalid.')
  const row = parsed.output
  const sourceKind = normalizeMemorySourceKind(row.sourceKind)
  const scope = normalizeMemoryScope(row.scopeKind, row.scopeId, row.conversationId)
  const fact = normalizeMemoryFactFields(row.subject, row.factKey, row.factValue)
  const sourceMessageIds = parseMemorySourceMessageIds(row.sourceMessageIdsJson)
  const validFrom = optionalTimestamp(row.validFrom, 'memory valid-from timestamp')
  const validUntil = optionalTimestamp(row.validUntil, 'memory valid-until timestamp')
  if (validFrom !== undefined && validUntil !== undefined && validUntil <= validFrom) {
    throw new KnowledgeRepositoryDataError('A memory validity interval is invalid.')
  }
  return {
    schema: KNOWLEDGE_MEMORY_RECORD_SCHEMA,
    id: normalizeIdentifier(row.id, 'memory id'),
    content: normalizeMemoryContent(row.content),
    status: normalizeMemoryStatus(row.status),
    scope,
    ...fact,
    sensitivity: normalizeMemorySensitivity(row.sensitivity),
    sourceMessageIds,
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(validUntil === undefined ? {} : { validUntil }),
    ...(optionalText(row.supersedesId, 'memory superseded id', 256) === undefined ? {} : { supersedesId: optionalText(row.supersedesId, 'memory superseded id', 256) }),
    ...(optionalText(row.conflictWithId, 'memory conflict id', 256) === undefined ? {} : { conflictWithId: optionalText(row.conflictWithId, 'memory conflict id', 256) }),
    ...(optionalText(row.conversationId, 'memory conversation id', 256) === undefined ? {} : { conversationId: optionalText(row.conversationId, 'memory conversation id', 256) }),
    sourceKind,
    ...(optionalText(row.sourceDetail, 'memory source detail', 512) === undefined ? {} : { sourceDetail: optionalText(row.sourceDetail, 'memory source detail', 512) }),
    ...(optionalConfidence(row.confidence) === undefined ? {} : { confidence: optionalConfidence(row.confidence) }),
    ...(optionalTimestamp(row.lastHitAt, 'memory last-hit timestamp') === undefined ? {} : { lastHitAt: optionalTimestamp(row.lastHitAt, 'memory last-hit timestamp') }),
    ...(optionalTimestamp(row.lastConfirmedAt, 'memory last-confirmed timestamp') === undefined ? {} : { lastConfirmedAt: optionalTimestamp(row.lastConfirmedAt, 'memory last-confirmed timestamp') }),
    createdAt: assertTimestamp(row.createdAt, 'memory creation timestamp'),
    updatedAt: assertTimestamp(row.updatedAt, 'memory update timestamp'),
  }
}

function normalizeMemorySearchRow(value: unknown): { hit: KnowledgeMemorySearchHit; retrievalRevision: string } {
  const parsed = v.safeParse(memorySearchRowSchema, value)
  if (!parsed.success) throw new KnowledgeRepositoryDataError('A persisted memory search row is invalid.')
  return {
    hit: {
      ...normalizeMemoryRow(parsed.output),
      score: assertFiniteNumber(parsed.output.score, 'memory FTS score'),
    },
    retrievalRevision: parsed.output.retrievalRevision,
  }
}

function memoryRankScore(memory: KnowledgeMemorySearchHit, now: number): number {
  const ageDays = Math.max(0, (now - memory.createdAt) / 86_400_000)
  const recencyBoost = Math.exp(-ageDays / 30)
  const confidence = memory.confidence ?? defaultMemoryConfidence(memory.sourceKind)
  const confidencePenalty = 1 + (1 - confidence) * 0.3
  // FTS5 BM25 is negative: smaller values are stronger matches. Preserve that
  // ordering while reducing the weight of older or less-confident memories.
  return (memory.score * Math.max(recencyBoost, 0.05)) / confidencePenalty
}

function memoryReplacementsById(imported: readonly KnowledgeMemoryRecord[]) {
  const replacements = new Map<string, KnowledgeMemoryRecord>()
  for (const incoming of imported) {
    const existing = replacements.get(incoming.id)
    if (existing) assertMatchingMemoryImportScope(existing, incoming)
    replacements.set(incoming.id, incoming)
  }
  return replacements
}

function memoryMergeGroup({ scope, subject, key, content }: KnowledgeMemoryRecord): string {
  return subject && key
    ? JSON.stringify([scope.kind, scope.id, knowledgeMemoryLogicalKey(subject), knowledgeMemoryLogicalKey(key)])
    : JSON.stringify([scope.kind, scope.id, content])
}

function findMemoryDuplicateIndex(
  memories: readonly KnowledgeMemoryRecord[],
  incoming: KnowledgeMemoryRecord,
): number {
  const byId = memories.findIndex((memory) => memory.id === incoming.id)
  if (byId >= 0) {
    assertMatchingMemoryImportScope(memories[byId], incoming)
    return byId
  }
  let match = -1
  for (let index = 0; index < memories.length; index += 1) {
    const existing = memories[index]
    if (existing.scope.kind !== incoming.scope.kind || existing.scope.id !== incoming.scope.id) continue
    if (!sameMemoryLogicalValue(existing, incoming)) {
      if (existing.subject !== undefined || incoming.subject !== undefined || existing.key !== undefined || incoming.key !== undefined) continue
      if (existing.content !== incoming.content) continue
    }
    if (match < 0 || compareMemoryMergePriority(memories[index], memories[match]) < 0) match = index
  }
  return match
}

function assertMatchingMemoryImportScope(existing: KnowledgeMemoryRecord, incoming: KnowledgeMemoryRecord): void {
  if (existing.scope.kind !== incoming.scope.kind || existing.scope.id !== incoming.scope.id) {
    throw new KnowledgeImportOwnershipError('memory')
  }
}

function compareMemoryMergePriority(left: KnowledgeMemoryRecord, right: KnowledgeMemoryRecord): number {
  return memoryStatusMergeRank(left.status) - memoryStatusMergeRank(right.status) ||
    memorySourceKindSortRank(left.sourceKind) - memorySourceKindSortRank(right.sourceKind) ||
    right.updatedAt - left.updatedAt
}

function mergeMemoryRecords(
  existing: KnowledgeMemoryRecord,
  incoming: KnowledgeMemoryRecord,
  now: number,
): KnowledgeMemoryRecord {
  const sourceKind = strongerMemorySourceKind(existing.sourceKind, incoming.sourceKind)
  const sourceMessageIds = Array.from(new Set([...existing.sourceMessageIds, ...incoming.sourceMessageIds]))
  return {
    schema: KNOWLEDGE_MEMORY_RECORD_SCHEMA,
    id: existing.id,
    content: existing.content,
    status: mergeMemoryStatus(existing.status, incoming.status),
    scope: existing.scope,
    ...(existing.subject ?? incoming.subject ? { subject: existing.subject ?? incoming.subject } : {}),
    ...(existing.key ?? incoming.key ? { key: existing.key ?? incoming.key } : {}),
    ...(existing.value ?? incoming.value ? { value: existing.value ?? incoming.value } : {}),
    sensitivity: existing.sensitivity === 'sensitive' || incoming.sensitivity === 'sensitive' ? 'sensitive' : 'normal',
    sourceMessageIds,
    ...(maxOptionalTimestamp(existing.validFrom, incoming.validFrom) === undefined ? {} : { validFrom: maxOptionalTimestamp(existing.validFrom, incoming.validFrom) }),
    ...(maxOptionalTimestamp(existing.validUntil, incoming.validUntil) === undefined ? {} : { validUntil: maxOptionalTimestamp(existing.validUntil, incoming.validUntil) }),
    ...(incoming.supersedesId ?? existing.supersedesId ? { supersedesId: incoming.supersedesId ?? existing.supersedesId } : {}),
    ...(incoming.conflictWithId ?? existing.conflictWithId ? { conflictWithId: incoming.conflictWithId ?? existing.conflictWithId } : {}),
    ...(existing.conversationId ?? incoming.conversationId
      ? { conversationId: existing.conversationId ?? incoming.conversationId }
      : {}),
    sourceKind,
    ...(mergeMemorySourceDetails(existing.sourceDetail, incoming.sourceDetail) === undefined
      ? {}
      : { sourceDetail: mergeMemorySourceDetails(existing.sourceDetail, incoming.sourceDetail) }),
    confidence: Math.max(
      existing.confidence ?? defaultMemoryConfidence(existing.sourceKind),
      incoming.confidence ?? defaultMemoryConfidence(incoming.sourceKind),
    ),
    ...(maxOptionalTimestamp(existing.lastHitAt, incoming.lastHitAt) === undefined
      ? {}
      : { lastHitAt: maxOptionalTimestamp(existing.lastHitAt, incoming.lastHitAt) }),
    ...(maxOptionalTimestamp(existing.lastConfirmedAt, incoming.lastConfirmedAt) === undefined ? {} : { lastConfirmedAt: maxOptionalTimestamp(existing.lastConfirmedAt, incoming.lastConfirmedAt) }),
    createdAt: Math.min(existing.createdAt, incoming.createdAt),
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt, now),
  }
}

function mergeMemoryStatus(left: KnowledgeMemoryStatus, right: KnowledgeMemoryStatus): KnowledgeMemoryStatus {
  if (left === 'active' || right === 'active') return 'active'
  if (left === 'pending' || right === 'pending') return 'pending'
  if (left === 'superseded' || right === 'superseded') return 'superseded'
  return 'disabled'
}

function memoryStatusMergeRank(status: KnowledgeMemoryStatus): number {
  if (status === 'active') return 0
  if (status === 'pending') return 1
  if (status === 'superseded') return 2
  return 3
}

function strongerMemorySourceKind(
  left: KnowledgeMemorySourceKind,
  right: KnowledgeMemorySourceKind,
): KnowledgeMemorySourceKind {
  return memorySourceKindRank(left) >= memorySourceKindRank(right) ? left : right
}

function memorySourceKindSortRank(sourceKind: KnowledgeMemorySourceKind): number {
  return 5 - memorySourceKindRank(sourceKind)
}

function memorySourceKindRank(sourceKind: KnowledgeMemorySourceKind): number {
  switch (sourceKind) {
    case 'manual':
      return 5
    case 'deterministic':
      return 4
    case 'model':
      return 3
    case 'imported':
      return 2
    case 'legacy':
    default:
      return 1
  }
}

function mergeMemorySourceDetails(...values: Array<string | undefined>): string | undefined {
  const parts: string[] = []
  for (const value of values) {
    const detail = value?.replace(/\s+/g, ' ').trim()
    if (detail && !parts.includes(detail)) parts.push(detail)
  }
  return parts.length ? parts.join('; ') : undefined
}

function maxOptionalTimestamp(...values: Array<number | undefined>): number | undefined {
  const timestamps = values.filter((value): value is number => typeof value === 'number')
  return timestamps.length ? Math.max(...timestamps) : undefined
}

function defaultMemoryConfidence(sourceKind: KnowledgeMemorySourceKind): number {
  switch (sourceKind) {
    case 'manual':
      return 1
    case 'deterministic':
      return 0.82
    case 'model':
      return 0.68
    case 'imported':
      return 0.74
    case 'legacy':
    default:
      return 0.5
  }
}

function normalizeDocumentRow(value: unknown): KnowledgeDocumentRecord {
  const parsed = v.safeParse(documentRowSchema, value)
  if (!parsed.success) throw new KnowledgeRepositoryDataError('A persisted knowledge document is invalid.')
  const row = parsed.output
  const error = optionalText(row.error, 'document error', KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH)
  return {
    schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
    id: normalizeIdentifier(row.id, 'document id'),
    title: normalizeRequiredText(row.title, 'document title', MAX_DOCUMENT_TITLE_LENGTH),
    mimeType: normalizeRequiredText(row.mimeType, 'document MIME type', 256),
    size: assertNonNegativeInteger(row.size, 'document size'),
    chunkCount: assertNonNegativeInteger(row.chunkCount, 'document chunk count'),
    status: normalizeDocumentStatus(row.status),
    ...(error === undefined ? {} : { error }),
    ...(optionalText(row.sourceUri, 'document source URI', MAX_DOCUMENT_SOURCE_LENGTH) === undefined ? {} : { sourceUri: optionalText(row.sourceUri, 'document source URI', MAX_DOCUMENT_SOURCE_LENGTH) }),
    ...(optionalText(row.rawPath, 'document raw path', MAX_DOCUMENT_SOURCE_LENGTH) === undefined ? {} : { rawPath: optionalText(row.rawPath, 'document raw path', MAX_DOCUMENT_SOURCE_LENGTH) }),
    ...(optionalText(row.contentHash, 'document content hash', 512) === undefined ? {} : { contentHash: optionalText(row.contentHash, 'document content hash', 512) }),
    createdAt: assertTimestamp(row.createdAt, 'document creation timestamp'),
    updatedAt: assertTimestamp(row.updatedAt, 'document update timestamp'),
  }
}

function normalizeDocumentRecord(value: KnowledgeDocumentRecord): KnowledgeDocumentRecord {
  if (value.schema !== KNOWLEDGE_DOCUMENT_RECORD_SCHEMA) {
    throw new KnowledgeRepositoryDataError('A knowledge document schema is invalid.')
  }
  return normalizeDocumentRow(value)
}

function normalizeChunkRow(value: unknown): KnowledgeChunkRecord {
  const parsed = v.safeParse(chunkRowSchema, value)
  if (!parsed.success) throw new KnowledgeRepositoryDataError('A persisted knowledge chunk is invalid.')
  const row = parsed.output
  return {
    schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA,
    id: normalizeIdentifier(row.id, 'chunk id'),
    documentId: normalizeIdentifier(row.documentId, 'chunk document id'),
    title: normalizeRequiredText(row.title, 'chunk title', MAX_DOCUMENT_TITLE_LENGTH),
    content: normalizeRequiredText(row.content, 'chunk content', MAX_CHUNK_CONTENT_LENGTH),
    ordinal: assertNonNegativeInteger(row.ordinal, 'chunk ordinal'),
    ...(optionalNonNegativeInteger(row.chunkIndex, 'chunk index') === undefined ? {} : { chunkIndex: optionalNonNegativeInteger(row.chunkIndex, 'chunk index') }),
    ...(optionalNonNegativeInteger(row.sentenceStart, 'chunk sentence start') === undefined ? {} : { sentenceStart: optionalNonNegativeInteger(row.sentenceStart, 'chunk sentence start') }),
    ...(optionalNonNegativeInteger(row.sentenceEnd, 'chunk sentence end') === undefined ? {} : { sentenceEnd: optionalNonNegativeInteger(row.sentenceEnd, 'chunk sentence end') }),
    ...(optionalText(row.semanticBoundary, 'chunk semantic boundary', 128) === undefined ? {} : { semanticBoundary: optionalText(row.semanticBoundary, 'chunk semantic boundary', 128) }),
    ...(parseOptionalStringArray(row.headingPathJson, 'chunk heading path') === undefined ? {} : { headingPath: parseOptionalStringArray(row.headingPathJson, 'chunk heading path') }),
    ...(parseOptionalStringArray(row.entitiesJson, 'chunk entities') === undefined ? {} : { entities: parseOptionalStringArray(row.entitiesJson, 'chunk entities') }),
    ...(parseOptionalStringArray(row.relationsJson, 'chunk relations') === undefined ? {} : { relations: parseOptionalStringArray(row.relationsJson, 'chunk relations') }),
    ...(optionalText(row.summaryNodeId, 'chunk summary node id', 512) === undefined ? {} : { summaryNodeId: optionalText(row.summaryNodeId, 'chunk summary node id', 512) }),
    ...(optionalText(row.parentChunkId, 'chunk parent chunk id', 512) === undefined ? {} : { parentChunkId: optionalText(row.parentChunkId, 'chunk parent chunk id', 512) }),
    ...(optionalQualityScore(row.qualityScore) === undefined ? {} : { qualityScore: optionalQualityScore(row.qualityScore) }),
    ...(optionalText(row.embeddingModelId, 'chunk embedding model id', 512) === undefined ? {} : { embeddingModelId: optionalText(row.embeddingModelId, 'chunk embedding model id', 512) }),
    ...(parseOptionalNumberRecord(row.rerankSignalsJson, 'chunk rerank signals') === undefined ? {} : { rerankSignals: parseOptionalNumberRecord(row.rerankSignalsJson, 'chunk rerank signals') }),
    ...(optionalEmbeddingProvider(row.embeddingProvider) === undefined ? {} : { embeddingProvider: optionalEmbeddingProvider(row.embeddingProvider) }),
    ...(optionalTimestamp(row.lastHitAt, 'chunk last-hit timestamp') === undefined ? {} : { lastHitAt: optionalTimestamp(row.lastHitAt, 'chunk last-hit timestamp') }),
    createdAt: assertTimestamp(row.createdAt, 'chunk creation timestamp'),
  }
}

function normalizeChunkRecord(value: KnowledgeChunkRecord): KnowledgeChunkRecord {
  if (value.schema !== KNOWLEDGE_CHUNK_RECORD_SCHEMA) {
    throw new KnowledgeRepositoryDataError('A knowledge chunk schema is invalid.')
  }
  return normalizeChunkRow({
    ...value,
    headingPathJson: serializeOptionalStringArray(value.headingPath),
    entitiesJson: serializeOptionalStringArray(value.entities),
    relationsJson: serializeOptionalStringArray(value.relations),
    rerankSignalsJson: serializeOptionalNumberRecord(value.rerankSignals),
  })
}

function normalizeFtsSearchRow(value: unknown): KnowledgeFtsSearchHit {
  const parsed = v.safeParse(ftsSearchRowSchema, value)
  if (!parsed.success) throw new KnowledgeRepositoryDataError('A persisted FTS search row is invalid.')
  const row = parsed.output
  return {
    id: normalizeIdentifier(row.id, 'chunk id'),
    retrievalRevision: row.retrievalRevision,
    documentId: normalizeIdentifier(row.documentId, 'chunk document id'),
    title: normalizeRequiredText(row.title, 'chunk title', MAX_DOCUMENT_TITLE_LENGTH),
    content: normalizeRequiredText(row.content, 'chunk content', MAX_CHUNK_CONTENT_LENGTH),
    ordinal: assertNonNegativeInteger(row.ordinal, 'chunk ordinal'),
    ...(optionalNonNegativeInteger(row.chunkIndex, 'chunk index') === undefined
      ? {}
      : { chunkIndex: optionalNonNegativeInteger(row.chunkIndex, 'chunk index') }),
    ...(optionalText(row.sourceUri, 'document source URI', MAX_DOCUMENT_SOURCE_LENGTH) === undefined
      ? {}
      : { sourceUri: optionalText(row.sourceUri, 'document source URI', MAX_DOCUMENT_SOURCE_LENGTH) }),
    ...(optionalText(row.rawPath, 'document raw path', MAX_DOCUMENT_SOURCE_LENGTH) === undefined
      ? {}
      : { rawPath: optionalText(row.rawPath, 'document raw path', MAX_DOCUMENT_SOURCE_LENGTH) }),
    score: assertFiniteNumber(row.score, 'FTS score'),
  }
}

function validateDocumentBundle(
  document: KnowledgeDocumentRecord,
  chunks: readonly KnowledgeChunkRecord[],
): void {
  if (document.chunkCount !== chunks.length) {
    throw new KnowledgeRepositoryDataError('The document chunk count does not match its chunk records.')
  }
  const ids = new Set<string>()
  const ordinals = new Set<number>()
  for (const chunk of chunks) {
    if (chunk.documentId !== document.id || ids.has(chunk.id) || ordinals.has(chunk.ordinal)) {
      throw new KnowledgeRepositoryDataError('The document chunk records are inconsistent.')
    }
    ids.add(chunk.id)
    ordinals.add(chunk.ordinal)
  }
}

function normalizeMemoryStatuses(statuses: readonly KnowledgeMemoryStatus[] | undefined): KnowledgeMemoryStatus[] {
  const input = statuses?.length ? statuses : ['pending', 'active', 'superseded', 'disabled']
  return Array.from(new Set(input.map(normalizeMemoryStatus)))
}

function normalizeMemoryStatus(value: string): KnowledgeMemoryStatus {
  if (value === 'pending' || value === 'active' || value === 'superseded' || value === 'disabled') return value
  throw new KnowledgeRepositoryDataError('A memory status is invalid.')
}

function normalizeMemorySourceKind(value: string | null | undefined): KnowledgeMemorySourceKind {
  if (value === undefined || value === null || !value.trim()) return 'legacy'
  if (value === 'manual' || value === 'deterministic' || value === 'model' || value === 'imported' || value === 'legacy') return value
  throw new KnowledgeRepositoryDataError('A memory source kind is invalid.')
}

function normalizeDocumentStatus(value: string): KnowledgeDocumentStatus {
  if (value === 'ready' || value === 'extracting' || value === 'error') return value
  throw new KnowledgeRepositoryDataError('A knowledge document status is invalid.')
}

function optionalEmbeddingProvider(value: string | null | undefined): KnowledgeEmbeddingProvider | undefined {
  if (value === undefined || value === null || !value.trim()) return undefined
  if (value === 'hash' || value === 'provider' || value === 'onnx') return value
  throw new KnowledgeRepositoryDataError('A chunk embedding provider is invalid.')
}

function normalizeIdentifier(value: string, label: string): string {
  return normalizeRequiredText(value, label, 512)
}

function normalizeRequiredText(value: string, label: string, limit: number): string {
  const text = value.trim()
  if (!text || text.length > limit) throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  return text
}

function normalizeMemoryContent(value: string): string {
  return normalizeRequiredText(value.replace(/\s+/g, ' '), 'memory content', MAX_MEMORY_CONTENT_LENGTH)
}

function optionalText(value: string | null | undefined, label: string, limit: number): string | undefined {
  if (value === undefined || value === null) return undefined
  const text = value.trim()
  if (!text) return undefined
  if (text.length > limit) throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  return text
}

function assertTimestamp(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  return value
}

function optionalTimestamp(value: number | null | undefined, label: string): number | undefined {
  if (value === undefined || value === null) return undefined
  return assertTimestamp(value, label)
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  return value
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > Math.floor(Number.MAX_SAFE_INTEGER / 4)) {
    throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  }
  return value
}

function assertFiniteNumber(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  return value
}

function optionalNonNegativeInteger(value: number | null | undefined, label: string): number | undefined {
  if (value === undefined || value === null) return undefined
  return assertNonNegativeInteger(value, label)
}

function optionalConfidence(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new KnowledgeRepositoryDataError('A memory confidence value is invalid.')
  return value
}

function optionalQualityScore(value: number | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new KnowledgeRepositoryDataError('A chunk quality score is invalid.')
  return value
}

function parseOptionalStringArray(value: string | null | undefined, label: string): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_METADATA_ITEMS) {
    throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  }
  return parsed.map((item) => {
    if (typeof item !== 'string') throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
    return normalizeRequiredText(item, label, KNOWLEDGE_CHUNK_METADATA_ITEM_MAX_LENGTH)
  })
}

function parseOptionalNumberRecord(value: string | null | undefined, label: string): Readonly<Record<string, number>> | undefined {
  if (value === undefined || value === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  }
  if (!isRecord(parsed) || Object.keys(parsed).length > MAX_METADATA_ITEMS) {
    throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
  }
  const result: Record<string, number> = {}
  for (const [key, entry] of Object.entries(parsed)) {
    const normalizedKey = normalizeRequiredText(key, label, 128)
    if (typeof entry !== 'number' || !Number.isFinite(entry)) {
      throw new KnowledgeRepositoryDataError(`The ${label} is invalid.`)
    }
    result[normalizedKey] = entry
  }
  return result
}

function serializeOptionalStringArray(value: readonly string[] | undefined): string | null {
  return value === undefined ? null : JSON.stringify(value)
}

function serializeOptionalNumberRecord(value: Readonly<Record<string, number>> | undefined): string | null {
  return value === undefined ? null : JSON.stringify(value)
}

function normalizeFtsSearchQuery(value: string): string {
  const query = value.trim()
  if (query.length > MAX_FTS_QUERY_LENGTH) {
    throw new KnowledgeRepositoryDataError('The FTS search query is invalid.')
  }
  return query
}

function buildFtsQuery(query: string): string {
  const words = tokenizeFtsQuery(query).slice(0, 16)
  if (!words.length) return ''
  return words.map((word) => `"${word}"`).join(' OR ')
}

function likeSearchPattern(term: string): string {
  return `%${term.toLowerCase()}%`
}

async function resolveSqliteKnowledgeSearchMode(database: SqliteExecutor): Promise<SqliteKnowledgeSearchMode> {
  const row = await database.getFirst<SqliteCompileOptionRow>(
    "SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled",
  )
  if (!row || row.enabled === undefined || row.enabled === null) return 'fts5'
  return Number(row.enabled) === 1 ? 'fts5' : 'plain'
}

async function ensureKnowledgeSearchTables(
  database: SqliteExecutor,
  mode: SqliteKnowledgeSearchMode,
): Promise<void> {
  await database.exec(mode === 'fts5'
    ? `
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, content);
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(id UNINDEXED, documentId UNINDEXED, title UNINDEXED, content);
    `
    : `
      CREATE TABLE IF NOT EXISTS memory_fts (
        id TEXT PRIMARY KEY NOT NULL,
        content TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS knowledge_fts (
        id TEXT PRIMARY KEY NOT NULL,
        documentId TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL
      );
    `)
  await database.exec(`
    DELETE FROM memory_fts;
    INSERT INTO memory_fts (id, content)
    SELECT memory.id,
           memory.content || char(10) || coalesce(memory.subject, '') || char(10) ||
           coalesce(memory.factKey, '') || char(10) || coalesce(memory.factValue, '')
    FROM memories AS memory;
    INSERT INTO knowledge_fts (id, documentId, title, content)
    SELECT chunk.id, chunk.documentId, chunk.title, chunk.content
    FROM knowledge_chunks AS chunk
    WHERE NOT EXISTS (SELECT 1 FROM knowledge_fts AS indexed WHERE indexed.id = chunk.id);
  `)
}

function tokenizeFtsQuery(query: string): string[] {
  const normalized = query
    .replace(/["'`]/g, ' ')
    .replace(/[_/\\|.,;:!?()[\]{}<>+=*&^%$#@~，。！？；：（）【】《》、]/g, ' ')
    .toLowerCase()
  const matches = normalized.match(/[a-z0-9]+|[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) ?? []
  const tokens = new Set<string>()
  for (const match of matches) {
    if (/^[a-z0-9]+$/.test(match)) {
      if (match.length >= 2) tokens.add(match)
      continue
    }
    if (match.length <= 2) {
      tokens.add(match)
      continue
    }
    for (let index = 0; index < match.length - 1; index += 1) {
      tokens.add(match.slice(index, index + 2))
    }
  }
  return [...tokens].filter((token) => token.length >= 2)
}

// unicode61 treats uninterrupted CJK as a whole token. Keep that token, but
// add matching bigrams to the disposable FTS projection; canonical text stays exact.
function toFtsIndexText(text: string): string {
  return text.replace(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{3,}/g, run => {
    const pairs: string[] = []
    for (let i = 0; i < run.length - 1; i += 1) pairs.push(run.slice(i, i + 2))
    return `${run} ${pairs.join(' ')}`
  })
}

async function rebuildMultilingualSearchIndexes(database: SqliteExecutor): Promise<void> {
  // Bounded batches inside the migration transaction: failure rolls back both
  // projections and the version marker, without changing a user's source records.
  await database.exec('DELETE FROM memory_fts; DELETE FROM knowledge_fts;')
  let cursor = ''
  while (true) {
    const rows = await database.getAll<{ id: string; content: string }>(
      `SELECT id, content || char(10) || coalesce(subject, '') || char(10) ||
         coalesce(factKey, '') || char(10) || coalesce(factValue, '') AS content
       FROM memories WHERE id > ? ORDER BY id LIMIT 128`, [cursor],
    )
    if (!rows.length) break
    for (const row of rows) await database.run('INSERT INTO memory_fts (id, content) VALUES (?, ?)', [row.id, toFtsIndexText(row.content)])
    cursor = rows[rows.length - 1].id
  }
  cursor = ''
  while (true) {
    const rows = await database.getAll<{ id: string; documentId: string; title: string; content: string }>(
      'SELECT id, documentId, title, content FROM knowledge_chunks WHERE id > ? ORDER BY id LIMIT 128', [cursor],
    )
    if (!rows.length) break
    for (const row of rows) await database.run(
      'INSERT INTO knowledge_fts (id, documentId, title, content) VALUES (?, ?, ?, ?)',
      [row.id, row.documentId, row.title, toFtsIndexText(`${row.title}\n${row.content}`)],
    )
    cursor = rows[rows.length - 1].id
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new KnowledgeRepositoryCancelledError()
}

function createSystemIdGenerator(clock: Clock): IdGenerator {
  let sequence = 0
  return {
    next(prefix) {
      sequence += 1
      return `${prefix}-${clock.now().toString(36)}-${sequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    },
  }
}

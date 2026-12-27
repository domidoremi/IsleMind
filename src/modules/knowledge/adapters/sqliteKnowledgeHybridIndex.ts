import { systemClock, type Clock } from '@/core'
import {
  applySqliteMigrations,
  type SqliteDatabase,
  type SqliteDatabaseProvider,
  type SqliteExecutor,
  type SqliteValue,
} from '@/platform/storage'
import * as v from 'valibot'
import type {
  KnowledgeChunkHitReference,
  KnowledgeChunkRecord,
  KnowledgeDocumentIndexPort,
  KnowledgeDocumentRepository,
  KnowledgeFtsSearchHit,
  KnowledgeFtsSearchPort,
  KnowledgeRepositoryOperationOptions,
} from '../contracts'
import type {
  KnowledgeHybridSearchRequest,
} from '../application/knowledgeRetrievalUseCase'
import type {
  KnowledgeQueryEmbeddingUseCase,
  KnowledgeQueryEmbeddingMode,
} from '../application/knowledgeQueryEmbedding'
import {
  KNOWLEDGE_LOCAL_HASH_MODEL_ID,
  resolveKnowledgeEmbeddingWrite,
} from '../domain/embeddingPersistencePolicy'
import {
  createLocalKnowledgeEmbedding,
} from '../domain/localVectorIndex'
import { knowledgeReadinessTrigger, sqliteKnowledgeScope } from './sqliteKnowledgeScope'
import { fuseHybridKnowledgeCandidates } from '../domain/retrievalCandidateFusion'
import { rerankKnowledgeSources } from '../domain/retrievalReranking'
import { resolveKnowledgeVectorCandidate } from '../domain/vectorRetrievalCandidate'
import {
  createKnowledgeProviderEmbeddingCancelledJob,
  createKnowledgeProviderEmbeddingDoneJob,
  createKnowledgeProviderEmbeddingErrorJob,
  createKnowledgeProviderEmbeddingRunningJob,
  createKnowledgeProviderEmbeddingWrite,
  selectKnowledgeProviderEmbeddingCandidates,
  type KnowledgeProviderEmbeddingJobRecord,
} from '../domain/providerEmbeddingJobPolicy'

const MIGRATION_SCOPE = 'knowledge-hybrid-index'
const VECTOR_MIGRATION_VERSION = 1
const PROVIDER_JOB_MIGRATION_VERSION = 2
const SOURCE_LIFECYCLE_MIGRATION_VERSION = 3
const CACHE_REVISION_MIGRATION_VERSION = 4
const DOCUMENT_READINESS_MIGRATION_VERSION = 5
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000
const VECTOR_SCAN_PAGE_SIZE = 128
const MAX_QUERY_LENGTH = 16_384
const MAX_EMBEDDING_DIMENSION = 8_192
const retrievalRevisionSchema = v.pipe(v.string(), v.nonEmpty())

const vectorRowSchema = v.object({
  id: v.string(),
  retrievalRevision: retrievalRevisionSchema,
  documentId: v.string(),
  title: v.string(),
  content: v.string(),
  ordinal: v.number(),
  chunkIndex: v.nullish(v.number()),
  createdAt: v.number(),
  sourceUri: v.nullish(v.string()),
  rawPath: v.nullish(v.string()),
  embeddingJson: v.nullish(v.string()),
  source: v.nullish(v.string()),
  model: v.nullish(v.string()),
})

const cacheRowSchema = v.object({
  query: v.string(),
  resultJson: v.string(),
  expiresAt: v.number(),
  revision: retrievalRevisionSchema,
})

const cachedHitSchema = v.object({
  id: v.string(),
  retrievalRevision: retrievalRevisionSchema,
  documentId: v.string(),
  title: v.string(),
  content: v.string(),
  ordinal: v.number(),
  chunkIndex: v.optional(v.number()),
  createdAt: v.optional(v.number()),
  sourceUri: v.optional(v.string()),
  rawPath: v.optional(v.string()),
  score: v.number(),
  similarityScore: v.number(),
  ftsScore: v.optional(v.number()),
  vectorScore: v.optional(v.number()),
  retrievalMode: v.picklist(['fts', 'vector', 'hybrid']),
})

const embeddingJobRowSchema = v.object({
  id: v.string(),
  chunkId: v.string(),
  status: v.picklist(['running', 'done', 'error', 'cancelled']),
  source: v.literal('provider'),
  error: v.nullish(v.string()),
  updatedAt: v.number(),
})

const providerEmbeddingResultSchema = v.object({
  embedding: v.array(v.number()),
  model: v.string(),
})

interface PersistedVectorRow extends KnowledgeChunkHitReference {
  documentId: string
  title: string
  content: string
  ordinal: number
  chunkIndex?: number
  createdAt: number
  sourceUri?: string
  rawPath?: string
  embeddingJson?: string
  source?: string
  model?: string
}

interface HybridCandidate extends KnowledgeChunkHitReference {
  documentId: string
  title: string
  content: string
  ordinal: number
  chunkIndex?: number
  createdAt?: number
  sourceUri?: string
  rawPath?: string
  score?: number
  ftsScore?: number
  vectorScore?: number
  retrievalMode?: 'fts' | 'vector' | 'hybrid'
}

interface ValidatedEmbeddingChunk {
  id: string
  documentId: string
  content: string
}

interface PendingEmbeddingWrite {
  chunk: ValidatedEmbeddingChunk
  embedding: number[]
  source: 'local' | 'onnx'
  model: string
  status: 'ready' | 'fallback'
  error: string | null
  embeddingProvider: 'onnx' | 'hash'
}

export interface KnowledgeHybridSearchHit {
  id: string
  documentId: string
  title: string
  content: string
  ordinal: number
  chunkIndex?: number
  createdAt?: number
  sourceUri?: string
  rawPath?: string
  score: number
  similarityScore: number
  ftsScore?: number
  vectorScore?: number
  retrievalMode: 'fts' | 'vector' | 'hybrid'
}

type RevisionedHybridSearchHit = KnowledgeHybridSearchHit & KnowledgeChunkHitReference

export interface KnowledgeProviderEmbeddingState {
  configured: boolean
  supportsEmbeddings: boolean
}

export interface KnowledgeEmbeddingOperationOptions<Provider> {
  embeddingMode?: KnowledgeQueryEmbeddingMode
  localEmbeddingModelId?: string
  localEmbeddingModelSource?: 'bundled' | 'downloaded' | 'none'
  provider?: Provider
  signal: AbortSignal
}

export interface KnowledgeOnnxEmbeddingPort {
  model: string
  embed(text: string, options: { signal: AbortSignal }): Promise<unknown>
}

export interface KnowledgeOnnxEmbeddingPortRequest {
  embeddingMode?: KnowledgeQueryEmbeddingMode
  localEmbeddingModelId?: string
  localEmbeddingModelSource?: 'bundled' | 'downloaded' | 'none'
  signal: AbortSignal
}

export interface KnowledgeProviderChunkEmbeddingRequest<Provider> {
  provider: Provider
  chunkId: string
  text: string
  signal: AbortSignal
}

export interface KnowledgeProviderEmbeddingUnsupportedNotice<Provider> {
  provider: Provider
  signal: AbortSignal
}

export interface KnowledgeEmbeddingSynchronizationResult {
  chunkCount: number
  localCount: number
  onnxCount: number
  discarded: number
}

export interface KnowledgeProviderEmbeddingBatchResult {
  status: 'completed' | 'cancelled' | 'skipped'
  attempted: number
  succeeded: number
  failed: number
  cancelled: number
  /** Source removed/changed or a newer admitted attempt owns the result. */
  discarded: number
  skippedReason?: 'provider_not_configured' | 'provider_unsupported' | 'provider_adapter_unavailable'
}

export interface SqliteKnowledgeHybridIndexDependencies<Provider> {
  repository: KnowledgeDocumentRepository & KnowledgeFtsSearchPort
  queryEmbedding: KnowledgeQueryEmbeddingUseCase<Provider>
  resolveProviderEmbeddingState?(provider: Provider): KnowledgeProviderEmbeddingState
  resolveOnnxEmbeddingPort?(
    input: KnowledgeOnnxEmbeddingPortRequest,
  ): Promise<KnowledgeOnnxEmbeddingPort | undefined> | KnowledgeOnnxEmbeddingPort | undefined
  embedWithProvider?(input: KnowledgeProviderChunkEmbeddingRequest<Provider>): Promise<unknown>
  notifyProviderEmbeddingUnsupported?(
    input: KnowledgeProviderEmbeddingUnsupportedNotice<Provider>,
  ): void | Promise<void>
  /**
   * Required to cache provider-backed queries. Returning no key keeps those
   * queries uncached so credentials or provider routes cannot share results.
   */
  providerCacheKey?(provider: Provider): string | undefined
  clock?: Clock
  cacheTtlMs?: number
}

export interface KnowledgeHybridIndex<Provider> extends KnowledgeDocumentIndexPort {
  prepareDocumentDeletion(options?: KnowledgeRepositoryOperationOptions): Promise<void>
  synchronizeEmbeddings(
    chunks: readonly KnowledgeChunkRecord[],
    options: KnowledgeEmbeddingOperationOptions<Provider>,
  ): Promise<KnowledgeEmbeddingSynchronizationResult>
  upgradeProviderEmbeddings(
    chunks: readonly KnowledgeChunkRecord[],
    options: { provider: Provider; signal: AbortSignal },
  ): Promise<KnowledgeProviderEmbeddingBatchResult>
  listEmbeddingJobs(
    limit?: number,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<readonly KnowledgeProviderEmbeddingJobRecord[]>
  searchHybrid(input: KnowledgeHybridSearchRequest<Provider>): Promise<readonly KnowledgeHybridSearchHit[]>
  clearCache(options?: KnowledgeRepositoryOperationOptions): Promise<void>
  clearEmbeddings(options?: KnowledgeRepositoryOperationOptions): Promise<void>
  deleteDocumentEmbeddings(
    documentId: string,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<void>
}

export class KnowledgeHybridIndexDataError extends Error {
  constructor(message = 'Persisted knowledge index data is invalid.') {
    super(message)
    this.name = 'KnowledgeHybridIndexDataError'
  }
}

export class KnowledgeHybridIndexCancelledError extends Error {
  constructor() {
    super('Knowledge hybrid index operation was cancelled.')
    this.name = 'KnowledgeHybridIndexCancelledError'
  }
}

/**
 * Owns the SQLite-backed local-vector and hybrid-search path. It deliberately
 * reuses the existing chunk_embeddings and rag_query_cache tables so the
 * migration can replace the legacy driver without copying durable data.
 */
export function createSqliteKnowledgeHybridIndex<Provider = unknown>(
  databaseProvider: SqliteDatabaseProvider,
  dependencies: SqliteKnowledgeHybridIndexDependencies<Provider>,
): KnowledgeHybridIndex<Provider> {
  const clock = dependencies.clock ?? systemClock
  const cacheTtlMs = normalizeNonNegativeInteger(
    dependencies.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
    'cache TTL',
  )
  let initialized: Promise<SqliteDatabase> | undefined

  async function database(signal?: AbortSignal): Promise<SqliteDatabase> {
    throwIfAborted(signal)
    const pending: Promise<SqliteDatabase> = initialized ??= (async () => {
      // The canonical repository owns knowledge_documents/knowledge_chunks.
      // Touching it first makes migration order explicit without duplicating
      // its schema in this secondary-index adapter. Shared initialization must
      // survive cancellation of any individual caller waiting for it.
      await dependencies.repository.listDocuments()
      const value = await databaseProvider.get()
      await applySqliteMigrations(value, [
        {
          scope: MIGRATION_SCOPE,
          version: VECTOR_MIGRATION_VERSION,
          name: 'target-local-vector-and-hybrid-cache',
          async up(transaction) {
            await transaction.exec(`
              CREATE TABLE IF NOT EXISTS chunk_embeddings (
                chunkId TEXT PRIMARY KEY NOT NULL,
                embeddingJson TEXT NOT NULL,
                dimension INTEGER NOT NULL,
                source TEXT NOT NULL,
                model TEXT,
                updatedAt INTEGER NOT NULL,
                status TEXT NOT NULL,
                error TEXT
              );
              CREATE TABLE IF NOT EXISTS rag_query_cache (
                key TEXT PRIMARY KEY NOT NULL,
                query TEXT NOT NULL,
                resultJson TEXT NOT NULL,
                expiresAt INTEGER NOT NULL,
                createdAt INTEGER NOT NULL
              );
              CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_source_model
                ON chunk_embeddings(source, model);
              CREATE INDEX IF NOT EXISTS idx_rag_query_cache_expiry
                ON rag_query_cache(expiresAt);
            `)
          },
        },
        {
          scope: MIGRATION_SCOPE,
          version: PROVIDER_JOB_MIGRATION_VERSION,
          name: 'target-provider-embedding-jobs',
          async up(transaction) {
            await transaction.exec(`
              CREATE TABLE IF NOT EXISTS embedding_jobs (
                id TEXT PRIMARY KEY NOT NULL,
                chunkId TEXT NOT NULL,
                status TEXT NOT NULL,
                source TEXT NOT NULL,
                error TEXT,
                updatedAt INTEGER NOT NULL
              );
              CREATE INDEX IF NOT EXISTS idx_embedding_jobs_updated_at
                ON embedding_jobs(updatedAt DESC);
            `)
          },
        },
        {
          scope: MIGRATION_SCOPE,
          version: SOURCE_LIFECYCLE_MIGRATION_VERSION,
          name: 'source-bound-embedding-and-cache-lifecycle',
          async up(transaction) {
            // Secondary data follows canonical rows even when a different owner
            // performs replacement/restore. Source changes and invalidation share
            // one SQLite commit; no provider calls or canonical data are removed.
            await transaction.exec(`
              CREATE INDEX IF NOT EXISTS idx_embedding_jobs_chunk_id ON embedding_jobs(chunkId);
              DELETE FROM chunk_embeddings
                WHERE NOT EXISTS (SELECT 1 FROM knowledge_chunks WHERE id = chunk_embeddings.chunkId);
              DELETE FROM embedding_jobs
                WHERE NOT EXISTS (SELECT 1 FROM knowledge_chunks WHERE id = embedding_jobs.chunkId);
              DELETE FROM rag_query_cache;
              CREATE TRIGGER IF NOT EXISTS knowledge_hybrid_source_delete
                AFTER DELETE ON knowledge_chunks BEGIN
                  DELETE FROM chunk_embeddings WHERE chunkId = OLD.id;
                  DELETE FROM embedding_jobs WHERE chunkId = OLD.id;
                  DELETE FROM rag_query_cache;
                END;
              CREATE TRIGGER IF NOT EXISTS knowledge_hybrid_source_update
                AFTER UPDATE OF id, documentId, content ON knowledge_chunks
                WHEN OLD.id IS NOT NEW.id OR OLD.documentId IS NOT NEW.documentId OR OLD.content IS NOT NEW.content
                BEGIN
                  DELETE FROM chunk_embeddings WHERE chunkId IN (OLD.id, NEW.id);
                  DELETE FROM embedding_jobs WHERE chunkId IN (OLD.id, NEW.id);
                  DELETE FROM rag_query_cache;
                END;
              CREATE TRIGGER IF NOT EXISTS knowledge_hybrid_source_insert
                AFTER INSERT ON knowledge_chunks BEGIN
                  DELETE FROM rag_query_cache;
                END;
              CREATE TRIGGER IF NOT EXISTS knowledge_hybrid_source_metadata
                AFTER UPDATE OF title, ordinal, chunkIndex, createdAt ON knowledge_chunks BEGIN
                  DELETE FROM rag_query_cache;
                END;
              CREATE TRIGGER IF NOT EXISTS knowledge_hybrid_document_provenance
                AFTER UPDATE OF sourceUri, rawPath ON knowledge_documents BEGIN
                  DELETE FROM rag_query_cache;
                END;
            `)
          },
        },
        {
          scope: MIGRATION_SCOPE,
          version: CACHE_REVISION_MIGRATION_VERSION,
          name: 'corpus-bound-hybrid-cache',
          async up(transaction) {
            await transaction.exec(`
              CREATE TABLE IF NOT EXISTS knowledge_hybrid_cache_state (
                id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
                revision TEXT NOT NULL
              );
              INSERT OR IGNORE INTO knowledge_hybrid_cache_state VALUES (1, lower(hex(randomblob(16))));
              DELETE FROM rag_query_cache;
              CREATE TRIGGER knowledge_hybrid_cache_invalidate
                AFTER UPDATE OF revision ON knowledge_hybrid_cache_state BEGIN
                  DELETE FROM rag_query_cache;
                END;
            `)
            // Canonical revisions exclude hit counters and embedding bookkeeping.
            // Vector triggers also cover read repairs and other index instances.
            const changes = [
              ['source_insert', 'INSERT', 'knowledge_chunks'],
              ['source_delete', 'DELETE', 'knowledge_chunks'],
              ['source_revision', 'UPDATE OF retrievalRevision', 'knowledge_chunks'],
              ['document_provenance', 'UPDATE OF sourceUri, rawPath', 'knowledge_documents'],
              ['embedding_insert', 'INSERT', 'chunk_embeddings'],
              ['embedding_update', 'UPDATE', 'chunk_embeddings'],
              ['embedding_delete', 'DELETE', 'chunk_embeddings'],
            ] as const
            for (const [name, event, table] of changes) {
              await transaction.exec(`
                CREATE TRIGGER knowledge_hybrid_cache_${name} AFTER ${event} ON ${table} BEGIN
                  UPDATE knowledge_hybrid_cache_state SET revision = lower(hex(randomblob(16))) WHERE id = 1;
                END;
              `)
            }
          },
        },
        {
          scope: MIGRATION_SCOPE,
          version: DOCUMENT_READINESS_MIGRATION_VERSION,
          name: 'document-readiness-cache',
          async up(transaction) {
            await transaction.exec(knowledgeReadinessTrigger('knowledge_hybrid_cache_state'))
            await transaction.exec('UPDATE knowledge_hybrid_cache_state SET revision = lower(hex(randomblob(16))) WHERE id = 1')
          },
        },
      ])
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

  async function clearCache(
    options: KnowledgeRepositoryOperationOptions = {},
  ): Promise<void> {
    const value = await database(options.signal)
    await invalidateCache(value, options.signal)
  }

  async function invalidateCache(executor: SqliteExecutor, signal?: AbortSignal): Promise<void> {
    // Its trigger clears entries atomically, including when the cache is empty.
    await run(executor, 'UPDATE knowledge_hybrid_cache_state SET revision = lower(hex(randomblob(16))) WHERE id = 1', [], signal)
  }

  async function readCacheRevision(executor: SqliteExecutor, signal?: AbortSignal): Promise<string> {
    const row = await executor.getFirst<{ revision: unknown }>('SELECT revision FROM knowledge_hybrid_cache_state WHERE id = 1')
    throwIfAborted(signal)
    const parsed = v.safeParse(retrievalRevisionSchema, row?.revision)
    if (!parsed.success) throw new KnowledgeHybridIndexDataError()
    return parsed.output
  }

  async function synchronizeEmbeddings(
    chunks: readonly KnowledgeChunkRecord[],
    options: KnowledgeEmbeddingOperationOptions<Provider>,
  ): Promise<KnowledgeEmbeddingSynchronizationResult> {
    throwIfAborted(options.signal)
    const validatedChunks = validateEmbeddingChunks(chunks)
    let onnxPort: KnowledgeOnnxEmbeddingPort | undefined
    let onnxInitializationError: string | undefined
    if (
      options.embeddingMode !== 'provider'
      && options.localEmbeddingModelSource !== 'none'
      && dependencies.resolveOnnxEmbeddingPort
    ) {
      try {
        onnxPort = await raceWithAbort(
          Promise.resolve(dependencies.resolveOnnxEmbeddingPort({
            embeddingMode: options.embeddingMode,
            ...(options.localEmbeddingModelId === undefined ? {} : { localEmbeddingModelId: options.localEmbeddingModelId }),
            ...(options.localEmbeddingModelSource === undefined ? {} : { localEmbeddingModelSource: options.localEmbeddingModelSource }),
            signal: options.signal,
          })),
          options.signal,
        )
        if (onnxPort) normalizeEmbeddingModel(onnxPort.model)
      } catch (error) {
        throwCancellationIfAborted(options.signal)
        onnxInitializationError = normalizeEmbeddingError(error, 'ONNX embedding unavailable')
      }
    }

    const writes: PendingEmbeddingWrite[] = []
    let localCount = 0
    let onnxCount = 0
    for (const chunk of validatedChunks) {
      throwIfAborted(options.signal)
      const localEmbedding = createLocalKnowledgeEmbedding(chunk.content)
      let onnx: { embedding: number[]; model: string } | undefined
      let onnxError = onnxInitializationError
      if (onnxPort) {
        try {
          onnx = {
            embedding: normalizeEmbedding(await raceWithAbort(
              onnxPort.embed(chunk.content, { signal: options.signal }),
              options.signal,
            ) as readonly number[]),
            model: normalizeEmbeddingModel(onnxPort.model),
          }
        } catch (error) {
          throwCancellationIfAborted(options.signal)
          onnxError = normalizeEmbeddingError(error, 'ONNX embedding failed')
        }
      }
      const decision = resolveKnowledgeEmbeddingWrite({
        localEmbedding,
        ...(onnx === undefined ? {} : { onnx }),
        ...(onnxError === undefined ? {} : { onnxError }),
      })
      if (decision.source === 'onnx') onnxCount += 1
      else localCount += 1
      writes.push({ chunk, ...decision })
    }

    const value = await database(options.signal)
    const now = normalizeTimestamp(clock.now())
    let discarded = 0
    await value.transaction(async (transaction) => {
      for (const write of writes) {
        if (!await isCurrentChunk(transaction, write.chunk, options.signal)) {
          discarded += 1
          if (write.source === 'onnx') onnxCount -= 1
          else localCount -= 1
          continue
        }
        await run(
          transaction,
          `INSERT INTO chunk_embeddings
             (chunkId, embeddingJson, dimension, source, model, updatedAt, status, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chunkId) DO UPDATE SET
             embeddingJson = excluded.embeddingJson,
             dimension = excluded.dimension,
             source = excluded.source,
             model = excluded.model,
             updatedAt = excluded.updatedAt,
             status = excluded.status,
             error = excluded.error
           WHERE chunk_embeddings.source NOT IN ('provider', 'onnx')
              OR (excluded.source = 'onnx' AND chunk_embeddings.source <> 'provider')`,
          [
            write.chunk.id,
            JSON.stringify(write.embedding),
            write.embedding.length,
            write.source,
            write.model,
            now,
            write.status,
            write.error,
          ],
          options.signal,
        )
        await updateChunkEmbeddingProvider(transaction, write.chunk.id, options.signal)
      }
      await invalidateCache(transaction, options.signal)
    })
    throwIfAborted(options.signal)
    return { chunkCount: writes.length, localCount, onnxCount, discarded }
  }

  async function upgradeProviderEmbeddings(
    chunks: readonly KnowledgeChunkRecord[],
    options: { provider: Provider; signal: AbortSignal },
  ): Promise<KnowledgeProviderEmbeddingBatchResult> {
    const result: KnowledgeProviderEmbeddingBatchResult = {
      status: 'completed',
      attempted: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      discarded: 0,
    }
    if (options.signal.aborted) return { ...result, status: 'cancelled' }
    const providerState = dependencies.resolveProviderEmbeddingState?.(options.provider)
      ?? { configured: false, supportsEmbeddings: false }
    if (!providerState.configured) {
      return { ...result, status: 'skipped', skippedReason: 'provider_not_configured' }
    }
    if (!providerState.supportsEmbeddings) {
      if (dependencies.notifyProviderEmbeddingUnsupported) {
        try {
          await raceWithAbort(
            Promise.resolve(dependencies.notifyProviderEmbeddingUnsupported({
              provider: options.provider,
              signal: options.signal,
            })),
            options.signal,
          )
        } catch (error) {
          if (options.signal.aborted) return { ...result, status: 'cancelled' }
          throw error
        }
      }
      return { ...result, status: 'skipped', skippedReason: 'provider_unsupported' }
    }
    if (!dependencies.embedWithProvider) {
      return { ...result, status: 'skipped', skippedReason: 'provider_adapter_unavailable' }
    }

    const candidates = selectKnowledgeProviderEmbeddingCandidates(validateEmbeddingChunks(chunks))
    const value = await database(options.signal)
    for (const chunk of candidates) {
      if (options.signal.aborted) return { ...result, status: 'cancelled' }
      const runningJob = await value.transaction(async (transaction) => {
        if (!await isCurrentChunk(transaction, chunk, options.signal)) return undefined
        // An attempt is not a chunk id or timestamp: two index instances can
        // dispatch different model requests for the same chunk in one millisecond.
        const identity = await transaction.getFirst<{ id: string }>('SELECT lower(hex(randomblob(16))) AS id')
        if (!identity) throw new KnowledgeHybridIndexDataError('Embedding attempt identity is unavailable.')
        const job = {
          ...createKnowledgeProviderEmbeddingRunningJob(chunk.id, normalizeTimestamp(clock.now())),
          id: `embed-${identity.id}`,
        }
        await run(transaction, 'DELETE FROM embedding_jobs WHERE chunkId = ?', [chunk.id], options.signal)
        await persistProviderJob(transaction, job, options.signal)
        return job
      })
      if (!runningJob) {
        result.discarded += 1
        continue
      }
      result.attempted += 1
      try {
        const embedded = normalizeProviderEmbeddingResult(await raceWithAbort(
          dependencies.embedWithProvider({
            provider: options.provider,
            chunkId: chunk.id,
            text: chunk.content,
            signal: options.signal,
          }),
          options.signal,
        ))
        throwIfAborted(options.signal)
        const now = normalizeTimestamp(clock.now())
        const write = createKnowledgeProviderEmbeddingWrite(chunk.id, {
          embedding: embedded.embedding,
          source: 'provider',
          model: embedded.model,
        }, now)
        const doneJob = { ...createKnowledgeProviderEmbeddingDoneJob(chunk.id, now), id: runningJob.id }
        const committed = await value.transaction(async (transaction) => {
          if (!await ownsProviderJob(transaction, chunk, runningJob.id, options.signal)) return false
          await run(
            transaction,
            `INSERT OR REPLACE INTO chunk_embeddings
               (chunkId, embeddingJson, dimension, source, model, updatedAt, status, error)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              write.chunkId,
              JSON.stringify(write.embedding),
              write.dimension,
              write.source,
              write.model,
              write.updatedAt,
              write.status,
              write.error,
            ],
            options.signal,
          )
          await run(
            transaction,
            'UPDATE knowledge_chunks SET embeddingProvider = ? WHERE id = ?',
            ['provider', chunk.id],
            options.signal,
          )
          await persistProviderJob(transaction, doneJob, options.signal)
          await invalidateCache(transaction, options.signal)
          return true
        })
        if (committed) result.succeeded += 1
        else result.discarded += 1
      } catch (error) {
        if (options.signal.aborted || error instanceof KnowledgeHybridIndexCancelledError) {
          const cancelledJob = {
            ...createKnowledgeProviderEmbeddingCancelledJob(chunk.id, normalizeTimestamp(clock.now())),
            id: runningJob.id,
          }
          // Record cancellation independently of the aborted signal, but never
          // resurrect a cleared job or cancel a newer attempt for this chunk.
          await value.transaction(async (transaction) => {
            if (await ownsProviderJob(transaction, chunk, runningJob.id)) {
              await persistProviderJob(transaction, cancelledJob)
            }
          })
          result.cancelled += 1
          return { ...result, status: 'cancelled' }
        }
        const failedJob = {
          ...createKnowledgeProviderEmbeddingErrorJob(
            chunk.id,
            new Error(normalizeEmbeddingError(error, 'Provider embedding failed')),
            normalizeTimestamp(clock.now()),
          ),
          id: runningJob.id,
        }
        const recorded = await value.transaction(async (transaction) => {
          if (!await ownsProviderJob(transaction, chunk, runningJob.id, options.signal)) return false
          await persistProviderJob(transaction, failedJob, options.signal)
          return true
        })
        if (recorded) result.failed += 1
        else result.discarded += 1
      }
    }
    return result
  }

  async function isCurrentChunk(
    executor: SqliteExecutor,
    chunk: ValidatedEmbeddingChunk,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const current = await executor.getFirst<{ id: string }>(
      'SELECT id FROM knowledge_chunks WHERE id = ? AND documentId = ? AND content = ?',
      [chunk.id, chunk.documentId, chunk.content],
    )
    throwIfAborted(signal)
    return Boolean(current)
  }

  async function ownsProviderJob(
    executor: SqliteExecutor,
    chunk: ValidatedEmbeddingChunk,
    jobId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const current = await executor.getFirst<{ id: string }>(
      `SELECT job.id FROM embedding_jobs AS job
       JOIN knowledge_chunks AS chunk ON chunk.id = job.chunkId
       WHERE job.id = ? AND job.status = 'running'
         AND chunk.id = ? AND chunk.documentId = ? AND chunk.content = ?`,
      [jobId, chunk.id, chunk.documentId, chunk.content],
    )
    throwIfAborted(signal)
    if (current) return true
    // This only removes the superseded attempt, never the current job's receipt.
    await run(executor, 'DELETE FROM embedding_jobs WHERE id = ?', [jobId], signal)
    return false
  }

  async function persistProviderJob(
    executor: SqliteExecutor,
    job: KnowledgeProviderEmbeddingJobRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    const record = normalizeEmbeddingJobRecord(job)
    await run(
      executor,
      `INSERT OR REPLACE INTO embedding_jobs
         (id, chunkId, status, source, error, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [record.id, record.chunkId, record.status, record.source, record.error, record.updatedAt],
      signal,
    )
  }

  async function updateChunkEmbeddingProvider(
    executor: SqliteExecutor,
    chunkId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await run(
      executor,
      `UPDATE knowledge_chunks
       SET embeddingProvider = CASE (
         SELECT source FROM chunk_embeddings WHERE chunkId = ?
       )
         WHEN 'provider' THEN 'provider'
         WHEN 'onnx' THEN 'onnx'
         ELSE 'hash'
       END
       WHERE id = ?`,
      [chunkId, chunkId],
      signal,
    )
  }

  return {
    async synchronize(document, chunks, operation) {
      throwIfAborted(operation.signal)
      const documentId = normalizeIdentifier(document.id, 'document id')
      const uniqueChunkIds = new Set<string>()
      for (const chunk of chunks) {
        const chunkId = normalizeIdentifier(chunk.id, 'chunk id')
        if (chunk.documentId !== documentId) {
          throw new KnowledgeHybridIndexDataError('A chunk does not belong to the synchronized document.')
        }
        if (uniqueChunkIds.has(chunkId)) {
          throw new KnowledgeHybridIndexDataError(`Chunk ${chunkId} is duplicated in the synchronized document.`)
        }
        uniqueChunkIds.add(chunkId)
      }
      await synchronizeEmbeddings(chunks, {
        embeddingMode: 'local',
        localEmbeddingModelSource: 'none',
        signal: operation.signal,
      })
    },

    synchronizeEmbeddings,

    upgradeProviderEmbeddings,

    async listEmbeddingJobs(limit = 20, options = {}) {
      const normalizedLimit = Math.min(normalizePositiveInteger(limit, 'embedding job limit'), 100)
      const value = await database(options.signal)
      const rows = await value.getAll<Record<string, unknown>>(
        `SELECT id, chunkId, status, source, error, updatedAt
         FROM embedding_jobs ORDER BY updatedAt DESC LIMIT ?`,
        [normalizedLimit],
      )
      throwIfAborted(options.signal)
      return rows.map(normalizeEmbeddingJobRow)
    },

    async searchHybrid(input) {
      const controller = new AbortController()
      const abortFromCaller = () => controller.abort(input.signal?.reason)
      input.signal?.addEventListener('abort', abortFromCaller, { once: true })
      if (input.signal?.aborted) abortFromCaller()
      try {
        throwIfAborted(input.signal)
        const query = normalizeQuery(input.query)
        if (!query) return []
        const limit = normalizePositiveInteger(input.limit, 'hybrid search limit')
        const providerKey = resolveProviderCacheKey(input.provider, dependencies.providerCacheKey)
        const cacheKey = providerKey === null
          ? undefined
          : createCacheKey(input, query, limit, providerKey)

        if (cacheKey && cacheTtlMs > 0 && !input.onEmbeddingResolved) {
          const cached = await readCache(cacheKey, query, input.signal)
          if (cached) {
            await dependencies.repository.markFtsHits(cached.hits.map(toHitReference), { signal: input.signal })
            const value = await database(input.signal)
            const reusable = await value.transaction(async transaction =>
              cached.revision === await readCacheRevision(transaction, input.signal)
              && (await filterCurrentSources(transaction, cached.hits, input.signal)).length === cached.hits.length,
            )
            throwIfAborted(input.signal)
            if (reusable) return cached.hits.map(toPublicSearchHit)
          }
        }

        // Initialization is shared by queries; a failed branch must only cancel
        // its own reads, not the initialization another query is awaiting.
        const value = await database(input.signal)
        const cacheRevision = cacheKey && cacheTtlMs > 0
          ? await readCacheRevision(value, input.signal)
          : undefined
        const pending = [
          raceWithAbort(Promise.resolve().then(() => {
            throwIfAborted(controller.signal)
            return dependencies.repository.searchFts({ query, limit, signal: controller.signal, knowledgeScope: input.knowledgeScope })
          }), controller.signal),
          raceWithAbort(searchVector({ ...input, signal: controller.signal }, query, limit, value), controller.signal),
        ] as const
        const [ftsRows, vectorRows] = await Promise.all(pending).catch(async (error: unknown) => {
          controller.abort(error)
          // Settle the cancellable branches without waiting for native reads
          // that cannot be interrupted once dispatched. Their continuations
          // check the same signal before further embedding, scans, or writes.
          await Promise.allSettled(pending)
          throw error
        })
        throwIfAborted(input.signal)
        // FTS and vector pages can see different revisions of the same ID.
        // A surviving candidate must only carry evidence for its own revision.
        const fused = fuseHybridKnowledgeCandidates(
          ftsRows.map(ftsHitToCandidate).map(toFusionCandidate),
          vectorRows.map(toFusionCandidate),
          'hybrid',
        ).map(({ chunkId, ...candidate }) => ({ ...candidate, id: chunkId }))
        // Pages are not one long transaction: discard sources changed/deleted
        // while scanning before they become fresh context or cached evidence.
        const current = await filterCurrentSources(value, fused, input.signal)
        const results = rerankKnowledgeSources(query, current, limit).map(normalizeHybridHit)
        await dependencies.repository.markFtsHits(results.map(toHitReference), { signal: input.signal })
        throwIfAborted(input.signal)
        if (cacheKey && cacheRevision !== undefined) {
          await writeCache(cacheKey, query, results, cacheRevision, input.signal)
        }
        // Attribution and cache writes can yield to source mutations too. Finish
        // with one consistent read after those writes, including when caching is off.
        const retained = await value.transaction(transaction => filterCurrentSources(transaction, results, input.signal))
        throwIfAborted(input.signal)
        return retained.map(toPublicSearchHit)
      } catch (error) {
        throwCancellationIfAborted(input.signal)
        throw error
      } finally {
        input.signal?.removeEventListener('abort', abortFromCaller)
      }
    },

    clearCache,

    async clearEmbeddings(options = {}) {
      const value = await database(options.signal)
      await value.transaction(async (transaction) => {
        await run(transaction, 'DELETE FROM chunk_embeddings', [], options.signal)
        await run(transaction, 'DELETE FROM embedding_jobs', [], options.signal)
        await invalidateCache(transaction, options.signal)
      })
      throwIfAborted(options.signal)
    },

    async prepareDocumentDeletion({ signal } = {}) {
      const value = await database(signal)
      const row = await value.getFirst<{ count: number }>(
        `SELECT count(*) AS count FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'knowledge_chunks'
          AND name IN ('knowledge_hybrid_source_delete', 'knowledge_hybrid_cache_source_delete')`,
      )
      throwIfAborted(signal)
      if (row?.count !== 2) throw new KnowledgeHybridIndexDataError('Missing hybrid index deletion triggers.')
    },

    async deleteDocumentEmbeddings(documentId, options = {}) {
      const normalizedId = normalizeIdentifier(documentId, 'document id')
      const value = await database(options.signal)
      await value.transaction(async (transaction) => {
        await run(
          transaction,
          'DELETE FROM embedding_jobs WHERE chunkId IN (SELECT id FROM knowledge_chunks WHERE documentId = ?)',
          [normalizedId],
          options.signal,
        )
        await run(
          transaction,
          'DELETE FROM chunk_embeddings WHERE chunkId IN (SELECT id FROM knowledge_chunks WHERE documentId = ?)',
          [normalizedId],
          options.signal,
        )
        await invalidateCache(transaction, options.signal)
      })
      throwIfAborted(options.signal)
    },
  }

  async function searchVector(
    input: KnowledgeHybridSearchRequest<Provider>,
    query: string,
    limit: number,
    value: SqliteDatabase,
  ): Promise<HybridCandidate[]> {
    throwIfAborted(input.signal)
    const scope = sqliteKnowledgeScope(input.knowledgeScope)
    // Discover query-vector sources across the whole selected corpus without
    // transferring its vectors to JS. Capture a key boundary before model work
    // so newly appended keys do not indefinitely extend this search.
    const inventory = await value.getFirst<{
      upperId: string | null
      hasOnnx: number | null
      hasProvider: number | null
    }>(
      `SELECT MAX(c.id) AS upperId,
              MAX(CASE WHEN e.source = 'onnx' AND typeof(e.embeddingJson) = 'text' THEN 1 ELSE 0 END) AS hasOnnx,
              MAX(CASE WHEN e.source = 'provider' AND typeof(e.embeddingJson) = 'text' THEN 1 ELSE 0 END) AS hasProvider
       FROM knowledge_chunks AS c
       JOIN knowledge_documents AS d ON d.id = c.documentId
       LEFT JOIN chunk_embeddings AS e ON e.chunkId = c.id
       WHERE ${scope.sql}`,
      scope.parameters,
    )
    throwIfAborted(input.signal)
    if (inventory?.upperId == null) return []
    const upperId = normalizeVectorScanId(inventory.upperId)
    const availableSources: Array<'onnx' | 'provider'> = []
    if (inventory.hasOnnx === 1) availableSources.push('onnx')
    if (inventory.hasProvider === 1) availableSources.push('provider')

    const providerState = input.provider === undefined
      ? { configured: false, supportsEmbeddings: false }
      : dependencies.resolveProviderEmbeddingState?.(input.provider)
        ?? { configured: false, supportsEmbeddings: false }
    const resolvedQuery = await dependencies.queryEmbedding.resolve({
      query,
      availableSources,
      embeddingMode: input.embeddingMode,
      ...(input.localEmbeddingModelId === undefined ? {} : { localEmbeddingModelId: input.localEmbeddingModelId }),
      ...(input.localEmbeddingModelSource === undefined ? {} : { localEmbeddingModelSource: input.localEmbeddingModelSource }),
      ...(input.provider === undefined ? {} : { provider: input.provider }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      providerConfigured: providerState.configured,
      providerSupportsEmbeddings: providerState.supportsEmbeddings,
      ...(input.onEmbeddingResolved === undefined ? {} : { onResolved: input.onEmbeddingResolved }),
    })
    const queryEmbedding = { ...resolvedQuery, embedding: normalizeEmbedding(resolvedQuery.embedding) }
    throwIfAborted(input.signal)

    const candidates: HybridCandidate[] = []
    const candidateLimit = Math.max(limit * 4, 20)
    let afterId: string | undefined
    for (;;) {
      throwIfAborted(input.signal)
      const rawRows = await value.getAll<Record<string, unknown>>(
        `SELECT c.id, c.retrievalRevision, c.documentId, c.title, c.content, c.ordinal, c.chunkIndex, c.createdAt,
                d.sourceUri, d.rawPath, e.embeddingJson, e.source, e.model
         FROM knowledge_chunks AS c
         JOIN knowledge_documents AS d ON d.id = c.documentId
         LEFT JOIN chunk_embeddings AS e ON e.chunkId = c.id
         WHERE ${scope.sql} AND c.id <= ?${afterId === undefined ? '' : ' AND c.id > ?'}
         ORDER BY c.id
         LIMIT ?`,
        [...scope.parameters, upperId, ...(afterId === undefined ? [] : [afterId]), VECTOR_SCAN_PAGE_SIZE],
      )
      throwIfAborted(input.signal)
      const rows = rawRows.map(normalizeVectorRow)
      if (!rows.length) break
      const repairs: Array<{ chunk: ValidatedEmbeddingChunk; embedding: number[]; reason: string; previousEmbedding?: string }> = []
      for (const row of rows) {
        throwIfAborted(input.signal)
        const decision = resolveKnowledgeVectorCandidate(row, queryEmbedding)
        if (decision.repairRequired) {
          repairs.push({
            chunk: row,
            embedding: createLocalKnowledgeEmbedding(row.content),
            reason: decision.repairReason ?? 'missing_or_malformed',
            previousEmbedding: row.embeddingJson,
          })
        }
        if (!decision.candidate) continue
        candidates.push({
          id: row.id,
          retrievalRevision: row.retrievalRevision,
          documentId: row.documentId,
          title: row.title,
          content: row.content,
          ordinal: row.ordinal,
          ...(row.chunkIndex === undefined ? {} : { chunkIndex: row.chunkIndex }),
          createdAt: row.createdAt,
          ...(row.sourceUri === undefined ? {} : { sourceUri: row.sourceUri }),
          ...(row.rawPath === undefined ? {} : { rawPath: row.rawPath }),
          ...decision.candidate,
        })
      }

      // Keep at most one page plus the best candidates, not all N vectors or
      // repairs. Equal-score ordering is independent of page/insertion order.
      candidates.sort(compareVectorCandidates).splice(candidateLimit)
      if (repairs.length) await persistRepairs(value, repairs, input.signal)
      afterId = rows[rows.length - 1].id
      if (rows.length < VECTOR_SCAN_PAGE_SIZE || afterId === upperId) break
      // Native SQLite is async, but cached/test adapters may only yield a
      // microtask. Give input, rendering and cancellation an event-loop turn.
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    throwIfAborted(input.signal)
    return candidates
  }

  async function persistRepairs(
    value: SqliteDatabase,
    repairs: readonly { chunk: ValidatedEmbeddingChunk; embedding: number[]; reason: string; previousEmbedding?: string }[],
    signal?: AbortSignal,
  ): Promise<void> {
    const now = normalizeTimestamp(clock.now())
    await value.transaction(async (transaction) => {
      for (const repair of repairs) {
        if (!await isCurrentChunk(transaction, repair.chunk, signal)) continue
        await run(
          transaction,
          `INSERT INTO chunk_embeddings
             (chunkId, embeddingJson, dimension, source, model, updatedAt, status, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chunkId) DO UPDATE SET
             embeddingJson = excluded.embeddingJson, dimension = excluded.dimension,
             source = excluded.source, model = excluded.model, updatedAt = excluded.updatedAt,
             status = excluded.status, error = excluded.error
           WHERE chunk_embeddings.embeddingJson IS ?`,
          [
            repair.chunk.id,
            JSON.stringify(repair.embedding),
            repair.embedding.length,
            'local',
            KNOWLEDGE_LOCAL_HASH_MODEL_ID,
            now,
            'fallback',
            repair.reason,
            repair.previousEmbedding ?? null,
          ],
          signal,
        )
        await updateChunkEmbeddingProvider(transaction, repair.chunk.id, signal)
      }
    })
  }

  async function readCache(
    key: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<{ hits: RevisionedHybridSearchHit[]; revision: string } | undefined> {
    const value = await database(signal)
    const raw = await value.getFirst<Record<string, unknown>>(
      `SELECT query, resultJson, expiresAt,
              (SELECT revision FROM knowledge_hybrid_cache_state WHERE id = 1) AS revision
       FROM rag_query_cache WHERE key = ?`,
      [key],
    )
    throwIfAborted(signal)
    if (!raw) return undefined
    const parsedRow = v.safeParse(cacheRowSchema, raw)
    if (!parsedRow.success || parsedRow.output.query !== query || !Number.isFinite(parsedRow.output.expiresAt)) {
      await run(value, 'DELETE FROM rag_query_cache WHERE key = ?', [key], signal)
      return undefined
    }
    const now = normalizeTimestamp(clock.now())
    if (parsedRow.output.expiresAt <= now) {
      // Another query may have refreshed this key since the read.
      await run(value, 'DELETE FROM rag_query_cache WHERE key = ? AND expiresAt <= ?', [key, now], signal)
      return undefined
    }
    let hits: RevisionedHybridSearchHit[]
    try {
      const parsedJson: unknown = JSON.parse(parsedRow.output.resultJson)
      const parsedHits = v.safeParse(v.array(cachedHitSchema), parsedJson)
      if (!parsedHits.success) throw new Error('invalid cache result')
      hits = parsedHits.output.map(normalizeHybridHit)
    } catch {
      await run(value, 'DELETE FROM rag_query_cache WHERE key = ?', [key], signal)
      return undefined
    }
    return value.transaction(async (transaction) => {
      if (parsedRow.output.revision === await readCacheRevision(transaction, signal)
        && hits.length && (await filterCurrentSources(transaction, hits, signal)).length === hits.length) {
        return { hits, revision: parsedRow.output.revision }
      }
      await run(transaction, 'DELETE FROM rag_query_cache WHERE key = ?', [key], signal)
      return undefined
    })
  }

  async function writeCache(
    key: string,
    query: string,
    results: readonly RevisionedHybridSearchHit[],
    revision: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!results.length) return
    const value = await database(signal)
    await value.transaction(async (transaction) => {
      // A request can outlive invalidation caused by sources outside its hits.
      // Check the whole corpus as well as the source text in the write transaction.
      if (revision !== await readCacheRevision(transaction, signal)) return
      if ((await filterCurrentSources(transaction, results, signal)).length !== results.length) return
      const now = normalizeTimestamp(clock.now())
      await run(transaction, 'DELETE FROM rag_query_cache WHERE expiresAt <= ?', [now], signal)
      await run(
        transaction,
        `INSERT OR REPLACE INTO rag_query_cache
           (key, query, resultJson, expiresAt, createdAt)
         VALUES (?, ?, ?, ?, ?)`,
        [key, query, JSON.stringify(results), now + cacheTtlMs, now],
        signal,
      )
    })
  }

  async function filterCurrentSources<Source extends HybridCandidate>(
    executor: SqliteExecutor,
    sources: readonly Source[],
    signal?: AbortSignal,
  ): Promise<Source[]> {
    // Competing revisions of an ID must be checked against the same row.
    const ids = Array.from(new Set(sources.map(({ id }) => id)))
    const currentById = new Map<unknown, Record<string, unknown>>()
    // Bound SQL parameters and avoid a native bridge round-trip for every hit.
    for (let offset = 0; offset < ids.length; offset += 128) {
      const batch = ids.slice(offset, offset + 128)
      const rows = await executor.getAll<Record<string, unknown>>(
        `SELECT c.id, c.retrievalRevision, c.documentId, c.title, c.content, c.ordinal, c.chunkIndex, c.createdAt, d.sourceUri, d.rawPath
         FROM knowledge_chunks AS c JOIN knowledge_documents AS d ON d.id = c.documentId
         WHERE c.id IN (${batch.map(() => '?').join(', ')}) AND d.status = 'ready'`, batch,
      )
      throwIfAborted(signal)
      for (const row of rows) currentById.set(row.id, row)
    }
    return sources.filter(source => {
      const current = currentById.get(source.id)
      return current !== undefined && current.retrievalRevision === source.retrievalRevision
        && current.documentId === source.documentId && current.title === source.title
        && current.content === source.content && current.ordinal === source.ordinal
        && (current.chunkIndex ?? undefined) === source.chunkIndex
        && (source.createdAt === undefined || current.createdAt === source.createdAt)
        && (current.sourceUri ?? undefined) === source.sourceUri
        && (current.rawPath ?? undefined) === source.rawPath
    })
  }
}

function normalizeVectorRow(raw: Record<string, unknown>): PersistedVectorRow {
  const parsed = v.safeParse(vectorRowSchema, raw)
  if (!parsed.success) throw new KnowledgeHybridIndexDataError()
  const row = parsed.output
  return {
    id: normalizeVectorScanId(row.id),
    retrievalRevision: row.retrievalRevision,
    documentId: normalizeIdentifier(row.documentId, 'persisted document id'),
    title: normalizeText(row.title, 'persisted chunk title'),
    content: normalizeContent(row.content),
    ordinal: normalizeNonNegativeInteger(row.ordinal, 'persisted chunk ordinal'),
    ...(row.chunkIndex == null
      ? {}
      : { chunkIndex: normalizeNonNegativeInteger(row.chunkIndex, 'persisted chunk index') }),
    createdAt: normalizeTimestamp(row.createdAt),
    ...(row.sourceUri == null ? {} : { sourceUri: row.sourceUri }),
    ...(row.rawPath == null ? {} : { rawPath: row.rawPath }),
    ...(row.embeddingJson == null ? {} : { embeddingJson: row.embeddingJson }),
    ...(row.source == null ? {} : { source: row.source }),
    ...(row.model == null ? {} : { model: row.model }),
  }
}

function ftsHitToCandidate(hit: KnowledgeFtsSearchHit): HybridCandidate {
  return {
    id: normalizeIdentifier(hit.id, 'FTS hit id'),
    retrievalRevision: hit.retrievalRevision,
    documentId: normalizeIdentifier(hit.documentId, 'FTS document id'),
    title: normalizeText(hit.title, 'FTS title'),
    content: normalizeContent(hit.content),
    ordinal: normalizeNonNegativeInteger(hit.ordinal, 'FTS ordinal'),
    ...(hit.chunkIndex === undefined
      ? {}
      : { chunkIndex: normalizeNonNegativeInteger(hit.chunkIndex, 'FTS chunk index') }),
    ...(hit.sourceUri === undefined ? {} : { sourceUri: hit.sourceUri }),
    ...(hit.rawPath === undefined ? {} : { rawPath: hit.rawPath }),
    score: normalizeFiniteNumber(hit.score, 'FTS score'),
    ftsScore: normalizeFiniteNumber(hit.score, 'FTS score'),
    retrievalMode: 'fts',
  }
}

function toFusionCandidate(candidate: HybridCandidate): HybridCandidate & { chunkId: string } {
  return { ...candidate, chunkId: candidate.id, id: JSON.stringify([candidate.id, candidate.retrievalRevision]) }
}

function toHitReference({ id, retrievalRevision }: KnowledgeChunkHitReference): KnowledgeChunkHitReference {
  return { id, retrievalRevision }
}

function toPublicSearchHit({ retrievalRevision: _revision, ...hit }: RevisionedHybridSearchHit): KnowledgeHybridSearchHit {
  return hit
}

function normalizeHybridHit(input: HybridCandidate & { score: number; similarityScore: number }): RevisionedHybridSearchHit {
  const retrievalMode = input.retrievalMode
  if (retrievalMode !== 'fts' && retrievalMode !== 'vector' && retrievalMode !== 'hybrid') {
    throw new KnowledgeHybridIndexDataError('A hybrid result has no valid retrieval mode.')
  }
  return {
    id: normalizeIdentifier(input.id, 'hybrid result id'),
    retrievalRevision: input.retrievalRevision,
    documentId: normalizeIdentifier(input.documentId, 'hybrid result document id'),
    title: normalizeText(input.title, 'hybrid result title'),
    content: normalizeContent(input.content),
    ordinal: normalizeNonNegativeInteger(input.ordinal, 'hybrid result ordinal'),
    ...(input.chunkIndex === undefined
      ? {}
      : { chunkIndex: normalizeNonNegativeInteger(input.chunkIndex, 'hybrid result chunk index') }),
    ...(input.createdAt === undefined ? {} : { createdAt: normalizeTimestamp(input.createdAt) }),
    ...(input.sourceUri === undefined ? {} : { sourceUri: input.sourceUri }),
    ...(input.rawPath === undefined ? {} : { rawPath: input.rawPath }),
    score: normalizeFiniteNumber(input.score, 'hybrid result score'),
    similarityScore: normalizeFiniteNumber(input.similarityScore, 'hybrid similarity score'),
    ...(input.ftsScore === undefined ? {} : { ftsScore: normalizeFiniteNumber(input.ftsScore, 'hybrid FTS score') }),
    ...(input.vectorScore === undefined
      ? {}
      : { vectorScore: normalizeFiniteNumber(input.vectorScore, 'hybrid vector score') }),
    retrievalMode,
  }
}

function compareVectorCandidates(left: HybridCandidate, right: HybridCandidate): number {
  return (right.vectorScore ?? 0) - (left.vectorScore ?? 0)
    || (right.createdAt ?? 0) - (left.createdAt ?? 0)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

function normalizeVectorScanId(value: string): string {
  const id = normalizeIdentifier(value, 'vector scan id')
  // A normalized cursor must equal its SQLite key; trimming could repeat or
  // skip a page. Canonical repository writes already normalize these IDs.
  if (id !== value) throw new KnowledgeHybridIndexDataError('A persisted vector scan id is not canonical.')
  return id
}

function createCacheKey<Provider>(
  input: KnowledgeHybridSearchRequest<Provider>,
  query: string,
  limit: number,
  providerKey: string,
): string {
  const identity = [
    'knowledge-hybrid-v4',
    input.embeddingMode,
    input.localEmbeddingModelId ?? 'auto-local-onnx',
    input.localEmbeddingModelSource ?? 'none',
    providerKey,
    String(limit),
    query,
    input.knowledgeScope ? [[...input.knowledgeScope.ids].sort(), [...input.knowledgeScope.terms].sort()] : null,
  ]
  // Exact identity prevents small-hash collisions from crossing a selected scope.
  return `knowledge-hybrid:${JSON.stringify(identity)}`
}

function resolveProviderCacheKey<Provider>(
  provider: Provider | undefined,
  resolver: ((provider: Provider) => string | undefined) | undefined,
): string | null {
  if (provider === undefined) return 'none'
  const resolved = resolver?.(provider)?.trim()
  return resolved ? resolved.slice(0, 256) : null
}

function normalizeEmbedding(value: readonly number[]): number[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_EMBEDDING_DIMENSION) {
    throw new KnowledgeHybridIndexDataError('The query embedding dimension is invalid.')
  }
  return value.map((item) => normalizeFiniteNumber(item, 'query embedding value'))
}

function validateEmbeddingChunks(chunks: readonly KnowledgeChunkRecord[]): ValidatedEmbeddingChunk[] {
  const seen = new Set<string>()
  return chunks.map((chunk) => {
    const id = normalizeIdentifier(chunk.id, 'chunk id')
    if (seen.has(id)) throw new KnowledgeHybridIndexDataError(`Chunk ${id} is duplicated.`)
    seen.add(id)
    return {
      id,
      documentId: normalizeIdentifier(chunk.documentId, 'document id'),
      content: normalizeContent(chunk.content),
    }
  })
}

function normalizeEmbeddingModel(value: string): string {
  return normalizeText(value, 'embedding model').slice(0, 512)
}

function normalizeEmbeddingError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : fallback
  return message.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500) || fallback
}

function normalizeProviderEmbeddingResult(value: unknown): { embedding: number[]; model: string } {
  const parsed = v.safeParse(providerEmbeddingResultSchema, value)
  if (!parsed.success) throw new KnowledgeHybridIndexDataError('The provider embedding result is invalid.')
  return {
    embedding: normalizeEmbedding(parsed.output.embedding),
    model: normalizeEmbeddingModel(parsed.output.model),
  }
}

function normalizeEmbeddingJobRecord(
  record: KnowledgeProviderEmbeddingJobRecord,
): KnowledgeProviderEmbeddingJobRecord {
  return {
    id: normalizeIdentifier(record.id, 'embedding job id'),
    chunkId: normalizeIdentifier(record.chunkId, 'embedding job chunk id'),
    status: record.status,
    source: 'provider',
    error: record.error === null ? null : normalizeEmbeddingError(record.error, 'embedding failed'),
    updatedAt: normalizeTimestamp(record.updatedAt),
  }
}

function normalizeEmbeddingJobRow(raw: Record<string, unknown>): KnowledgeProviderEmbeddingJobRecord {
  const parsed = v.safeParse(embeddingJobRowSchema, raw)
  if (!parsed.success) throw new KnowledgeHybridIndexDataError('Persisted embedding job data is invalid.')
  return normalizeEmbeddingJobRecord({
    ...parsed.output,
    error: parsed.output.error ?? null,
  })
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(new KnowledgeHybridIndexCancelledError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { cleanup(); resolve(value) },
      (error) => { cleanup(); reject(error) },
    )
    if (signal.aborted) onAbort()
  })
}

function normalizeQuery(value: string): string {
  if (typeof value !== 'string') throw new KnowledgeHybridIndexDataError('The hybrid search query must be text.')
  return value.trim().slice(0, MAX_QUERY_LENGTH)
}

function normalizeIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KnowledgeHybridIndexDataError(`The ${label} must not be empty.`)
  }
  return value.trim()
}

function normalizeText(value: string, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KnowledgeHybridIndexDataError(`The ${label} must not be empty.`)
  }
  return value.trim()
}

function normalizeContent(value: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KnowledgeHybridIndexDataError('Knowledge chunk content must not be empty.')
  }
  return value.trim()
}

function normalizePositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new KnowledgeHybridIndexDataError(`The ${label} must be a positive integer.`)
  }
  return value
}

function normalizeNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new KnowledgeHybridIndexDataError(`The ${label} must be a non-negative integer.`)
  }
  return value
}

function normalizeFiniteNumber(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new KnowledgeHybridIndexDataError(`The ${label} must be finite.`)
  }
  return value
}

function normalizeTimestamp(value: number): number {
  return normalizeNonNegativeInteger(value, 'knowledge index timestamp')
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

function throwCancellationIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new KnowledgeHybridIndexCancelledError()
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new KnowledgeHybridIndexCancelledError()
}

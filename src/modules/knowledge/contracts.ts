import type { Clock, ContextSnapshotId, IdGenerator, Result } from '@/core'
import type { ContextSnapshot } from '@/modules/assistant-runtime'
import type { KnowledgeScope } from './domain/knowledgeScope'

export const KNOWLEDGE_CONTEXT_SNAPSHOT_RECORD_SCHEMA = 'islemind.knowledge-context-snapshot-record.v1'

export type ContextSourceKind = 'memory' | 'knowledge' | 'web' | 'attachment' | 'tool'

export interface ContextSourceReference {
  id: string
  kind: ContextSourceKind
  title?: string
  sourceUri?: string
  score?: number
}

/** Provider-neutral provenance retained with an immutable context snapshot. */
export interface ContextCitation {
  id: string
  type: Extract<ContextSourceKind, 'memory' | 'knowledge' | 'web'>
  title: string
  excerpt?: string
  url?: string
  documentId?: string
  chunkId?: string
  score?: number
}

export interface KnowledgeRetrievalResult {
  providerContext: string
  sources: readonly ContextSourceReference[]
  citations?: readonly ContextCitation[]
}

export interface KnowledgeContextRetrievalInput {
  conversationId: string
  requestMessageId?: string
  requestText: string
}

export interface KnowledgeContextRetriever {
  retrieve(
    input: KnowledgeContextRetrievalInput,
    options: { signal: AbortSignal },
  ): Promise<KnowledgeRetrievalResult>
}

/**
 * Boundary for a concrete retrieval implementation. The implementation may
 * use local storage, a remote index, or a temporary migration adapter, but it
 * returns untrusted data for the module to validate and normalize.
 */
export interface KnowledgeContextRetrievalPort {
  retrieve(input: KnowledgeContextRetrievalInput, options: { signal: AbortSignal }): Promise<unknown>
}

export interface KnowledgeContextRetrieverDependencies {
  port: KnowledgeContextRetrievalPort
}

export type MemoryCandidateSourceKind = 'deterministic' | 'model'

export const LOCAL_USER_MEMORY_SCOPE_ID = 'local-user'

export type KnowledgeMemoryScopeKind = 'user' | 'conversation'
export type KnowledgeMemorySensitivity = 'normal' | 'sensitive'

export interface KnowledgeMemoryScope {
  kind: KnowledgeMemoryScopeKind
  id: string
}

export interface MemoryCandidateRecord {
  content: string
}

export interface PendingMemoryCandidate {
  conversationId: string
  scope?: KnowledgeMemoryScope
  content: string
  subject?: string
  key?: string
  value?: string
  sourceKind: MemoryCandidateSourceKind
  sourceDetail: string
  sourceMessageIds?: readonly string[]
  confidence: number
  sensitivity?: KnowledgeMemorySensitivity
}

export interface KnowledgeRepositoryOperationOptions {
  signal?: AbortSignal
}

export class KnowledgeRepositoryConflictError extends Error {
  constructor() {
    super('The saved knowledge or memory changed. Review the current records before trying again.')
    this.name = 'KnowledgeRepositoryConflictError'
  }
}

/** Port for the durable memory store used by the target candidate use case. */
export interface MemoryCandidateRepository {
  listAll(options?: KnowledgeRepositoryOperationOptions & { scope?: KnowledgeMemoryScope }): Promise<readonly MemoryCandidateRecord[]>
  addPending(
    candidate: PendingMemoryCandidate,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<MemoryCandidateRecord | undefined>
}

export const KNOWLEDGE_MEMORY_RECORD_SCHEMA = 'islemind.knowledge-memory-record.v1'
export const KNOWLEDGE_DOCUMENT_RECORD_SCHEMA = 'islemind.knowledge-document-record.v1'
export const KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH = 2_048
export const KNOWLEDGE_CHUNK_RECORD_SCHEMA = 'islemind.knowledge-chunk-record.v1'
export const KNOWLEDGE_CHUNK_METADATA_ITEM_MAX_LENGTH = 512

export type KnowledgeMemoryStatus = 'pending' | 'active' | 'superseded' | 'disabled'
export type KnowledgeMemorySourceKind = 'manual' | 'deterministic' | 'model' | 'imported' | 'legacy'

/**
 * Provider-neutral, durable memory record. The repository maps this record to
 * the existing SQLite data during the migration; callers do not depend on the
 * legacy context-store type or its concrete database implementation.
 */
export interface KnowledgeMemoryRecord extends MemoryCandidateRecord {
  schema: typeof KNOWLEDGE_MEMORY_RECORD_SCHEMA
  id: string
  status: KnowledgeMemoryStatus
  scope: KnowledgeMemoryScope
  subject?: string
  key?: string
  value?: string
  sensitivity: KnowledgeMemorySensitivity
  sourceMessageIds: readonly string[]
  validFrom?: number
  validUntil?: number
  supersedesId?: string
  conflictWithId?: string
  conversationId?: string
  sourceKind: KnowledgeMemorySourceKind
  sourceDetail?: string
  confidence?: number
  lastHitAt?: number
  lastConfirmedAt?: number
  createdAt: number
  updatedAt: number
}

export interface KnowledgeMemoryWrite {
  id?: string
  content: string
  status: KnowledgeMemoryStatus
  scope?: KnowledgeMemoryScope
  subject?: string
  key?: string
  value?: string
  sensitivity?: KnowledgeMemorySensitivity
  sourceMessageIds?: readonly string[]
  validFrom?: number
  validUntil?: number
  supersedesId?: string
  conflictWithId?: string
  conversationId?: string
  sourceKind: KnowledgeMemorySourceKind
  sourceDetail?: string
  confidence?: number
  lastHitAt?: number
  lastConfirmedAt?: number
  createdAt?: number
  updatedAt?: number
}

export interface KnowledgeMemoryMutationOptions extends KnowledgeRepositoryOperationOptions {
  expectedMemory?: Readonly<KnowledgeMemoryRecord>
  /** Null explicitly means no other active logical fact was shown during review. */
  expectedActiveMemory?: Readonly<KnowledgeMemoryRecord> | null
}

export interface KnowledgeMemorySaveOptions extends KnowledgeRepositoryOperationOptions {
  /** Create a new intent without overwriting a record with the same ID. */
  createOnly?: true
}

export interface KnowledgeMemoryTextMutationOptions extends KnowledgeRepositoryOperationOptions {
  expectedMemory: Readonly<KnowledgeMemoryRecord>
}

export interface KnowledgeMemoryClearOptions extends KnowledgeRepositoryOperationOptions {
  /** A guarded clear only removes these records; new/unseen records are retained. */
  expectedMemories?: readonly KnowledgeMemoryRecord[]
}

export interface KnowledgeMemoryListInput<Status extends KnowledgeMemoryStatus = KnowledgeMemoryStatus> extends KnowledgeRepositoryOperationOptions {
  statuses?: readonly Status[]
}

export interface KnowledgeMemorySearchHit extends KnowledgeMemoryRecord {
  score: number
}

export interface KnowledgeMemorySearchInput extends KnowledgeRepositoryOperationOptions {
  query: string
  limit: number
  statuses: readonly KnowledgeMemoryStatus[]
  /** Explicit retrieval authority; an empty selection returns no memories. */
  scopes: readonly KnowledgeMemoryScope[]
}

export interface KnowledgeRepositorySnapshot {
  memories: readonly KnowledgeMemoryWrite[]
  documents: readonly KnowledgeDocumentRecord[]
  chunks: readonly KnowledgeChunkRecord[]
}

export interface KnowledgeSnapshotReplacementOptions extends KnowledgeRepositoryOperationOptions {
  /** Replace exactly with a captured or prepared snapshot if the durable snapshot matches one of these. */
  expectedSnapshots?: readonly KnowledgeRepositorySnapshot[]
  /** With an expected snapshot, leave unchanged documents, chunks, and their indexes in place. */
  memoriesOnly?: true
}

/** The snapshot replacement precondition failed before applying any writes. */
export class KnowledgeSnapshotConflictError extends KnowledgeRepositoryConflictError {
  constructor() {
    super()
    this.name = 'KnowledgeSnapshotConflictError'
  }
}

export interface KnowledgeMemoryRepository extends MemoryCandidateRepository {
  listMemories<const Status extends KnowledgeMemoryStatus = KnowledgeMemoryStatus>(
    input?: KnowledgeMemoryListInput<Status>,
  ): Promise<readonly (KnowledgeMemoryRecord & { status: Status })[]>
  saveMemory(
    input: KnowledgeMemoryWrite,
    options?: KnowledgeMemorySaveOptions,
  ): Promise<KnowledgeMemoryRecord>
  /** Correct only the reviewed text/value, without changing scope or activation. */
  updateMemoryText(id: string, text: string, options: KnowledgeMemoryTextMutationOptions): Promise<KnowledgeMemoryRecord>
  updateMemoryStatus(
    id: string,
    status: KnowledgeMemoryStatus,
    options?: KnowledgeMemoryMutationOptions,
  ): Promise<void>
  deleteMemory(id: string, options?: KnowledgeMemoryMutationOptions): Promise<void>
  clearMemories(options?: KnowledgeMemoryClearOptions): Promise<void>
  searchMemories(input: KnowledgeMemorySearchInput): Promise<readonly KnowledgeMemorySearchHit[]>
  importMemories(
    memories: readonly KnowledgeMemoryWrite[],
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<readonly KnowledgeMemoryRecord[]>
}

export type KnowledgeDocumentStatus = 'ready' | 'extracting' | 'error'
export type KnowledgeEmbeddingProvider = 'hash' | 'provider' | 'onnx'

/** Stable document provenance stored independently from a concrete index. */
export interface KnowledgeDocumentRecord {
  schema: typeof KNOWLEDGE_DOCUMENT_RECORD_SCHEMA
  id: string
  title: string
  mimeType: string
  size: number
  chunkCount: number
  status: KnowledgeDocumentStatus
  error?: string
  sourceUri?: string
  rawPath?: string
  contentHash?: string
  createdAt: number
  updatedAt: number
}

export interface KnowledgeDocumentMutationOptions extends KnowledgeRepositoryOperationOptions {
  expectedDocument?: Readonly<KnowledgeDocumentRecord>
}

export interface KnowledgeDocumentSaveOptions extends KnowledgeRepositoryOperationOptions {
  /** Ordinary imports only. Check the title, content hash and ordered source chunks in the write transaction. */
  reuseIdentical?: boolean
}

export interface KnowledgeDocumentStatusMutationOptions extends KnowledgeDocumentMutationOptions {
  /** Recovery may acknowledge only the source chunks that were actually indexed. */
  expectedChunks?: readonly KnowledgeChunkRecord[]
}

export interface KnowledgeDocumentClearOptions extends KnowledgeRepositoryOperationOptions {
  /** A guarded clear only removes these records; new/unseen records are retained. */
  expectedDocuments?: readonly KnowledgeDocumentRecord[]
}

/** A persisted chunk keeps source and indexing provenance for later retrieval. */
export interface KnowledgeChunkRecord {
  schema: typeof KNOWLEDGE_CHUNK_RECORD_SCHEMA
  id: string
  documentId: string
  title: string
  content: string
  ordinal: number
  chunkIndex?: number
  sentenceStart?: number
  sentenceEnd?: number
  semanticBoundary?: string
  headingPath?: readonly string[]
  entities?: readonly string[]
  relations?: readonly string[]
  summaryNodeId?: string
  parentChunkId?: string
  qualityScore?: number
  embeddingModelId?: string
  rerankSignals?: Readonly<Record<string, number>>
  embeddingProvider?: KnowledgeEmbeddingProvider
  lastHitAt?: number
  createdAt: number
}

/** Identifies the local chunk version that produced a hit. */
export interface KnowledgeChunkHitReference {
  id: string
  retrievalRevision: string
}

/**
 * Provider-neutral FTS candidate returned before compatibility-layer
 * reranking. Provenance stays attached to the persisted chunk/document.
 */
export interface KnowledgeFtsSearchHit extends KnowledgeChunkHitReference {
  documentId: string
  title: string
  content: string
  ordinal: number
  chunkIndex?: number
  sourceUri?: string
  rawPath?: string
  score: number
}

export interface KnowledgeFtsSearchInput extends KnowledgeRepositoryOperationOptions {
  query: string
  limit: number
  knowledgeScope?: KnowledgeScope
}

/**
 * Read/write boundary for FTS candidates and hit attribution. The caller owns
 * ranking policy while the port owns persisted search data and provenance.
 */
export interface KnowledgeFtsSearchPort {
  searchFts(input: KnowledgeFtsSearchInput): Promise<readonly KnowledgeFtsSearchHit[]>
  markFtsHits(
    hits: readonly KnowledgeChunkHitReference[],
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<void>
}

/** Revalidates selected candidates against their current canonical sources. */
export interface KnowledgeFtsHitFilter {
  filterCurrentFtsHits(
    hits: readonly KnowledgeFtsSearchHit[],
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<readonly KnowledgeFtsSearchHit[]>
}

export interface KnowledgeContextHits {
  memoryHits: readonly KnowledgeMemorySearchHit[]
  ftsHits: readonly KnowledgeFtsSearchHit[]
}

export interface KnowledgeContextHitFilter {
  /** Revalidate the original hits against one local snapshot, without recording additional hits. */
  filterCurrentContextHits(input: KnowledgeContextHits & KnowledgeRepositoryOperationOptions): Promise<KnowledgeContextHits>
}

export interface KnowledgeDocumentRepository {
  loadSnapshot(
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<KnowledgeRepositorySnapshot>
  prepareReplacementSnapshot(
    snapshot: KnowledgeRepositorySnapshot,
    mergeBase?: KnowledgeRepositorySnapshot,
  ): KnowledgeRepositorySnapshot
  saveDocument(
    document: KnowledgeDocumentRecord,
    chunks: readonly KnowledgeChunkRecord[],
    options?: KnowledgeDocumentSaveOptions,
  ): Promise<void | { existing: KnowledgeDocumentRecord }>
  listDocuments(options?: KnowledgeRepositoryOperationOptions): Promise<readonly KnowledgeDocumentRecord[]>
  listChunks(
    documentId?: string,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<readonly KnowledgeChunkRecord[]>
  deleteDocument(id: string, options?: KnowledgeDocumentMutationOptions): Promise<void>
  clearDocuments(options?: KnowledgeDocumentClearOptions): Promise<void>
  updateDocumentStatus(
    id: string,
    status: KnowledgeDocumentStatus,
    error?: string,
    options?: KnowledgeDocumentStatusMutationOptions,
  ): Promise<void>
  replaceSnapshot(
    snapshot: KnowledgeRepositorySnapshot,
    options?: KnowledgeSnapshotReplacementOptions,
  ): Promise<void>
}

export type KnowledgeLocalSourceReference =
  | { type: 'knowledge'; documentId: string }
  | { type: 'memory'; memoryId: string; conversationId: string }

/** Current retained text, not a historical citation snapshot or an original file. */
export type KnowledgeLocalSource =
  | { type: 'knowledge'; document: KnowledgeDocumentRecord; chunks: readonly KnowledgeChunkRecord[] }
  | { type: 'memory'; memory: KnowledgeMemoryRecord }

export interface KnowledgeLocalSourceReader {
  /** Reads one consistent source; missing and out-of-scope references both return undefined. */
  readLocalSource(
    reference: KnowledgeLocalSourceReference,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<KnowledgeLocalSource | undefined>
}

export type KnowledgeRepository = KnowledgeMemoryRepository & KnowledgeDocumentRepository & KnowledgeFtsSearchPort
  & KnowledgeFtsHitFilter & KnowledgeContextHitFilter & KnowledgeLocalSourceReader

export interface KnowledgeDocumentImportInput {
  title: string
  mimeType: string
  size: number
  text: string
  sourceUri?: string
  rawPath?: string
}

export interface KnowledgeDocumentImportResult {
  documentId: string
  title: string
  chunkCount: number
  /** Existing local source matched instead of writing or indexing a new document. */
  existing?: KnowledgeDocumentImportIdentity
  sourceUri?: string
  rawPath?: string
  contentHash?: string
}

/**
 * Boundary for document parsing/indexing implementations. The knowledge module
 * validates the request and result even when a legacy importer is still bound
 * at bootstrap.
 */
export interface KnowledgeDocumentImportPort {
  import(
    input: KnowledgeDocumentImportInput,
    options: { signal: AbortSignal },
  ): Promise<unknown>
}

export interface KnowledgeDocumentImportUseCase {
  import(
    input: KnowledgeDocumentImportInput,
    options: { signal: AbortSignal },
  ): Promise<KnowledgeDocumentImportResult>
}

export interface KnowledgeDocumentImportDependencies {
  port: KnowledgeDocumentImportPort
  maxTextChars?: number
}

/**
 * Secondary-index boundary used after the canonical document/chunk bundle is
 * durable. Implementations may maintain vector, graph, or provider indexes,
 * but do not own the canonical knowledge records.
 */
export interface KnowledgeDocumentIndexPort {
  synchronize(
    document: KnowledgeDocumentRecord,
    chunks: readonly KnowledgeChunkRecord[],
    options: { signal: AbortSignal },
  ): Promise<void>
}

export interface KnowledgeDocumentImportIdentity {
  id: string
  contentHash: string
  createdAt: number
}

export interface KnowledgeDocumentImporterDependencies {
  repository: KnowledgeDocumentRepository
  index?: KnowledgeDocumentIndexPort
  selfTest?: boolean
  /** Capture ownership before a write can commit and then report cancellation. */
  onDocumentPrepared?: (identity: KnowledgeDocumentImportIdentity) => void
  clock?: Clock
  ids?: IdGenerator
  targetChunkLength?: number
}

export interface ContextSnapshotRecord {
  schema: typeof KNOWLEDGE_CONTEXT_SNAPSHOT_RECORD_SCHEMA
  snapshot: ContextSnapshot
  conversationId: string
  requestMessageId?: string
  providerContext: string
  sources: readonly ContextSourceReference[]
  citations: readonly ContextCitation[]
}

export interface ContextSnapshotRepository {
  save(record: ContextSnapshotRecord, options?: KnowledgeRepositoryOperationOptions): Promise<void>
  get(id: ContextSnapshotId): Promise<ContextSnapshotRecord | undefined>
}

export interface ContextAssemblyInput {
  conversationId: string
  conversationMessageIds: readonly string[]
  /** Already included in the user request. Metadata only, never retrieved or appended again. */
  capturedAttachments?: readonly Pick<ContextSourceReference, 'id' | 'title'>[]
  requestMessageId?: string
  requestText: string
  cancellationSignal?: AbortSignal
}

export interface AssembledContext {
  snapshot: ContextSnapshot
  providerContext: string
  sources: readonly ContextSourceReference[]
  citations: readonly ContextCitation[]
}

export type ContextAssemblyErrorCode =
  | 'cancelled'
  | 'invalid_input'
  | 'retrieval_failed'
  | 'retrieval_invalid'
  | 'persistence_failed'

export interface ContextSnapshotAssembler {
  assemble(input: ContextAssemblyInput): Promise<Result<AssembledContext, ContextAssemblyErrorCode>>
}

export interface ContextSnapshotAssemblerDependencies {
  clock: Clock
  ids: IdGenerator
  repository: ContextSnapshotRepository
  retriever?: KnowledgeContextRetriever
  maxProviderContextChars?: number
}

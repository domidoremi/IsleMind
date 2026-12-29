import type { Clock } from '@/core'
import type {
  KnowledgeChunk,
  KnowledgeDocument,
  MemorySourceKind,
} from '@/types/contextContracts'
import {
  LOCAL_USER_MEMORY_SCOPE_ID,
  KNOWLEDGE_CHUNK_RECORD_SCHEMA,
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  type KnowledgeChunkRecord,
  type KnowledgeDocumentRecord,
  type KnowledgeMemoryRecord,
  type KnowledgeMemoryScope,
  type KnowledgeMemorySensitivity,
  type KnowledgeMemorySourceKind,
  type KnowledgeMemoryStatus,
  type KnowledgeMemoryWrite,
  type KnowledgeRepository,
  type KnowledgeRepositoryOperationOptions,
  type KnowledgeRepositorySnapshot,
} from '../contracts'
import { buildKnowledgeChunkMetadata } from '../domain/knowledgeChunkMetadata'
import { isSelfTestDocument } from '../domain/knowledgeScope'
import { isTemporarySelfTestMemory } from '../domain/knowledgeSelfTest'

const MAX_PORTABLE_DATE_TIMESTAMP = 8_640_000_000_000_000

/** Portable backup DTO retained at the untrusted storage boundary. */
export interface PortableKnowledgeSnapshot {
  memories: PortableMemoryItem[]
  documents: KnowledgeDocument[]
  chunks: KnowledgeChunk[]
}

export interface SelectiveKnowledgeRestoreTargets {
  readonly reviewedAt: number
  readonly memories: readonly KnowledgeMemoryWrite[]
  readonly documentIds: readonly string[]
  readonly chunkOwners: ReadonlyMap<string, string>
}

export interface KnowledgeRestoreRevisionOptions extends KnowledgeRepositoryOperationOptions {
  /** Omitted for a full replacement, which can also remove records missing from the backup. */
  readonly selective?: SelectiveKnowledgeRestoreTargets
}

export interface KnowledgeImportMergeBase extends KnowledgeRepositorySnapshot {
  /** Timestamps affect which duplicate a later memory in the same batch updates. */
  readonly reviewedAt?: number
}

/** Use the import normalization without building metadata for the incoming chunks. */
export function selectiveKnowledgeRestoreTargets(snapshot: Partial<PortableKnowledgeSnapshot>, now: number): SelectiveKnowledgeRestoreTargets {
  return {
    reviewedAt: now,
    memories: (snapshot.memories ?? []).map(memory => toImportedMemoryWrite(memory, now)),
    documentIds: (snapshot.documents ?? []).map(document => normalizeText(document.id)),
    chunkOwners: new Map((snapshot.chunks ?? []).map(chunk => [normalizeText(chunk.id), normalizeText(chunk.documentId)])),
  }
}

/** Validate the selected backup before preview and preparation without rebuilding chunk metadata. */
export function assertPortableKnowledgeSnapshot(snapshot: PortableKnowledgeSnapshot): void {
  if (!Array.isArray(snapshot?.memories) || !Array.isArray(snapshot.documents) || !Array.isArray(snapshot.chunks)) {
    throw new TypeError('The knowledge backup must contain memory, document and chunk lists.')
  }
  for (const memory of snapshot.memories) {
    if (!hasText(memory?.id) || !hasText(memory?.content)) throw new TypeError('The backup contains an incomplete memory.')
  }
  const documents = new Map<string, { count: number; ordinals: Set<number> }>()
  for (const document of snapshot.documents) {
    const id = optionalText(document?.id)
    if (!id || documents.has(id) || !hasText(document.title) || optionalNonNegativeInteger(document.chunkCount) === undefined) {
      throw new TypeError('The backup contains an invalid or repeated document.')
    }
    documents.set(id, { count: document.chunkCount, ordinals: new Set() })
  }
  const chunkIds = new Set<string>()
  for (const chunk of snapshot.chunks) {
    const id = optionalText(chunk?.id)
    const document = documents.get(optionalText(chunk?.documentId) ?? '')
    if (!id || chunkIds.has(id) || !document || !hasText(chunk.content)
      || optionalNonNegativeInteger(chunk.ordinal) === undefined || document.ordinals.has(chunk.ordinal)) {
      throw new TypeError('The backup contains an invalid or repeated document chunk.')
    }
    chunkIds.add(id)
    document.ordinals.add(chunk.ordinal)
  }
  for (const { count, ordinals } of documents.values()) {
    if (ordinals.size !== count) throw new TypeError('The backup document chunk count does not match its chunks.')
  }
}

/** Untrusted portable representation; structured fields remain optional for legacy exports. */
export interface PortableMemoryItem {
  id: string
  content: string
  status: KnowledgeMemoryStatus
  scope?: KnowledgeMemoryScope
  subject?: string
  key?: string
  value?: string
  sensitivity?: KnowledgeMemorySensitivity
  sourceMessageIds?: string[]
  validFrom?: number
  validUntil?: number
  supersedesId?: string
  conflictWithId?: string
  conversationId?: string
  sourceKind?: KnowledgeMemorySourceKind
  sourceDetail?: string
  confidence?: number
  lastHitAt?: number
  lastConfirmedAt?: number
  createdAt: number
  updatedAt: number
}

export interface PortableKnowledgeSnapshotDependencies {
  repository: KnowledgeRepository
  replaceSnapshot: (
    snapshot: KnowledgeRepositorySnapshot,
    options?: KnowledgeRepositoryOperationOptions,
  ) => Promise<void>
  clock: Pick<Clock, 'now'>
  fallbackChunkTitle: () => string
}

export interface PortableKnowledgeSnapshotService {
  exportSnapshot(options?: KnowledgeRepositoryOperationOptions): Promise<PortableKnowledgeSnapshot>
  prepareImportSnapshot(snapshot: Partial<PortableKnowledgeSnapshot>, mergeBase?: KnowledgeImportMergeBase): KnowledgeRepositorySnapshot
  importSnapshot(
    snapshot: Partial<PortableKnowledgeSnapshot>,
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<void>
  importMemoriesForReview(
    memories: readonly PortableMemoryItem[],
    options?: KnowledgeRepositoryOperationOptions,
  ): Promise<void>
}

export function createPortableKnowledgeSnapshotService(
  dependencies: PortableKnowledgeSnapshotDependencies,
): PortableKnowledgeSnapshotService {
  return {
    async exportSnapshot(options = {}) {
      throwIfAborted(options.signal)
      const { memories, documents, chunks } = await dependencies.repository.loadSnapshot(options)
      throwIfAborted(options.signal)
      return {
        memories: memories.filter(memory => !isTemporarySelfTestMemory(memory)).map(toMemoryItem),
        documents: documents.filter(document => !isSelfTestDocument(document.id)).map(toKnowledgeDocument),
        chunks: chunks.filter(chunk => !isSelfTestDocument(chunk.documentId)).map(toKnowledgeChunk)
          .sort((left, right) => right.createdAt - left.createdAt || left.ordinal - right.ordinal),
      }
    },

    prepareImportSnapshot(snapshot, mergeBase) {
      const imported = prepareImportedKnowledgeSnapshot(snapshot, mergeBase?.reviewedAt ?? dependencies.clock.now(), dependencies.fallbackChunkTitle)
      return dependencies.repository.prepareReplacementSnapshot(imported, mergeBase)
    },

    async importSnapshot(snapshot, options = {}) {
      throwIfAborted(options.signal)
      const records = dependencies.repository.prepareReplacementSnapshot(
        prepareImportedKnowledgeSnapshot(
          snapshot,
          dependencies.clock.now(),
          dependencies.fallbackChunkTitle,
        ),
      )
      throwIfAborted(options.signal)
      await dependencies.replaceSnapshot(records, { signal: options.signal })
      throwIfAborted(options.signal)
    },

    async importMemoriesForReview(memories, options = {}) {
      throwIfAborted(options.signal)
      if (!memories.length) return
      const now = dependencies.clock.now()
      // Portable claims are not local approval or retrieval evidence.
      const records = memories
        .filter(memory => memory.id && memory.content?.trim())
        .map((memory) => toImportedMemoryWrite({ ...memory, status: 'pending', lastConfirmedAt: undefined, lastHitAt: undefined }, now))
      throwIfAborted(options.signal)
      await dependencies.repository.importMemories(records, { signal: options.signal })
      // The repository has committed; later cancellation cannot undo this import.
    },
  }
}

function prepareImportedKnowledgeSnapshot(
  snapshot: Partial<PortableKnowledgeSnapshot>,
  now: number,
  fallbackChunkTitle: () => string,
): KnowledgeRepositorySnapshot {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new TypeError('The knowledge backup must be an object.')
  }
  const { memories = [], documents = [], chunks = [] } = snapshot
  assertPortableKnowledgeSnapshot({ memories, documents, chunks })
  return {
    memories: memories.map(memory => toImportedMemoryWrite(memory, now)),
    documents: documents.map(document => toImportedDocumentRecord(document, now)),
    chunks: chunks.map(chunk => toImportedChunkRecord(chunk, now, fallbackChunkTitle)),
  }
}

function toImportedMemoryWrite(memory: PortableMemoryItem, now: number): KnowledgeMemoryWrite {
  const content = normalizeText(memory.content)
  const sourceKind = memory.sourceKind == null ? 'imported' : normalizeMemorySourceKind(memory.sourceKind)
  return {
    id: memory.id,
    content,
    status: normalizeMemoryStatus(memory.status),
    ...(memory.scope ? { scope: normalizeMemoryScope(memory.scope, memory.conversationId) } : {}),
    ...(optionalText(memory.subject) ? { subject: optionalText(memory.subject) } : {}),
    ...(optionalText(memory.key) ? { key: optionalText(memory.key) } : {}),
    ...(optionalText(memory.value) ? { value: optionalText(memory.value) } : {}),
    sensitivity: normalizeMemorySensitivity(memory.sensitivity),
    sourceMessageIds: normalizeSourceMessageIds(memory.sourceMessageIds),
    ...(optionalTimestamp(memory.validFrom) === undefined ? {} : { validFrom: optionalTimestamp(memory.validFrom) }),
    ...(optionalTimestamp(memory.validUntil) === undefined ? {} : { validUntil: optionalTimestamp(memory.validUntil) }),
    ...(optionalText(memory.supersedesId) ? { supersedesId: optionalText(memory.supersedesId) } : {}),
    ...(optionalText(memory.conflictWithId) ? { conflictWithId: optionalText(memory.conflictWithId) } : {}),
    ...(optionalText(memory.conversationId) ? { conversationId: optionalText(memory.conversationId) } : {}),
    sourceKind,
    ...(optionalText(memory.sourceDetail) ? { sourceDetail: optionalText(memory.sourceDetail) } : {}),
    confidence: normalizeConfidence(memory.confidence ?? defaultMemoryConfidence(sourceKind)),
    ...(optionalTimestamp(memory.lastHitAt) === undefined ? {} : { lastHitAt: optionalTimestamp(memory.lastHitAt) }),
    ...(optionalTimestamp(memory.lastConfirmedAt) === undefined ? {} : { lastConfirmedAt: optionalTimestamp(memory.lastConfirmedAt) }),
    createdAt: timestamp(memory.createdAt, now),
    updatedAt: timestamp(memory.updatedAt, now),
  }
}

function toImportedDocumentRecord(document: KnowledgeDocument, now: number): KnowledgeDocumentRecord {
  const sourceUri = document.sourceUri?.trim()
  const rawPath = document.rawPath?.trim()
  return {
    schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
    id: normalizeText(document.id),
    title: normalizeText(document.title),
    mimeType: optionalText(document.mimeType) ?? 'text/plain',
    size: nonNegativeInteger(document.size),
    chunkCount: document.chunkCount,
    status: document.status === 'extracting' || document.status === 'error' ? document.status : 'ready',
    ...(optionalText(document.error) ? { error: optionalText(document.error) } : {}),
    ...(sourceUri ? { sourceUri } : {}),
    ...(rawPath ? { rawPath } : {}),
    ...(optionalText(document.contentHash) ? { contentHash: optionalText(document.contentHash) } : {}),
    createdAt: timestamp(document.createdAt, now),
    updatedAt: timestamp(document.updatedAt, now),
  }
}

function toImportedChunkRecord(
  chunk: KnowledgeChunk,
  now: number,
  fallbackChunkTitle: () => string,
): KnowledgeChunkRecord {
  const { content, ordinal } = chunk
  const title = optionalText(chunk.title) ?? fallbackChunkTitle()
  const metadata = buildKnowledgeChunkMetadata(content, title)
  return {
    schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA,
    id: normalizeText(chunk.id),
    documentId: normalizeText(chunk.documentId),
    title,
    content,
    ordinal,
    chunkIndex: optionalNonNegativeInteger(chunk.chunkIndex) ?? ordinal,
    ...(optionalNonNegativeInteger(chunk.sentenceStart) === undefined ? {} : { sentenceStart: optionalNonNegativeInteger(chunk.sentenceStart) }),
    ...(optionalNonNegativeInteger(chunk.sentenceEnd) === undefined ? {} : { sentenceEnd: optionalNonNegativeInteger(chunk.sentenceEnd) }),
    semanticBoundary: optionalText(chunk.semanticBoundary) ?? metadata.semanticBoundary,
    headingPath: chunk.headingPath ?? metadata.headingPath,
    entities: chunk.entities ?? metadata.entities,
    relations: chunk.relations ?? metadata.relations,
    ...(optionalText(chunk.summaryNodeId) ? { summaryNodeId: optionalText(chunk.summaryNodeId) } : {}),
    ...(optionalText(chunk.parentChunkId) ? { parentChunkId: optionalText(chunk.parentChunkId) } : {}),
    qualityScore: unitInterval(chunk.qualityScore) ?? metadata.qualityScore,
    ...(optionalText(chunk.embeddingModelId) ? { embeddingModelId: optionalText(chunk.embeddingModelId) } : {}),
    rerankSignals: chunk.rerankSignals ?? metadata.rerankSignals,
    embeddingProvider: chunk.embeddingProvider === 'provider' || chunk.embeddingProvider === 'onnx' ? chunk.embeddingProvider : 'hash',
    ...(optionalTimestamp(chunk.lastHitAt) === undefined ? {} : { lastHitAt: optionalTimestamp(chunk.lastHitAt) }),
    createdAt: timestamp(chunk.createdAt, now),
  }
}

function toMemoryItem(record: KnowledgeMemoryWrite): PortableMemoryItem {
  if (!record.id || record.createdAt === undefined || record.updatedAt === undefined) {
    throw new TypeError('The coherent knowledge snapshot contains an incomplete memory record.')
  }
  return {
    id: record.id,
    content: record.content,
    status: record.status,
    ...(record.scope ? { scope: { ...record.scope } } : {}),
    ...(record.subject ? { subject: record.subject } : {}),
    ...(record.key ? { key: record.key } : {}),
    ...(record.value ? { value: record.value } : {}),
    ...(record.sensitivity ? { sensitivity: record.sensitivity } : {}),
    ...(record.sourceMessageIds ? { sourceMessageIds: [...record.sourceMessageIds] } : {}),
    ...(record.validFrom === undefined ? {} : { validFrom: record.validFrom }),
    ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
    ...(record.supersedesId ? { supersedesId: record.supersedesId } : {}),
    ...(record.conflictWithId ? { conflictWithId: record.conflictWithId } : {}),
    ...(record.conversationId ? { conversationId: record.conversationId } : {}),
    sourceKind: record.sourceKind,
    ...(record.sourceDetail ? { sourceDetail: record.sourceDetail } : {}),
    ...(record.confidence === undefined ? {} : { confidence: record.confidence }),
    ...(record.lastHitAt === undefined ? {} : { lastHitAt: record.lastHitAt }),
    ...(record.lastConfirmedAt === undefined ? {} : { lastConfirmedAt: record.lastConfirmedAt }),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function toKnowledgeDocument(record: KnowledgeDocumentRecord): KnowledgeDocument {
  const { schema: _schema, ...document } = record
  return document
}

function toKnowledgeChunk(record: KnowledgeChunkRecord): KnowledgeChunk {
  const { schema: _schema, headingPath, entities, relations, rerankSignals, ...chunk } = record
  return {
    ...chunk,
    ...(headingPath ? { headingPath: [...headingPath] } : {}),
    ...(entities ? { entities: [...entities] } : {}),
    ...(relations ? { relations: [...relations] } : {}),
    ...(rerankSignals ? { rerankSignals: { ...rerankSignals } } : {}),
  }
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function optionalText(value: string | undefined): string | undefined {
  return value?.replace(/\s+/g, ' ').trim() || undefined
}

function normalizeMemorySourceKind(value: unknown): KnowledgeMemorySourceKind {
  return value === 'manual' || value === 'deterministic' || value === 'model' || value === 'imported' || value === 'legacy' ? value : 'legacy'
}

function normalizeMemoryStatus(value: unknown): KnowledgeMemoryStatus {
  return value === 'active' || value === 'superseded' || value === 'disabled' ? value : 'pending'
}

function normalizeMemoryScope(
  value: KnowledgeMemoryScope,
  conversationId: string | undefined,
): KnowledgeMemoryScope {
  const candidate = value as unknown as Record<string, unknown>
  const kind = candidate.kind === 'user' || candidate.kind === 'conversation' ? candidate.kind : undefined
  const id = optionalText(typeof candidate.id === 'string' ? candidate.id : undefined)
  if (kind && id) return { kind, id }
  const fallbackConversationId = optionalText(conversationId)
  return fallbackConversationId
    ? { kind: 'conversation', id: fallbackConversationId }
    : { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID }
}

function normalizeMemorySensitivity(value: unknown): KnowledgeMemorySensitivity {
  return value === 'sensitive' ? 'sensitive' : 'normal'
}

function normalizeSourceMessageIds(value: readonly string[] | undefined): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => optionalText(item))
    .filter((item): item is string => Boolean(item))
    .slice(0, 64)))
}

function normalizeConfidence(value: number | null | undefined): number | undefined {
  if (value == null || Number.isNaN(value)) return undefined
  return Number(Math.max(0, Math.min(1, value)).toFixed(2))
}

function defaultMemoryConfidence(sourceKind: MemorySourceKind): number {
  return sourceKind === 'manual' ? 1 : sourceKind === 'deterministic' ? 0.82 : sourceKind === 'model' ? 0.68 : sourceKind === 'imported' ? 0.74 : 0.5
}

function timestamp(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= MAX_PORTABLE_DATE_TIMESTAMP ? value : fallback
}

function optionalTimestamp(value: number | undefined): number | undefined {
  return Number.isSafeInteger(value) && (value ?? -1) >= 0 ? value : undefined
}

function nonNegativeInteger(value: number | undefined): number {
  return Number.isSafeInteger(value) && (value ?? -1) >= 0 ? value as number : 0
}

function optionalNonNegativeInteger(value: number | undefined): number | undefined {
  return Number.isSafeInteger(value) && (value ?? -1) >= 0 ? value : undefined
}

function unitInterval(value: number | undefined): number | undefined {
  return value === undefined || !Number.isFinite(value) ? undefined : Math.max(0, Math.min(1, value))
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('Portable knowledge snapshot operation was cancelled.')
  error.name = 'AbortError'
  throw error
}

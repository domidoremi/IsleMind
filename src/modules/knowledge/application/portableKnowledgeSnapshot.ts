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
  prepareImportSnapshot(snapshot: Partial<PortableKnowledgeSnapshot>, mergeBase?: KnowledgeRepositorySnapshot): KnowledgeRepositorySnapshot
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
      const imported = prepareImportedKnowledgeSnapshot(snapshot, dependencies.clock.now(), dependencies.fallbackChunkTitle)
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
        .map((memory) => toImportedMemoryWrite({ ...memory, status: 'pending', lastConfirmedAt: undefined, lastHitAt: undefined }, now))
        .filter((memory): memory is KnowledgeMemoryWrite => memory !== undefined)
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
  return {
    memories: (Array.isArray(snapshot.memories) ? snapshot.memories : [])
      .map((memory) => toImportedMemoryWrite(memory, now))
      .filter((memory): memory is KnowledgeMemoryWrite => memory !== undefined),
    documents: (Array.isArray(snapshot.documents) ? snapshot.documents : [])
      .map((document) => toImportedDocumentRecord(document, now))
      .filter((document): document is KnowledgeDocumentRecord => document !== undefined),
    chunks: (Array.isArray(snapshot.chunks) ? snapshot.chunks : [])
      .map((chunk) => toImportedChunkRecord(chunk, now, fallbackChunkTitle))
      .filter((chunk): chunk is KnowledgeChunkRecord => chunk !== undefined),
  }
}

function toImportedMemoryWrite(memory: Partial<PortableMemoryItem>, now: number): KnowledgeMemoryWrite | undefined {
  if (!memory.id) return undefined
  const content = normalizeText(memory.content ?? '')
  if (!content) return undefined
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

function toImportedDocumentRecord(document: Partial<KnowledgeDocument>, now: number): KnowledgeDocumentRecord | undefined {
  const id = optionalText(document.id)
  const title = optionalText(document.title)
  if (!id || !title) return undefined
  return {
    schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
    id,
    title,
    mimeType: optionalText(document.mimeType) ?? 'text/plain',
    size: nonNegativeInteger(document.size),
    chunkCount: nonNegativeInteger(document.chunkCount),
    status: document.status === 'extracting' || document.status === 'error' ? document.status : 'ready',
    ...(optionalText(document.error) ? { error: optionalText(document.error) } : {}),
    ...(optionalText(document.sourceUri) ? { sourceUri: optionalText(document.sourceUri) } : {}),
    ...(optionalText(document.rawPath) ? { rawPath: optionalText(document.rawPath) } : {}),
    ...(optionalText(document.contentHash) ? { contentHash: optionalText(document.contentHash) } : {}),
    createdAt: timestamp(document.createdAt, now),
    updatedAt: timestamp(document.updatedAt, now),
  }
}

function toImportedChunkRecord(
  chunk: Partial<KnowledgeChunk>,
  now: number,
  fallbackChunkTitle: () => string,
): KnowledgeChunkRecord | undefined {
  const id = optionalText(chunk.id)
  const documentId = optionalText(chunk.documentId)
  const content = chunk.content ?? ''
  if (!id || !documentId || !content) return undefined
  const title = optionalText(chunk.title) ?? fallbackChunkTitle()
  const metadata = buildKnowledgeChunkMetadata(content, title)
  const ordinal = nonNegativeInteger(chunk.ordinal)
  return {
    schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA,
    id,
    documentId,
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

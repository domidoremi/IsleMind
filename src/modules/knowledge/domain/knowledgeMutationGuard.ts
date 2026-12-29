import {
  KnowledgeRepositoryConflictError,
  type KnowledgeDocumentClearOptions,
  type KnowledgeDocumentMutationOptions,
  type KnowledgeDocumentRecord,
  type KnowledgeDocumentStatusMutationOptions,
  type KnowledgeChunkRecord,
  type KnowledgeFtsSearchHit,
  type KnowledgeMemoryClearOptions,
  type KnowledgeMemoryMutationOptions,
  type KnowledgeMemoryRecord,
} from '../contracts'

export function snapshotKnowledgeMemory<T extends Readonly<KnowledgeMemoryRecord>>(memory: T): T {
  return {
    ...memory,
    ...(memory.scope ? { scope: { ...memory.scope } } : {}),
    ...(memory.sourceMessageIds ? { sourceMessageIds: [...memory.sourceMessageIds] } : {}),
  }
}

type GuardedKnowledgeMutationOptions = KnowledgeMemoryMutationOptions & KnowledgeMemoryClearOptions
  & KnowledgeDocumentMutationOptions & KnowledgeDocumentClearOptions & KnowledgeDocumentStatusMutationOptions

export function snapshotKnowledgeChunk(chunk: Readonly<KnowledgeChunkRecord>): KnowledgeChunkRecord {
  return {
    ...chunk,
    ...(chunk.headingPath ? { headingPath: [...chunk.headingPath] } : {}),
    ...(chunk.entities ? { entities: [...chunk.entities] } : {}),
    ...(chunk.relations ? { relations: [...chunk.relations] } : {}),
    ...(chunk.rerankSignals ? { rerankSignals: { ...chunk.rerankSignals } } : {}),
  }
}

/** Capture consent before awaiting admission; keep the original cancellation signal. */
export function snapshotKnowledgeMutationOptions<T extends GuardedKnowledgeMutationOptions>(operation: T): T {
  return {
    ...operation,
    ...(operation.expectedMemory !== undefined ? { expectedMemory: snapshotKnowledgeMemory(operation.expectedMemory) } : {}),
    ...(operation.expectedActiveMemory !== undefined ? {
      expectedActiveMemory: operation.expectedActiveMemory ? snapshotKnowledgeMemory(operation.expectedActiveMemory) : null,
    } : {}),
    ...(operation.expectedMemories !== undefined ? { expectedMemories: operation.expectedMemories.map(snapshotKnowledgeMemory) } : {}),
    ...(operation.expectedDocument !== undefined ? { expectedDocument: { ...operation.expectedDocument } } : {}),
    ...(operation.expectedDocuments !== undefined ? { expectedDocuments: operation.expectedDocuments.map(document => ({ ...document })) } : {}),
    ...(operation.expectedChunks !== undefined ? { expectedChunks: operation.expectedChunks.map(snapshotKnowledgeChunk) } : {}),
  }
}

// Retrieval updates lastHitAt without changing the reviewed memory.
const memoryScalarFields = [
  'schema', 'id', 'content', 'status', 'subject', 'key', 'value', 'sensitivity',
  'validFrom', 'validUntil', 'supersedesId', 'conflictWithId', 'conversationId',
  'sourceKind', 'sourceDetail', 'confidence', 'lastConfirmedAt',
  'createdAt', 'updatedAt',
] as const

const documentFields = [
  'schema', 'id', 'title', 'mimeType', 'size', 'chunkCount', 'status', 'error',
  'sourceUri', 'rawPath', 'contentHash', 'createdAt', 'updatedAt',
] as const

export function knowledgeMemoryLogicalKey(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

export function assertKnowledgeMemoryUnchanged(
  current: KnowledgeMemoryRecord | undefined,
  expected: Readonly<KnowledgeMemoryRecord>,
): asserts current is KnowledgeMemoryRecord {
  if (!current
    || memoryScalarFields.some(field => current[field] !== expected[field])
    || current.scope.kind !== expected.scope?.kind
    || current.scope.id !== expected.scope?.id
    || current.sourceMessageIds.length !== expected.sourceMessageIds?.length
    || current.sourceMessageIds.some((id, index) => id !== expected.sourceMessageIds[index])) {
    throw new KnowledgeRepositoryConflictError()
  }
}

export function assertKnowledgeDocumentUnchanged(
  current: KnowledgeDocumentRecord | undefined,
  expected: Readonly<KnowledgeDocumentRecord>,
): void {
  if (!current || documentFields.some(field => current[field] !== expected[field])) {
    throw new KnowledgeRepositoryConflictError()
  }
}

export function assertKnowledgeChunkSourcesUnchanged(
  current: readonly KnowledgeChunkRecord[],
  expected: readonly KnowledgeChunkRecord[],
): void {
  if (!knowledgeChunkSourcesMatch(current, expected)) throw new KnowledgeRepositoryConflictError()
}

/** FTS scores vary by query; the source, including its document path, must still match. */
export function knowledgeFtsSourceMatches(current: KnowledgeFtsSearchHit | undefined, hit: KnowledgeFtsSearchHit): boolean {
  return current !== undefined
    && current.id === hit.id
    && current.retrievalRevision === hit.retrievalRevision
    && current.documentId === hit.documentId
    && current.title === hit.title
    && current.content === hit.content
    && current.ordinal === hit.ordinal
    && current.chunkIndex === hit.chunkIndex
    && current.sourceUri === hit.sourceUri
    && current.rawPath === hit.rawPath
}

/** Derived index provenance and retrieval hit times can change during reindexing. */
export function knowledgeChunkSourcesMatch(
  current: readonly KnowledgeChunkRecord[],
  expected: readonly KnowledgeChunkRecord[],
): boolean {
  const fields = [
    'schema', 'id', 'documentId', 'title', 'content', 'ordinal', 'chunkIndex',
    'sentenceStart', 'sentenceEnd', 'semanticBoundary', 'parentChunkId',
    'qualityScore', 'embeddingModelId', 'createdAt',
  ] as const
  const byId = new Map(current.map(chunk => [chunk.id, chunk]))
  if (current.length !== expected.length || byId.size !== current.length ||
    new Set(expected.map(chunk => chunk.id)).size !== expected.length) return false
  for (const chunk of expected) {
    const retained = byId.get(chunk.id)
    if (!retained || fields.some(field => retained[field] !== chunk[field])) return false
    for (const field of ['headingPath', 'entities', 'relations'] as const) {
      const a = retained[field], b = chunk[field]
      if (a?.length !== b?.length || a?.some((item, index) => item !== b?.[index])) return false
    }
    const a = retained.rerankSignals, b = chunk.rerankSignals
    if (Boolean(a) !== Boolean(b) || Object.keys(a ?? {}).length !== Object.keys(b ?? {}).length ||
      Object.keys(a ?? {}).some(key => a?.[key] !== b?.[key])) return false
  }
  return true
}

function memoryFactIdentity({ scope, subject, key }: KnowledgeMemoryRecord) {
  if (!subject || !key) return undefined
  return JSON.stringify([scope.kind, scope.id, knowledgeMemoryLogicalKey(subject), knowledgeMemoryLogicalKey(key)])
}

/** Only one record can be active for a given fact, even when the values agree. */
export function findCompetingMemoryFacts(selected: readonly KnowledgeMemoryRecord[]) {
  const firstByFact = new Map<string, KnowledgeMemoryRecord>()
  for (const memory of selected) {
    const identity = memoryFactIdentity(memory)
    if (!identity) continue
    const first = firstByFact.get(identity)
    if (first) return [first, memory] as const
    firstByFact.set(identity, memory)
  }
}

export function knowledgeMemoryReviewMutationOptions<T extends KnowledgeMemoryRecord>(
  memory: T,
  catalog: readonly KnowledgeMemoryRecord[],
) {
  const identity = memoryFactIdentity(memory)
  const active = identity
    ? catalog.find(item => item.id !== memory.id && item.status === 'active' && memoryFactIdentity(item) === identity)
    : undefined
  return {
    expectedMemory: snapshotKnowledgeMemory(memory),
    expectedActiveMemory: active ? snapshotKnowledgeMemory(active) : null,
  } satisfies KnowledgeMemoryMutationOptions
}

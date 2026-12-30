import { systemClock, type IdGenerator } from '@/core'
import { createSearchScheduler } from '@/utils/searchScheduler'
import {
  KNOWLEDGE_CHUNK_RECORD_SCHEMA,
  KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH,
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  KnowledgeRepositoryConflictError,
  type KnowledgeChunkRecord,
  type KnowledgeDocumentImportPort,
  type KnowledgeDocumentImporterDependencies,
  type KnowledgeDocumentRecord,
} from '../contracts'
import { buildKnowledgeChunkMetadata } from '../domain/knowledgeChunkMetadata'
import { KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX } from '../domain/knowledgeScope'
import { DEFAULT_TARGET_CHUNK_LENGTH, MAX_CHUNK_LENGTH, scanKnowledgeSentenceChunks } from '../domain/knowledgeSentenceSegmentation'
import { truncateKnowledgeText } from '../domain/knowledgeText'
import { KnowledgeDocumentImportCancelledError, KnowledgeDocumentImportDataError } from './knowledgeDocumentImport'

/**
 * Target-owned import pipeline. Canonical records are committed before
 * secondary index work begins, and their status makes an interrupted or
 * failed synchronization recoverable and observable.
 */
export function createKnowledgeDocumentImporter(
  dependencies: KnowledgeDocumentImporterDependencies,
): KnowledgeDocumentImportPort {
  const clock = dependencies.clock ?? systemClock
  const ids = dependencies.ids ?? createSystemIdGenerator(clock.now)
  const targetChunkLength = dependencies.targetChunkLength ?? DEFAULT_TARGET_CHUNK_LENGTH
  if (!Number.isSafeInteger(targetChunkLength) || targetChunkLength <= 0 || targetChunkLength > MAX_CHUNK_LENGTH) {
    throw new KnowledgeDocumentImportDataError('The knowledge chunk target length is invalid.')
  }

  return {
    async import(input, { signal }) {
      throwIfAborted(signal)
      input = { ...input }
      const now = clock.now()
      const documentId = ids.next(dependencies.selfTest ? KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX : 'knowledge-document')
      const sourceUri = normalizeKnowledgeSourceLabel(input.sourceUri)
        ?? normalizeKnowledgeSourceLabel(input.rawPath)
        ?? normalizeKnowledgeSourceLabel(input.title)
      function* prepare() {
        const drafts = yield* scanKnowledgeSentenceChunks(input.text, targetChunkLength)
        if (!drafts.length) throw new KnowledgeDocumentImportDataError('The document contains no indexable text.')
        const chunks: KnowledgeChunkRecord[] = []
        for (const [ordinal, draft] of drafts.entries()) {
          const metadata = buildKnowledgeChunkMetadata(draft.content, input.title)
          chunks.push({
            schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA,
            id: ids.next('knowledge-chunk'),
            documentId,
            title: input.title,
            content: draft.content,
            ordinal,
            chunkIndex: ordinal,
            sentenceStart: draft.sentenceStart,
            sentenceEnd: draft.sentenceEnd,
            ...metadata,
            embeddingProvider: 'hash',
            createdAt: now,
          })
          yield
        }
        const contentHash = yield* scanTextHash(input.text)
        return { chunks, contentHash }
      }
      // Preparation has many cheap steps; retain the time budget without yielding every 512 sentences.
      const prepared = await createSearchScheduler(signal, { sliceSteps: 32_768 }).scan(prepare())
      if (!prepared || signal.aborted) throw new KnowledgeDocumentImportCancelledError()
      const { chunks, contentHash } = prepared
      const document: KnowledgeDocumentRecord = {
        schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
        id: documentId,
        title: input.title,
        mimeType: input.mimeType,
        size: input.size,
        chunkCount: chunks.length,
        status: dependencies.index ? 'extracting' : 'ready',
        ...(sourceUri === undefined ? {} : { sourceUri }),
        ...(input.rawPath === undefined ? {} : { rawPath: input.rawPath }),
        contentHash,
        createdAt: now,
        updatedAt: now,
      }

      dependencies.onDocumentPrepared?.({ id: documentId, contentHash, createdAt: now })
      const source = { expectedDocument: document, expectedChunks: chunks }
      let existing: KnowledgeDocumentRecord | undefined
      try {
        const saved = await dependencies.repository.saveDocument(document, chunks, { signal, reuseIdentical: !dependencies.selfTest })
        existing = saved?.existing
        // The earlier import owns its indexes and status, even if still in progress.
        if (!existing && dependencies.index) {
          throwIfAborted(signal)
          await dependencies.index.synchronize({ ...document, status: 'ready' }, chunks, { signal })
          throwIfAborted(signal)
          await dependencies.repository.updateDocumentStatus(documentId, 'ready', undefined, { ...source, signal })
        }
      } catch (error) {
        if (dependencies.index && !(error instanceof KnowledgeRepositoryConflictError)) {
          // A canonical save can commit before reporting cancellation or a lost acknowledgment.
          // Recover only this import's still-pending source, without inheriting cancellation.
          await dependencies.repository.updateDocumentStatus(documentId, 'error', indexFailureMessage(error), source).catch(() => undefined)
        }
        throw error
      }

      const stored = existing ?? document
      return {
        documentId: stored.id,
        title: stored.title,
        chunkCount: stored.chunkCount,
        ...(stored.sourceUri === undefined ? {} : { sourceUri: stored.sourceUri }),
        ...(stored.rawPath === undefined ? {} : { rawPath: stored.rawPath }),
        contentHash: stored.contentHash,
        ...(existing ? { existing: { id: existing.id, createdAt: existing.createdAt, contentHash } } : {}),
      }
    },
  }
}

function indexFailureMessage(error: unknown): string {
  const message = error instanceof Error && error.message.trim()
  if (!message) return 'Knowledge index synchronization failed.'
  return truncateKnowledgeText(message, KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH)
}

function normalizeKnowledgeSourceLabel(value: string | undefined): string | undefined {
  const text = value?.replace(/\s+/g, ' ').trim()
  if (!text || /^https?:\/\//i.test(text)) return text || undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const parsed = new URL(text)
      const segments = decodeURIComponent(parsed.pathname.replace(/\/+$/, '')).split('/').filter(Boolean)
      return segments.at(-1) ?? parsed.hostname ?? text
    } catch {
      return text
    }
  }
  return text
}

function* scanTextHash(value: string): Generator<void, string> {
  let hash = 2_166_136_261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16_777_619)
    if ((index & 0xfff) === 0xfff) yield
  }
  return (hash >>> 0).toString(16)
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new KnowledgeDocumentImportCancelledError()
}

function createSystemIdGenerator(now: () => number): IdGenerator {
  let sequence = 0
  return {
    next(prefix) {
      sequence += 1
      return `${prefix}-${now().toString(36)}-${sequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    },
  }
}

import { systemClock, type IdGenerator } from '@/core'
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
import { truncateKnowledgeText } from '../domain/knowledgeText'
import { KnowledgeDocumentImportCancelledError, KnowledgeDocumentImportDataError } from './knowledgeDocumentImport'

const DEFAULT_TARGET_CHUNK_LENGTH = 1_200
const MAX_CHUNK_LENGTH = 1_600
const OVERLAP_SENTENCES = 2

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
      const now = clock.now()
      const documentId = ids.next(dependencies.selfTest ? KNOWLEDGE_SELF_TEST_DOCUMENT_PREFIX : 'knowledge-document')
      const drafts = splitText(input.text, targetChunkLength)
      if (!drafts.length) throw new KnowledgeDocumentImportDataError('The document contains no indexable text.')
      const sourceUri = normalizeKnowledgeSourceLabel(input.sourceUri)
        ?? normalizeKnowledgeSourceLabel(input.rawPath)
        ?? normalizeKnowledgeSourceLabel(input.title)
      const chunks = drafts.map((draft, ordinal): KnowledgeChunkRecord => {
        const metadata = buildKnowledgeChunkMetadata(draft.content, input.title)
        return {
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
        }
      })
      const contentHash = hashText(input.text)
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
      await dependencies.repository.saveDocument(document, chunks, { signal })
      if (dependencies.index) {
        const source = { expectedDocument: document, expectedChunks: chunks }
        try {
          throwIfAborted(signal)
          await dependencies.index.synchronize({ ...document, status: 'ready' }, chunks, { signal })
          throwIfAborted(signal)
          await dependencies.repository.updateDocumentStatus(documentId, 'ready', undefined, { ...source, signal })
        } catch (error) {
          if (error instanceof KnowledgeRepositoryConflictError) throw error
          // Cancellation still needs a recoverable status, but only for this import's source.
          await dependencies.repository.updateDocumentStatus(documentId, 'error', indexFailureMessage(error), source).catch(() => undefined)
          throw error
        }
      }

      return {
        documentId,
        title: document.title,
        chunkCount: chunks.length,
        ...(sourceUri === undefined ? {} : { sourceUri }),
        ...(document.rawPath === undefined ? {} : { rawPath: document.rawPath }),
        contentHash: document.contentHash,
      }
    },
  }
}

function indexFailureMessage(error: unknown): string {
  const message = error instanceof Error && error.message.trim()
  if (!message) return 'Knowledge index synchronization failed.'
  return truncateKnowledgeText(message, KNOWLEDGE_DOCUMENT_ERROR_MAX_LENGTH)
}

interface ChunkDraft {
  content: string
  sentenceStart: number
  sentenceEnd: number
}

function splitText(text: string, targetLength: number): ChunkDraft[] {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []
  const sentences = segmentSentences(normalized)
  const chunks: ChunkDraft[] = []
  let current: string[] = []
  let currentStart = 0
  let index = 0
  const flush = (endIndex: number) => {
    const content = current.join('').trim()
    if (content) chunks.push({ content, sentenceStart: currentStart, sentenceEnd: Math.max(currentStart, endIndex) })
  }
  while (index < sentences.length) {
    const sentence = sentences[index]
    if (sentence.length > MAX_CHUNK_LENGTH) {
      flush(index - 1)
      for (let start = 0; start < sentence.length;) {
        let end = Math.min(start + MAX_CHUNK_LENGTH, sentence.length)
        // A boundary on the first UTF-16 unit of a pair must move before it.
        if (sentence.codePointAt(end - 1)! > 0xffff) end -= 1
        const content = sentence.slice(start, end).trim()
        if (content) chunks.push({ content, sentenceStart: index, sentenceEnd: index })
        start = end
      }
      current = []
      index += 1
      continue
    }
    if (!current.length) currentStart = index
    const nextLength = current.join('').length + sentence.length
    if (current.length && (nextLength > targetLength || nextLength > MAX_CHUNK_LENGTH)) {
      flush(index - 1)
      current = current.length > OVERLAP_SENTENCES ? current.slice(-OVERLAP_SENTENCES) : []
      // Keep the newest overlap that leaves room for new text.
      while (current.length && current.join('').length + sentence.length > targetLength) current.shift()
      currentStart = index - current.length
    }
    current.push(sentence)
    index += 1
  }
  flush(sentences.length - 1)
  return chunks
}

function segmentSentences(text: string): string[] {
  const Segmenter = (Intl as typeof Intl & { Segmenter?: new (
    locale?: string,
    options?: Record<string, string>,
  ) => { segment: (input: string) => Iterable<{ segment: string }> } }).Segmenter
  // Preserve separators in both modes; the segments are rejoined as source text.
  if (Segmenter) {
    try {
      const result = Array.from(new Segmenter(undefined, { granularity: 'sentence' }).segment(text), item => item.segment)
      if (result.length) return result
    } catch {}
  }
  return text.match(/[^。！？!?;；\n]+[。！？!?;；]*|[。！？!?;；]+|\n+/g) ?? [text]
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

function hashText(value: string): string {
  let hash = 2_166_136_261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16_777_619)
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

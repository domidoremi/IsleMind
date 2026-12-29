import type { MemoryCandidateMessage } from '../domain/memoryCandidatePolicy'
import {
  collectDeterministicStructuredMemoryCandidates,
  isUsefulMemoryCandidate,
  MEMORY_CANDIDATE_BATCH_SIZE,
  normalizeMemoryCandidateText,
  parseMemoryCandidateFact,
} from '../domain/memoryCandidatePolicy'
import { LOCAL_USER_MEMORY_SCOPE_ID } from '../contracts'
import type { MemoryCandidatePersistenceUseCase } from './memoryCandidatePersistence'

export interface MemoryExtractionInput {
  conversationId: string
  conversationMemoryOnly?: boolean
  messages: readonly MemoryCandidateMessage[]
  memoryEnabled: boolean
  modelExtraction?: {
    generate(recentTranscript: string, signal?: AbortSignal): Promise<string>
    onFailure?(error: unknown): Promise<void>
  }
  sourceDetails: {
    deterministic: string
    model: string
  }
  signal?: AbortSignal
}

export interface MemoryExtractionUseCase {
  extract(input: MemoryExtractionInput): Promise<string[]>
}

export function createMemoryExtractionUseCase(
  persistence: MemoryCandidatePersistenceUseCase,
): MemoryExtractionUseCase {
  return {
    async extract(input) {
      throwIfMemoryExtractionAborted(input.signal)
      if (!input.memoryEnabled) return []

      const { conversationId, conversationMemoryOnly } = input
      const recentMessages = input.messages
        .filter((message) => message.status === 'done' && message.content.trim())
        .slice(-6)
      const recent = recentMessages
        .map((message) => `${message.role}: ${message.content}`)
        .join('\n')
      if (!recent) return []

      const modelSourceMessageIds = recentMessages.flatMap((message) => {
        const messageId = message.role === 'user' ? message.id?.trim() : undefined
        return messageId ? [messageId] : []
      })
      const deterministicItems = collectDeterministicStructuredMemoryCandidates(input.messages)
      let modelItems: string[] = []
      if (input.modelExtraction) {
        try {
          modelItems = collectMemoryExtractionItems(await input.modelExtraction.generate(recent, input.signal))
        } catch (error) {
          if (isMemoryExtractionCancellation(error, input.signal)) throw toMemoryExtractionAbortError(error)
          try {
            // Observational diagnostics must not hold deterministic persistence or cancellation open.
            void input.modelExtraction.onFailure?.(error).catch(() => undefined)
          } catch {
            // Runtime telemetry must never suppress deterministic extraction.
          }
        }
      }

      throwIfMemoryExtractionAborted(input.signal)
      return persistence.persist({
        conversationId,
        scope: conversationMemoryOnly
          ? { kind: 'conversation', id: conversationId }
          : { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID },
        candidates: [
          ...deterministicItems.map((candidate) => ({
            ...candidate,
            sourceKind: 'deterministic' as const,
            sourceDetail: input.sourceDetails.deterministic,
            confidence: 0.82,
            sensitivity: 'normal' as const,
          })),
          ...modelItems.map((content) => ({
            content,
            ...parseMemoryCandidateFact(content),
            sourceKind: 'model' as const,
            sourceDetail: input.sourceDetails.model,
            sourceMessageIds: modelSourceMessageIds,
            confidence: 0.68,
            sensitivity: 'normal' as const,
          })),
        ],
        cancellationSignal: input.signal,
      })
    },
  }
}

export function parseMemoryExtractionItems(raw: string): string[] {
  return collectMemoryExtractionItems(raw).slice(0, MEMORY_CANDIDATE_BATCH_SIZE)
}

function collectMemoryExtractionItems(raw: string): string[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const jsonCandidates = [
    cleaned,
    cleaned.match(/\[[\s\S]*\]/)?.[0] ?? '',
  ].filter(Boolean)

  for (const candidate of jsonCandidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => {
            if (typeof item === 'string') return item
            if (item && typeof item === 'object') {
              const value = item as Record<string, unknown>
              return [value.memory, value.content, value.text, value.preference, value.fact]
                .find((field): field is string => typeof field === 'string')
            }
            return ''
          })
          .filter((item): item is string => typeof item === 'string')
          .map(normalizeMemoryCandidateText)
          .filter(isUsefulMemoryCandidate)
      }
    } catch {}
  }

  return cleaned
    .split('\n')
    .map((line) => line.replace(/^[-*\d.\s]+/, '').trim())
    .map(normalizeMemoryCandidateText)
    .filter(isUsefulMemoryCandidate)
}

function throwIfMemoryExtractionAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw toMemoryExtractionAbortError(signal.reason)
}

function isMemoryExtractionCancellation(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
}

function toMemoryExtractionAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const error = new Error('Memory extraction was cancelled.')
  error.name = 'AbortError'
  return error
}

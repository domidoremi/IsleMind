import { snapshotPlainData } from '@/core'
import {
  isUsefulMemoryCandidate,
  MEMORY_CANDIDATE_BATCH_SIZE,
  normalizeMemoryCandidateKey,
  normalizeMemoryCandidateText,
} from '../domain/memoryCandidatePolicy'
import type {
  KnowledgeMemoryScope,
  KnowledgeMemorySensitivity,
  MemoryCandidateRepository,
  MemoryCandidateSourceKind,
} from '../contracts'
import { LOCAL_USER_MEMORY_SCOPE_ID } from '../contracts'

export interface MemoryCandidatePersistenceInput {
  conversationId: string
  scope?: KnowledgeMemoryScope
  candidates: readonly MemoryCandidateInput[]
  cancellationSignal?: AbortSignal
}

export interface MemoryCandidateInput {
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

export interface MemoryCandidatePersistenceUseCase {
  persist(input: MemoryCandidatePersistenceInput): Promise<string[]>
}

export function createMemoryCandidatePersistenceUseCase(
  repository: MemoryCandidateRepository,
): MemoryCandidatePersistenceUseCase {
  // Detached replies share a user scope. Queue only their read/insert phase, not model generation.
  const writes = new Map<string, Promise<void>>()
  return {
    async persist(input) {
      const { cancellationSignal: signal, ...request } = input
      throwIfAborted(signal)
      const { conversationId, scope: requestedScope, candidates } = snapshotPlainData(request)
      const scope: KnowledgeMemoryScope = requestedScope ?? (conversationId.trim()
        ? { kind: 'conversation', id: conversationId.trim() }
        : { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID })
      const scopeKey = `${scope.kind}:${scope.id.trim()}`
      const previous = writes.get(scopeKey)
      let release!: () => void
      const done = new Promise<void>(resolve => { release = resolve })
      // A cancelled waiter may finish before its predecessor. Keep the predecessor in the chain.
      const tail = previous ? previous.then(() => done) : done
      writes.set(scopeKey, tail)
      void tail.then(() => { if (writes.get(scopeKey) === tail) writes.delete(scopeKey) })
      try {
        if (previous) await waitForPreviousWrite(previous, signal)
        throwIfAborted(signal)
        const existing = new Set(
          (await repository.listAll({ signal, scope }))
            .map((item) => normalizeMemoryCandidateKey(item.content))
            .filter(Boolean),
        )
        throwIfAborted(signal)
        const added: string[] = []
        for (const candidate of mergeCandidates(candidates, existing)) {
          throwIfAborted(signal)
          const pendingCandidate = {
            conversationId,
            content: candidate.content,
            ...(candidate.subject === undefined ? {} : { subject: candidate.subject }),
            ...(candidate.key === undefined ? {} : { key: candidate.key }),
            ...(candidate.value === undefined ? {} : { value: candidate.value }),
            sourceKind: candidate.sourceKind,
            sourceDetail: candidate.sourceDetail,
            confidence: candidate.confidence,
            ...(requestedScope === undefined ? {} : { scope: requestedScope }),
            ...(candidate.sourceMessageIds === undefined ? {} : { sourceMessageIds: candidate.sourceMessageIds }),
            ...(candidate.sensitivity === undefined ? {} : { sensitivity: candidate.sensitivity }),
          }
          const memory = await repository.addPending(pendingCandidate, { signal })
          throwIfAborted(signal)
          if (!memory) continue
          added.push(memory.content)
        }
        return added
      } catch (error) {
        throwIfAborted(signal)
        throw error
      } finally {
        release()
      }
    },
  }
}

function waitForPreviousWrite(previous: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return previous
  return new Promise<void>((resolve, reject) => {
    const cancel = () => reject(createMemoryPersistenceAbortError(signal.reason))
    signal.addEventListener('abort', cancel, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    })
  })
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  throw createMemoryPersistenceAbortError(signal.reason)
}

function createMemoryPersistenceAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const error = new Error('Memory candidate persistence was cancelled.')
  error.name = 'AbortError'
  return error
}

function mergeCandidates(
  candidates: readonly MemoryCandidateInput[],
  savedKeys: ReadonlySet<string>,
): MemoryCandidateInput[] {
  const byKey = new Map<string, MemoryCandidateInput>()
  for (const candidate of candidates) {
    const content = normalizeMemoryCandidateText(candidate.content)
    if (!isUsefulMemoryCandidate(content)) continue
    const key = normalizeMemoryCandidateKey(content)
    if (!key || savedKeys.has(key)) continue
    const existing = byKey.get(key)
    if (!existing) {
      // Later duplicates can still strengthen an admitted candidate or add sources.
      if (byKey.size < MEMORY_CANDIDATE_BATCH_SIZE) byKey.set(key, { ...candidate, content })
      continue
    }
    const stronger = candidate.confidence > existing.confidence ? { ...candidate, content } : existing
    const mergedSourceMessageIds = Array.from(new Set([
      ...(existing.sourceMessageIds ?? []),
      ...(candidate.sourceMessageIds ?? []),
    ]))
    byKey.set(key, {
      ...stronger,
      ...(mergedSourceMessageIds.length ? { sourceMessageIds: mergedSourceMessageIds } : {}),
    })
  }
  return Array.from(byKey.values())
}

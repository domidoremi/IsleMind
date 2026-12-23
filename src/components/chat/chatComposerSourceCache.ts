import {
  abortOnConversationStoreRestore,
  getConversationStoreRestoreRevision,
  isConversationStoreRevisionCurrent,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { KnowledgeMemoryRecord } from '@/modules/knowledge'
import type { KnowledgeDocument, MemoryItem } from '@/types/contextContracts'
import type { SkillDefinition } from '@/types/skillContracts'

export interface ComposerSourceSnapshot {
  skills: SkillDefinition[]
  documents: KnowledgeDocument[]
  memories: (MemoryItem & Pick<KnowledgeMemoryRecord, 'scope' | 'validFrom' | 'validUntil'>)[]
}

export interface ComposerSourceLoaders {
  loadSkills: () => Promise<SkillDefinition[]>
  loadDocuments: (signal?: AbortSignal) => Promise<KnowledgeDocument[]>
  loadMemories: (signal?: AbortSignal) => Promise<ComposerSourceSnapshot['memories']>
}

export const COMPOSER_SOURCE_CACHE_TTL_MS = 15_000

let cache: { expiresAt: number; snapshot: ComposerSourceSnapshot } | null = null
let cacheGeneration = 0
let cacheRestoreRevision = 0
let inFlight: ComposerSourceLoadEntry | null = null

interface ComposerSourceLoadEntry {
  token: object
  controller: AbortController
  promise: Promise<ComposerSourceSnapshot>
}

export function invalidateComposerSourceCache(): void {
  cacheGeneration += 1
  cache = null
  const previous = inFlight
  inFlight = null
  previous?.controller.abort()
}

function createAbortError(): Error {
  const error = new Error('Composer source loading was aborted')
  error.name = 'AbortError'
  return error
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createAbortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(createAbortError())
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function startComposerSourceLoad(loaders: ComposerSourceLoaders): ComposerSourceLoadEntry {
  const generation = cacheGeneration
  const controller = new AbortController()
  const detach = abortOnConversationStoreRestore(controller)
  const token = {}
  let complete = true
  const promise = (async () => {
    const loadOptional = async <T>(load: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        const value = await load()
        if (controller.signal.aborted) throw createAbortError()
        return value
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) throw error
        complete = false
        return fallback
      }
    }
    const [skills, documents, memories] = await Promise.all([
      loadOptional(loaders.loadSkills, []),
      loadOptional(() => loaders.loadDocuments(controller.signal), []),
      loadOptional(() => loaders.loadMemories(controller.signal), []),
    ])
    return { skills, documents, memories }
  })().then((snapshot) => {
    if (
      complete &&
      !controller.signal.aborted &&
      generation === cacheGeneration &&
      inFlight?.token === token
    ) {
      cache = { expiresAt: globalThis.performance.now() + COMPOSER_SOURCE_CACHE_TTL_MS, snapshot }
    }
    return snapshot
  }).finally(() => {
    if (inFlight?.token === token) inFlight = null
  })
  // A storage read may still be waiting even after its snapshot is invalidated.
  const entry = { token, controller, promise: awaitWithAbort(promise, controller.signal).catch((error) => {
    // A failed shared load no longer has consumers for any remaining source reads.
    controller.abort()
    throw error
  }).finally(detach) }
  inFlight = entry
  return entry
}

export async function loadComposerSourceSnapshot(
  loaders: ComposerSourceLoaders,
  signal?: AbortSignal,
  onInvalidation: 'abort' | 'reload' = 'abort',
): Promise<ComposerSourceSnapshot> {
  // Recovery may have replaced all three sources while no chat was mounted.
  const revision = getConversationStoreRestoreRevision()
  if (cacheRestoreRevision !== revision) {
    invalidateComposerSourceCache()
    cacheRestoreRevision = revision
  }
  while (!signal?.aborted && isConversationStoreRevisionCurrent(revision)) {
    if (cache && cache.expiresAt > globalThis.performance.now()) return cache.snapshot
    const generation = cacheGeneration
    const entry = inFlight ?? startComposerSourceLoad(loaders)
    try {
      const snapshot = await awaitWithAbort(entry.promise, signal)
      if (generation === cacheGeneration && isConversationStoreRevisionCurrent(revision)) return snapshot
      throw createAbortError()
    } catch (error) {
      // Only an explicit invalidation can start another shared read.
      if (onInvalidation === 'abort' || generation === cacheGeneration) throw error
    }
  }
  throw createAbortError()
}

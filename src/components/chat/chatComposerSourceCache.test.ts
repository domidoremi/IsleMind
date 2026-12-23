import {
  COMPOSER_SOURCE_CACHE_TTL_MS,
  invalidateComposerSourceCache,
  loadComposerSourceSnapshot,
  type ComposerSourceSnapshot,
} from './chatComposerSourceCache'
import type { SkillDefinition } from '@/types/skillContracts'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'

function createSkill(id: string): SkillDefinition {
  return {
    schema: 'islemind.skill.v1',
    id,
    name: 'One',
    description: '',
    layer: 'base',
    tags: [],
    priority: 1,
    systemPrompt: '',
    variables: [],
    createdAt: 1,
    updatedAt: 1,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe('chat composer source cache', () => {
  beforeEach(() => {
    invalidateComposerSourceCache()
  })

  it('reuses the short-lived snapshot after the first source read', async () => {
    const calls = { skills: 0, documents: 0, memories: 0 }
    const loaders = {
      loadSkills: async () => {
        calls.skills += 1
        return [createSkill('skill-1')]
      },
      loadDocuments: async () => {
        calls.documents += 1
        return []
      },
      loadMemories: async () => {
        calls.memories += 1
        return []
      },
    }

    const first = await loadComposerSourceSnapshot(loaders)
    const second = await loadComposerSourceSnapshot(loaders)
    const third = await loadComposerSourceSnapshot({
      loadSkills: async () => {
        throw new Error('cache should be used')
      },
      loadDocuments: async () => {
        throw new Error('cache should be used')
      },
      loadMemories: async () => {
        throw new Error('cache should be used')
      },
    })

    expect(first).toBe(second)
    expect(third).toBe(first)
    expect(calls).toEqual({ skills: 1, documents: 1, memories: 1 })
  })

  it('expires snapshots on monotonic time when the system clock moves backward', async () => {
    jest.useFakeTimers()
    try {
      let loadCount = 0
      const loaders = {
        loadSkills: async () => [createSkill(`skill-${++loadCount}`)],
        loadDocuments: async () => [],
        loadMemories: async () => [],
      }
      const initial = await loadComposerSourceSnapshot(loaders)
      jest.setSystemTime(Date.now() - COMPOSER_SOURCE_CACHE_TTL_MS * 10)
      const beforeExpiry = await loadComposerSourceSnapshot(loaders)
      expect(beforeExpiry).toBe(initial)
      expect(loadCount).toBe(1)

      await jest.advanceTimersByTimeAsync(COMPOSER_SOURCE_CACHE_TTL_MS)
      const afterExpiry = await loadComposerSourceSnapshot(loaders)
      expect(afterExpiry).not.toBe(initial)
      expect(loadCount).toBe(2)
    } finally {
      jest.useRealTimers()
    }
  })

  it.each(['skills', 'documents', 'memories'] as const)('keeps available sources and retries a failed %s read on reopen', async source => {
    const complete: ComposerSourceSnapshot = {
      skills: [createSkill('skill-1')],
      documents: [{ id: 'doc-1', title: 'Notes', mimeType: 'text/plain', size: 10, chunkCount: 1, status: 'ready', createdAt: 1, updatedAt: 1 }],
      memories: [{ id: 'memory-1', content: 'remember', status: 'active', scope: { kind: 'user', id: 'local-user' }, createdAt: 1, updatedAt: 1 }],
    }
    const skills = jest.fn(async () => complete.skills)
    const documents = jest.fn(async () => complete.documents)
    const memories = jest.fn(async () => complete.memories)
    const loaders = { loadSkills: skills, loadDocuments: documents, loadMemories: memories }
    const unavailable = { skills, documents, memories }[source]
    unavailable.mockRejectedValueOnce(new Error('Source temporarily unavailable'))

    await expect(loadComposerSourceSnapshot(loaders)).resolves.toEqual({ ...complete, [source]: [] })
    const recovered = await loadComposerSourceSnapshot(loaders)
    expect(recovered).toEqual(complete)
    await expect(loadComposerSourceSnapshot(loaders)).resolves.toBe(recovered)
    expect(unavailable).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent source reads into one shared request', async () => {
    const skillsGate = deferred<SkillDefinition[]>()
    const calls = { skills: 0, documents: 0, memories: 0 }
    const loaders = {
      loadSkills: async () => {
        calls.skills += 1
        return skillsGate.promise
      },
      loadDocuments: async () => {
        calls.documents += 1
        return []
      },
      loadMemories: async () => {
        calls.memories += 1
        return []
      },
    }

    const firstPromise = loadComposerSourceSnapshot(loaders)
    const secondPromise = loadComposerSourceSnapshot(loaders)
    expect(calls).toEqual({ skills: 1, documents: 1, memories: 1 })
    skillsGate.resolve([createSkill('shared')])

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first).toBe(second)
  })

  it('does not cancel a shared request when one caller leaves', async () => {
    const skillsGate = deferred<SkillDefinition[]>()
    const leaving = new AbortController()
    const loaders = {
      loadSkills: async () => skillsGate.promise,
      loadDocuments: async () => [],
      loadMemories: async () => [],
    }

    const firstPromise = loadComposerSourceSnapshot(loaders, leaving.signal)
    const secondPromise = loadComposerSourceSnapshot(loaders)
    leaving.abort()
    skillsGate.resolve([createSkill('surviving')])

    await expect(firstPromise).rejects.toMatchObject({ name: 'AbortError' })
    await expect(secondPromise).resolves.toMatchObject({ skills: [{ id: 'surviving' }] })
  })

  it('cancels in-flight sources before recovery and never retries them against the replacement store', async () => {
    const skills = deferred<SkillDefinition[]>()
    const loadSkills = jest.fn(() => skills.promise)
    const loadDocuments = jest.fn(async (_signal?: AbortSignal) => [])
    const loaders = { loadSkills, loadDocuments, loadMemories: async () => [] }
    const pending = loadComposerSourceSnapshot(loaders, undefined, 'reload')
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    try {
      await withConversationStoreRestore(async () => {
        expect(loadDocuments.mock.calls[0][0]?.aborted).toBe(true)
        await expect(loadComposerSourceSnapshot(loaders)).rejects.toMatchObject({ name: 'AbortError' })
      })
      await cancelled
      expect(loadSkills).toHaveBeenCalledTimes(1)
      const fresh = await loadComposerSourceSnapshot({ ...loaders, loadSkills: async () => [createSkill('new')] })
      expect(fresh.skills.map(item => item.id)).toEqual(['new'])
    } finally {
      skills.resolve([createSkill('old')])
      await cancelled
    }
  })

  it('does not let an invalidated in-flight result repopulate the cache', async () => {
    const staleSkills = deferred<SkillDefinition[]>()
    const staleLoad = loadComposerSourceSnapshot({
      loadSkills: async () => staleSkills.promise,
      loadDocuments: async () => [],
      loadMemories: async () => [],
    })
    invalidateComposerSourceCache()
    const fresh = await loadComposerSourceSnapshot({
      loadSkills: async () => [createSkill('fresh')],
      loadDocuments: async () => [],
      loadMemories: async () => [],
    })
    staleSkills.resolve([createSkill('stale')])

    await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' })
    const cached = await loadComposerSourceSnapshot({
      loadSkills: async () => {
        throw new Error('fresh cache should be used')
      },
      loadDocuments: async () => {
        throw new Error('fresh cache should be used')
      },
      loadMemories: async () => {
        throw new Error('fresh cache should be used')
      },
    })
    expect(cached).toBe(fresh)
  })

  it('does not restart an invalidated read after the last subscriber leaves', async () => {
    const gate = deferred<SkillDefinition[]>()
    const loadSkills = jest.fn(() => gate.promise)
    const leaving = new AbortController()
    const pending = loadComposerSourceSnapshot({
      loadSkills, loadDocuments: async () => [], loadMemories: async () => [],
    }, leaving.signal, 'reload')
    invalidateComposerSourceCache()
    leaving.abort()
    gate.resolve([])
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(loadSkills).toHaveBeenCalledTimes(1)
  })

  it('propagates a source cancellation without retrying it as cache invalidation', async () => {
    const error = Object.assign(new Error('Read cancelled'), { name: 'AbortError' })
    const loadSkills = jest.fn().mockRejectedValueOnce(error).mockResolvedValue([])
    const pending = loadComposerSourceSnapshot({
      loadSkills, loadDocuments: async () => [], loadMemories: async () => [],
    }, new AbortController().signal, 'reload')
    await expect(pending).rejects.toBe(error)
    expect(loadSkills).toHaveBeenCalledTimes(1)
  })

  it.each(['skills', 'documents', 'memories'] as const)('cancels remaining reads when %s cancels the shared load', async source => {
    const error = Object.assign(new Error('Source read cancelled'), { name: 'AbortError' })
    const documents = deferred<ComposerSourceSnapshot['documents']>()
    const memories = deferred<ComposerSourceSnapshot['memories']>()
    let documentsSignal: AbortSignal | undefined
    let memoriesSignal: AbortSignal | undefined
    const loadSkills = jest.fn(async () => {
      if (source === 'skills') throw error
      return []
    })
    const loadDocuments = jest.fn((signal?: AbortSignal) => {
      documentsSignal = signal
      return source === 'documents' ? Promise.reject(error) : documents.promise
    })
    const loadMemories = jest.fn((signal?: AbortSignal) => {
      memoriesSignal = signal
      return source === 'memories' ? Promise.reject(error) : memories.promise
    })
    try {
      await expect(loadComposerSourceSnapshot({ loadSkills, loadDocuments, loadMemories },
        new AbortController().signal, 'reload')).rejects.toBe(error)
      expect(documentsSignal?.aborted).toBe(true)
      expect(memoriesSignal?.aborted).toBe(true)
      expect(loadSkills).toHaveBeenCalledTimes(1)
      expect(loadDocuments).toHaveBeenCalledTimes(1)
      expect(loadMemories).toHaveBeenCalledTimes(1)
    } finally {
      documents.resolve([])
      memories.resolve([])
    }
  })

  it('caches successful empty lists until invalidation', async () => {
    let calls = 0
    const loaders = {
      loadSkills: async () => {
        calls += 1
        return []
      },
      loadDocuments: async () => [],
      loadMemories: async () => [],
    }

    const empty = await loadComposerSourceSnapshot(loaders)
    await expect(loadComposerSourceSnapshot(loaders)).resolves.toBe(empty)
    expect(calls).toBe(1)
    invalidateComposerSourceCache()

    const fresh = await loadComposerSourceSnapshot({
      loadSkills: async () => {
        calls += 1
        return []
      },
      loadDocuments: async () => [],
      loadMemories: async () => [],
    })

    expect(fresh.documents).toEqual([])
    expect(calls).toBe(2)
  })
})

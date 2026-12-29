import {
  createKnowledgeRetrievalUseCase,
  type KnowledgeRetrievalDiagnosticEvent,
} from './knowledgeRetrievalUseCase'
import { runAgenticRag } from './ragOrchestration'
import type { Settings } from '@/types/settingsContracts'

function createBlockedDiagnostic(detail: KnowledgeRetrievalDiagnosticEvent['detail']) {
  let announceStarted!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => { announceStarted = resolve })
  const blocked = new Promise<void>((resolve) => { release = resolve })

  return {
    async expectCancellation(controller: AbortController, search: Promise<unknown>) {
      await started
      try {
        controller.abort()
        const nextTurn = new Promise<void>(resolve => setImmediate(resolve))
        await expect(Promise.race([search, nextTurn])).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        release()
        await Promise.allSettled([search])
      }
    },
    async report(event: KnowledgeRetrievalDiagnosticEvent) {
      if (event.detail !== detail) return
      announceStarted()
      await blocked
    },
  }
}

describe('knowledge retrieval diagnostics', () => {
  it('keeps the FTS fallback available when diagnostic reporting fails', async () => {
    const retrieval = createKnowledgeRetrievalUseCase<{
      id: string
      documentId: string
      title: string
    }>({
      async searchFts() {
        return [{ id: 'fallback', documentId: 'doc-1', title: 'Fallback source' }]
      },
      indexedSearch: {
        async searchHybrid() {
          throw new Error('hybrid index unavailable')
        },
        async searchAgentic() {
          return []
        },
      },
      async report() {
        throw new Error('diagnostics unavailable')
      },
    })

    await expect(retrieval.searchWithFallback({
      query: 'fallback source',
      limit: 1,
      ragMode: 'hybrid',
      embeddingMode: 'local',
    })).resolves.toEqual([{ id: 'fallback', documentId: 'doc-1', title: 'Fallback source' }])
  })

  it.each(['fts', 'hybrid'] as const)('propagates exhausted %s retrieval failures even when diagnostics fail', async ragMode => {
    const failure = new Error('FTS index unavailable')
    const searchFts = jest.fn().mockRejectedValue(failure)
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }>({
      searchFts,
      indexedSearch: {
        async searchHybrid() { throw new Error('hybrid index unavailable') },
        async searchAgentic() { return [] },
      },
      async report() { throw new Error('diagnostics unavailable') },
    })

    await expect(retrieval.searchWithFallback({
      query: 'missing source', limit: 1, ragMode, embeddingMode: 'local',
    })).rejects.toBe(failure)
    expect(searchFts).toHaveBeenCalledTimes(ragMode === 'fts' ? 2 : 1)
  })

  it.each(['fts', 'hybrid'] as const)('retains genuine empty %s results without starting fallback', async ragMode => {
    const searchFts = jest.fn().mockResolvedValue([])
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }>({
      searchFts,
      indexedSearch: {
        async searchHybrid() { return [] },
        async searchAgentic() { return [] },
      },
    })

    await expect(retrieval.searchWithFallback({
      query: 'missing source', limit: 1, ragMode, embeddingMode: 'local',
    })).resolves.toEqual([])
    expect(searchFts).toHaveBeenCalledTimes(ragMode === 'fts' ? 1 : 0)
  })

  it('retains an empty successful FTS fallback after hybrid retrieval fails', async () => {
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }>({
      async searchFts() { return [] },
      indexedSearch: {
        async searchHybrid() { throw new Error('hybrid index unavailable') },
        async searchAgentic() { return [] },
      },
    })

    await expect(retrieval.searchWithFallback({
      query: 'missing source', limit: 1, ragMode: 'hybrid', embeddingMode: 'local',
    })).resolves.toEqual([])
  })

  it('does not turn an agentic miss into a diagnostic failure', async () => {
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title?: string }>({
      async searchFts() { return [] },
      indexedSearch: {
        async searchHybrid() { return [] },
        async searchAgentic() { throw new Error('agentic index unavailable') },
      },
      async report() { throw new Error('diagnostics unavailable') },
    })

    await expect(retrieval.searchAgentic({ query: 'missing', limit: 4 })).resolves.toEqual([])
  })

  it('does not start FTS fallback when cancellation arrives during primary failure reporting', async () => {
    const controller = new AbortController()
    const diagnostic = createBlockedDiagnostic('hybrid_search_failed')
    let fallbackCalls = 0
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }>({
      async searchFts() {
        fallbackCalls += 1
        return [{ id: 'fallback', title: 'Fallback source' }]
      },
      indexedSearch: {
        async searchHybrid() { throw new Error('hybrid index unavailable') },
        async searchAgentic() { return [] },
      },
      report: diagnostic.report,
    })

    const search = retrieval.searchWithFallback({
      query: 'fallback source',
      limit: 1,
      ragMode: 'hybrid',
      embeddingMode: 'local',
      signal: controller.signal,
    })
    await diagnostic.expectCancellation(controller, search)
    expect(fallbackCalls).toBe(0)
  })

  it('rejects cancellation during successful FTS fallback reporting', async () => {
    const controller = new AbortController()
    const diagnostic = createBlockedDiagnostic('fts_fallback_applied')
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }>({
      async searchFts() {
        return [{ id: 'fallback', title: 'Fallback source' }]
      },
      indexedSearch: {
        async searchHybrid() { throw new Error('hybrid index unavailable') },
        async searchAgentic() { return [] },
      },
      report: diagnostic.report,
    })

    const search = retrieval.searchWithFallback({
      query: 'fallback source',
      limit: 1,
      ragMode: 'hybrid',
      embeddingMode: 'local',
      signal: controller.signal,
    })
    await diagnostic.expectCancellation(controller, search)
  })

  it('rejects cancellation during failed FTS fallback reporting', async () => {
    const controller = new AbortController()
    const diagnostic = createBlockedDiagnostic('fts_fallback_failed')
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }>({
      async searchFts() { throw new Error('FTS index unavailable') },
      indexedSearch: {
        async searchHybrid() { throw new Error('hybrid index unavailable') },
        async searchAgentic() { return [] },
      },
      report: diagnostic.report,
    })

    const search = retrieval.searchWithFallback({
      query: 'missing source',
      limit: 1,
      ragMode: 'hybrid',
      embeddingMode: 'local',
      signal: controller.signal,
    })
    await diagnostic.expectCancellation(controller, search)
  })

  it('rejects cancellation during agentic failure reporting', async () => {
    const controller = new AbortController()
    const diagnostic = createBlockedDiagnostic('agentic_search_failed')
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title?: string }>({
      async searchFts() { return [] },
      indexedSearch: {
        async searchHybrid() { return [] },
        async searchAgentic() { throw new Error('agentic index unavailable') },
      },
      report: diagnostic.report,
    })

    const search = retrieval.searchAgentic({
      query: 'missing source',
      limit: 1,
      signal: controller.signal,
    })
    await diagnostic.expectCancellation(controller, search)
  })

  it.each(['completed', 'failed'] as const)('removes the diagnostic cancellation listener after reporting %s', async completion => {
    const controller = new AbortController()
    const addListener = jest.spyOn(controller.signal, 'addEventListener')
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title?: string }>({
      async searchFts() { return [] },
      indexedSearch: {
        async searchHybrid() { return [] },
        async searchAgentic() { throw new Error('Index unavailable') },
      },
      async report() { if (completion === 'failed') throw new Error('Log unavailable') },
    })
    try {
      await expect(retrieval.searchAgentic({ query: 'local note', limit: 1, signal: controller.signal })).resolves.toEqual([])
      const listener = addListener.mock.calls.find(([type]) => type === 'abort')![1]
      expect(removeListener).toHaveBeenCalledWith('abort', listener)
    } finally { addListener.mockRestore(); removeListener.mockRestore() }
  })

  it('observes cancellation triggered synchronously by a failing diagnostic', async () => {
    const controller = new AbortController()
    const searchFts = jest.fn(async () => [])
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title?: string }>({
      searchFts,
      indexedSearch: {
        async searchHybrid() { throw new Error('Index unavailable') },
        async searchAgentic() { return [] },
      },
      report() { controller.abort(); return Promise.reject(new Error('Log unavailable')) },
    })
    await expect(retrieval.searchWithFallback({ query: 'local note', limit: 1, ragMode: 'hybrid',
      embeddingMode: 'local', signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(searchFts).not.toHaveBeenCalled()
  })

  it('keeps fast Chat retrieval on FTS without invoking advanced indexes', async () => {
    const retrievalModes: Array<'baseline' | 'advanced' | undefined> = []
    let agenticCalls = 0
    const settings = {
      language: 'en',
      ragMode: 'hybrid',
      ragProfile: 'fast',
      ragQueryRewriteEnabled: true,
    } as Settings

    await runAgenticRag({
      query: 'find the local note',
      settings,
      retrieveKnowledge: async (_query, _limit, options) => {
        retrievalModes.push(options?.mode)
        return [{
          id: 'fts-source',
          type: 'knowledge',
          title: 'Local note',
          content: 'A local note returned through FTS.',
        }]
      },
      retrieveAgentic: async () => {
        agenticCalls += 1
        return []
      },
    })

    expect(retrievalModes).toEqual(['baseline'])
    expect(agenticCalls).toBe(0)
  })

  it('keeps a balanced complex Chat query on FTS without invoking advanced indexes', async () => {
    const retrievalModes: Array<'baseline' | 'advanced' | undefined> = []
    let agenticCalls = 0
    const settings = {
      language: 'en',
      ragMode: 'hybrid',
      ragProfile: 'balanced',
      ragQueryRewriteEnabled: true,
      ragRaptorEnabled: true,
      ragGraphEnabled: true,
    } as Settings

    await runAgenticRag({
      query: 'Compare the migration risks across local notes and explain their relationships.',
      settings,
      retrieveKnowledge: async (_query, _limit, options) => {
        retrievalModes.push(options?.mode)
        return [{
          id: 'balanced-fts-source',
          type: 'knowledge',
          title: 'Migration note',
          content: 'A local note returned through the baseline FTS path.',
        }]
      },
      retrieveAgentic: async () => {
        agenticCalls += 1
        return []
      },
    })

    expect(retrievalModes.length).toBeGreaterThan(0)
    expect(retrievalModes.every((mode) => mode === 'baseline')).toBe(true)
    expect(agenticCalls).toBe(0)
  })

  it('admits hybrid and agentic retrieval only for an explicit deep plan', async () => {
    const retrievalModes: Array<'baseline' | 'advanced' | undefined> = []
    let agenticCalls = 0
    const settings = {
      language: 'en',
      ragMode: 'hybrid',
      ragProfile: 'deep',
      ragColbertEnabled: true,
    } as Settings

    await runAgenticRag({
      query: 'compare indexed notes',
      settings,
      retrieveKnowledge: async (_query, _limit, options) => {
        retrievalModes.push(options?.mode)
        return [{
          id: 'hybrid-source',
          type: 'knowledge',
          title: 'Indexed note',
          content: 'An indexed note returned through the advanced path.',
        }]
      },
      retrieveAgentic: async () => {
        agenticCalls += 1
        return []
      },
    })

    expect(retrievalModes.length).toBeGreaterThan(0)
    expect(retrievalModes.every((mode) => mode === 'advanced')).toBe(true)
    expect(agenticCalls).toBe(1)
  })

  it('surfaces embedding fallback reasons in RAG quality evidence', async () => {
    const settings = {
      language: 'en',
      ragMode: 'hybrid',
      ragProfile: 'fast',
    } as Settings

    const result = await runAgenticRag({
      query: 'find the local note',
      settings,
      retrieveKnowledge: async (_query, _limit, options) => {
        options?.onEmbeddingResolved?.({ source: 'local-hash', reason: 'provider_embedding_failed' })
        return [{
          id: 'fallback-source',
          type: 'knowledge',
          title: 'Fallback note',
          content: 'A local hash fallback result.',
        }]
      },
    })

    expect(result.quality.fallbackReasons).toEqual([
      'embedding-local-hash',
      'embedding-provider-failed',
    ])
  })
})

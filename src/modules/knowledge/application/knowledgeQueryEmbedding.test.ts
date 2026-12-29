import {
  createKnowledgeQueryEmbeddingUseCase,
  KnowledgeQueryEmbeddingCancelledError,
} from './knowledgeQueryEmbedding'

describe('knowledge query embedding fallback diagnostics', () => {
  it('reports an explicit local-hash request', async () => {
    const resolved: unknown[] = []
    const useCase = createKnowledgeQueryEmbeddingUseCase({
      async embedWithOnnx() { return null },
      async embedWithProvider() { return { embedding: [1, 0], model: 'test-model' } },
      async notifyProviderUnsupported() {},
    })

    const embedding = await useCase.resolve({
      query: 'local query',
      availableSources: [],
      embeddingMode: 'local',
      providerConfigured: false,
      providerSupportsEmbeddings: false,
      onResolved: (notice) => resolved.push(notice),
    })

    expect(embedding.embedding.length).toBeGreaterThan(0)
    expect(embedding.source).toBe('local')
    expect(resolved).toEqual([{ source: 'local-hash', reason: 'local_embedding_requested' }])
  })

  it('reports provider failure before falling back to the local hash vector', async () => {
    const resolved: unknown[] = []
    const useCase = createKnowledgeQueryEmbeddingUseCase({
      async embedWithOnnx() { return null },
      async embedWithProvider() { throw new Error('provider unavailable') },
      async notifyProviderUnsupported() {},
    })

    await useCase.resolve({
      query: 'provider query',
      availableSources: ['provider'],
      embeddingMode: 'hybrid',
      provider: { id: 'provider-1' },
      providerConfigured: true,
      providerSupportsEmbeddings: true,
      onResolved: (notice) => resolved.push(notice),
    })

    expect(resolved).toEqual([{ source: 'local-hash', reason: 'provider_embedding_failed' }])
  })

  it.each([
    ['synchronously', () => { throw new Error('diagnostics unavailable') }],
    ['asynchronously', async () => { throw new Error('diagnostics unavailable') }],
  ] as const)('keeps local retrieval available when unsupported-provider diagnostics fail %s', async (_failureMode, notifyProviderUnsupported) => {
    const resolved: unknown[] = []
    const useCase = createKnowledgeQueryEmbeddingUseCase({
      async embedWithOnnx() { return null },
      async embedWithProvider() { throw new Error('unsupported provider must not be called') },
      notifyProviderUnsupported,
    })

    const embedding = await useCase.resolve({
      query: 'provider query',
      availableSources: ['provider'],
      embeddingMode: 'hybrid',
      provider: { id: 'provider-1' },
      providerConfigured: true,
      providerSupportsEmbeddings: false,
      onResolved: (notice) => resolved.push(notice),
    })

    expect(embedding.source).toBe('local')
    expect(resolved).toEqual([{ source: 'local-hash', reason: 'provider_embedding_unavailable' }])
  })

  it('reports a successful provider embedding without a fallback notice', async () => {
    const resolved: unknown[] = []
    const useCase = createKnowledgeQueryEmbeddingUseCase({
      async embedWithOnnx() { return null },
      async embedWithProvider() { return { embedding: [0.25, 0.75], model: 'test-model' } },
      async notifyProviderUnsupported() {},
    })

    await expect(useCase.resolve({
      query: 'provider query',
      availableSources: ['provider'],
      embeddingMode: 'provider',
      provider: { id: 'provider-1' },
      providerConfigured: true,
      providerSupportsEmbeddings: true,
      onResolved: (notice) => resolved.push(notice),
    })).resolves.toEqual({ embedding: [0.25, 0.75], model: 'test-model', source: 'provider' })

    expect(resolved).toEqual([{ source: 'provider' }])
  })

  it.each([{ embedding: [] }, { embedding: [NaN] }, { embedding: [Infinity] }])('rejects invalid provider values: %j', async ({ embedding }) => {
    const useCase = createKnowledgeQueryEmbeddingUseCase({
      async embedWithOnnx() { return null },
      async embedWithProvider() { return { embedding, model: 'test-model' } },
      async notifyProviderUnsupported() {},
    })
    const result = await useCase.resolve({ query: 'test', availableSources: ['provider'],
      provider: {}, providerConfigured: true, providerSupportsEmbeddings: true })
    expect(result.source).toBe('local')
  })
})

describe('knowledge query embedding cancellation', () => {
  it('does not start embedding or diagnostics for an already-cancelled request', async () => {
    const controller = new AbortController()
    controller.abort()
    const dependencies = {
      embedWithOnnx: jest.fn(async () => null),
      embedWithProvider: jest.fn(async () => ({ embedding: [1, 0], model: 'provider-model' })),
      notifyProviderUnsupported: jest.fn(),
    }

    await expect(createKnowledgeQueryEmbeddingUseCase(dependencies).resolve({
      query: 'cancelled query', availableSources: ['onnx', 'provider'],
      provider: { id: 'provider' }, providerConfigured: true, providerSupportsEmbeddings: true,
      signal: controller.signal,
    })).rejects.toBeInstanceOf(KnowledgeQueryEmbeddingCancelledError)
    expect(dependencies.embedWithOnnx).not.toHaveBeenCalled()
    expect(dependencies.embedWithProvider).not.toHaveBeenCalled()
    expect(dependencies.notifyProviderUnsupported).not.toHaveBeenCalled()
  })

  it.each(['onnx', 'provider'] as const)('observes a started %s port whose startup cancels the request', async source => {
    const controller = new AbortController()
    let rejectPort: (error: Error) => void = () => { throw new Error('Port not started.') }
    const pending = new Promise<{ embedding: number[]; model: string }>((_resolve, reject) => { rejectPort = reject })
    const observation = jest.spyOn(pending, 'then')
    const start = jest.fn(() => { controller.abort(); return pending })
    const embedWithOnnx = source === 'onnx' ? start : jest.fn(async () => null)
    const embedWithProvider = source === 'provider' ? start : jest.fn(async () => ({ embedding: [1, 0], model: 'provider-model' }))
    const notifyProviderUnsupported = jest.fn()
    const onResolved = jest.fn()
    const useCase = createKnowledgeQueryEmbeddingUseCase({ embedWithOnnx, embedWithProvider, notifyProviderUnsupported })

    try {
      await expect(useCase.resolve({
        query: 'cancelled query', availableSources: [source, 'provider'],
        embeddingMode: source === 'onnx' ? 'hybrid' : 'provider',
        provider: { id: 'provider' }, providerConfigured: true, providerSupportsEmbeddings: true,
        signal: controller.signal, onResolved,
      })).rejects.toBeInstanceOf(KnowledgeQueryEmbeddingCancelledError)
      expect(start).toHaveBeenCalledTimes(1)
      expect(observation.mock.calls.some(([, reject]) => typeof reject === 'function')).toBe(true)
      if (source === 'onnx') expect(embedWithProvider).not.toHaveBeenCalled()
      else expect(embedWithOnnx).not.toHaveBeenCalled()
      expect(notifyProviderUnsupported).not.toHaveBeenCalled()
      expect(onResolved).not.toHaveBeenCalled()
    } finally {
      // Observe the test-owned operation even when its production observer is missing.
      const settled = pending.catch(() => undefined)
      rejectPort(new Error('Late embedding failure'))
      await settled
      observation.mockRestore()
    }
  })
})

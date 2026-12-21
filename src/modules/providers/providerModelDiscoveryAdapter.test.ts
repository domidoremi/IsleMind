import { AbortController as NativeAbortController, AbortSignal as NativeAbortSignal } from 'abort-controller'
import { installAbortSignalPatch } from 'expo/src/winter/AbortSignal'
import type { AIModel, AIProvider } from '@/types/providerContracts'
import type { ProviderModelAvailabilityRepository, ProviderModelScopeIdentity } from './providerModelAvailabilityContracts'
import { createProviderModelAvailabilityRuntime } from './providerModelAvailabilityRuntime'
import { createProviderModelDiscoveryAdapter } from './providerModelDiscoveryAdapter'
import { fetchProviderWithTimeout, safeProviderResponseText } from './providerTransportUtils'

function provider(overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id: 'custom-endpoint',
    type: 'openai-compatible',
    name: 'Team gateway',
    apiKey: 'test-key',
    baseUrl: 'https://gateway.example/anthropic',
    models: [],
    enabled: true,
    presetId: 'custom-endpoint',
    wireProtocol: 'anthropic-compatible',
    ...overrides,
  }
}

describe('provider model discovery protocol mapping', () => {
  it('uses Anthropic model mapping for a custom supplier on the Anthropic wire protocol', async () => {
    const anthropicModels: AIModel[] = [{
      id: 'claude-test',
      name: 'Claude Test',
      provider: 'anthropic',
      contextWindow: 1000,
      maxTokens: 100,
      maxOutputTokens: 100,
      defaultMaxTokens: 100,
      supportsVision: false,
      supportsFiles: false,
    }]
    const mapOpenAICompatible = jest.fn(() => [])
    const mapAnthropic = jest.fn(() => anthropicModels)
    const adapter = createProviderModelDiscoveryAdapter({
      configurationIssue: () => undefined,
      supportsModelList: () => true,
      isOpenAICompatible: () => true,
      resolveBaseUrl: (value) => value.baseUrl ?? '',
      resolveHeaders: () => ({ 'x-api-key': 'test-key' }),
      request: async () => new Response(JSON.stringify({ data: [{ id: 'claude-test' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      readResponseText: (response) => response.text(),
      parseResponseJson: (text) => JSON.parse(text),
      mapOpenAICompatible,
      mapAnthropic,
      mapGoogle: () => [],
    })

    await expect(adapter.discover(provider(), { timeoutMs: 1000 })).resolves.toBe(anthropicModels)
    expect(mapAnthropic).toHaveBeenCalledTimes(1)
    expect(mapOpenAICompatible).not.toHaveBeenCalled()
  })
})

describe('model discovery cancellation on React Native', () => {
  const timeoutMs = 1000
  const nativeSignal = (controller: NativeAbortController) => controller.signal as unknown as AbortSignal
  const originalAbortController = globalThis.AbortController
  const originalAbortSignal = globalThis.AbortSignal

  beforeEach(() => {
    jest.useFakeTimers()
    globalThis.AbortController = NativeAbortController as unknown as typeof AbortController
    globalThis.AbortSignal = installAbortSignalPatch(NativeAbortSignal as unknown as typeof AbortSignal)
  })

  afterEach(() => {
    globalThis.AbortController = originalAbortController
    globalThis.AbortSignal = originalAbortSignal
    jest.useRealTimers()
  })

  function setup() {
    const cancelBody = jest.fn(async () => undefined)
    const response = { body: { cancel: cancelBody } } as unknown as Response
    const request = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit | undefined, number]>().mockResolvedValue(response)
    const readResponseText = jest.fn<Promise<string>, [Response, AbortSignal?]>(() => new Promise<string>(() => {}))
    const parseResponseJson = jest.fn((text: string): unknown => JSON.parse(text))
    const mapAnthropic = jest.fn<AIModel[], [unknown]>(() => [])
    const adapter = createProviderModelDiscoveryAdapter({
      configurationIssue: () => undefined,
      supportsModelList: () => true,
      isOpenAICompatible: () => true,
      resolveBaseUrl: value => value.baseUrl ?? '',
      resolveHeaders: () => ({}),
      request, readResponseText, parseResponseJson,
      mapOpenAICompatible: () => [], mapAnthropic, mapGoogle: () => [],
    })
    return { adapter, request, readResponseText, parseResponseJson, mapAnthropic, cancelBody }
  }

  it.each(['no caller signal', 'Expo combined signal'] as const)('reports a local deadline as timeout with %s', async signalKind => {
    const { adapter, request, readResponseText, parseResponseJson, cancelBody } = setup()
    const caller = new NativeAbortController()
    const signal = signalKind === 'Expo combined signal' ? nativeSignal(caller) : undefined
    const pending = adapter.discoverDetailed(provider(), { timeoutMs, signal })
    await jest.advanceTimersByTimeAsync(timeoutMs - 1)
    expect(readResponseText).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false)

    await jest.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ status: 'failure', failureReason: 'timeout', models: [], completeness: 'unknown' })
    expect(caller.signal.aborted).toBe(false)
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(cancelBody).toHaveBeenCalledTimes(1)
    expect(parseResponseJson).not.toHaveBeenCalled()
  })

  it('cancels a locked model list reader when the transport ignores the deadline', async () => {
    const { adapter, request, readResponseText, parseResponseJson } = setup()
    const cancel = jest.fn()
    const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
    const response = new Response(null, { status: 200 })
    Object.defineProperty(response, 'body', { value: body })
    request.mockResolvedValueOnce(response)
    readResponseText.mockImplementationOnce(safeProviderResponseText)
    const pending = adapter.discoverDetailed(provider(), { timeoutMs })
    await jest.advanceTimersByTimeAsync(timeoutMs - 1)
    expect(body.locked).toBe(true)
    await jest.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ status: 'failure', failureReason: 'timeout', models: [] })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(body.locked).toBe(false)
    expect(parseResponseJson).not.toHaveBeenCalled()
  })

  it('reports caller cancellation while the body is pending', async () => {
    const { adapter, request, readResponseText, parseResponseJson, cancelBody } = setup()
    const caller = new NativeAbortController()
    const pending = adapter.discoverDetailed(provider(), { timeoutMs, signal: nativeSignal(caller) })
    await jest.advanceTimersByTimeAsync(0)
    expect(readResponseText).toHaveBeenCalledTimes(1)
    caller.abort()

    await expect(pending).resolves.toMatchObject({ status: 'cancelled', failureReason: 'cancelled', models: [] })
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(cancelBody).toHaveBeenCalledTimes(1)
    expect(parseResponseJson).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('rejects the list-only discovery call with TimeoutError even when the native signal drops the reason', async () => {
    const { adapter, request } = setup()
    request.mockReturnValueOnce(new Promise<Response>(() => {}))
    const outcome = expect(adapter.discover(provider(), { timeoutMs })).rejects.toMatchObject({ name: 'TimeoutError' })
    await jest.advanceTimersByTimeAsync(timeoutMs)
    await outcome
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it('rejects list-only discovery with AbortError when the native caller cancels during the read', async () => {
    const { adapter, readResponseText, cancelBody } = setup()
    const caller = new NativeAbortController()
    const result = expect(adapter.discover(provider(), { timeoutMs, signal: nativeSignal(caller) }))
      .rejects.toMatchObject({ name: 'AbortError' })
    await jest.advanceTimersByTimeAsync(0)
    expect(readResponseText).toHaveBeenCalledTimes(1)
    caller.abort()
    await result
    expect(cancelBody).toHaveBeenCalledTimes(1)
  })

  it('retains the caller-provided cancellation reason even when the combined signal drops it', async () => {
    const { adapter, readResponseText } = setup()
    const caller = new originalAbortController()
    const reason = new Error('Caller stopped model discovery')
    const outcome = expect(adapter.discover(provider(), { timeoutMs, signal: caller.signal })).rejects.toBe(reason)
    await jest.advanceTimersByTimeAsync(0)
    expect(readResponseText).toHaveBeenCalledTimes(1)
    caller.abort(reason)
    await outcome
  })

  it.each(['deadline', 'caller cancellation'] as const)('disposes a response that arrives after %s while waiting for headers', async stop => {
    const { adapter, request, readResponseText, parseResponseJson } = setup()
    const caller = new NativeAbortController()
    const cancelBody = jest.fn(async () => undefined)
    let returnHeaders!: (response: Response) => void
    request.mockReturnValueOnce(new Promise<Response>(resolve => { returnHeaders = resolve }))
    const pending = adapter.discoverDetailed(provider(), { timeoutMs, signal: nativeSignal(caller) })
    expect(request).toHaveBeenCalledTimes(1)
    if (stop === 'deadline') await jest.advanceTimersByTimeAsync(timeoutMs)
    else caller.abort()

    await expect(pending).resolves.toMatchObject(stop === 'deadline'
      ? { status: 'failure', failureReason: 'timeout' } : { status: 'cancelled', failureReason: 'cancelled' })
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
    returnHeaders({ body: { cancel: cancelBody } } as unknown as Response)
    await jest.advanceTimersByTimeAsync(0)

    expect(cancelBody).toHaveBeenCalledTimes(1)
    expect(readResponseText).not.toHaveBeenCalled()
    expect(parseResponseJson).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('uses the original deadline on a second page and preserves only partial evidence', async () => {
    const { adapter, request, readResponseText, mapAnthropic } = setup()
    const p = provider({ type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKeySource: { kind: 'primary' } })
    const page = { data: [{ id: 'observed-model' }], has_more: true, last_id: 'observed-model' }
    const fetcher = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Request aborted', 'AbortError')), { once: true })
      }))
    request.mockImplementation((input, init, deadlineMs) => fetchProviderWithTimeout(fetcher, input, init, deadlineMs))
    readResponseText.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 650))
      return JSON.stringify(page)
    })
    mapAnthropic.mockReturnValueOnce([{
      id: 'observed-model', name: 'Observed model', provider: 'anthropic', contextWindow: 1000,
      maxTokens: 100, maxOutputTokens: 100, defaultMaxTokens: 100, supportsVision: false, supportsFiles: false,
    }])
    const scope: ProviderModelScopeIdentity = {
      providerId: p.id, credentialSource: { kind: 'primary' }, protocolAdapterId: 'anthropic', endpointVariant: 'direct',
    }
    const operation = { scopeId: 'test-scope', epoch: 'test-epoch', operationId: 'test-operation', orderToken: 1, startedAt: 1 }
    const listCurrent = jest.fn(async () => [])
    const commit = jest.fn<ReturnType<ProviderModelAvailabilityRepository['commit']>, Parameters<ProviderModelAvailabilityRepository['commit']>>()
      .mockResolvedValue({ inserted: 1, deleted: false })
    const availability = createProviderModelAvailabilityRuntime({
      repository: {
        ensureScope: async () => ({ ...scope, scopeId: operation.scopeId, epoch: operation.epoch, refreshOrder: 0 }),
        beginOperation: async () => operation,
        getScope: async () => undefined, getCurrent: async () => undefined, listCurrent, commit,
        queryHistory: async () => { throw new Error('Unexpected history query') },
        invalidateProvider: async () => {}, invalidateAll: async () => {}, removeProvider: async () => {}, clear: async () => {},
        cleanup: async () => ({ removed: 0, hasMore: false }),
      },
      refresh: async () => {}, retest: async () => {}, now: () => Date.now(), writeBatchSize: 2, queryPageSize: 2,
    })
    const signal = nativeSignal(new NativeAbortController())
    const pending = availability.observeDiscovery(scope, attempted => adapter.discoverDetailed(p, {
      timeoutMs, signal, scope, operation: attempted,
    }))
    await jest.advanceTimersByTimeAsync(timeoutMs - 1)
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      'https://api.anthropic.com/v1/models', 'https://api.anthropic.com/v1/models?after_id=observed-model',
    ])
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(false)

    await jest.advanceTimersByTimeAsync(1)
    const result = await pending
    expect(result).toMatchObject({ status: 'failure', failureReason: 'timeout', completeness: 'partial', authority: 'access-authoritative',
      pagination: 'incomplete', models: [{ id: 'observed-model' }], advertisedModelIds: ['observed-model'] })
    expect(listCurrent).not.toHaveBeenCalled()
    expect(commit).toHaveBeenCalledTimes(2)
    expect(commit).toHaveBeenNthCalledWith(1, operation, [expect.objectContaining({
      modelId: 'observed-model', outcome: 'success', evidence: { kind: 'discovery_present', accessAuthoritative: true },
    })])
    expect(commit).toHaveBeenNthCalledWith(2, operation, [expect.objectContaining({
      outcome: 'failure', evidence: { kind: 'operational', reason: 'timeout' },
    })], expect.objectContaining({ status: 'failure', completeness: 'partial', pagination: 'incomplete' }))
    expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('reports an ordinary transport rejection as a network failure and removes its deadline', async () => {
    const { adapter, request, readResponseText } = setup()
    request.mockRejectedValueOnce(new TypeError('Network unavailable'))

    await expect(adapter.discoverDetailed(provider(), { timeoutMs })).resolves.toMatchObject({ status: 'failure', failureReason: 'network' })
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false)
    expect(readResponseText).not.toHaveBeenCalled()
    expect(jest.getTimerCount()).toBe(0)
  })
})

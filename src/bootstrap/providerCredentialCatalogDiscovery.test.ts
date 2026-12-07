import { chooseCredentialForModel, DEFAULT_PROVIDER_CAPABILITIES, normalizeProviderCredentialGroups, type ProviderModelOperation } from '@/modules/providers'
import { st } from '@/i18n/service'
import { mergeModelConfig } from '@/types/modelCatalog'
import type { AIProvider } from '@/types/providerContracts'
import { syncAndTestProvider } from './providerActivationRuntime'
import { discoverProviderModels, discoverProviderModelsDetailed, synchronizeProviderCredentials } from './providerRuntime'

jest.mock('./providerModelAvailabilityRuntime', () => ({
  bindProviderModelAvailabilityOperations: jest.fn(),
  resolveRuntimeModelIdentity: async (provider: AIProvider, model: string) => ({
    providerId: provider.id, credentialSource: provider.apiKeySource, model,
    protocolAdapterId: 'openai-chat', endpointVariant: 'compatible',
  }),
  providerModelAvailabilityRuntime: {
    captureConfiguration: () => () => undefined,
    observeDiscovery: (_identity: unknown, execute: (operation: ProviderModelOperation) => Promise<unknown>) =>
      execute({ scopeId: 'scope', epoch: 'epoch', operationId: 'operation', orderToken: 1, startedAt: 1 }),
  },
}))

const provider: AIProvider = {
  id: 'catalog-fixture', name: 'Catalog fixture', type: 'openai-compatible', presetId: 'custom-endpoint',
  baseUrl: 'https://catalog.invalid/v1', apiKey: '', enabled: true,
  capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
  models: ['known-model'], manualModels: [], enabledModels: ['known-model'],
  credentialGroups: [{
    id: 'key', label: 'Key', enabled: true, apiKey: 'synthetic-catalog-key',
    availableModels: ['known-model'], modelCatalogKnown: true, lastModelSyncStatus: 'ok',
  }],
}

afterEach(() => jest.restoreAllMocks())

it.each([
  { label: 'retired service', overrides: { baseUrl: 'https://models.github.ai/inference' }, issue: 'providerIssue.githubModelsRetired' },
  { label: 'invalid endpoint', overrides: { baseUrl: 'file:///synthetic-catalog' }, issue: 'providerIssue.invalidBaseUrl' },
  { label: 'missing endpoint', overrides: { baseUrl: '' }, issue: 'providerIssue.missingBaseUrl' },
])('preserves the local $label diagnostic with and without a credential scope', async ({ overrides, issue }) => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected catalog request'))
  for (const apiKeySource of [undefined, { kind: 'group' as const, groupId: 'key' }]) {
    const source = { ...provider, ...overrides, apiKey: 'synthetic-config-secret', apiKeySource }
    await expect(discoverProviderModels(source, 1_000)).rejects.toThrow(issue)
    const detailed = await discoverProviderModelsDetailed(source, 1_000)
    expect(detailed).toMatchObject({ status: 'failure', failureReason: 'invalid_configuration', models: [], advertisedModelIds: [] })
    expect(JSON.stringify(detailed)).not.toContain(source.apiKey)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  { has_more: true }, { truncated: true }, { capped: true }, { total: 2 },
])('keeps the selected key catalog after an incomplete response %j and permits a clean retry', async pagination => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
    object: 'list', data: [{ id: 'unconfirmed-first-page' }], ...pagination,
  }))).mockResolvedValueOnce(new Response(JSON.stringify({
    object: 'list', data: [{ id: 'known-model' }, { id: 'new-model' }],
  })))

  const partial = (await synchronizeProviderCredentials(provider)).data!
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(partial).toMatchObject({
    models: ['known-model'], enabledModels: ['known-model'], lastModelSyncStatus: 'bad',
    credentialGroups: [{ availableModels: ['known-model'], lastModelSyncStatus: 'bad' }],
  })
  expect(chooseCredentialForModel(partial, 'known-model').credentialGroupId).toBe('key')

  const retried = (await synchronizeProviderCredentials(partial)).data!
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(retried).toMatchObject({
    enabledModels: ['known-model'], lastModelSyncStatus: 'ok',
    credentialGroups: [{ availableModels: ['known-model', 'new-model'], lastModelSyncStatus: 'ok' }],
  })
})

it.each(['rel=next', 'REL="prev next"'])('keeps the selected key when the Link header advertises another page with %s', async relation => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
    object: 'list', data: [{ id: 'unconfirmed-first-page' }],
  }), { headers: { Link: `<https://catalog.invalid/v1/models?page=2>; ${relation}` } }))

  const { data } = await synchronizeProviderCredentials(provider)

  expect(fetch).toHaveBeenCalledTimes(1)
  expect(data).toMatchObject({
    models: ['known-model'], enabledModels: ['known-model'], lastModelSyncStatus: 'bad',
    credentialGroups: [{ availableModels: ['known-model'], lastModelSyncStatus: 'bad' }],
  })
  expect(chooseCredentialForModel(data!, 'known-model').credentialGroupId).toBe('key')
})

it('does not confuse link targets or titles with the next-page relation', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
    object: 'list', data: [{ id: 'known-model' }, { id: 'new-model' }],
  }), { headers: { Link: '<https://catalog.invalid/v1/models;rel=next>; rel=prev; title="A link can have ; rel=next"' } }))

  const { data } = await synchronizeProviderCredentials(provider)

  expect(fetch).toHaveBeenCalledTimes(1)
  expect(data).toMatchObject({ lastModelSyncStatus: 'ok',
    credentialGroups: [{ availableModels: ['known-model', 'new-model'], lastModelSyncStatus: 'ok' }],
  })
})

it('does not erase the key catalog when automatic listing is unavailable', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected catalog request'))
  const result = (await synchronizeProviderCredentials({
    ...provider, capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, modelList: false },
  })).data!

  expect(fetch).not.toHaveBeenCalled()
  expect(result).toMatchObject({
    models: ['known-model'], enabledModels: ['known-model'], lastModelSyncStatus: 'bad',
    lastModelSyncCode: 'models_endpoint_unavailable',
    credentialGroups: [{ availableModels: ['known-model'], lastModelSyncStatus: 'bad',
      lastModelSyncCode: 'models_endpoint_unavailable',
      lastModelSyncMessage: st('providerOperation.modelsEndpointUnavailable') }],
  })
  expect(chooseCredentialForModel(result, 'known-model').credentialGroupId).toBe('key')
})

it('still accepts a genuinely empty catalog returned by a supported endpoint', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ object: 'list', data: [] })))
  const result = (await synchronizeProviderCredentials(provider)).data!

  expect(fetch).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({
    models: [], enabledModels: ['known-model'], lastModelSyncStatus: 'ok',
    credentialGroups: [{ availableModels: [], modelCatalogKnown: true, lastModelSyncStatus: 'ok' }],
  })
  expect(chooseCredentialForModel(result, 'known-model').credentialGroupId).toBeUndefined()
})

it('retains metadata for manually configured models and alias targets without adding them to any key catalog', async () => {
  const manual = mergeModelConfig('synthetic-manual', provider.type, { name: 'Manual model', contextWindow: 180_000, supportsVision: true })
  const aliasTarget = mergeModelConfig('synthetic-alias-target', provider.type, { name: 'Alias target', maxOutputTokens: 8192, supportsTools: true })
  const cached = mergeModelConfig('synthetic-cached', provider.type, { name: 'Cached on backup key', contextWindow: 90_000 })
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (new Headers(init?.headers).get('Authorization') === 'Bearer synthetic-backup-key') {
      return new Response('Offline catalog fixture', { status: 503 })
    }
    return new Response(JSON.stringify({ object: 'list', data: [{ id: 'fresh-model' }] }))
  })
  const selected = [manual.id, 'synthetic-alias', cached.id]
  const result = (await synchronizeProviderCredentials({
    ...provider, models: [...provider.models, cached.id], manualModels: [manual.id], enabledModels: selected,
    modelAliases: [{ alias: 'synthetic-alias', model: aliasTarget.id }],
    modelConfigs: [manual, aliasTarget, cached],
    credentialGroups: [...provider.credentialGroups!, {
      id: 'backup', label: 'Backup', enabled: true, apiKey: 'synthetic-backup-key',
      availableModels: [cached.id], modelCatalogKnown: true, lastModelSyncStatus: 'ok',
    }],
  })).data!

  expect(fetch).toHaveBeenCalledTimes(2)
  expect(new Set(result.models)).toEqual(new Set(['fresh-model', cached.id]))
  expect(result.enabledModels).toEqual(selected)
  expect(result.credentialGroups).toMatchObject([
    { availableModels: ['fresh-model'], lastModelSyncStatus: 'ok' },
    { availableModels: [cached.id], lastModelSyncStatus: 'bad' },
  ])
  expect(result.modelConfigs).toEqual(expect.arrayContaining([manual, aliasTarget, cached]))
  expect(chooseCredentialForModel(result, cached.id).credentialGroupId).toBe('backup')
})

it.each([
  { label: 'the saved deadline', savedTimeoutMs: 5_000, timeoutMs: undefined, expectedMs: 5_000 },
  { label: 'the explicit deadline', savedTimeoutMs: 5_000, timeoutMs: 7_000, expectedMs: 7_000 },
  { label: 'the default for an invalid saved deadline', savedTimeoutMs: 0, timeoutMs: undefined, expectedMs: 18_000 },
])('keeps a slow key catalog at $label while refreshing another key', async ({ savedTimeoutMs, timeoutMs, expectedMs }) => {
  jest.useFakeTimers()
  const controller = new AbortController()
  const source: AIProvider = {
    ...provider, syncPolicy: { strategy: 'parallel-balanced', concurrency: 2, minDelayMs: 0, maxDelayMs: 0, timeoutMs: savedTimeoutMs },
    credentialGroups: [...provider.credentialGroups!, {
      id: 'fast-key', label: 'Fast', enabled: true, apiKey: 'synthetic-fast-key',
      availableModels: ['stale-model'], modelCatalogKnown: true, lastModelSyncStatus: 'ok',
    }],
  }
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (new Headers(init?.headers).get('Authorization') === 'Bearer synthetic-fast-key') {
      return new Response(JSON.stringify({ object: 'list', data: [{ id: 'fresh-model' }] }))
    }
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })
  })
  const outcome = synchronizeProviderCredentials(source, { signal: controller.signal, timeoutMs })
    .then(result => ({ result }), error => ({ error }))
  const pending = Symbol('pending')
  try {
    await jest.advanceTimersByTimeAsync(expectedMs - 1)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await Promise.race([outcome, pending])).toBe(pending)

    await jest.advanceTimersByTimeAsync(1)
    const settled = await Promise.race([outcome, pending])
    if (typeof settled === 'symbol') throw new Error(`Catalog still pending at the ${expectedMs} ms deadline`)
    if ('error' in settled) throw settled.error
    expect(settled.result.data).toMatchObject({
      enabledModels: ['known-model'], lastModelSyncStatus: 'ok', lastModelSyncCode: 'ok', credentialGroups: [
        { id: 'key', availableModels: ['known-model'], modelCatalogKnown: true, lastModelSyncStatus: 'bad', lastModelSyncCode: 'timeout' },
        { id: 'fast-key', availableModels: ['fresh-model'], lastModelSyncStatus: 'ok', lastModelSyncCode: 'ok' },
      ],
    })
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(chooseCredentialForModel(settled.result.data!, 'known-model').credentialGroupId).toBe('key')
  } finally {
    controller.abort()
    await outcome
    jest.useRealTimers()
  }
})

it.each([
  { secondStatus: 401, secondCode: 'bad_auth', connectionCode: 'bad_auth' },
  { secondStatus: 429, secondCode: 'rate_limited', connectionCode: 'unknown' },
])('keeps each failed key diagnosis when the second key returns HTTP $secondStatus', async ({ secondStatus, secondCode, connectionCode }) => {
  const source: AIProvider = {
    ...provider, lastModelSyncCode: 'ok',
    syncPolicy: { strategy: 'parallel-balanced', concurrency: 2, minDelayMs: 0, maxDelayMs: 0, timeoutMs: 5_000 },
    credentialGroups: [...provider.credentialGroups!, {
      id: 'second', label: 'Second', enabled: true, apiKey: 'synthetic-second-key',
      availableModels: ['cached-second'], modelCatalogKnown: true, lastModelSyncStatus: 'ok',
    }],
  }
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response(null, {
    status: new Headers(init?.headers).get('Authorization') === 'Bearer synthetic-second-key' ? secondStatus : 401,
  }))
  const { data } = await synchronizeProviderCredentials(source)
  expect(data).toMatchObject({
    enabledModels: ['known-model'], lastModelSyncStatus: 'bad', lastModelSyncCode: connectionCode,
    credentialGroups: [
      { id: 'key', availableModels: ['known-model'], lastModelSyncStatus: 'bad', lastModelSyncCode: 'bad_auth' },
      { id: 'second', availableModels: ['cached-second'], lastModelSyncStatus: 'bad', lastModelSyncCode: secondCode },
    ],
  })
})

it('saves the primary key catalog failure without turning the primary key into a group', async () => {
  let saved: AIProvider = { ...provider, lastModelSyncStatus: 'ok', lastModelSyncCode: 'ok', credentialGroups: [] }
  const updateProvider = jest.fn(async (_id: string, updates: Partial<AIProvider>) => { saved = { ...saved, ...updates } })
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
  const result = await syncAndTestProvider(saved, {
    readProviderConfiguration: () => saved,
    updateProvider,
    hydrateProviderKey: async () => normalizeProviderCredentialGroups({ ...saved,
      apiKey: 'synthetic-primary-key', apiKeySource: { kind: 'primary' },
    }),
    updateProviderCredentialGroupHealth: jest.fn(),
  }, { testModels: false })

  expect(fetch).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ synced: false, tested: false,
    failures: expect.arrayContaining([expect.objectContaining({ code: 'bad_auth' })]),
  })
  expect(saved).toMatchObject({ apiKey: '', credentialGroups: [], lastModelSyncStatus: 'bad', lastModelSyncCode: 'bad_auth',
    enabledModels: ['known-model'], models: ['known-model'],
  })
  expect(JSON.stringify(updateProvider.mock.calls)).not.toContain('synthetic-primary-key')
})

it.each(['sequential-low-rate', 'parallel-balanced'] as const)(
  'cancels the next key before its %s discovery delay expires', async strategy => {
    jest.useFakeTimers()
    const controller = new AbortController()
    const delayMs = 1_200
    const source = { ...provider, syncPolicy: { strategy, concurrency: 2, minDelayMs: delayMs, maxDelayMs: delayMs, timeoutMs: 5_000 },
      credentialGroups: [...provider.credentialGroups!, { id: 'next-key', label: 'Next', enabled: true,
        apiKey: 'synthetic-next-key', availableModels: ['cached-next'], lastModelSyncStatus: 'ok' as const }] }
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response(JSON.stringify({
      object: 'list', data: [{ id: new Headers(init?.headers).get('Authorization') === 'Bearer synthetic-next-key'
        ? 'fresh-next' : 'known-model' }],
    })))
    const sent = () => fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'))
    const originalGroups = structuredClone(source.credentialGroups)
    const outcome = synchronizeProviderCredentials(source, { signal: controller.signal }).then(result => ({ result }), error => ({ error }))
    try {
      await jest.advanceTimersByTimeAsync(0)
      expect(sent()).toEqual(['Bearer synthetic-catalog-key'])
      controller.abort()
      await jest.advanceTimersByTimeAsync(0)
      expect(await Promise.race([outcome, Promise.resolve('Still waiting for the next key')]))
        .toMatchObject({ error: { name: 'AbortError' } })
      expect(source.credentialGroups).toEqual(originalGroups)
      await jest.advanceTimersByTimeAsync(delayMs)
      expect(sent()).toEqual(['Bearer synthetic-catalog-key'])

      const retry = synchronizeProviderCredentials(source)
      await jest.advanceTimersByTimeAsync(delayMs)
      expect(sent()).toEqual(['Bearer synthetic-catalog-key', 'Bearer synthetic-catalog-key', 'Bearer synthetic-next-key'])
      await expect(retry).resolves.toMatchObject({ data: { enabledModels: ['known-model'], credentialGroups: [
        { id: 'key', availableModels: ['known-model'] }, { id: 'next-key', availableModels: ['fresh-next'] },
      ] } })
    } finally {
      controller.abort()
      await jest.advanceTimersByTimeAsync(delayMs)
      await outcome
      jest.useRealTimers()
    }
  },
)

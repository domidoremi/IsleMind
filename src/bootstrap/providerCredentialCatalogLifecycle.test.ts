import { deferred, loadProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

it.each([
  { type: 'xiaomi-mimo', presetId: 'xiaomi-mimo', baseUrl: 'https://api.xiaomimimo.com/v1',
    upstreamIds: ['xiaomi/mimo-v2.6-pro', 'mimo-v2.6-pro'], modelId: 'mimo-v2.6-pro' },
  { type: 'openai-compatible', presetId: 'custom-endpoint', baseUrl: 'https://catalog-identity.invalid/v1',
    upstreamIds: ['models/Exact-Name'], modelId: 'models/Exact-Name' },
  { type: 'openai-compatible', presetId: 'custom-endpoint', baseUrl: 'https://catalog-identity.invalid/v1',
    upstreamIds: ['Model Label (vendor/model)'], modelId: 'vendor/model' },
  { type: 'openai-compatible', presetId: 'custom-endpoint', baseUrl: 'https://catalog-identity.invalid/v1',
    upstreamIds: ['gateway/gpt-4o'], modelId: 'gateway/gpt-4o', relay: 'Gateway' },
] satisfies Array<{ type: 'xiaomi-mimo' | 'openai-compatible'; presetId: 'xiaomi-mimo' | 'custom-endpoint';
  baseUrl: string; upstreamIds: string[]; modelId: string; relay?: string }>)('uses $modelId to read saved discovery evidence for the model offered in settings', async ({ type, presetId, baseUrl, upstreamIds, modelId, relay }) => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const id = 'catalog-identity', groupId = 'catalog-key'
  const source = { kind: 'group', groupId } as const
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
    object: 'list', data: upstreamIds.map(id => ({ id, ...(relay ? { magpie_label: `Synthetic model · ${relay}` } : {}) })), total: upstreamIds.length,
  })))
  try {
    const store = fixture.useSettingsStore.getState
    await store().addProvider({ id, name: id, type, presetId, baseUrl, enabled: true, apiKey: '', models: [],
      capabilities: { ...fixture.providers.DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
      enabledModels: [], credentialGroups: [{ id: groupId, label: 'Catalog key', enabled: true, source }],
    })
    await store().setProviderCredentialGroupKey(id, groupId, 'synthetic-catalog-identity-key')
    const { syncAndTestProvider } = await import('./providerActivationRuntime')
    const read = () => store().providers.find(provider => provider.id === id)!
    await expect(syncAndTestProvider(read(), {
      readProviderConfiguration: read,
      updateProvider: (providerId, changes, options) => store().updateProvider(providerId, changes, options),
      hydrateProviderKey: (providerId, options) => store().hydrateProviderKey(providerId, options),
      updateProviderCredentialGroupHealth: jest.fn(),
    }, { testModels: false })).resolves.toMatchObject({ synced: true, tested: false })

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(read()).toMatchObject({ models: [modelId], enabledModels: [],
      credentialGroups: [{ id: groupId, availableModels: [modelId], lastModelSyncStatus: 'ok' }],
    })
    const { items } = await fixture.availability.port.queryHistory({ filter: { providerId: id }, limit: 10 })
    expect(items.flatMap(item => item.modelId ? [item.modelId] : [])).toEqual([modelId])
    if (relay) expect(read().modelConfigs?.[0]?.upstreamProvider).toMatchObject({ id: 'gateway', name: relay })
    expect(await fixture.availability.port.listCurrentModels({ providerId: id, modelId, limit: 10 })).toMatchObject([
      { credentialSource: source, modelId, advertisement: relay ? 'unknown' : 'present', availability: 'unknown' },
    ])
  } finally {
    fetch.mockRestore()
    await fixture.close()
  }
})

it.each(['id', 'display_name'] as const)('keeps a connection key echoed in %s out of saved model metadata and availability history', async field => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const id = 'catalog-echo', groupId = 'catalog-key', otherGroupId = 'other-key'
  const key = 'synthetic-primary-catalog-request-key', otherKey = 'synthetic-saved-secondary-catalog-key'
  const source = { kind: 'group', groupId } as const
  const response = (data: unknown[]) => new Response(JSON.stringify({ object: 'list', data }))
  const fetch = jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(response([field === 'id' ? { id: `echo-${key}` } : { id: 'otherwise-safe', display_name: `Echoed ${otherKey}` }]))
    .mockResolvedValueOnce(response([{ id: 'refreshed-model', display_name: 'Refreshed model' }]))
  try {
    const store = fixture.useSettingsStore.getState
    await store().addProvider({ id, name: id, type: 'openai-compatible', presetId: 'custom-endpoint',
      baseUrl: 'https://catalog-echo.invalid/v1', enabled: true, apiKey: '',
      capabilities: { ...fixture.providers.DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
      models: [], enabledModels: ['retained-manual'], manualModels: ['retained-manual'],
      credentialGroups: [{ id: groupId, label: groupId, enabled: true, source },
        { id: otherGroupId, label: otherGroupId, enabled: false }],
    })
    await store().setProviderCredentialGroupKey(id, groupId, key)
    await store().setProviderCredentialGroupKey(id, otherGroupId, otherKey)
    await store().updateProvider(id, { models: ['trusted-model'], credentialGroups: [
      { id: groupId, label: groupId, enabled: true, source, availableModels: ['trusted-model'],
        modelCatalogKnown: true, lastModelSyncStatus: 'ok' },
      { id: otherGroupId, label: otherGroupId, enabled: false },
    ] })
    const { syncAndTestProvider } = await import('./providerActivationRuntime')
    const read = () => store().providers.find(provider => provider.id === id)!
    const refresh = () => syncAndTestProvider(read(), {
      readProviderConfiguration: read,
      updateProvider: (providerId, changes, options) => store().updateProvider(providerId, changes, options),
      hydrateProviderKey: (providerId, options) => store().hydrateProviderKey(providerId, options),
      updateProviderCredentialGroupHealth: jest.fn(),
    }, { testModels: false })
    const history = () => fixture.availability.port.queryHistory({ filter: { providerId: id }, limit: 10 })

    await expect(refresh()).resolves.toMatchObject({ synced: false, tested: false })
    await store().flushProviderPersistence()
    expect(read()).toMatchObject({ enabledModels: ['retained-manual'], credentialGroups: [
      { id: groupId, availableModels: ['trusted-model'], lastModelSyncStatus: 'bad' }, { id: otherGroupId, enabled: false },
    ] })
    const firstHistory = (await history()).items
    expect(firstHistory).toHaveLength(1)
    expect(firstHistory[0]).toMatchObject({ outcome: 'failure' })
    expect(firstHistory[0].modelId).toBeUndefined()
    const durableEvidence = JSON.stringify([fixture.saveProviders.mock.calls, firstHistory])
    expect(durableEvidence.includes(key) || durableEvidence.includes(otherKey)).toBe(false)

    await expect(refresh()).resolves.toMatchObject({ synced: true, tested: false })
    expect(read()).toMatchObject({ enabledModels: ['retained-manual'], credentialGroups: [
      { id: groupId, availableModels: ['refreshed-model'], lastModelSyncStatus: 'ok' }, { id: otherGroupId, enabled: false },
    ] })
    expect((await history()).items.flatMap(item => item.modelId ? [item.modelId] : [])).toEqual(['refreshed-model'])
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    fetch.mockRestore()
    await fixture.close()
  }
})

it.each(['current', 'unrelated'] as const)('keeps catalog pagination scoped when a key for the %s connection is rotated', async changed => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const id = 'catalog-pages', groupId = 'saved-key'
  const source = { kind: 'group', groupId } as const
  const endpoint = 'https://catalog-pages.invalid/v1/models'
  const firstRequest = deferred<void>(), firstResponse = deferred<Response>()
  const page = (model: string, hasMore: boolean) => new Response(JSON.stringify({
    data: [{ id: model, type: 'model', display_name: model }], has_more: hasMore, last_id: model,
  }))
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
    firstRequest.resolve()
    return firstResponse.promise
  }).mockImplementation(async () => page('claude-fresh', false))
  const sent = () => fetch.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get('authorization')])
  try {
    const store = fixture.useSettingsStore.getState
    const addConnection = async (providerId: string, baseUrl: string) => {
      await store().addProvider({ id: providerId, name: providerId, type: 'openai-compatible', presetId: 'custom-endpoint',
        wireProtocol: 'anthropic-compatible', baseUrl, models: [], enabled: true, apiKey: '',
        capabilities: { ...fixture.providers.DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
        manualModels: ['retained-manual'], enabledModels: ['retained-manual'],
        credentialGroups: [{ id: groupId, label: 'Stored key', enabled: true, source }],
      })
      await store().setProviderCredentialGroupKey(providerId, groupId, 'synthetic-catalog-old')
    }
    await addConnection(id, 'https://catalog-pages.invalid/v1')
    const changedId = changed === 'current' ? id : 'other-catalog'
    if (changed === 'unrelated') await addConnection(changedId, 'https://other-catalog.invalid/v1')
    const scoped = async () => {
      const current = (await store().hydrateProviderKey(id))!
      return { ...current, apiKey: current.credentialGroups![0].apiKey!, apiKeySource: source }
    }
    const runtime = fixture.streamRuntime
    const old = await scoped()
    const pending = runtime.discoverProviderModelsDetailed(old, 10_000).then(result => ({ result }), error => ({ error }))
    try {
      expect(await Promise.race([firstRequest.promise.then(() => true), pending.then(() => false)])).toBe(true)
      await store().setProviderCredentialGroupKey(changedId, groupId, 'synthetic-catalog-new')
    } finally { firstResponse.resolve(page('claude-first-page', true)) }
    const retired = await pending
    if (changed === 'unrelated') {
      expect(retired).toMatchObject({ result: { status: 'success', advertisedModelIds: ['claude-first-page', 'claude-fresh'] } })
      expect(sent()).toEqual([
        [endpoint, 'Bearer synthetic-catalog-old'],
        [`${endpoint}?after_id=claude-first-page`, 'Bearer synthetic-catalog-old'],
      ])
      return
    }
    expect(sent()).toEqual([
      [endpoint, 'Bearer synthetic-catalog-old'],
    ])
    expect(retired).toMatchObject({ error: { message: expect.stringContaining('Provider configuration changed') } })

    const replacement = await scoped()
    expect(replacement).toMatchObject({ apiKey: 'synthetic-catalog-new', enabledModels: ['retained-manual'] })
    await expect(runtime.discoverProviderModelsDetailed(replacement, 10_000)).resolves.toMatchObject({
      status: 'success', advertisedModelIds: ['claude-fresh'],
    })
    expect(sent()).toEqual([
      [endpoint, 'Bearer synthetic-catalog-old'], [endpoint, 'Bearer synthetic-catalog-new'],
    ])
    const { items } = await fixture.availability.port.queryHistory({ filter: { providerId: id }, limit: 10 })
    expect(items.flatMap(item => item.modelId ? [item.modelId] : [])).toEqual(['claude-fresh'])
  } finally {
    fetch.mockRestore()
    await fixture.close()
  }
})

it.each(['during discovery', 'before the metadata write'] as const)('retires a catalog refresh when a second key is replaced %s without a visible configuration change', async phase => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const id = 'catalog-rotation', model = 'retired-key-model', freshModel = 'replacement-key-model'
  const firstRequest = deferred<void>(), firstResponse = deferred<Response>()
  const catalog = (id: string) => new Response(JSON.stringify({ object: 'list', data: [{ id }] }))
  let refreshing = true
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
    firstRequest.resolve()
    return firstResponse.promise
  }).mockImplementation(async () => catalog(refreshing ? model : freshModel))
  const sent = () => fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))
  try {
    const store = fixture.useSettingsStore.getState
    await store().addProvider({ id, name: id, type: 'openai-compatible', presetId: 'custom-endpoint',
      baseUrl: 'https://catalog-rotation.invalid/v1', enabled: true, apiKey: '', models: [], manualModels: [], enabledModels: [], modelCatalogKnown: false,
      capabilities: { ...fixture.providers.DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
      syncPolicy: { strategy: 'sequential-low-rate', minDelayMs: 20, maxDelayMs: 20, timeoutMs: 10_000 },
      credentialGroups: ['first', 'second'].map(groupId => ({ id: groupId, label: groupId, enabled: true,
        source: { kind: 'group', groupId }, apiKey: `synthetic-catalog-${groupId}-old` })),
    })
    const { syncAndTestProvider } = await import('./providerActivationRuntime')
    const read = () => store().providers.find(provider => provider.id === id)!
    const before = read()
    const replaceSecond = () => store().updateProvider(id, { credentialGroups: before.credentialGroups!.map(group => group.id === 'second'
      ? { ...group, apiKey: 'synthetic-catalog-second-new' } : group) }, { expectedProvider: before })
    let queuedReplacement: Promise<void> | undefined
    const refresh = () => syncAndTestProvider(read(), {
      readProviderConfiguration: read,
      updateProvider: (providerId, patch, options) => {
        if (refreshing && phase === 'before the metadata write' && patch.credentialGroups) {
          // Queue the real credential edit ahead of the catalog write, after activation's own preflight check.
          queuedReplacement = replaceSecond()
        }
        return store().updateProvider(providerId, patch, options)
      },
      hydrateProviderKey: (providerId, options) => store().hydrateProviderKey(providerId, options),
      updateProviderCredentialGroupHealth: jest.fn(),
    }, { testModels: false })
    const pending = refresh().then(result => ({ result }), error => ({ error }))
    try {
      expect(await Promise.race([firstRequest.promise.then(() => true), pending.then(() => false)])).toBe(true)
      if (phase === 'during discovery') await replaceSecond()
    } finally { firstResponse.resolve(catalog(model)) }
    const outcome = await pending
    await queuedReplacement
    const oldRequests = ['Bearer synthetic-catalog-first-old', ...(phase === 'before the metadata write' ? ['Bearer synthetic-catalog-second-old'] : [])]
    expect(sent()).toEqual(oldRequests)
    expect(outcome).toMatchObject({ error: { name: 'ProviderConfigurationConflictError' } })
    expect(JSON.stringify(read())).toBe(JSON.stringify(before))
    const retiredRows = await fixture.availability.port.listCurrentModels({ providerId: id, limit: 10 })
    expect(retiredRows).toHaveLength(phase === 'during discovery' ? 0 : 2)
    for (const row of retiredRows) expect(row).toMatchObject({ modelId: model, invalidated: true, advertisement: 'unknown' })
    const history = () => fixture.availability.port.queryHistory({ filter: { providerId: id }, limit: 10 })
    if (phase === 'during discovery') expect((await history()).items).toEqual([])

    refreshing = false
    await expect(refresh()).resolves.toMatchObject({ synced: true, tested: false })
    expect(sent()).toEqual([...oldRequests, 'Bearer synthetic-catalog-first-old', 'Bearer synthetic-catalog-second-new'])
    await store().flushProviderPersistence()
    await store().load()
    expect(read()).toMatchObject({ models: [freshModel], enabledModels: [], credentialGroups: [
      { id: 'first', availableModels: [freshModel] }, { id: 'second', availableModels: [freshModel] },
    ] })
    expect(await fixture.availability.port.listCurrentModels({ providerId: id, modelId: freshModel, limit: 10 })).toMatchObject([
      { modelId: freshModel, advertisement: 'present' }, { modelId: freshModel, advertisement: 'present' },
    ])
  } finally {
    fetch.mockRestore()
    await fixture.close()
  }
})

it.each(['before reporting readiness', 'during probe retry delay', 'before writing probe health'] as const)(
  'retires activation when the saved credential changes %s', async phase => {
    const fixture = await loadProviderAdmissionStoreFixture()
    const statusOnly = phase === 'before reporting readiness'
    const id = 'activation-retirement', groupId = 'owned-key'
    const oldKey = 'synthetic-activation-old', newKey = 'synthetic-activation-new'
    const model = 'gpt-4o', otherModel = 'gpt-4o-mini'
    const catalog = () => new Response(JSON.stringify({ object: 'list', data: [{ id: model }, { id: otherModel }] }))
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => catalog())
    if (phase === 'during probe retry delay') fetch.mockImplementationOnce(async () => new Response('{}', { status: 503 }))
    fetch.mockImplementation(async () => catalog())
    try {
      const store = fixture.useSettingsStore.getState
      await store().addProvider({ id, name: id, type: 'openai-compatible', presetId: 'custom-endpoint',
        baseUrl: 'https://activation-retirement.invalid/v1', enabled: true, models: [], manualModels: [], enabledModels: [model, otherModel],
        apiKey: statusOnly ? oldKey : '', capabilities: { ...fixture.providers.DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
        ...(statusOnly ? {} : { credentialGroups: [{ id: groupId, label: 'Key', enabled: true, apiKey: oldKey }] }),
      })
      const { syncAndTestProvider } = await import('./providerActivationRuntime')
      const read = () => store().providers.find(provider => provider.id === id)!
      const replace = () => store().updateProvider(id, statusOnly ? { apiKey: newKey } : {
        credentialGroups: [{ ...read().credentialGroups![0], apiKey: newKey }],
      })
      const stages: string[] = []
      let replacement: Promise<void> | undefined
      const outcome = await syncAndTestProvider(read(), {
        readProviderConfiguration: read,
        updateProvider: (providerId, patch, options) => {
          if (statusOnly && !patch.credentialGroups && Object.hasOwn(patch, 'lastTestStatus')) replacement = replace()
          return store().updateProvider(providerId, patch, options)
        },
        hydrateProviderKey: (providerId, options) => store().hydrateProviderKey(providerId, options),
        updateProviderCredentialGroupHealth: (providerId, keyId, ok, options) => {
          if (phase === 'before writing probe health') {
            // Change only the secret to expose health writes hidden by the edit form's catalog reset.
            replacement = store().setProviderCredentialGroupKey(id, groupId, newKey)
          }
          return store().updateProviderCredentialGroupHealth(providerId, keyId, ok, options)
        },
        delay: async () => { if (phase === 'during probe retry delay') await replace() },
        onStage: event => { stages.push(event.stage) },
      }, { testModels: !statusOnly }).then(result => ({ result }), error => ({ error }))
      await replacement
      expect(fetch).toHaveBeenCalledTimes(statusOnly ? 1 : 2)
      expect(read().credentialGroups?.[0]?.lastUsedAt).toBeUndefined()
      expect(outcome).toMatchObject({ error: { name: 'ProviderConfigurationConflictError' } })
      expect(stages).not.toContain('done')
      expect(read().lastTestStatus).toBe('idle')
      expect((await store().hydrateProviderKey(id))?.apiKey).toBe(newKey)
    } finally {
      fetch.mockRestore()
      await fixture.close()
    }
  },
)

it('does not rediscover a deleted key catalog from a legacy test result, and retains explicit manual selection', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const model = 'gpt-4o', connection = 'legacy-catalog', backup = 'catalog-survivor'
  const store = fixture.useSettingsStore.getState
  const read = () => store().providers.find(provider => provider.id === connection)!
  const { buildSameModelRoutingPlans, resolveRoutingPlanSelection } = await import('./providerRoutingGroups')
  try {
    await store().addProvider({ id: backup, name: backup, type: 'openai-compatible', presetId: 'custom-endpoint',
      baseUrl: 'https://catalog-survivor.invalid/v1', enabled: true,
      apiKey: 'synthetic-catalog-survivor', models: [model], lastModelSyncStatus: 'ok', enabledModels: [model] })
    await store().addProvider({ id: connection, name: connection, type: 'openai-compatible', presetId: 'custom-endpoint',
      baseUrl: 'https://legacy-catalog.invalid/v1', enabled: true,
      apiKey: 'synthetic-legacy-primary', models: [model], manualModels: [], lastModelSyncStatus: 'ok', enabledModels: [model],
      lastTestStatus: 'ok', lastTestModel: model, credentialSelection: { strategy: 'balanced' },
      credentialGroups: [{ id: 'former-owner', label: 'Former owner', enabled: true, apiKey: 'synthetic-former-owner',
        availableModels: [model], modelCatalogKnown: true }] })
    const plans = () => buildSameModelRoutingPlans(store().providers, undefined, name => name)
    const [saved] = plans()
    expect(saved.primary).toEqual({ providerId: connection, model })
    expect(resolveRoutingPlanSelection(saved, store().providers)?.provider.id).toBe(connection)

    await store().updateProvider(connection, { credentialGroups: [] }, { expectedProvider: read() })
    await store().flushProviderPersistence()
    await store().load()
    expect(read()).toMatchObject({ models: [], credentialGroups: [], invalidatedCatalogModels: [model], enabledModels: [model],
      lastTestStatus: 'ok', lastTestModel: model, credentialSelection: { strategy: 'balanced' } })
    expect(await store().hydrateProviderKey(connection)).toMatchObject({ apiKeySource: { kind: 'primary' } })
    expect(resolveRoutingPlanSelection(saved, store().providers)?.provider.id).toBe(backup)
    expect(plans()).toEqual([])
    expect(saved.primary).toEqual({ providerId: connection, model })

    await store().updateProvider(connection, { manualModels: [model] }, { expectedProvider: read() })
    expect(resolveRoutingPlanSelection(saved, store().providers)?.provider.id).toBe(connection)
    const admitted = await fixture.resolution.resolvePreferred({ preferred: saved.primary,
      routingPlan: { ...saved, group: { ...saved.group!, strategy: 'priority' } }, signal: new AbortController().signal })
    expect(admitted).toMatchObject({ kind: 'ready', selection: { constraint: { identity: {
      providerId: connection, model, credentialSource: { kind: 'primary' },
    } } } })
  } finally { await fixture.close() }
})

it.each(['key disabled during discovery', 'model removed by discovery'] as const)(
  'selects a surviving same-model member after its original connection no longer offers it: %s', async scenario => {
    const fixture = await loadProviderAdmissionStoreFixture()
    const disabled = scenario === 'key disabled during discovery'
    const model = 'shared-route-model', alias = 'shared-route-alias', groupId = 'listed-owner'
    const source = { kind: 'group' as const, groupId }
    const firstRequest = deferred<void>(), firstResponse = deferred<Response>()
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      firstRequest.resolve()
      return firstResponse.promise
    })
    const response = (modelId: string) => new Response(JSON.stringify({ object: 'list', data: [{ id: modelId }] }))
    try {
      const store = fixture.useSettingsStore.getState
      const add = (id: string, aliased: boolean) => store().addProvider({
        id, name: id, type: 'openai-compatible', presetId: 'custom-endpoint', baseUrl: `https://${id}.invalid/v1`,
        enabled: true, apiKey: '', models: [model], manualModels: [], enabledModels: [aliased ? alias : model], modelCatalogKnown: true,
        capabilities: { ...fixture.providers.DEFAULT_PROVIDER_CAPABILITIES, modelList: true },
        ...(aliased ? { modelAliases: [{ alias, model }],
          syncPolicy: { strategy: 'sequential-low-rate' as const, minDelayMs: 20, maxDelayMs: 20, timeoutMs: 10_000 } } : {}),
        credentialGroups: [
          { id: groupId, label: groupId, enabled: true, source, apiKey: `synthetic-${id}`,
            availableModels: [model], modelCatalogKnown: true, lastModelSyncStatus: 'ok' },
          ...(aliased ? [{ id: 'other-key', label: 'Other key', enabled: true, apiKey: 'synthetic-other-key',
            availableModels: ['other-model'], modelCatalogKnown: true, lastModelSyncStatus: 'ok' as const }] : []),
        ],
      })
      await add('catalog-backup', false)
      await add('catalog-primary', disabled)
      const read = () => store().providers.find(provider => provider.id === 'catalog-primary')!
      const { buildSameModelRoutingPlans, resolveRoutingPlanSelection } = await import('./providerRoutingGroups')
      const [plan] = buildSameModelRoutingPlans(store().providers, undefined, name => name)
      expect(resolveRoutingPlanSelection(plan, store().providers)?.provider.id).toBe('catalog-primary')

      const { syncAndTestProvider } = await import('./providerActivationRuntime')
      const sync = syncAndTestProvider(read(), {
        readProviderConfiguration: read,
        updateProvider: (id, patch, options) => store().updateProvider(id, patch, options),
        hydrateProviderKey: (id, options) => store().hydrateProviderKey(id, options),
        updateProviderCredentialGroupHealth: jest.fn(),
      }, { testModels: false })
      const outcome = sync.then(result => ({ result }), error => ({ error }))
      try {
        expect(await Promise.race([firstRequest.promise.then(() => true), outcome.then(() => false)])).toBe(true)
        if (disabled) await store().updateProvider(read().id, { credentialGroups: read().credentialGroups!.map(group =>
          group.id === groupId ? { ...group, enabled: false } : group) })
      } finally { firstResponse.resolve(response(disabled ? model : 'replacement-model')) }
      expect(await outcome).toMatchObject(disabled ? { error: { name: 'ProviderConfigurationConflictError' } } : { result: { synced: true } })
      await store().flushProviderPersistence()
      await store().load()
      expect(read().enabledModels).toEqual([disabled ? alias : model])
      expect(read().credentialGroups?.[0]).toMatchObject({ enabled: !disabled, availableModels: [disabled ? model : 'replacement-model'] })
      if (disabled) expect(read().credentialGroups?.[1]).toMatchObject({ enabled: true, availableModels: ['other-model'] })
      expect(resolveRoutingPlanSelection(plan, store().providers)?.provider.id).toBe('catalog-backup')
      expect(buildSameModelRoutingPlans(store().providers, undefined, name => name)).toEqual([])
      await store().updateProvider('catalog-backup', { enabledModels: [] })
      expect(resolveRoutingPlanSelection(plan, store().providers)).toBeUndefined()
      expect(plan.primary.providerId).toBe('catalog-primary')
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
      await fixture.close()
    }
  },
)

import type { AIProvider, ProviderCredentialGroup } from '@/types/providerContracts'
import { loadProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

it('does not count an unverified backup after the last owner removes a model, then dispatches when the backup lists it', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const model = 'gpt-4o'
    const ownerKey = 'synthetic-catalog-owner'
    const backupKey = 'synthetic-catalog-backup'
    const { parseProviderImportText } = require('./providerRegistry') as typeof import('./providerRegistry')
    const imported = parseProviderImportText(JSON.stringify({ name: 'Catalog dispatch fixture',
      baseUrl: 'https://catalog-dispatch.invalid/v1', presetId: 'custom-endpoint', wireProtocol: 'openai-compatible',
      enabledModels: [model], manualModels: [], credentialSelection: { strategy: 'balanced', preferredGroupId: 'backup' },
      credentialGroups: [
        { id: 'owner', apiKey: ownerKey, availableModels: [model], modelCatalogKnown: true },
        { id: 'backup', apiKey: backupKey },
      ],
    })).providers[0]
    expect(imported).toBeDefined()
    const store = fixture.useSettingsStore
    const state = store.getState
    const read = () => state().providers.find(provider => provider.id === imported.id)!
    const hydrate = async () => (await state().hydrateProviderKey(imported.id))!
    const reload = async () => {
      await state().flushProviderPersistence()
      store.setState({ providers: [] })
      await state().load()
      expect(read().enabledModels).toEqual([model])
      expect(read().manualModels).toEqual([])
    }
    const admit = (signal: AbortSignal) => fixture.resolution.resolvePreferred({ preferred: { providerId: imported.id, model },
      settings: state().settings, providers: state().providers, signal, allowFallback: false })

    await state().addProviders([imported], { selectDefaultIfEmpty: false })
    await state().updateProvider(imported.id, { enabled: true })
    await reload()
    expect(fixture.providers.countProviderCredentialsForModel(await hydrate(), model)).toBe(1)
    expect(await admit(new AbortController().signal)).toMatchObject({ kind: 'ready', selection: { provider: { apiKey: ownerKey } } })

    async function refresh(backupListsModel: boolean) {
      const expectedProvider = read()
      const fetchModels = jest.fn(async (_provider: AIProvider, group: ProviderCredentialGroup) => {
        if (group.apiKey === ownerKey) return []
        if (group.apiKey !== backupKey) throw new Error('Unexpected catalog credential')
        if (!backupListsModel) throw new Error('Synthetic backup catalog unavailable')
        return [{ id: model, name: model, provider: 'openai-compatible' as const }]
      })
      const synced = await fixture.providers.runCredentialGroupModelSync(await hydrate(), { fetchModels, delay: () => undefined })
      expect(fetchModels.mock.calls.map(([, group]) => group.apiKey).sort()).toEqual([backupKey, ownerKey])
      await state().updateProvider(imported.id, synced, { expectedProvider })
      await reload()
    }

    await refresh(false)
    const unknownBackup = await hydrate()
    expect(unknownBackup.credentialGroups).toMatchObject([
      { availableModels: [], modelCatalogKnown: true, lastModelSyncStatus: 'ok' },
      { availableModels: [], modelCatalogKnown: false, lastModelSyncStatus: 'bad' },
    ])
    expect(await admit(new AbortController().signal)).toMatchObject({ kind: 'blocked' })
    expect(fixture.effects.streamWire).not.toHaveBeenCalled()
    expect(fixture.providers.countProviderCredentialsForModel(unknownBackup, model)).toBe(0)
    expect(fixture.providers.chooseCredentialForModel(unknownBackup, model).source).toEqual({ kind: 'none' })

    await refresh(true)
    const confirmedBackup = await hydrate()
    expect(fixture.providers.countProviderCredentialsForModel(confirmedBackup, model)).toBe(1)
    const signal = new AbortController().signal
    const admission = await admit(signal)
    if (admission.kind !== 'ready') throw new Error(`Fixture admission failed: ${admission.kind}`)
    const backupGroupId = confirmedBackup.credentialGroups!.find(group => group.apiKey === backupKey)!.id
    expect(admission.selection.constraint.identity.credentialSource).toEqual({ kind: 'group', groupId: backupGroupId })
    fixture.effects.streamWire.mockResolvedValueOnce(new Response(JSON.stringify({ model,
      choices: [{ message: { content: 'Catalog dispatch fixture response' }, finish_reason: 'stop' }],
    }), { status: 200 }))
    const onTarget = jest.fn(), onChunk = jest.fn(), onDone = jest.fn(), onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({ provider: admission.selection.provider, model, signal,
      requestedModel: model, stream: false, allowFallback: false, settings: state().settings,
      executionConstraint: admission.selection.constraint, onExecutionTarget: onTarget,
      messages: [{ role: 'user', content: 'Offline catalog dispatch fixture' }],
      maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
    }, onChunk, onDone, onError)
    await handle.done
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    const [url, request] = fixture.effects.streamWire.mock.calls[0]
    expect(new URL(url).hostname).toBe('catalog-dispatch.invalid')
    expect(new Headers(request.headers).get('Authorization')).toBe(`Bearer ${backupKey}`)
    expect(JSON.parse(request.body).model).toBe(model)
    expect(onTarget).toHaveBeenCalledTimes(1)
    expect(onTarget).toHaveBeenCalledWith(expect.objectContaining({ providerId: imported.id, model,
      credentialSource: { kind: 'group', groupId: backupGroupId },
    }))
    expect(onChunk).toHaveBeenCalledWith('Catalog dispatch fixture response')
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  } finally {
    await fixture.close()
  }
})

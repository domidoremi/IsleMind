import { createProviderActivation, createProviderCredentialSynchronization, runCredentialGroupModelSync,
  type ProviderActivationDependencies, type ProviderActivationPorts } from '@/modules/providers'
import { useSettingsStore } from '@/store/settingsStore'
import { bindSettingsStorePersistence, releaseSettingsStorePersistence, type SettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { getProviderAvailableModels, getProviderManualModels, getProviderPreferredModel, isProviderChatCompatibleModel } from '@/utils/providerModels'
import { resolveProviderModelAliasAccess } from './providerModelAccess'
import type { AIProvider } from '@/types/providerContracts'

jest.mock('./providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: async (_ids: readonly string[], mutation: () => Promise<unknown>) => mutation(),
}))

const original = useSettingsStore.getState()
const fixture: AIProvider = { id: 'discovery-race', name: 'Before', type: 'openai-compatible', presetId: 'custom-endpoint',
  baseUrl: 'https://fixture.invalid/v1', models: ['saved'], manualModels: ['saved'], enabledModels: ['saved'], apiKey: '', enabled: true }
let persistence: SettingsStorePersistence
beforeEach(() => {
  persistence = { settings: { load: async () => null, save: async () => undefined },
    providers: { load: async () => [], save: async () => undefined } }
  bindSettingsStorePersistence(persistence)
  useSettingsStore.setState({ providers: [fixture] })
})
afterEach(() => { releaseSettingsStorePersistence(persistence); useSettingsStore.setState(original, true) })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function runtime(updateOverride?: ProviderActivationPorts['updateProvider'], overrides: {
  synchronize?: ProviderActivationDependencies['synchronizeProviderCredentials']
  hydrate?: ProviderActivationPorts['hydrateProviderKey']
} = {}) {
  const started = deferred<AIProvider>(), fetched = deferred<void>()
  const ports: ProviderActivationPorts = {
    readProviderConfiguration: id => useSettingsStore.getState().providers.find(item => item.id === id),
    updateProvider: updateOverride ?? ((id, patch, options) => useSettingsStore.getState().updateProvider(id, patch, options)),
    hydrateProviderKey: overrides.hydrate ?? (async id => {
      const provider = useSettingsStore.getState().providers.find(item => item.id === id)
      return provider ? { ...provider, apiKey: 'synthetic-only' } : null
    }),
    updateProviderCredentialGroupHealth: (id, group, ok, options) => useSettingsStore.getState().updateProviderCredentialGroupHealth(id, group, ok, options),
  }
  const activation = createProviderActivation({
    translate: key => key,
    synchronizeProviderCredentials: overrides.synchronize ?? (async source => {
      started.resolve(source); await fetched.promise
      return { ok: true, code: 'ok', message: 'Fetched', data: { ...source, models: ['new'], lastModelSyncStatus: 'ok',
        credentialGroups: [{ id: 'default', label: 'Key', enabled: true, ...source.credentialGroups?.[0],
          availableModels: ['new'], lastModelSyncStatus: 'ok' }] } }
    }),
    testProviderModel: jest.fn(), getAvailableModels: getProviderAvailableModels, getManualModels: getProviderManualModels,
    getPreferredModel: getProviderPreferredModel, isChatCompatibleModel: isProviderChatCompatibleModel,
    isModelAllowed: (provider, model, settings) => resolveProviderModelAliasAccess({ provider, model, settings }).allowed,
  })
  const run = (signal?: AbortSignal) => activation.syncAndTestProvider(fixture, ports, { testModels: false, signal })
  return { started, fetched, run }
}

it.each([
  { name: 'Changed while fetching' }, { enabledModels: [] }, { baseUrl: 'https://new.fixture.invalid/v1' },
])('retains concurrent configuration %j and rejects a stale catalog result', async patch => {
  const f = runtime(), result = f.run()
  const rejected = expect(result).rejects.toThrow('provider_configuration_conflict')
  await f.started.promise
  await useSettingsStore.getState().updateProvider(fixture.id, patch)
  f.fetched.resolve()
  await rejected
  expect(useSettingsStore.getState().providers[0]).toMatchObject(patch)
  expect(useSettingsStore.getState().providers[0].models).toEqual(['saved'])
  expect(useSettingsStore.getState().providers[0].lastModelSyncStatus).not.toBe('ok')
})

it('retains a deletion performed while discovery is pending', async () => {
  const f = runtime(), result = f.run()
  const rejected = expect(result).rejects.toThrow('provider_configuration_conflict')
  await f.started.promise
  useSettingsStore.setState({ providers: [] })
  f.fetched.resolve(); await rejected
  expect(useSettingsStore.getState().providers).toEqual([])
})

it('does not start the next catalog request with a key disabled during the first request', async () => {
  const entered = deferred<void>(), release = deferred<void>()
  const save = jest.spyOn(persistence.providers, 'save')
  const groups = ['first', 'second'].map(id => ({ id, label: id, enabled: true, availableModels: ['saved'] }))
  useSettingsStore.setState({ providers: [{ ...fixture, credentialGroups: groups,
    syncPolicy: { strategy: 'sequential-low-rate', minDelayMs: 20, maxDelayMs: 20, timeoutMs: 1000 } }] })
  const fetchModels = jest.fn(async () => {
    entered.resolve()
    await release.promise
    return { ok: true as const, code: 'ok' as const, message: 'Fetched', data: [] }
  })
  const synchronization = createProviderCredentialSynchronization({
    messages: { saveTokenGroupFirst: 'Missing key', defaultToken: 'Default key', credentialGroupsSynced: 'Synced' },
    synchronize: (provider, options) => runCredentialGroupModelSync(provider, { ...options, delay: () => undefined }),
    fetchModels,
  })
  const current = () => useSettingsStore.getState().providers[0]
  const f = runtime(undefined, {
    synchronize: synchronization.synchronize,
    hydrate: async () => ({ ...current(), credentialGroups: current().credentialGroups!.map(group => ({
      ...group, apiKey: `synthetic-${group.id}`,
    })) }),
  })
  const result = f.run()
  const rejected = expect(result).rejects.toThrow('provider_configuration_conflict')
  try {
    expect(await Promise.race([entered.promise.then(() => true), result.then(() => false, () => false)])).toBe(true)
    await useSettingsStore.getState().updateProvider(fixture.id, { credentialGroups: groups.map(group => ({
      ...group, enabled: group.id === 'first',
    })) })
  } finally { release.resolve() }
  await rejected
  expect(fetchModels).toHaveBeenCalledTimes(1)
  expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ id: fixture.id }), 'synthetic-first',
    expect.objectContaining({ credentialSource: { kind: 'group', groupId: 'first' } }))
  const expectedGroups = [
    { id: 'first', enabled: true, availableModels: ['saved'] },
    { id: 'second', enabled: false, availableModels: ['saved'] },
  ]
  await useSettingsStore.getState().flushProviderPersistence()
  expect(current()).toMatchObject({ credentialGroups: expectedGroups, enabledModels: ['saved'] })
  expect(save.mock.lastCall?.[0][0]).toMatchObject({ credentialGroups: expectedGroups, enabledModels: ['saved'] })
  expect(JSON.stringify(save.mock.calls)).not.toContain('synthetic-')
})

it('passes the expected configuration into the real mutation queue to close the check/write race', async () => {
  const beforeWrite = deferred<void>(), allowWrite = deferred<void>()
  const f = runtime(async (id, patch, options) => {
    beforeWrite.resolve(); await allowWrite.promise
    await useSettingsStore.getState().updateProvider(id, patch, options)
  })
  const result = f.run(), rejected = expect(result).rejects.toThrow('provider_configuration_conflict')
  await f.started.promise; f.fetched.resolve(); await beforeWrite.promise
  await useSettingsStore.getState().updateProvider(fixture.id, { enabledModels: [] })
  allowWrite.resolve(); await rejected
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual([])
  expect(useSettingsStore.getState().providers[0].models).toEqual(['saved'])
})

it('allows its own catalog/status writes and persists them without hydrated keys', async () => {
  const save = jest.spyOn(persistence.providers, 'save')
  const f = runtime(), result = f.run()
  await f.started.promise; f.fetched.resolve()
  expect(await result).toMatchObject({ synced: true, tested: false })
  await useSettingsStore.getState().flushProviderPersistence()
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ enabledModels: ['saved'], lastModelSyncStatus: 'ok', apiKey: '' })
  expect(JSON.stringify(save.mock.calls)).not.toContain('synthetic-only')
})

it.each(['remote fetch', 'metadata write'])('publishes the catalog without losing newer credential health during %s', async phase => {
  const beforeWrite = deferred<void>(), allowWrite = deferred<void>()
  const save = jest.spyOn(persistence.providers, 'save')
  useSettingsStore.setState({ providers: [{ ...fixture, credentialGroups: [
    { id: 'default', label: 'Key', enabled: true, availableModels: ['saved'], lastUsedAt: 1, failureCount: 2 },
  ] }] })
  const f = phase === 'remote fetch' ? runtime() : runtime(async (id, patch, options) => {
    beforeWrite.resolve()
    await allowWrite.promise
    await useSettingsStore.getState().updateProvider(id, patch, options)
  })
  const result = f.run()
  const completed = expect(result).resolves.toMatchObject({ synced: true })
  await f.started.promise
  if (phase === 'metadata write') {
    f.fetched.resolve()
    await beforeWrite.promise
  }
  const store = useSettingsStore.getState()
  await store.updateProviderCredentialGroupHealth(fixture.id, 'default', false)
  const { lastUsedAt, lastFailureAt } = useSettingsStore.getState().providers[0].credentialGroups![0]
  expect(lastUsedAt).toBeGreaterThan(1)
  expect(lastFailureAt).toBe(lastUsedAt)
  f.fetched.resolve()
  allowWrite.resolve()
  await completed
  await store.flushProviderPersistence()
  const expectedGroup = { availableModels: ['new'], lastUsedAt, lastFailureAt, failureCount: 3 }
  expect(useSettingsStore.getState().providers[0].credentialGroups![0]).toMatchObject(expectedGroup)
  expect(save.mock.lastCall?.[0][0].credentialGroups?.[0]).toMatchObject(expectedGroup)
})

it('does not publish a completed catalog after cancellation', async () => {
  const controller = new AbortController(), f = runtime(), result = f.run(controller.signal)
  const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
  await f.started.promise; controller.abort(); f.fetched.resolve(); await rejected
  expect(useSettingsStore.getState().providers[0]).toEqual(fixture)
})

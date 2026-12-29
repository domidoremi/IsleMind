import AsyncStorage from '@react-native-async-storage/async-storage'
import { useSettingsStore } from './settingsStore'
import { settingsStorePersistence } from '@/bootstrap/settingsStorePersistence'
import { APPLICATION_DATA_STORAGE_KEYS } from '@/bootstrap/applicationDataRecords'
import { secureKeyValueStorage } from '@/bootstrap/secureCredentialStorage'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import type { Settings } from '@/types/settingsContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { createProviderRegistry } from '@/modules/providers'
import { getProviderSelectableModels } from '@/utils/providerModels'

const mockInvalidateAll = jest.fn(async () => undefined)
const mockAvailabilityFence = jest.fn(async (_ids: readonly string[], mutate: () => Promise<unknown>) => mutate())
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: (...args: Parameters<typeof mockAvailabilityFence>) => mockAvailabilityFence(...args),
  providerModelAvailabilityRuntime: {
    invalidateAll: () => mockInvalidateAll(), clear: jest.fn(async () => undefined),
    withProviderMutation: async (_id: string, mutate: () => Promise<unknown>) => mutate(),
  },
}))
jest.mock('@/bootstrap/providerHealthRepository', () => ({
  removeProviderHealthRecordsByProviderId: jest.fn(async () => undefined),
  clearProviderHealthSnapshot: jest.fn(async () => undefined),
}))
jest.mock('@/bootstrap/providerCompactStateRepository', () => ({
  invalidateCompactStatesByProvider: jest.fn(async () => undefined),
  invalidateAllCompactStates: jest.fn(async () => undefined),
}))
jest.mock('@/bootstrap/secureCredentialStorage', () => {
  const secureKeyValueStorage = {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => undefined),
    removeItem: jest.fn(async () => undefined),
  }
  return {
    secureKeyValueStorage, OBSERVABILITY_SINK_API_KEY: 'fixture-observability',
    providerCredentialStorage: jest.requireActual('@/modules/providers').createProviderCredentialStorage(secureKeyValueStorage),
  }
})

const initial = useSettingsStore.getState()
const records = new Map<string, string>()
let failSettingsWrite = false
function provider(id: string): AIProvider {
  return {
    id, name: id, type: 'openai-compatible', presetId: 'custom-endpoint', baseUrl: 'https://fixture.invalid/v1',
    wireProtocol: 'openai-compatible', enabled: false, apiKey: '', models: ['upstream'], manualModels: ['upstream'],
    modelAliases: [{ alias: 'routing-alias', model: 'upstream' }],
  }
}
function savedSettings(): Settings {
  return JSON.parse(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)!)
}
function routingPlan(id = 'draft'): ModelRoutingPlan {
  return { schema: 'islemind.model-routing-plan.v1', id, name: id, mode: 'fixed',
    primary: { providerId: 'a', model: 'routing-alias' }, crossProvider: 'ask' }
}
beforeEach(() => {
  jest.clearAllMocks()
  records.clear()
  failSettingsWrite = false
  mockInvalidateAll.mockResolvedValue(undefined)
  jest.mocked(AsyncStorage.getItem).mockImplementation(async (key) => records.get(key) ?? null)
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === APPLICATION_DATA_STORAGE_KEYS.SETTINGS && failSettingsWrite) throw new Error('fixture settings write failed')
    records.set(key, value)
  })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async (key) => { records.delete(key) })
  jest.mocked(AsyncStorage.multiRemove).mockImplementation(async (keys) => { for (const key of keys) records.delete(key) })
  const settings: Settings = {
    ...initial.settings, language: 'en', defaultProvider: 'a', modelFavorites: [],
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: 'a', model: 'routing-alias' },
    modelDisplayAliases: [{ providerId: 'a', modelId: 'routing-alias', displayName: 'Friendly' }],
    providerAllowlist: ['kept-policy'], autoUpdateCheckEnabled: false,
  }
  const providers = [provider('a'), provider('b')]
  useSettingsStore.setState({ ...initial, settings, providers }, true)
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, JSON.stringify(settings))
  records.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, JSON.stringify(providers))
  records.set('@islemind/language-source', 'user')
  bindSettingsStorePersistence(settingsStorePersistence)
})
afterEach(async () => {
  failSettingsWrite = false
  await flushPersistedSettings().catch(() => undefined)
  await useSettingsStore.getState().flushProviderPersistence().catch(() => undefined)
  releaseSettingsStorePersistence(settingsStorePersistence)
  useSettingsStore.setState(initial, true)
})

it('saves, reloads and removes routing templates without storing provider secrets', async () => {
  const plan = { schema: 'islemind.model-routing-plan.v1' as const, id: 'stable', name: 'Stable', mode: 'fallback' as const,
    primary: { providerId: 'a', model: 'routing-alias' }, backup: { providerId: 'b', model: 'routing-alias' }, crossProvider: 'ask' as const }
  await useSettingsStore.getState().saveRoutingPlan(plan)
  expect(savedSettings().modelRoutingPlans).toEqual([plan])
  useSettingsStore.setState({ settings: initial.settings })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([plan])
  expect(secureKeyValueStorage.setItem).not.toHaveBeenCalled()
  await useSettingsStore.getState().removeRoutingPlan(plan.id)
  expect(savedSettings().modelRoutingPlans).toEqual([])
})

it('removes a failed new routing plan from live settings before the caller can discard its editor', async () => {
  const before = useSettingsStore.getState().settings
  failSettingsWrite = true
  await expect(useSettingsStore.getState().saveRoutingPlan(routingPlan())).rejects.toMatchObject({
    name: 'ApplicationDataRecordPersistenceError', operation: 'save', storageKey: 'SETTINGS',
  })
  expect(useSettingsStore.getState().settings).toEqual(before)
  expect(savedSettings()).toEqual(before)
  failSettingsWrite = false
  useSettingsStore.getState().updateSettings({ fontSize: 23 })
  await flushPersistedSettings()
  expect(savedSettings()).toMatchObject({ fontSize: 23, modelRoutingPlans: before.modelRoutingPlans })
})

it('restores the existing routing plan after a failed edit and permits an explicit durable retry', async () => {
  const original = routingPlan()
  await useSettingsStore.getState().saveRoutingPlan(original)
  const edited = { ...original, name: 'Changed route' }
  failSettingsWrite = true
  await expect(useSettingsStore.getState().saveRoutingPlan(edited, original)).rejects.toThrow()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([original])
  expect(savedSettings().modelRoutingPlans).toEqual([original])
  failSettingsWrite = false
  await useSettingsStore.getState().saveRoutingPlan(edited, original)
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([edited])
  expect(savedSettings().modelRoutingPlans).toEqual([edited])
})

it('retains a failed deletion in both live and durable routes until deletion is retried successfully', async () => {
  const plan = routingPlan()
  await useSettingsStore.getState().saveRoutingPlan(plan)
  failSettingsWrite = true
  await expect(useSettingsStore.getState().removeRoutingPlan(plan.id, plan)).rejects.toThrow()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([plan])
  expect(savedSettings().modelRoutingPlans).toEqual([plan])
  failSettingsWrite = false
  await useSettingsStore.getState().removeRoutingPlan(plan.id, plan)
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([])
  expect(savedSettings().modelRoutingPlans).toEqual([])
})

it('repairs a later settings snapshot containing a failed route while retaining its unrelated preference', async () => {
  let rejectWrite!: (error: Error) => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject }))
  const pending = useSettingsStore.getState().saveRoutingPlan(routingPlan())
  const outcome = pending.catch(error => error)
  while (!rejectWrite) await Promise.resolve()
  useSettingsStore.getState().updateSettings({ fontSize: 29 })
  rejectWrite(new Error('First settings write failed'))
  expect(await outcome).toMatchObject({ name: 'ApplicationDataRecordPersistenceError' })
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings).toMatchObject({ fontSize: 29, modelRoutingPlans: [] })
  expect(savedSettings()).toMatchObject({ fontSize: 29, modelRoutingPlans: [] })
})

it('serializes routing changes so a successful successor cannot retain the failed predecessor', async () => {
  let rejectWrite!: (error: Error) => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject }))
  const failed = useSettingsStore.getState().saveRoutingPlan(routingPlan('failed')).catch(error => error)
  while (!rejectWrite) await Promise.resolve()
  const succeeding = useSettingsStore.getState().saveRoutingPlan(routingPlan('kept'))
  rejectWrite(new Error('First route failed'))
  expect(await failed).toMatchObject({ name: 'ApplicationDataRecordPersistenceError' })
  await succeeding
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([routingPlan('kept')])
  expect(savedSettings().modelRoutingPlans).toEqual([routingPlan('kept')])
})

it('preserves an explicitly replaced route collection instead of restoring a stale failed snapshot', async () => {
  let rejectWrite!: (error: Error) => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject }))
  const failed = useSettingsStore.getState().saveRoutingPlan(routingPlan('failed')).catch(error => error)
  while (!rejectWrite) await Promise.resolve()
  const replacement = routingPlan('replacement')
  useSettingsStore.getState().updateSettings({ modelRoutingPlans: [replacement], fontSize: 27 })
  rejectWrite(new Error('Replaced route failed'))
  expect(await failed).toMatchObject({ name: 'ApplicationDataRecordPersistenceError' })
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings).toMatchObject({ fontSize: 27, modelRoutingPlans: [replacement] })
  expect(savedSettings()).toMatchObject({ fontSize: 27, modelRoutingPlans: [replacement] })
})

it('captures queued route input before its caller changes the submitted object', async () => {
  let completeWrite!: () => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { completeWrite = resolve })
    records.set(key, value)
  })
  const first = useSettingsStore.getState().saveRoutingPlan(routingPlan('first'))
  while (!completeWrite) await Promise.resolve()
  const input = routingPlan('queued')
  const queued = useSettingsStore.getState().saveRoutingPlan(input)
  input.name = 'Mutated after submission'
  input.primary.model = 'Mutated model'
  completeWrite()
  await Promise.all([first, queued])
  expect(savedSettings().modelRoutingPlans).toEqual([routingPlan('first'), routingPlan('queued')])
})

it('validates a queued route against connections still present when its turn begins', async () => {
  let completeWrite!: () => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { completeWrite = resolve })
    records.set(key, value)
  })
  const first = useSettingsStore.getState().saveRoutingPlan(routingPlan('first'))
  while (!completeWrite) await Promise.resolve()
  const removedConnectionPlan = { ...routingPlan('queued'), primary: { providerId: 'b', model: 'routing-alias' } }
  const queued = useSettingsStore.getState().saveRoutingPlan(removedConnectionPlan).catch(error => error)
  useSettingsStore.setState(state => ({ providers: state.providers.filter(item => item.id !== 'b') }))
  completeWrite()
  await first
  expect(await queued).toMatchObject({ message: 'provider_configuration_conflict' })
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([routingPlan('first')])
  expect(savedSettings().modelRoutingPlans).toEqual([routingPlan('first')])
})

it.each(['save', 'remove'] as const)('checks the captured reviewed plan when a queued %s reaches its turn', async operation => {
  const original = routingPlan('reviewed')
  await useSettingsStore.getState().saveRoutingPlan(original)
  let completeWrite!: () => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { completeWrite = resolve })
    records.set(key, value)
  })
  const first = useSettingsStore.getState().saveRoutingPlan(routingPlan('first'))
  while (!completeWrite) await Promise.resolve()
  const reviewed = { ...original, primary: { ...original.primary } }
  const queued = (operation === 'save'
    ? useSettingsStore.getState().saveRoutingPlan({ ...original, name: 'Local edit' }, reviewed)
    : useSettingsStore.getState().removeRoutingPlan(original.id, reviewed)).catch(error => error)
  const replacement = { ...original, name: 'Newer route', primary: { providerId: 'b', model: 'routing-alias' } }
  useSettingsStore.getState().updateSettings({ modelRoutingPlans: [replacement, routingPlan('first')] })
  reviewed.name = replacement.name
  reviewed.primary.providerId = replacement.primary.providerId
  completeWrite()

  await first
  expect(await queued).toMatchObject({ message: 'provider_configuration_conflict' })
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([replacement, routingPlan('first')])
  expect(savedSettings().modelRoutingPlans).toEqual([replacement, routingPlan('first')])
})

it('rejects a reviewed route deleted before its queued save instead of recreating it', async () => {
  const original = routingPlan('reviewed')
  await useSettingsStore.getState().saveRoutingPlan(original)
  let completeWrite!: () => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { completeWrite = resolve })
    records.set(key, value)
  })
  const first = useSettingsStore.getState().saveRoutingPlan(routingPlan('first'))
  while (!completeWrite) await Promise.resolve()
  const queued = useSettingsStore.getState().saveRoutingPlan({ ...original, name: 'Local edit' }, original).catch(error => error)
  useSettingsStore.getState().updateSettings({ modelRoutingPlans: [routingPlan('first')] })
  completeWrite()

  await first
  expect(await queued).toMatchObject({ message: 'provider_configuration_conflict' })
  await flushPersistedSettings()
  expect(savedSettings().modelRoutingPlans).toEqual([routingPlan('first')])
})

it('requires a new route identity to remain absent and allows a later explicit creation after deletion', async () => {
  const original = routingPlan()
  await useSettingsStore.getState().saveRoutingPlan(original)
  jest.mocked(AsyncStorage.setItem).mockClear()
  await expect(useSettingsStore.getState().saveRoutingPlan({ ...original, name: 'New route' }, null))
    .rejects.toThrow('provider_configuration_conflict')
  expect(savedSettings().modelRoutingPlans).toEqual([original])
  expect(AsyncStorage.setItem).not.toHaveBeenCalled()

  await useSettingsStore.getState().removeRoutingPlan(original.id, original)
  await useSettingsStore.getState().saveRoutingPlan({ ...original, name: 'New route' }, null)
  expect(savedSettings().modelRoutingPlans).toEqual([{ ...original, name: 'New route' }])
})

it('retains a newer durable route and rejects stale success after persistence was pending', async () => {
  const original = routingPlan()
  await useSettingsStore.getState().saveRoutingPlan(original)
  let completeWrite!: () => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { completeWrite = resolve })
    records.set(key, value)
  })
  const pending = useSettingsStore.getState().saveRoutingPlan({ ...original, name: 'Local edit' }, original).catch(error => error)
  while (!completeWrite) await Promise.resolve()
  const replacement = { ...original, name: 'Newer route' }
  useSettingsStore.getState().updateSettings({ modelRoutingPlans: [replacement], fontSize: 27 })
  completeWrite()

  expect(await pending).toMatchObject({ message: 'provider_configuration_conflict' })
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings).toMatchObject({ modelRoutingPlans: [replacement], fontSize: 27 })
  expect(savedSettings()).toMatchObject({ modelRoutingPlans: [replacement], fontSize: 27 })
})

it('accepts a reviewed route save while unrelated preferences and other routes change during persistence', async () => {
  const original = routingPlan()
  await useSettingsStore.getState().saveRoutingPlan(original)
  let completeWrite!: () => void
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { completeWrite = resolve })
    records.set(key, value)
  })
  const edited = { ...original, name: 'Local edit' }
  const pending = useSettingsStore.getState().saveRoutingPlan(edited, original)
  while (!completeWrite) await Promise.resolve()
  useSettingsStore.getState().updateSettings({ modelRoutingPlans: [routingPlan('other'), edited], fontSize: 27 })
  completeWrite()

  await expect(pending).resolves.toBeUndefined()
  await flushPersistedSettings()
  expect(savedSettings()).toMatchObject({ modelRoutingPlans: [routingPlan('other'), edited], fontSize: 27 })
})

it('saves only the composite requested identity through the existing settings adapter', async () => {
  const before = useSettingsStore.getState()
  await before.setModelFavorite('b', 'routing-alias', true)
  expect(savedSettings().modelFavorites).toEqual([{ providerId: 'b', modelId: 'routing-alias' }])
  expect(savedSettings()).toMatchObject({
    defaultProvider: 'a', lastPreferredModel: before.settings.lastPreferredModel,
    modelDisplayAliases: before.settings.modelDisplayAliases, providerAllowlist: ['kept-policy'],
  })
  expect(useSettingsStore.getState().providers).toBe(before.providers)
  expect(mockInvalidateAll).not.toHaveBeenCalled()
  expect(mockAvailabilityFence).not.toHaveBeenCalled()
  expect(secureKeyValueStorage.getItem).not.toHaveBeenCalled()
  expect(secureKeyValueStorage.setItem).not.toHaveBeenCalled()
  expect(secureKeyValueStorage.removeItem).not.toHaveBeenCalled()
  expect(jest.mocked(AsyncStorage.setItem).mock.calls.every(([key]) => key === APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(true)
})

it('keeps favorites separate across connections and serializes consecutive writes without losing either choice', async () => {
  const a = useSettingsStore.getState().setModelFavorite('a', 'routing-alias', true)
  const b = useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)
  await Promise.all([a, b])
  expect(savedSettings().modelFavorites).toEqual([
    { providerId: 'a', modelId: 'routing-alias' }, { providerId: 'b', modelId: 'routing-alias' },
  ])
})

it('restores favorites, aliases, and explicit preference on a new settings load', async () => {
  await useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)
  useSettingsStore.setState({ settings: { ...initial.settings, modelFavorites: [] }, providers: [] })
  await useSettingsStore.getState().load()
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings).toMatchObject({
    modelFavorites: [{ providerId: 'b', modelId: 'routing-alias' }],
    lastPreferredModel: { providerId: 'a', model: 'routing-alias' },
    modelDisplayAliases: [{ providerId: 'a', modelId: 'routing-alias', displayName: 'Friendly' }],
    defaultProvider: 'a', providerAllowlist: ['kept-policy'],
  })
  expect(useSettingsStore.getState().providers.map((item) => item.enabled)).toEqual([false, false])
})

it('retains an explicitly empty list after removal and storage reconstruction', async () => {
  await useSettingsStore.getState().setModelFavorite('a', 'routing-alias', true)
  await useSettingsStore.getState().setModelFavorite('a', 'routing-alias', false)
  expect(savedSettings().modelFavorites).toEqual([])
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([])
})

it('preserves exact Unicode identities when saving and restoring an explicit model preference', async () => {
  const preference = { schema: 'islemind.global-model-preference.v1' as const, providerId: 'cafe\u0301', model: 'modele\u0301' }
  const providers = [...useSettingsStore.getState().providers,
    { ...provider(preference.providerId), modelAliases: [{ alias: preference.model, model: 'upstream' }] },
    { ...provider('café'), modelAliases: [{ alias: 'modelé', model: 'upstream' }] },
  ]
  useSettingsStore.setState({ providers })
  records.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, JSON.stringify(providers))
  await useSettingsStore.getState().rememberPreferredModel(preference.providerId, preference.model)
  expect(savedSettings().lastPreferredModel).toEqual(preference)
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().settings.lastPreferredModel).toEqual(preference)
  expect(useSettingsStore.getState().providers.map(item => item.id)).toEqual(providers.map(item => item.id))
})

it('loads legacy records without favorites and normalizes malformed collections without discarding other preferences', async () => {
  const before = savedSettings()
  const { modelFavorites: _favorites, ...legacy } = before
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, JSON.stringify(legacy))
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([])
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, JSON.stringify({
    ...before, modelFavorites: [null, 'bad', { providerId: 'b', modelId: ' routing-alias ' }, { providerId: 'b', modelId: 'routing-alias' }],
  }))
  await useSettingsStore.getState().load()
  await flushPersistedSettings()
  expect(savedSettings()).toMatchObject({
    modelFavorites: [{ providerId: 'b', modelId: 'routing-alias' }], providerAllowlist: ['kept-policy'],
    lastPreferredModel: before.lastPreferredModel,
  })
})

it('surfaces write failure and retries the latest preferences instead of resurrecting an older snapshot', async () => {
  failSettingsWrite = true
  await expect(useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)).rejects.toThrow()
  expect(savedSettings().modelFavorites).toEqual([])
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([{ providerId: 'b', modelId: 'routing-alias' }])
  failSettingsWrite = false
  useSettingsStore.getState().updateSettings({ fontSize: 21 })
  await flushPersistedSettings()
  await useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)
  expect(savedSettings()).toMatchObject({ fontSize: 21, modelFavorites: [{ providerId: 'b', modelId: 'routing-alias' }] })
})

it('retries the same display name against its optimistic value while preserving unrelated durable preferences', async () => {
  failSettingsWrite = true
  await expect(useSettingsStore.getState().setModelDisplayAlias('a', 'routing-alias', 'Local name', 'Friendly')).rejects.toThrow()
  expect(savedSettings().modelDisplayAliases?.[0].displayName).toBe('Friendly')
  expect(useSettingsStore.getState().settings.modelDisplayAliases?.[0].displayName).toBe('Local name')
  failSettingsWrite = false
  await useSettingsStore.getState().updateSettings({ fontSize: 23 })
  await useSettingsStore.getState().setModelDisplayAlias('a', 'routing-alias', 'Local name', 'Local name')
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().settings).toMatchObject({
    fontSize: 23, modelDisplayAliases: [{ providerId: 'a', modelId: 'routing-alias', displayName: 'Local name' }],
  })
})

it('rejects an imported selectable long model display name before publishing or writing settings', async () => {
  const model = 'gateway/' + 'x'.repeat(200)
  const registry = createProviderRegistry({ translate: (_key, _variables, fallback) => fallback ?? 'fixture',
    configurationIssue: () => null, resolveModelAccess: () => ({ allowed: true }), fetch: jest.fn() as unknown as typeof fetch })
  const imported = registry.parseProviderImportText(JSON.stringify({ name: 'Long model fixture',
    baseUrl: 'https://long-model.example.invalid/v1', apiKey: 'synthetic-import-key', models: [model] })).providers[0]
  expect(imported.models).toEqual([model])
  await useSettingsStore.getState().addProvider(imported)
  await useSettingsStore.getState().flushProviderPersistence()
  await flushPersistedSettings()
  const live = useSettingsStore.getState().providers.find(item => item.id === imported.id)!
  expect(getProviderSelectableModels(live)).toContain(model)
  const before = useSettingsStore.getState().settings
  const writes = jest.mocked(AsyncStorage.setItem).mock.calls.length
  await expect(useSettingsStore.getState().setModelDisplayAlias(imported.id, model, 'Local name', undefined)).rejects.toMatchObject({
    name: 'SettingsModelDisplayAliasIdentityError',
  })
  expect(useSettingsStore.getState().settings).toBe(before)
  expect(savedSettings()).toEqual(before)
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes)
})

it('rejects a stale display name edit before publishing or writing another settings snapshot', async () => {
  await useSettingsStore.getState().updateSettings({ modelDisplayAliases: [
    { providerId: 'a', modelId: 'routing-alias', displayName: 'Newer name' },
  ], fontSize: 25 })
  const before = useSettingsStore.getState().settings
  const writes = jest.mocked(AsyncStorage.setItem).mock.calls.length
  await expect(useSettingsStore.getState().setModelDisplayAlias('a', 'routing-alias', 'Old draft', 'Friendly')).rejects.toMatchObject({
    name: 'SettingsModelDisplayAliasConflictError', reason: 'changed',
  })
  expect(useSettingsStore.getState().settings).toEqual(before)
  expect(savedSettings()).toEqual(before)
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes)
})

it('resets only the selected saved display name after connection removal and preserves the change on reload', async () => {
  const store = useSettingsStore.getState()
  await store.setModelDisplayAlias('b', 'routing-alias', 'Friendly', undefined)
  await store.removeProvider('a')
  await store.flushProviderPersistence()
  await flushPersistedSettings()
  await expect(store.setModelDisplayAlias('a', 'routing-alias', '', 'Old')).rejects.toMatchObject({ reason: 'changed' })
  expect(savedSettings().modelDisplayAliases).toHaveLength(2)
  await store.setModelDisplayAlias('a', 'routing-alias', '', 'Friendly')
  await store.load()
  expect(useSettingsStore.getState().providers.map(item => item.id)).toEqual(['b'])
  expect(useSettingsStore.getState().settings.modelDisplayAliases).toEqual([
    { providerId: 'b', modelId: 'routing-alias', displayName: 'Friendly' },
  ])
  await expect(store.setModelDisplayAlias('a', 'routing-alias', 'New', undefined)).rejects.toMatchObject({ reason: 'connection' })
  expect(savedSettings().modelDisplayAliases).toEqual(useSettingsStore.getState().settings.modelDisplayAliases)
})

it('rejects a display name retry after the actual connection deletion without recreating a preference', async () => {
  failSettingsWrite = true
  await expect(useSettingsStore.getState().setModelDisplayAlias('a', 'routing-alias', 'Local name', 'Friendly')).rejects.toThrow()
  failSettingsWrite = false
  await useSettingsStore.getState().removeProvider('a')
  await flushPersistedSettings()
  await useSettingsStore.getState().flushProviderPersistence()
  const before = useSettingsStore.getState().settings
  const writes = jest.mocked(AsyncStorage.setItem).mock.calls.length
  await expect(useSettingsStore.getState().setModelDisplayAlias('a', 'routing-alias', 'Local name', 'Local name')).rejects.toMatchObject({
    name: 'SettingsModelDisplayAliasConflictError', reason: 'connection',
  })
  expect(useSettingsStore.getState().providers.map(item => item.id)).toEqual(['b'])
  expect(useSettingsStore.getState().settings).toEqual(before)
  expect(savedSettings()).toEqual(before)
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writes)
})

it('does not bypass a failed provider-scope prerequisite when saving favorites', async () => {
  mockInvalidateAll.mockRejectedValueOnce(new Error('scope invalidation failed'))
  useSettingsStore.getState().updateSettings({ proxyMode: 'custom-base-url', proxyBaseUrl: 'https://proxy.invalid/v1' })
  await expect(flushPersistedSettings()).rejects.toThrow('scope invalidation failed')
  await expect(useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)).rejects.toThrow('scope invalidation failed')
  expect(savedSettings().modelFavorites).toEqual([])
  useSettingsStore.getState().updateSettings({ proxyMode: 'custom-base-url', proxyBaseUrl: 'https://proxy.invalid/v1' })
  await flushPersistedSettings()
  await useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)
  expect(savedSettings()).toMatchObject({
    proxyMode: 'custom-base-url', modelFavorites: [{ providerId: 'b', modelId: 'routing-alias' }],
  })
})

it('removes only the deleted connection favorites and preserves the others durably', async () => {
  await useSettingsStore.getState().setModelFavorite('a', 'routing-alias', true)
  await useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)
  await useSettingsStore.getState().removeProvider('a')
  await flushPersistedSettings()
  await useSettingsStore.getState().flushProviderPersistence()
  expect(savedSettings().modelFavorites).toEqual([{ providerId: 'b', modelId: 'routing-alias' }])
  expect(useSettingsStore.getState().providers.map((item) => item.id)).toEqual(['b'])
  await expect(useSettingsStore.getState().setModelFavorite('a', 'routing-alias', true)).rejects.toThrow('provider_configuration_conflict')
  expect(savedSettings().modelFavorites).toEqual([{ providerId: 'b', modelId: 'routing-alias' }])
})

it('clears favorites with explicit connection clearing and full settings reset', async () => {
  await useSettingsStore.getState().setModelFavorite('a', 'routing-alias', true)
  await useSettingsStore.getState().clearAllProviders()
  await flushPersistedSettings()
  expect(savedSettings().modelFavorites).toEqual([])
  await useSettingsStore.getState().addProvider(provider('b'))
  await useSettingsStore.getState().setModelFavorite('b', 'routing-alias', true)
  await useSettingsStore.getState().clearAll()
  expect(savedSettings().modelFavorites).toEqual([])
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
})

import { useSettingsStore } from './settingsStore'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence, type SettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { providerCredentialStorage } from '@/bootstrap/secureCredentialStorage'
import type { Settings } from '@/types/settingsContracts'
import type { AIProvider } from '@/types/providerContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { readModelDeploymentObservation } from '@/types/modelDeployment'
import { buildProviderFallbackCandidates } from '@/bootstrap/providerFallbackCandidates'
import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { parseProviderImportText } from '@/bootstrap/providerRegistry'
import { chooseCredentialForModel, createProviderActivation, createProviderChatResolutionRuntime, createProviderMetadataPersistence,
  hasCredentialModelCatalog, runCredentialGroupModelSync } from '@/modules/providers'
import { getProviderAvailableModels, getProviderManualModels, getProviderPreferredModel, getProviderSelectableModels,
  isProviderChatCompatibleModel, resolveProviderModelAlias, summarizeProviderModelInventory } from '@/utils/providerModels'

const mockBeforeCredentialWrite = jest.fn<Promise<void>, [key: string, value: string]>()

jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: async (_ids: readonly string[], change: () => Promise<unknown>) => change(),
  providerModelAvailabilityRuntime: {},
}))

jest.mock('@/bootstrap/secureCredentialStorage', () => {
  const { createProviderCredentialStorage } = jest.requireActual('@/modules/providers')
  const values = new Map<string, string>()
  const secureKeyValueStorage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { await mockBeforeCredentialWrite(key, value); values.set(key, value) },
    removeItem: async (key: string) => { values.delete(key) },
  }
  return { ...jest.requireActual('@/bootstrap/secureCredentialStorage'), secureKeyValueStorage,
    providerCredentialStorage: createProviderCredentialStorage(secureKeyValueStorage) }
})

const originalProviders = useSettingsStore.getState().providers
const originalSettings = useSettingsStore.getState().settings
const provider = (name: string): AIProvider => ({ id: 'fixture', name, type: 'openai', apiKey: '', models: [], enabled: false })
let persistence: SettingsStorePersistence
let save: jest.Mock

beforeEach(() => {
  mockBeforeCredentialWrite.mockReset()
  save = jest.fn().mockResolvedValue(undefined)
  persistence = { settings: { load: async () => null, save: async () => undefined }, providers: { load: async () => [], save } }
  bindSettingsStorePersistence(persistence)
  useSettingsStore.setState({ providers: [provider('Initial')] })
})
afterEach(() => { releaseSettingsStorePersistence(persistence); useSettingsStore.setState({ providers: originalProviders, settings: originalSettings }) })

function createFixtureAdmission(providerId: string) {
  const getAvailability = jest.fn(async (_identity: { model: string }) => ({ scope: { scopeId: providerId, epoch: '1' }, availability: 'unknown' as const }))
  const runtime = createProviderChatResolutionRuntime({
    readProviders: async () => [(await useSettingsStore.getState().hydrateProviderKey(providerId))!],
    getAvailability, isOnline: async () => true, healthAllows: async () => true, loadHealthRecords: async () => ({}),
    configurationValid: value => !!value.apiKey,
    accessAllowed: (value, model, settings) => resolveProviderModelAliasAccess({ provider: value, model, settings }).allowed,
    resolveIdentity: (value, model, credentialSource) => ({ providerId: value.id, model: resolveProviderModelAlias(value, model),
      credentialSource, protocolAdapterId: 'openai-chat', endpointVariant: 'native' }),
    buildCandidates: buildProviderFallbackCandidates,
  })
  return { getAvailability, admit: (model: string, targetCredentialGroupId?: string) => runtime.resolvePreferred({ preferred: { providerId, model },
    targetCredentialGroupId, allowFallback: false, signal: new AbortController().signal }) }
}

it('preserves manual deployment settings on refresh and reload, and clears observations when the endpoint changes', async () => {
  let metadata: readonly AIProvider[] = []
  save.mockImplementation(async value => { metadata = JSON.parse(JSON.stringify(value)) })
  persistence.providers.load = async () => metadata
  const modelDeploymentOverrides: AIProvider['modelDeploymentOverrides'] = { schema: 'islemind.provider-model-deployments.v1',
    models: { custom: { contextWindow: 65536, maxOutputTokens: 2048, supportsTools: false } } }
  await useSettingsStore.getState().updateProvider('fixture', { models: ['custom'], modelDeploymentOverrides })
  const snapshot = useSettingsStore.getState().providers[0]
  await useSettingsStore.getState().updateProviderPatches([{ id: 'fixture', updates: { lastModelSyncStatus: 'ok',
    modelConfigs: [{ ...getModelConfig('custom', snapshot.type), contextWindow: 128000 }],
    modelDeploymentObservations: { schema: 'islemind.provider-model-observations.v1', models: { custom: { contextWindow: 32000, observedAt: 100 } } },
  } }])
  expect(getModelConfig('custom', snapshot.type, { ...useSettingsStore.getState().providers[0], apiKeySource: { kind: 'primary' } }).contextWindow).toBe(32000)
  await useSettingsStore.getState().flushProviderPersistence()
  await useSettingsStore.getState().load()
  const restored = useSettingsStore.getState().providers[0]
  expect(restored.modelDeploymentOverrides).toEqual(modelDeploymentOverrides)
  expect(getModelConfig('custom', restored.type, restored).supportsTools).toBe(false)
  await useSettingsStore.getState().updateProvider('fixture', { baseUrl: 'https://changed.invalid/v1' })
  const changed = useSettingsStore.getState().providers[0]
  expect(changed.modelDeploymentObservations).toBeUndefined()
  expect(changed.modelDeploymentOverrides).toEqual(modelDeploymentOverrides)
})

it('retains authoritative empty catalogs when settings are saved and reloaded after a discovery failure', async () => {
  let metadata: readonly AIProvider[] = []
  save.mockImplementation(async value => { metadata = JSON.parse(JSON.stringify(value)) })
  persistence.providers.load = async () => metadata
  await useSettingsStore.getState().updateProvider('fixture', { modelCatalogKnown: true, lastModelSyncStatus: 'bad', models: [],
    lastTestStatus: 'ok', lastTestModel: 'stale', enabledModels: ['stale'],
    credentialGroups: [{ id: 'empty', label: 'Empty', enabled: true, availableModels: [], modelCatalogKnown: true, lastModelSyncStatus: 'bad' }] })
  await useSettingsStore.getState().flushProviderPersistence()
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ modelCatalogKnown: true, lastModelSyncStatus: 'bad', models: [],
    credentialGroups: [{ modelCatalogKnown: true, availableModels: [], lastModelSyncStatus: 'bad' }] })
})

it('does not turn an authoritative legacy catalog into a manual exception after a failed refresh', async () => {
  const catalogId = 'legacy-catalog-fixture', manualId = 'legacy-manual-fixture'
  const stale = 'gpt-4o-mini', replacement = 'gpt-4o'
  let record: unknown = [
    { ...provider('Previously confirmed catalog'), id: catalogId, enabled: true, models: [stale],
      modelCatalogKnown: true, lastModelSyncStatus: 'bad', enabledModels: [stale, replacement] },
    { ...provider('Legacy manual entry'), id: manualId, enabled: true, models: [stale] },
  ]
  const records = createProviderMetadataPersistence({ read: async () => record, write: async value => { record = JSON.parse(JSON.stringify(value)) } })
  persistence.providers.load = async () => await records.load() ?? []
  save.mockImplementation(records.save)
  await providerCredentialStorage.setProviderCredential(catalogId, 'legacy-catalog-placeholder')
  await providerCredentialStorage.setProviderCredential(manualId, 'legacy-manual-placeholder')
  const store = useSettingsStore.getState()
  await store.load()
  const { admit, getAvailability } = createFixtureAdmission(catalogId)
  expect(await admit(stale)).toMatchObject({ kind: 'ready' })

  const readProviderConfiguration = (id: string) => useSettingsStore.getState().providers.find(item => item.id === id)
  const list = jest.fn(async () => [{ id: replacement, name: 'Replacement model', provider: 'openai' as const }])
  const activation = createProviderActivation({
    translate: key => key,
    synchronizeProviderCredentials: async value => ({ ok: true, code: 'ok', message: 'Offline fixture',
      data: await runCredentialGroupModelSync(value, { fetchModels: list }) }),
    testProviderModel: async () => { throw new Error('Do not send a test request for this refresh') },
    getAvailableModels: getProviderAvailableModels, getManualModels: getProviderManualModels,
    getPreferredModel: getProviderPreferredModel, isChatCompatibleModel: isProviderChatCompatibleModel,
    isModelAllowed: (value, model, settings) => resolveProviderModelAliasAccess({ provider: value, model, settings }).allowed,
  })
  const result = await activation.syncAndTestProvider(readProviderConfiguration(catalogId)!, {
    readProviderConfiguration,
    updateProvider: store.updateProvider,
    hydrateProviderKey: store.hydrateProviderKey,
    updateProviderCredentialGroupHealth: store.updateProviderCredentialGroupHealth,
  })
  expect(result).toMatchObject({ synced: true, syncedGroups: 1 })
  expect(list).toHaveBeenCalledTimes(1)
  await store.flushProviderPersistence()
  await store.load()

  getAvailability.mockClear()
  expect(await admit(stale)).toMatchObject({ kind: 'blocked', reason: 'model_unavailable' })
  expect(getAvailability).not.toHaveBeenCalledWith(expect.objectContaining({ model: stale }))
  expect(await admit(replacement)).toMatchObject({ kind: 'ready', selection: {
    provider: { apiKey: 'legacy-catalog-placeholder' }, constraint: { identity: { credentialSource: { kind: 'primary' } } },
  } })
  expect(await createFixtureAdmission(manualId).admit(stale)).toMatchObject({ kind: 'ready' })
  expect(readProviderConfiguration(catalogId)?.credentialGroups).toEqual([])
  expect(mockBeforeCredentialWrite).toHaveBeenCalledTimes(2)
  expect(getProviderSelectableModels(readProviderConfiguration(catalogId)!)).toEqual([replacement])
  expect(readProviderConfiguration(manualId)?.manualModels).toEqual([stale])
})

it.each([
  ['editor', 'same key'], ['editor', 'replacement'], ['single', 'same key'], ['single', 'replacement'],
  ['batch', 'same key'], ['batch', 'replacement'],
] as const)('keeps persisted catalog ownership tied to the actual key through %s after %s', async (path, edit) => {
  let metadata: readonly AIProvider[] = []
  save.mockImplementation(async value => { metadata = JSON.parse(JSON.stringify(value)) })
  persistence.providers.load = async () => metadata
  const originalKey = 'catalog-fixture-old', nextKey = edit === 'same key' ? originalKey : 'catalog-fixture-new'
  const catalogA = ['only-a', 'shared'], catalogB = ['only-b', 'shared']
  await useSettingsStore.getState().updateProvider('fixture', {
    manualModels: ['manual-model'], enabledModels: ['only-a', 'only-b', 'shared', 'manual-model'],
    models: ['only-a', 'only-b', 'shared'], lastModelSyncStatus: 'ok', modelCatalogKnown: true,
    credentialSelection: { strategy: 'balanced', preferredGroupId: 'key-a' },
    credentialGroups: [
      { id: 'key-a', label: 'A', apiKey: originalKey, enabled: true, availableModels: catalogA, lastModelSyncAt: 10, lastUsedAt: 20, failureCount: 1,
        lastModelSyncStatus: 'ok', modelCatalogKnown: true, lastModelSyncMessage: 'A: 2 models', lastModelSyncCode: 'ok' },
      { id: 'key-b', label: 'B', apiKey: 'catalog-fixture-other', enabled: true, availableModels: catalogB,
        lastModelSyncStatus: 'ok', modelCatalogKnown: true },
    ],
  })
  const previous = useSettingsStore.getState().providers[0]
  expect(getProviderSelectableModels(previous)).toEqual(['only-a', 'shared', 'only-b', 'manual-model'])
  const updates = { credentialGroups: previous.credentialGroups!.map(group =>
    group.id === 'key-a' ? { ...group, apiKey: nextKey, lastModelSyncAt: 15 } : group) }
  const store = useSettingsStore.getState()
  if (path === 'batch') await store.updateProviderPatches([{ id: 'fixture', updates }], { expectedProvider: previous })
  else await store.updateProvider('fixture', updates, { expectedProvider: previous, preserveCredentialHealth: path === 'editor' })
  await useSettingsStore.getState().flushProviderPersistence()
  await useSettingsStore.getState().load()

  const restored = useSettingsStore.getState().providers[0]
  const [edited, untouched] = restored.credentialGroups!
  const changed = edit === 'replacement'
  expect(edited.availableModels).toEqual(changed ? [] : catalogA)
  expect(hasCredentialModelCatalog(edited)).toBe(!changed)
  expect(edited.lastModelSyncAt).toBe(changed ? undefined : 15)
  expect(edited.lastUsedAt).toBe(changed ? undefined : 20)
  expect(edited.failureCount).toBe(changed ? 0 : 1)
  expect(edited.lastModelSyncMessage).toBe(changed ? undefined : 'A: 2 models')
  expect(edited.lastModelSyncCode).toBe(changed ? undefined : 'ok')
  expect(untouched.availableModels).toEqual(catalogB)
  expect(restored.modelAvailability!.find(item => item.modelId === 'shared')!.credentialGroupIds)
    .toEqual(changed ? ['key-b'] : ['key-a', 'key-b'])
  expect(restored.modelAvailability!.some(item => item.modelId === 'only-a')).toBe(!changed)
  expect(getProviderSelectableModels(restored)).toEqual(changed ? ['only-b', 'shared', 'manual-model'] : getProviderSelectableModels(previous))
  expect(summarizeProviderModelInventory(restored).remoteModels).toBe(changed ? 2 : 3)
  expect(restored.enabledModels).toEqual(previous.enabledModels)
  expect(restored.credentialSelection).toEqual(previous.credentialSelection)
  const hydrated = (await useSettingsStore.getState().hydrateProviderKey('fixture'))!
  expect(hydrated.credentialGroups![0].apiKey).toBe(nextKey)
  expect(chooseCredentialForModel(hydrated, 'shared').source).toEqual({ kind: 'group', groupId: changed ? 'key-b' : 'key-a' })
})

it.each([['editor', false], ['editor', true], ['single', true], ['batch', true]] as const)(
  'does not admit the old catalog model after a %s key replacement and reload, other unfetched key=%s', async (path, otherKey) => {
  let record: unknown = null
  const records = createProviderMetadataPersistence({ read: async () => record, write: async value => { record = JSON.parse(JSON.stringify(value)) } })
  persistence.providers.load = async () => await records.load() ?? []
  save.mockImplementation(records.save)
  const stale = 'gpt-4o-mini', firstUse = 'gpt-4o', manual = 'manual-model', alias = 'friendly-model'
  const store = useSettingsStore.getState()
  await store.updateProvider('fixture', { enabled: true, models: [stale], modelCatalogKnown: true, lastModelSyncStatus: 'ok',
    manualModels: [manual], modelAliases: [{ alias, model: 'alias-upstream' }], enabledModels: [stale, manual, alias, firstUse],
    credentialGroups: [{ id: 'key-a', label: 'A', enabled: true, apiKey: 'stale-catalog-original',
      availableModels: [stale], modelCatalogKnown: true, lastModelSyncStatus: 'ok' },
    ...(otherKey ? [{ id: 'key-b', label: 'B', enabled: true, apiKey: 'stale-catalog-other' }] : [])],
  })
  const { admit, getAvailability } = createFixtureAdmission('fixture')
  expect(await admit(stale)).toMatchObject({ kind: 'ready' })
  const replace = async (apiKey: string) => {
    const previous = useSettingsStore.getState().providers[0]
    const updates = { credentialGroups: previous.credentialGroups!.map(group => group.id === 'key-a' ? { ...group, apiKey } : group) }
    if (path === 'batch') await store.updateProviderPatches([{ id: 'fixture', updates }], { expectedProvider: previous })
    else await store.updateProvider('fixture', updates, { expectedProvider: previous, preserveCredentialHealth: path === 'editor' })
    await store.flushProviderPersistence()
    await store.load()
  }
  await replace('stale-catalog-replacement')
  getAvailability.mockClear()
  expect(await admit(stale)).toMatchObject({ kind: 'blocked' })
  expect(await admit(stale, 'key-a')).toMatchObject({ kind: 'blocked' })
  expect(getAvailability.mock.calls.some(([identity]) => identity.model === stale)).toBe(false)
  for (const model of [manual, alias, firstUse]) {
    expect(await admit(model, 'key-a')).toMatchObject({ kind: 'ready', selection: { provider: { apiKey: 'stale-catalog-replacement' } } })
  }

  const refresh = async (fetchModels: Parameters<typeof runCredentialGroupModelSync>[1]['fetchModels']) => {
    const hydrated = (await store.hydrateProviderKey('fixture'))!
    const refreshed = await runCredentialGroupModelSync(hydrated, { fetchModels, delay: async () => undefined })
    await store.updateProvider('fixture', { ...refreshed, apiKey: undefined, apiKeySource: undefined,
      credentialGroups: refreshed.credentialGroups!.map(group => ({ ...group, apiKey: undefined })) })
    await store.flushProviderPersistence()
    await store.load()
  }
  await refresh(async () => { throw new Error('Offline synthetic refresh failure') })
  expect(await admit(stale)).toMatchObject({ kind: 'blocked' })
  expect(hasCredentialModelCatalog(useSettingsStore.getState().providers[0].credentialGroups![0])).toBe(false)
  await replace('stale-catalog-replacement-again')
  expect(await admit(stale)).toMatchObject({ kind: 'blocked' })
  await refresh(async (_value, group) => {
    if (group.id === 'key-b') throw new Error('Other key is still unfetched')
    return []
  })
  expect(hasCredentialModelCatalog(useSettingsStore.getState().providers[0].credentialGroups![0])).toBe(true)
  expect(chooseCredentialForModel((await store.hydrateProviderKey('fixture'))!, stale).source.kind).toBe('none')
  expect(await admit(stale)).toMatchObject({ kind: 'blocked' })
  await refresh(async (_value, group) => group.id === 'key-a' ? [{ id: stale, name: stale, provider: 'openai' }] : [])
  expect(await admit(stale)).toMatchObject({ kind: 'ready', selection: { provider: { apiKey: 'stale-catalog-replacement-again' } } })
})

it('preserves imported key replacement history through saving, reload, and explicit chat admission', async () => {
  let record: unknown = null
  const records = createProviderMetadataPersistence({ read: async () => record, write: async value => { record = JSON.parse(JSON.stringify(value)) } })
  persistence.providers.load = async () => await records.load() ?? []
  save.mockImplementation(records.save)
  const stale = 'gpt-4o-mini', previouslyRemoved = 'o3-mini', firstUse = 'gpt-4o'
  const imported = parseProviderImportText(JSON.stringify({ name: 'Imported replacement fixture', baseUrl: 'http://127.0.0.1:18741/v1',
    wireProtocol: 'openai-compatible', models: [], manualModels: [], enabledModels: [stale, previouslyRemoved, firstUse],
    invalidatedCatalogModels: [previouslyRemoved],
    credentialGroups: [{ id: 'old-group-id', label: 'Replacement', apiKey: 'synthetic-import-replacement', enabled: true,
      availableModels: [], modelCatalogKnown: false, invalidatedCatalogModels: [` ${stale} `, stale, 'GPT-4O-MINI'] }],
  })).providers
  expect(imported).toHaveLength(1)
  const id = imported[0].id
  const store = useSettingsStore.getState()
  await store.addProviders(imported, { selectDefaultIfEmpty: false })
  await store.updateProvider(id, { enabled: true })
  await store.flushProviderPersistence()
  await store.load()
  const restored = useSettingsStore.getState().providers.find(item => item.id === id)!
  const { admit, getAvailability } = createFixtureAdmission(id)
  expect(await admit(stale)).toMatchObject({ kind: 'blocked' })
  expect(await admit(previouslyRemoved)).toMatchObject({ kind: 'blocked' })
  expect(getAvailability).not.toHaveBeenCalled()
  expect(restored).toMatchObject({ enabledModels: [stale, previouslyRemoved, firstUse], invalidatedCatalogModels: [previouslyRemoved], credentialGroups: [{
    apiKey: '', availableModels: [], modelCatalogKnown: false, invalidatedCatalogModels: [stale, 'GPT-4O-MINI'],
  }] })
  expect(await admit(firstUse)).toMatchObject({ kind: 'ready', selection: { provider: { apiKey: 'synthetic-import-replacement' } } })
})

it.each([
  ['single', 'same save'], ['single', 'separate saves'], ['single', 'after replacement'], ['batch', 'separate saves'],
] as const)('retains deleted catalog history through %s updates (%s)', async (path, sequence) => {
  let record: unknown = null
  const records = createProviderMetadataPersistence({ read: async () => record, write: async value => { record = JSON.parse(JSON.stringify(value)) } })
  persistence.providers.load = async () => await records.load() ?? []
  save.mockImplementation(records.save)
  const store = useSettingsStore.getState(), id = 'fixture'
  const relisted = 'gpt-4o-mini', notRelisted = 'gpt-4o', firstUse = 'o3-mini', manual = 'manual-fixture', alias = 'friendly-fixture'
  await store.updateProvider(id, { enabled: true, models: [relisted, notRelisted], manualModels: [manual],
    modelCatalogKnown: true, lastModelSyncStatus: 'ok', enabledModels: [relisted, notRelisted, firstUse, manual, alias],
    modelAliases: [{ alias, model: 'alias-fixture' }], credentialGroups: [{ id: 'removed', label: 'Former owner', apiKey: 'offline-catalog-old',
      enabled: true, availableModels: [relisted, notRelisted], modelCatalogKnown: true, lastModelSyncStatus: 'ok' }] })
  await store.addProviders([{ ...provider('Independent connection'), id: 'independent', enabled: true, manualModels: [],
    credentialGroups: [{ id: 'removed', label: 'Same label, unrelated connection', apiKey: 'offline-independent', enabled: true }] }],
  { selectDefaultIfEmpty: false })
  const { admit, getAvailability } = createFixtureAdmission(id)
  expect(await admit(relisted)).toMatchObject({ kind: 'ready' })
  const read = () => useSettingsStore.getState().providers.find(item => item.id === id)!
  const settle = async () => { await store.flushProviderPersistence(); await store.load() }
  const edit = async (credentialGroups: NonNullable<AIProvider['credentialGroups']>) => {
    const previous = read()
    const updates = { ...previous, credentialGroups }
    if (path === 'batch') await store.updateProviderPatches([{ id, updates }, { id: 'independent', updates: { name: 'Independent edited' } }])
    else await store.updateProvider(id, updates, { expectedProvider: previous, preserveCredentialHealth: true })
    await settle()
  }
  if (sequence === 'after replacement') {
    await edit([{ ...read().credentialGroups![0], apiKey: 'offline-catalog-replaced' }])
    expect(await admit(relisted)).toMatchObject({ kind: 'blocked' })
    expect(read().credentialGroups![0].invalidatedCatalogModels).toEqual([relisted, notRelisted])
  }
  if (sequence !== 'same save') {
    await edit([])
    expect(read()).toMatchObject({ models: [], credentialGroups: [], invalidatedCatalogModels: [relisted, notRelisted] })
    expect(await admit(relisted)).toMatchObject({ kind: 'blocked' })
  }
  await edit([{ id: 'new', label: 'New key', apiKey: 'offline-catalog-new', enabled: true },
    { id: 'other', label: 'Other key', apiKey: 'offline-catalog-other', enabled: true }])
  expect(read()).toMatchObject({ models: [], invalidatedCatalogModels: [relisted, notRelisted],
    credentialGroups: [{ availableModels: [], modelCatalogKnown: false }, { availableModels: [], modelCatalogKnown: false }] })
  expect(getProviderSelectableModels(read())).not.toContain(relisted)
  getAvailability.mockClear()
  expect(await admit(relisted)).toMatchObject({ kind: 'blocked' })
  expect(await admit(notRelisted, 'new')).toMatchObject({ kind: 'blocked' })
  expect(getAvailability.mock.calls.some(([identity]) => [relisted, notRelisted].includes(identity.model))).toBe(false)
  expect(await createFixtureAdmission('independent').admit(relisted)).toMatchObject({ kind: 'ready' })
  for (const model of [firstUse, manual, alias]) expect(await admit(model, 'new')).toMatchObject({ kind: 'ready' })

  const hydrated = (await store.hydrateProviderKey(id))!
  expect(chooseCredentialForModel({ ...hydrated, manualModels: [relisted] }, relisted).source.kind).toBe('group')
  expect(chooseCredentialForModel({ ...hydrated, modelAliases: [{ alias, model: relisted }] }, alias).source.kind).toBe('group')
  const refreshed = await runCredentialGroupModelSync(hydrated, { delay: async () => undefined, fetchModels: async (_value, group) => {
    if (group.id === 'other') throw new Error('offline synthetic catalog failure')
    return [{ id: relisted, name: relisted, provider: 'openai' }]
  } })
  await store.updateProvider(id, { ...refreshed, apiKey: undefined, apiKeySource: undefined,
    credentialGroups: refreshed.credentialGroups!.map(group => ({ ...group, apiKey: undefined })) })
  await settle()
  expect(getProviderSelectableModels(read())).toEqual(expect.arrayContaining([relisted, manual, alias]))
  expect(getProviderSelectableModels(read())).not.toContain(notRelisted)
  getAvailability.mockClear()
  expect(await admit(notRelisted)).toMatchObject({ kind: 'blocked' })
  expect(await admit(relisted, 'other')).toMatchObject({ kind: 'blocked' })
  expect(await admit(relisted)).toMatchObject({ kind: 'ready', selection: { provider: { apiKeySource: { kind: 'group', groupId: 'new' } } } })
  expect(getAvailability.mock.calls.some(([identity]) => identity.model === notRelisted)).toBe(false)
})

it.each(['single', 'batch'] as const)('drops deployment feedback on a same-ID key replacement through the %s update path', async path => {
  await providerCredentialStorage.setCredentialGroupCredential('fixture', 'key-a', 'fixture-old')
  await useSettingsStore.getState().updateProvider('fixture', {
    credentialGroups: [{ id: 'key-a', label: 'A', enabled: true }],
  })
  const observation: AIProvider['modelDeploymentObservations'] = { schema: 'islemind.provider-model-observations.v1',
    models: { custom: { contextWindow: 8192, observedAt: 100, credentialGroupId: 'key-a' } } }
  await useSettingsStore.getState().updateProviderPatches([{ id: 'fixture', updates: { modelDeploymentObservations: observation } }])
  const updates = { credentialGroups: [{ id: 'key-a', label: 'A', enabled: true, apiKey: 'fixture-old' }] }
  const apply = async () => path === 'single' ? useSettingsStore.getState().updateProvider('fixture', updates, { preserveCredentialHealth: true })
    : useSettingsStore.getState().updateProviderPatches([{ id: 'fixture', updates }])
  await apply()
  expect(useSettingsStore.getState().providers[0].modelDeploymentObservations).toEqual({ schema: 'islemind.provider-model-observations.v2', models: { custom: [observation.models.custom] } })
  updates.credentialGroups[0].apiKey = 'fixture-replaced'
  await apply()
  expect(useSettingsStore.getState().providers[0].modelDeploymentObservations).toBeUndefined()
})

it.each(['single', 'batch'] as const)('restores the original key and catalog when a %s save is cancelled during the secure write', async path => {
  const fixtureId = 'cancelled-key-fixture'
  await useSettingsStore.getState().addProvider({ ...provider('Cancelled save fixture'), id: fixtureId,
    models: ['old-model'], manualModels: [], lastModelSyncStatus: 'ok', credentialGroups: [{
      id: 'key-a', label: 'A', apiKey: 'cancelled-fixture-old', enabled: true, availableModels: ['old-model'], lastModelSyncStatus: 'ok',
    }],
  })
  const store = useSettingsStore.getState()
  await store.flushProviderPersistence()
  save.mockClear()
  const previous = store.providers.find(item => item.id === fixtureId)!
  let entered!: () => void
  let release!: () => void
  const writing = new Promise<void>(resolve => { entered = resolve })
  const paused = new Promise<void>(resolve => { release = resolve })
  mockBeforeCredentialWrite.mockImplementationOnce(async () => { entered(); await paused })
  const controller = new AbortController()
  const reason = new Error('cancel while replacing a key')
  const updates = { credentialGroups: [{ ...previous.credentialGroups![0], apiKey: 'cancelled-fixture-replacement' }] }
  const options = { signal: controller.signal, expectedProvider: previous }
  const pending = path === 'single' ? store.updateProvider(fixtureId, updates, { ...options, preserveCredentialHealth: true })
    : store.updateProviderPatches([{ id: fixtureId, updates }], options)
  const rejected = expect(pending).rejects.toBe(reason)
  await writing
  controller.abort(reason)
  release()
  await rejected
  await store.flushProviderPersistence()
  expect(await providerCredentialStorage.getCredentialGroupCredential(fixtureId, 'key-a')).toBe('cancelled-fixture-old')
  expect(useSettingsStore.getState().providers.find(item => item.id === fixtureId)).toEqual(previous)
  // The interrupted transaction staged a disabled catalog before writing the
  // key, then restored the identical metadata after restoring the old key.
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.lastCall![0]).toEqual(useSettingsStore.getState().providers)
})

it.each(['retry', 'failed retry', 'edit', 'reorder during retry', 'reload', 'reset', 'rotation', 'rollback failure'] as const)(
  'handles %s when the catalog restore write fails', async action => {
  const id = `catalog-restore-${action.replaceAll(' ', '-')}`
  const old = 'synthetic-original'
  const replacement = 'synthetic-replacement'
  let saved: readonly AIProvider[] = []
  const write = async (providers: readonly AIProvider[]) => { saved = JSON.parse(JSON.stringify(providers)) }
  save.mockImplementation(write)
  persistence.providers.load = async () => saved
  const store = useSettingsStore.getState()
  await store.addProvider({ ...provider('Catalog restore retry'), id, enabled: true, models: ['old-model'], manualModels: [], credentialGroups: [{
    id: 'key-a', label: 'A', apiKey: old, enabled: true, availableModels: ['old-model'], modelCatalogKnown: true,
  }] })
  await store.flushProviderPersistence()
  const live = () => useSettingsStore.getState().providers.find(item => item.id === id)!
  const durable = () => saved.find(item => item.id === id)!
  const original = live()
  const cancel = new AbortController()
  const cancellation = new Error('Cancelled during the secure write')
  const writeFailure = new Error('Restoring catalog metadata failed')
  if (action === 'rollback failure') {
    save.mockImplementationOnce(write).mockImplementationOnce(async providers => { await write(providers); throw writeFailure })
      .mockRejectedValueOnce(writeFailure)
    mockBeforeCredentialWrite.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Secure rollback failed'))
  } else {
    mockBeforeCredentialWrite.mockImplementationOnce(async () => {
      save.mockRejectedValueOnce(writeFailure)
      cancel.abort(cancellation)
    })
  }
  const rotate = store.updateProvider(id, { credentialGroups: [{ ...original.credentialGroups![0], apiKey: replacement }] }, {
    signal: cancel.signal, expectedProvider: original,
  })
  const readKey = () => providerCredentialStorage.getCredentialGroupCredential(id, 'key-a')
  if (action === 'rollback failure') {
    await expect(rotate).rejects.toMatchObject({ code: 'rollback_failed' })
    expect(await readKey()).toBe(replacement)
    expect(durable().credentialGroups![0].enabled).toBe(true)
    save.mockRejectedValueOnce(writeFailure)
    await expect(store.load()).rejects.toBe(writeFailure)
    expect(live().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
    await store.flushProviderPersistence()
    await store.load()
    expect(live().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
    expect(durable().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
    return
  }

  await expect(rotate).rejects.toBe(cancellation)
  expect(await readKey()).toBe(old)
  expect(live().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
  expect(durable().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })

  if (action === 'failed retry') {
    save.mockRejectedValueOnce(writeFailure)
    await expect(store.flushProviderPersistence()).rejects.toBe(writeFailure)
    expect(live().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
  }
  if (action === 'edit') await store.updateProvider(id, { name: 'New edit' })
  if (action === 'reload') await store.load()
  if (action === 'reset') await store.clearProviderRecords(async () => { saved = [] })
  if (action === 'rotation') await store.setProviderCredentialGroupKey(id, 'key-a', replacement)
  if (action === 'reorder during retry') {
    let started!: () => void
    let release!: () => void
    const writing = new Promise<void>(resolve => { started = resolve })
    const paused = new Promise<void>(resolve => { release = resolve })
    save.mockImplementationOnce(async providers => { started(); await paused; await write(providers) })
    const retry = store.flushProviderPersistence()
    await Promise.race([writing, retry.then(() => { throw new Error('Retry completed without writing') })])
    try { store.reorderProviders(['fixture', id]) } finally { release() }
    await retry
    expect(saved[0].id).toBe('fixture')
  }
  await store.flushProviderPersistence()
  if (action === 'reset') {
    expect(live()).toBeUndefined()
    expect(durable()).toBeUndefined()
    return
  }
  if (action === 'edit' || action === 'reorder during retry' || action === 'reload' || action === 'rotation') {
    expect(live().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
    expect(durable().credentialGroups![0]).toMatchObject({ enabled: false, availableModels: [] })
    if (action === 'edit') expect(durable().name).toBe('New edit')
    if (action === 'rotation') expect(await readKey()).toBe(replacement)
    return
  }
  expect(live()).toEqual(original)
  expect(durable()).toEqual(JSON.parse(JSON.stringify(original)))
  await store.load()
  expect(live().credentialGroups![0]).toMatchObject({ enabled: true, availableModels: ['old-model'] })
})

it.each(['single', 'batch'] as const)('restores the catalog and key across reload when %s rotation cannot persist', async path => {
  let saved: unknown = null
  let entered!: () => void
  let release!: () => void
  const writing = new Promise<void>(resolve => { entered = resolve })
  const paused = new Promise<void>(resolve => { release = resolve })
  let retryEntered!: () => void
  let retryRelease!: () => void
  const writingRetry = new Promise<void>(resolve => { retryEntered = resolve })
  const pausedRetry = new Promise<void>(resolve => { retryRelease = resolve })
  const id = `rotation-write-failure-${path}`, otherId = `${id}-other`
  const stale = 'gpt-4o-mini', shared = 'gpt-4o'
  const old = 'synthetic-durable-old', replacement = 'synthetic-durable-replacement', other = 'synthetic-durable-other'
  const failure = new Error('Injected provider metadata failure')
  let failOnce = true
  const records = createProviderMetadataPersistence({ read: async () => saved, async write(providers) {
    const pending = providers.find(item => item.id === id)
    if (pending?.name === 'Renamed after rotation' && failOnce) {
      failOnce = false
      entered()
      await paused
      // Also cover the storage adapter reporting failure after taking effect.
      if (path === 'batch') saved = JSON.parse(JSON.stringify(providers))
      throw failure
    }
    if (pending?.name === 'Renamed after rotation' && !pending.credentialGroups![0].availableModels?.length) {
      retryEntered()
      await pausedRetry
    }
    saved = JSON.parse(JSON.stringify(providers))
  } })
  persistence.providers.load = async () => await records.load() ?? []
  save.mockImplementation(records.save)
  const store = useSettingsStore.getState()
  await store.addProviders([{ ...provider('Before rotation'), id, enabled: true, models: [stale, shared], manualModels: [],
    modelCatalogKnown: true, lastModelSyncStatus: 'ok', enabledModels: [stale, shared],
    modelDeploymentObservations: { schema: 'islemind.provider-model-observations.v2', models: { [shared]: [
      { credentialGroupId: 'A', contextWindow: 2000, observedAt: 11 },
      { credentialGroupId: 'B', maxOutputTokens: 1024, observedAt: 12 },
    ] } },
    credentialSelection: { strategy: 'balanced', preferredGroupId: 'A' }, credentialGroups: [
      { id: 'A', label: 'A', apiKey: old, enabled: true, availableModels: [stale, shared], modelCatalogKnown: true },
      { id: 'B', label: 'B', apiKey: other, enabled: true, availableModels: [shared], modelCatalogKnown: true },
    ] }, { ...provider('Independent connection'), id: otherId }])
  await store.flushProviderPersistence()
  await store.load()
  await store.flushProviderPersistence()
  const read = () => useSettingsStore.getState().providers.find(value => value.id === id)!
  const previous = read()
  const apply = (signal?: AbortSignal) => {
    const expected = read()
    const updates = { name: 'Renamed after rotation', credentialGroups: expected.credentialGroups!.map(group =>
      group.id === 'A' ? { ...group, apiKey: replacement } : group) }
    return path === 'single' ? store.updateProvider(id, updates, { signal, expectedProvider: expected, preserveCredentialHealth: true })
      : store.updateProviderPatches([{ id, updates }, { id: otherId, updates: { name: 'Batch edit' } }], { signal, expectedProviders: [expected], persist: 'deferred' })
  }

  const pending = apply()
  await Promise.race([writing, pending.then(() => { throw new Error('Rotation completed before the failure injection') })])
  try {
    const staged = (await records.load())!.find(value => value.id === id)!
    expect(staged.credentialGroups![0]).toMatchObject({ apiKey: '', enabled: false, availableModels: [], invalidatedCatalogModels: [stale, shared] })
    expect(staged.credentialGroups![1]).toMatchObject({ enabled: true, availableModels: [shared] })
    expect(readModelDeploymentObservation(staged, shared, 'A')).toBeUndefined()
    expect(readModelDeploymentObservation(staged, shared, 'B')?.maxOutputTokens).toBe(1024)
    expect(read()).toEqual(previous)
    store.reorderProviders([otherId, id])
  } finally { release() }
  await expect(pending).rejects.toBe(failure)
  await store.flushProviderPersistence()

  useSettingsStore.setState({ providers: originalProviders, settings: originalSettings })
  await store.load()
  expect(useSettingsStore.getState().providers.map(value => value.id).slice(0, 2)).toEqual([otherId, id])
  expect(useSettingsStore.getState().providers[0].name).toBe('Independent connection')
  expect(read()).toEqual(previous)
  expect(readModelDeploymentObservation(read(), shared, 'A')?.contextWindow).toBe(2000)
  expect(readModelDeploymentObservation(read(), shared, 'B')?.maxOutputTokens).toBe(1024)
  const { admit } = createFixtureAdmission(id)
  expect(await admit(stale)).toMatchObject({ kind: 'ready', selection: { provider: { apiKey: old } } })

  const controller = new AbortController()
  const retry = apply(controller.signal)
  await Promise.race([writingRetry, retry.then(() => { throw new Error('Rotation completed before the late cancellation') })])
  controller.abort(new Error('Cancelled after durable commit was admitted'))
  retryRelease()
  await retry
  await store.flushProviderPersistence()
  useSettingsStore.setState({ providers: originalProviders, settings: originalSettings })
  await store.load()
  expect(useSettingsStore.getState().providers[0].id).toBe(otherId)
  expect(read().name).toBe('Renamed after rotation')
  expect((await store.hydrateProviderKey(id))!.credentialGroups![0].apiKey).toBe(replacement)
  expect(await admit(stale)).toMatchObject({ kind: 'blocked' })
  expect(await admit(shared)).toMatchObject({ kind: 'ready', selection: { provider: { apiKey: other } } })
  expect(readModelDeploymentObservation(read(), shared, 'A')).toBeUndefined()
  expect(readModelDeploymentObservation(read(), shared, 'B')?.maxOutputTokens).toBe(1024)
  expect(JSON.stringify(saved)).not.toContain(replacement)
})

it('rechecks the feedback scope inside the queued metadata mutation', async () => {
  const checkCurrent = jest.fn(() => { throw new Error('Scope changed') })
  await expect(useSettingsStore.getState().updateProviderPatches([{ id: 'fixture', updates: {
    modelDeploymentObservations: { schema: 'islemind.provider-model-observations.v1', models: { custom: { contextWindow: 8192, observedAt: 1 } } },
  } }], { checkCurrent })).rejects.toThrow('Scope changed')
  expect(useSettingsStore.getState().providers[0].modelDeploymentObservations).toBeUndefined()
})

it('saves and reloads a complete large catalog with selected tail models, aliases and key ownership', async () => {
  const models = Array.from({ length: 1200 }, (_, i) => `catalog-${i}`)
  let metadata: readonly AIProvider[] = []
  save.mockImplementation(async value => { metadata = JSON.parse(JSON.stringify(value)) })
  persistence.providers.load = async () => metadata
  await useSettingsStore.getState().updateProvider('fixture', {
    models, manualModels: [], lastModelSyncStatus: 'ok', enabledModels: ['tail-alias'],
    modelAliases: [{ alias: 'tail-alias', model: models[1199] }],
    modelConfigs: models.map(id => ({ ...getModelConfig(id, 'openai-compatible'), contextWindow: 196608 })),
    credentialGroups: [
      { id: 'a', label: 'A', enabled: true, availableModels: models, lastModelSyncStatus: 'ok' },
      { id: 'b', label: 'B', enabled: true, availableModels: [models[1199]], lastModelSyncStatus: 'ok' },
    ],
  })
  await useSettingsStore.getState().flushProviderPersistence()
  const verify = (value: AIProvider) => {
    expect(value.models).toHaveLength(1200)
    expect(value.enabledModels).toEqual(['tail-alias'])
    expect(value.credentialGroups![0].availableModels).toHaveLength(1200)
    expect(value.modelAvailability!.find(item => item.modelId === models[1199])!.credentialGroupIds).toEqual(['a', 'b'])
    expect(value.modelConfigs!.find(config => config.id === models[1199])!.contextWindow).toBe(196608)
  }
  verify(metadata[0])
  await useSettingsStore.getState().load()
  verify(useSettingsStore.getState().providers[0])
  expect(useSettingsStore.getState().compactProviderStorage()).toBe(false)
  verify(useSettingsStore.getState().providers[0])
})

it('retries a failed metadata write through the existing queue', async () => {
  save.mockRejectedValueOnce(new Error('disk full'))
  useSettingsStore.getState().reorderProviders(['fixture'])
  await expect(useSettingsStore.getState().flushProviderPersistence()).rejects.toThrow('disk full')
  await useSettingsStore.getState().flushProviderPersistence()
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1][0][0].name).toBe('Initial')
})

it('does not resurrect an older failed snapshot after a newer write', async () => {
  let reject!: (error: Error) => void
  save.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
  useSettingsStore.getState().reorderProviders(['fixture'])
  await Promise.resolve()
  useSettingsStore.setState({ providers: [provider('Newer')] })
  useSettingsStore.getState().reorderProviders(['fixture'])
  reject(new Error('old write failed'))
  await useSettingsStore.getState().flushProviderPersistence()
  await useSettingsStore.getState().flushProviderPersistence()
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1][0][0].name).toBe('Newer')
})

it('retries current state when a reload supersedes the failed snapshot', async () => {
  save.mockRejectedValueOnce(new Error('disk full'))
  useSettingsStore.getState().reorderProviders(['fixture'])
  await expect(useSettingsStore.getState().flushProviderPersistence()).rejects.toThrow('disk full')
  useSettingsStore.setState({ providers: [provider('Reloaded')] })
  await useSettingsStore.getState().flushProviderPersistence()
  expect(save.mock.calls[1][0][0].name).toBe('Reloaded')
})

it.each([0, undefined])('retains saved providers, credentials and explicit preferences when loading catalog version %s', async (providerCatalogVersion) => {
  const existing: AIProvider = {
    ...provider('Saved provider'), presetId: 'custom-endpoint', baseUrl: 'https://example.invalid/v1',
    models: ['qa-manual'], manualModels: ['qa-manual'], modelAliases: [{ alias: 'My model', model: 'qa-manual' }],
    enabledModels: ['My model'],
    credentialGroups: [{ id: 'saved-group', label: 'Saved group', enabled: false, availableModels: ['qa-group-model'] }],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'saved-group' },
  }
  let savedProviders: readonly AIProvider[] = [existing]
  let savedSettings: Partial<Settings> = {
    providerCatalogVersion, defaultProvider: 'fixture', theme: 'dark', themeId: 'monet',
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: 'fixture', model: 'My model' },
    hapticsEnabled: false, memoryEnabled: false, mcpEnabled: false, webSearchEnabled: false, searchProvider: 'off',
  }
  persistence.settings.load = async () => savedSettings
  persistence.settings.save = async value => { savedSettings = value }
  persistence.providers.load = async () => savedProviders
  save.mockImplementation(async value => { savedProviders = value })
  await providerCredentialStorage.setProviderCredential('fixture', 'qa-primary-placeholder')
  await providerCredentialStorage.setCredentialGroupCredential('fixture', 'saved-group', 'qa-group-placeholder')

  for (let load = 0; load < 2; load += 1) {
    await useSettingsStore.getState().load()
    await flushPersistedSettings()
    await useSettingsStore.getState().flushProviderPersistence()
    expect(await providerCredentialStorage.getProviderCredential('fixture')).toBe('qa-primary-placeholder')
    expect(await providerCredentialStorage.getCredentialGroupCredential('fixture', 'saved-group')).toBe('qa-group-placeholder')
    expect(useSettingsStore.getState().providers).toEqual([expect.objectContaining({
      id: 'fixture', name: 'Saved provider', enabled: false, models: ['qa-manual'],
      modelAliases: [{ alias: 'My model', model: 'qa-manual' }],
      enabledModels: ['My model'],
      credentialGroups: [expect.objectContaining({ id: 'saved-group', enabled: false, availableModels: ['qa-group-model'] })],
      credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'saved-group' },
    })])
    expect(useSettingsStore.getState().settings).toMatchObject({
      defaultProvider: 'fixture', theme: 'dark', themeId: 'monet',
      lastPreferredModel: { providerId: 'fixture', model: 'My model' },
      hapticsEnabled: false, memoryEnabled: false, mcpEnabled: false, webSearchEnabled: false, searchProvider: 'off',
    })
    expect(savedProviders.map(item => item.id)).toEqual(['fixture'])
  }
})

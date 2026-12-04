import { parseProviderImportText } from './providerRegistry'
import { createProviderMetadataPersistence } from '@/modules/providers'

const pausedKey = 'synthetic-import-state-paused'
const preferredKey = 'synthetic-import-state-preferred'
const unknownKey = 'synthetic-import-state-unknown'

function connection(extra: Record<string, unknown> = {}) {
  return {
    name: 'Import state fixture',
    baseUrl: 'http://127.0.0.1:18741/v1',
    wireProtocol: 'anthropic-compatible',
    apiKey: pausedKey,
    models: ['Model', 'model', 'manual'],
    enabledModels: [],
    manualModels: ['manual'],
    modelCatalogKnown: true,
    credentialGroups: [
      { id: 'paused', label: 'Paused owner', apiKey: pausedKey, enabled: false,
        availableModels: ['Model'], modelCatalogKnown: true },
      { id: 'preferred', label: 'Empty owner', apiKey: preferredKey, enabled: true,
        availableModels: [], modelCatalogKnown: true },
      { id: 'unknown', label: 'Cached owner', apiKey: unknownKey, enabled: true,
        models: ['model'], modelCatalogKnown: false },
    ],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'preferred' },
    ...extra,
  }
}

test('imports key status, exact catalogs, model selection and preference from a structured connection', () => {
  const result = parseProviderImportText(JSON.stringify(connection()))
  expect(result.sourceType).toBe('json')
  expect(result.providers).toHaveLength(1)
  const provider = result.providers[0]
  expect(provider).toMatchObject({
    models: ['Model', 'model', 'manual'], enabledModels: [], manualModels: ['manual'],
    modelCatalogKnown: true, wireProtocol: 'anthropic-compatible', enabled: false,
  })
  expect(provider.credentialGroups).toHaveLength(3)
  expect(provider.credentialGroups).toEqual([
    expect.objectContaining({ label: 'Paused owner', apiKey: pausedKey, enabled: false,
      availableModels: ['Model'], modelCatalogKnown: true }),
    expect.objectContaining({ label: 'Empty owner', apiKey: preferredKey, enabled: true,
      availableModels: [], modelCatalogKnown: true }),
    expect.objectContaining({ label: 'Cached owner', apiKey: unknownKey, enabled: true,
      availableModels: ['model'], modelCatalogKnown: false }),
  ])
  expect(provider.credentialSelection).toEqual({
    strategy: 'least-recently-used', preferredGroupId: provider.credentialGroups![1].id,
  })
})

test('keeps an explicitly unknown catalog even when cached models and a prior successful sync are present', () => {
  const result = parseProviderImportText(JSON.stringify({ providers: [
    connection({ modelCatalogKnown: false, lastModelSyncStatus: 'ok' }),
  ] }))
  expect(result.providers).toHaveLength(1)
  expect(result.providers[0].modelCatalogKnown).toBe(false)
  expect(result.providers[0].credentialGroups!.find(group => group.apiKey === unknownKey))
    .toMatchObject({ availableModels: ['model'], modelCatalogKnown: false })
})

test('keeps the tail of a large imported invalidation list on its own key', () => {
  const invalidatedCatalogModels = Array.from({ length: 16_384 }, (_, index) => `former-model-${index}`)
  const result = parseProviderImportText(JSON.stringify(connection({
    credentialGroups: [
      { apiKey: pausedKey, availableModels: ['Model'] },
      { apiKey: unknownKey, availableModels: [], invalidatedCatalogModels },
    ],
  })))
  expect(result.providers).toHaveLength(1)
  const [untouched, replaced] = result.providers[0].credentialGroups!
  expect(untouched.invalidatedCatalogModels).toBeUndefined()
  expect(replaced.invalidatedCatalogModels).toHaveLength(invalidatedCatalogModels.length)
  expect(replaced.invalidatedCatalogModels?.at(-1)).toBe(invalidatedCatalogModels.at(-1))
  expect(replaced.availableModels).toEqual([])
})

test('imports deleted-key history at the connection without creating group ownership', () => {
  const removed = connection({ models: [], credentialGroups: [], apiKey: undefined, modelCatalogKnown: false,
    invalidatedCatalogModels: [' formerly-listed ', 'formerly-listed', 'Formerly-Listed'] })
  const unrelated = { ...connection(), name: 'Unrelated import fixture' }
  const result = parseProviderImportText(JSON.stringify([removed, unrelated]))
  expect(result.providers).toHaveLength(2)
  expect(result.providers[0]).toMatchObject({ models: [], credentialGroups: [], invalidatedCatalogModels: ['formerly-listed', 'Formerly-Listed'] })
  expect(result.providers[1].invalidatedCatalogModels).toBeUndefined()
  const malformed = parseProviderImportText(JSON.stringify({ ...removed, invalidatedCatalogModels: 'formerly-listed' }))
  expect(malformed.providers).toHaveLength(0)
  expect(malformed.warnings.length).toBeGreaterThan(0)
})

test.each([
  ['scalar', () => 'former-model'],
  ['non-string member', () => ['former-model', 42]],
  ['blank model', () => ['  ']],
  ['control character', () => ['model\nother']],
  ['overlong model', () => ['m'.repeat(1025)]],
  ['too many entries', () => Array.from({ length: 16_385 }, () => 'former-model')],
])('rejects an import with a %s in its invalidated catalog instead of discarding the field', (_kind, invalidated) => {
  const result = parseProviderImportText(JSON.stringify(connection({
    credentialGroups: [{ apiKey: unknownKey, invalidatedCatalogModels: invalidated() }],
  })))
  expect(result.providers).toHaveLength(0)
  expect(result.warnings.length).toBeGreaterThan(0)
})

test('uses structured key groups without activating a leftover legacy primary key', () => {
  const result = parseProviderImportText(JSON.stringify(connection({
    apiKey: 'synthetic-legacy-import-leftover',
  })))
  expect(result.providers).toHaveLength(1)
  expect(result.providers[0].credentialGroups).toHaveLength(3)
  expect(result.providers[0].credentialGroups!.map(group => group.apiKey))
    .toEqual([pausedKey, preferredKey, unknownKey])
})

test('keeps the selection strategy and clears a preference whose source group no longer exists', () => {
  const result = parseProviderImportText(JSON.stringify(connection({
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'deleted' },
  })))
  expect(result.providers).toHaveLength(1)
  expect(result.providers[0].credentialSelection).toEqual({
    strategy: 'least-recently-used', preferredGroupId: undefined,
  })
})

test('applies model access rules to both catalogs and selection while keeping an empty selection', () => {
  const result = parseProviderImportText(JSON.stringify(connection({
    models: ['Model', 'model', 'manual', 'blocked'],
    credentialGroups: [
      { id: 'paused', label: 'Paused owner', apiKey: pausedKey, enabled: false,
        availableModels: ['Model', 'blocked'], modelCatalogKnown: true },
      { id: 'preferred', label: 'Empty owner', apiKey: preferredKey, enabled: true,
        availableModels: [], modelCatalogKnown: true },
      { id: 'unknown', label: 'Cached owner', apiKey: unknownKey, enabled: true,
        models: ['model', 'blocked'], modelCatalogKnown: false },
    ],
  })), {
    accessSettings: { modelBlocklist: ['blocked'] },
  })
  expect(result.providers).toHaveLength(1)
  const provider = result.providers[0]
  expect(provider.models).toEqual(['Model', 'model', 'manual'])
  expect(provider.enabledModels).toEqual([])
  expect(provider.manualModels).toEqual(['manual'])
  expect(provider.credentialGroups![0]).toMatchObject({
    availableModels: ['Model'], modelCatalogKnown: true, enabled: false,
  })
  expect(provider.credentialGroups![2]).toMatchObject({
    availableModels: ['model'], modelCatalogKnown: false,
  })
})

test('retains imported key and catalog state after the real metadata persistence layer saves and loads JSON', async () => {
  let record: unknown = null
  const persistence = createProviderMetadataPersistence({
    async read() { return record },
    async write(providers) { record = JSON.parse(JSON.stringify(providers)) },
  })
  const provider = parseProviderImportText(JSON.stringify(connection({ modelCatalogKnown: false }))).providers[0]
  await persistence.save([provider])
  const restored = await persistence.load()
  expect(restored).toHaveLength(1)
  expect(restored![0]).toMatchObject({
    modelCatalogKnown: false, enabledModels: [], manualModels: ['manual'], wireProtocol: 'anthropic-compatible',
  })
  expect(restored![0].credentialGroups).toEqual(provider.credentialGroups)
  expect(restored![0].credentialSelection).toEqual(provider.credentialSelection)
})

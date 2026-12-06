import { createProviderSettingsList, providerSettingsEndpointOrigin } from './providerSettingsList'
import type { ProviderSettingsListDependencies } from './providerSettingsList'
import type { AIProvider } from '@/types/providerContracts'
import * as providerSettingsList from '@/bootstrap/providerSettingsList'

const connection: AIProvider = { id: 'a', name: 'Writing', type: 'openai', enabled: true, apiKey: '',
  baseUrl: 'https://user:secret-userinfo@example.test:8443/private-path-secret/v1?token=query-secret#fragment-secret', models: ['example-model'] }
const policy: ProviderSettingsListDependencies = { getPolicyAllowedProviderModels: () => ['example-model'],
  countSelectableModels: provider => provider.models.length,
  getProviderModelDisplayCandidates: () => [], hasProviderModelAccessRules: () => false,
  resolveProviderModelAliasAccess: () => ({ allowed: true }) as ReturnType<ProviderSettingsListDependencies['resolveProviderModelAliasAccess']> }

it('projects only the host for list identity without changing the editable request URL', () => {
  expect(providerSettingsEndpointOrigin(connection)).toBe('https://example.test:8443')
  expect(connection.baseUrl).toContain('query-secret')
  expect(providerSettingsEndpointOrigin({ baseUrl: 'localhost:11434/v1' })).toBe('https://localhost:11434')
  expect(providerSettingsEndpointOrigin({ baseUrl: 'file:///private' })).toBeUndefined()
  expect(providerSettingsEndpointOrigin({ baseUrl: 'not a valid address' })).toBeUndefined()
})

it.each([false, true])('uses the same safe address with and without a policy model cache (%s)', cached => {
  const list = createProviderSettingsList(policy)
  const models = cached ? new Map([['a', ['example-model']]]) : undefined
  const search = list.buildProviderSettingsSearchIndex([connection], models)
  for (const query of ['example.test', 'writing', 'example-model']) {
    expect(list.providerMatchesModelFilter(connection, query, undefined, models, search)).toBe(true)
  }
  for (const query of ['secret-userinfo', 'private-path-secret', 'query-secret', 'fragment-secret']) {
    expect(search.get('a')).not.toContain(query)
    expect(list.providerMatchesModelFilter(connection, query, undefined, models, search)).toBe(false)
    expect(list.providerMatchesModelFilter(connection, query, undefined, models)).toBe(false)
  }
})

function manualCatalog(id: string, name: string, count: number): AIProvider {
  const models = Array.from({ length: count }, (_, index) => `gpt-4o-${id}-${index}`)
  return { id, name, type: 'openai', enabled: true, apiKey: '', models, manualModels: models }
}

it('sorts connections with large catalogs by actual model count before name', () => {
  const smaller = manualCatalog('smaller', 'A smaller', 97)
  const larger = manualCatalog('larger', 'Z larger', 128)
  const providers = [smaller, larger]

  expect(providerSettingsList.filterAndSortProviders(providers, {
    filter: '', sortMode: 'models', usageByProvider: new Map(),
    policyModelsByProviderId: providerSettingsList.buildProviderSettingsPolicyModelCache(providers),
  }).map(provider => provider.id)).toEqual(['larger', 'smaller'])
})

it('sorts by the selectable count shown on each row and keeps search scoped by access rules', () => {
  const smaller = manualCatalog('smaller', 'A smaller', 3)
  smaller.enabledModels = smaller.models.slice(0, 1)
  const larger = manualCatalog('larger', 'Z larger', 2)
  const providers = [smaller, larger]
  const settings = { providerBlocklist: [larger.id] }
  const policyModelsByProviderId = providerSettingsList.buildProviderSettingsPolicyModelCache(providers, settings)
  const options = { sortMode: 'models' as const, usageByProvider: new Map(), settings, policyModelsByProviderId,
    searchTextByProviderId: providerSettingsList.buildProviderSettingsSearchIndex(providers, policyModelsByProviderId) }

  const ordered = providerSettingsList.filterAndSortProviders(providers, { ...options, filter: '' })
  expect(ordered.map(provider => [provider.id, providerSettingsList.getProviderSettingsModelCount(provider)])).toEqual([
    ['larger', 2], ['smaller', 1],
  ])
  expect(providerSettingsList.filterAndSortProviders(providers, { ...options, filter: larger.models[0] })).toEqual([])
  expect(providerSettingsList.filterAndSortProviders(providers, { ...options, filter: smaller.models[0] })).toEqual([smaller])
})

it('only calculates filtered counts for model sorting and reuses them when displaying the rows', () => {
  const smaller = manualCatalog('smaller', 'Fixture smaller', 1)
  const larger = manualCatalog('larger', 'Fixture larger', 2)
  const excluded = manualCatalog('excluded', 'Excluded', 3)
  const countSelectableModels = jest.fn(policy.countSelectableModels)
  const list = createProviderSettingsList({ ...policy, countSelectableModels })
  const providers = [smaller, larger, excluded]
  const options = { filter: 'fixture', usageByProvider: new Map() }

  expect(list.filterAndSortProviders(providers, { ...options, sortMode: 'manual' })).toEqual([smaller, larger])
  expect(countSelectableModels).not.toHaveBeenCalled()
  expect(list.filterAndSortProviders(providers, { ...options, sortMode: 'models' })).toEqual([larger, smaller])
  expect(list.getProviderSettingsModelCount(smaller)).toBe(1)
  expect(list.getProviderSettingsModelCount(larger)).toBe(2)
  expect(countSelectableModels.mock.calls.map(([provider]) => provider.id).sort()).toEqual(['larger', 'smaller'])
  expect(list.getProviderSettingsModelCount({ ...larger, models: [] })).toBe(0)
})

import { createProviderSettingsList, providerSettingsEndpointOrigin } from './providerSettingsList'
import type { ProviderSettingsListDependencies } from './providerSettingsList'
import type { AIProvider } from '@/types/providerContracts'

const connection: AIProvider = { id: 'a', name: 'Writing', type: 'openai', enabled: true, apiKey: '',
  baseUrl: 'https://user:secret-userinfo@example.test:8443/private-path-secret/v1?token=query-secret#fragment-secret', models: ['example-model'] }
const policy: ProviderSettingsListDependencies = { getPolicyAllowedProviderModels: () => ['example-model'],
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

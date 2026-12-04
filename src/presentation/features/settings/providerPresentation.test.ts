import type { AIProvider } from '@/types/providerContracts'

import {
  hasGenericProviderName,
  resolveProviderDisplayName,
  resolveProviderEndpointHost,
  resolveProviderSupplierDisclosure,
  resolveProviderConnectionLabel,
} from './providerPresentation'

function provider(overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id: 'custom-provider',
    type: 'openai-compatible',
    name: 'OpenAI Compatible',
    apiKey: '',
    baseUrl: 'https://x666.me/v1',
    models: [],
    enabled: true,
    ...overrides,
  }
}

describe('provider presentation', () => {
  it('distinguishes same-name connections by safe endpoint hosts without changing configured names', () => {
    const connections = [provider({ id: 'a', name: 'Team', baseUrl: 'https://user:synthetic-password@a.example.test/v1?key=secret' }),
      provider({ id: 'b', name: 'Team', baseUrl: 'https://b.example.test/v1' })]
    expect(connections.map(item => resolveProviderConnectionLabel(item, connections, 'Connection'))).toEqual(['Team · a.example.test', 'Team · b.example.test'])
    expect(connections.map(item => item.name)).toEqual(['Team', 'Team'])
    expect(resolveProviderConnectionLabel(connections[0], [connections[0]], 'Connection')).toBe('Team')
  })

  it('uses stable ordinals for identical hosts or private URL paths, without exposing paths or IDs', () => {
    const connections = [provider({ id: 'b', name: 'Team', baseUrl: 'http://localhost:8096/tenant-secret-b/v1' }),
      provider({ id: 'a', name: 'Team', baseUrl: 'http://localhost:8096/tenant-secret-a/v1' })]
    const labels = connections.map(item => resolveProviderConnectionLabel(item, connections, 'Connection'))
    expect(labels).toEqual(['Team · localhost:8096 · 2', 'Team · localhost:8096 · 1'])
    expect(resolveProviderConnectionLabel(connections[0], [...connections].reverse(), 'Connection')).toBe(labels[0])
    const missing = connections.map(item => ({ ...item, baseUrl: undefined }))
    expect(missing.map(item => resolveProviderConnectionLabel(item, missing, 'Connection'))).toEqual(['Team · 2', 'Team · 1'])
  })

  it('uses the endpoint host instead of presenting a protocol as the supplier name', () => {
    expect(resolveProviderDisplayName(provider(), 'Custom provider')).toBe('x666.me')
    expect(resolveProviderDisplayName(provider({ name: 'Anthropic Compatible', baseUrl: 'gateway.example.com/anthropic' }), 'Custom provider')).toBe('gateway.example.com')
  })

  it('preserves a user-defined supplier name', () => {
    expect(resolveProviderDisplayName(provider({ name: 'Team Gateway' }), 'Custom provider')).toBe('Team Gateway')
  })

  it('uses a localized fallback when no endpoint identity is available', () => {
    expect(resolveProviderDisplayName(provider({ baseUrl: undefined }), 'Custom provider')).toBe('Custom provider')
  })

  it('recognizes the generic custom endpoint identity without changing runtime data', () => {
    expect(hasGenericProviderName(provider({ name: 'custom-endpoint', presetId: 'custom-endpoint' }))).toBe(true)
    expect(resolveProviderEndpointHost('http://localhost:11434/v1')).toBe('localhost:11434')
  })

  it('keeps one supplier card visible until duplicate configurations are explicitly expanded', () => {
    expect(resolveProviderSupplierDisclosure(2, false, false)).toEqual({
      expandable: true,
      showConfigurations: false,
    })
    expect(resolveProviderSupplierDisclosure(2, true, false).showConfigurations).toBe(true)
    expect(resolveProviderSupplierDisclosure(1, true, false)).toEqual({
      expandable: false,
      showConfigurations: false,
    })
    expect(resolveProviderSupplierDisclosure(1, false, true).showConfigurations).toBe(true)
  })
})

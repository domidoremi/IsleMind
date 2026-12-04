import type { AIProvider } from '@/types/providerContracts'
import { resolveProviderClientSimulationPolicy } from './providerClientSimulationPolicy'
import { providerDeploymentEndpointKey } from './providerConfigPolicy'

const provider = {
  id: 'relay',
  name: 'Model relay',
  type: 'openai',
  baseUrl: 'https://relay.example.test/v1',
  presetId: 'custom-endpoint',
  detectedPresetId: 'custom-endpoint',
  wireProtocol: 'openai-compatible',
} as const satisfies Partial<AIProvider>

it('keeps the endpoint identity when an omitted client compatibility mode is restored as auto', () => {
  const explicitAuto = { ...provider, clientCompatibilityProfile: 'auto' } as const
  const model = 'gpt-5'

  expect(resolveProviderClientSimulationPolicy({ provider: explicitAuto, model }))
    .toEqual(resolveProviderClientSimulationPolicy({ provider, model }))
  expect(providerDeploymentEndpointKey(explicitAuto)).toBe(providerDeploymentEndpointKey(provider))
})

it('changes the endpoint identity when switching from auto to an explicit client compatibility mode', () => {
  const explicitAuto = { ...provider, clientCompatibilityProfile: 'auto' } as const
  const explicitIsleMind = { ...provider, clientCompatibilityProfile: 'islemind' } as const

  expect(providerDeploymentEndpointKey(explicitIsleMind)).not.toBe(providerDeploymentEndpointKey(explicitAuto))
})

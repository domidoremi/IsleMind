import { DEFAULT_PROVIDER_CAPABILITIES } from '@/modules/providers'
import { getModelConfig } from '@/types/modelCatalog'
import type { AIProvider } from '@/types/providerContracts'
import { getReasoningEffortOptions } from '@/utils/modelReasoning'
import { buildProviderModelConfigsForStorage } from '@/utils/providerModelStorage'
import { getProviderParameterEntry } from './providerParameterMatrix'
import { buildProviderProtocolRequestBody } from './providerRequestBinding'

function compatibleProvider(): AIProvider {
  const provider: AIProvider = {
    id: 'panel-reasoning-fixture', name: 'Panel reasoning fixture', enabled: true,
    type: 'openai-compatible', presetId: 'custom-endpoint', wireProtocol: 'openai-compatible',
    baseUrl: 'https://panel-reasoning.example.invalid/v1', apiKey: '',
    capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, reasoningEffort: true },
    models: ['gpt-5', 'GPT-5'],
    modelConfigs: [{ ...getModelConfig('GPT-5', 'openai-compatible'), source: 'remote',
      preferredEndpoint: 'chat-completions', reasoningMode: 'openai-effort', reasoningEfforts: ['high'] }],
  }
  return {
    ...provider,
    modelConfigs: buildProviderModelConfigsForStorage(provider, provider.models ?? [], [], []),
  }
}

it('keeps declared compatible reasoning as manual metadata while shaping its selected value', () => {
  const provider = compatibleProvider()
  expect(getProviderParameterEntry(provider, 'GPT-5', 'reasoning')?.status).toBe('manual')
  expect(getReasoningEffortOptions(provider, 'GPT-5')).toEqual(['high'])
  const body = buildProviderProtocolRequestBody({
    provider, model: 'GPT-5', messages: [{ role: 'user', content: 'Synthetic fixture' }],
    reasoningEffort: 'high', maxTokens: 512, generationParameterSources: { maxTokens: 'internal-policy' },
  })
  expect(body.reasoning_effort).toBe('high')
})

it('does not enable a differently cased undeclared model through the parameter matrix', () => {
  const provider = compatibleProvider()
  expect(getProviderParameterEntry(provider, 'gpt-5', 'reasoning')?.status).toBe('unknown')
  expect(getReasoningEffortOptions(provider, 'gpt-5')).toEqual([])
})

it('respects a disabled provider reasoning capability even when exact metadata declares levels', () => {
  const provider = compatibleProvider()
  provider.capabilities = { ...DEFAULT_PROVIDER_CAPABILITIES, reasoningEffort: false }
  expect(getProviderParameterEntry(provider, 'GPT-5', 'reasoning')?.status).toBe('unknown')
  expect(getReasoningEffortOptions(provider, 'GPT-5')).toEqual([])
})

it('keeps Fireworks manual reasoning metadata and its actual payload values aligned', () => {
  const provider: AIProvider = {
    ...compatibleProvider(), presetId: 'fireworks', wireProtocol: undefined,
    models: ['glm-5.2'], modelConfigs: [getModelConfig('glm-5.2', 'openai-compatible')],
  }
  expect(getProviderParameterEntry(provider, 'glm-5.2', 'reasoning')?.status).toBe('manual')
  expect(getReasoningEffortOptions(provider, 'glm-5.2')).toEqual(['none', 'high', 'max'])
  for (const effort of ['none', 'high', 'max'] as const) {
    const body = buildProviderProtocolRequestBody({
      provider, model: 'glm-5.2', messages: [{ role: 'user', content: 'Synthetic fixture' }],
      reasoningEffort: effort, maxTokens: 512, generationParameterSources: { maxTokens: 'internal-policy' },
    })
    expect(body.reasoning_effort).toBe(effort)
  }
})

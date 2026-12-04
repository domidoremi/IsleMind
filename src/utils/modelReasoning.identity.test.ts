import { getModelConfig } from '@/types/modelCatalog'
import type { AIProvider } from '@/types/providerContracts'
import { DEFAULT_PROVIDER_CAPABILITIES } from '@/modules/providers'
import { getReasoningEffortOptions, modelSupportsSamplingControls } from './modelReasoning'
import { buildProviderModelConfigsForStorage } from './providerModelStorage'

function customProvider(): AIProvider {
  return {
    id: 'reasoning-identity-fixture',
    name: 'Reasoning identity fixture',
    type: 'openai-compatible',
    presetId: 'custom-endpoint',
    baseUrl: 'https://identity.example.invalid/v1',
    apiKey: '',
    enabled: true,
    capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, reasoningEffort: true },
    models: ['gpt-5', 'GPT-5'],
    modelConfigs: [{
      ...getModelConfig('GPT-5', 'openai-compatible'),
      source: 'remote',
      reasoningMode: 'openai-effort',
      reasoningEfforts: ['high'],
    }],
  }
}

it('does not enable catalog reasoning from another model ID with different casing', () => {
  expect(getReasoningEffortOptions(customProvider(), 'gpt-5')).toEqual([])
})

it('does not disable sampling because a different model ID declares reasoning', () => {
  expect(modelSupportsSamplingControls(customProvider(), 'gpt-5', 'high')).toBe(true)
})

it('retains the exact model declaration and its sampling restrictions', () => {
  const provider = customProvider()
  expect(getReasoningEffortOptions(provider, 'GPT-5')).toEqual(['high'])
  expect(modelSupportsSamplingControls(provider, 'GPT-5', 'high')).toBe(false)
})

function fireworksProvider(): AIProvider {
  return {
    ...customProvider(),
    id: 'fireworks-reasoning-identity-fixture',
    presetId: 'fireworks',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    models: ['glm-5.2', 'GLM-5.2'],
    modelConfigs: [{
      ...getModelConfig('GLM-5.2', 'openai-compatible'),
      source: 'remote',
      reasoningMode: 'openai-effort',
      reasoningEfforts: ['low', 'medium', 'high'],
    }],
  }
}

function storedProvider(provider: AIProvider): AIProvider {
  return JSON.parse(JSON.stringify({
    ...provider,
    modelConfigs: buildProviderModelConfigsForStorage(provider, provider.models ?? [], [], []),
  })) as AIProvider
}

it('keeps Fireworks wire effort values when only a differently cased ID has metadata', () => {
  const provider = fireworksProvider()
  expect(getReasoningEffortOptions(provider, 'glm-5.2')).toEqual(['none', 'high', 'max'])
})

it('does not promote cached catalog metadata to a custom model declaration after storage', () => {
  const provider = storedProvider(customProvider())
  expect(getReasoningEffortOptions(provider, 'gpt-5')).toEqual([])
  expect(modelSupportsSamplingControls(provider, 'gpt-5', 'high')).toBe(true)
  expect(getReasoningEffortOptions(provider, 'GPT-5')).toEqual(['high'])
})

it('keeps Fireworks wire effort values after storing inferred catalog entries', () => {
  const provider = storedProvider(fireworksProvider())
  expect(getReasoningEffortOptions(provider, 'glm-5.2')).toEqual(['none', 'high', 'max'])
  expect(getReasoningEffortOptions(provider, 'GLM-5.2')).toEqual(['none', 'high', 'max'])
})

it('retains exact legacy model declarations without a source tag', () => {
  const provider = customProvider()
  provider.modelConfigs = provider.modelConfigs?.map(config => ({ ...config, source: undefined }))
  expect(getReasoningEffortOptions(provider, 'GPT-5')).toEqual(['high'])
})

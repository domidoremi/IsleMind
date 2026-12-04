import type { AIProvider } from './providerContracts'
import { getModelConfig, DEFAULT_MODELS } from './modelCatalog'
import { parseProviderModelDeploymentConfiguration, parseProviderModelDeploymentObservations } from './modelDeployment'
import { mapOpenAICompatibleModels } from '@/modules/providers/providerModelDiscoveryMapping'
import { resolveModelCapabilityProfile } from '@/modules/providers/modelCapabilityPolicy'
import { getReasoningEffortOptions } from '@/utils/modelReasoning'
import { clampMaxTokens, resolveProviderRequestParameters } from '@/bootstrap/providerRequestPolicies'
import { resolveProviderModelExecutionProfile } from '@/bootstrap/providerModelExecutionProfile'
import { buildProviderProtocolRequestBody } from '@/bootstrap/providerRequestBinding'

const id = 'deployment-fixture'
function provider(): AIProvider {
  return { id: 'connection-a', name: 'Self hosted', type: 'openai-compatible', presetId: 'custom-endpoint',
    wireProtocol: 'openai-compatible', baseUrl: 'https://example.invalid/v1', apiKey: '', models: [id], enabled: true }
}

it('isolates overrides by connection and actual model without mutating discovery or catalog values', () => {
  const p = provider()
  const catalog = JSON.stringify(DEFAULT_MODELS)
  p.modelAliases = [{ alias: 'writing', model: id }]
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    [id]: { contextWindow: 65536, maxOutputTokens: 2048, supportsTools: true, supportsVision: false, supportsStreaming: false },
  } }
  expect(resolveProviderModelExecutionProfile({ provider: p, model: 'writing' })).toMatchObject({ upstreamModel: id,
    modelConfig: { contextWindow: 65536, maxOutputTokens: 2048 }, manifest: { tools: { supported: true }, transport: { streaming: false } } })
  expect(getModelConfig('other-model', p.type, p).contextWindow).toBe(32768)
  expect(getModelConfig(id, p.type, { ...p, id: 'connection-b', modelDeploymentOverrides: undefined }).contextWindow).toBe(32768)
  expect(JSON.stringify(DEFAULT_MODELS)).toBe(catalog)
})

it('corrects advertised metadata with manual deployment values and keeps generation defaults separate', () => {
  const p = provider()
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    [id]: { contextWindow: 65536, maxOutputTokens: 1024, maxTemperature: 0.4 },
  } }
  p.modelConfigs = mapOpenAICompatibleModels({ data: [{ id, context_window: 16384, max_output_tokens: 2048 }] }, p.type)
  const original = JSON.stringify(p.modelConfigs)
  const config = getModelConfig(id, p.type, p)
  expect(config).toMatchObject({ contextWindow: 65536, maxTokens: 65536, maxOutputTokens: 1024,
    outputTokenLimit: { tokens: 1024, source: 'manual' }, fieldEvidence: { contextWindow: { source: 'manual' }, maxOutputTokens: { source: 'manual' } } })
  expect(clampMaxTokens({ provider: p, model: id, maxTokens: 99999, generationParameterSources: {} })).toBe(1024)
  const parameters = resolveProviderRequestParameters({ provider: p, model: id, temperature: 0.9,
    generationParameterSources: { temperature: 'explicit' } })
  expect(parameters.temperature).toBe(0.4)
  expect(JSON.stringify(p.modelConfigs)).toBe(original)
})

it('retains field provenance through persistence and reports absent relay features as unknown', () => {
  const [remote] = mapOpenAICompatibleModels({ data: [{ id: 'gpt-4o', context_window: 32768 }] }, 'openai-compatible', { providerPresetId: 'custom-endpoint' })
  const p = { ...provider(), modelConfigs: [JSON.parse(JSON.stringify(remote))] }
  const config = getModelConfig('gpt-4o', p.type, p)
  expect(config.fieldEvidence?.contextWindow?.source).toBe('provider')
  expect(config.fieldEvidence?.maxOutputTokens?.source).toBe('catalog')
  const profile = resolveModelCapabilityProfile(config)
  expect(profile.limits.contextWindow.evidence.source).toBe('remote-model-metadata')
  expect(profile.features.vision.support).toBe('unknown')
  expect(profile.features.toolCalling.support).toBe('unknown')
  expect(profile.reasoning.support).toBe('unknown')
})

it('uses model-specific manual capability and reasoning declarations on a custom relay', () => {
  const p = provider()
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    [id]: { supportsTools: true, supportsVision: true, supportsFiles: true, reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'high'] },
  } }
  const profile = resolveProviderModelExecutionProfile({ provider: p, model: id })
  expect(profile.capabilities).toEqual(expect.arrayContaining(['tools', 'image', 'file', 'reasoning']))
  expect(getReasoningEffortOptions(p, id)).toEqual(['low', 'high'])
  expect(buildProviderProtocolRequestBody({ provider: p, model: id, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} }).reasoning_effort).toBe('high')
  const metadata = resolveModelCapabilityProfile(profile.modelConfig)
  expect(metadata.features.toolCalling).toMatchObject({ support: 'supported', evidence: { source: 'manual-deployment', confidence: 'declared' } })
  p.modelDeploymentOverrides.models[id].reasoningMode = 'none'
  p.modelDeploymentOverrides.models[id].reasoningEfforts = []
  expect(getReasoningEffortOptions(p, id)).toEqual([])
})

it('uses an explicit empty parameter list to omit controls rather than inheriting defaults', () => {
  const p = provider()
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: { [id]: { supportedParameters: [] } } }
  const result = resolveProviderRequestParameters({ provider: p, model: id, temperature: 0.8, maxTokens: 1000,
    generationParameterSources: { temperature: 'explicit', maxTokens: 'explicit' } })
  expect(result.parameterPlan.entries.temperature.reason).toBe('unsupported-model')
  expect(result.parameterPlan.entries.maxTokens.reason).toBe('unsupported-model')
})

it('uses default efforts for a manually selected protocol instead of retaining another protocol declaration', () => {
  const p = provider()
  p.modelConfigs = mapOpenAICompatibleModels({ data: [{ id }] }, p.type)
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: { [id]: { reasoningMode: 'openai-effort' } } }
  expect(getReasoningEffortOptions(p, id)).toEqual(['low', 'medium', 'high'])
  expect(buildProviderProtocolRequestBody({ provider: p, model: id, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} })).toHaveProperty('reasoning_effort', 'high')
})

it('reconciles an original output bound against corrected deployment context in previews and requests', () => {
  const p = provider()
  p.modelConfigs = mapOpenAICompatibleModels({ data: [{ id, context_window: 16384, max_output_tokens: 32768 }] }, p.type)
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: { [id]: { contextWindow: 65536 } } }
  expect(getModelConfig(id, p.type, p)).toMatchObject({ contextWindow: 65536, maxOutputTokens: 32768,
    outputTokenLimit: { tokens: 32768, source: 'provider' } })
  expect(clampMaxTokens({ provider: p, model: id, maxTokens: 99999, generationParameterSources: {} })).toBe(32768)
})

it.each([
  ['openai', 'gpt-5-mini'], ['google', 'gemini-2.5-flash'], ['anthropic', 'claude-sonnet-4-6'],
] as const)('omits reasoning controls when a %s deployment explicitly disables them', (type, model) => {
  const p: AIProvider = { ...provider(), type, models: [model], presetId: type, wireProtocol: undefined }
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: { [model]: { reasoningMode: 'none' } } }
  const body = buildProviderProtocolRequestBody({ provider: p, model, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} })
  expect(getReasoningEffortOptions(p, model)).toEqual([])
  expect(body).not.toHaveProperty('thinking')
  expect(body).not.toHaveProperty('reasoning_effort')
  expect(body).not.toHaveProperty('reasoning')
  expect(body.generationConfig ?? {}).not.toHaveProperty('thinkingConfig')
})

it.each([
  ['deepseek-thinking', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
  ['dashscope-thinking', { enable_thinking: true, thinking_budget: 8192 }],
  ['kimi-thinking', { thinking: { type: 'enabled' } }],
  ['minimax-thinking', { thinking: { type: 'adaptive' } }],
  ['siliconflow-thinking-budget', { thinking_budget: 8192 }],
] as const)('sends the declared %s control for a self-hosted model', (reasoningMode, expected) => {
  const p = provider()
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    [id]: { reasoningMode, reasoningEfforts: ['none', 'high'] },
  } }
  const profile = resolveProviderModelExecutionProfile({ provider: p, model: id })
  expect(profile.manifest.reasoning).toMatchObject({ supported: true, requestShape: reasoningMode })
  const body = buildProviderProtocolRequestBody({ provider: p, model: id, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} })
  expect(body).toMatchObject(expected)
  p.modelDeploymentOverrides.models[id] = { reasoningMode: 'none' }
  const disabled = buildProviderProtocolRequestBody({ provider: p, model: id, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} })
  expect(disabled).not.toHaveProperty('thinking')
  expect(disabled).not.toHaveProperty('enable_thinking')
  expect(disabled).not.toHaveProperty('reasoning_effort')
})

it.each(['newapi', 'openrouter', 'vllm', 'sub2api'] as const)('uses model-specific reasoning declarations through a %s relay route', presetId => {
  const p = { ...provider(), presetId }
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    [id]: { reasoningMode: 'deepseek-thinking', reasoningEfforts: ['none', 'high'] },
  } }
  const profile = resolveProviderModelExecutionProfile({ provider: p, model: id })
  expect(profile.manifest.reasoning).toMatchObject({ supported: true, requestShape: 'deepseek-thinking' })
  expect(buildProviderProtocolRequestBody({ provider: p, model: id, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} })).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })
})

it('replaces name-based reasoning protocols with the manually selected request protocol', () => {
  const model = 'deepseek-v4-pro'
  const p: AIProvider = { ...provider(), presetId: 'deepseek', models: [model] }
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    [model]: { reasoningMode: 'openai-effort', reasoningEfforts: ['high'] },
  } }
  const body = buildProviderProtocolRequestBody({ provider: p, model, messages: [{ role: 'user', content: 'hello' }],
    reasoningEffort: 'high', generationParameterSources: {} })
  expect(body).toHaveProperty('reasoning_effort', 'high')
  expect(body).not.toHaveProperty('thinking')
  expect(resolveProviderModelExecutionProfile({ provider: p, model }).manifest.reasoning.requestShape).toBe('openai-reasoning-effort')
})

it('applies observed hard bounds only to the matching credential and upstream route', () => {
  const p = provider()
  p.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: { [id]: { contextWindow: 65536, maxOutputTokens: 8000 } } }
  p.modelDeploymentObservations = { schema: 'islemind.provider-model-observations.v1', models: {
    [id]: { contextWindow: 8192, maxOutputTokens: 1000, observedAt: 1795651200000, credentialGroupId: 'key-a' },
  } }
  expect(getModelConfig(id, p.type, p).contextWindow).toBe(65536)
  p.apiKeySource = { kind: 'group', groupId: 'key-a' }
  expect(getModelConfig(id, p.type, p)).toMatchObject({ contextWindow: 8192, maxOutputTokens: 1000, outputTokenLimit: { source: 'observed' } })
  p.apiKeySource = { kind: 'group', groupId: 'key-b' }
  expect(getModelConfig(id, p.type, p).contextWindow).toBe(65536)
  p.credentialGroups = [{ id: 'key-a', label: 'A', enabled: true }]
  p.apiKeySource = { kind: 'primary' }
  expect(getModelConfig(id, p.type, p).contextWindow).toBe(65536)
  p.apiKeySource = undefined
  expect(getModelConfig(id, p.type, p).contextWindow).toBe(65536)
  p.apiKeySource = { kind: 'group', groupId: 'key-a' }
  p.modelConfigs = [{ ...getModelConfig(id, p.type), upstreamProvider: { id: 'other-upstream', name: 'Other' } }]
  expect(getModelConfig(id, p.type, p).contextWindow).toBe(65536)
})

it('validates persisted deployment values and preserves empty parameter lists and explicit false', () => {
  const valid = { schema: 'islemind.provider-model-deployments.v1', models: { [id]: { supportsTools: false, supportedParameters: [], reasoningEfforts: [] } } }
  expect(parseProviderModelDeploymentConfiguration(valid)).toEqual(valid)
  for (const fields of [{ contextWindow: -1 }, { maxOutputTokens: 3.5 }, { maxTemperature: 5 }, { supportsTools: 'yes' },
    { reasoningMode: 'unknown' }, { reasoningEfforts: ['made-up'] }, { supportedParameters: [''] }, { hidden: true }]) {
    expect(() => parseProviderModelDeploymentConfiguration({ ...valid, models: { [id]: fields } })).toThrow()
  }
  expect(() => parseProviderModelDeploymentConfiguration({ ...valid, models: JSON.parse('{"__proto__":{"contextWindow":1000}}') })).toThrow()
  expect(() => parseProviderModelDeploymentObservations({ schema: 'islemind.provider-model-observations.v1', models: { [id]: { observedAt: 1 } } })).toThrow()
})

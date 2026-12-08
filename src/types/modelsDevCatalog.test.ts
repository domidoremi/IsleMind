import type { AIProvider } from './providerContracts'
import { DEFAULT_MODELS, getModelConfig, mergeModelConfig } from './modelCatalog'
import { getModelsDevCatalogRevision, modelsDevProviderId, parseModelsDevCache, parseModelsDevCatalog,
  publishModelsDevCatalog, subscribeModelsDevCatalog } from './modelsDevCatalog'
import { resolveModelCapabilityProfile } from '@/modules/providers/modelCapabilityPolicy'

const stamp = Date.UTC(2026, 10, 26)
const rawModel = (id: string, context = 65536, output = 8192) => ({ id, name: 'Reference model', last_updated: '2026-11-24',
  limit: { context, input: context - output, output }, modalities: { input: ['text', 'image'], output: ['text'] },
  attachment: false, tool_call: true })
const rawProvider = (id: string, models: Record<string, unknown>) => ({ id, models })
const connection = (baseUrl: string, model: string, patch: Partial<AIProvider> = {}): AIProvider => ({
  id: 'connection', name: 'Connection', type: 'openai-compatible', baseUrl,
  apiKey: '', enabled: true, models: [model], ...patch,
})
afterEach(() => publishModelsDevCatalog(undefined))

it('uses exact endpoint and model identity, separating regions, plans and custom relays', () => {
  const id = 'self-hosted-model'
  publishModelsDevCatalog(parseModelsDevCatalog({
    'siliconflow-cn': rawProvider('siliconflow-cn', { [id]: rawModel(id, 32768) }),
    siliconflow: rawProvider('siliconflow', { [id]: rawModel(id, 131072) }),
  }, stamp))
  const cn = connection('https://api.siliconflow.cn/v1/', id)
  const global = connection('https://api.siliconflow.com/v1', id)
  expect(getModelConfig(id, cn.type, cn).contextWindow).toBe(32768)
  expect(getModelConfig(id, global.type, global).contextWindow).toBe(131072)
  for (const url of ['https://relay.invalid/v1', 'https://api.siliconflow.cn.evil.invalid/v1',
    'https://api.siliconflow.cn/custom/v1', 'http://api.siliconflow.cn/v1', 'https://api.siliconflow.cn/v1?key=private']) {
    const provider = connection(url, id, { presetId: 'siliconflow' })
    expect(modelsDevProviderId(provider, provider.type)).toBeUndefined()
    expect(getModelConfig(id, provider.type, provider).fieldEvidence?.contextWindow?.source).toBe('inferred')
  }
  expect(getModelConfig(`${id}-alias`, cn.type, cn).fieldEvidence?.contextWindow?.source).toBe('inferred')
})

it('preserves provider declarations and manual settings, with server limits still binding', () => {
  const id = 'deployment'
  const provider = connection('https://api.siliconflow.cn/v1', id, {
    apiKeySource: { kind: 'primary' },
    modelConfigs: [mergeModelConfig(id, 'openai-compatible', { contextWindow: 16384,
      supportsVision: false, supportsTools: false, supportedParameters: [],
      outputTokenLimit: { tokens: 1000, source: 'provider' } })],
    modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: { [id]: { contextWindow: 48000 } } },
    modelDeploymentObservations: { schema: 'islemind.provider-model-observations.v1', models: { [id]: { contextWindow: 32000, observedAt: stamp } } },
  })
  const before = JSON.stringify(provider)
  publishModelsDevCatalog(parseModelsDevCatalog({ 'siliconflow-cn': rawProvider('siliconflow-cn', { [id]: rawModel(id) }) }, stamp))
  expect(getModelConfig(id, provider.type, provider)).toMatchObject({ contextWindow: 32000, supportsVision: false,
    supportsTools: false, supportedParameters: [], outputTokenLimit: { tokens: 1000, source: 'provider' },
    fieldEvidence: { contextWindow: { source: 'observed' }, supportsTools: { source: 'provider' } } })
  expect(JSON.stringify(provider)).toBe(before)
})

it('prefers reviewed official fields for native providers, but not for another supplier deployment', () => {
  const id = 'gemini-4-neon'
  const builtin = JSON.stringify(DEFAULT_MODELS)
  publishModelsDevCatalog(parseModelsDevCatalog({
    google: rawProvider('google', { [id]: { ...rawModel(id, 2000000, 1000000), reasoning_options: [{ type: 'effort', values: ['minimal'] }] } }),
    'siliconflow-cn': rawProvider('siliconflow-cn', { [id]: rawModel(id, 32000, 4000) }),
  }, stamp))
  const official = connection('', id, { type: 'google' })
  expect(getModelConfig(id, official.type, official)).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 65536,
    maxTemperature: 0, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    fieldEvidence: { contextWindow: { source: 'catalog' } } })
  const hosted = connection('https://api.siliconflow.cn/v1', id)
  expect(getModelConfig(id, hosted.type, hosted)).toMatchObject({ contextWindow: 32000, maxOutputTokens: 4000,
    fieldEvidence: { contextWindow: { source: 'models.dev' } } })
  expect(JSON.stringify(DEFAULT_MODELS)).toBe(builtin)
})

it('updates inherited discovery defaults and retains conservative unknown relay controls', () => {
  const id = 'future-model'
  const provider = connection('https://api.openai.com/v1', id, { type: 'openai',
    modelConfigs: [mergeModelConfig(id, 'openai', { source: 'remote' })] })
  publishModelsDevCatalog(parseModelsDevCatalog({ openai: rawProvider('openai', { [id]: {
    ...rawModel(id, 500000, 20000), reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
  } }) }, stamp))
  const effective = getModelConfig(id, provider.type, provider)
  expect(effective).toMatchObject({ contextWindow: 500000, maxOutputTokens: 20000, reasoningMode: 'openai-effort',
    reasoningEfforts: ['low', 'high'], outputTokenLimit: { tokens: 20000, source: 'models.dev' } })
  expect(resolveModelCapabilityProfile(effective).limits.contextWindow.evidence.source).toBe('models-dev')
  expect(getModelConfig(id, 'openai', provider.modelConfigs).fieldEvidence?.contextWindow?.source).toBe('inferred')
})

it('sanitizes the published schema and revalidates persisted data without accepting specialized models', () => {
  const raw = { openai: rawProvider('openai', {
    chat: { ...rawModel('chat'), temperature: false, env: ['PRIVATE'], cost: { input: 999 } },
    image: { ...rawModel('image'), type: 'image' },
    audio: { ...rawModel('audio'), modalities: { output: ['audio'] } },
    invalid: { ...rawModel('invalid', -1, 1.5), modalities: undefined, attachment: undefined, tool_call: undefined },
    mismatch: rawModel('other'),
    unknown: { id: 'unknown', limit: { context: 8192 } },
  }) }
  const parsed = parseModelsDevCatalog(raw, stamp)
  expect(Object.keys(parsed.providers.openai)).toEqual(['chat', 'unknown'])
  expect(parsed.providers.openai.chat.values).toMatchObject({ contextWindow: 65536, maxTemperature: 0, supportsTools: true, supportsVision: true, supportsFiles: false })
  expect(parsed.providers.openai.unknown.values.supportsTools).toBeUndefined()
  expect(JSON.stringify(parsed)).not.toMatch(/PRIVATE|cost|limit|inputToken/)
  expect(parseModelsDevCache(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
  expect(parseModelsDevCache({ ...parsed, fetchedAt: -1 })).toBeUndefined()
  expect(() => parseModelsDevCatalog({}, stamp)).toThrow()
})

it('rejects oversized persisted provider catalogs before rebuilding model entries', () => {
  const models = Object.fromEntries(Array.from({ length: 4097 }, (_, index) => [
    `model-${index}`,
    { id: `model-${index}`, values: { contextWindow: 65536 } },
  ]))

  expect(parseModelsDevCache({
    schema: 'islemind.models-dev-catalog.v1',
    fetchedAt: stamp,
    providers: { openai: models },
  })).toBeUndefined()
})

it('publishes catalog changes to previews without changing provider records', () => {
  const listener = jest.fn()
  const unsubscribe = subscribeModelsDevCatalog(listener)
  const before = getModelsDevCatalogRevision()
  publishModelsDevCatalog(parseModelsDevCatalog({ openai: rawProvider('openai', { chat: rawModel('chat') }) }, stamp))
  expect(getModelsDevCatalogRevision()).toBeGreaterThan(before)
  expect(listener).toHaveBeenCalledTimes(1)
  unsubscribe()
  publishModelsDevCatalog(undefined)
  expect(listener).toHaveBeenCalledTimes(1)
})

import { DEFAULT_MODELS, getModelConfig } from '@/types/modelCatalog'
import type { AIProvider } from '@/types/providerContracts'
import { getReasoningEffortOptions, isXiaomiMimoReasoningModel } from '@/utils/modelReasoning'
import { mapOpenAICompatibleModels } from './providerModelDiscoveryMapping'
import { DEFAULT_PROVIDER_CAPABILITIES } from './providerRegistry'
import { supportsXiaomiMimoNativeWebSearch, xiaomiMimoNativeWebSearchTool } from './providerNativeSearch'

const current = ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed']
const provider: AIProvider = { id: 'mimo-catalog-fixture', name: 'MiMo fixture', type: 'xiaomi-mimo', presetId: 'xiaomi-mimo',
  apiKey: '', enabled: true, models: current, capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, reasoningEffort: true, nativeSearch: true, vision: true } }

it.each(current)('exposes documented current limits and vision for %s', id => {
  expect(getModelConfig(id, 'xiaomi-mimo')).toMatchObject({ source: 'built-in', contextWindow: 1048576,
    maxOutputTokens: 131072, defaultMaxTokens: 131072, supportsVision: true, supportsTools: true,
    deprecated: false, defaultTemperature: 1, maxTemperature: 1.5, verifiedAt: '2026-11-10' })
  expect(getReasoningEffortOptions(provider, id)).toEqual(['none', 'high'])
})

it.each(['mimo-v2.5-pro', 'mimo-v2.5'])('keeps retired %s visible with its retirement date and current replacement', id => {
  const model = getModelConfig(id, 'xiaomi-mimo')
  expect(DEFAULT_MODELS.some(m => m.id === id)).toBe(true)
  expect(model.deprecated).toBe(true)
  expect(model.deprecatedReason).toContain('2026-10-21')
  expect(model.deprecatedReason).toContain(id.endsWith('-pro') ? 'mimo-v2.6-pro' : 'mimo-v2.6-flash')
  expect(model.verifiedAt).toBe('2026-11-10')
})

it('updates stale official retirement metadata while keeping stored selection and parameter overrides', () => {
  const stale = { ...getModelConfig('mimo-v2.5-pro', 'xiaomi-mimo'), deprecated: false, deprecatedReason: undefined,
    verifiedAt: '2026-08-26', source: 'remote' as const, defaultMaxTokens: 2048 }
  const resolved = getModelConfig(stale.id, 'xiaomi-mimo', [JSON.parse(JSON.stringify(stale))])
  expect(resolved.deprecated).toBe(true)
  expect(resolved.deprecatedReason).toContain('2026-10-21')
  expect(resolved.defaultMaxTokens).toBe(2048)
  expect(stale.deprecated).toBe(false)
  expect(getModelConfig(stale.id, 'openai-compatible', [{ ...stale, provider: 'openai-compatible' }]).deprecated).toBe(false)
  expect(getModelConfig(stale.id, 'xiaomi-mimo', [{ ...stale, verifiedAt: '2026-11-11' }]).deprecated).toBe(false)
})

it('maps the official directory without inventing image support for old text or audio models', () => {
  const mapped = mapOpenAICompatibleModels({ data: [...current, 'mimo-v2.5-pro', 'mimo-v2.5-asr', 'mimo-v2.5-tts'].map(id => ({ id: 'xiaomi/' + id })) }, 'xiaomi-mimo')
  for (const id of current) expect(mapped.find(m => m.id === id)?.supportsVision).toBe(true)
  for (const id of ['mimo-v2.5-pro', 'mimo-v2.5-asr', 'mimo-v2.5-tts']) expect(mapped.find(m => m.id === id)?.supportsVision).toBe(false)
  for (const id of ['mimo-v2.5-asr', 'mimo-v2.5-tts']) expect(mapped.find(m => m.id === id)).toMatchObject({ chatCompatible: false, deprecated: false })
  expect(mapped.find(m => m.id === 'mimo-v2.5-pro')?.deprecated).toBe(true)
})

it.each(current)('keeps custom relay %s capability admission tied to its own metadata', id => {
  expect(mapOpenAICompatibleModels({ data: [{ id }] }, 'openai-compatible', { providerPresetId: 'custom-endpoint' })[0])
    .toMatchObject({ supportsVision: false, supportsTools: null, reasoningEfforts: [] })
  expect(mapOpenAICompatibleModels({ data: [{ id, input_modalities: ['text'] }] }, 'xiaomi-mimo')[0].supportsVision).toBe(false)
  expect(mapOpenAICompatibleModels({ data: [{ id, input_modalities: ['text', 'image'] }] }, 'openai-compatible', { providerPresetId: 'custom-endpoint' })[0].supportsVision).toBe(true)
})

it.each(current)('supports the documented native search shape for %s and its Xiaomi namespace', id => {
  for (const value of [id, 'xiaomi/' + id]) {
    expect(supportsXiaomiMimoNativeWebSearch(value)).toBe(true)
    expect(xiaomiMimoNativeWebSearchTool(value)).toEqual({ type: 'web_search', max_keyword: 3, force_search: true, limit: 1 })
  }
})

it.each(['mimo-v2.5-asr', 'mimo-v2.5-tts', 'mimo-v2.6-unknown', 'mimo-v20', 'mimo-v3-unannounced'])(
  'does not infer thinking or web search controls for %s', id => {
    expect(isXiaomiMimoReasoningModel(provider, id)).toBe(false)
    expect(getReasoningEffortOptions(provider, id)).toEqual([])
    expect(supportsXiaomiMimoNativeWebSearch(id)).toBe(false)
  },
)

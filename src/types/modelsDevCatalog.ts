import type { ModelDeploymentValues, ProviderModelConfigurationContext, ProviderType } from './providerContracts'
import { getProviderEffectiveBaseUrl } from './providerBaseUrls'
import { MODEL_REASONING_EFFORTS } from './modelDeployment'

export const MODELS_DEV_API_URL = 'https://models.dev/api.json'
export const MODELS_DEV_CACHE_SCHEMA = 'islemind.models-dev-catalog.v1'
const MAX_MODELS_PER_PROVIDER = 4096

// Endpoint identity is intentional: presets, names and model-family prefixes
// cannot identify a self-hosted deployment. Regions and plans stay separate.
const routes: Record<string, readonly string[]> = {
  openai: ['https://api.openai.com', 'https://api.openai.com/v1'],
  anthropic: ['https://api.anthropic.com', 'https://api.anthropic.com/v1'],
  google: ['https://generativelanguage.googleapis.com/v1beta', 'https://generativelanguage.googleapis.com/v1', 'https://generativelanguage.googleapis.com/v1beta/openai'],
  deepseek: ['https://api.deepseek.com', 'https://api.deepseek.com/v1'],
  'alibaba-cn': ['https://dashscope.aliyuncs.com/compatible-mode/v1'],
  alibaba: ['https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
  'alibaba-coding-plan-cn': ['https://coding.dashscope.aliyuncs.com/v1'],
  'alibaba-coding-plan': ['https://coding-intl.dashscope.aliyuncs.com/v1'],
  'alibaba-token-plan-cn': ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
  'alibaba-token-plan': ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'],
  moonshotai: ['https://api.moonshot.ai/v1'],
  'moonshotai-cn': ['https://api.moonshot.cn/v1'],
  zhipuai: ['https://open.bigmodel.cn/api/paas/v4'],
  'zhipuai-coding-plan': ['https://open.bigmodel.cn/api/coding/paas/v4'],
  zai: ['https://api.z.ai/api/paas/v4'],
  'zai-coding-plan': ['https://api.z.ai/api/coding/paas/v4'],
  minimax: ['https://api.minimax.io/v1', 'https://api.minimax.io/anthropic', 'https://api.minimax.io/anthropic/v1'],
  'minimax-cn': ['https://api.minimax.cn/v1', 'https://api.minimax.cn/anthropic', 'https://api.minimax.cn/anthropic/v1'],
  xai: ['https://api.x.ai/v1'],
  mistral: ['https://api.mistral.ai/v1'],
  groq: ['https://api.groq.com/openai/v1'],
  togetherai: ['https://api.together.ai/v1'],
  'fireworks-ai': ['https://api.fireworks.ai/inference/v1'],
  perplexity: ['https://api.perplexity.ai'],
  cohere: ['https://api.cohere.ai/compatibility/v1'],
  cerebras: ['https://api.cerebras.ai/v1'],
  sambanova: ['https://api.sambanova.ai/v1'],
  nvidia: ['https://integrate.api.nvidia.com/v1'],
  huggingface: ['https://router.huggingface.co/v1'],
  deepinfra: ['https://api.deepinfra.com/v1/openai'],
  'novita-ai': ['https://api.novita.ai/openai'],
  siliconflow: ['https://api.siliconflow.com/v1'],
  'siliconflow-cn': ['https://api.siliconflow.cn/v1'],
  modelscope: ['https://api-inference.modelscope.cn/v1'],
  openrouter: ['https://openrouter.ai/api/v1'],
  volcengine: ['https://ark.cn-beijing.volces.com/api/v3'],
  'volcengine-coding-plan': ['https://ark.cn-beijing.volces.com/api/coding/v3'],
  stepfun: ['https://api.stepfun.com/v1'],
  'stepfun-ai': ['https://api.stepfun.ai/v1'],
  xiaomi: ['https://api.xiaomimimo.com/v1', 'https://api.xiaomimimo.com/anthropic'],
  'xiaomi-token-plan-cn': ['https://token-plan-cn.xiaomimimo.com/v1', 'https://token-plan-cn.xiaomimimo.com/anthropic'],
  'xiaomi-token-plan-sgp': ['https://token-plan-sgp.xiaomimimo.com/v1', 'https://token-plan-sgp.xiaomimimo.com/anthropic'],
  'xiaomi-token-plan-ams': ['https://token-plan-ams.xiaomimimo.com/v1', 'https://token-plan-ams.xiaomimimo.com/anthropic'],
}
const endpointIds = new Map(Object.entries(routes).flatMap(([id, endpoints]) => endpoints.map(endpoint => [endpoint, id] as const)))

export interface ModelsDevModelReference {
  id: string
  name?: string
  values: ModelDeploymentValues
  updatedAt?: string
  effortOptions?: NonNullable<ModelDeploymentValues['reasoningEfforts']>
}
export interface ModelsDevCatalog {
  schema: typeof MODELS_DEV_CACHE_SCHEMA
  fetchedAt: number
  providers: Record<string, Record<string, ModelsDevModelReference>>
}

export function modelsDevProviderId(provider: ProviderModelConfigurationContext, type: ProviderType): string | undefined {
  const baseUrl = getProviderEffectiveBaseUrl({ ...provider, type })
  try {
    const url = new URL(baseUrl)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined
    return endpointIds.get(`${url.origin}${url.pathname.replace(/\/+$/, '')}`)
  } catch { return undefined }
}

/** Sanitize only fields the application understands; pricing and API env names never enter the cache. */
export function parseModelsDevCatalog(value: unknown, fetchedAt: number): ModelsDevCatalog {
  if (!record(value) || !Number.isSafeInteger(fetchedAt) || fetchedAt <= 0) throw new Error('Invalid models.dev catalog.')
  const providers: ModelsDevCatalog['providers'] = {}
  for (const providerId of Object.keys(routes)) {
    const entry = value[providerId]
    if (!record(entry) || entry.id !== providerId || !record(entry.models)) continue
    const models: Record<string, ModelsDevModelReference> = {}
    if (Object.keys(entry.models).length > MAX_MODELS_PER_PROVIDER) throw new Error('models.dev provider catalog is too large.')
    for (const [id, model] of Object.entries(entry.models)) {
      if (!safeId(id) || !record(model) || model.id !== id) continue
      if (model.type !== undefined && model.type !== 'text') continue
      const modalities = record(model.modalities) ? model.modalities : undefined
      const input = strings(modalities?.input)
      const output = strings(modalities?.output)
      // Do not turn image, speech, embedding or other specialized entries into chat models.
      if (output && !output.includes('text')) continue
      const limit = record(model.limit) ? model.limit : undefined
      const values: ModelDeploymentValues = {}
      if (positiveInteger(limit?.context)) values.contextWindow = limit.context
      if (positiveInteger(limit?.output)) values.maxOutputTokens = limit.output
      if (input?.length) values.supportsVision = input.includes('image') || input.includes('video')
      // attachment=true also covers image-only models; document input requires
      // its own modality rather than assuming every attachment is a PDF.
      if (model.attachment === false) values.supportsFiles = false
      if (input?.some(modality => ['pdf', 'file', 'document'].includes(modality))) values.supportsFiles = true
      if (typeof model.tool_call === 'boolean') values.supportsTools = model.tool_call
      if (model.temperature === false) values.maxTemperature = 0
      if (model.reasoning === false) values.reasoningMode = 'none'
      const effort = Array.isArray(model.reasoning_options)
        ? model.reasoning_options.find(option => record(option) && option.type === 'effort') : undefined
      const efforts = record(effort) ? strings(effort.values) : undefined
      const effortOptions = efforts?.length && efforts.every(item => MODEL_REASONING_EFFORTS.includes(item as typeof MODEL_REASONING_EFFORTS[number]))
        ? efforts as ModelsDevModelReference['effortOptions'] : undefined
      if (!Object.keys(values).length) continue
      models[id] = { id, values,
        ...(typeof model.name === 'string' && model.name.trim() && model.name.length <= 240 ? { name: model.name.trim() } : {}),
        ...(typeof model.last_updated === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(model.last_updated) ? { updatedAt: model.last_updated } : {}),
        ...(effortOptions ? { effortOptions: [...effortOptions] } : {}),
      }
    }
    if (Object.keys(models).length) providers[providerId] = models
  }
  if (!Object.keys(providers).length) throw new Error('models.dev returned no usable provider models.')
  return { schema: MODELS_DEV_CACHE_SCHEMA, fetchedAt, providers }
}

/** Cache hydration uses the network parser too, so a malformed local record cannot inject new fields. */
export function parseModelsDevCache(value: unknown): ModelsDevCatalog | undefined {
  if (!record(value) || value.schema !== MODELS_DEV_CACHE_SCHEMA || !record(value.providers)) return undefined
  const raw: Record<string, unknown> = {}
  for (const providerId of Object.keys(routes)) {
    const models = value.providers[providerId]
    if (!record(models) || Object.keys(models).length > MAX_MODELS_PER_PROVIDER) continue
    raw[providerId] = { id: providerId, models: Object.fromEntries(Object.entries(models).map(([id, item]) => {
      if (!record(item) || !record(item.values)) return [id, null]
      const fields = item.values
      return [id, { id: item.id, name: item.name, last_updated: item.updatedAt,
        limit: { context: fields.contextWindow, output: fields.maxOutputTokens },
        modalities: typeof fields.supportsVision === 'boolean' || fields.supportsFiles === true
          ? { input: ['text', ...(fields.supportsVision ? ['image'] : []), ...(fields.supportsFiles ? ['pdf'] : [])] } : undefined,
        attachment: fields.supportsFiles, tool_call: fields.supportsTools,
        temperature: fields.maxTemperature === 0 ? false : undefined,
        reasoning: fields.reasoningMode === 'none' ? false : undefined,
        reasoning_options: item.effortOptions ? [{ type: 'effort', values: item.effortOptions }] : undefined }]
    })) }
  }
  try { return parseModelsDevCatalog(raw, value.fetchedAt as number) } catch { return undefined }
}

let catalog: ModelsDevCatalog | undefined
let revision = 0
const listeners = new Set<() => void>()
export function publishModelsDevCatalog(next: ModelsDevCatalog | undefined): void {
  catalog = next
  revision += 1
  for (const listener of listeners) listener()
}
export function getModelsDevReference(providerId: string, modelId: string): ModelsDevModelReference | undefined {
  const models = catalog?.providers[providerId]
  return models && Object.prototype.hasOwnProperty.call(models, modelId) ? models[modelId] : undefined
}
export const getModelsDevCatalogRevision = () => revision
export function subscribeModelsDevCatalog(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function positiveInteger(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 }
function strings(value: unknown): string[] | undefined { return Array.isArray(value) && value.length <= 32 && value.every(item => typeof item === 'string') ? value : undefined }
function safeId(value: string): boolean { return !!value && value.length <= 240 && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value) }

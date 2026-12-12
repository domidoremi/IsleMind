import { createProviderModelConfigResolver, getModelConfig } from '@/types/modelCatalog'
import type { AIModel, AIProvider, ModelAlias, ProviderCredentialGroup } from '@/types/providerContracts'
import { normalizeModelId } from '@/utils/modelReasoning'
import { createProviderModelSelectionCheck, getProviderRemoteModelSources, isProviderModelSelected } from '@/modules/providers'
export type ModelQuickGroup =
  | 'all'
  | 'gpt'
  | 'claude'
  | 'gemini'
  | 'gemma'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'doubao'
  | 'grok'
  | 'glm'
  | 'minimax'
  | 'mistral'
  | 'llama'
  | 'command'
  | 'sonar'
  | 'hunyuan'
  | 'ernie'
  | 'yi'
  | 'baichuan'
  | 'stepfun'
  | 'gpt-oss'
  | 'mimo'
  | 'other'

export const MODEL_QUICK_GROUPS: ModelQuickGroup[] = [
  'all',
  'gpt',
  'claude',
  'gemini',
  'gemma',
  'deepseek',
  'qwen',
  'kimi',
  'doubao',
  'grok',
  'glm',
  'minimax',
  'mistral',
  'llama',
  'command',
  'sonar',
  'hunyuan',
  'ernie',
  'yi',
  'baichuan',
  'stepfun',
  'gpt-oss',
  'mimo',
  'other',
]

const HISTORICAL_DEEPSEEK_MODEL_IDS = new Set([
  'deepseek-v4-pro',
  'deepseek-v4-flash',
])

const HISTORICAL_DEEPSEEK_MODEL_SETS = [
  ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner'],
]

export function hasRemoteProviderModelEvidence(provider: AIProvider): boolean {
  return provider.modelCatalogKnown === true ||
    provider.lastModelSyncStatus === 'ok' ||
    provider.lastTestStatus === 'ok' ||
    provider.modelConfigs?.some((model) => model.source === 'remote') ||
    provider.credentialGroups?.some((group) => group.modelCatalogKnown === true || group.lastModelSyncStatus === 'ok') ||
    false
}

export function clearHistoricalInjectedProviderModels(provider: AIProvider): string[] {
  if (provider.lastModelSyncStatus === 'ok' || provider.modelCatalogKnown) return uniqueModels(provider.models ?? [])
  return clearHistoricalInjectedModelList(provider.models ?? [], provider)
}

export function clearHistoricalInjectedGroupModels(group: ProviderCredentialGroup, provider?: AIProvider): string[] {
  if (group.lastModelSyncStatus === 'ok' || group.modelCatalogKnown) return uniqueModels(group.availableModels ?? [])
  return clearHistoricalInjectedModelList(group.availableModels ?? [], provider)
}

export function getProviderAvailableModels(provider: AIProvider): string[] {
  return collectProviderAvailableModels(provider, createProviderModelSelectionCheck(provider))
}

function collectProviderAvailableModels(provider: AIProvider, isSelected: (model: string) => boolean): string[] {
  const manualModels = getProviderManualModels(provider)
  const remoteModels = getProviderRemoteModelSources(provider).flatMap(source =>
    source.confirmed ? [...source.models] : clearHistoricalInjectedModelList([...source.models], provider))
  let isChatCompatible: ((model: string) => boolean) | undefined
  return uniqueModels([...remoteModels, ...manualModels]).filter(model =>
    isSelected(model) && (isChatCompatible ??= createProviderChatCompatibilityCheck(provider))(model))
}

export function getProviderPreferredModel(provider: AIProvider): string | undefined {
  const manualModels = getProviderManualModels(provider)
  const testedModel = provider.lastTestStatus === 'ok' ? provider.lastTestModel?.trim() : undefined
  const pickTestedModel = (sourceModels: string[]): string | undefined => {
    if (!testedModel || !isProviderModelSelected(provider, testedModel)) return undefined
    if (![...sourceModels, ...manualModels].some((model) => sameProviderModelId(model, testedModel))) return undefined
    return isProviderChatCompatibleModel(provider, testedModel) ? testedModel : undefined
  }
  const pickFirstModel = (sourceModels: string[]): string | undefined =>
    firstChatCompatibleModel(provider, [...sourceModels, ...manualModels])

  const sourceModels = getProviderRemoteModelSources(provider).flatMap(source =>
    source.confirmed ? [...source.models] : clearHistoricalInjectedModelList([...source.models], provider))
  return pickTestedModel(sourceModels) ?? pickFirstModel(sourceModels)
}

export function getProviderManualModels(provider: AIProvider): string[] {
  const explicit = Array.isArray(provider.manualModels) ? provider.manualModels : []
  return uniqueModels(clearHistoricalInjectedModelList(explicit ?? [], provider))
}

export function normalizeProviderModelAliases(provider: Pick<AIProvider, 'modelAliases'>): ModelAlias[] {
  return Array.from(indexProviderModelAliases(provider).values())
}

function indexProviderModelAliases(provider: Pick<AIProvider, 'modelAliases'>): Map<string, ModelAlias> {
  const byAlias = new Map<string, ModelAlias>()
  for (const item of provider.modelAliases ?? []) {
    const alias = item.alias?.trim()
    const model = item.model?.trim()
    if (!alias || !model || alias === model) continue
    byAlias.set(alias.toLowerCase(), { alias, model })
  }
  return byAlias
}

export function getProviderSelectableModels(provider: AIProvider): string[] {
  const isSelected = createProviderModelSelectionCheck(provider)
  return uniqueModels([
    ...collectProviderAvailableModels(provider, isSelected),
    ...normalizeProviderModelAliases(provider).map(item => item.alias).filter(isSelected),
  ])
}

export interface ProviderModelInventorySummary {
  remoteModels: number
  manualModels: number
  aliases: number
  selectableModels: number
  hasRemoteEvidence: boolean
}

export function summarizeProviderModelInventory(provider: AIProvider): ProviderModelInventorySummary {
  const manualModels = getProviderManualModels(provider)
  const aliases = normalizeProviderModelAliases(provider)
  const hasRemoteEvidence = hasRemoteProviderModelEvidence(provider)
  const remoteModels = hasRemoteEvidence
    ? uniqueModels([
      ...clearHistoricalInjectedProviderModels(provider),
      ...(provider.credentialGroups ?? []).flatMap((group) => clearHistoricalInjectedGroupModels(group, provider)),
    ]).length
    : 0
  return {
    remoteModels,
    manualModels: manualModels.length,
    aliases: aliases.length,
    selectableModels: getProviderSelectableModels(provider).length,
    hasRemoteEvidence,
  }
}

export function resolveProviderModelAlias(provider: Pick<AIProvider, 'modelAliases'>, model: string): string {
  const normalized = providerModelAliasKey(model)
  if (!normalized) return model
  return indexProviderModelAliases(provider).get(normalized)?.model ?? model
}

/** Reuse the same alias lookup when resolving a list of requested models. */
export function createProviderModelAliasResolver(provider: Pick<AIProvider, 'modelAliases'>) {
  const aliases = indexProviderModelAliases(provider)
  return (model: string): string => aliases.get(providerModelAliasKey(model))?.model ?? model
}

function providerModelAliasKey(model: string): string {
  return model.trim().toLowerCase()
}

type ModelDisplayProvider = Pick<AIProvider, 'modelAliases' | 'modelConfigs' | 'type'>
const MODEL_DISPLAY_INDEX_BATCH = 256

/** Create a display lookup for a catalog without scanning its configs for each row. */
export function createProviderModelDisplay(provider: ModelDisplayProvider) {
  const work = scanProviderModelDisplay(provider)
  let step = work.next()
  while (!step.done) step = work.next()
  return step.value
}

/** Let interactive callers yield between catalog batches while preparing the lookup. */
export function* scanProviderModelDisplay(provider: ModelDisplayProvider): Generator<void, (model: string) => string> {
  const aliases = indexProviderModelAliases(provider)
  const configs = new Map<string, AIModel>()
  const rawConfigs = new Map<string, AIModel>()
  const byName = new Map<string, { id: string | undefined; multiple?: boolean }>()
  let processed = 0
  for (const config of provider.modelConfigs ?? []) {
    const rawId = config.id
    const id = rawId?.trim()
    if (id && !configs.has(id)) configs.set(id, config)
    if (rawId && !rawConfigs.has(rawId)) rawConfigs.set(rawId, config)
    const name = config.name?.trim().toLowerCase()
    if (name !== undefined) {
      const entry = byName.get(name)
      if (!entry) byName.set(name, { id })
      else if (entry.id !== id) entry.multiple = true
    }
    if (++processed % MODEL_DISPLAY_INDEX_BATCH === 0) yield
  }
  return (model: string): string => {
    const id = model.trim()
    if (!id) return model
    const alias = aliases.get(id.toLowerCase())
    if (alias) return `${alias.alias} (${alias.model})`
    return formatProviderModelName(id, configs.get(id), () => {
      const rawConfig = rawConfigs.get(model)
      return getModelConfig(model, provider.type, { ...provider, modelConfigs: rawConfig ? [rawConfig] : [] }).name
    }, name => {
      const sameName = byName.get(name)
      return Boolean(sameName && (sameName.multiple || sameName.id !== id))
    })
  }
}

export function getProviderDisplayModel(provider: ModelDisplayProvider | undefined, model: string | null): string {
  if (model === null) return ''
  const normalized = model.trim()
  if (!normalized) return model
  const match = provider ? normalizeProviderModelAliases(provider).find((item) => item.alias.toLowerCase() === normalized.toLowerCase()) : undefined
  if (match) return `${match.alias} (${match.model})`
  const exactConfig = provider?.modelConfigs?.find((item) => sameProviderModelId(item.id, normalized))
  return formatProviderModelName(normalized, exactConfig, () => getModelConfig(model, provider?.type, provider).name,
    name => provider?.modelConfigs?.some(item =>
      item.name?.trim().toLowerCase() === name && !sameProviderModelId(item.id, normalized)) ?? false,
  )
}

function formatProviderModelName(id: string, config: AIModel | undefined, fallbackName: () => string, hasDuplicateName: (name: string) => boolean): string {
  const name = config?.name?.trim() || fallbackName()
  if (config?.upstreamProvider) return formatModelSourceName(config.upstreamProvider, name)
  return hasDuplicateName(name.trim().toLowerCase()) ? `${name} (${modelDisplaySuffix(id)})` : name
}

function formatModelSourceName(source: NonNullable<AIModel['upstreamProvider']>, displayName: string): string {
  const sourceName = source.automatic ? 'Auto' : source.name
  const separator = displayName.indexOf(' / ')
  const normalizeSource = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, '')
  const prefix = separator >= 0 ? normalizeSource(displayName.slice(0, separator)) : ''
  const name = prefix && [sourceName, source.id].some(value => normalizeSource(value) === prefix)
    ? displayName.slice(separator + 3) : displayName
  return `${sourceName} / ${name}`
}

function sameProviderModelId(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && left.trim() === right.trim())
}

/** Display-only: never use this label for routing, persistence or model access. */
export function getProviderCompactModel(provider: (Pick<AIProvider, 'modelAliases' | 'modelConfigs'> & { models?: readonly string[] }) | undefined, model: string): string {
  const alias = provider && normalizeProviderModelAliases(provider).find(item => item.alias.toLowerCase() === model.trim().toLowerCase())
  if (alias) return alias.alias
  const compact = modelDisplaySuffix(model)
  const ambiguous = [...(provider?.models ?? []), ...(provider?.modelConfigs ?? []).map(item => item.id)]
    .some(id => id !== model && modelDisplaySuffix(id) === compact)
  return ambiguous ? model : compact
}

function modelDisplaySuffix(model: string): string {
  const normalized = model.trim()
  const lastSegment = normalized.split('/').filter(Boolean).at(-1) ?? normalized
  return lastSegment || normalized
}

export function inferModelFamily(provider: AIProvider | undefined, model: string | undefined): ModelQuickGroup {
  const modelText = normalizeModelId(model ?? '')
  const modelFamily = inferModelFamilyFromText(modelText, false)
  if (modelFamily) return modelFamily

  const providerText = normalizeModelFamilyText([
    provider?.name,
    provider?.presetId,
    provider?.detectedPresetId,
    provider?.baseUrl,
  ].filter(Boolean).join(' '))
  const providerFamily = inferModelFamilyFromText(providerText, true)
  if (providerFamily) return providerFamily

  if (provider?.type === 'openai') return 'gpt'
  if (provider?.type === 'anthropic' || provider?.wireProtocol === 'anthropic-compatible') return 'claude'
  if (provider?.type === 'google') return 'gemini'
  if (provider?.type === 'xiaomi-mimo') return 'mimo'
  return 'other'
}

export function isProviderConversationReady(provider: AIProvider): boolean {
  // Readiness is local configuration, not historical probe health. A past
  // request failure stays visible but must not require another probe to use it.
  return provider.id !== 'local-setup' &&
    provider.enabled &&
    !!getProviderPreferredModel(provider)
}

export function clearHistoricalInjectedModelList(models: string[], provider?: AIProvider): string[] {
  const normalized = uniqueModels(models.map((item) => item.trim()).filter(Boolean))
  if (!normalized.length) return []
  if (isDeepSeekProvider(provider)) return normalized
  if (HISTORICAL_DEEPSEEK_MODEL_SETS.some((set) => sameModelSet(normalized, set))) return []
  return normalized.filter((model) => !HISTORICAL_DEEPSEEK_MODEL_IDS.has(model.toLowerCase()))
}

function sameModelSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const normalized = new Set(left.map((item) => item.trim().toLowerCase()).filter(Boolean))
  return right.every((item) => normalized.has(item))
}

function isDeepSeekProvider(provider?: AIProvider): boolean {
  if (!provider) return false
  if (provider.presetId === 'deepseek' || provider.detectedPresetId === 'deepseek') return true
  try {
    return new URL(provider.baseUrl ?? '').hostname.toLowerCase() === 'api.deepseek.com'
  } catch {
    return false
  }
}

function inferModelFamilyFromText(text: string, includeProviderIdentity: boolean): Exclude<ModelQuickGroup, 'all'> | null {
  if (!text) return null
  if (/gpt[-_. ]?oss|open[-_. ]?weight/.test(text)) return 'gpt-oss'
  if (/deepseek/.test(text)) return 'deepseek'
  if (/qwen|qwq|qvq|dashscope|tongyi|aliyun/.test(text)) return 'qwen'
  if (/kimi|moonshot/.test(text)) return 'kimi'
  if (/doubao|volcengine|bytedance/.test(text)) return 'doubao'
  if (/grok|(^|[-_./])xai($|[-_./])|api\.x\.ai/.test(text)) return 'grok'
  if (/glm|bigmodel|zhipu/.test(text)) return 'glm'
  if (/minimax|mini[-_ ]?max|minimaxi/.test(text)) return 'minimax'
  if (/mistral|codestral|magistral/.test(text)) return 'mistral'
  if (/cohere|command[-_. ]?(?:a|r|light|nightly|plus)?/.test(text)) return 'command'
  if (/sonar|perplexity/.test(text)) return 'sonar'
  if (/hunyuan|tencent/.test(text)) return 'hunyuan'
  if (/ernie|qianfan|baidu|wenxin/.test(text)) return 'ernie'
  if (/(^|[-_./])(?:yi|01[-_. ]?ai|zero[-_. ]?one|lingyiwanwu)(?:$|[-_./])/.test(text)) return 'yi'
  if (/baichuan/.test(text)) return 'baichuan'
  if (/step[-_. ]?fun|(^|[-_./])step[-_./]?\d/.test(text)) return 'stepfun'
  if (/mimo|xiaomi/.test(text)) return 'mimo'
  if (/claude|anthropic/.test(text)) return 'claude'
  if (/gemini|google/.test(text)) return 'gemini'
  if (/gemma/.test(text)) return 'gemma'
  if (/llama|(^|[-_./])meta($|[-_./])/.test(text)) return 'llama'
  if (/(^|[-_./])(gpt|o[1-9])/.test(text) || (includeProviderIdentity && /api\.openai\.com/.test(text))) return 'gpt'
  return null
}

function normalizeModelFamilyText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
}

export function isProviderChatCompatibleModel(provider: AIProvider, model: string): boolean {
  return getModelConfig(resolveProviderModelAlias(provider, model), provider.type, provider).chatCompatible !== false
}

export function createProviderChatCompatibilityCheck(provider: AIProvider) {
  const resolveAlias = createProviderModelAliasResolver(provider)
  const resolveConfig = createProviderModelConfigResolver(provider)
  return (model: string): boolean => resolveConfig(resolveAlias(model)).chatCompatible !== false
}

function firstChatCompatibleModel(provider: AIProvider, models: string[]): string | undefined {
  const seen = new Set<string>()
  for (const model of models) {
    const normalized = model.trim()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    if (isProviderModelSelected(provider, normalized) && isProviderChatCompatibleModel(provider, normalized)) return normalized
  }
  return undefined
}

function uniqueModels(models: string[]): string[] {
  const seen = new Set<string>()
  return models
    .map((model) => model.trim())
    .filter((model) => {
      if (!model || seen.has(model)) return false
      seen.add(model)
      return true
    })
}

import type { AIProvider, ModelAlias } from '@/types/providerContracts'
import { isProviderModelEnabled, isProviderModelSelected } from './providerModelSelection'
import { getProviderRemoteModelSources } from './providerModelCatalog'
import { isDeepSeekProvider } from './providerIdentityPolicy'

type ProviderModelAccessProvider = Pick<AIProvider, 'id' | 'type' | 'presetId' | 'detectedPresetId' | 'baseUrl' | 'enabledModels' | 'modelAliases'>
type ProviderModelAliasAccessProvider = ProviderModelAccessProvider & Pick<AIProvider, 'modelAliases' | 'enabledModels'>

export interface ProviderModelAccessSettings {
  providerAllowlist?: string[]
  providerBlocklist?: string[]
  modelAllowlist?: string[]
  modelBlocklist?: string[]
}

interface ProviderModelListOptions {
  limit?: number
  /** Keep an exact selectable ID outside the sample without increasing its size. */
  retainModel?: string
}

export interface ProviderModelAccessPolicyDependencies {
  getProviderManualModels(provider: AIProvider): string[]
  getProviderPreferredModel(provider: AIProvider): string | undefined
  inferModelFamily(provider: AIProvider | undefined, model: string | undefined): string
  isProviderChatCompatibleModel(provider: AIProvider, model: string): boolean
  createProviderChatCompatibilityCheck(provider: AIProvider): (model: string) => boolean
  normalizeProviderModelAliases(provider: Pick<AIProvider, 'modelAliases'>): ModelAlias[]
  resolveProviderModelAlias(provider: Pick<AIProvider, 'modelAliases'>, model: string): string
}

export interface ProviderModelAccessPolicy {
  hasProviderModelAccessRules(settings?: ProviderModelAccessSettings): boolean
  resolveProviderModelAccess(input: ProviderModelAccessInput): AccessPolicyDecision
  resolveProviderModelAliasAccess(input: ProviderModelAliasAccessInput): AccessPolicyDecision
  mergeRuntimeAliasAccessPolicy(
    requested: AccessPolicyDecision,
    upstream: AccessPolicyDecision,
  ): AccessPolicyDecision
  getPolicyAllowedProviderModels(
    provider: AIProvider,
    settings?: ProviderModelAccessSettings,
    options?: ProviderModelListOptions,
  ): string[]
  getPolicyPreferredProviderModel(provider: AIProvider, settings?: ProviderModelAccessSettings): string | undefined
  providerHasPolicyAllowedModel(provider: AIProvider, settings?: ProviderModelAccessSettings): boolean
  providerHasPolicyModel(provider: AIProvider, model: string, settings?: ProviderModelAccessSettings): boolean
  getProviderModelDisplayCandidates(input: ProviderModelDisplayPolicyInput): ProviderModelDisplayCandidate[]
}

const HISTORICAL_DEEPSEEK_MODEL_IDS = new Set([
  'deepseek-v4-pro',
  'deepseek-v4-flash',
])
const HISTORICAL_DEEPSEEK_DEFAULT_MODEL_SET = new Set([
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-chat',
  'deepseek-reasoner',
])

export type AccessPolicyDecision =
  | { allowed: true; providerId: string; model: string; matchedRules: string[] }
  | { allowed: false; providerId: string; model: string; reason: 'provider_blocked' | 'provider_not_allowed' | 'model_blocked' | 'model_not_allowed'; matchedRules: string[] }

export interface ProviderModelAccessInput {
  provider: ProviderModelAccessProvider
  model: string
  settings?: ProviderModelAccessSettings
}

export interface ProviderModelAliasAccessInput extends Omit<ProviderModelAccessInput, 'provider'> {
  provider: ProviderModelAliasAccessProvider
}

export interface ProviderModelDisplayPolicyInput {
  providers: AIProvider[]
  settings?: ProviderModelAccessInput['settings']
  includeDisabled?: boolean
  includeLocalSetup?: boolean
  modelLimit?: number
  includePreferredModel?: boolean
}

export interface ProviderModelDisplayCandidate {
  provider: AIProvider
  models: string[]
  preferredModel?: string
}

export function createProviderModelAccessPolicy(
  dependencies: ProviderModelAccessPolicyDependencies,
): ProviderModelAccessPolicy {
function hasProviderModelAccessRules(settings?: ProviderModelAccessInput['settings']): boolean {
  return Boolean(
    settings?.providerAllowlist?.length ||
    settings?.providerBlocklist?.length ||
    settings?.modelAllowlist?.length ||
    settings?.modelBlocklist?.length
  )
}

function resolveProviderModelAccess(input: ProviderModelAccessInput): AccessPolicyDecision {
  const providerId = input.provider.id
  const model = input.model
  if (!isProviderModelEnabled(input.provider, model)) {
    return { allowed: false, providerId, model, reason: 'model_blocked', matchedRules: ['enabledModels'] }
  }
  const providerBlock = matchProviderScope(input.provider, providerId, input.settings?.providerBlocklist)
  if (providerBlock) return { allowed: false, providerId, model, reason: 'provider_blocked', matchedRules: [`providerBlocklist:${providerBlock}`] }
  const providerAllowlist = normalizeList(input.settings?.providerAllowlist)
  const providerAllow = matchProviderScope(input.provider, providerId, providerAllowlist)
  if (providerAllowlist.length && !providerAllow) return { allowed: false, providerId, model, reason: 'provider_not_allowed', matchedRules: ['providerAllowlist'] }
  const modelBlock = matchModelScope(input.provider, model, input.settings?.modelBlocklist)
  if (modelBlock) return { allowed: false, providerId, model, reason: 'model_blocked', matchedRules: [`modelBlocklist:${modelBlock}`] }
  const modelAllowlist = normalizeList(input.settings?.modelAllowlist)
  const modelAllow = matchModelScope(input.provider, model, modelAllowlist)
  if (modelAllowlist.length && !modelAllow) return { allowed: false, providerId, model, reason: 'model_not_allowed', matchedRules: ['modelAllowlist'] }
  return {
    allowed: true,
    providerId,
    model,
    matchedRules: [
      ...(providerAllow ? [`providerAllowlist:${providerAllow}`] : []),
      ...(modelAllow ? [`modelAllowlist:${modelAllow}`] : []),
    ],
  }
}

function resolveProviderModelAliasAccess(input: ProviderModelAliasAccessInput): AccessPolicyDecision {
  if (!isProviderModelEnabled(input.provider, input.model)) {
    return { allowed: false, providerId: input.provider.id, model: input.model, reason: 'model_blocked', matchedRules: ['enabledModels'] }
  }
  const upstreamModel = dependencies.resolveProviderModelAlias(input.provider, input.model)
  const direct = resolveProviderModelAccess(input)
  if (upstreamModel === input.model) return direct
  const upstream = resolveProviderModelAccess({ ...input, model: upstreamModel })
  return mergeProviderAliasAccess(direct, upstream)
}

function mergeRuntimeAliasAccessPolicy(requested: AccessPolicyDecision, upstream: AccessPolicyDecision): AccessPolicyDecision {
  if (!requested.allowed && requested.reason !== 'model_not_allowed') return requested
  if (!upstream.allowed && upstream.reason !== 'model_not_allowed') return upstream
  if (requested.allowed || upstream.allowed) {
    return {
      allowed: true,
      providerId: requested.providerId,
      model: requested.model,
      matchedRules: [...requested.matchedRules, ...upstream.matchedRules],
    }
  }
  return upstream
}

function getPolicyAllowedProviderModels(provider: AIProvider, settings?: ProviderModelAccessInput['settings'], options: ProviderModelListOptions = {}): string[] {
  const limit = normalizeModelLimit(options.limit)
  const enforceAccessRules = hasProviderModelAccessRules(settings)
  const allowed: string[] = []
  const seen = new Set<string>()
  let checkChatCompatibility: ((model: string) => boolean) | undefined
  const isAllowed = (normalized: string): boolean => {
    if (!isProviderModelSelected(provider, normalized)) return false
    // Full enumeration reuses one lookup; a bounded sample can stop before scanning the detailed catalog.
    const chatCompatible = limit === undefined
      ? (checkChatCompatibility ??= dependencies.createProviderChatCompatibilityCheck(provider))(normalized)
      : dependencies.isProviderChatCompatibleModel(provider, normalized)
    return chatCompatible && (!enforceAccessRules || resolveProviderModelAliasAccess({ provider, model: normalized, settings }).allowed)
  }
  const pushAllowed = (model: string | undefined): boolean => {
    const normalized = model?.trim()
    if (!normalized) return false
    // Past the limit, scan IDs only. An alias target usable at runtime isn't necessarily a listed choice.
    if (limit !== undefined && allowed.length === limit) {
      if (normalized !== options.retainModel) return false
      if (isAllowed(normalized)) {
        allowed.pop()
        allowed.unshift(normalized)
      }
      return true
    }
    if (seen.has(normalized)) return false
    seen.add(normalized)
    if (!isAllowed(normalized)) return false
    allowed.push(normalized)
    return limit !== undefined && allowed.length === limit && (!options.retainModel || seen.has(options.retainModel))
  }

  const manualModels = dependencies.getProviderManualModels(provider)
  for (const source of getProviderRemoteModelSources(provider)) {
    for (const model of source.confirmed ? source.models : iteratePolicySourceModels(source.models, provider)) {
      if (pushAllowed(model)) return allowed
    }
  }
  for (const model of manualModels) {
    if (pushAllowed(model)) return allowed
  }
  for (const alias of dependencies.normalizeProviderModelAliases(provider)) {
    if (pushAllowed(alias.alias)) return allowed
  }
  return allowed
}

function getPolicyPreferredProviderModel(provider: AIProvider, settings?: ProviderModelAccessInput['settings']): string | undefined {
  const preferred = dependencies.getProviderPreferredModel(provider)
  if (
    preferred &&
    isProviderModelSelected(provider, preferred) &&
    dependencies.isProviderChatCompatibleModel(provider, preferred) &&
    providerHasAvailableSourceModel(provider, preferred) &&
    (!hasProviderModelAccessRules(settings) || resolveProviderModelAliasAccess({ provider, model: preferred, settings }).allowed)
  ) return preferred
  return getPolicyAllowedProviderModels(provider, settings, { limit: 1 })[0]
}

function providerHasPolicyAllowedModel(provider: AIProvider, settings?: ProviderModelAccessInput['settings']): boolean {
  return getPolicyAllowedProviderModels(provider, settings, { limit: 1 }).length > 0
}

function providerHasPolicyModel(provider: AIProvider, model: string, settings?: ProviderModelAccessInput['settings']): boolean {
  const normalized = model.trim()
  return !!normalized &&
    isProviderModelEnabled(provider, normalized) &&
    dependencies.isProviderChatCompatibleModel(provider, normalized) &&
    (!hasProviderModelAccessRules(settings) || resolveProviderModelAliasAccess({ provider, model: normalized, settings }).allowed) &&
    providerHasAvailableSourceModel(provider, normalized)
}

function getProviderModelDisplayCandidates(input: ProviderModelDisplayPolicyInput): ProviderModelDisplayCandidate[] {
  return input.providers.flatMap((provider) => {
    if (!input.includeLocalSetup && provider.id === 'local-setup') return []
    if (!input.includeDisabled && !provider.enabled) return []
    const models = getPolicyAllowedProviderModels(provider, input.settings, { limit: input.modelLimit })
    if (!models.length) return []
    return [{
      provider,
      models,
      preferredModel: input.includePreferredModel === false ? undefined : getPolicyPreferredProviderModel(provider, input.settings),
    }]
  })
}

function mergeProviderAliasAccess(direct: AccessPolicyDecision, upstream: AccessPolicyDecision): AccessPolicyDecision {
  if (!direct.allowed && direct.reason !== 'model_not_allowed') return direct
  if (!upstream.allowed && upstream.reason !== 'model_not_allowed') return upstream
  if (direct.allowed || upstream.allowed) {
    return {
      allowed: true,
      providerId: direct.providerId,
      model: direct.model,
      matchedRules: uniqueRules([...direct.matchedRules, ...upstream.matchedRules]),
    }
  }
  return direct
}

function matchProviderScope(provider: ProviderModelAccessProvider, value: string, list: string[] | undefined): string | null {
  return matchScopedValues([
    value,
    provider.id,
    provider.presetId ? `preset:${provider.presetId}` : '',
    provider.detectedPresetId ? `preset:${provider.detectedPresetId}` : '',
    provider.baseUrl ? `host:${getHost(provider.baseUrl)}` : '',
  ], list)
}

function matchModelScope(provider: ProviderModelAccessProvider, model: string, list: string[] | undefined): string | null {
  const family = dependencies.inferModelFamily(provider as AIProvider, model)
  return matchScopedValues([
    model,
    family ? `family:${family}` : '',
  ], list)
}

function matchScopedValues(values: string[], list: string[] | undefined): string | null {
  const normalizedValues = values.map((item) => item.trim().toLowerCase()).filter(Boolean)
  for (const rule of normalizeList(list)) {
    for (const value of normalizedValues) {
      if (rule === value) return rule
      if (rule.endsWith('*') && value.startsWith(rule.slice(0, -1))) return rule
      if (rule.startsWith('*') && value.endsWith(rule.slice(1))) return rule
    }
  }
  return null
}

function normalizeList(list: string[] | undefined): string[] {
  return (list ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean)
}

function normalizeModelLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) return undefined
  if (!Number.isFinite(limit)) return undefined
  return Math.max(1, Math.floor(limit))
}

function* iteratePolicySourceModels(models: readonly string[], provider: ProviderModelAccessProvider): Iterable<string> {
  const allowHistorical = isDeepSeekProvider(provider)
  if (!allowHistorical && isHistoricalDeepSeekDefaultSet(models)) return
  for (const model of models) {
    if (!allowHistorical && HISTORICAL_DEEPSEEK_MODEL_IDS.has(model.trim().toLowerCase())) continue
    yield model
  }
}

function providerHasAvailableSourceModel(provider: AIProvider, targetModel: string): boolean {
  const manualModels = dependencies.getProviderManualModels(provider)
  for (const source of getProviderRemoteModelSources(provider)) {
    for (const model of source.confirmed ? source.models : iteratePolicySourceModels(source.models, provider)) {
      if (samePolicyModel(model, targetModel)) return true
    }
  }
  if (manualModels.some((model) => samePolicyModel(model, targetModel))) return true
  return dependencies.normalizeProviderModelAliases(provider).some((alias) =>
    alias.alias.trim().toLowerCase() === targetModel.trim().toLowerCase() || samePolicyModel(alias.model, targetModel)
  )
}

function samePolicyModel(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = left?.trim()
  const normalizedRight = right?.trim()
  return !!normalizedLeft && !!normalizedRight && normalizedLeft === normalizedRight
}

function isHistoricalDeepSeekDefaultSet(models: readonly string[]): boolean {
  if (models.length !== HISTORICAL_DEEPSEEK_DEFAULT_MODEL_SET.size) return false
  const normalized = new Set(models.map((model) => model.trim().toLowerCase()).filter(Boolean))
  if (normalized.size !== HISTORICAL_DEEPSEEK_DEFAULT_MODEL_SET.size) return false
  for (const model of HISTORICAL_DEEPSEEK_DEFAULT_MODEL_SET) {
    if (!normalized.has(model)) return false
  }
  return true
}

function getHost(value: string): string {
  try {
    return new URL(value).host.toLowerCase()
  } catch {
    return value.replace(/^https?:\/\//i, '').split('/')[0]?.toLowerCase() ?? ''
  }
}

function uniqueRules(rules: string[]): string[] {
  return Array.from(new Set(rules))
}

return {
  hasProviderModelAccessRules,
  resolveProviderModelAccess,
  resolveProviderModelAliasAccess,
  mergeRuntimeAliasAccessPolicy,
  getPolicyAllowedProviderModels,
  getPolicyPreferredProviderModel,
  providerHasPolicyAllowedModel,
  providerHasPolicyModel,
  getProviderModelDisplayCandidates,
}
}

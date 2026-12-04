import { setExecutionTimeout } from '@/core/executionTimers'
import type { AIModel, AIProvider, ProviderCapabilities, ProviderCredentialGroup, ProviderOperationCode } from '@/types/providerContracts'
import { extractUserFacingErrorDetail } from '@/core'
import { getModelConfig, mergeModelConfig, sortModelConfigs } from '@/types/modelCatalog'
import { parseProviderCredentialSelection, selectProviderCredential, updateProviderCredentialHealth, type ProviderCredentialSource } from './providerCredentials'
import { credentialCanUseProviderModel, isProviderModelManuallyConfigured, primaryCredentialModelCatalog } from './providerModelCatalog'
import { ProviderOperationFailure } from './providerOperationResult'

export interface ProviderCredentialGroupMessages {
  defaultToken: string
  groupName(index: number): string
  modelsFetched(count: number): string
  modelSyncFailed: string
  notSynced: string
}

export interface ProviderCredentialGroupNormalizationOptions {
  messages?: Pick<ProviderCredentialGroupMessages, 'defaultToken' | 'groupName'>
}

export interface CredentialSyncDeps {
  fetchModels: (provider: AIProvider, group: ProviderCredentialGroup, signal?: AbortSignal) => Promise<Pick<AIModel, 'id' | 'name' | 'provider'>[] | AIModel[]>
  delay?: (ms: number, signal?: AbortSignal) => Promise<void> | void
  jitter?: () => number
  now?: () => number
  signal?: AbortSignal
  assertCurrentConfiguration?(): void
  resolveCapabilities?: (provider: AIProvider) => ProviderCapabilities | undefined
  messages?: ProviderCredentialGroupMessages
}

interface ProviderOperationResult<T = undefined> {
  ok: boolean
  code: ProviderOperationCode
  message: string
  data?: T
}

export interface CredentialSelection {
  credentialGroupId?: string
  apiKey: string
  source: ProviderCredentialSource
}

export interface CredentialSelectionOptions {
  preferredCredentialGroupId?: string
  targetCredentialGroupId?: string
  providerCredentialSource?: ProviderCredentialSource
  excludedCredentialGroupIds?: readonly string[]
}

export function updateCredentialGroupHealth(
  provider: AIProvider,
  groupId: string | undefined,
  ok: boolean,
  now = Date.now()
): AIProvider {
  if (!groupId || !provider.credentialGroups?.length) return provider
  return {
    ...provider,
    credentialGroups: updateProviderCredentialHealth(provider.credentialGroups, groupId, ok, now),
  }
}

export function normalizeProviderCredentialGroups(
  provider: AIProvider,
  options: ProviderCredentialGroupNormalizationOptions = {},
): AIProvider {
  const messages = options.messages ?? defaultCredentialGroupMessages
  const groups: (ProviderCredentialGroup & { source?: ProviderCredentialSource })[] = provider.credentialGroups?.length
    ? provider.credentialGroups
    : provider.apiKey
      ? [{
          id: 'default',
          label: messages.defaultToken,
          apiKey: provider.apiKey,
          enabled: true,
          ...primaryCredentialModelCatalog(provider),
          source: provider.apiKeySource ?? { kind: 'primary' as const },
        }]
      : []

  const normalizedGroups = groups.map((group, index) => ({
    ...group,
    id: group.id || `group-${index + 1}`,
    label: group.label || messages.groupName(index + 1),
    enabled: group.enabled ?? true,
    modelCatalogKnown: group.modelCatalogKnown === true || group.lastModelSyncStatus === 'ok',
    availableModels: group.availableModels
      ? clearHistoricalInjectedGroupModels(group, provider)
      : [],
    failureCount: group.failureCount ?? 0,
  }))
  return {
    ...provider,
    credentialGroups: normalizedGroups,
    modelAvailability: mergeCredentialModelAvailability(normalizedGroups),
    syncPolicy: normalizeProviderCredentialSyncPolicy(provider.syncPolicy),
    credentialSelection: parseProviderCredentialSelection(provider.credentialSelection),
  }
}

export function defaultProviderCredentialSyncPolicy(): NonNullable<AIProvider['syncPolicy']> {
  return {
    minDelayMs: 120,
    maxDelayMs: 260,
    timeoutMs: 18000,
    strategy: 'parallel-balanced',
    concurrency: 3,
  }
}

export function normalizeProviderCredentialSyncPolicy(
  policy: AIProvider['syncPolicy'] | undefined,
): NonNullable<AIProvider['syncPolicy']> {
  if (!policy) return defaultProviderCredentialSyncPolicy()
  if (
    policy.strategy === 'sequential-low-rate' &&
    policy.minDelayMs === 1200 &&
    policy.maxDelayMs === 1800 &&
    policy.timeoutMs === 18000
  ) {
    return defaultProviderCredentialSyncPolicy()
  }
  if (policy.strategy === 'parallel-balanced') {
    return {
      ...defaultProviderCredentialSyncPolicy(),
      ...policy,
      concurrency: normalizeSyncConcurrency(policy.concurrency),
    }
  }
  return { ...policy, strategy: 'sequential-low-rate' }
}

export function mergeCredentialModelAvailability(groups: ProviderCredentialGroup[]) {
  const byModel = new Map<string, { modelId: string; credentialGroupIds: string[]; lastSyncedAt?: number }>()
  for (const group of groups) {
    if (!group.enabled) continue
    for (const modelId of uniqueModelIds(group.availableModels ?? [])) {
      const current = byModel.get(modelId) ?? { modelId, credentialGroupIds: [], lastSyncedAt: undefined }
      if (!current.credentialGroupIds.includes(group.id)) current.credentialGroupIds.push(group.id)
      current.lastSyncedAt = Math.max(current.lastSyncedAt ?? 0, group.lastModelSyncAt ?? 0) || undefined
      byModel.set(modelId, current)
    }
  }
  return Array.from(byModel.values()).sort((a, b) => a.modelId.localeCompare(b.modelId))
}

/** Configured eligibility, before request-time health and availability checks. */
export function countProviderCredentialsForModel(provider: AIProvider, modelId: string): number {
  const normalized = normalizeProviderCredentialGroups(provider)
  const upstream = resolveCredentialModelAlias(provider, modelId)
  return normalized.credentialGroups!.filter(group => group.enabled && !!group.apiKey?.trim()
    && credentialCanUseProviderModel(normalized, group, modelId, upstream)).length
}

export function chooseCredentialForModel(
  provider: AIProvider,
  modelId: string,
  options: CredentialSelectionOptions = {}
): CredentialSelection {
  const normalized = normalizeProviderCredentialGroups(provider)
  const upstreamModel = resolveCredentialModelAlias(provider, modelId)
  const selected = selectProviderCredential({
    providerApiKey: provider.apiKey,
    credentials: normalized.credentialGroups ?? [],
    modelId,
    upstreamModelId: upstreamModel,
    preferredCredentialId: options.preferredCredentialGroupId,
    targetCredentialId: options.targetCredentialGroupId,
    providerCredentialSource: options.providerCredentialSource ?? provider.apiKeySource,
    excludedCredentialIds: options.excludedCredentialGroupIds,
    includeSource: true,
    selectionPolicy: normalized.credentialSelection,
    allowUnlistedModel: isProviderModelManuallyConfigured(provider, modelId, upstreamModel),
    invalidatedCatalogModels: normalized.invalidatedCatalogModels,
  })
  return {
    credentialGroupId: selected.credentialId,
    apiKey: selected.apiKey,
    source: selected.source,
  }
}

export function findCredentialGroupIdForKey(provider: AIProvider, apiKey: string): string | undefined {
  const key = apiKey.trim()
  if (!key) return undefined
  return provider.credentialGroups?.find((group) => group.apiKey?.trim() === key)?.id
}

export async function runCredentialGroupModelSync(provider: AIProvider, deps: CredentialSyncDeps): Promise<AIProvider> {
  const now = deps.now ?? Date.now
  const jitter = deps.jitter ?? Math.random
  const wait = deps.delay ?? defaultDelay
  const messages = deps.messages ?? defaultCredentialGroupMessages
  const policy = normalizeProviderCredentialSyncPolicy(provider.syncPolicy)
  const groups = normalizeProviderCredentialGroups(provider).credentialGroups ?? []
  const nextGroups: ProviderCredentialGroup[] = new Array(groups.length)
  const syncedConfigsByGroup: AIModel[][] = new Array(groups.length)
  const configsById = new Map<string, AIModel>()
  const requestCache = new Map<string, Promise<Pick<AIModel, 'id' | 'name' | 'provider'>[] | AIModel[]>>()
  // Catalog access does not prove generation health, which controls balanced credential selection.
  const syncEnabledGroup = async (group: ProviderCredentialGroup, index: number): Promise<void> => {
    throwIfCredentialSyncAborted(deps.signal)
    // A configuration edit invalidates the run, rather than failing one key.
    deps.assertCurrentConfiguration?.()
    try {
      const remote = await fetchModelsForCredentialGroup(provider, group, deps, requestCache)
      throwIfCredentialSyncAborted(deps.signal)
      const remoteModels = uniqueModelIds(remote.map((model) => model.id))
      const remoteById = new Map(remote.map((model) => [model.id.trim(), model]))
      const configs = remoteModels.map((modelId) => mergeModelConfig(modelId, provider.type, remoteById.get(modelId)))
      // An unknown key cannot inherit models dropped by a complete refresh.
      const previousInvalidated = Array.isArray(group.invalidatedCatalogModels) ? group.invalidatedCatalogModels : []
      const invalidated = [...new Set([...previousInvalidated, ...(group.availableModels ?? [])])]
        .filter(id => !remoteById.has(id))
      syncedConfigsByGroup[index] = configs
      nextGroups[index] = {
        ...group,
        availableModels: configs.map((item) => item.id),
        modelCatalogKnown: true,
        invalidatedCatalogModels: invalidated.length ? invalidated : undefined,
        lastModelSyncAt: now(),
        lastModelSyncStatus: 'ok',
        lastModelSyncMessage: messages.modelsFetched(configs.length),
        lastModelSyncCode: 'ok',
      }
    } catch (error) {
      if (isAbortError(error) || deps.signal?.aborted) throw abortError()
      const message = redactCredentialSyncError(
        extractUserFacingErrorDetail(error) || messages.modelSyncFailed,
        provider,
      )
      nextGroups[index] = {
        ...group,
        modelCatalogKnown: group.modelCatalogKnown === true || group.lastModelSyncStatus === 'ok',
        lastModelSyncAt: now(),
        lastModelSyncStatus: 'bad',
        lastModelSyncMessage: message,
        lastModelSyncCode: error instanceof ProviderOperationFailure ? error.code : 'unknown',
      }
    }
  }
  if (policy.strategy === 'parallel-balanced') {
    await runCredentialGroupSyncPool(groups, policy.concurrency ?? 3, async (group, index) => {
      if (!group.enabled) {
        nextGroups[index] = group
        return
      }
      if (index > 0) await wait(nextCredentialSyncDelay(policy, jitter), deps.signal)
      throwIfCredentialSyncAborted(deps.signal)
      await syncEnabledGroup(group, index)
    })
  } else {
    for (const [index, group] of groups.entries()) {
      if (!group.enabled) {
        nextGroups[index] = group
        continue
      }
      if (index > 0) await wait(nextCredentialSyncDelay(policy, jitter), deps.signal)
      throwIfCredentialSyncAborted(deps.signal)
      await syncEnabledGroup(group, index)
    }
  }

  for (const configs of syncedConfigsByGroup) {
    for (const config of configs ?? []) {
      configsById.set(config.id, config)
    }
  }
  // Failed and disabled keys retain their last catalog and its metadata, even
  // when another key successfully refreshes a different model list.
  const previousConfigs = new Map((provider.modelConfigs ?? []).map(config => [config.id, config]))
  for (const group of nextGroups) {
    for (const modelId of group.availableModels ?? []) {
      if (configsById.has(modelId)) continue
      const previous = previousConfigs.get(modelId)
      configsById.set(modelId, getModelConfig(modelId, provider.type, previous ? [previous] : []))
    }
  }
  // Manual models and alias targets may still use stored metadata without belonging to a key catalog.
  const configuredModelConfigs: AIModel[] = []
  for (const modelId of uniqueModelIds([
    ...(provider.manualModels ?? []), ...(provider.modelAliases ?? []).map(alias => alias.model),
  ])) {
    const previous = previousConfigs.get(modelId)
    if (previous && !configsById.has(modelId)) configuredModelConfigs.push(previous)
  }
  const modelConfigs = sortModelConfigs([...configsById.values(), ...configuredModelConfigs], provider.type)
  const synced = syncedConfigsByGroup.some(configs => configs !== undefined)
  const failureCodes = new Set(nextGroups.filter(group => group.enabled && group.lastModelSyncStatus === 'bad')
    .map(group => group.lastModelSyncCode))
  const syncCode = synced ? 'ok' : failureCodes.size === 1 ? [...failureCodes][0] ?? 'unknown' : 'unknown'
  const models = synced ? modelConfigs.map(config => config.id).filter(id => configsById.has(id)) : provider.models
  const merged: AIProvider = {
    ...provider,
    credentialGroups: nextGroups,
    models,
    modelConfigs: synced ? modelConfigs : provider.modelConfigs,
    modelAvailability: mergeCredentialModelAvailability(nextGroups),
    modelCatalogKnown: synced || provider.modelCatalogKnown === true || provider.lastModelSyncStatus === 'ok',
    lastModelSyncAt: now(),
    lastModelSyncStatus: synced ? 'ok' as const : 'bad' as const,
    lastModelSyncCode: syncCode,
    lastModelSyncMessage: nextGroups.map((group) => `${group.label}: ${group.lastModelSyncMessage ?? messages.notSynced}`).join('\n'),
  }
  const resolvedCapabilities = deps.resolveCapabilities?.(provider)
  return {
    ...merged,
    ...(resolvedCapabilities ? {
      capabilities: { ...resolvedCapabilities, ...provider.capabilities },
    } : provider.capabilities ? { capabilities: provider.capabilities } : {}),
  }
}

export function providerCredentialResult<T>(ok: boolean, message: string, data?: T): ProviderOperationResult<T> {
  return { ok, code: ok ? 'ok' : 'unknown', message, data }
}

async function fetchModelsForCredentialGroup(
  provider: AIProvider,
  group: ProviderCredentialGroup,
  deps: CredentialSyncDeps,
  requestCache: Map<string, Promise<Pick<AIModel, 'id' | 'name' | 'provider'>[] | AIModel[]>>
): Promise<Pick<AIModel, 'id' | 'name' | 'provider'>[] | AIModel[]> {
  const apiKey = group.apiKey?.trim() ?? ''
  if (!apiKey) throw new Error('The selected credential group has no credential')
  const cacheKey = `${provider.id}:${provider.type}:${provider.baseUrl ?? ''}:${provider.presetId ?? ''}:${apiKey}`
  const cached = requestCache.get(cacheKey)
  if (cached) return cached
  throwIfCredentialSyncAborted(deps.signal)
  const request = deps.fetchModels({ ...provider, apiKey, apiKeySource: group.source ?? { kind: 'group', groupId: group.id } }, group, deps.signal)
  requestCache.set(cacheKey, request)
  return request
}

async function runCredentialGroupSyncPool(
  groups: ProviderCredentialGroup[],
  concurrency: number,
  runGroup: (group: ProviderCredentialGroup, index: number) => Promise<void>
): Promise<void> {
  let nextIndex = 0
  const workerCount = Math.min(groups.length, Math.max(1, Math.floor(concurrency)))
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < groups.length) {
      const currentIndex = nextIndex
      nextIndex += 1
      await runGroup(groups[currentIndex], currentIndex)
    }
  }))
}

function nextCredentialSyncDelay(
  policy: NonNullable<AIProvider['syncPolicy']>,
  jitter: () => number
): number {
  const span = Math.max(0, policy.maxDelayMs - policy.minDelayMs)
  return Math.round(policy.minDelayMs + span * jitter())
}

function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
  let abort: (() => void) | undefined
  return new Promise<void>((resolve, reject) => {
    throwIfCredentialSyncAborted(signal)
    const timer = setExecutionTimeout(resolve, ms)
    if (!signal) return
    abort = () => {
      timer.cancel()
      reject(abortError())
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  }).finally(() => {
    if (abort) signal?.removeEventListener('abort', abort)
  })
}

function normalizeSyncConcurrency(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 3
  return Math.min(6, Math.max(1, Math.floor(value)))
}

function throwIfCredentialSyncAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError()
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function abortError(): Error {
  const error = new Error('Provider credential synchronization was cancelled')
  error.name = 'AbortError'
  return error
}

const defaultCredentialGroupMessages: ProviderCredentialGroupMessages = {
  defaultToken: 'Default credential',
  groupName: (index) => `Credential ${index}`,
  modelsFetched: (count) => `${count} models fetched`,
  modelSyncFailed: 'Model synchronization failed',
  notSynced: 'Not synchronized',
}

function resolveCredentialModelAlias(provider: Pick<AIProvider, 'modelAliases'>, model: string): string {
  const normalized = model.trim()
  if (!normalized) return model
  const match = provider.modelAliases?.find((item) =>
    item.alias?.trim().toLowerCase() === normalized.toLowerCase() && item.model?.trim(),
  )
  return match?.model.trim() || model
}

function clearHistoricalInjectedGroupModels(group: ProviderCredentialGroup, provider: AIProvider): string[] {
  const models = uniqueModelIds(group.availableModels ?? [])
  if (group.lastModelSyncStatus === 'ok' || group.modelCatalogKnown === true) return models
  if (provider.presetId === 'deepseek' || provider.detectedPresetId === 'deepseek' || provider.baseUrl?.toLowerCase().includes('api.deepseek.com')) {
    return models
  }
  const historical = new Set(['deepseek-v4-pro', 'deepseek-v4-flash'])
  const historicalSet = ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner']
  if (models.length === historicalSet.length && historicalSet.every((model) => models.some((item) => item.toLowerCase() === model))) return []
  return models.filter((model) => !historical.has(model.toLowerCase()))
}

function uniqueModelIds(models: readonly string[]): string[] {
  return Array.from(new Set(models.map((model) => model.trim()).filter(Boolean)))
}

function redactCredentialSyncError(message: string, provider: AIProvider): string {
  const ranges: [number, number][] = []
  const secrets = new Set([provider.apiKey, ...(provider.credentialGroups ?? []).map(group => group.apiKey ?? '')]
    .map(secret => secret.trim()).filter(Boolean))
  for (const secret of secrets) {
    let start = message.indexOf(secret)
    while (start !== -1) {
      ranges.push([start, start + secret.length])
      start = message.indexOf(secret, start + 1)
    }
  }
  // Find every match in the original detail so overlapping keys cannot expose a suffix.
  const merged: [number, number][] = []
  for (const range of ranges.sort((left, right) => left[0] - right[0])) {
    const previous = merged[merged.length - 1]
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1])
    else merged.push([...range])
  }
  let cursor = 0
  const safe: string[] = []
  for (const [start, end] of merged) {
    safe.push(message.slice(cursor, start), '[redacted]')
    cursor = end
  }
  safe.push(message.slice(cursor))
  return safe.join('')
}

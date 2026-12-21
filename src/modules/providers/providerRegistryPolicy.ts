import { safeProviderResponseJson, withProviderOperationTimeout } from './providerTransportUtils'
import type { AIProvider, ProviderCapabilities, ProviderPresetId, ProviderType, ProviderWireProtocol } from '@/types/providerContracts'
import { getProviderRequestHeaders } from './providerHeaders'
import { normalizeModelDiscoveryProvider, resolveProviderModelDiscoveryEndpoint } from './providerModelDiscoveryAdapter'
import { defaultOpenAICompatibleBaseUrl } from './providerRouteAssembly'
import { inferProviderWireProtocolFromBaseUrl, normalizeProviderIdentityMetadata } from './providerConfigPolicy'

export interface ProviderPresetDescriptor {
  id: ProviderPresetId
  name: string
  type: ProviderType
  baseUrl?: string
  aliases: string[]
  hostPatterns: RegExp[]
  capabilities: ProviderCapabilities
  defaultModels: string[]
}
export interface ProviderDetectionInput { baseUrl?: string; apiKey?: string; name?: string }
export interface ProviderDetectionResult { presetId: ProviderPresetId; wireProtocol?: ProviderWireProtocol; confidence: 'high' | 'medium' | 'low'; reason: string }
export interface ProviderProbeResult extends ProviderDetectionResult { ok: boolean; baseUrl?: string; endpoint?: string; status?: number }
export interface ProviderProbeOptions { fetch: typeof fetch; timeoutMs?: number; signal?: AbortSignal }
export interface ProviderRegistryMessages {
  detectedHost(value: string): string
  nameContains(name: string): string
  skCompatible(): string
  unknownCompatible(): string
  probeSkippedMissing(reason: string): string
  invalidConfiguration(messageKey: string, fallback: string): string
  probeSuccess(name: string): string
  probeMiss(reason: string): string
}
export interface ProviderRegistryPolicyDependencies {
  presets: readonly ProviderPresetDescriptor[]
  messages: ProviderRegistryMessages
  configurationIssue(baseUrl: string, apiKey: string): { code: string; message: string; messageKey?: string } | null
  normalizeSyncPolicy(policy: AIProvider['syncPolicy'] | undefined): NonNullable<AIProvider['syncPolicy']>
}

export function createProviderRegistryPolicy(dependencies: ProviderRegistryPolicyDependencies) {
  const fallbackPreset = () => dependencies.presets.find((item) => item.id === 'custom-endpoint')!
  function getPreset(id: ProviderPresetId | undefined): ProviderPresetDescriptor {
    return dependencies.presets.find((item) => item.id === id) ?? fallbackPreset()
  }
  function detect(input: ProviderDetectionInput): ProviderDetectionResult {
    const baseUrl = input.baseUrl?.trim() ?? ''
    const normalizedName = input.name?.toLowerCase() ?? ''
    const host = getHost(baseUrl)
    for (const item of dependencies.presets) {
      if (item.hostPatterns.some((pattern) => matchesRegistryHost(pattern, host))) {
        return { presetId: item.id, confidence: 'high', reason: dependencies.messages.detectedHost(host || baseUrl) }
      }
    }
    for (const item of dependencies.presets) {
      if (item.aliases.some((alias) => normalizedName.includes(alias))) {
        return { presetId: item.id, confidence: 'medium', reason: dependencies.messages.nameContains(item.name) }
      }
    }
    const wireProtocol = /\/anthropic(?:\/v1)?(?:\/|$)/i.test(baseUrl)
      ? 'anthropic-compatible'
      : 'openai-compatible'
    return /^sk-[\w-]+/i.test(input.apiKey ?? '')
      ? { presetId: 'custom-endpoint', wireProtocol, confidence: 'low', reason: dependencies.messages.skCompatible() }
      : { presetId: 'custom-endpoint', wireProtocol, confidence: 'low', reason: dependencies.messages.unknownCompatible() }
  }
  function apply<T extends Partial<AIProvider>>(provider: T, presetId: ProviderPresetId): T & Pick<AIProvider, 'type' | 'name' | 'models'> {
    const identity = normalizeProviderIdentityMetadata({ ...provider, presetId })
    const target = getPreset(identity.presetId)
    return {
      ...identity,
      detectionStatus: provider.detectionStatus ?? 'detected',
      type: target.type,
      name: provider.name?.trim() || target.name,
      baseUrl: provider.baseUrl ?? target.baseUrl,
      capabilities: { ...target.capabilities, ...provider.capabilities },
      syncPolicy: dependencies.normalizeSyncPolicy(provider.syncPolicy),
      models: Array.isArray(provider.models) ? provider.models : [],
    }
  }
  async function probe(input: ProviderDetectionInput, options: ProviderProbeOptions): Promise<ProviderProbeResult> {
    throwIfRegistryProbeAborted(options.signal)
    const heuristic = detect(input); const baseUrl = input.baseUrl?.trim(); const apiKey = input.apiKey?.trim()
    if (!baseUrl || !apiKey) return { ...heuristic, ok: false, reason: dependencies.messages.probeSkippedMissing(heuristic.reason) }
    const issue = dependencies.configurationIssue(baseUrl, apiKey)
    if (issue?.code === 'bad_base_url' || issue?.code === 'endpoint_unavailable') {
      return { ...heuristic, ok: false, reason: dependencies.messages.invalidConfiguration(issue.messageKey ?? issue.message, issue.message) }
    }
    const detectedPreset = getPreset(heuristic.presetId)
    const openAIPresetId = ['openai-compatible', 'xiaomi-mimo'].includes(detectedPreset.type)
      || (detectedPreset.type === 'openai' && heuristic.confidence === 'high') ? detectedPreset.id : 'custom-endpoint'
    const buildCandidate = (presetId: ProviderPresetId, wireProtocol?: ProviderWireProtocol) => {
      const provider = normalizeProviderIdentityMetadata({
        id: 'probe', type: getPreset(presetId).type, name: input.name?.trim() || 'Probe',
        apiKey, baseUrl: normalizeProbeConfigurationBaseUrl(baseUrl, getPreset(presetId)), models: [], enabled: false, presetId, detectedPresetId: presetId, wireProtocol,
      })
      // Probe the same model-list route and authentication that the selected configuration will use.
      const discoveryProvider = normalizeModelDiscoveryProvider(provider)
      const discoveryBaseUrl = normalizeProbeBaseUrl(defaultOpenAICompatibleBaseUrl(discoveryProvider))
      return {
        presetId, wireProtocol: provider.wireProtocol,
        baseUrl: provider.type === 'xiaomi-mimo' ? provider.baseUrl : defaultOpenAICompatibleBaseUrl(provider),
        catalogField: discoveryProvider.type === 'google' ? 'models' as const : 'data' as const,
        endpoint: resolveProviderModelDiscoveryEndpoint(discoveryProvider, discoveryBaseUrl),
        headers: getProviderRequestHeaders(discoveryProvider),
      }
    }
    const openAI = buildCandidate(openAIPresetId, 'openai-compatible')
    const anthropicCompatible = buildCandidate(detectedPreset.type === 'xiaomi-mimo' ? detectedPreset.id : 'custom-endpoint', 'anthropic-compatible')
    const anthropicNative = buildCandidate('anthropic')
    const google = buildCandidate('google')
    const candidates = heuristic.confidence === 'high' && detectedPreset.type === 'anthropic'
      ? [anthropicNative, openAI, anthropicCompatible, google]
      : heuristic.confidence === 'high' && detectedPreset.type === 'google'
        ? [google, openAI, anthropicCompatible, anthropicNative]
        : inferProviderWireProtocolFromBaseUrl(baseUrl) === 'anthropic-compatible'
          ? [anthropicCompatible, openAI, anthropicNative, google]
          : [openAI, anthropicCompatible, anthropicNative, google]
    for (const candidate of candidates) {
      throwIfRegistryProbeAborted(options.signal)
      const result = await probeModelsEndpoint(options.fetch, candidate.endpoint, candidate.headers, candidate.catalogField, options.timeoutMs ?? 6000, options.signal)
      throwIfRegistryProbeAborted(options.signal)
      if (!result.ok) continue
      return {
        presetId: candidate.presetId, wireProtocol: candidate.wireProtocol, baseUrl: candidate.baseUrl,
        confidence: candidate.presetId === heuristic.presetId && heuristic.confidence === 'high' ? 'high' : 'medium',
        reason: dependencies.messages.probeSuccess(getPreset(candidate.presetId).name), ok: true,
        endpoint: redactProbeEndpoint(candidate.endpoint), status: result.status,
      }
    }
    return { ...heuristic, ok: false, reason: dependencies.messages.probeMiss(heuristic.reason) }
  }
  return { getPreset, detect, apply, probe }
}

function throwIfRegistryProbeAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason !== undefined) throw signal.reason
  throw Object.assign(new Error('Provider interface probe cancelled'), { name: 'AbortError' })
}

async function probeModelsEndpoint(fetcher: typeof fetch, endpoint: string, headers: Record<string, string>, catalogField: 'data' | 'models', timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; status?: number }> {
  throwIfRegistryProbeAborted(signal)
  try {
    return await withProviderOperationTimeout(timeoutMs, signal, async (requestSignal, wait) => {
      const response = await wait(fetcher(endpoint, { method: 'GET', headers, signal: requestSignal, redirect: 'error' }).then(arrived => {
        if (requestSignal.aborted) {
          void arrived.body?.cancel().catch(() => undefined)
          throwIfRegistryProbeAborted(requestSignal)
        }
        return arrived
      }))
      try {
        throwIfRegistryProbeAborted(requestSignal)
        if (!response.ok || response.redirected) return { ok: false, status: response.status }
        const data: unknown = await wait(safeProviderResponseJson(response, requestSignal))
        throwIfRegistryProbeAborted(requestSignal)
        return { ok: isProbeModelCatalog(data, catalogField), status: response.status }
      } finally {
        if ((requestSignal.aborted || !response.ok) && !response.bodyUsed && !response.body?.locked) {
          void response.body?.cancel().catch(() => undefined)
        }
      }
    })
  } catch { throwIfRegistryProbeAborted(signal); return { ok: false } }
}
function isProbeModelCatalog(value: unknown, field: 'data' | 'models'): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const envelope = value as Record<string, unknown>
  if (envelope.error != null) return false
  const items = envelope[field]
  return Array.isArray(items) && items.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const id = (item as Record<string, unknown>)[field === 'models' ? 'name' : 'id']
    return typeof id === 'string' && !!id.trim() && id === id.trim() && !/[\u0000-\u001f]/u.test(id)
      && (field !== 'models' || /^models\/.+/.test(id))
  })
}
function getHost(value: string): string { try { return value.trim() ? new URL(normalizeProbeBaseUrl(value)).host : '' } catch { return '' } }
function matchesRegistryHost(pattern: RegExp, host: string): boolean {
  // Catalog patterns include domain suffixes, local host/port pairs and relay name labels.
  // Match those only inside the URL host, at label boundaries; a domain cannot have an extra suffix.
  const matcher = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '') + 'g')
  for (const match of host.matchAll(matcher)) {
    const matched = match[0]
    if (!matched) continue
    const before = host.slice(0, match.index), after = host.slice(match.index + matched.length)
    const domain = matched.includes('.') && !matched.endsWith('.')
    if (before && !matched.startsWith('.') && !(domain ? /\.$/ : /[.-]$/).test(before)) continue
    if (domain ? !after || /^:\d+$/.test(after) : !after || matched.endsWith('.') || /^[.:-]/.test(after)) return true
  }
  return false
}
function normalizeProbeConfigurationBaseUrl(value: string, preset: ProviderPresetDescriptor): string {
  const baseUrl = normalizeProbeBaseUrl(value)
  if (!['openai', 'anthropic', 'google'].includes(preset.type)) return baseUrl
  const url = new URL(baseUrl)
  const path = url.pathname.replace(/\/+$/, '')
  const parent = preset.type === 'google'
    ? path.replace(/\/models(?:\/[^/]+(?::(?:streamGenerateContent|generateContent))?)?$/i, '')
    : path.replace(/\/(?:chat\/completions|responses|messages|models)$/i, '')
  url.pathname = parent || new URL(preset.baseUrl!).pathname
  return url.toString().replace(/\/+$/, '')
}
function normalizeProbeBaseUrl(value: string): string { const trimmed = value.trim().replace(/\/+$/, ''); return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}` }
function redactProbeEndpoint(endpoint: string): string { return endpoint.replace(/([?&][^=&#]*(?:api[_-]?key|key|token|secret|password)[^=&#]*=)[^&#]+/gi, '$1[redacted]') }

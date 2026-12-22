import type { ModelRouteTarget } from '@/core/modelRoutingPlan'
import { getSettingsModelDisplayAlias, normalizeSettingsIdentityDisplayName } from '@/modules/settings'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import type { SettingsModelDisplayAlias } from '@/types/settingsContracts'
import type { AIProvider } from '@/types/providerContracts'
import { getProviderDisplayModel } from '@/utils/providerModels'

/** Reuse the same connection identity across models, routes and search within one catalog. */
export function createChatConnectionLabels(providers: readonly AIProvider[], fallbackName: string, unavailable: string) {
  const labels = new Map<string, string>()
  const connection = (id: string) => {
    const cached = labels.get(id)
    if (cached !== undefined) return cached
    const provider = providers.find(item => item.id === id)
    const label = provider ? resolveProviderConnectionLabel(provider, providers, fallbackName) : unavailable
    labels.set(id, label)
    return label
  }
  const target = ({ providerId, model }: ModelRouteTarget) => `${connection(providerId)} · ${model}`
  return { connection, target }
}

export function resolveChatAssistantDisplayName(assistantDisplayName: unknown): string | undefined {
  return normalizeSettingsIdentityDisplayName(assistantDisplayName)
}

export function resolveChatIdentityTitle(
  assistantDisplayName: unknown,
  fallback: string,
): string {
  return resolveChatAssistantDisplayName(assistantDisplayName) ?? fallback
}

export function resolveChatModelDisplayName(
  provider: AIProvider | undefined,
  modelId: string | null,
  aliases: readonly SettingsModelDisplayAlias[] | undefined,
): string {
  if (!modelId) return ''
  const alias = provider ? getSettingsModelDisplayAlias(aliases, provider.id, modelId) : undefined
  return alias ?? getProviderDisplayModel(provider, modelId)
}

export function getChatModelCanonicalDisplayName(provider: AIProvider | undefined, modelId: string | null): string {
  return getProviderDisplayModel(provider, modelId)
}

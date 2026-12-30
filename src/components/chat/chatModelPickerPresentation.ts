import { getPolicyAllowedProviderModels } from '@/bootstrap/providerModelAccess'
import { getSettingsModelIdentityKey, normalizeSettingsModelDisplayAliases, normalizeSettingsModelFavorites } from '@/modules/settings'
import type { AIProvider } from '@/types/providerContracts'
import type { SettingsModelDisplayAlias, SettingsModelFavorite } from '@/types/settingsContracts'
import { createProviderModelAliasResolver, createProviderModelDisplay } from '@/utils/providerModels'
import { normalizeSearchText } from '@/utils/text'
import { resolveProviderConnectionLabel, resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'

export type ChatModelPickerScope =
  | { kind: 'all' }
  | { kind: 'favorites' }
  | { kind: 'provider'; providerId: string }

export interface ChatModelPickerCandidate {
  key: string
  provider: AIProvider
  id: string
  upstreamModel: string
  sourceId: string
  displayName: string
  subtitle?: string
  searchText: string
}

export interface UnlistedModelFavorite extends SettingsModelFavorite {
  key: string
  displayName?: string
  connectionLabel: string
  searchText: string
}

function createDisplayAliasMap(aliases: readonly SettingsModelDisplayAlias[] | undefined) {
  return new Map(normalizeSettingsModelDisplayAliases(aliases)?.map((alias) => [
    getSettingsModelIdentityKey(alias.providerId, alias.modelId), alias.displayName,
  ]))
}

/** Search local catalog metadata once; capability/evidence projection is limited
 * to the visible page. Requested aliases stay separate from upstream targets. */
export function buildChatModelPickerCandidates(input: {
  providers: readonly AIProvider[]
  currentProviderId: string | null
  currentModel: string | null
  displayAliases?: readonly SettingsModelDisplayAlias[]
  providerFallbackName: string
}): ChatModelPickerCandidate[] {
  const displayAliases = createDisplayAliasMap(input.displayAliases)
  const candidates: ChatModelPickerCandidate[] = []
  const seen = new Set<string>()
  for (const provider of input.providers) {
    // Display cached and policy-blocked rows; selection and dispatch recheck
    // access independently. Catalog enumeration itself makes no network calls.
    const modelIds = getPolicyAllowedProviderModels(provider)
    if (provider.id === input.currentProviderId && input.currentModel) {
      const index = modelIds.indexOf(input.currentModel)
      if (index >= 0) modelIds.splice(index, 1)
      modelIds.unshift(input.currentModel)
    }
    const configs = new Map(provider.modelConfigs?.map((config) => [config.id, config]))
    const resolveAlias = createProviderModelAliasResolver(provider)
    const displayModel = createProviderModelDisplay(provider)
    const firstByName = new Map<string, ChatModelPickerCandidate>()
    const providerSearchText = `${resolveProviderDisplayName(provider, input.providerFallbackName)} ${provider.name} ${provider.id} ${provider.baseUrl ?? ''}`
    for (const id of modelIds) {
      const key = getSettingsModelIdentityKey(provider.id, id)
      const displayAliasKey = getSettingsModelIdentityKey(provider.id.trim(), id.trim())
      if (seen.has(key)) continue
      seen.add(key)
      const upstreamModel = resolveAlias(id)
      const config = configs.get(upstreamModel)
      const source = config?.upstreamProvider
      const displayName = displayAliases.get(displayAliasKey) ?? displayModel(id)
      const candidate: ChatModelPickerCandidate = {
        key, provider, id, upstreamModel, sourceId: source?.id ?? '', displayName,
        searchText: normalizeSearchText(
          `${providerSearchText} ${id} ${upstreamModel} ${config?.name ?? ''} ${displayName} ${source?.id ?? ''} ${source?.name ?? ''}`,
        ),
      }
      // Disambiguate before any filtering or pagination. Only labels are normalized;
      // the subtitle, selection and favorite all refer to the exact requested model.
      const nameKey = normalizeSearchText(displayName.normalize('NFC'))
      const first = firstByName.get(nameKey)
      if (first) {
        if (first.displayName !== first.id) first.subtitle = first.id
        if (displayName !== id) candidate.subtitle = id
      } else firstByName.set(nameKey, candidate)
      candidates.push(candidate)
    }
  }
  return candidates
}

/** Retain favorites removed from the catalog for explicit removal, never selection. */
export function buildUnlistedModelFavorites(input: {
  candidates: readonly ChatModelPickerCandidate[]
  providers: readonly AIProvider[]
  favorites: readonly SettingsModelFavorite[] | undefined
  displayAliases?: readonly SettingsModelDisplayAlias[]
  providerFallbackName: string
  missingConnectionLabel: string
}): UnlistedModelFavorite[] {
  const favorites = normalizeSettingsModelFavorites(input.favorites)
  if (!favorites?.length) return []
  const listed = new Set(input.candidates.map((item) => item.key))
  const providers = new Map(input.providers.map((provider) => [provider.id, provider]))
  const displayAliases = createDisplayAliasMap(input.displayAliases)
  return favorites.flatMap((favorite) => {
    const key = getSettingsModelIdentityKey(favorite.providerId, favorite.modelId)
    if (listed.has(key)) return []
    const provider = providers.get(favorite.providerId)
    const displayName = displayAliases.get(key)
    const connectionLabel = provider
      ? resolveProviderConnectionLabel(provider, input.providers, input.providerFallbackName)
      : `${input.missingConnectionLabel} · ${favorite.providerId}`
    return [{ ...favorite, key, displayName, connectionLabel, searchText: normalizeSearchText(
      `${connectionLabel} ${favorite.providerId} ${provider?.baseUrl ?? ''} ${favorite.modelId} ${displayName ?? ''}`,
    ) }]
  })
}

export function filterChatModelPickerCandidates(input: {
  candidates: readonly ChatModelPickerCandidate[]
  scope: ChatModelPickerScope
  query: string
  favorites?: readonly SettingsModelFavorite[]
  sourceId?: string | null
}): ChatModelPickerCandidate[] {
  const terms = normalizeSearchText(input.query).split(' ').filter(Boolean)
  const favoriteKeys = new Set(normalizeSettingsModelFavorites(input.favorites)?.map((item) => getSettingsModelIdentityKey(item.providerId, item.modelId)))
  return input.candidates.filter((candidate) => {
    if (input.scope.kind === 'provider') {
      if (candidate.provider.id !== input.scope.providerId) return false
      if (input.sourceId !== undefined && input.sourceId !== null && candidate.sourceId !== input.sourceId) return false
    }
    if (input.scope.kind === 'favorites' && !favoriteKeys.has(candidate.key)) return false
    return terms.every((term) => candidate.searchText.includes(term))
  })
}

export function sortChatModelPickerProviders(providers: readonly AIProvider[], currentProviderId: string | null, language?: string): AIProvider[] {
  return [...providers].sort((left, right) => {
    if (left.id === currentProviderId && right.id !== currentProviderId) return -1
    if (right.id === currentProviderId && left.id !== currentProviderId) return 1
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1
    return left.name.localeCompare(right.name, language) || left.id.localeCompare(right.id)
  })
}

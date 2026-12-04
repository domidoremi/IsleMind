import type { AIModel, AIProvider, ProviderCredentialGroup, ProviderCredentialSource } from '@/types/providerContracts'
import { failure, ProviderOperationFailure, success, type ProviderOperationResult } from './providerOperationResult'

export interface ProviderCredentialSynchronizationOptions {
  timeoutMs?: number
  signal?: AbortSignal
  assertCurrentConfiguration?(): void
  credentialSource?: ProviderCredentialSource
  forceRefresh?: boolean
}

export interface ProviderCredentialSynchronizationMessages {
  saveTokenGroupFirst: string
  defaultToken: string
  credentialGroupsSynced: string
}

export interface ProviderCredentialSynchronizationDependencies {
  getEnabledModels?(provider: AIProvider): string[]
  messages: ProviderCredentialSynchronizationMessages
  synchronize(
    provider: AIProvider,
    dependencies: {
      fetchModels(provider: AIProvider, group: ProviderCredentialGroup): Promise<AIModel[]>
      signal?: AbortSignal
      assertCurrentConfiguration?(): void
    },
  ): Promise<AIProvider>
  fetchModels(
    provider: AIProvider,
    apiKey: string,
    options: ProviderCredentialSynchronizationOptions,
  ): Promise<ProviderOperationResult<AIModel[]>>
}

export interface ProviderCredentialSynchronization {
  synchronize(
    provider: AIProvider,
    options?: ProviderCredentialSynchronizationOptions,
  ): Promise<ProviderOperationResult<AIProvider>>
}

/** Owns credential-group synchronization admission and result semantics. */
export function createProviderCredentialSynchronization(
  dependencies: ProviderCredentialSynchronizationDependencies,
): ProviderCredentialSynchronization {
  return {
    async synchronize(provider, options = {}) {
      // Capture before discovery. Newly discovered IDs remain unselected.
      const enabledModels = [...(provider.enabledModels ?? dependencies.getEnabledModels?.(provider) ?? [])]
      const groups = provider.credentialGroups?.filter(
        (group) => group.enabled && group.apiKey?.trim(),
      ) ?? []
      if (!groups.length && (provider.credentialGroups?.length || !provider.apiKey.trim())) {
        return failure('missing_key', dependencies.messages.saveTokenGroupFirst)
      }

      const savedTimeoutMs = provider.syncPolicy?.timeoutMs
      const timeoutMs = options.timeoutMs ?? (
        typeof savedTimeoutMs === 'number' && savedTimeoutMs > 0 && savedTimeoutMs <= 2_147_483_647
          ? savedTimeoutMs : undefined
      )
      const sourceGroups = groups.length
        ? provider.credentialGroups
        : [{
            id: 'default',
            label: dependencies.messages.defaultToken,
            enabled: true,
            apiKey: provider.apiKey,
            availableModels: provider.lastModelSyncStatus === 'ok' || provider.lastModelSyncStatus === 'bad'
              ? [...provider.models] : [],
            lastModelSyncStatus: provider.lastModelSyncStatus,
            modelCatalogKnown: provider.modelCatalogKnown === true || provider.lastModelSyncStatus === 'ok',
            source: provider.apiKeySource ?? { kind: 'primary' as const },
          }]
      const synchronized = await dependencies.synchronize(
        { ...provider, enabledModels, credentialGroups: sourceGroups },
        {
          fetchModels: async (source, group) => {
            const result = await dependencies.fetchModels(
              source,
              group.apiKey ?? '',
              { ...options, timeoutMs, forceRefresh: true, credentialSource: group.source ?? { kind: 'group', groupId: group.id } },
            )
            if (!result.ok && result.code !== 'empty_models') throw new ProviderOperationFailure(result.code, result.message)
            return result.data ?? []
          },
          signal: options.signal,
          assertCurrentConfiguration: options.assertCurrentConfiguration,
        },
      )
      return success(dependencies.messages.credentialGroupsSynced, synchronized)
    },
  }
}

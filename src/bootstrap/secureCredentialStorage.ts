import { createVerifiedSecureKeyValueStorage } from '@/core'
import { createProviderCredentialStorage, retireProviderCredentialRateLimits } from '@/modules/providers'
import { createExpoSecureKeyValueStoragePort } from '@/platform/secureStorage'
import type { AIProvider } from '@/types/providerContracts'

export const KNOWN_SEARCH_SECURE_KEYS = Object.freeze([
  'islemind.key.tavily',
  'islemind.key.google-search',
  'islemind.key.bing-search',
  'islemind.key.custom-search',
] as const)
export const OBSERVABILITY_SINK_API_KEY = 'islemind.key.observability-sink'

const rawSecureKeyValueStorage = createExpoSecureKeyValueStoragePort()

export const secureKeyValueStorage = createVerifiedSecureKeyValueStorage(rawSecureKeyValueStorage)
const providerCredentialListeners = new Map<string, Set<() => void>>()

/** Views observe key changes without receiving key values or persisted revisions. */
export function subscribeProviderCredentialChanges(providerId: string, listener: () => void): () => void {
  const listeners = providerCredentialListeners.get(providerId) ?? new Set<() => void>()
  providerCredentialListeners.set(providerId, listeners)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size && providerCredentialListeners.get(providerId) === listeners) providerCredentialListeners.delete(providerId)
  }
}

export const providerCredentialStorage = createProviderCredentialStorage(secureKeyValueStorage, {
  async withMutation(providerIds, mutate, changed) {
    const [{ withProviderModelAvailabilityChanges }, { providerHealthRepository }] = await Promise.all([
      import('./providerModelAvailabilityRuntime'), import('./providerHealthRepository'),
    ])
    await withProviderModelAvailabilityChanges(providerIds, async () => {
      for (const providerId of providerIds) for (const listener of [...(providerCredentialListeners.get(providerId) ?? [])]) {
        // An observational view cannot interrupt the verified secure write.
        try { listener() } catch { /* Keep the storage mutation authoritative. */ }
      }
      await mutate()
      retireProviderCredentialRateLimits(changed)
      // A health-storage fault must not report a completed secure write as failed.
      await providerHealthRepository.retireCredentialFailures(changed).catch(() => undefined)
    })
  },
})

/** A response from the old key cannot reapply health after its replacement commits. */
export async function runIfProviderCredentialCurrent(provider: Pick<AIProvider, 'id' | 'apiKey' | 'apiKeySource'> | undefined,
  work: () => void | Promise<void>): Promise<void> {
  const source = provider?.apiKeySource
  if (!provider || !source || source.kind === 'none' || !provider.apiKey.trim()) { await work(); return }
  await providerCredentialStorage.runIfCredentialCurrent({ providerId: provider.id,
    groupId: source.kind === 'group' ? source.groupId : undefined }, provider.apiKey, async () => { await work() })
}

export async function clearKnownSearchSecureKeys(): Promise<void> {
  await Promise.all(KNOWN_SEARCH_SECURE_KEYS.map((key) => secureKeyValueStorage.removeItem(key)))
}

export async function clearKnownObservabilitySecureKeys(): Promise<void> {
  await secureKeyValueStorage.removeItem(OBSERVABILITY_SINK_API_KEY)
}

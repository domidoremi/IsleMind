import { useEffect, useMemo, useState } from 'react'
import { countProviderCredentialsForModel } from '@/modules/providers'
import { subscribeProviderCredentialChanges } from '@/bootstrap/secureCredentialStorage'
import { useSettingsStore } from '@/store/settingsStore'
import type { ModelRouteTarget } from '@/core/modelRoutingPlan'
import type { AIProvider } from '@/types/providerContracts'

type CountResult = { status: 'ready'; count: number } | { status: 'failed' }

/** Read local credentials through the configuration fence; retain numbers only. */
export function useRoutingCredentialCounts(providers: readonly AIProvider[], targets: readonly ModelRouteTarget[]) {
  const hydrate = useSettingsStore(state => state.hydrateProviderKey)
  // Selection and priority edits can reorder rows without changing any count inputs.
  const targetKey = JSON.stringify(targets.map(({ providerId, model }) => [providerId, model] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  const requests = useMemo(() => {
    const byId = new Map(providers.map(provider => [provider.id, provider]))
    const routes = JSON.parse(targetKey) as [providerId: string, model: string][]
    return routes.flatMap(([providerId, model]) => {
      const provider = byId.get(providerId)
      return provider ? [{ provider, model }] : []
    })
  }, [providers, targetKey])
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ requests: typeof requests; revision: number; entries: Record<string, CountResult> }>()
  useEffect(() => {
    const controller = new AbortController()
    const unsubscribe = [...new Set(requests.map(({ provider }) => provider.id))]
      .map(providerId => subscribeProviderCredentialChanges(providerId, () => setRevision(value => value + 1)))
    let cursor = 0
    setResult({ requests, revision, entries: {} })
    async function worker() {
      while (!controller.signal.aborted && cursor < requests.length) {
        const { provider, model } = requests[cursor++]
        let entry: CountResult
        try {
          const keyed = await hydrate(provider.id, { providers: [provider], signal: controller.signal })
          entry = keyed ? { status: 'ready', count: countProviderCredentialsForModel(keyed, model) } : { status: 'failed' }
        } catch { entry = { status: 'failed' } }
        if (controller.signal.aborted) return
        setResult(current => current?.requests === requests && current.revision === revision
          ? { ...current, entries: { ...current.entries, [provider.id]: entry } } : current)
      }
    }
    for (let i = 0; i < Math.min(3, requests.length); i++) void worker()
    return () => {
      controller.abort()
      unsubscribe.forEach(stop => stop())
    }
  }, [hydrate, requests, revision])
  return { counts: result?.requests === requests && result.revision === revision ? result.entries : {}, retry: () => setRevision(value => value + 1) }
}

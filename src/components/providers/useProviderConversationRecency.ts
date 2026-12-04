import { useEffect, useMemo, useState } from 'react'
import { subscribeConversationRecordRemoval } from '@/presentation/features/conversations/conversationStorePersistenceCommand'

const EMPTY_RECENCY = new Map<string, number>()
const REMOVAL_REFRESH_DELAY_MS = 250

export function useProviderConversationRecency(enabled: boolean, providerIds: readonly string[]) {
  const scope = useMemo(() => JSON.stringify([...new Set(providerIds.filter(id => id !== 'local-setup'))].sort()), [providerIds])
  const [snapshot, setSnapshot] = useState<{ scope: string; byProvider: Map<string, number> }>()
  const [failedScope, setFailedScope] = useState<string>()
  const [request, setRequest] = useState(0)

  useEffect(() => {
    if (!enabled) {
      setSnapshot(undefined)
      setFailedScope(undefined)
      return
    }
    const ids = JSON.parse(scope) as string[]
    if (!ids.length) return
    let active = true
    let revision = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    async function load(readRevision: number) {
      setFailedScope(undefined)
      try {
        const { loadProviderConversationRecency } = await import('@/bootstrap/conversationPersistence')
        if (!active || revision !== readRevision) return
        const byProvider = await loadProviderConversationRecency(ids)
        if (active && revision === readRevision) setSnapshot({ scope, byProvider: new Map(byProvider) })
      } catch {
        if (active && revision === readRevision) setFailedScope(scope)
      }
    }

    const unsubscribe = subscribeConversationRecordRemoval(() => {
      const readRevision = ++revision
      setSnapshot(undefined)
      setFailedScope(undefined)
      clearTimeout(timer)
      timer = setTimeout(() => { void load(readRevision) }, REMOVAL_REFRESH_DELAY_MS)
    })
    void load(revision)
    return () => {
      active = false
      clearTimeout(timer)
      unsubscribe()
    }
  }, [enabled, request, scope])

  return {
    byProvider: enabled && snapshot?.scope === scope ? snapshot.byProvider : EMPTY_RECENCY,
    failed: enabled && failedScope === scope,
    retry: () => setRequest(value => value + 1),
  }
}

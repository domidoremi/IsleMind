import { useEffect, useState } from 'react'
import { loadContextCapacity, type ContextCapacityLoadResult } from '@/bootstrap/contextCapacityRuntime'

/** A hidden view passes no ID to cancel its read and discard the previous report. */
export function useRecordedContextCapacity(conversationId: string | undefined, load = loadContextCapacity, refresh = 0) {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ conversationId: string; result: ContextCapacityLoadResult }>()
  useEffect(() => {
    setLoaded(undefined)
    if (conversationId === undefined) return
    const controller = new AbortController()
    const { signal } = controller
    void load(conversationId, signal).then(result => {
      if (!signal.aborted) setLoaded({ conversationId, result })
    }, () => {
      if (!signal.aborted) setLoaded({ conversationId, result: { kind: 'unreadable' } })
    })
    return () => controller.abort()
  }, [conversationId, load, refresh, attempt])
  const capacity = loaded && loaded.conversationId === conversationId ? loaded.result : { kind: 'loading' as const }
  return [capacity, () => setAttempt(value => value + 1)] as const
}

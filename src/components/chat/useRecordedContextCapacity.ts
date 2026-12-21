import { useEffect, useState } from 'react'
import { loadContextCapacity, type ContextCapacityLoadResult } from '@/bootstrap/contextCapacityRuntime'

/** A report belongs to one conversation and one open view. */
export function useRecordedContextCapacity(conversationId: string, load = loadContextCapacity, refresh = 0) {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<{ conversationId: string; result: ContextCapacityLoadResult }>()
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoaded(undefined)
    void load(conversationId, signal).then(result => {
      if (!signal.aborted) setLoaded({ conversationId, result })
    }, () => {
      if (!signal.aborted) setLoaded({ conversationId, result: { kind: 'unreadable' } })
    })
    return () => controller.abort()
  }, [conversationId, load, refresh, attempt])
  const capacity = loaded?.conversationId === conversationId ? loaded.result : { kind: 'loading' as const }
  return [capacity, () => setAttempt(value => value + 1)] as const
}

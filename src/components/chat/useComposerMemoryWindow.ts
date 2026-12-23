import { useEffect, useMemo, useReducer } from 'react'
import { AppState } from 'react-native'

import { filterConversationMemories } from '@/modules/knowledge'
import type { ComposerSourceSnapshot } from './chatComposerSourceCache'

/** Keep the cached list aligned with SQLite's [validFrom, validUntil) search window. */
export function useComposerMemoryWindow(memories: ComposerSourceSnapshot['memories'], conversationId?: string) {
  const [revision, refresh] = useReducer(value => value + 1, 0)
  const scoped = useMemo(() => filterConversationMemories(memories, conversationId), [memories, conversationId])
  const current = useMemo(() => {
    const now = Date.now()
    let next = Infinity
    let timed = false
    const items = scoped.filter(({ status, validFrom, validUntil }) => {
      // Pending records are counted for review, never used as suggestions.
      if (status !== 'active' || (validFrom === undefined && validUntil === undefined)) return true
      timed = true
      if (validFrom !== undefined && now < validFrom) {
        next = Math.min(next, validFrom)
        return false
      }
      if (validUntil !== undefined) {
        if (now >= validUntil) return false
        next = Math.min(next, validUntil)
      }
      return true
    })
    return { items, next, timed }
  }, [scoped, revision])

  useEffect(() => {
    if (!current.timed) return
    const foreground = AppState.currentState !== 'background' && AppState.currentState !== 'inactive'
    const timer = foreground && Number.isFinite(current.next)
      ? setTimeout(refresh, Math.min(2_147_483_647, Math.max(0, current.next - Date.now())))
      : undefined
    const subscription = AppState.addEventListener('change', state => {
      clearTimeout(timer)
      if (state === 'active') refresh()
    })
    return () => {
      clearTimeout(timer)
      subscription.remove()
    }
  }, [current])

  return current.items
}

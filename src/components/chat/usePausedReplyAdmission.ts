import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { isConversationStoreRevisionCurrent } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { PausedConversationResponseIdentity } from '@/presentation/features/conversations/pausedConversationResponseAction'
import { useAvailableConversationRevision } from './useChatMessageLifetime'

// A row can disappear during selection or scrolling. Only the outstanding check
// owns this UI lock; the runtime still decides whether the run may continue.
const checking = new Set<string>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function notify() {
  for (const listener of listeners) listener()
}

export function usePausedReplyAdmission(conversationId: string, messageId: string, { runId, journalSequence }: PausedConversationResponseIdentity) {
  const revision = useAvailableConversationRevision()
  const target = useMemo(() => ({ key: JSON.stringify([revision, conversationId, messageId, runId, journalSequence]) }),
    [revision, conversationId, messageId, runId, journalSequence])
  const current = useRef<typeof target | null>(null)
  const [failure, setFailure] = useState<typeof target>()
  useLayoutEffect(() => {
    current.current = target
    return () => { current.current = null }
  }, [target])
  const isPending = () => checking.has(target.key)
  const pending = useSyncExternalStore(subscribe, isPending, isPending)

  async function resume(onPress: () => Promise<void>) {
    if (current.current !== target || revision === null || !isConversationStoreRevisionCurrent(revision) || isPending()) return
    checking.add(target.key)
    setFailure(undefined)
    try {
      notify()
      await onPress()
    } catch {
      if (current.current === target) setFailure(target)
    } finally {
      checking.delete(target.key)
      notify()
    }
  }
  return { resume, pending, disabled: pending || revision === null, failed: failure === target }
}

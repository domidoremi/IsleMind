import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'

import {
  abortOnConversationStoreRestore,
  getConversationStoreRestoreRevision,
  isConversationStoreRestoreBlocked,
  subscribeConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'

function availableRevision() {
  return isConversationStoreRestoreBlocked() ? null : getConversationStoreRestoreRevision()
}

export function useAvailableConversationRevision() {
  return useSyncExternalStore(subscribeConversationStoreRestore, availableRevision, availableRevision)
}

export function useChatMessageLifetime(active: boolean, conversationId: string | undefined) {
  const revision = useAvailableConversationRevision()
  const lifetime = useMemo(() => ({ controller: new AbortController(), revision }), [active, conversationId, revision])
  useLayoutEffect(() => {
    const controller = new AbortController()
    lifetime.controller.abort()
    lifetime.controller = controller
    if (!active || revision === null || revision !== availableRevision()) controller.abort()
    // Cancel pending dialogs and exports synchronously, before React renders the restored chat.
    const detach = controller.signal.aborted ? undefined : abortOnConversationStoreRestore(controller)
    return () => {
      detach?.()
      controller.abort()
    }
  }, [active, lifetime, revision])
  return lifetime
}

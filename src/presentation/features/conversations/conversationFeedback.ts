import { useChatStore } from '@/store/chatStore'

import { getConversationStoreRestoreRevision, isConversationStoreRevisionCurrent } from './conversationStorePersistenceCommand'

/** A restored conversation can reuse the same ID as the one that started the request. */
export function captureConversationFeedbackGuard(conversationId: string, signal?: AbortSignal): () => boolean {
  const revision = getConversationStoreRestoreRevision()
  return () => !signal?.aborted && isConversationStoreRevisionCurrent(revision)
    && useChatStore.getState().currentId === conversationId
}

// The command, workspace and task card can all observe the same failed Stop.
export function reportConversationStopFailure(conversationId: string, message: string) {
  const { error, errorOwner, setError } = useChatStore.getState()
  const restoreRevision = getConversationStoreRestoreRevision()
  if (error === message && errorOwner?.conversationId === conversationId && errorOwner.restoreRevision === restoreRevision) {
    return errorOwner
  }
  const owner = { conversationId, restoreRevision }
  setError(message, owner)
  return owner
}

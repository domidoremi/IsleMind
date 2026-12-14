import { useChatStore } from '@/store/chatStore'

import { getConversationStoreRestoreRevision, isConversationStoreRevisionCurrent } from './conversationStorePersistenceCommand'

/** A restored conversation can reuse the same ID as the one that started the request. */
export function captureConversationFeedbackGuard(conversationId: string, signal?: AbortSignal): () => boolean {
  const revision = getConversationStoreRestoreRevision()
  return () => !signal?.aborted && isConversationStoreRevisionCurrent(revision)
    && useChatStore.getState().currentId === conversationId
}

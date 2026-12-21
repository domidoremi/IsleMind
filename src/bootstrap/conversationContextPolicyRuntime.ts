import {
  applyConversationContextPolicy, createConversationContextPolicyCommand,
  projectConversationContextSummary, type ConversationContextSummary,
} from '@/modules/conversations'
import { throwIfAborted } from '@/core'
import type { Conversation } from '@/types/chatContracts'
import { isConversationLocked, lockConversation } from '@/services/conversationLock'
import { hasActiveStream } from '@/services/chatStreamLifecycle'
import { useChatStore } from '@/store/chatStore'
import { saveConversationRecord } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { conversationPersistence } from './conversationPersistence'

function findOpenConversation(id: string) {
  return useChatStore.getState().conversations.find(conversation => conversation.id === id)
}

/** Opening the editor needs no transcript. Saves and scene plans still use the full record. */
export async function loadConversationContextSummary(id: string, signal?: AbortSignal): Promise<ConversationContextSummary | undefined> {
  throwIfAborted(signal)
  const current = findOpenConversation(id)
  return current ? projectConversationContextSummary(current) : conversationPersistence.loadContextSummary(id, signal)
}

export async function loadConversationContextTarget(id: string): Promise<Conversation | undefined> {
  return findOpenConversation(id) ?? conversationPersistence.loadRecord(id)
}

export const saveConversationContextPolicy = createConversationContextPolicyCommand({
  readConversation: loadConversationContextTarget,
  isBusy: id => isConversationLocked(id) || hasActiveStream(id),
  isDraft: id => useChatStore.getState().draftConversationIds.has(id),
  acquireLock: lockConversation,
  persist: saveConversationRecord,
  publish(conversation) {
    useChatStore.setState(state => ({
      conversations: state.conversations.map(current => current.id === conversation.id
        ? applyConversationContextPolicy(current, conversation.contextPolicyOverride, conversation.updatedAt) : current),
    }))
  },
  now: Date.now,
})

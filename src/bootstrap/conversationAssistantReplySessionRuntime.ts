import { createAssistantConversationReplySessionRuntime } from '@/modules/assistant-runtime'
import { startConversationTaskActivity } from '@/modules/tasks'
import { projectConversationAssistantFailure } from '@/bootstrap/conversationAssistantMessageProjection'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { captureConversationRestoreWriteGuard } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { setActiveStream } from '@/services/chatStreamLifecycle'
import { isConversationLocked } from '@/services/conversationLock'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import type { Conversation } from '@/types/chatContracts'

function createMessageId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export const conversationAssistantReplySessionRuntime =
  createAssistantConversationReplySessionRuntime<Conversation>({
    captureStartGuard: captureConversationRestoreWriteGuard,
    stopConversationMessage,
    getConversation(conversationId, requiredMessageId) {
      if (isConversationLocked(conversationId)) return undefined
      const conversation = useChatStore.getState().conversations.find(
        (conversation) => conversation.id === conversationId,
      )
      if (requiredMessageId && !conversation?.messages.some(message =>
        message.id === requiredMessageId && message.role === 'assistant' && message.status === 'streaming')) return undefined
      return conversation
    },
    now: Date.now,
    generateId: createMessageId,
    deferPersistenceUntilAdmission: true,
    appendMessage(conversationId, message, options) {
      return useChatStore.getState().addMessage(conversationId, { ...message, usageAccounting: 'provider-attempts' }, options)
    },
    projectAppendFailure({ conversationId, assistantMessageId, error }) {
      projectConversationAssistantFailure({
        conversationId,
        assistantMessageId,
        content: error instanceof Error ? error.message : 'conversation_assistant_persistence_failed',
      })
    },
    startConversationTaskActivity,
    setStreaming(conversationId, assistantMessageId) {
      useChatStreamingStore
        .getState()
        .setStreaming(conversationId, assistantMessageId)
    },
    createRequestController: () => new AbortController(),
    setActiveStream,
  })

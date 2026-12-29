import { createAssistantConversationReplySessionRuntime, type AssistantConversationReplySessionInput } from '@/modules/assistant-runtime'
import { startConversationTaskActivity } from '@/modules/tasks'
import { projectConversationAssistantFailure } from '@/bootstrap/conversationAssistantMessageProjection'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { captureConversationRestoreWriteGuard } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { setActiveStream } from '@/services/chatStreamLifecycle'
import { isConversationLocked } from '@/services/conversationLock'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import type { Conversation, Message } from '@/types/chatContracts'

function createMessageId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function start(input: AssistantConversationReplySessionInput) {
  const read = () => useChatStore.getState().conversations.find(item => item.id === input.conversationId)
  const request = read()?.messages.findLast(message => message.role === 'user')
  let placeholder: Message | undefined

  return createAssistantConversationReplySessionRuntime<Conversation>({
    captureStartGuard: captureConversationRestoreWriteGuard,
    stopConversationMessage,
    getConversation(conversationId, requiredMessageId) {
      if (isConversationLocked(conversationId)) return undefined
      const conversation = read()
      if (!conversation || !request) return undefined
      if (requiredMessageId && (!placeholder || placeholder.status !== 'streaming'
        || !conversation.messages.includes(placeholder))) return undefined
      if (conversation.messages.findLast(message => message.role === 'user') !== request) {
        if (requiredMessageId) useChatStore.getState().removeMessage(conversationId, requiredMessageId)
        throw new Error('conversation_answer_target_changed')
      }
      return conversation
    },
    now: Date.now,
    generateId: createMessageId,
    deferPersistenceUntilAdmission: true,
    appendMessage(conversationId, message, options) {
      const writing = useChatStore.getState().addMessage(conversationId, { ...message, usageAccounting: 'provider-attempts' }, options)
      // The store adds lifecycle/version metadata synchronously. Only this
      // exact projection may be started or withdrawn when the write settles.
      placeholder = read()?.messages.findLast(item => item.id === message.id && item.role === 'assistant')
      return writing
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
  }).start(input)
}

export const conversationAssistantReplySessionRuntime = { start }

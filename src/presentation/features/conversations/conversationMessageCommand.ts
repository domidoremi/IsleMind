import { buildEstimatedUsage, estimateTextTokens } from '@/services/tokenUsage'
import { normalizeUserContent } from '@/services/chatMessageUtils'
import { useChatStore } from '@/store/chatStore'

import {
  createConversationMessageController,
  type ConversationMessageInput,
} from './conversationMessageController'
import { captureConversationMessageAttachments, dispatchConversationMessageRuntime } from './conversationMessageRuntimeBinding'

function createMessageId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

const controller = createConversationMessageController({
  prepareAttachments: captureConversationMessageAttachments,
  buildEstimatedUsage,
  createMessageId,
  dispatchLegacyMessage: dispatchConversationMessageRuntime,
  estimateTextTokens,
  normalizeContent: normalizeUserContent,
  now: () => Date.now(),
  store: {
    setError(error) {
      useChatStore.getState().setError(error)
    },
    commitUserMessage(conversationId, message) {
      return useChatStore.getState().commitUserMessage(conversationId, message)
    },
    getConversation(conversationId) {
      return useChatStore.getState().conversations.find((conversation) => conversation.id === conversationId)
    },
    getPendingHistoryRemoval(conversationId) {
      return useChatStore.getState().getPendingHistoryRemoval(conversationId)
    },
  },
})

export type { ConversationMessageInput }

export const sendConversationMessage = controller.send

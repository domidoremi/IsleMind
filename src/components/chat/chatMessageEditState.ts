import type { Attachment, Conversation, Message } from '@/types/chatContracts'

export function isUnfinishedReply(message: Message) {
  return message.role === 'assistant' && (message.status === 'streaming' || message.status === 'sending')
}

/** Keep consent tied to the exact suffix, without invalidating every streaming text update. */
export function matchesChatMessageEditRange(range: Message[], messages: Message[]) {
  const start = messages.length - range.length
  return start >= 0 && range.every((original, index) => {
    const current = messages[start + index]
    return current === original || (isUnfinishedReply(original) && current.role === 'assistant'
      && current.id === original.id && current.timestamp === original.timestamp && current.startedAt === original.startedAt
      && current.answerVersionOf === original.answerVersionOf)
  })
}

export interface ChatMessageEditPlan {
  messageId: string
  draft: {
    content: string
    attachments?: Attachment[]
  }
  retainedMessages: Message[]
  removedMessageIds: string[]
}

/**
 * Editing is a branch reset: the selected user message and every later turn
 * leave the persisted transcript, while the selected text becomes the draft.
 */
export function buildChatMessageEditPlan(
  conversation: Conversation,
  message: Message,
): ChatMessageEditPlan | null {
  if (message.role !== 'user') return null
  const messageIndex = conversation.messages.findIndex((item) => item.id === message.id)
  if (messageIndex < 0) return null

  return {
    messageId: message.id,
    draft: {
      content: message.content,
      attachments: message.attachments,
    },
    retainedMessages: conversation.messages.slice(0, messageIndex),
    removedMessageIds: conversation.messages.slice(messageIndex).map((item) => item.id),
  }
}

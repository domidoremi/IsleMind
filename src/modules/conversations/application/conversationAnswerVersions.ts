import type { Conversation, Message } from '@/types/chatContracts'
import { conversationAnswerGroups } from '../domain/conversationAnswerVersions'
import { assertReplyAttachmentsAvailable } from './conversationAttachmentPolicy'

export function appendConversationAnswerAttempt(
  conversation: Conversation, message: Message, targetMessageId?: string,
): Pick<Conversation, 'messages' | 'answerVersionSelections'> {
  if (!targetMessageId) return { messages: [...conversation.messages, message], answerVersionSelections: conversation.answerVersionSelections }
  const last = conversationAnswerGroups(conversation).at(-1)
  if (message.role !== 'assistant' || !last || last.selected.role !== 'assistant'
    || !last.messages.some(item => item.id === targetMessageId)
    || last.messages.some(item => item.status === 'streaming' || item.status === 'sending')
    || !conversation.messages.some(item => item.role === 'user')) {
    throw new Error('conversation_answer_target_changed')
  }
  assertReplyAttachmentsAvailable(conversation.messages)
  return {
    messages: [...conversation.messages, { ...message, answerVersionOf: last.rootId }],
    answerVersionSelections: conversation.answerVersionSelections,
  }
}

export function selectConversationAnswerVersion(conversation: Conversation, messageId: string): Conversation {
  if (conversation.messages.some(message => message.status === 'streaming' || message.status === 'sending')) return conversation
  const group = conversationAnswerGroups(conversation).find(item => item.messages.some(message => message.id === messageId))
  const message = group?.messages.find(item => item.id === messageId)
  if (!group || message?.role !== 'assistant' || message.status !== 'done' || group.selected.id === messageId) return conversation
  return { ...conversation, answerVersionSelections: { ...conversation.answerVersionSelections, [group.rootId]: messageId } }
}

/** Deletion/editing keeps surviving rows addressable without leaving an orphaned group. */
export function retainConversationMessages(conversation: Conversation, messages: Message[]): Pick<Conversation, 'messages' | 'answerVersionSelections'> {
  const retained = new Set(messages.map(message => message.id))
  const rootById = new Map<string, string>()
  const selections: Record<string, string> = {}
  for (const group of conversationAnswerGroups(conversation)) {
    const survivors = group.messages.filter(message => retained.has(message.id))
    const root = survivors[0]
    if (!root) continue
    for (const message of survivors) rootById.set(message.id, root.id)
    const selected = conversation.answerVersionSelections?.[group.rootId]
    if (selected && survivors.some(message => message.id === selected)) selections[root.id] = selected
  }
  return {
    messages: messages.map(message => {
      const rootId = rootById.get(message.id)
      const answerVersionOf = rootId && rootId !== message.id ? rootId : undefined
      if (message.answerVersionOf === answerVersionOf) return message
      const { answerVersionOf: _previous, ...rest } = message
      return answerVersionOf ? { ...rest, answerVersionOf } : rest
    }),
    ...(conversation.answerVersionSelections ? { answerVersionSelections: selections } : {}),
  }
}

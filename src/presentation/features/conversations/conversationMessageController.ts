import type { ConversationChatWorkflowRuntimeRequestedOutput } from '@/modules/tasks'
import type { Attachment, Conversation, Message, MessageUsage } from '@/types/chatContracts'
import { assertConversationUnlocked } from '@/services/conversationLock'
import { assertCapturedTextAttachments } from '@/modules/conversations'
import {
  captureConversationRestoreWriteGuard,
  readForConversationWrite,
} from './conversationStorePersistenceCommand'

export interface ConversationMessageInput {
  conversation: Conversation
  content: string
  attachments?: Attachment[]
  /** When supplied by the Composer, the durable message ID also acknowledges its draft submission. */
  draftSubmissionId?: string
  /** Acknowledges the saved user turn before reply startup. Does not acknowledge the reply. */
  onUserMessageCommitted?: (messageId: string) => void
  workflowId?: string
  requestedOutput?: ConversationChatWorkflowRuntimeRequestedOutput
}

export interface ConversationMessageStore {
  setError(error: string | null): void
  commitUserMessage(conversationId: string, message: Message): Promise<Conversation>
  getConversation(conversationId: string): Conversation | undefined
  getPendingHistoryRemoval(conversationId: string): Promise<unknown> | undefined
}

export interface ConversationMessageControllerDependencies {
  prepareAttachments?: (attachments: readonly Attachment[], options?: { signal?: AbortSignal }) => Promise<Attachment[]>
  buildEstimatedUsage(
    inputMessages: Pick<Message, 'role' | 'content' | 'attachments'>[],
    outputText: string,
  ): MessageUsage
  createMessageId(): string
  dispatchLegacyMessage(input: ConversationMessageInput): Promise<void>
  estimateTextTokens(text: string): number
  normalizeContent(content: string): string
  now(): number
  store: ConversationMessageStore
}

export interface ConversationMessageController {
  send(input: ConversationMessageInput): Promise<void>
}

/**
 * Presentation-owned message dispatch. Every accepted user turn is projected
 * once before it crosses the temporary legacy runtime boundary.
 */
export function createConversationMessageController(
  dependencies: ConversationMessageControllerDependencies,
): ConversationMessageController {
  return {
    async send(input) {
      const assertRestoreUnchanged = captureConversationRestoreWriteGuard()
      assertRestoreUnchanged()
      assertConversationUnlocked(input.conversation.id)
      const selected = input.attachments ?? []
      const { prepareAttachments } = dependencies
      const attachments = !prepareAttachments ? selected : selected.some(item => item.savedDocumentId !== undefined)
        ? await readForConversationWrite(signal => prepareAttachments(selected, { signal }))
        : await prepareAttachments(selected)
      assertRestoreUnchanged()
      assertConversationUnlocked(input.conversation.id)
      assertCapturedTextAttachments(attachments)
      const content = dependencies.normalizeContent(input.content)
      if (!content && attachments.length === 0) return

      const userMessage: Message = {
        id: input.draftSubmissionId ?? dependencies.createMessageId(),
        role: 'user',
        content,
        attachments,
        timestamp: dependencies.now(),
        status: 'done',
      }

      dependencies.store.setError(null)
      const committed = await dependencies.store.commitUserMessage(
        input.conversation.id,
        userMessage,
      )

      const projectedUserMessages = committed.messages.filter((message) => message.id === userMessage.id)
      if (projectedUserMessages.length !== 1 || projectedUserMessages[0] !== userMessage) {
        throw new Error('conversation_user_projection_missing')
      }

      // This submission is durable even if a subsequently queued history
      // removal prevents its reply from starting.
      input.onUserMessageCommitted?.(userMessage.id)
      while (true) {
        const removal = dependencies.store.getPendingHistoryRemoval(input.conversation.id)
        if (!removal) break
        await removal
      }
      assertRestoreUnchanged()
      assertConversationUnlocked(input.conversation.id)
      const current = dependencies.store.getConversation(input.conversation.id)
      if (!current?.messages.includes(userMessage)) throw new Error('conversation_user_projection_missing')
      if (current.messages.findLast(message => message.role === 'user') !== userMessage) {
        throw new Error('conversation_answer_target_changed')
      }

      await dependencies.dispatchLegacyMessage({
        conversation: current,
        content,
        attachments,
        ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
        ...(input.requestedOutput !== undefined ? { requestedOutput: input.requestedOutput } : {}),
      })
    },
  }
}

export interface AssistantConversationReplySessionConversationLike {
  readonly providerId: string | null
  readonly model: string | null
}

export interface AssistantConversationReplySessionMessage {
  readonly id: string
  readonly role: 'assistant'
  readonly providerId?: string
  readonly model?: string
  readonly content: ''
  readonly timestamp: number
  readonly status: 'streaming'
  readonly startedAt: number
}

export interface AssistantConversationReplySessionActivity {
  readonly kind: 'chat-turn'
  readonly conversationId: string
  readonly messageId: string
  readonly title: 'Chat reply'
  readonly metadata: {
    readonly providerId?: string
    readonly model?: string
  }
}

export interface AssistantConversationReplySessionRuntimeDependencies<
  TConversation extends AssistantConversationReplySessionConversationLike,
> {
  /** Captures the authority to start this reply across the Stop barrier. */
  captureStartGuard?(): () => void
  stopConversationMessage(conversationId: string): void | Promise<void>
  /** When supplied, the required message must still belong to the conversation. */
  getConversation(conversationId: string, requiredMessageId?: string): TConversation | undefined
  now(): number
  generateId(): string
  appendMessage(
    conversationId: string,
    message: AssistantConversationReplySessionMessage,
    options?: { readonly persist?: boolean; readonly answerVersionOf?: string },
  ): void | Promise<void>
  /**
   * Plain and Rich reply starts may defer the placeholder write until
   * provider admission has produced the normalized conversation. The
   * concrete store remains the owner of that write.
   */
  readonly deferPersistenceUntilAdmission?: boolean
  projectAppendFailure?(input: {
    readonly conversationId: string
    readonly assistantMessageId: string
    readonly error: unknown
  }): void
  startConversationTaskActivity(
    activity: AssistantConversationReplySessionActivity,
    startedAt: number,
  ): void
  setStreaming(conversationId: string, assistantMessageId: string): void
  createRequestController(): AbortController
  setActiveStream(
    conversationId: string,
    handle: {
      readonly controller: AbortController
      readonly messageId: string
    },
  ): void
}

export interface AssistantConversationReplySessionInput {
  readonly conversationId: string
  readonly answerVersionOf?: string
}

export interface AssistantConversationReplySessionMissing {
  readonly kind: 'missing'
  readonly reason: 'conversation_not_found'
  readonly conversationId: string
}

export interface AssistantConversationReplySessionReady<
  TConversation,
> {
  readonly kind: 'ready'
  readonly conversation: TConversation
  readonly message: AssistantConversationReplySessionMessage
  readonly requestController: AbortController
}

export type AssistantConversationReplySessionOutcome<TConversation> =
  | AssistantConversationReplySessionMissing
  | AssistantConversationReplySessionReady<TConversation>

/**
 * Initializes one observable assistant reply session while concrete
 * conversation, activity, streaming, and active-handle projections remain
 * composition-root concerns.
 */
export function createAssistantConversationReplySessionRuntime<
  TConversation extends AssistantConversationReplySessionConversationLike,
>(
  dependencies: AssistantConversationReplySessionRuntimeDependencies<
    TConversation
  >,
) {
  async function start(
    input: AssistantConversationReplySessionInput,
  ): Promise<AssistantConversationReplySessionOutcome<TConversation>> {
    const assertCanStart = dependencies.captureStartGuard?.()
    assertCanStart?.()
    await dependencies.stopConversationMessage(input.conversationId)
    assertCanStart?.()

    if (!dependencies.getConversation(input.conversationId)) {
      return {
        kind: 'missing',
        reason: 'conversation_not_found',
        conversationId: input.conversationId,
      }
    }

    const startedAt = dependencies.now()
    const message: AssistantConversationReplySessionMessage = {
      id: dependencies.generateId(),
      role: 'assistant',
      content: '',
      timestamp: startedAt,
      status: 'streaming',
      startedAt,
    }

    // The assistant placeholder is part of the durable turn boundary. The
    // runtime must not admit a provider or start an effect until its exact
    // store mutation has settled.
    try {
      await dependencies.appendMessage(
        input.conversationId,
        message,
        dependencies.deferPersistenceUntilAdmission || input.answerVersionOf
          ? {
              ...(dependencies.deferPersistenceUntilAdmission ? { persist: false } : {}),
              ...(input.answerVersionOf ? { answerVersionOf: input.answerVersionOf } : {}),
            }
          : undefined,
      )
    } catch (error) {
      // The local assistant projection already exists when its durable write
      // fails. Give bootstrap one chance to terminalize that projection before
      // propagating the exact persistence error to the caller.
      dependencies.projectAppendFailure?.({
        conversationId: input.conversationId,
        assistantMessageId: message.id,
        error,
      })
      throw error
    }

    // Stop may have settled before a portable restore acquired its write
    // barrier. Do not admit provider work if that barrier changed while the
    // placeholder append was pending.
    assertCanStart?.()

    // History can remove the conversation or its placeholder while the append settles.
    const conversation = dependencies.getConversation(input.conversationId, message.id)
    if (!conversation) {
      return {
        kind: 'missing',
        reason: 'conversation_not_found',
        conversationId: input.conversationId,
      }
    }
    dependencies.startConversationTaskActivity({
      kind: 'chat-turn',
      conversationId: input.conversationId,
      messageId: message.id,
      title: 'Chat reply',
      metadata: {
        providerId: conversation.providerId ?? undefined,
        model: conversation.model ?? undefined,
      },
    }, startedAt)
    dependencies.setStreaming(input.conversationId, message.id)
    const requestController = dependencies.createRequestController()
    dependencies.setActiveStream(input.conversationId, {
      controller: requestController,
      messageId: message.id,
    })

    return {
      kind: 'ready',
      conversation,
      message,
      requestController,
    }
  }

  return { start }
}

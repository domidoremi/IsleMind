import { selectConversationRequestMessages } from '../domain/conversationAnswerVersions'
import { buildConversationTerminalUsage, getMessageResponseText } from './conversationTerminalUsage'
import { snapshotPlainData, type Clock } from '@/core'
import type {
  AssistantChatWorkflowAssembledContext,
  AssistantChatWorkflowRunHandle,
  AssistantChatWorkflowRunRuntime,
  StartAssistantChatWorkflowRunInput,
} from '@/modules/assistant-runtime'
import type {
  ConversationChatWorkflowContextRetriever,
  ConversationChatWorkflowRuntimeInput,
  ConversationChatWorkflowRuntimeRequestedOutput,
  ConversationChatWorkflowRuntimeResolution,
  ConversationChatWorkflowRuntimeRunLimits,
  ConversationChatWorkflowRuntimeToolManifest,
  ConversationChatWorkflowRuntimeToolRequest,
  ConversationTaskCancellationAuthorityStatus,
  WorkflowCheckpointStore,
  WorkflowRuntimeBlockState,
} from '@/modules/tasks'
import type {
  Conversation,
  Message,
  MessageUsage,
  ResponseLifecycleStage,
} from '@/types/chatContracts'
import type { ChatErrorCode } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'

export interface ConversationChatWorkflowReplyStartOptions {
  explicitToolRequest?: ConversationChatWorkflowRuntimeToolRequest
  workflowId?: string
  requestedOutput?: ConversationChatWorkflowRuntimeRequestedOutput
  manifests?: ConversationChatWorkflowRuntimeToolManifest[]
  enabledWorkflowIds?: string[]
  blockedWorkflowStates?: WorkflowRuntimeBlockState[]
  limits?: Partial<ConversationChatWorkflowRuntimeRunLimits>
  userConfirmed?: boolean
}

export interface ConversationChatWorkflowReplyStartLifecycle {
  /** Refreshes confirmation admission after Stop, before projecting a reply. */
  canStart(): boolean | Promise<boolean>
  onReplyProjected(responseMessageId: string): boolean
}

export interface ConversationChatWorkflowReplyRuntime
  extends AssistantChatWorkflowRunRuntime<AssistantChatWorkflowAssembledContext> {
  workflowCheckpoints: WorkflowCheckpointStore
}

export interface ConversationChatWorkflowReplyRunStartInput extends Omit<
  StartAssistantChatWorkflowRunInput<AssistantChatWorkflowAssembledContext>,
  'cancellationSignal'
> {
  runtime: ConversationChatWorkflowReplyRuntime
  controller: AbortController
}

export interface ConversationChatWorkflowReplyActiveStream {
  controller: AbortController
  messageId: string
  done?: Promise<void>
  flush?: () => void
}

export interface ConversationChatWorkflowReplyActivityStartInput {
  kind: 'chat-workflow'
  conversationId: string
  messageId: string
  title: string
  metadata: {
    requestedOutput: ConversationChatWorkflowRuntimeRequestedOutput
  }
}

export interface ConversationChatWorkflowReplyActivityFinishUpdates {
  error?: string
  metadata?: Record<string, unknown>
}

export interface ConversationChatWorkflowReplyStartDependencies {
  clock: Clock
  createMessageId(): string
  createAbortController(): AbortController
  /** Captures the authority to start this reply across the Stop barrier. */
  captureStartGuard?(): () => void
  stopConversation(conversationId: string): void | Promise<void>
  addMessage(conversationId: string, message: Message): void
  projectLifecycleStage?(input: {
    conversationId: string
    assistantMessageId: string
    stage: ResponseLifecycleStage
  }): void
  getConversation(conversationId: string): Conversation | undefined
  getMessage(conversationId: string, messageId: string): Message | undefined
  updateMessage(
    conversationId: string,
    messageId: string,
    updates: Partial<Message>,
  ): void
  removeMessage(conversationId: string, messageId: string): void
  startConversationTaskActivity(input: ConversationChatWorkflowReplyActivityStartInput, now: number): void
  bindConversationTaskCancellation(input: {
    conversationId: string
    messageId: string
    assistantRunId: string
    requestCancellation(): Promise<ConversationTaskCancellationAuthorityStatus>
  }): () => void
  finishConversationTaskActivity(
    conversationId: string,
    messageId: string,
    status: 'done' | 'failed' | 'cancelled',
    updates?: ConversationChatWorkflowReplyActivityFinishUpdates,
  ): void
  getActiveStream(
    conversationId: string,
  ): ConversationChatWorkflowReplyActiveStream | undefined
  setActiveStream(
    conversationId: string,
    stream: ConversationChatWorkflowReplyActiveStream,
  ): void
  clearActiveStream(conversationId: string): void
  commitStreamingText(conversationId: string, messageId: string): void
  commitStreamingTraces(conversationId: string, messageId: string): void
  clearStreaming(conversationId: string, messageId: string): void
  readSettings(): Settings
  resolveRunLimits(settings: Settings): ConversationChatWorkflowRuntimeRunLimits
  retrieveContext: ConversationChatWorkflowContextRetriever
  createChatWorkflowRuntime(): ConversationChatWorkflowReplyRuntime
  startChatWorkflowRun(
    input: ConversationChatWorkflowReplyRunStartInput,
  ): AssistantChatWorkflowRunHandle
  resolveChatWorkflowReply(
    input: ConversationChatWorkflowRuntimeInput,
  ): Promise<ConversationChatWorkflowRuntimeResolution>
  startOrdinaryReply(conversationId: string): Promise<void>
  captureErrorVisibility?(conversationId: string): () => boolean
  classifyChatError(message: string): ChatErrorCode
  toUserFacingError(message: string): string
  sendFailedFallback(): string
  reportError(message: string): void
  buildEstimatedUsage(
    inputMessages: Message[],
    outputText: string,
  ): MessageUsage
  estimateTextTokens(text: string): number
}

export type ConversationChatWorkflowReplyStarter = (
  conversation: Conversation,
  content: string,
  options?: ConversationChatWorkflowReplyStartOptions,
  lifecycle?: ConversationChatWorkflowReplyStartLifecycle,
) => Promise<void>

/**
 * Starts one structured Chat workflow after presentation has projected the user turn.
 * Durable recovery remains owned by the injected Chat workflow runtime; this use case
 * never retries or replays workflow side effects.
 */
export function createConversationChatWorkflowReplyStarter(
  dependencies: ConversationChatWorkflowReplyStartDependencies,
): ConversationChatWorkflowReplyStarter {
  return async (
    conversation: Conversation,
    content: string,
    options: ConversationChatWorkflowReplyStartOptions = {},
    lifecycle?: ConversationChatWorkflowReplyStartLifecycle,
  ): Promise<void> => {
    const assertCanStart = dependencies.captureStartGuard?.()
    assertCanStart?.()
    const isVisible = dependencies.captureErrorVisibility?.(conversation.id)
    const reportError = (message: string) => {
      if (isVisible?.() !== false) dependencies.reportError(message)
    }
    const source = conversation
    const requestMessages = selectConversationRequestMessages(source)
    const reviewedRequestMessages = lifecycle ? snapshotPlainData(requestMessages) : undefined
    const requestMessage = requestMessages.findLast(message => message.role === 'user')
    const conversationMessageIds = requestMessages.map(message => message.id)
    const requestMessageId = requestMessage?.id
    const isCurrentRequest = () => {
      const current = dependencies.getConversation(source.id)
      if (!current) return false
      if (!lifecycle && current === source) return true
      const selected = selectConversationRequestMessages(current)
      // Stopping a previous reply can add a cancelled row to the selection.
      // Confirmed requests carry detached history with the old reply omitted.
      const latestUser = selected.findLast(message => message.role === 'user')
      let changed: boolean
      if (reviewedRequestMessages) {
        const retained = new Map(selected.map(message => [message.id, message]))
        changed = latestUser?.id !== requestMessageId || reviewedRequestMessages.some(message =>
          !sameRequestValue(message, retained.get(message.id)))
      } else {
        const retained = new Set(selected)
        changed = latestUser !== requestMessage || requestMessages.some(message => !retained.has(message))
      }
      if (changed) {
        throw new Error(dependencies.sendFailedFallback())
      }
      return true
    }
    if (!isCurrentRequest()) return
    conversation = snapshotPlainData(conversation)
    options = snapshotPlainData(options)
    const settings = snapshotPlainData(dependencies.readSettings())
    await dependencies.stopConversation(conversation.id)
    assertCanStart?.()
    if (!isCurrentRequest()) return
    if (lifecycle) {
      const admission = lifecycle.canStart()
      if ((typeof admission === 'boolean' ? admission : await admission) === false) return
      assertCanStart?.()
      if (!isCurrentRequest()) return
    }

    const startedAt = dependencies.clock.now()
    const assistantMessage: Message = {
      id: dependencies.createMessageId(),
      role: 'assistant',
      usageAccounting: 'provider-attempts',
      content: '',
      responseText: '',
      timestamp: startedAt,
      status: 'streaming',
      startedAt,
    }

    dependencies.addMessage(conversation.id, assistantMessage)
    let startedController: AbortController | undefined
    let releaseTaskCancellation = (): void => undefined

    try {
      if (lifecycle?.onReplyProjected(assistantMessage.id) === false) {
        dependencies.removeMessage(conversation.id, assistantMessage.id)
        return
      }
      dependencies.startConversationTaskActivity(
        {
          kind: 'chat-workflow',
          conversationId: conversation.id,
          messageId: assistantMessage.id,
          title: 'Chat workflow',
          metadata: { requestedOutput: options.requestedOutput ?? 'auto' },
        },
        startedAt,
      )

      const requestController = dependencies.createAbortController()
      startedController = requestController
      dependencies.setActiveStream(conversation.id, {
        controller: requestController,
        messageId: assistantMessage.id,
      })
      dependencies.projectLifecycleStage?.({
        conversationId: conversation.id,
        assistantMessageId: assistantMessage.id,
        stage: 'sending',
      })
      const runtime = dependencies.createChatWorkflowRuntime()
      dependencies.projectLifecycleStage?.({
        conversationId: conversation.id,
        assistantMessageId: assistantMessage.id,
        stage: 'waiting',
      })
      const handle = dependencies.startChatWorkflowRun({
        runtime,
        controller: requestController,
        conversationId: conversation.id,
        conversationMessageIds,
        ...(requestMessageId ? { requestMessageId } : {}),
        requestText: content,
        responseMessageId: assistantMessage.id,
        executor: {
          execute: async ({ run, signal }) => {
            dependencies.projectLifecycleStage?.({
              conversationId: conversation.id,
              assistantMessageId: assistantMessage.id,
              stage: 'working',
            })
            const resolution = await dependencies.resolveChatWorkflowReply({
              conversation,
              content,
              assistantRunId: run.id,
              workflowCheckpointStore: runtime.workflowCheckpoints,
              explicitToolRequest: options.explicitToolRequest,
              workflowId: options.workflowId,
              requestedOutput: options.requestedOutput,
              settings,
              manifests: options.manifests,
              enabledWorkflowIds: options.enabledWorkflowIds,
              blockedWorkflowStates: options.blockedWorkflowStates,
              limits: options.limits ?? dependencies.resolveRunLimits(settings),
              retrieveContext: dependencies.retrieveContext,
              startedAt,
              intentVisible: true,
              userConfirmed: options.userConfirmed,
              signal,
            })

            if (
              signal.aborted || isReplyCancelled(
                dependencies,
                conversation.id,
                assistantMessage.id,
                requestController,
              )
            ) {
              return { outputText: '', eventCount: 0 }
            }

            if (resolution.handled && resolution.patch) {
              projectChatWorkflowReplyPatch(
                dependencies,
                conversation.id,
                assistantMessage.id,
                resolution.patch,
              )
              const terminalStatus =
                resolution.patch.status === 'error'
                  ? 'failed'
                  : resolution.patch.status === 'cancelled'
                    ? 'cancelled'
                    : 'done'
              dependencies.finishConversationTaskActivity(
                conversation.id,
                assistantMessage.id,
                terminalStatus,
                {
                  ...(terminalStatus === 'failed'
                    ? { error: resolution.reply.content }
                    : {}),
                  metadata: { handled: true, assistantRunId: run.id },
                },
              )
              const workflowEventCount = resolution.reply.run?.steps.length ?? 0
              if (resolution.patch.status === 'error') {
                return {
                  outputText: resolution.reply.content,
                  eventCount: workflowEventCount,
                  outcome: 'failed' as const,
                  failureMessage: `Chat workflow failed: ${resolution.reply.failureCode ?? 'execution_failed'}.`,
                }
              }
              return {
                outputText: resolution.reply.content,
                eventCount: workflowEventCount,
                ...(resolution.patch.status === 'cancelled' ? { outcome: 'cancelled' as const } : {}),
              }
            }

            dependencies.clearActiveStream(conversation.id)
            dependencies.finishConversationTaskActivity(
              conversation.id,
              assistantMessage.id,
              'cancelled',
              {
                metadata: {
                  reason: 'delegated_to_chat_reply',
                  assistantRunId: run.id,
                },
              },
            )
            dependencies.removeMessage(conversation.id, assistantMessage.id)
            void dependencies
              .startOrdinaryReply(conversation.id)
              .catch((error: unknown) => {
                const message =
                  error instanceof Error
                    ? error.message
                    : dependencies.sendFailedFallback()
                reportError(message)
              })
            return { outputText: '', eventCount: 0 }
          },
        },
      })
      const streamDone = handle.completion.then(() => undefined, () => undefined)
      releaseTaskCancellation = dependencies.bindConversationTaskCancellation({
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        assistantRunId: handle.runId,
        requestCancellation: () => requestChatWorkflowCancellation(
          runtime,
          handle,
          requestController,
        ),
      })

      dependencies.setActiveStream(conversation.id, {
        controller: requestController,
        messageId: assistantMessage.id,
        done: streamDone,
      })
      const completed = await handle.completion
      // Runtime completion can precede the acknowledgement of runtime.cancel().
      if (
        (!completed.ok && completed.error.code === 'cancelled') ||
        (completed.ok && completed.value.status === 'cancelled')
      ) {
        finishCancelledReply(
          dependencies,
          conversation.id,
          assistantMessage.id,
          requestController,
          handle.runId,
        )
      } else if (
        !completed.ok &&
        !requestController.signal.aborted &&
        dependencies.getMessage(conversation.id, assistantMessage.id)
          ?.status === 'streaming'
      ) {
        finishWithError(
          dependencies,
          conversation.id,
          assistantMessage.id,
          dependencies.toUserFacingError(completed.error.message),
          dependencies.classifyChatError(completed.error.message),
          reportError,
        )
      }
    } catch (error) {
      if (
        startedController?.signal.aborted ||
        dependencies.getMessage(conversation.id, assistantMessage.id)
          ?.status === 'cancelled'
      ) {
        return
      }
      const message =
        error instanceof Error
          ? error.message
          : dependencies.sendFailedFallback()
      startedController?.abort()
      finishWithError(
        dependencies,
        conversation.id,
        assistantMessage.id,
        dependencies.toUserFacingError(message),
        dependencies.classifyChatError(message),
        reportError,
      )
    } finally {
      try {
        releaseTaskCancellation()
      } finally {
        const active = dependencies.getActiveStream(conversation.id)
        if (
          active?.messageId === assistantMessage.id &&
          active.controller === startedController
        ) {
          dependencies.clearActiveStream(conversation.id)
        }
      }
    }
  }
}

function sameRequestValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, index) => sameRequestValue(item, right[index]))
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length
    && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && sameRequestValue(a[key], b[key]))
}

async function requestChatWorkflowCancellation(
  runtime: ConversationChatWorkflowReplyRuntime,
  handle: AssistantChatWorkflowRunHandle,
  requestController: AbortController,
): Promise<ConversationTaskCancellationAuthorityStatus> {
  const requested = await runtime.cancel(handle.runId)
  if (!requested.ok) {
    if (requested.error.code === 'run_not_active') return 'unavailable'
    if (requested.error.code !== 'run_not_found') return 'failed'
  }

  requestController.abort()
  const completed = await handle.completion
  if (
    (!completed.ok && completed.error.code === 'cancelled')
    || (completed.ok && completed.value.status === 'cancelled')
  ) {
    return 'cancelled'
  }
  return requested.ok ? 'failed' : 'unavailable'
}

function projectChatWorkflowReplyPatch(
  dependencies: ConversationChatWorkflowReplyStartDependencies,
  conversationId: string,
  messageId: string,
  patch: NonNullable<ConversationChatWorkflowRuntimeResolution['patch']>,
): void {
  const durationMs = patch.durationMs ?? 0
  const currentUsage = dependencies.getMessage(conversationId, messageId)?.usage
  const usage = currentUsage?.source === 'provider' ? currentUsage : patch.usage
  dependencies.updateMessage(conversationId, messageId, {
    content: patch.content,
    responseText: patch.responseText,
    status: patch.status,
    errorCode: patch.errorCode,
    startedAt: Math.max(0, patch.completedAt - durationMs),
    completedAt: patch.completedAt,
    durationMs,
    reasoning: patch.reasoning,
    retrievalTrace: patch.retrievalTrace,
    toolCalls: patch.toolCalls,
    usage,
    usageAccounting: 'provider-attempts',
    estimatedTokens: usage ? usage.source === 'estimated' : undefined,
    tokenCount: usage?.outputTokens ?? patch.tokenCount,
  })
}

function finishCancelledReply(
  dependencies: ConversationChatWorkflowReplyStartDependencies,
  conversationId: string,
  messageId: string,
  controller: AbortController,
  assistantRunId: AssistantChatWorkflowRunHandle['runId'],
): void {
  if (dependencies.getMessage(conversationId, messageId)?.status !== 'streaming') return
  const active = dependencies.getActiveStream(conversationId)
  if (active?.messageId === messageId) {
    if (active.controller !== controller) return
    active.flush?.()
  }
  dependencies.commitStreamingText(conversationId, messageId)
  dependencies.commitStreamingTraces(conversationId, messageId)
  const current = dependencies.getMessage(conversationId, messageId)
  if (current?.status !== 'streaming') return
  const conversation = dependencies.getConversation(conversationId)
  const inputMessages = conversation ? selectConversationRequestMessages(conversation, messageId)
    .filter(message => message.status !== 'error') : []
  const outputText = getMessageResponseText(current)
  const completedAt = dependencies.clock.now()
  dependencies.updateMessage(conversationId, messageId, {
    status: 'cancelled',
    completedAt,
    durationMs: current.startedAt !== undefined ? completedAt - current.startedAt : current.durationMs,
    ...buildConversationTerminalUsage({
      outputText, providerUsage: current.usage,
      estimateUsage: () => dependencies.buildEstimatedUsage(inputMessages, outputText),
      estimateTextTokens: dependencies.estimateTextTokens,
    }),
  })
  dependencies.clearStreaming(conversationId, messageId)
  dependencies.finishConversationTaskActivity(conversationId, messageId, 'cancelled', {
    metadata: { assistantRunId },
  })
}

function finishWithError(
  dependencies: ConversationChatWorkflowReplyStartDependencies,
  conversationId: string,
  messageId: string,
  content: string,
  errorCode: ChatErrorCode,
  reportError: (message: string) => void,
): void {
  const active = dependencies.getActiveStream(conversationId)
  if (active?.messageId === messageId) {
    active.flush?.()
    dependencies.clearActiveStream(conversationId)
  }
  dependencies.commitStreamingText(conversationId, messageId)
  dependencies.commitStreamingTraces(conversationId, messageId)
  const current = dependencies.getMessage(conversationId, messageId)
  const conversation = dependencies.getConversation(conversationId)
  const inputMessages = conversation ? selectConversationRequestMessages(conversation, messageId)
    .filter(message => message.status !== 'error') : []
  const completedAt = dependencies.clock.now()
  const responseText = getMessageResponseText(current)
  const outputText = responseText || content || ''
  dependencies.updateMessage(conversationId, messageId, {
    status: 'error',
    content: outputText,
    responseText: outputText,
    errorCode,
    errorHasPartialResponse: Boolean(responseText),
    errorProviderId: undefined,
    completedAt,
    durationMs: current?.startedAt
      ? completedAt - current.startedAt
      : current?.durationMs,
    ...buildConversationTerminalUsage({
      outputText: responseText, providerUsage: current?.usage,
      estimateUsage: () => dependencies.buildEstimatedUsage(inputMessages, responseText),
      estimateTextTokens: dependencies.estimateTextTokens,
    }),
  })
  dependencies.clearStreaming(conversationId, messageId)
  dependencies.finishConversationTaskActivity(conversationId, messageId, 'failed', {
    error: content,
    metadata: { errorCode, providerId: undefined },
  })
  reportError(content)
}

function isReplyCancelled(
  dependencies: Pick<ConversationChatWorkflowReplyStartDependencies, 'getMessage'>,
  conversationId: string,
  messageId: string,
  controller: AbortController,
): boolean {
  if (controller.signal.aborted) return true
  return (
    dependencies.getMessage(conversationId, messageId)?.status === 'cancelled'
  )
}

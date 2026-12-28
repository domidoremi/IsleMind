import { assertReplyAttachmentsAvailable, buildConversationTerminalUsage, getMessageResponseText, conversationAnswerGroups, selectConversationRequestMessages } from '@/modules/conversations'
import type { Conversation, Message, MessageUsage } from '@/types/chatContracts'
import type { ProcessTrace } from '@/core'
import type { AssistantRun } from '@/modules/assistant-runtime'
import {
  captureConversationRestoreWriteGuard,
  getConversationStoreRestoreRevision,
  isConversationStoreRevisionCurrent,
} from './conversationStorePersistenceCommand'

export interface ConversationControlActiveStream {
  controller: AbortController
  messageId: string
  flush?: () => void
}

export interface ConversationControlDependencies {
  buildEstimatedUsage(inputMessages: Message[], outputText: string): MessageUsage
  cancelResponseRun(runId: AssistantRun['id']): Promise<AssistantRun>
  clearActiveStream(conversationId: string): void
  clearStreaming(conversationId: string, messageId: string): void
  commitStreamingBuffers(conversationId: string, messageId: string): void
  createRecoveredTrace(completedAt: number): ProcessTrace
  createStoppedTrace(completedAt: number): ProcessTrace
  estimateTextTokens(text: string): number
  finishCancelledTask(conversationId: string, messageId: string, reason: 'stale_stream_recovered' | 'user_stopped'): void
  flushStreamingMessage(conversationId: string, messageId: string): Promise<void>
  getActiveStream(conversationId: string): ConversationControlActiveStream | undefined
  getConversation(conversationId: string): Conversation | undefined
  getMessage(conversationId: string, messageId: string): Message | undefined
  getLatestResponseRun(conversationId: string, messageId: string): Promise<AssistantRun | undefined>
  hasActiveStream(conversationId: string): boolean
  isConversationCurrent(conversationId: string): boolean
  recoverProjection(run: AssistantRun, isCurrent: () => boolean): Promise<void>
  reportReplyStartFailure(kind: 'regenerate' | 'retry', error: unknown): void
  settleRunningTraces(
    conversationId: string,
    messageId: string,
    options: { fallbackStatus: ProcessTrace['status']; fallbackContent: string },
  ): void
  startAssistantReplyAfterHistoryProjection(conversationId: string, answerVersionOf?: string): Promise<void>
  traceText(key: 'recoveredEmpty' | 'recoveredStopped'): string
  updateMessage(conversationId: string, messageId: string, updates: Partial<Message>): void
  upsertTrace(conversationId: string, messageId: string, trace: ProcessTrace): void
  now(): number
}

export interface ConversationControlController {
  stop(conversationId: string): void | Promise<void>
  recoverStale(conversationId: string): Promise<void>
  retry(conversationId: string, assistantMessageId: string): Promise<void>
  regenerateLastAssistant(conversationId: string): Promise<void>
}

// A replacement stop invalidates feedback, not the rejection awaited by callers.
// Different lookups can reject with the very same error object.
const supersededStops = new WeakSet<Promise<void>>()

export function isSupersededConversationStop(operation: void | Promise<void>): boolean {
  return !!operation && supersededStops.has(operation)
}

// Regeneration can keep an older completed answer selected across many attempts.
// Only the attempt appended directly after the original tail belongs to this start.
export function captureConversationRestartCancellation(getConversation: () => Conversation | undefined) {
  const tail = getConversation()?.messages.at(-1)
  const previousId = tail?.id
  const rootId = tail?.answerVersionOf ?? previousId
  return () => {
    const messages = getConversation()?.messages
    if (!messages || !previousId) return false
    const index = messages.findLastIndex(message => message.id === previousId)
    const attempt = index < 0 ? undefined : messages[index + 1]
    return attempt?.status === 'cancelled' && attempt.answerVersionOf === rootId
  }
}

export function createConversationControlController(
  dependencies: ConversationControlDependencies,
): ConversationControlController {
  type StopTarget = { revision: number; messageId: string }
  const pendingStops = new Map<string, { target: StopTarget; operation: Promise<void> }>()
  const pendingRestarts = new Map<string, { revision: number; operation: Promise<void>; stopped: () => boolean }>()

  function stop(conversationId: string): void | Promise<void> {
    const active = dependencies.getActiveStream(conversationId)
    if (!active) {
      const revision = getConversationStoreRestoreRevision()
      const pending = pendingStops.get(conversationId)
      const message = dependencies.getConversation(conversationId)?.messages.findLast(
        (item) => item.role === 'assistant' && (item.status === 'streaming' || item.status === 'sending'),
      )
      if (pending?.target.revision === revision && (!message || pending.target.messageId === message.id)) return pending.operation
      if (!message) return
      const target = { revision, messageId: message.id }
      const stopping = stopRecoveredResponse(conversationId, target).finally(() => {
        if (pendingStops.get(conversationId)?.target === target) pendingStops.delete(conversationId)
        else supersededStops.add(stopping)
      })
      pendingStops.set(conversationId, { target, operation: stopping })
      return stopping
    }

    // Retire the old lookup even after this live stream has been cleared.
    pendingStops.delete(conversationId)
    // A terminal message can be visible before its stream handle settles.
    const status = dependencies.getMessage(conversationId, active.messageId)?.status
    if (status === 'streaming' || status === 'sending') {
      active.flush?.()
      dependencies.commitStreamingBuffers(conversationId, active.messageId)
    }
    active.controller.abort()
    const registered = dependencies.getActiveStream(conversationId)
    if (registered?.controller === active.controller && registered.messageId === active.messageId) {
      dependencies.clearActiveStream(conversationId)
    } else if (registered?.messageId === active.messageId) return

    const current = dependencies.getMessage(conversationId, active.messageId)
    if (!current || (current.status !== 'streaming' && current.status !== 'sending')) {
      dependencies.clearStreaming(conversationId, active.messageId)
      return
    }
    const conversation = dependencies.getConversation(conversationId)
    const inputMessages = conversation ? selectConversationRequestMessages(conversation, active.messageId)
      .filter(message => message.status !== 'error') : []
    const outputText = getMessageResponseText(current)
    const completedAt = dependencies.now()

    dependencies.updateMessage(conversationId, active.messageId, {
      status: 'cancelled',
      completedAt,
      durationMs: current.startedAt ? completedAt - current.startedAt : current.durationMs,
      ...buildConversationTerminalUsage({
        outputText, providerUsage: current.usage,
        estimateUsage: () => dependencies.buildEstimatedUsage(inputMessages, outputText),
        estimateTextTokens: dependencies.estimateTextTokens,
      }),
    })
    dependencies.clearStreaming(conversationId, active.messageId)
    dependencies.finishCancelledTask(conversationId, active.messageId, 'user_stopped')
    dependencies.upsertTrace(
      conversationId,
      active.messageId,
      dependencies.createStoppedTrace(completedAt),
    )
  }

  async function stopRecoveredResponse(conversationId: string, target: StopTarget): Promise<void> {
    const { messageId, revision } = target
    const assertRestoreUnchanged = captureConversationRestoreWriteGuard()
    assertRestoreUnchanged()
    const run = await dependencies.getLatestResponseRun(conversationId, messageId)
    const ownsTarget = () => pendingStops.get(conversationId)?.target === target && !dependencies.hasActiveStream(conversationId)
    const isCurrent = () => isConversationStoreRevisionCurrent(revision) && ownsTarget()
    const assertCanStop = () => {
      assertRestoreUnchanged()
      if (!ownsTarget()) throw new Error('conversation_stop_target_changed')
    }
    assertCanStop()
    const current = dependencies.getMessage(conversationId, messageId)
    if (!current || (current.status !== 'streaming' && current.status !== 'sending')) return
    if (!run) {
      await recoverMessages(conversationId, [messageId], isCurrent)
    } else {
      const terminal = run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled'
        ? run
        : await dependencies.cancelResponseRun(run.id)
      assertCanStop()
      // Cancellation must be acknowledged by the journal before the disposable
      // projection changes. This path never approves or resumes a model request.
      await dependencies.recoverProjection(terminal, isCurrent)
    }
    assertCanStop()
    const latest = dependencies.getMessage(conversationId, messageId)
    if (latest?.status === 'streaming' || latest?.status === 'sending') throw new Error('conversation_stop_not_acknowledged')
  }

  async function recoverStale(conversationId: string): Promise<void> {
    const revision = getConversationStoreRestoreRevision()
    const isCurrent = () => isConversationStoreRevisionCurrent(revision) && !dependencies.hasActiveStream(conversationId)
    if (!isCurrent()) return
    const conversation = dependencies.getConversation(conversationId)
    const staleMessageIds = conversation?.messages
      .filter((message) => message.role === 'assistant' && (message.status === 'streaming' || message.status === 'sending'))
      .map((message) => message.id) ?? []
    await recoverMessages(conversationId, staleMessageIds, isCurrent)
  }

  async function recoverMessages(conversationId: string, staleMessageIds: readonly string[], isCurrent: () => boolean): Promise<void> {
    for (const messageId of staleMessageIds) {
      // A newly registered live stream always wins over restart recovery.
      if (!isCurrent()) return

      // The journal can commit terminal output before its disposable message
      // projection. Consult its owner even for lazily loaded conversations;
      // absence from listRecoverable is not evidence of cancellation.
      const run = await dependencies.getLatestResponseRun(conversationId, messageId)
      if (!isCurrent()) return
      const latest = dependencies.getMessage(conversationId, messageId)
      if (!latest || (latest.status !== 'streaming' && latest.status !== 'sending')) continue
      if (run) {
        if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled' || run.status === 'paused') {
          await dependencies.recoverProjection(run, isCurrent)
        }
        // A nonterminal durable owner, including pending confirmation, is not
        // an orphan. Startup recovery (not presentation) owns its disposition.
        continue
      }

      // Commit buffered text and traces first, then re-read the message so the
      // cancelled projection and usage include every recovered partial chunk.
      dependencies.commitStreamingBuffers(conversationId, messageId)
      const currentConversation = dependencies.getConversation(conversationId)
      const current = dependencies.getMessage(conversationId, messageId)
      if (!current || (current.status !== 'streaming' && current.status !== 'sending')) continue

      const completedAt = dependencies.now()
      const outputText = getMessageResponseText(current)
      const inputMessages = currentConversation ? selectConversationRequestMessages(currentConversation, messageId)
        .filter(message => message.status !== 'error') : []
      dependencies.updateMessage(conversationId, messageId, {
        status: 'cancelled',
        responseText: outputText,
        content: outputText,
        completedAt,
        durationMs: current.startedAt ? completedAt - current.startedAt : current.durationMs,
        ...buildConversationTerminalUsage({
          outputText, providerUsage: current?.usage,
          estimateUsage: () => dependencies.buildEstimatedUsage(inputMessages, outputText),
          estimateTextTokens: dependencies.estimateTextTokens,
        }),
      })
      dependencies.upsertTrace(
        conversationId,
        messageId,
        dependencies.createRecoveredTrace(completedAt),
      )
      dependencies.settleRunningTraces(conversationId, messageId, {
        fallbackStatus: outputText.trim() ? 'done' : 'skipped',
        fallbackContent: outputText.trim()
          ? dependencies.traceText('recoveredStopped')
          : dependencies.traceText('recoveredEmpty'),
      })
      dependencies.finishCancelledTask(conversationId, messageId, 'stale_stream_recovered')
      await dependencies.flushStreamingMessage(conversationId, messageId)
    }
  }

  function restart(conversationId: string, messageId: string, kind: 'retry' | 'regenerate'): Promise<void> {
    const assertCanRestart = captureConversationRestoreWriteGuard()
    assertCanRestart()
    const revision = getConversationStoreRestoreRevision()
    const pending = pendingRestarts.get(conversationId)
    if (pending?.revision === revision && !pending.stopped()) return pending.operation
    const stopped = captureConversationRestartCancellation(() => dependencies.getConversation(conversationId))
    const operation = (async () => {
      const conversation = dependencies.getConversation(conversationId)
      if (!conversation) return
      const latest = conversationAnswerGroups(conversation).at(-1)
      if (!latest?.messages.some(message => message.id === messageId && message.role === 'assistant')) {
        throw new Error('conversation_retry_requires_branch')
      }
      const request = conversation.messages.findLast(message => message.role === 'user')
      if (!request) return
      const tailId = conversation.messages.at(-1)?.id
      assertReplyAttachmentsAvailable(conversation.messages)
      await stop(conversationId)
      assertCanRestart()
      // Stop can replace the answer's projection, but must not retarget the
      // restart to another question or let it stop a newer attempt.
      const current = dependencies.getConversation(conversationId)
      if (current?.messages.findLast(message => message.role === 'user') !== request
        || current.messages.at(-1)?.id !== tailId
        || !current.messages.some(message => message.id === messageId && message.role === 'assistant')) {
        throw new Error('conversation_answer_target_changed')
      }
      await dependencies.startAssistantReplyAfterHistoryProjection(conversationId, messageId)
    })().catch(error => {
      if (pendingRestarts.get(conversationId)?.operation === operation && isConversationStoreRevisionCurrent(revision)
        && dependencies.isConversationCurrent(conversationId) && !stopped()) {
        dependencies.reportReplyStartFailure(kind, error)
      }
      throw error
    }).finally(() => {
      if (pendingRestarts.get(conversationId)?.operation === operation) pendingRestarts.delete(conversationId)
    })
    pendingRestarts.set(conversationId, { revision, operation, stopped })
    return operation
  }

  async function retry(conversationId: string, assistantMessageId: string): Promise<void> {
    const message = dependencies.getMessage(conversationId, assistantMessageId)
    if (!message || message.role !== 'assistant') return
    await restart(conversationId, assistantMessageId, 'retry')
  }

  async function regenerateLastAssistant(conversationId: string): Promise<void> {
    const conversation = dependencies.getConversation(conversationId)
    if (!conversation) return
    const latest = conversationAnswerGroups(conversation).at(-1)?.selected
    if (latest?.role === 'assistant') await restart(conversationId, latest.id, 'regenerate')
  }

  return {
    stop,
    recoverStale,
    retry,
    regenerateLastAssistant,
  }
}

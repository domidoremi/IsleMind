import { buildConversationTerminalUsage, getMessageResponseText, conversationAnswerGroups, selectConversationRequestMessages } from '@/modules/conversations'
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

export function createConversationControlController(
  dependencies: ConversationControlDependencies,
): ConversationControlController {
  type PendingOperation = { revision: number; operation: Promise<void> }
  const pendingStops = new Map<string, PendingOperation>()
  const pendingRestarts = new Map<string, PendingOperation>()

  function stop(conversationId: string): void | Promise<void> {
    const revision = getConversationStoreRestoreRevision()
    const pending = pendingStops.get(conversationId)
    if (pending?.revision === revision) return pending.operation
    const active = dependencies.getActiveStream(conversationId)
    if (!active) {
      const message = dependencies.getConversation(conversationId)?.messages.findLast(
        (item) => item.role === 'assistant' && (item.status === 'streaming' || item.status === 'sending'),
      )
      if (!message) return
      const stopping = stopRecoveredResponse(conversationId, message.id, revision).finally(() => {
        if (pendingStops.get(conversationId)?.operation === stopping) pendingStops.delete(conversationId)
      })
      pendingStops.set(conversationId, { revision, operation: stopping })
      return stopping
    }

    // Drain both runner-level batching and the streaming store before reading
    // partial output for terminal usage accounting.
    active.flush?.()
    dependencies.commitStreamingBuffers(conversationId, active.messageId)
    active.controller.abort()
    dependencies.clearActiveStream(conversationId)

    const current = dependencies.getMessage(conversationId, active.messageId)
    const conversation = dependencies.getConversation(conversationId)
    const inputMessages = conversation ? selectConversationRequestMessages(conversation, active.messageId)
      .filter(message => message.status !== 'error') : []
    const outputText = getMessageResponseText(current)
    const completedAt = dependencies.now()

    dependencies.updateMessage(conversationId, active.messageId, {
      status: 'cancelled',
      completedAt,
      durationMs: current?.startedAt ? completedAt - current.startedAt : current?.durationMs,
      ...buildConversationTerminalUsage({
        outputText, providerUsage: current?.usage,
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

  async function stopRecoveredResponse(conversationId: string, messageId: string, revision: number): Promise<void> {
    const assertCanStop = captureConversationRestoreWriteGuard()
    assertCanStop()
    const run = await dependencies.getLatestResponseRun(conversationId, messageId)
    assertCanStop()
    // Recovery has no in-memory AbortController. Never substitute a newly
    // registered stream for the exact response selected by the user's Stop.
    if (dependencies.hasActiveStream(conversationId)) throw new Error('conversation_stop_target_changed')
    const current = dependencies.getMessage(conversationId, messageId)
    if (!current || (current.status !== 'streaming' && current.status !== 'sending')) return
    if (!run) {
      await recoverStale(conversationId)
    } else {
      const terminal = run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled'
        ? run
        : await dependencies.cancelResponseRun(run.id)
      assertCanStop()
      if (dependencies.hasActiveStream(conversationId)) throw new Error('conversation_stop_target_changed')
      // Cancellation must be acknowledged by the journal before the disposable
      // projection changes. This path never approves or resumes a model request.
      await dependencies.recoverProjection(terminal, () => isConversationStoreRevisionCurrent(revision) && !dependencies.hasActiveStream(conversationId))
    }
    assertCanStop()
    if (dependencies.hasActiveStream(conversationId)) throw new Error('conversation_stop_target_changed')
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
    if (pending?.revision === revision) return pending.operation
    const operation = (async () => {
      const conversation = dependencies.getConversation(conversationId)
      if (!conversation) return
      const latest = conversationAnswerGroups(conversation).at(-1)
      if (!latest?.messages.some(message => message.id === messageId && message.role === 'assistant')) {
        throw new Error('conversation_retry_requires_branch')
      }
      if (!conversation.messages.some(message => message.role === 'user')) return
      await stop(conversationId)
      assertCanRestart()
      // The append owner rechecks this exact target after asynchronous stop.
      // Old messages and their source/request identities are never removed.
      await dependencies.startAssistantReplyAfterHistoryProjection(conversationId, messageId)
    })().catch(error => {
      if (isConversationStoreRevisionCurrent(revision) && dependencies.isConversationCurrent(conversationId)) {
        dependencies.reportReplyStartFailure(kind, error)
      }
      throw error
    }).finally(() => {
      if (pendingRestarts.get(conversationId)?.operation === operation) pendingRestarts.delete(conversationId)
    })
    pendingRestarts.set(conversationId, { revision, operation })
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

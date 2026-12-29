import { st } from '@/i18n/service'
import { finishConversationTaskActivityForMessage } from '@/modules/tasks'
import {
  clearActiveStream,
  getActiveStream,
  hasActiveStream,
} from '@/services/chatStreamLifecycle'
import {
  completeTrace,
  sanitizeTrace,
  settleMessageTraces,
} from '@/services/chatTraceUtils'
import { buildEstimatedUsage, estimateTextTokens } from '@/services/tokenUsage'
import { isConversationLocked } from '@/services/conversationLock'
import { useChatStore } from '@/store/chatStore'
import {
  mergeMessageWithStreamingTraceSnapshot,
  useChatStreamingStore,
} from '@/store/chatStreamingStore'
import type { Message } from '@/types/chatContracts'
import { describeUserFacingError, type ProcessTrace } from '@/core'

import {
  createConversationControlController,
  isSupersededConversationStop,
} from './conversationControlController'
import { captureConversationFeedbackGuard, reportConversationStopFailure } from './conversationFeedback'
import { cancelConversationResponseRunRuntime, getLatestConversationResponseRunRuntime, resumePausedConversationResponseRuntime, startConversationReplyAfterHistoryProjectionRuntime } from './conversationMessageRuntimeBinding'
import { getPausedConversationResponseAction } from './pausedConversationResponseAction'
import { recoverChatProjection } from './plainChatProjection'

function createControlTraceId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function getConversationMessage(conversationId: string, messageId: string): Message | undefined {
  return useChatStore.getState().conversations
    .find((conversation) => conversation.id === conversationId)
    ?.messages.find((message) => message.id === messageId)
}

function hasLiveStreamingState(conversationId: string, messageId: string): boolean {
  return useChatStreamingStore.getState().activeStreams.get(`${conversationId}:${messageId}`) === true
}

function upsertConversationTrace(conversationId: string, messageId: string, trace: ProcessTrace): void {
  const safeTrace = sanitizeTrace(trace)
  if (hasLiveStreamingState(conversationId, messageId)) {
    useChatStreamingStore.getState().upsertTrace(conversationId, messageId, safeTrace)
    return
  }
  useChatStore.getState().upsertMessageTrace(conversationId, messageId, safeTrace)
}

function settleConversationRunningTraces(
  conversationId: string,
  messageId: string,
  options: { fallbackStatus: ProcessTrace['status']; fallbackContent: string },
): void {
  const message = getConversationMessage(conversationId, messageId)
  const snapshot = useChatStreamingStore.getState().getStreamingTraceSnapshot(conversationId, messageId)
  const merged = message ? mergeMessageWithStreamingTraceSnapshot(message, snapshot) : undefined
  for (const trace of settleMessageTraces(merged, options)) {
    upsertConversationTrace(conversationId, messageId, trace)
  }
}

const controller = createConversationControlController({
  buildEstimatedUsage,
  cancelResponseRun: cancelConversationResponseRunRuntime,
  clearActiveStream,
  clearStreaming(conversationId, messageId) {
    useChatStreamingStore.getState().clearStreaming(conversationId, messageId)
  },
  commitStreamingBuffers(conversationId, messageId) {
    const streamingStore = useChatStreamingStore.getState()
    streamingStore.commitStreamingText(conversationId, messageId)
    streamingStore.commitStreamingTraces(conversationId, messageId)
  },
  createRecoveredTrace(completedAt) {
    return completeTrace({
      id: createControlTraceId('recovered-stream'),
      type: 'system',
      title: st('chatRunner.trace.recoveredTitle'),
      content: st('chatRunner.trace.recoveredContent'),
      status: 'done',
      startedAt: completedAt,
    })
  },
  createStoppedTrace(completedAt) {
    return completeTrace({
      id: createControlTraceId('stop'),
      type: 'system',
      title: st('chatRunner.trace.stopTitle'),
      content: st('chatRunner.trace.stopContent'),
      status: 'done',
      startedAt: completedAt,
    })
  },
  estimateTextTokens,
  finishCancelledTask(conversationId, messageId, reason) {
    finishConversationTaskActivityForMessage(conversationId, messageId, 'cancelled', {
      metadata: { reason },
    })
  },
  flushStreamingMessage(conversationId, messageId) {
    return useChatStreamingStore.getState().flushStreamingMessage(conversationId, messageId)
  },
  getActiveStream,
  getConversation(conversationId) {
    return useChatStore.getState().conversations.find((conversation) => conversation.id === conversationId)
  },
  getMessage: getConversationMessage,
  getLatestResponseRun: getLatestConversationResponseRunRuntime,
  hasActiveStream,
  isConversationCurrent: conversationId => useChatStore.getState().currentId === conversationId,
  recoverProjection: recoverChatProjection,
  now: Date.now,
  reportReplyStartFailure(kind, error) {
    const fallbackKey = kind === 'retry' ? 'chatRunner.error.retryFailed' : 'chatRunner.error.regenerateFailed'
    useChatStore.getState().setError(describeUserFacingError(error, st, { headlineKey: fallbackKey }))
  },
  settleRunningTraces: settleConversationRunningTraces,
  startAssistantReplyAfterHistoryProjection: startConversationReplyAfterHistoryProjectionRuntime,
  traceText(key) {
    return st(key === 'recoveredStopped'
      ? 'chatRunner.trace.recoveredStopped'
      : 'chatRunner.trace.recoveredEmpty')
  },
  updateMessage(conversationId, messageId, updates) {
    useChatStore.getState().updateMessage(conversationId, messageId, updates)
  },
  upsertTrace: upsertConversationTrace,
})

export const stopConversationMessage = (conversationId: string): void | Promise<void> => {
  if (isConversationLocked(conversationId)) return
  const canReport = captureConversationFeedbackGuard(conversationId)
  const stopping = controller.stop(conversationId)
  // Shutdown callers may be synchronous; keep failures visible even when they
  // cannot await. Interactive callers still receive the original rejection.
  if (stopping) void stopping.catch(() => {
    if (!isSupersededConversationStop(stopping) && canReport()) reportConversationStopFailure(conversationId, st('chat.stopFailedMessage'))
  })
  return stopping
}
export const recoverStaleConversationMessages = controller.recoverStale
export const resumePausedConversationMessage = async (conversationId: string, message: Message): Promise<boolean> => {
  if (isConversationLocked(conversationId)) return false
  const identity = getPausedConversationResponseAction(message)
  if (!identity) return false
  return resumePausedConversationResponseRuntime(conversationId, message.id, identity)
}
export const retryConversationMessage = async (conversationId: string, assistantMessageId: string): Promise<void> => {
  if (isConversationLocked(conversationId)) return
  await controller.retry(conversationId, assistantMessageId)
}
export const regenerateLastConversationAssistant = async (conversationId: string): Promise<void> => {
  if (isConversationLocked(conversationId)) return
  await controller.regenerateLastAssistant(conversationId)
}

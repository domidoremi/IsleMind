import { useCallback, useEffect, useRef, type SetStateAction } from 'react'
import { Platform } from 'react-native'

import type { ConversationChatWorkflowRuntimeRequestedOutput } from '@/modules/tasks'
import type { Attachment, Conversation } from '@/types/chatContracts'
import { assertConversationUnlocked, isConversationLocked } from '@/services/conversationLock'
import { getActiveStream } from '@/services/chatStreamLifecycle'
import { captureResponseSteeringRuntime } from '@/presentation/features/conversations/conversationMessageRuntimeBinding'
import { deferConversationComposerDraft, holdQueuedConversationComposerDraft, subscribeConversationComposerDraftReset } from '@/presentation/features/conversations/conversationComposerDraftCommand'
import type { ConversationMessageInput } from '@/presentation/features/conversations/conversationMessageController'
import { getConversationStoreRestoreRevision } from '@/presentation/features/conversations/conversationStorePersistenceCommand'

import type { ComposerSendResult } from './composerDraftState'
import type { StreamingInputIntent, StreamingInputProcessing } from './StreamingIntentSheet'

const handledIntents = new WeakSet<IntentDraft>()
const dispatchedMessages = new WeakSet<PendingStreamingMessage>()
const admittingQueuedMessages = new Map<string, number>()
let resetEpoch = 0
subscribeConversationComposerDraftReset(() => { resetEpoch += 1 })

export interface PendingStreamingMessage {
  conversationId: string
  isCurrent?: () => boolean
  draftSubmissionId?: string
  intent: Exclude<StreamingInputIntent, 'interrupt'>
  content: string
  attachments: Attachment[]
  requestedOutput: ConversationChatWorkflowRuntimeRequestedOutput
  releaseDraft?: (committed?: boolean) => void
  holdForCommit?: () => () => void
}

export interface IntentDraft {
  conversationId: string
  isCurrent?: () => boolean
  draftSubmissionId?: string
  content: string
  attachments: Attachment[]
  requestedOutput: ConversationChatWorkflowRuntimeRequestedOutput
  processing?: StreamingInputProcessing
  steer?: (text: string) => Promise<boolean>
  settle: (result: StreamingIntentResult) => void
}

type StreamingIntentResult = ComposerSendResult | { error: unknown }

type ApplyStarterDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void

type ReportReplyStartFailure = (conversationId: string) => void
type SendStreamingMessage = (input: ConversationMessageInput) => Promise<void>

type ScrollToLatestMessage = (
  animated?: boolean,
  delay?: number,
  options?: { replacePending?: boolean; force?: boolean }
) => void

export interface ChatStreamingSubmitActions {
  submit: (content: string, attachments: Attachment[], draftSubmissionId?: string, onCommitted?: () => void) => Promise<ComposerSendResult>
  submitWhileStreaming: ChatStreamingSubmitActions['submit']
  cancelStreamingIntent: () => boolean
  applyStreamingIntent: (intent: StreamingInputIntent) => boolean
}

export function createStreamingIntentDraft(draft: Omit<IntentDraft, 'isCurrent' | 'processing'>): IntentDraft {
  const result: IntentDraft = { ...draft, attachments: [...draft.attachments] }
  if (draft.attachments.length || draft.requestedOutput !== 'reply' || !draft.content.trim() || draft.content.length > 8_000) return result
  const stream = getActiveStream(draft.conversationId)
  if (!stream || stream.controller.signal.aborted) return result
  const send = captureResponseSteeringRuntime(draft.conversationId, stream.messageId)
  const revision = getConversationStoreRestoreRevision()
  if (send) result.steer = async text => getActiveStream(draft.conversationId) === stream && !stream.controller.signal.aborted
    && revision === getConversationStoreRestoreRevision() && send(text)
  return result
}

export function cancelStreamingIntentDraft({
  draft,
  setIntentDraft,
}: {
  draft: IntentDraft | null
  setIntentDraft: (draft: IntentDraft | null) => void
}): boolean {
  if (!draft || draft.processing || draft.isCurrent?.() === false || handledIntents.has(draft)) return false
  handledIntents.add(draft)
  setIntentDraft(null)
  draft.settle(false)
  return true
}

export async function sendActiveChatMessage({
  attachments,
  content,
  conversation,
  draftSubmissionId,
  fromQueue = false,
  onCommitted,
  onReplyStartFailure,
  requestedOutput,
  scrollToLatestMessage,
  sendMessage,
}: {
  attachments: Attachment[]
  content: string
  conversation: Conversation
  draftSubmissionId?: string
  fromQueue?: boolean
  onCommitted?: () => void
  onReplyStartFailure?: ReportReplyStartFailure
  requestedOutput: ConversationChatWorkflowRuntimeRequestedOutput
  scrollToLatestMessage?: ScrollToLatestMessage
  sendMessage: SendStreamingMessage
}): Promise<ComposerSendResult> {
  // A lock acquired after render must reject so the optimistic draft is restored.
  const conversationId = conversation.id
  assertConversationUnlocked(conversationId)
  // A restore cancels pending attachment reads. They can no longer commit to the restored history.
  const restoreRevision = getConversationStoreRestoreRevision()
  if (admittingQueuedMessages.get(conversationId) === restoreRevision) throw new Error('streaming_draft_already_pending')
  if (fromQueue) admittingQueuedMessages.set(conversationId, restoreRevision)
  const epoch = resetEpoch
  let committed = false
  try {
    scrollToLatestMessage?.(false, 0, { force: true, replacePending: true })
    await sendMessage({
      conversation, content, attachments, requestedOutput, ...(draftSubmissionId ? { draftSubmissionId } : {}),
      onUserMessageCommitted(messageId) {
        if (committed || (draftSubmissionId && messageId !== draftSubmissionId)) return
        committed = true
        onCommitted?.()
      },
    })
  } catch (error) {
    if (!committed) throw error
    if (epoch === resetEpoch && restoreRevision === getConversationStoreRestoreRevision()) {
      // Feedback cannot turn a committed message back into an unsent draft.
      try { onReplyStartFailure?.(conversationId) } catch { /* The user turn is already saved. */ }
    }
  } finally {
    if (fromQueue && admittingQueuedMessages.get(conversationId) === restoreRevision) admittingQueuedMessages.delete(conversationId)
  }
  if (!committed) return false
}

export function cancelPendingStreamingMessage({ pending, onApplyStarter, setPendingStreamingMessage }: {
  pending: PendingStreamingMessage | null
  onApplyStarter: ApplyStarterDraft
  setPendingStreamingMessage: (message: PendingStreamingMessage | null) => void
}): boolean {
  if (!pending || pending.isCurrent?.() === false || dispatchedMessages.has(pending)) return false
  dispatchedMessages.add(pending)
  setPendingStreamingMessage(null)
  if (pending.releaseDraft) pending.releaseDraft()
  else onApplyStarter(pending.content, pending.attachments, true)
  return true
}

export function usePendingStreamingMessageDispatch({
  active,
  conversation,
  isStreaming,
  onApplyStarter,
  onReplyStartFailure,
  onSendFailure,
  pendingStreamingMessage,
  sendMessage,
  setPendingStreamingMessage,
}: {
  active: boolean
  conversation: Conversation | null | undefined
  isStreaming: boolean
  onApplyStarter: ApplyStarterDraft
  onReplyStartFailure?: ReportReplyStartFailure
  onSendFailure?: (saved: boolean) => void
  pendingStreamingMessage: PendingStreamingMessage | null
  sendMessage: SendStreamingMessage
  setPendingStreamingMessage: (message: PendingStreamingMessage | null) => void
}) {
  const foreground = useRef({ active, conversationId: conversation?.id })
  foreground.current = { active, conversationId: conversation?.id }
  useEffect(() => {
    foreground.current = { active, conversationId: conversation?.id }
    return () => { foreground.current.active = false }
  }, [active, conversation?.id])
  useEffect(() => {
    if (!active) return
    if (isStreaming || !pendingStreamingMessage || !conversation
      || pendingStreamingMessage.conversationId !== conversation.id
      || pendingStreamingMessage.isCurrent?.() === false
      || dispatchedMessages.has(pendingStreamingMessage)) return
    // A paused reply is not streaming, but committing another turn would prevent resuming it.
    const latest = conversation.messages.findLast(message => message.status !== 'cancelled')
    if (latest?.role === 'assistant' && (latest.status === 'streaming' || latest.status === 'sending')) return
    const queued = pendingStreamingMessage
    const epoch = resetEpoch
    const restoreRevision = getConversationStoreRestoreRevision()
    dispatchedMessages.add(queued)
    const releaseClaim = queued.holdForCommit?.()
    setPendingStreamingMessage(null)
    const isCurrent = () => epoch === resetEpoch && queued.isCurrent?.() !== false
    const isVisible = () => foreground.current.active && foreground.current.conversationId === queued.conversationId
      && restoreRevision === getConversationStoreRestoreRevision()
    const restore = async () => {
      if (queued.releaseDraft) {
        queued.releaseDraft()
        if (isCurrent() && isVisible()) onSendFailure?.(true)
        return
      }
      if (!isCurrent()) return
      const saved = !!queued.draftSubmissionId && await deferConversationComposerDraft(
        queued.conversationId, queued.draftSubmissionId, queued.content, queued.attachments, isCurrent,
      )
      if (!isCurrent()) return
      if (!saved) onApplyStarter(queued.content, queued.attachments, true)
      if (isVisible()) onSendFailure?.(saved)
    }
    void sendActiveChatMessage({
      conversation,
      content: queued.content,
      attachments: queued.attachments,
      draftSubmissionId: queued.draftSubmissionId,
      fromQueue: true,
      onCommitted: queued.releaseDraft ? () => queued.releaseDraft?.(true) : releaseClaim,
      onReplyStartFailure: id => { if (isCurrent() && isVisible()) onReplyStartFailure?.(id) },
      requestedOutput: queued.requestedOutput,
      sendMessage,
    }).then(result => { if (result === false) return restore() }, restore).finally(releaseClaim)
  }, [active, conversation, isStreaming, onApplyStarter, onReplyStartFailure, onSendFailure, pendingStreamingMessage, sendMessage, setPendingStreamingMessage])
}

export function useChatStreamingSubmitActions({
  conversation,
  getLatestConversation,
  intentDraft,
  onReplyStartFailure,
  requestedOutput,
  scrollToLatestMessage,
  sendMessage,
  setIntentDraft,
  setPendingStreamingMessage,
  stopStreaming,
}: {
  conversation: Conversation
  getLatestConversation: (conversationId: string) => Conversation | undefined
  intentDraft: IntentDraft | null
  onReplyStartFailure?: ReportReplyStartFailure
  requestedOutput: ConversationChatWorkflowRuntimeRequestedOutput
  scrollToLatestMessage: ScrollToLatestMessage
  sendMessage: SendStreamingMessage
  setIntentDraft: (draft: SetStateAction<IntentDraft | null>) => void
  setPendingStreamingMessage: (message: PendingStreamingMessage | null) => void
  stopStreaming: (conversationId: string) => boolean | void | Promise<boolean | void>
}): ChatStreamingSubmitActions {
  const scrollToSubmitTarget = useCallback(() => {
    scrollToLatestMessage(false, 0, { force: true, replacePending: true })
  }, [scrollToLatestMessage])

  const submit = useCallback((content: string, attachments: Attachment[], draftSubmissionId?: string, onCommitted?: () => void) => {
    const latestConversation = getLatestConversation(conversation.id) ?? conversation
    return sendActiveChatMessage({
      attachments,
      content,
      conversation: latestConversation,
      draftSubmissionId,
      onCommitted,
      onReplyStartFailure,
      requestedOutput,
      scrollToLatestMessage,
      sendMessage,
    })
  }, [conversation, getLatestConversation, onReplyStartFailure, requestedOutput, scrollToLatestMessage, sendMessage])

  const submitWhileStreaming = useCallback(async (content: string, attachments: Attachment[], draftSubmissionId?: string) => {
    assertConversationUnlocked(conversation.id)
    return new Promise<ComposerSendResult>((resolve, reject) => {
      const settle = (result: StreamingIntentResult) => {
        if (typeof result === 'object') reject(result.error)
        else resolve(result)
      }
      setIntentDraft(createStreamingIntentDraft({ conversationId: conversation.id, content, attachments, requestedOutput, draftSubmissionId, settle }))
    })
  }, [conversation.id, requestedOutput, setIntentDraft])

  const cancelStreamingIntent = useCallback(() => cancelStreamingIntentDraft({
    draft: intentDraft,
    setIntentDraft,
  }), [intentDraft, setIntentDraft])

  const applyStreamingIntent = useCallback((intent: StreamingInputIntent) => applyStreamingIntentDraft({
    conversation,
    draft: intentDraft,
    getLatestConversation,
    intent,
    onReplyStartFailure,
    scrollToLatestMessage: scrollToSubmitTarget,
    sendMessage,
    setIntentDraft,
    setPendingStreamingMessage,
    stopStreaming,
  }), [
    conversation,
    getLatestConversation,
    intentDraft,
    onReplyStartFailure,
    scrollToSubmitTarget,
    sendMessage,
    setIntentDraft,
    setPendingStreamingMessage,
    stopStreaming,
  ])

  return {
    applyStreamingIntent,
    cancelStreamingIntent,
    submit,
    submitWhileStreaming,
  }
}

export function applyStreamingIntentDraft({
  conversation,
  draft,
  getLatestConversation,
  intent,
  onReplyStartFailure,
  scrollToLatestMessage,
  sendMessage,
  setIntentDraft,
  setPendingStreamingMessage,
  stopStreaming,
}: {
  conversation: Conversation
  draft: IntentDraft | null
  getLatestConversation: (conversationId: string) => Conversation | undefined
  intent: StreamingInputIntent
  onReplyStartFailure?: ReportReplyStartFailure
  scrollToLatestMessage: () => void
  sendMessage: SendStreamingMessage
  setIntentDraft: (draft: SetStateAction<IntentDraft | null>) => void
  setPendingStreamingMessage: (message: PendingStreamingMessage | null) => void
  stopStreaming: (conversationId: string) => boolean | void | Promise<boolean | void>
}): boolean {
  if (!draft || draft.conversationId !== conversation.id || draft.processing || draft.isCurrent?.() === false || handledIntents.has(draft)) return false
  if (isConversationLocked(conversation.id)) return false
  handledIntents.add(draft)

  const epoch = resetEpoch
  const isCurrent = () => epoch === resetEpoch && draft.isCurrent?.() !== false
  const finish = (result: StreamingIntentResult) => {
    if (!isCurrent()) return
    setIntentDraft(null)
    draft.settle(result)
  }
  const markProcessing = (processing: IntentDraft['processing']) => {
    setIntentDraft(current => current === draft ? { ...draft, processing } : current)
  }

  if (intent === 'guide') {
    markProcessing('guide')
    const rejected = { error: new Error('streaming_guide_unavailable') }
    void (async () => draft.steer?.(draft.content))().then(accepted => finish(accepted ? 'steered' : rejected), () => finish(rejected))
    return true
  }

  if (intent === 'interrupt') {
    markProcessing('interrupt')
    scrollToLatestMessage()
    void (async () => {
      const stopped = await stopStreaming(draft.conversationId)
      if (!isCurrent() || stopped === false) return false
      const latestConversation = getLatestConversation(draft.conversationId)
      if (!latestConversation || latestConversation.id !== draft.conversationId) throw new Error('streaming_conversation_missing')
      return sendActiveChatMessage({ conversation: latestConversation, content: draft.content,
        attachments: draft.attachments, draftSubmissionId: draft.draftSubmissionId, requestedOutput: draft.requestedOutput, sendMessage,
        onReplyStartFailure: id => { if (isCurrent()) onReplyStartFailure?.(id) },
      })
    })().then(finish, error => finish({ error }))
    return true
  }

  const enqueue = (releaseDraft?: PendingStreamingMessage['releaseDraft']) => setPendingStreamingMessage({
    conversationId: draft.conversationId, intent, content: draft.content, attachments: draft.attachments,
    requestedOutput: draft.requestedOutput, draftSubmissionId: draft.draftSubmissionId, releaseDraft,
  })
  const id = draft.draftSubmissionId
  if ((Platform.OS === 'android' || Platform.OS === 'web') && id
    && (draft.content.trim() || draft.attachments.some(item => item.savedDocumentId !== undefined))) {
    markProcessing('queue')
    void holdQueuedConversationComposerDraft(draft.conversationId, id, draft.content, draft.attachments, isCurrent).then(release => {
      if (!isCurrent()) { release?.(); return }
      if (!release) {
        finish({ error: new Error('composer_queue_not_saved') })
        return
      }
      try { enqueue(release) } catch {
        // The old primary moved to recovery; let that copy restore after this editor clears.
        finish('queued')
        release()
        return
      }
      finish('queued')
      scrollToLatestMessage()
    })
    return true
  }

  try { enqueue() } catch { handledIntents.delete(draft); return false }
  finish('queued')
  scrollToLatestMessage()
  return true
}

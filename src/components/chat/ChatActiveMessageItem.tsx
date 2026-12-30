import { memo, useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { useTranslation } from 'react-i18next'
import { MotiView } from 'moti'
import { router } from 'expo-router'

import type { useIsleDialog } from '@/components/ui/isle'
import { resolveProviderBrand } from '@/components/ui/ProviderBrandIcon'
import type { MotionIntensity } from '@/theme/themeMotion'
import {
  regenerateLastConversationAssistant,
  retryConversationMessage,
  resumePausedConversationMessage,
  stopConversationMessage,
} from '@/presentation/features/conversations/conversationControlCommand'
import { captureConversationRestartCancellation, isSupersededConversationStop } from '@/presentation/features/conversations/conversationControlController'
import { captureConversationFeedbackGuard } from '@/presentation/features/conversations/conversationFeedback'
import { getPausedConversationResponseAction } from '@/presentation/features/conversations/pausedConversationResponseAction'
import { branchConversationFromMessage } from '@/presentation/features/conversations/conversationMessageActionCommand'
import type { Attachment, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { useSettingsStore } from '@/store/settingsStore'
import { useChatStore } from '@/store/chatStore'
import { contentReporting } from '@/bootstrap/contentReporting'

import { MessageBubble } from './MessageBubble'
import { useChatMessageSpeech } from './useChatMessageSpeech'
import { AnswerVersionNavigator } from './AnswerVersionNavigator'
import { ChatMessageFocusNotice } from './ChatMessageFocusNotice'
import type { ChatMessageFocusTarget } from './chatMessageFocus'
import {
  assertReplyAttachmentsAvailable, ConversationAttachmentUnavailableError,
  conversationAnswerGroups, selectConversationBranchMessages, type ConversationAnswerGroup,
} from '@/modules/conversations'
import { resolveMessageProviderIdentity } from './messageProviderIdentity'
import type { ChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'
import {
  continueChatAgentWorkflow,
  continueChatMessageWorkArtifact,
  copyChatMessageProcessTrace,
  copyChatMessageText,
  copyChatMessageWorkArtifact,
  prepareAndroidUndoDraft,
  saveWorkflowSkillFromMessage,
} from './chatMessageBubbleActions'

type ApplyStarterDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void
type MessageAction = { signal: AbortSignal; isCurrent: () => boolean }

export interface ChatActiveMessageItemProps {
  conversationId: string
  message: Message
  answerGroup?: ConversationAnswerGroup<Message>
  onRevealDisplayedAttempt?: (messageId: string) => boolean
  answerBusy?: boolean
  linkedMessage?: Message
  searchMatch?: ChatMessageFocusTarget['match']
  onDismissLink?: () => void
  index: number
  motion: MotionIntensity
  viewportHeight: number
  provider: AIProvider | undefined
  modelId: string
  regenerableAssistantId?: string
  activeActionMessageId: string | null
  onActionMessageChange: Dispatch<SetStateAction<string | null>>
  multiSelectActive: boolean
  selectedMessageIds: ReadonlySet<string>
  onToggleSelected: (message: Message) => void
  onLayoutChangeRequest: () => void
  dialog: ReturnType<typeof useIsleDialog>
  onApplyStarter: ApplyStarterDraft
  refreshSkills: () => Promise<void>
  deleteMessage: ChatActiveWorkspaceActions['deleteMessage']
  getMessageActionSignal: ChatActiveWorkspaceActions['getMessageActionSignal']
  openAgentWorkflowSettings: (message: Message) => void
  repairAgentEvidenceFromMessage: ChatActiveWorkspaceActions['repairAgentEvidenceFromMessage']
  confirmActionFromMessage: ChatActiveWorkspaceActions['confirmActionFromMessage']
  quoteMessage: (message: Message) => void
  editUserMessage: (message: Message) => void
  startMessageMultiSelect: (message: Message) => void
  isRewinding?: boolean
}

export const ChatActiveMessageItem = memo(function ChatActiveMessageItem({
  conversationId,
  message: selectedMessage,
  answerGroup,
  onRevealDisplayedAttempt,
  answerBusy = false,
  linkedMessage,
  searchMatch,
  onDismissLink,
  index,
  motion,
  viewportHeight,
  provider,
  modelId,
  regenerableAssistantId,
  activeActionMessageId,
  onActionMessageChange,
  multiSelectActive,
  selectedMessageIds,
  onToggleSelected,
  onLayoutChangeRequest,
  dialog,
  onApplyStarter,
  refreshSkills,
  deleteMessage,
  getMessageActionSignal,
  openAgentWorkflowSettings,
  repairAgentEvidenceFromMessage,
  confirmActionFromMessage,
  quoteMessage,
  editUserMessage,
  startMessageMultiSelect,
  isRewinding = false,
}: ChatActiveMessageItemProps) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<{ selectedId: string; attemptId: string }>()
  const previewAttempt = preview && (multiSelectActive || preview.selectedId === selectedMessage.id)
    ? answerGroup?.messages.find(item => item.id === preview.attemptId) : undefined
  const selectedAnswer = multiSelectActive ? answerGroup?.messages.find(item => selectedMessageIds.has(item.id)) : undefined
  // Keep the checked version visible until it is unchecked, even as search moves within this row.
  const message = selectedAnswer ?? linkedMessage ?? previewAttempt ?? selectedMessage
  const showingLink = linkedMessage?.id === message.id
  useEffect(() => {
    if (preview && !previewAttempt) setPreview(undefined)
  }, [preview, previewAttempt])
  const isDraftConversation = useChatStore(state => state.draftConversationIds.has(conversationId))
  const { onSpeak, onStopSpeaking } = useChatMessageSpeech(conversationId, message.id, getMessageActionSignal, provider, () => {
    dialog.toast({
      title: t('speech.readAloudFailed'),
      message: t('speech.readAloudFailedMessage'),
      tone: 'danger',
      dedupeKey: 'chat-read-aloud-failed',
    })
  }, selectedMessage.id)
  const capturedProvider = useSettingsStore((state) => message.providerId
    ? state.providers.find((item) => item.id === message.providerId)
    : undefined)
  const messageIdentity = resolveMessageProviderIdentity({
    message,
    conversationProvider: provider,
    conversationModel: modelId,
    providers: capturedProvider ? [capturedProvider] : [],
  })

  async function selectAnswer(item: Message) {
    const isCurrent = captureConversationFeedbackGuard(conversationId, getMessageActionSignal())
    if (!isCurrent()) return
    onActionMessageChange(null)
    try {
      await useChatStore.getState().selectAnswerVersion(conversationId, item.id)
      if (!isCurrent()) return
      // A different attempt may have been opened while the selection was saving.
      setPreview(current => current === preview ? undefined : current)
      onDismissLink?.()
    } catch {
      if (!isCurrent()) return
      dialog.toast({ title: t('answerVersions.saveFailed'), tone: 'danger' })
    }
  }

  async function stopAnswer() {
    const signal = getMessageActionSignal()
    if (signal.aborted) return
    const canReport = captureConversationFeedbackGuard(conversationId, signal)
    let stopping: void | Promise<void> = undefined
    try {
      stopping = stopConversationMessage(conversationId)
      await stopping
    } catch {
      if (!isSupersededConversationStop(stopping) && canReport()) dialog.toast({ title: t('chat.stopFailedMessage'), tone: 'danger' })
    }
  }

  async function confirmRegenerate({ signal, isCurrent }: MessageAction) {
    // An edit or failed version save can change the last answer without leaving the chat.
    const selectedConversation = () => {
      const current = useChatStore.getState().conversations.find(item => item.id === conversationId)
      return current && conversationAnswerGroups(current).at(-1)?.selected === message ? current : undefined
    }
    const current = selectedConversation()
    if (!current) return
    assertReplyAttachmentsAvailable(current.messages)
    const target = new AbortController()
    const promptSignal = AbortSignal.any([signal, target.signal])
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      if (state.conversations !== previous.conversations && !selectedConversation()) target.abort()
    })
    promptSignal.addEventListener('abort', unsubscribe, { once: true })
    try {
      const confirmed = await dialog.confirm({
        title: t('chat.regenerateConfirmTitle', { defaultValue: '重新生成回复？' }),
        message: t('chat.regenerateConfirmMessage'),
        confirmLabel: t('chat.regenerateConfirm', { defaultValue: '重新生成' }),
        cancelLabel: t('common.cancel'),
        tone: 'amber',
        signal: promptSignal,
      })
      if (!confirmed || promptSignal.aborted || !isCurrent()) return
      const latest = selectedConversation()
      if (!latest) return
      assertReplyAttachmentsAvailable(latest.messages)
    } finally {
      target.abort()
    }
    onDismissLink?.()
    await restartAnswer(conversationId)
  }

  async function restartAnswer(id: string, retryMessageId?: string) {
    const stopped = captureConversationRestartCancellation(() => useChatStore.getState().conversations.find(item => item.id === id))
    try {
      if (retryMessageId !== undefined) await retryConversationMessage(id, retryMessageId)
      else await regenerateLastConversationAssistant(id)
    } catch (error) {
      if (!stopped()) throw error
    }
  }

  function openBranch(item: Message, action: MessageAction) {
    const id = branchConversationFromMessage(conversationId, item.id)
    if (id) {
      // Creating the draft selects it immediately. Any later failure belongs to that chat.
      action.isCurrent = captureConversationFeedbackGuard(id, action.signal)
      router.push({ pathname: '/chat/[id]', params: { id, returnTo: 'chat' } })
    }
    return id
  }

  async function retryAnswer(item: Message, action: MessageAction) {
    const current = useChatStore.getState().conversations.find(value => value.id === conversationId)
    if (!current) return
    const latest = conversationAnswerGroups(current).at(-1)
    if (latest?.messages.includes(item)) {
      assertReplyAttachmentsAvailable(current.messages)
      await restartAnswer(conversationId, item.id)
      return
    }
    await confirmBranch(item, action, true)
  }

  function branchMessages(item: Message) {
    const current = useChatStore.getState().conversations.find(value => value.id === conversationId)
    return current && selectConversationBranchMessages(current, item.id)
  }

  async function confirmBranch(item: Message, action: MessageAction, retry = false) {
    const prefix = branchMessages(item)
    if (!prefix || prefix.at(-1) !== item) return
    if (retry) assertReplyAttachmentsAvailable(prefix)
    const title = retry ? t('answerVersions.branchRetry') : t('messageBubble.branchChat')
    const confirmed = await dialog.confirm({
      title,
      message: retry ? t('answerVersions.branchRetryDescription') : t('messageBubble.branchChatDescription'),
      confirmLabel: title,
      cancelLabel: t('common.cancel'),
      tone: 'mint',
      signal: action.signal,
    })
    if (!confirmed || !action.isCurrent()) return
    // Saving an earlier answer selection may roll back while this prompt is open.
    const latest = branchMessages(item)
    if (latest?.length !== prefix.length || prefix.some((entry, index) => entry !== latest[index])) return
    const id = openBranch(item, action)
    if (!id) {
      if (retry) throw new Error('conversation_branch_unavailable')
      dialog.toast({ title: t('messageBubble.branchChatUnavailable'), tone: 'amber' })
    } else if (retry) await restartAnswer(id)
  }

  function prepareMessageDraft(item: Message, prepare: typeof continueChatAgentWorkflow) {
    const isCurrent = captureConversationFeedbackGuard(conversationId, getMessageActionSignal())
    if (!isCurrent()) return
    prepare({ dialog, message: item, onApplyStarter, t })
  }

  function runMessageAction(run: (action: MessageAction) => Promise<void>, onFailure: () => void) {
    const signal = getMessageActionSignal()
    const action = { signal, isCurrent: captureConversationFeedbackGuard(conversationId, signal) }
    if (!action.isCurrent()) return
    void run(action).catch(error => {
      if (!action.isCurrent()) return
      if (error instanceof ConversationAttachmentUnavailableError) {
        dialog.toast({ title: t('chat.attachmentUnavailable'), message: t('chat.composerTemporaryAttachments'), tone: 'amber' })
      } else onFailure()
    })
  }

  return (
    <MotiView
      testID={`chat-message-${message.id}`}
      animate={isRewinding
        ? { opacity: 0, translateY: motion === 'full' ? -8 : 0, scale: motion === 'full' ? 0.985 : 1 }
        : { opacity: 1, translateY: 0, scale: 1 }}
      transition={{ type: 'timing', duration: isRewinding && motion === 'full' ? 160 : 1 }}
      style={{ width: '100%' }}
    >
      {showingLink && onDismissLink ? <ChatMessageFocusNotice preview={message.id !== selectedMessage.id} match={searchMatch}
        canSelect={message.id !== selectedMessage.id && message.status === 'done'} disabled={answerBusy || multiSelectActive}
        dismissDisabled={multiSelectActive && message.id !== selectedMessage.id}
        onSelect={() => void selectAnswer(message)} onDismiss={() => { setPreview(undefined); onDismissLink() }} /> : null}
      <MessageBubble
        conversationId={conversationId}
        message={message}
        index={index}
        motion={motion}
        viewportHeight={viewportHeight}
        providerBrand={resolveProviderBrand(messageIdentity.provider, messageIdentity.model)}
        isLastAssistant={message.id === regenerableAssistantId}
        activeActionMessageId={activeActionMessageId === message.id ? message.id : null}
        onActionMessageChange={onActionMessageChange}
        multiSelectActive={multiSelectActive}
        selected={selectedMessageIds.has(message.id)}
        onToggleSelected={onToggleSelected}
        onLayoutChangeRequest={onLayoutChangeRequest}
        onCopy={(item) => copyChatMessageText({ dialog, message: item, t })}
        onCreateDocument={(item) => router.push({ pathname: '/documents/edit', params: {
          conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(item.id),
        } })}
        onReport={(item) => router.push({ pathname: '/report', params: {
          conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(item.id),
        } })}
        reportingAvailable={Boolean(contentReporting.configuration)}
        onCopyProcessTrace={(item) => copyChatMessageProcessTrace({ dialog, message: item, t })}
        onCopyWorkArtifact={(item) => copyChatMessageWorkArtifact({ dialog, message: item, t })}
        onContinueWorkArtifact={(item) => prepareMessageDraft(item, continueChatMessageWorkArtifact)}
        onContinueAgentWorkflow={(item) => prepareMessageDraft(item, continueChatAgentWorkflow)}
        onRepairAgentEvidence={repairAgentEvidenceFromMessage}
        onConfirmAction={confirmActionFromMessage}
        onPrepareAndroidUndo={(item) => prepareMessageDraft(item, prepareAndroidUndoDraft)}
        onSaveWorkflowSkill={(item) => saveWorkflowSkillFromMessage({
          conversationId,
          dialog,
          message: item,
          refreshSkills,
          t,
          signal: getMessageActionSignal(),
        })}
        onRetry={answerBusy ? undefined : (item) => {
          runMessageAction(action => retryAnswer(item, action), () => {
            dialog.toast({
              title: t('chat.retryFailed'),
              message: t('chat.retryFailedMessage'),
              tone: 'danger',
              dedupeKey: 'chat-retry-failed',
            })
          })
        }}
        onRegenerate={() => {
          runMessageAction(confirmRegenerate, () => {
            dialog.toast({
              title: t('chat.regenerateFailed'),
              message: t('chat.regenerateFailedMessage'),
              tone: 'danger',
              dedupeKey: 'chat-regenerate-failed',
            })
          })
        }}
        onResumePaused={async item => {
          const signal = getMessageActionSignal()
          if (signal.aborted) return
          const isCurrent = captureConversationFeedbackGuard(conversationId, signal)
          const checkpoint = getPausedConversationResponseAction(item)
          const canReport = () => {
            if (!isCurrent()) return false
            const conversation = useChatStore.getState().conversations.find(value => value.id === conversationId)
            const latest = conversation?.messages.find(value => value.id === item.id)
            if (latest === item) return true
            if (!latest || !checkpoint) return false
            const current = getPausedConversationResponseAction(latest)
            return current?.runId === checkpoint.runId && current.journalSequence === checkpoint.journalSequence
          }
          try {
            if (!await resumePausedConversationMessage(conversationId, item) && canReport()) {
              dialog.toast({
                title: t('agentTasks.status.paused'),
                message: t('messageBubble.resumeUnavailable'),
                tone: 'warning',
                dedupeKey: 'chat-resume-paused-unavailable',
              })
            }
          } catch {
            if (!canReport()) return
            dialog.toast({
              title: t('agentTasks.status.paused'),
              message: t('messageBubble.resumeFailed'),
              tone: 'danger',
              dedupeKey: 'chat-resume-paused-failed',
            })
          }
        }}
        onSpeak={onSpeak}
        onStopSpeaking={onStopSpeaking}
        onQuote={quoteMessage}
        onBranch={isDraftConversation ? undefined : (item) => {
          runMessageAction(action => confirmBranch(item, action), () => {
            dialog.toast({ title: t('messageBubble.branchChatFailed'), tone: 'danger' })
          })
        }}
        onEdit={editUserMessage}
        onStartMultiSelect={startMessageMultiSelect}
        onDelete={deleteMessage}
        onConfigure={openAgentWorkflowSettings}
      />
      {answerGroup ? <AnswerVersionNavigator key={answerGroup.rootId} group={answerGroup} displayedMessage={message}
        busy={answerBusy} disabled={multiSelectActive} hidePreviewReturn={showingLink}
        onStop={() => void stopAnswer()}
        onPreviewAttempt={item => {
          onActionMessageChange(null)
          // A paused retry already has its own row and a single in-flight resume control.
          const revealed = item && onRevealDisplayedAttempt?.(item.id)
          setPreview(item && !revealed ? { selectedId: selectedMessage.id, attemptId: item.id } : undefined)
          onDismissLink?.()
        }}
        onSelect={item => void selectAnswer(item)} /> : null}
    </MotiView>
  )
}, (previous, next) => {
  const keys = Object.keys(previous) as (keyof ChatActiveMessageItemProps)[]
  if (keys.length !== Object.keys(next).length) return false
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false
    if (key !== 'selectedMessageIds' && key !== 'answerGroup' && !Object.is(previous[key], next[key])) return false
  }
  const previousGroup = previous.answerGroup, nextGroup = next.answerGroup
  if (previousGroup !== nextGroup && (!previousGroup || !nextGroup
    || previousGroup.rootId !== nextGroup.rootId || previousGroup.selected !== nextGroup.selected
    || previousGroup.messages.length !== nextGroup.messages.length
    || previousGroup.messages.some((message, index) => message !== nextGroup.messages[index]))) return false
  if (previous.selectedMessageIds === next.selectedMessageIds) return true
  // Selection in another row must not invalidate this row's message content.
  // Retain every version and linked preview that this row can display.
  return [previous.message, previous.linkedMessage, ...(previous.answerGroup?.messages ?? [])]
    .every(item => !item || previous.selectedMessageIds.has(item.id) === next.selectedMessageIds.has(item.id))
})

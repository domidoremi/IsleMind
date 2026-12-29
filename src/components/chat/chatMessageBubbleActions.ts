import type { TFunction } from 'i18next'
import { createElement, type ReactNode } from 'react'

import { captureConversationFeedbackGuard } from '@/presentation/features/conversations/conversationFeedback'
import { abortOnConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  confirmConversationAction,
  copyConversationMessageFinalText,
  saveConversationWorkflowSkillFromMessage,
} from '@/presentation/features/conversations/conversationMessageActionCommand'
import { userFacingErrorDetail } from '@/core'
import { writeClipboardText } from '@/platform/native/clipboard'
import { IsleButton } from '@/components/ui/isle'
import { agentConfirmationExpiry, agentConfirmationPreview } from '@/presentation/features/agents/agentRunPresentation'
import { loadWorkspaceEditReview } from '@/bootstrap/workspaceEditReview'
import { buildAndroidUndoPromptContext } from '@/services/chatAndroidUndoPrompt'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import type { Message } from '@/types/chatContracts'
import { summarizeWorkArtifact } from '@/utils/workArtifact'

import {
  buildWorkArtifactContinuationPrompt,
  buildWorkflowContinuationPrompt,
  buildWorkflowEvidenceRepairPrompt,
  buildWorkflowSkillSaveConfirmOptions,
} from './workflowPresentation'
import { WorkflowSkillSaveReview } from './WorkflowSkillSaveReview'
import type { ApplyWorkspaceDraft } from './useChatWorkspaceDraftSession'
import { collectVisibleProcessTraces, formatProcessTraceForCopy } from './tracePresentation'

type ChatMessageActionDialog = {
  toast: (options: { title: string; message?: string; tone: 'mint' | 'amber' | 'danger' }) => void
  confirm: (options: {
    title: string
    message: string
    confirmLabel: string
    cancelLabel: string
    tone: 'mint' | 'danger'
    chips?: Array<{ label: string; tone?: 'default' | 'mint' | 'amber' | 'danger' }>
    signal?: AbortSignal
    renderBody?: () => ReactNode
  }) => Promise<boolean>
}

interface MessageDraftAction {
  dialog: ChatMessageActionDialog
  message: Message
  onApplyStarter: ApplyWorkspaceDraft
  t: TFunction
}

// Follow-ups are standalone prompts. Do not merge them with an unrelated attachment or replace text.
function messageDraftStarter(action: MessageDraftAction, insertedTitle: string) {
  return (prompt: string) => action.onApplyStarter(prompt, [], true, insertedTitle)
}

const reviewingActions = new Map<string, () => boolean>()
const reviewingSkillSaves = new Map<string, () => boolean>()

export function copyChatMessageText({
  message,
}: {
  dialog: ChatMessageActionDialog
  message: Message
  t: TFunction
}) {
  return copyConversationMessageFinalText(message).catch(() => false)
}

export async function copyChatMessageProcessTrace({
  message,
}: {
  dialog: ChatMessageActionDialog
  message: Message
  t: TFunction
}): Promise<boolean> {
  const traceText = collectVisibleProcessTraces(message).map(formatProcessTraceForCopy).filter(Boolean).join('\n\n')
  if (!traceText.trim()) {
    return false
  }
  try { return await writeClipboardText(traceText) === true } catch { return false }
}

export async function copyChatMessageWorkArtifact({
  message,
  t,
}: {
  dialog: ChatMessageActionDialog
  message: Message
  t: TFunction
}): Promise<boolean> {
  const workArtifact = summarizeWorkArtifact(readVisibleChatMessageText(message, t))
  if (!workArtifact.hasWorkArtifact || !workArtifact.handoffText.trim()) {
    return false
  }
  try { return await writeClipboardText(workArtifact.handoffText) === true } catch { return false }
}

export function continueChatMessageWorkArtifact(action: MessageDraftAction) {
  const { dialog, message, t } = action
  const continuePrompt = buildWorkArtifactContinuationPrompt(message, t)
  if (!continuePrompt) {
    dialog.toast({ title: t('messageBubble.copyWorkArtifactEmpty'), tone: 'amber' })
    return
  }
  const onApplyStarter = messageDraftStarter(action, t('messageBubble.continueWorkArtifactInserted'))
  onApplyStarter(continuePrompt)
}

export function continueChatAgentWorkflow(action: MessageDraftAction) {
  const { message, t } = action
  const onApplyStarter = messageDraftStarter(action, t('messageBubble.continueAgentWorkflowInserted'))
  onApplyStarter(buildWorkflowContinuationPrompt(message, t))
}

export function prepareAndroidUndoDraft(action: MessageDraftAction) {
  const { message, t } = action
  const onApplyStarter = messageDraftStarter(action, t('messageBubble.prepareAndroidUndoInserted'))
  const undoPrompt = t('messageBubble.prepareAndroidUndoPrompt', {
    context: buildAndroidUndoPromptContext(message, t('messageBubble.emptyResponse')),
  })
  onApplyStarter(undoPrompt)
}

export function repairAgentEvidenceDraft(action: MessageDraftAction) {
  const { message, t } = action
  const onApplyStarter = messageDraftStarter(action, t('messageBubble.repairAgentEvidenceInserted'))
  onApplyStarter(buildWorkflowEvidenceRepairPrompt(message, t))
}

export function confirmActionForMessage({
  conversationId,
  dialog,
  message,
  t,
  signal,
}: {
  conversationId: string
  dialog: ChatMessageActionDialog
  message: Message
  t: TFunction
  signal?: AbortSignal
}) {
  const key = conversationId + ':' + message.id
  const isCurrent = captureConversationFeedbackGuard(conversationId, signal)
  if (!isCurrent() || reviewingActions.get(key)?.()) return
  reviewingActions.set(key, isCurrent)
  let decision: boolean | 'decline' | undefined
  const controller = new AbortController()
  const detach = abortOnConversationStoreRestore(controller)
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  void confirmConversationAction(conversationId, message.id, async run => {
    if (!isCurrent()) { decision = false; return false }
    const preview = agentConfirmationPreview(run)
    const pending = run.pendingModelOperation
    if (!preview || !pending || agentConfirmationExpiry(run, Date.now())?.expired) return false
    let diff: string | undefined
    try { diff = await loadWorkspaceEditReview(pending, controller.signal) } catch {
      if (!isCurrent()) { decision = false; return false }
      // An unavailable diff blocks approval, not the user's ability to refuse.
      const decline = await dialog.confirm({ title: t('agentTasks.confirmation'),
        message: [t('chat.workspacePreviewUnavailable'), preview.operation].join('\n\n'),
        confirmLabel: t('agentTasks.decline'), cancelLabel: t('common.cancel'), tone: 'danger', signal: controller.signal })
      if (!isCurrent()) { decision = false; return false }
      decision = decline ? 'decline' : false
      return decision
    }
    if (!isCurrent() || agentConfirmationExpiry(run, Date.now())?.expired) { decision = false; return false }
    let declined = false
    const approved = await dialog.confirm({
      title: t('agentTasks.confirmation'),
      message: [t('agentTasks.confirmationScope'), preview.operation,
        preview.total ? t('agentTasks.queuePosition', { position: preview.position, total: preview.total }) : '',
        diff ?? preview.parameters].filter(Boolean).join('\n\n'),
      confirmLabel: t('agentTasks.approve'), cancelLabel: t('common.cancel'), tone: 'danger', signal: controller.signal,
      renderBody: () => createElement(IsleButton, { label: t('agentTasks.decline'),
        onPress: () => { declined = true; controller.abort() } }),
    })
    // The explicit decline button aborts only its dialog, not the chat lifetime.
    if (!isCurrent()) { decision = false; return false }
    decision = declined ? 'decline' : approved
    return decision
  }, signal)
    .then((confirmed) => {
      if (!isCurrent() || decision === false) return
      dialog.toast({
        title: confirmed ? t(decision === 'decline' ? 'agentTasks.code.confirmation_declined' : 'messageBubble.confirmAgentActionQueued') : t('messageBubble.confirmAgentActionUnavailable'),
        tone: confirmed ? 'mint' : 'amber',
      })
    })
    .catch((error) => {
      if (isCurrent()) dialog.toast({
        title: t('messageBubble.confirmAgentActionFailed'),
        message: userFacingErrorDetail(error) || t('messageBubble.confirmAgentActionFailedMessage'),
        tone: 'danger',
      })
    })
    .finally(() => {
      detach()
      signal?.removeEventListener('abort', abort)
      controller.abort()
      if (reviewingActions.get(key) === isCurrent) reviewingActions.delete(key)
    })
}

export function saveWorkflowSkillFromMessage({
  conversationId,
  dialog,
  message,
  refreshSkills,
  t,
  signal,
}: {
  conversationId: string
  dialog: ChatMessageActionDialog
  message: Message
  refreshSkills: () => Promise<void>
  t: TFunction
  signal?: AbortSignal
}) {
  const isCurrent = captureConversationFeedbackGuard(conversationId, signal)
  if (!isCurrent()) return
  const key = JSON.stringify([conversationId, message.id])
  if (reviewingSkillSaves.get(key)?.()) return
  const options = buildWorkflowSkillSaveConfirmOptions(message, t)
  if (!options) {
    dialog.toast({ title: t('messageBubble.saveAgentWorkflowUnavailable'), tone: 'amber' })
    return
  }
  const { message: description, chips, sections, reviewed } = options
  let saving = false
  const isOccupied = () => saving || isCurrent()
  reviewingSkillSaves.set(key, isOccupied)
  void dialog.confirm({
    title: t('messageBubble.saveAgentWorkflowTitle'),
    message: description,
    confirmLabel: t('messageBubble.saveAgentWorkflow'),
    cancelLabel: t('common.cancel'),
    tone: 'mint',
    chips,
    renderBody: sections.length ? () => createElement(WorkflowSkillSaveReview, { sections }) : undefined,
    signal,
  }).then(async (confirmed) => {
    if (!confirmed || !isCurrent()) return
    saving = true
    const result = await saveConversationWorkflowSkillFromMessage(conversationId, message.id).confirm(reviewed)
    if (!isCurrent()) return
    if (!result.ok) {
      dialog.toast({ title: t('messageBubble.saveAgentWorkflowUnavailable'), message: result.reason, tone: 'amber' })
      return
    }
    let refreshFailed = false
    try {
      await refreshSkills()
    } catch {
      refreshFailed = true
    }
    if (!isCurrent()) return
    dialog.toast({
      title: result.status === 'already_saved'
        ? t('messageBubble.saveAgentWorkflowAlreadySaved')
        : t('messageBubble.saveAgentWorkflowSaved'),
      message: refreshFailed ? t('messageBubble.saveAgentWorkflowRefreshFailed') : result.skillName,
      tone: refreshFailed ? 'amber' : 'mint',
    })
  }).catch((error) => {
    if (!isCurrent()) return
    dialog.toast({
      title: t('messageBubble.saveAgentWorkflowFailed'),
      message: userFacingErrorDetail(error) || t('messageBubble.saveAgentWorkflowFailedMessage'),
      tone: 'danger',
    })
  }).finally(() => {
    if (reviewingSkillSaves.get(key) === isOccupied) reviewingSkillSaves.delete(key)
  })
}

export function deleteChatMessageWithConfirmation({
  conversationId,
  dialog,
  message,
  removeMessage,
  t,
  signal,
}: {
  conversationId: string
  dialog: ChatMessageActionDialog
  message: Message
  removeMessage: (conversationId: string, messageId: string) => void
  t: TFunction
  signal?: AbortSignal
}) {
  const isCurrent = captureConversationFeedbackGuard(conversationId, signal)
  if (!isCurrent()) return
  void dialog.confirm({
    title: t('messageBubble.deleteConfirmTitle'),
    message: t('messageBubble.deleteConfirmMessage'),
    confirmLabel: t('common.delete'),
    cancelLabel: t('common.cancel'),
    tone: 'danger',
    signal,
  }).then((confirmed) => {
    if (confirmed && isCurrent()) removeMessage(conversationId, message.id)
  }).catch(() => {})
}

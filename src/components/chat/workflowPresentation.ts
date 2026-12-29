import type { TFunction } from 'i18next'

import {
  getWorkflowContinuationActionFromMessage,
  getWorkflowEvidenceRepairActionFromMessage,
  getWorkflowPendingActionFromMessage,
  getWorkflowRecoveryActionFromMessage,
} from '@/presentation/features/conversations/workflowMessageActionSelectors'
import { getWorkflowSkillSuggestionFromMessage } from '@/presentation/features/conversations/workflowSkillSuggestionSelector'
import { captureConversationWorkflowSkillSaveReview } from '@/presentation/features/conversations/conversationWorkflowSkillSaveController'
import { buildWorkflowSkillSavePreview } from '@/bootstrap/workflowSkills'
import { formatToolRequestIdentity } from '@/modules/integrations'
import { boundedAndroidUndoResult, safeChatPromptText } from '@/services/chatAndroidUndoPrompt'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import type { Message } from '@/types/chatContracts'
import { summarizeWorkArtifact, validateWorkArtifactQuality } from '@/utils/workArtifact'

type WorkflowSaveDialogTone = 'default' | 'mint' | 'amber' | 'danger'

export function boundedWorkflowResult(message: Message): string {
  return boundedAndroidUndoResult(message)
}

export function safeWorkflowStarterPrompt(value: unknown): string {
  return safeChatPromptText(value, 1400)
}

function readValidatedWorkArtifactBodyFollowUpPrompt(message: Message, t: TFunction): string {
  const workArtifact = summarizeWorkArtifact(readVisibleChatMessageText(message, t))
  const audit = validateWorkArtifactQuality(workArtifact)
  if (!audit.ok) return ''
  return safeWorkflowStarterPrompt(workArtifact.followUpPrompt)
}

export function buildWorkArtifactContinuationPrompt(
  message: Message,
  t: TFunction,
  reason = getWorkflowContinuationActionFromMessage(message)?.reason,
): string {
  return readValidatedWorkArtifactBodyFollowUpPrompt(message, t) ||
    (reason === 'work-artifact-follow-up' ? t('messageBubble.continueWorkArtifactPrompt') : '')
}

export function buildWorkflowContinuationPrompt(message: Message, t: TFunction): string {
  const pendingAction = getWorkflowPendingActionFromMessage(message)
  const continuationAction = getWorkflowContinuationActionFromMessage(message)
  return safeWorkflowStarterPrompt(pendingAction?.suggestedUserPrompt) ||
    (continuationAction?.reason === 'work-artifact-follow-up'
      ? buildWorkArtifactContinuationPrompt(message, t, continuationAction.reason)
      : safeWorkflowStarterPrompt(continuationAction?.suggestedUserPrompt)) ||
    safeWorkflowStarterPrompt(t('messageBubble.continueAgentWorkflowPrompt', {
      result: boundedWorkflowResult(message) || t('messageBubble.emptyResponse'),
    }))
}

export function buildWorkflowEvidenceRepairPrompt(message: Message, t: TFunction): string {
  const pendingAction = getWorkflowPendingActionFromMessage(message)
  const repairAction = getWorkflowEvidenceRepairActionFromMessage(message)
  return safeWorkflowStarterPrompt(pendingAction?.suggestedUserPrompt) ||
    safeWorkflowStarterPrompt(repairAction?.suggestedUserPrompt) ||
    safeWorkflowStarterPrompt(t('messageBubble.repairAgentEvidencePrompt', {
      result: boundedWorkflowResult(message) || t('messageBubble.emptyResponse'),
    }))
}

export function buildWorkflowSettingsParams(message: Message): Record<string, string> | undefined {
  const recoveryAction = getWorkflowRecoveryActionFromMessage(message)
  if (!recoveryAction || recoveryAction.reason === 'workflow-selection-ambiguous') return undefined
  const workflowId = safePromptText(recoveryAction.workflowId, 96)
  const workflowName = safePromptText(recoveryAction.workflowName, 96)
  const workflowExpectedOutput = safePromptText(recoveryAction.workflowExpectedOutput, 80)
  return {
    focus: 'workflow',
    reason: recoveryAction.reason,
    ...(workflowId ? { workflowId } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(workflowExpectedOutput ? { workflowExpectedOutput } : {}),
  }
}

export function buildWorkflowSkillSaveConfirmOptions(message: Message, t: TFunction) {
  const suggestion = getWorkflowSkillSuggestionFromMessage(message)
  const reviewed = captureConversationWorkflowSkillSaveReview(message, suggestion)
  if (!reviewed || !suggestion?.ok || !suggestion.skill) return undefined

  const preview = buildWorkflowSkillSavePreview(suggestion)
  const chips: Array<{ label: string; tone?: WorkflowSaveDialogTone }> = [
    {
      label: t('messageBubble.saveAgentWorkflowPermission', {
        permission: t(`capabilityExperience.workflowPermissions.${preview.permissionCeiling}`),
      }),
      tone: preview.permissionCeiling === 'destructive' ? 'danger' : preview.permissionCeiling === 'read-write' ? 'amber' : 'mint',
    },
    {
      label: preview.enabled ? t('messageBubble.saveAgentWorkflowEnabled') : t('messageBubble.saveAgentWorkflowDisabled'),
      tone: preview.enabled ? 'mint' : 'amber',
    },
    {
      label: t('messageBubble.saveAgentWorkflowToolCount', { count: preview.requiredTools.length }),
      tone: preview.requiredTools.length ? 'default' : 'amber',
    },
  ]
  if (preview.warningCount > 0) {
    chips.push({ label: t('messageBubble.saveAgentWorkflowWarningCount', { count: preview.warningCount }), tone: 'amber' })
  }

  return {
    reviewed,
    message: t('messageBubble.saveAgentWorkflowMessage'),
    chips,
    sections: [
      { label: t('messageBubble.saveAgentWorkflowMetricName'), items: [suggestion.workflow.name] },
      { label: t('skills.description'), items: suggestion.workflow.description ? [suggestion.workflow.description] : [] },
      { label: t('messageBubble.saveAgentWorkflowMetricOutput'), items: [t(`capabilityExperience.workflowOutputs.${preview.expectedOutput}`)] },
      {
        label: t('messageBubble.saveAgentWorkflowStepCount', { count: preview.stepCount }),
        items: suggestion.workflow.steps.map((step, index) => {
          const tool = formatToolRequestIdentity(step.toolRequest)
          const { profile, profileReason } = step.toolRequest?.arguments ?? {}
          const toolLine = [
            tool && t('trace.meta.workflowRequiredTools', { value: tool }),
            typeof profile === 'string' && t('trace.meta.ragProfile', { value: t(`contextPanel.ragProfiles.${profile}`) }),
            typeof profileReason === 'string' && t('trace.meta.ragProfileReason', { value: profileReason }),
          ].filter(Boolean).join(' · ')
          return [`${index + 1}. ${step.title}`, toolLine, ...(step.acceptance ?? []).map(check => `• ${check}`)]
            .filter(Boolean).join('\n')
        }),
      },
      {
        label: t('messageBubble.saveAgentWorkflowMetricTools'),
        items: preview.requiredTools.length ? preview.requiredTools : [t('messageBubble.saveAgentWorkflowNoTools')],
      },
      { label: t('messageBubble.saveAgentWorkflowMetricRagProfile'), items: preview.ragProfileRequirements },
      { label: t('messageBubble.saveAgentWorkflowMetricAcceptance'), items: suggestion.workflow.acceptanceChecks },
    ].filter(section => section.items.length > 0),
  }
}

function safePromptText(value: unknown, limit: number): string {
  return safeChatPromptText(value, limit)
}

import type { ReactNode, RefObject } from 'react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Platform, StyleSheet, View, useWindowDimensions, type ViewStyle } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Modal } from '@/components/ui/AppModal'
import { Text } from '@/components/ui/AppText'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { MotiView } from 'moti'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { router } from 'expo-router'
import * as Haptics from 'expo-haptics'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { Easing } from 'react-native-reanimated'
import type { Message, MessageResponseLifecycle } from '@/types/chatContracts'
import type { ProcessTrace } from '@/core'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import { ProviderBrandIcon, type ProviderBrand } from '@/components/ui/ProviderBrandIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import { switchKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { useSettingsStore } from '@/store/settingsStore'
import { mergeMessageWithStreamingTraceSnapshot, useChatStreamingStore } from '@/store/chatStreamingStore'
import { MessageContent } from './MessageContent'
import { MessageSources } from './MessageSources'
import { containsDisplayFormulaBlock } from './messageContentSpecialFormatPolicy'
import {
  collectVisibleProcessTraces,
  isAgentWorkflowEnvelopeTrace,
  isFileReviewEnvelope,
} from './tracePresentation'
import { MessageActivityTimeline } from './MessageActivityTimeline'
import { collectMessageActivityRows } from './messageActivityRows'
import { MessageBubbleThemeSurface } from './theme-surfaces/ChatThemeSurfaces'
import { hasWideMessageContent, resolveMessageBubbleMaxWidth, resolveMessageBubbleRowAlignment } from './messageBubbleLayout'
import { RenderGuard } from '@/components/ui/RenderGuard'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { useActionFeedback, type ActionFeedbackPhase } from '@/hooks/useActionFeedback'
import { isWebClipboardWritePending, subscribeWebClipboardWrites } from '@/platform/native/clipboard'
import { ActionFeedback } from '@/components/ui/ActionFeedback'
import type { MotionIntensity } from '@/theme/themeMotion'
import { getWorkflowContinuationActionFromMessage, getWorkflowEvidenceRepairActionFromMessage, getWorkflowPendingActionFromMessage, getWorkflowRecoveryActionFromMessage } from '@/presentation/features/conversations/workflowMessageActionSelectors'
import { getWorkflowSkillSuggestionFromMessage } from '@/presentation/features/conversations/workflowSkillSuggestionSelector'
import { getPausedConversationResponseAction, type PausedConversationResponseIdentity } from '@/presentation/features/conversations/pausedConversationResponseAction'
import { usePausedReplyAdmission } from './usePausedReplyAdmission'
import { clampTraceText, redactSensitiveText, relocalizeUserFacingError } from '@/core'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import { hasAndroidUndoDraftOperations } from '@/services/chatAndroidUndoPrompt'
import { isMessageResponseActive, normalizeMessageUsageExecution, safeResponseLifecycleTraceSummary } from '@/modules/conversations'
import { summarizeWorkArtifact, validateWorkArtifactQuality } from '@/utils/workArtifact'
import { resolveChatAssistantDisplayName } from './chatIdentityPresentation'
import { createProcessTraceSignature } from './messageTraceSignature'
import { resolveThemeComponentExpression, resolveThemeExpression } from '@/theme/themeExpression'

const STREAMING_LAYOUT_TEXT_STEP = 160
const STREAMING_RENDER_TEXT_STEP = 32
const STREAMING_RENDER_FAST_FORWARD_THRESHOLD = 240
const STREAMING_RENDER_THROTTLE_MS = 16
const AGENT_ACTION_PROMPT_VISIBILITY_LIMIT = 900
const MESSAGE_ACTION_LOCK_MS = 420
const MESSAGE_ACTION_SHEET_MAX_WIDTH = 540
const MESSAGE_ACTION_PRIMARY_LIMIT = 5

function resolveMessageActionChrome(colors: ReturnType<typeof useAppTheme>['colors'], isLiquidGlass: boolean) {
  return {
    barSurface: colors.ui.monet ? colors.ui.actionBar.background : isLiquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base,
    barBorder: colors.ui.monet ? colors.ui.actionBar.border : colors.ui.semantic.chrome.border,
    itemSurface: colors.ui.monet ? colors.ui.actionBar.itemBackground : isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted,
    itemBorder: colors.ui.monet ? colors.ui.actionBar.itemBorder : isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border,
  }
}

export interface MessageBubbleProps {
  conversationId: string
  message: Message
  index: number
  motion: MotionIntensity
  viewportHeight: number
  providerBrand?: ProviderBrand
  isLastAssistant?: boolean
  showThinkingStatus?: boolean
  activeActionMessageId?: string | null
  onActionMessageChange?: (messageId: string | null) => void
  onLayoutChangeRequest?: (options?: { force?: boolean }) => void
  onCopy?: (message: Message) => void | Promise<boolean>
  onCopyProcessTrace?: (message: Message) => void | Promise<boolean>
  onCopyWorkArtifact?: (message: Message) => void | Promise<boolean>
  onContinueWorkArtifact?: (message: Message) => void
  onContinueAgentWorkflow?: (message: Message) => void
  onConfirmAction?: (message: Message) => void
  onPrepareAndroidUndo?: (message: Message) => void
  onRepairAgentEvidence?: (message: Message) => void
  onSaveWorkflowSkill?: (message: Message) => void
  onRetry?: (message: Message) => void
  onResumePaused?: (message: Message) => Promise<void>
  onRegenerate?: () => void
  onSpeak?: (text: string) => void
  onStopSpeaking?: () => void
  onDelete?: (message: Message) => void
  onQuote?: (message: Message) => void
  onBranch?: (message: Message) => void
  onCreateDocument?: (message: Message) => void
  onReport?: (message: Message) => void
  reportingAvailable?: boolean
  onEdit?: (message: Message) => void
  onStartMultiSelect?: (message: Message) => void
  onToggleSelected?: (message: Message) => void
  onConfigure?: (message: Message) => void
  multiSelectActive?: boolean
  selected?: boolean
}

function MessageBubbleComponent({
  conversationId,
  message,
  index,
  motion,
  viewportHeight,
  providerBrand = 'generic',
  isLastAssistant = false,
  showThinkingStatus = false,
  activeActionMessageId,
  onActionMessageChange,
  onLayoutChangeRequest,
  onCopy,
  onCopyProcessTrace,
  onCopyWorkArtifact,
  onContinueWorkArtifact,
  onContinueAgentWorkflow,
  onConfirmAction,
  onPrepareAndroidUndo,
  onRepairAgentEvidence,
  onSaveWorkflowSkill,
  onRetry: retryMessage,
  onResumePaused,
  onRegenerate: regenerateMessage,
  onSpeak,
  onStopSpeaking,
  onDelete,
  onQuote,
  onBranch,
  onCreateDocument,
  onReport,
  reportingAvailable = true,
  onEdit,
  onStartMultiSelect,
  onToggleSelected,
  onConfigure,
  multiSelectActive = false,
  selected = false,
}: MessageBubbleProps) {
  const { colors, isLiquidGlass, canonicalThemeId } = useAppTheme()
  const { t, i18n } = useTranslation()
  const { width: windowWidth } = useWindowDimensions()
  const hapticsEnabled = useSettingsStore((state) => state.settings.hapticsEnabled)
  const configuredAssistantDisplayName = useSettingsStore((state) => state.settings.assistantDisplayName)
  const assistantDisplayName = resolveChatAssistantDisplayName(configuredAssistantDisplayName)
  const [localActionsOpen, setLocalActionsOpen] = useState(false)
  const copyIdentity = useMemo(() => ({}), [conversationId, message.id, message.responseText, message.content])
  const traceIdentity = useMemo(() => ({}), [conversationId, message.id, message.reasoning, message.retrievalTrace, message.toolCalls])
  const copyFeedback = useMessageCopyReceipt(copyIdentity, message, onCopy)
  const traceFeedback = useMessageCopyReceipt(traceIdentity, message, onCopyProcessTrace)
  const artifactFeedback = useMessageCopyReceipt(copyIdentity, message, onCopyWorkArtifact)
  const copyWithFeedback = copyFeedback.copy
  const isUser = message.role === 'user'
  const isStreamingContent = !isUser && isMessageResponseActive(message)
  const liveStreamingTraceSnapshot = useChatStreamingStore((state) =>
    isStreamingContent ? state.streamingTraces.get(`${conversationId}:${message.id}`) : undefined
  )
  const liveStreamingText = useChatStreamingStore((state) =>
    isStreamingContent ? state.streamingText.get(`${conversationId}:${message.id}`) : undefined
  )
  const displayMessage = useMemo(
    () => mergeMessageWithStreamingTraceSnapshot(message, liveStreamingTraceSnapshot),
    [liveStreamingTraceSnapshot, message]
  )
  const displayText = readVisibleChatMessageText(message, t, liveStreamingText)
  const stopReading = !isUser && !multiSelectActive ? onStopSpeaking : undefined
  const speakDisplayedText = !isUser && !stopReading && onSpeak && displayText.trim() ? () => onSpeak(displayText) : undefined
  const renderedDisplayText = useThrottledStreamingText(displayText, isStreamingContent)
  const replyStarted = Boolean(renderedDisplayText.trim())
  const displayFormulaLayout = useMemo(
    () => containsDisplayFormulaBlock(renderedDisplayText),
    [renderedDisplayText]
  )
  const streamingLayoutStep = isStreamingContent ? Math.floor(displayText.length / STREAMING_LAYOUT_TEXT_STEP) : 0
  // Never turn provider <think> output into a UI trace. The response body
  // sanitizer removes it, while the lifecycle below only renders safe
  // summaries or fixed, high-level work descriptions.
  const processTraces = useMemo(
    () => collectVisibleProcessTraces(displayMessage),
    [displayMessage.reasoning, displayMessage.retrievalTrace, displayMessage.toolCalls]
  )
  const activityRows = useMemo(
    () => collectMessageActivityRows(displayMessage, processTraces, replyStarted),
    [displayMessage, processTraces, replyStarted]
  )
  const hasFileWarning = activityRows.some(row => row.fileReview)
  const needsFileReview = hasFileWarning || processTraces.some(isFileReviewEnvelope)
  // A later failure of the reply does not undo an already applied file operation.
  const avoidReplay = needsFileReview || activityRows.some(row => row.fileResult?.applied)
  const onRetry = avoidReplay ? undefined : retryMessage
  const onRegenerate = avoidReplay ? undefined : regenerateMessage
  const activityNotice = hasFileWarning ? undefined : needsFileReview
    ? t('messageBubble.activity.fileReview.uncertain')
    : waitingProcessLayerLabel(processTraces, t)
  const processLayerVisible = !isUser && (activityRows.length > 0 || Boolean(activityNotice))
  const processHasDetails = processLayerVisible
  const bubbleMaxWidth = useMemo(
    () => resolveMessageBubbleMaxWidth(renderedDisplayText, message.role, processHasDetails, windowWidth, displayFormulaLayout),
    [displayFormulaLayout, message.role, renderedDisplayText, processHasDetails, windowWidth]
  )
  const processWidthClaim = processHasDetails || hasWideMessageContent(renderedDisplayText)
  const bubbleUsesAvailableWidth = displayFormulaLayout || (!isUser && processWidthClaim && (
    processLayerVisible || hasWideMessageContent(renderedDisplayText)
  ))
  const processTextLength = useMemo(() => processTraces.reduce((total, trace) =>
    total + trace.title.length + (safeResponseLifecycleTraceSummary(trace)?.length ?? 0),
  0), [processTraces])
  const processLayoutStep = isStreamingContent ? Math.floor(processTextLength / STREAMING_LAYOUT_TEXT_STEP) : 0
  const canCopyProcessTrace = !isUser && processTraces.length > 0 && !!onCopyProcessTrace
  const processMaxHeight = Math.min(230, viewportHeight * 0.34)
  const actionBarOpen = activeActionMessageId === undefined ? localActionsOpen : activeActionMessageId === message.id
  const actionMessage = !isUser && !isStreamingContent ? message : undefined
  // Awaiting confirmation is not a completed reply. Keep its review entry
  // available without falsely marking the durable message as done.
  const pendingWorkflowAction = useMemo(() => !isUser && message.status !== 'cancelled'
    ? getWorkflowPendingActionFromMessage(message) : undefined, [isUser, message])
  const evidenceRepairAction = useMemo(() => actionMessage ? getWorkflowEvidenceRepairActionFromMessage(actionMessage) : undefined, [actionMessage])
  const workflowRecoveryAction = useMemo(() => actionMessage ? getWorkflowRecoveryActionFromMessage(actionMessage) : undefined, [actionMessage])
  const workflowContinuationAction = useMemo(() => actionMessage ? getWorkflowContinuationActionFromMessage(actionMessage) : undefined, [actionMessage])
  const workArtifact = useMemo(() => {
    if (isUser || isStreamingContent || !displayText.trim() || (!onCopyWorkArtifact && !onContinueWorkArtifact)) return undefined
    return summarizeWorkArtifact(displayText)
  }, [displayText, isStreamingContent, isUser, onCopyWorkArtifact, onContinueWorkArtifact])
  const copyWorkArtifact = onCopyWorkArtifact && workArtifact?.hasWorkArtifact && workArtifact.handoffText.trim()
    ? artifactFeedback.copy : undefined
  const continueWorkArtifact = actionMessage && onContinueWorkArtifact && (
    workflowContinuationAction?.reason === 'work-artifact-follow-up' || (workArtifact && validateWorkArtifactQuality(workArtifact).ok)
  ) ? () => onContinueWorkArtifact(actionMessage) : undefined
  const hasDefaultWorkArtifactActions = !!workArtifact?.hasWorkArtifact && !!(copyWorkArtifact || continueWorkArtifact)
  const canConfirmAction = !!pendingWorkflowAction?.confirmable && !!pendingWorkflowAction.resumeToolRequest && !!onConfirmAction
  const canContinueAgentWorkflow = (pendingWorkflowAction?.reason === 'step_limit_reached' || (pendingWorkflowAction?.reason === 'permission_required' && hasSafeAgentActionPrompt(pendingWorkflowAction.suggestedUserPrompt)) || !!workflowContinuationAction) && !!onContinueAgentWorkflow
  const canRepairAgentEvidence = !!evidenceRepairAction && !!onRepairAgentEvidence
  const canPrepareAndroidUndo = !isUser && !!onPrepareAndroidUndo && hasAndroidUndoFollowUp(processTraces) && hasAndroidUndoDraftOperations(message)
  const canOpenWorkflowSettings = !!workflowRecoveryAction && workflowRecoveryAction.reason !== 'workflow-selection-ambiguous' && !!onConfigure
  const reviewWorkflowSettingsLabel = agentWorkflowRecoveryActionLabel(t, workflowRecoveryAction)
  const workflowSkillSuggestion = !isUser ? getWorkflowSkillSuggestionFromMessage(message) : undefined
  const canSaveWorkflowSkill = message.status === 'done' && !!workflowSkillSuggestion?.ok && !!workflowSkillSuggestion.skill && !!onSaveWorkflowSkill
  const canDeleteMessage = !!onDelete && message.status !== 'sending' && message.status !== 'streaming'
  const canQuoteMessage = !!displayText.trim() && !!onQuote && message.status !== 'sending' && message.status !== 'streaming'
  const canBranchMessage = !!onBranch && message.status !== 'sending' && message.status !== 'streaming'
  const canEditMessage = isUser && !!displayText.trim() && !!onEdit && message.status !== 'sending' && message.status !== 'streaming'
  const canStartMessageMultiSelect = !!onStartMultiSelect && message.status !== 'sending' && message.status !== 'streaming'
  const canReportMessage = message.role === 'assistant' && !isStreamingContent && !!displayText.trim() && !!onReport
  const usageReference = useMemo(() => !isUser && !isStreamingContent && message.usageExecution
    ? normalizeMessageUsageExecution(message.usageExecution) : undefined, [isUser, isStreamingContent, message.usageExecution])
  const usageExecutionId = usageReference?.requestIds.length ? usageReference.responseExecutionId : undefined
  const canOpenActions = !isStreamingContent && (canReportMessage || canBranchMessage || !!usageExecutionId || canShowActionBar({
    message,
    displayText,
    isLastAssistant,
    onCopy,
    canCopyProcessTrace,
    canCopyWorkArtifact: !!copyWorkArtifact,
    canContinueWorkArtifact: !!continueWorkArtifact,
    canConfirmAction,
    canContinueAgentWorkflow,
    canPrepareAndroidUndo,
    canRepairAgentEvidence,
    canOpenWorkflowSettings,
    canSaveWorkflowSkill,
    canDeleteMessage,
    canQuoteMessage,
    canEditMessage,
    canStartMessageMultiSelect,
    onRetry,
    onRegenerate,
    onSpeak: stopReading ?? speakDisplayedText,
    onConfigure,
  })) && !multiSelectActive
  const messageTimestamp = useMemo(
    () => formatMessageTimestamp(message.timestamp, i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage, message.timestamp],
  )
  const showCompletedQuickActions = !isUser && message.status === 'done' && !multiSelectActive && Boolean(displayText.trim()) && Boolean(
    onCopy || speakDisplayedText || (isLastAssistant && onRegenerate),
  )
  const showInlineRetry = !isUser && (message.status === 'error' || message.status === 'cancelled') && !multiSelectActive && Boolean(onRetry)
  const resumeAction = !needsFileReview && !multiSelectActive && onResumePaused ? getPausedConversationResponseAction(message) : undefined
  useEffect(() => {
    setLocalActionsOpen(false)
    if (activeActionMessageId === message.id) onActionMessageChange?.(null)
  }, [message.id])

  useEffect(() => {
    if (!isStreamingContent) return
    onLayoutChangeRequest?.()
  }, [isStreamingContent, processTraces.length, processLayoutStep, streamingLayoutStep, onLayoutChangeRequest])

  function setActionBarOpen(open: boolean) {
    setLocalActionsOpen(open)
    onActionMessageChange?.(open ? message.id : null)
  }

  function toggleSelectedFromTap() {
    if (!multiSelectActive) return
    onToggleSelected?.(message)
  }

  function openActionBarFromLongPress() {
    if (multiSelectActive) {
      onToggleSelected?.(message)
      return
    }
    if (!canOpenActions) return
    if (hapticsEnabled) void Haptics.selectionAsync()
    setActionBarOpen(true)
  }

  const tapBubble = Gesture.Tap()
    .runOnJS(true)
    .enabled(multiSelectActive)
    .maxDuration(220)
    .maxDistance(14)
    .onEnd((_event, success) => {
      if (success) toggleSelectedFromTap()
    })
  const longPressBubble = Gesture.LongPress()
    .runOnJS(true)
    .enabled(canOpenActions || multiSelectActive)
    .minDuration(360)
    .maxDistance(16)
    .onEnd((_event, success) => {
      if (success) openActionBarFromLongPress()
    })
  const bubbleGesture = Gesture.Exclusive(longPressBubble, tapBubble)

  function handleBubbleLayout() {
    if (isStreamingContent || processLayerVisible || hasDefaultWorkArtifactActions) onLayoutChangeRequest?.()
  }

  return (
    <View onLayout={handleBubbleLayout} style={{ width: '100%', minWidth: 0, marginBottom: 16 }}>
      <View
        style={{
          width: '100%',
          minWidth: 0,
          alignItems: resolveMessageBubbleRowAlignment(message.role),
        }}
      >
        <View
          style={{
            alignSelf: displayFormulaLayout ? 'center' : resolveMessageBubbleRowAlignment(message.role),
            width: bubbleUsesAvailableWidth || isUser ? bubbleMaxWidth : undefined,
            maxWidth: '100%',
            minWidth: 0,
            flexShrink: 1,
            position: 'relative',
          }}
        >
        <View
          style={{
            width: '100%',
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'flex-start',
            justifyContent: resolveMessageBubbleRowAlignment(message.role),
            gap: 8,
          }}
        >
          {!isUser ? <AssistantBrandBadge brand={providerBrand} /> : null}
          <View style={{ width: isUser ? undefined : bubbleUsesAvailableWidth ? Math.max(0, bubbleMaxWidth - 32) : undefined, maxWidth: isUser ? bubbleMaxWidth : Math.max(0, bubbleMaxWidth - 32), minWidth: 0, flexShrink: 1, position: 'relative' }}>
          <MessageBubbleThemeSurface themeId={canonicalThemeId} colors={colors} isUser={isUser} selected={selected}>
            {multiSelectActive ? (
              <IslePressable
                haptic
                accessibilityRole="checkbox"
                accessibilityLabel={t('messageBubble.toggleMessageSelection')}
                accessibilityState={{ checked: selected }}
                onPress={() => onToggleSelected?.(message)}
                {...switchKeyboardProps(() => onToggleSelected?.(message))}
                style={{
                  position: 'absolute',
                  top: 7,
                  right: 7,
                  zIndex: 3,
                  width: 44,
                  height: 44,
                  borderRadius: colors.ui.radius.controlSmall,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: selected ? colors.ui.control.primaryBackground : colors.ui.semantic.surface.base,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: selected ? colors.ui.control.primaryBorder : colors.ui.semantic.chrome.border,
                }}
              >
                <AppIcon name={selected ? 'check' : 'list-check'} color={selected ? colors.ui.control.primaryForeground : colors.textTertiary} size={17} strokeWidth={appIconStroke.strong} />
              </IslePressable>
            ) : null}
            {processLayerVisible ? (
              <MessageActivityTimeline
                key={`${conversationId}:${message.id}`}
                rows={activityRows}
                active={isStreamingContent}
                replyStarted={replyStarted}
                notice={activityNotice}
                maxHeight={processMaxHeight}
                motion={motion}
                onLayoutChangeRequest={onLayoutChangeRequest}
              />
            ) : null}
            <GestureDetector gesture={bubbleGesture} touchAction="auto">
              <View>
                <MessageBody
                  conversationId={conversationId}
                  message={message}
                  displayText={renderedDisplayText}
                  hasReceipt={needsFileReview || activityRows.some(row => row.androidHandoff || row.fileResult)}
                  isUser={isUser}
                  isStreamingContent={isStreamingContent}
                  motion={motion}
                  onLayoutChangeRequest={onLayoutChangeRequest}
                />
              </View>
            </GestureDetector>
            {canConfirmAction && !multiSelectActive ? (
              <PendingActionQuickAction onPress={() => onConfirmAction?.(message)} />
            ) : null}
            {hasDefaultWorkArtifactActions ? (
              <WorkArtifactQuickActions
                hapticsEnabled={hapticsEnabled}
                onCopy={copyWorkArtifact}
                copyPhase={artifactFeedback.phase}
                onContinue={continueWorkArtifact}
              />
            ) : null}
          </MessageBubbleThemeSurface>

          {actionBarOpen ? (
            <MessageActionSheet
            message={message}
            displayText={displayText}
            isLastAssistant={isLastAssistant}
            onClose={() => setActionBarOpen(false)}
            onCopy={onCopy ? copyWithFeedback : undefined}
            copyPhase={copyFeedback.phase}
            canCopyProcessTrace={canCopyProcessTrace}
            onCopyProcessTrace={onCopyProcessTrace ? traceFeedback.copy : undefined}
            copyTracePhase={traceFeedback.phase}
            onCopyWorkArtifact={copyWorkArtifact}
            copyArtifactPhase={artifactFeedback.phase}
            onContinueWorkArtifact={continueWorkArtifact}
            canContinueAgentWorkflow={canContinueAgentWorkflow}
            onContinueAgentWorkflow={onContinueAgentWorkflow ? () => onContinueAgentWorkflow(message) : undefined}
            canConfirmAction={canConfirmAction}
            onConfirmAction={onConfirmAction ? () => onConfirmAction(message) : undefined}
            canPrepareAndroidUndo={canPrepareAndroidUndo}
            onPrepareAndroidUndo={onPrepareAndroidUndo ? () => onPrepareAndroidUndo(message) : undefined}
            canRepairAgentEvidence={canRepairAgentEvidence}
            onRepairAgentEvidence={onRepairAgentEvidence ? () => onRepairAgentEvidence(message) : undefined}
            canOpenWorkflowSettings={canOpenWorkflowSettings}
            reviewWorkflowSettingsLabel={reviewWorkflowSettingsLabel}
            canSaveWorkflowSkill={canSaveWorkflowSkill}
            onSaveWorkflowSkill={onSaveWorkflowSkill ? () => onSaveWorkflowSkill(message) : undefined}
            onSpeak={speakDisplayedText}
            onStopSpeaking={stopReading}
            onConfigure={onConfigure ? () => onConfigure(message) : undefined}
            onRetry={onRetry ? () => onRetry(message) : undefined}
            onRegenerate={onRegenerate}
            onDelete={canDeleteMessage && onDelete ? () => onDelete(message) : undefined}
            onQuote={canQuoteMessage && onQuote ? () => onQuote(message) : undefined}
            onBranch={canBranchMessage && onBranch ? () => onBranch(message) : undefined}
            onCreateDocument={!isUser && message.status !== 'sending' && message.status !== 'streaming' && displayText.trim() && onCreateDocument ? () => onCreateDocument(message) : undefined}
            onReport={canReportMessage && onReport ? () => onReport(message) : undefined}
            onOpenUsage={usageExecutionId ? () => router.push({ pathname: '/request/[id]', params: {
              id: encodeURIComponent(usageExecutionId), kind: 'response', returnTo: 'chat',
              conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(message.id),
            } }) : undefined}
            reportingAvailable={reportingAvailable}
            onEdit={canEditMessage && onEdit ? () => onEdit(message) : undefined}
            onStartMultiSelect={canStartMessageMultiSelect && onStartMultiSelect ? () => onStartMultiSelect(message) : undefined}
            />
          ) : null}
          </View>
        </View>
        {isUser ? (
          <Text
            accessibilityLabel={messageTimestamp}
            style={{ marginTop: 4, alignSelf: 'flex-end', color: message.status === 'error' ? colors.ui.tone.danger.foreground : colors.textTertiary, fontSize: 10, lineHeight: 13, fontWeight: '500', fontVariant: ['tabular-nums'] }}
          >
            {messageTimestamp}
          </Text>
        ) : null}
        {showCompletedQuickActions || stopReading || canOpenActions ? (
          <MessageCompletedQuickActions
            motion={motion}
            isUser={isUser}
            onCopy={showCompletedQuickActions && onCopy ? copyWithFeedback : undefined}
            copyPhase={copyFeedback.phase}
            onSpeak={showCompletedQuickActions ? speakDisplayedText : undefined}
            onStopSpeaking={stopReading}
            onRegenerate={showCompletedQuickActions && isLastAssistant ? onRegenerate : undefined}
            onActions={canOpenActions ? () => setActionBarOpen(true) : undefined}
            actionsOpen={actionBarOpen}
          />
        ) : null}
        {!showCompletedQuickActions ? <ActionFeedback phase={copyFeedback.phase} successLabel={t('common.copied')} errorLabel={t('chat.clipboardUnavailable')} /> : null}
        <ActionFeedback phase={traceFeedback.phase} successLabel={t('messageBubble.copyProcessTraceCopied')} errorLabel={t('chat.clipboardUnavailable')} />
        <ActionFeedback phase={artifactFeedback.phase} successLabel={t('messageBubble.copyWorkArtifactCopied')} errorLabel={t(hasDefaultWorkArtifactActions ? 'chat.clipboardUnavailable' : 'messageBubble.copyWorkArtifactEmpty')} />
        {showInlineRetry ? (
          <MessageInlineRetry motion={motion} onPress={() => onRetry?.(message)} />
        ) : null}
        {resumeAction && onResumePaused ? (
          <MessageInlineResume conversationId={conversationId} messageId={message.id} action={resumeAction}
            motion={motion} onPress={() => onResumePaused(message)} />
        ) : null}
        </View>
      </View>
    </View>
  )
}

function AssistantBrandBadge({ brand }: { brand: ProviderBrand }) {
  const theme = useAppTheme()
  const { colors } = theme
  const isDark = theme.isDark
  return (
    <View
      accessible={false}
      style={{
        width: 24,
        height: 24,
        marginTop: 8,
        borderRadius: 7,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: isDark ? colors.ui.semantic.surface.raised : colors.ui.semantic.surface.base,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: isDark ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border,
      }}
    >
      <ProviderBrandIcon brand={brand} size={15} variant={isDark ? 'onDark' : 'onLight'} />
    </View>
  )
}

function useMessageCopyReceipt(identity: unknown, message: Message, onCopy?: (message: Message) => void | Promise<boolean>) {
  const owner = useMemo(() => ({}), [identity])
  const currentOwner = useRef<object | null>(null)
  useLayoutEffect(() => {
    currentOwner.current = owner
    return () => { currentOwner.current = null }
  }, [owner])
  const feedback = useActionFeedback(identity)
  const clipboardWritePending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const copy = () => {
    if (currentOwner.current !== owner || isWebClipboardWritePending()) return
    void feedback.run(async () => {
      const result = onCopy?.(message)
      // Legacy callbacks do not expose a verifiable clipboard result.
      if (result === undefined) { feedback.reset(); return false }
      return result
    })
  }
  return { phase: clipboardWritePending ? 'pending' as const : feedback.phase, copy }
}

function MessageCompletedQuickActions({
  motion,
  isUser,
  onCopy,
  copyPhase = 'idle',
  onSpeak,
  onStopSpeaking,
  onRegenerate,
  onActions,
  actionsOpen,
}: {
  motion: MotionIntensity
  isUser: boolean
  onCopy?: () => void
  copyPhase?: ActionFeedbackPhase
  onSpeak?: () => void
  onStopSpeaking?: () => void
  onRegenerate?: () => void
  onActions?: () => void
  actionsOpen: boolean
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const actions: Array<{ id: string; label: string; icon: AppIconName; onPress: () => void }> = []
  if (onCopy) actions.push({ id: 'copy', label: t(copyPhase === 'success' ? 'common.copied' : 'common.copy'), icon: copyPhase === 'success' ? 'check' : 'copy', onPress: onCopy })
  if (onStopSpeaking) actions.push({ id: 'speak', label: t('messageBubble.stopSpeaking'), icon: 'stop', onPress: onStopSpeaking })
  else if (onSpeak) actions.push({ id: 'speak', label: t('messageBubble.speak'), icon: 'voice', onPress: onSpeak })
  if (onRegenerate) actions.push({ id: 'regenerate', label: t('messageBubble.regenerate'), icon: 'regenerate', onPress: onRegenerate })

  return (
    <MotiView
      from={motion === 'full' ? { opacity: 0, translateY: -3 } : undefined}
      animate={{ opacity: 1, translateY: 0 }}
      transition={{ type: 'timing', duration: motion === 'full' ? 176 : 1 }}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, marginLeft: isUser ? 0 : 32, alignSelf: isUser ? 'flex-end' : 'flex-start', marginTop: 2, flexDirection: 'row', alignItems: 'center', maxWidth: '100%', flexWrap: 'wrap' }}
    >
      {actions.map((action) => (
        <IslePressable
          key={action.id}
          haptic
          accessibilityRole="button"
          accessibilityLabel={action.label}
          disabled={action.id === 'copy' && copyPhase === 'pending'}
          accessibilityState={{ busy: action.id === 'copy' && copyPhase === 'pending' }}
          onPress={action.onPress}
          style={{ width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, alignItems: 'center', justifyContent: 'center', borderRadius: colors.ui.radius.controlSmall }}
        >
          <AppIcon name={action.icon} color={action.id === 'copy' && copyPhase === 'success' ? colors.ui.tone.success.foreground : colors.textTertiary} size={15} strokeWidth={appIconStroke.regular} />
        </IslePressable>
      ))}
      {onActions ? (
        <IslePressable
          haptic
          testID={`message-actions-${isUser ? 'user' : 'assistant'}`}
          accessibilityRole="button"
          accessibilityLabel={t('messageBubble.actions')}
          accessibilityState={{ expanded: actionsOpen }}
          onPress={onActions}
          style={{ width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, alignItems: 'center', justifyContent: 'center', borderRadius: colors.ui.radius.controlSmall }}
        >
          <AppIcon name="more" color={colors.textTertiary} size={17} strokeWidth={appIconStroke.regular} />
        </IslePressable>
      ) : null}
      <ActionFeedback phase={copyPhase} successLabel={t('common.copied')} errorLabel={t('chat.clipboardUnavailable')} style={{ flexShrink: 1, marginLeft: 6 }} />
    </MotiView>
  )
}

function MessageInlineRetry({ motion, onPress }: { motion: MotionIntensity; onPress: () => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  return (
    <MotiView
      from={motion === 'full' ? { opacity: 0, translateY: -3 } : undefined}
      animate={{ opacity: 1, translateY: 0 }}
      transition={{ type: 'timing', duration: motion === 'full' ? 176 : 1 }}
      style={{ marginLeft: 32, marginTop: 4, alignSelf: 'flex-start' }}
    >
      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={t('messageBubble.retry')}
        onPress={onPress}
        style={{
          minHeight: ISLE_MIN_TOUCH_TARGET,
          paddingHorizontal: 13,
          borderRadius: colors.ui.radius.controlMiddle,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 7,
          backgroundColor: colors.ui.tone.danger.background,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.ui.tone.danger.border,
        }}
      >
        <AppIcon name="retry" color={colors.ui.tone.danger.foreground} size={14} strokeWidth={appIconStroke.strong} />
        <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 12, lineHeight: 16, fontWeight: '800' }}>
          {t('messageBubble.retry')}
        </Text>
      </IslePressable>
    </MotiView>
  )
}

function formatMessageTimestamp(timestamp: number, locale?: string): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return '—'
  try {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(date)
  } catch {
    return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`
  }
}

function MessageInlineResume({ conversationId, messageId, action, motion, onPress }: {
  conversationId: string
  messageId: string
  action: PausedConversationResponseIdentity
  motion: MotionIntensity
  onPress: () => Promise<void>
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const { resume, pending, disabled, failed } = usePausedReplyAdmission(conversationId, messageId, action)
  const label = t(pending ? 'messageBubble.resumePending' : 'messageBubble.resumePaused')
  return (
    <MotiView
      from={motion === 'full' ? { opacity: 0, translateY: -3 } : undefined}
      animate={{ opacity: 1, translateY: 0 }}
      transition={{ type: 'timing', duration: motion === 'full' ? 176 : 1 }}
      style={{ marginLeft: 32, marginTop: 4, alignSelf: 'flex-start', flexShrink: 1 }}
    >
      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled, busy: pending }}
        disabled={disabled}
        onPress={() => void resume(onPress)}
        style={{
          minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 13, paddingVertical: 8,
          borderRadius: colors.ui.radius.controlMiddle, flexDirection: 'row', alignItems: 'center', gap: 7,
          backgroundColor: colors.ui.actionBar.itemBackground,
          borderWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.actionBar.itemBorder,
        }}
      >
        <AppIcon name="retry" color={colors.textSecondary} size={14} strokeWidth={appIconStroke.strong} />
        <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 16, fontWeight: '800', flexShrink: 1 }}>
          {label}
        </Text>
      </IslePressable>
      {failed ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground, fontSize: 12, lineHeight: 18 }}>
        {t('messageBubble.resumeFailed')}
      </Text> : null}
    </MotiView>
  )
}

function PendingActionQuickAction({ onPress }: { onPress: () => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const [locked, setLocked] = useState(false)
  const lockTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (lockTimer.current) clearTimeout(lockTimer.current)
  }, [])

  function confirm() {
    if (locked) return
    setLocked(true)
    onPress()
    lockTimer.current = setTimeout(() => {
      lockTimer.current = null
      setLocked(false)
    }, MESSAGE_ACTION_LOCK_MS)
  }

  return (
    <View style={{ minHeight: 44, marginTop: 10, flexDirection: 'row', alignItems: 'center' }}>
      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={t('messageBubble.confirmAgentAction')}
        accessibilityState={{ disabled: locked }}
        disabled={locked}
        onPress={confirm}
        testID="message-pending-action-confirm"
        style={{
          minHeight: 44,
          maxWidth: '100%',
          borderRadius: Math.min(colors.ui.radius.controlMiddle, 8),
          paddingHorizontal: 13,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          backgroundColor: locked
            ? colors.ui.control.disabledBackground
            : colors.ui.control.primaryBackground,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: locked
            ? colors.ui.control.disabledBorder
            : colors.ui.control.primaryBorder,
        }}
      >
        <AppIcon
          name="shield"
          color={locked ? colors.textTertiary : colors.ui.control.primaryForeground}
          size={16}
          strokeWidth={appIconStroke.strong}
        />
        <Text
          numberOfLines={1}
          style={{
            color: locked ? colors.textTertiary : colors.ui.control.primaryForeground,
            fontSize: 12,
            lineHeight: 17,
            fontWeight: '800',
          }}
        >
          {t('messageBubble.confirmAgentAction')}
        </Text>
      </IslePressable>
    </View>
  )
}

function useThrottledStreamingText(text: string, active: boolean): string {
  const [renderedText, setRenderedText] = useState(text)
  // React may batch several timer ticks before it runs a state updater.
  const frame = useRef(text)
  const latestText = useRef(text)
  const renderTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    latestText.current = text
    if (!active || text === frame.current || !text.startsWith(frame.current)) {
      if (renderTimer.current !== null) {
        clearTimeout(renderTimer.current)
        renderTimer.current = null
      }
      frame.current = text
      setRenderedText(text)
      return
    }

    if (renderTimer.current !== null) return
    const flush = () => {
      const target = latestText.current
      frame.current = nextStreamingTextFrame(frame.current, target)
      renderTimer.current = frame.current === target ? null : setTimeout(flush, STREAMING_RENDER_THROTTLE_MS)
      setRenderedText(frame.current)
    }
    renderTimer.current = setTimeout(flush, STREAMING_RENDER_THROTTLE_MS)
  }, [active, text])

  useEffect(() => () => {
    if (renderTimer.current !== null) clearTimeout(renderTimer.current)
    renderTimer.current = null
  }, [])

  return renderedText
}

function nextStreamingTextFrame(current: string, next: string): string {
  const backlog = next.length - current.length
  if (backlog <= STREAMING_RENDER_TEXT_STEP) return next
  const frameStep = backlog > STREAMING_RENDER_FAST_FORWARD_THRESHOLD
    ? Math.max(STREAMING_RENDER_TEXT_STEP, Math.ceil(backlog * 0.55))
    : STREAMING_RENDER_TEXT_STEP
  const end = current.length + frameStep
  // Include the low surrogate when the boundary lands inside a code point.
  return next.slice(0, (next.codePointAt(end - 1) ?? 0) > 0xffff ? end + 1 : end)
}

function MessageBody({
  conversationId,
  message,
  displayText,
  hasReceipt,
  isUser,
  isStreamingContent,
  motion,
  onLayoutChangeRequest,
}: {
  conversationId: string
  message: Message
  displayText: string
  hasReceipt: boolean
  isUser: boolean
  isStreamingContent: boolean
  motion: MotionIntensity
  onLayoutChangeRequest?: () => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const userMessage = colors.ui.message
  const paused = message.responseLifecycle?.stage === 'paused'
  const pauseReason = paused ? message.responseLifecycle?.history?.slice().reverse().find(entry => entry.stage === 'paused')?.summary : undefined
  const pausedLabel = pauseReason
    ? t('messageBubble.pausedResponseReason', { reason: pauseReason })
    : t('messageBubble.pausedResponse')

  return (
    <>
      {message.attachments?.length ? (
        <Text style={{ color: isUser ? userMessage.userForeground : colors.textSecondary, fontSize: 12, fontWeight: '700', marginBottom: 6 }}>
          {t('messageBubble.attachmentCount', { count: message.attachments.length })}
        </Text>
      ) : null}
      {message.attachments?.some(item => item.textSnapshot) ? (
        <MessageTextAttachments key={`${conversationId}:${message.id}`} attachments={message.attachments} />
      ) : null}
      <RenderGuard label={t('messageBubble.messageContent')} fallbackText={displayText} compact>
        {displayText ? (
          <MessageBodyReveal active={isStreamingContent}>
            <MessageContent content={displayText} isUser={isUser} isStreaming={isStreamingContent} onLayoutChangeRequest={onLayoutChangeRequest} selectionEnabled={false} />
            {!isUser && isStreamingContent ? <StreamingCursor motion={motion} /> : null}
          </MessageBodyReveal>
        ) : !isUser && !hasReceipt && !isStreamingContent && message.status !== 'cancelled' && !paused ? (
          <Text style={{ color: isUser ? userMessage.userForeground : colors.textSecondary, fontSize: 13, lineHeight: 20 }}>
            {t('messageBubble.emptyResponse')}
          </Text>
        ) : isUser ? (
          <TypingDots motion={motion} />
        ) : null}
      </RenderGuard>
      {!isUser && paused ? (
        <Text testID="message-paused-reason" accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 20, marginTop: displayText ? 10 : 0 }}>
          {pausedLabel}
        </Text>
      ) : null}
      {!isUser && message.status === 'error' && message.errorHasPartialResponse ? (
        <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 13, lineHeight: 20, marginTop: 10 }}>
          {relocalizeUserFacingError('', message.errorCode, t)}
        </Text>
      ) : null}
      {!isUser && message.citations?.length ? (
        <MessageSources key={`${conversationId}:${message.id}`} conversationId={conversationId} messageId={message.id} citations={message.citations} onLayoutChangeRequest={onLayoutChangeRequest} />
      ) : null}
    </>
  )
}

function StreamingCursor({ motion }: { motion: MotionIntensity }) {
  const { colors } = useAppTheme()
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={{ height: 17, marginTop: 2, justifyContent: 'center' }}
    >
      <MotiView
        from={{ opacity: motion === 'full' ? 0.25 : 0.78 }}
        animate={{ opacity: 0.9 }}
        transition={{
          loop: motion === 'full',
          type: 'timing',
          duration: motion === 'full' ? 650 : 1,
          easing: Easing.inOut(Easing.sin),
        }}
        style={{ width: 2, height: 15, borderRadius: 1, backgroundColor: colors.ui.icon.accentForeground }}
      />
    </View>
  )
}

function waitingProcessLayerLabel(traces: ProcessTrace[], t: TFunction): string | undefined {
  for (let index = traces.length - 1; index >= 0; index -= 1) {
    const trace = traces[index]
    if (!isAgentWorkflowWaitingTrace(trace)) continue
    const metadata = trace.metadata
    const pendingReason = pendingActionReason(metadata?.pendingAction)
    const reason = pendingReason ?? metadata?.failureCode
    if (reason === 'evidence_insufficient') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentEvidenceRepairRequired', '证据需要修复'), metadata, t)
    }
    if (reason === 'step_limit_reached') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentStepLimitReached', '已达到步骤上限'), metadata, t)
    }
    if (reason === 'permission_required') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentPermissionRequired', '需要确认后继续'), metadata, t)
    }
    if (metadata?.reason === 'workflow-review-required') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentWorkflowReviewRequired', 'workflow 需要审核'), metadata, t)
    }
    if (metadata?.reason === 'workflow-disabled') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentWorkflowDisabled', 'workflow 已停用'), metadata, t)
    }
    if (metadata?.reason === 'workflow-invalid') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentWorkflowInvalid', 'workflow 定义无效'), metadata, t)
    }
    if (metadata?.reason === 'workflow-selection-ambiguous') {
      return withWaitingWorkflowContext(translateMessageBubbleLabel(t, 'messageBubble.agentWorkflowSelectionAmbiguous', 'workflow 选择不明确'), metadata, t)
    }
  }
  return undefined
}

function isAgentWorkflowWaitingTrace(trace: ProcessTrace): boolean {
  return isAgentWorkflowEnvelopeTrace(trace)
}

function agentWorkflowContinuationActionLabel(
  t: TFunction,
  pendingAction: ReturnType<typeof getWorkflowPendingActionFromMessage>,
  continuationAction: ReturnType<typeof getWorkflowContinuationActionFromMessage>,
): string {
  const context = workflowContextLabelFromRecords(t, pendingAction, continuationAction, true)
  if (continuationAction?.reason === 'failed') {
    return context
      ? t('messageBubble.retryAgentWorkflowStepWithContext', { context })
      : t('messageBubble.retryAgentWorkflowStep')
  }
  return context
    ? t('messageBubble.continueAgentWorkflowWithContext', { context })
    : t('messageBubble.continueAgentWorkflow')
}

function agentWorkflowRecoveryActionLabel(
  t: TFunction,
  recoveryAction: ReturnType<typeof getWorkflowRecoveryActionFromMessage>,
): string {
  const context = workflowContextLabelFromRecords(t, recoveryAction, undefined, true)
  return context
    ? t('messageBubble.reviewWorkflowSettingsWithContext', { context })
    : t('messageBubble.reviewWorkflowSettings')
}

function withWaitingWorkflowContext(label: string, metadata: Record<string, unknown> | undefined, t: TFunction): string {
  const context = workflowContextLabelFromTraceMetadata(metadata, t, false)
  return context ? `${label} · ${context}` : label
}

function workflowContextLabelFromTraceMetadata(metadata: Record<string, unknown> | undefined, t: TFunction, includeId: boolean): string {
  if (!metadata) return ''
  return workflowContextLabelFromRecords(t, metadata.pendingAction, metadata, includeId)
}

function workflowContextLabelFromRecords(t: TFunction, primary: unknown, secondary: unknown, includeId: boolean): string {
  const primaryRecord = asWorkflowContextRecord(primary)
  const secondaryRecord = asWorkflowContextRecord(secondary)
  const workflowName = workflowContextText(primaryRecord?.workflowName ?? secondaryRecord?.workflowName, 80)
  const workflowExpectedOutput = workflowContextText(primaryRecord?.workflowExpectedOutput ?? secondaryRecord?.workflowExpectedOutput, 40)
  const workflowId = includeId
    ? workflowContextText(primaryRecord?.workflowId ?? secondaryRecord?.workflowId, 64)
    : ''
  return [
    workflowName,
    workflowExpectedOutput ? t('messageBubble.agentWorkflowOutputContext', { output: workflowExpectedOutput }) : '',
    workflowId ? t('messageBubble.agentWorkflowIdContext', { id: workflowId }) : '',
  ].filter(Boolean).join(' · ')
}

function workflowContextText(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim()) return ''
  return clampTraceText(redactSensitiveText(value.trim()), limit).replace(/\s+/g, ' ')
}

function asWorkflowContextRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function pendingActionReason(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const reason = (value as Record<string, unknown>).reason
  return typeof reason === 'string' ? reason : undefined
}

function hasAndroidUndoFollowUp(traces: ProcessTrace[]): boolean {
  return traces.some(isAndroidUndoFollowUpTrace)
}

function isAndroidUndoFollowUpTrace(trace: ProcessTrace): boolean {
  const metadata = trace.metadata
  return isWorkflowAndroidUndoFollowUpTrace(trace) &&
    typeof metadata?.androidUndoOperationCount === 'number' &&
    metadata.androidUndoOperationCount > 0 &&
    metadata.androidUndoToolName === 'android.files.undo_operations' &&
    metadata.androidUndoRequiresVisibleConfirmation === true
}

function isWorkflowAndroidUndoFollowUpTrace(trace: ProcessTrace): boolean {
  return isAgentWorkflowEnvelopeTrace(trace)
}

function hasSafeAgentActionPrompt(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return Boolean(clampTraceText(redactSensitiveText(value.trim()), AGENT_ACTION_PROMPT_VISIBILITY_LIMIT).trim())
}

type MessageActionSheetAction = {
  id: string
  label: string
  icon: AppIconName
  onPress: () => void
  danger?: boolean
  emphasized?: boolean
  disabled?: boolean
}

function MessageActionSheet({
  message,
  displayText,
  isLastAssistant,
  onClose,
  onCopy,
  copyPhase = 'idle',
  canCopyProcessTrace,
  onCopyProcessTrace,
  copyTracePhase = 'idle',
  onCopyWorkArtifact,
  copyArtifactPhase = 'idle',
  onContinueWorkArtifact,
  canContinueAgentWorkflow,
  onContinueAgentWorkflow,
  canConfirmAction,
  onConfirmAction,
  canPrepareAndroidUndo,
  onPrepareAndroidUndo,
  canRepairAgentEvidence,
  onRepairAgentEvidence,
  canOpenWorkflowSettings,
  reviewWorkflowSettingsLabel,
  canSaveWorkflowSkill,
  onSaveWorkflowSkill,
  onSpeak,
  onStopSpeaking,
  onConfigure,
  onRetry,
  onRegenerate,
  onDelete,
  onQuote,
  onBranch,
  onCreateDocument,
  onReport,
  onOpenUsage,
  reportingAvailable,
  onEdit,
  onStartMultiSelect,
}: {
  message: Message
  displayText: string
  isLastAssistant: boolean
  onClose: () => void
  onCopy?: () => void
  copyPhase?: ActionFeedbackPhase
  canCopyProcessTrace: boolean
  onCopyProcessTrace?: () => void
  copyTracePhase?: ActionFeedbackPhase
  onCopyWorkArtifact?: () => void
  copyArtifactPhase?: ActionFeedbackPhase
  onContinueWorkArtifact?: () => void
  canContinueAgentWorkflow: boolean
  onContinueAgentWorkflow?: () => void
  canConfirmAction: boolean
  onConfirmAction?: () => void
  canPrepareAndroidUndo: boolean
  onPrepareAndroidUndo?: () => void
  canRepairAgentEvidence: boolean
  onRepairAgentEvidence?: () => void
  canOpenWorkflowSettings: boolean
  reviewWorkflowSettingsLabel: string
  canSaveWorkflowSkill: boolean
  onSaveWorkflowSkill?: () => void
  onSpeak?: () => void
  onStopSpeaking?: () => void
  onConfigure?: () => void
  onRetry?: () => void
  onRegenerate?: () => void
  onDelete?: () => void
  onQuote?: () => void
  onBranch?: () => void
  onCreateDocument?: () => void
  onReport?: () => void
  onOpenUsage?: () => void
  reportingAvailable: boolean
  onEdit?: () => void
  onStartMultiSelect?: () => void
}) {
  const { colors, isLiquidGlass, canonicalThemeId } = useAppTheme()
  const { t } = useTranslation()
  const motion = useMotionPreference()
  const insets = useSafeAreaInsets()
  const { width, height } = useWindowDimensions()
  const isWeb = Platform.OS === 'web'
  const actionsLabel = t('messageBubble.actions')
  const actionChrome = resolveMessageActionChrome(colors, isLiquidGlass)
  const menuExpression = resolveThemeComponentExpression(canonicalThemeId, 'menu')
  const themeExpression = resolveThemeExpression(canonicalThemeId)
  const menuRadius = menuExpression.shape === 'angular'
    ? 2
    : menuExpression.shape === 'soft'
      ? 20
      : menuExpression.shape === 'material'
        ? 16
        : 24
  const menuSurface = menuExpression.surface === 'boundary'
    ? colors.ui.semantic.surface.base
    : menuExpression.surface === 'atmosphere'
      ? colors.ui.semantic.surface.overlay
      : menuExpression.surface === 'tonal'
        ? colors.ui.semantic.surface.raised
        : colors.ui.semantic.chrome.background
  const menuBorder = menuExpression.surface === 'atmosphere'
    ? colors.ui.control.focus
    : menuExpression.surface === 'lens'
      ? colors.ui.actionBar.itemBorder
      : actionChrome.barBorder
  const menuBorderWidth = menuExpression.border === 'none'
    ? 0
    : menuExpression.border === 'outline' || menuExpression.border === 'edge-highlight'
      ? 1
      : StyleSheet.hairlineWidth
  const menuFrom = motion !== 'full'
    ? { opacity: 1, translateY: 0, scale: 1 }
    : menuExpression.motion === 'precision'
      ? { opacity: 0, translateY: 6, scale: 1 }
      : menuExpression.motion === 'organic'
        ? { opacity: 0, translateY: 18, scale: 0.985 }
        : menuExpression.motion === 'material'
          ? { opacity: 0, translateY: 24, scale: 0.99 }
          : { opacity: 0, translateY: 30, scale: 0.965 }
  const menuTransition = motion !== 'full'
    ? { type: 'timing' as const, duration: 1 }
    : menuExpression.motion === 'fluid'
      ? { type: 'spring' as const, damping: 19, stiffness: 190, mass: 0.9 }
      : { type: 'timing' as const, duration: themeExpression.motion.duration.panel }
  const webGlassStyle = menuExpression.surface === 'lens' && isWeb
    ? ({ backdropFilter: 'blur(18px) saturate(1.12)', WebkitBackdropFilter: 'blur(18px) saturate(1.12)' } as unknown as ViewStyle)
    : undefined
  const [showMore, setShowMore] = useState(false)
  const firstActionRef = useRef<View>(null)
  function focusFirstAction() {
    if (isWeb) firstActionRef.current?.focus()
  }
  useEffect(() => { focusFirstAction() }, [showMore])
  const actionLockedRef = useRef(false)
  const unlockTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isUser = message.role === 'user'
  const hasText = !!displayText.trim()
  const pendingWorkflowAction = !isUser ? getWorkflowPendingActionFromMessage(message) : undefined
  const workflowContinuationAction = !isUser ? getWorkflowContinuationActionFromMessage(message) : undefined
  const continueAgentWorkflowLabel = agentWorkflowContinuationActionLabel(t, pendingWorkflowAction, workflowContinuationAction)

  useEffect(() => () => {
    if (unlockTimer.current) clearTimeout(unlockTimer.current)
  }, [])

  function action(id: string, label: string, icon: AppIconName, onPress: (() => void) | undefined, options: Pick<MessageActionSheetAction, 'danger' | 'emphasized' | 'disabled'> = {}): MessageActionSheetAction | null {
    return onPress ? { id, label, icon, onPress, ...options } : null
  }

  const priorityActions = [
    action('stop-speaking', t('messageBubble.stopSpeaking'), 'stop', onStopSpeaking),
    !isUser && canConfirmAction ? action('confirm', t('messageBubble.confirmAgentAction'), 'shield', onConfirmAction, { emphasized: true }) : null,
    !isUser && canContinueAgentWorkflow ? action('continue-workflow', continueAgentWorkflowLabel, 'back-next', onContinueAgentWorkflow, { emphasized: true }) : null,
    !isUser && canRepairAgentEvidence ? action('repair-evidence', t('messageBubble.repairAgentEvidence'), 'search', onRepairAgentEvidence, { emphasized: true }) : null,
    !isUser && canPrepareAndroidUndo ? action('android-undo', t('messageBubble.prepareAndroidUndo'), 'undo', onPrepareAndroidUndo, { emphasized: true }) : null,
  ].filter((item): item is MessageActionSheetAction => item !== null)
  const commonActions = [
    hasText ? action('copy', t(copyPhase === 'success' ? 'common.copied' : 'common.copy'), copyPhase === 'success' ? 'check' : 'copy', onCopy, { disabled: copyPhase === 'pending' }) : null,
    isUser && hasText ? action('edit', t('common.edit'), 'edit', onEdit) : null,
    !isUser && (message.status === 'error' || message.status === 'cancelled') ? action('retry', t('messageBubble.retry'), 'retry', onRetry, { emphasized: true }) : null,
    !isUser && isLastAssistant && message.status !== 'streaming' ? action('regenerate', t('messageBubble.regenerate'), 'regenerate', onRegenerate) : null,
    hasText ? action('quote', t('messageBubble.quote'), 'paste', onQuote) : null,
    action('branch-chat', t('messageBubble.branchChat'), 'new-chat', onBranch),
    action('create-document', t('documents.createFromAnswer'), 'file-json', onCreateDocument),
    !isUser && hasText ? action('speak', t('messageBubble.speak'), 'voice', onSpeak) : null,
  ].filter((item): item is MessageActionSheetAction => item !== null)
  const secondaryActions = [
    action('request-detail', t('usage.receiptDetails'), 'chart', onOpenUsage),
    action('report', t(reportingAvailable ? 'contentReport.title' : 'contentReport.unavailableAction'), 'shield', onReport),
    canCopyProcessTrace ? action('copy-trace', t(copyTracePhase === 'success' ? 'common.copied' : 'messageBubble.copyProcessTrace'), copyTracePhase === 'success' ? 'check' : 'trace', onCopyProcessTrace, { disabled: copyTracePhase === 'pending' }) : null,
    action('copy-artifact', t(copyArtifactPhase === 'success' ? 'common.copied' : 'messageBubble.copyWorkArtifact'), copyArtifactPhase === 'success' ? 'check' : 'list-check', onCopyWorkArtifact, { disabled: copyArtifactPhase === 'pending' }),
    action('continue-artifact', t('messageBubble.continueWorkArtifact'), 'spark', onContinueWorkArtifact),
    !isUser && canOpenWorkflowSettings ? action('workflow-settings', reviewWorkflowSettingsLabel, 'settings-sliders', onConfigure) : null,
    !isUser && canSaveWorkflowSkill ? action('save-workflow', t('messageBubble.saveAgentWorkflow'), 'workflow', onSaveWorkflowSkill) : null,
    action('multi-select', t('messageBubble.multiSelect'), 'list-check', onStartMultiSelect),
    !isUser && message.status === 'error' ? action('configure', t('messageBubble.configure'), 'settings-sliders', onConfigure) : null,
    action('delete', t('common.delete'), 'delete', onDelete, { danger: true }),
  ].filter((item): item is MessageActionSheetAction => item !== null)
  const prioritizedActions = [...priorityActions, ...commonActions]
  if (!prioritizedActions.length) prioritizedActions.push(...secondaryActions.splice(0, MESSAGE_ACTION_PRIMARY_LIMIT))
  const primaryActions = prioritizedActions.slice(0, MESSAGE_ACTION_PRIMARY_LIMIT)
  const overflowActions = [...prioritizedActions.slice(MESSAGE_ACTION_PRIMARY_LIMIT), ...secondaryActions]
  const visibleActions = showMore ? overflowActions : primaryActions

  function run(item: MessageActionSheetAction) {
    if (actionLockedRef.current) return
    actionLockedRef.current = true
    if (unlockTimer.current) clearTimeout(unlockTimer.current)
    unlockTimer.current = setTimeout(() => {
      actionLockedRef.current = false
      unlockTimer.current = null
    }, MESSAGE_ACTION_LOCK_MS)
    onClose()
    item.onPress()
  }

  const sheetMaxHeight = Math.max(260, height - Math.max(insets.top, 12) - 24)
  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      accessibilityLabel={isWeb ? actionsLabel : undefined}
      onRequestClose={onClose}
      onShow={focusFirstAction}
    >
      <View style={{ flex: 1, justifyContent: 'flex-end', paddingHorizontal: width < 380 ? 10 : 16, paddingBottom: Math.max(insets.bottom, 10) }}>
        <AppBackdrop
          onPress={onClose}
          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.backdrop }}
        />
        <MotiView
          testID="message-action-sheet"
          accessibilityRole={isWeb ? undefined : 'menu'}
          accessibilityLabel={isWeb ? undefined : actionsLabel}
          accessibilityViewIsModal={isWeb ? undefined : true}
          from={menuFrom}
          animate={{ opacity: 1, translateY: 0, scale: 1 }}
          transition={menuTransition}
          style={[
            {
              width: '100%',
              maxWidth: MESSAGE_ACTION_SHEET_MAX_WIDTH,
              maxHeight: sheetMaxHeight,
              alignSelf: 'center',
              borderRadius: menuRadius,
              borderWidth: menuBorderWidth,
              borderColor: menuBorder,
              backgroundColor: menuSurface,
              overflow: 'hidden',
              elevation: menuExpression.elevation === 'layered' ? 18 : menuExpression.elevation === 'none' ? 0 : 8,
              shadowColor: colors.shadowTint,
              shadowOpacity: menuExpression.elevation === 'layered' ? 0.2 : menuExpression.elevation === 'none' ? 0 : 0.1,
              shadowRadius: menuExpression.elevation === 'layered' ? 20 : menuExpression.elevation === 'none' ? 0 : 12,
              shadowOffset: { width: 0, height: menuExpression.elevation === 'none' ? 0 : 8 },
              ...(colors.ui.liquidGlass ? glassShadowStyle(colors, 'floating') : {}),
            },
            webGlassStyle,
          ]}
        >
          <View style={{ minHeight: menuExpression.density === 'compact' ? 50 : 58, flexDirection: 'row', alignItems: 'center', gap: menuExpression.density === 'airy' ? 12 : 10, paddingLeft: menuExpression.shape === 'angular' ? 12 : 16, paddingRight: 7, borderBottomWidth: menuExpression.border === 'none' ? 0 : StyleSheet.hairlineWidth, borderBottomColor: menuBorder }}>
            {showMore ? (
              <IslePressable
                haptic
                accessibilityRole="button"
                accessibilityLabel={t('common.back')}
                onPress={() => setShowMore(false)}
                style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
              >
                <AppIcon name="back-previous" color={colors.textSecondary} size={18} strokeWidth={appIconStroke.strong} />
              </IslePressable>
            ) : null}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ color: colors.text, fontSize: menuExpression.density === 'compact' ? 14 : 15, lineHeight: 20, fontWeight: menuExpression.motion === 'material' ? '700' : '900', letterSpacing: menuExpression.motion === 'precision' ? 0.3 : 0 }}>
                {showMore ? t('messageBubble.moreActions') : actionsLabel}
              </Text>
              <Text numberOfLines={1} style={{ color: colors.textTertiary, fontSize: 11, lineHeight: 15, marginTop: 1 }}>
                {isUser ? t('messageBubble.userMessage') : t('messageBubble.assistantMessage')}
              </Text>
            </View>
            <IslePressable
              accessibilityRole="button"
              accessibilityLabel={t('common.close')}
              onPress={onClose}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              <AppIcon name="close" color={colors.textTertiary} size={18} strokeWidth={appIconStroke.strong} />
            </IslePressable>
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={visibleActions.length > 6}
            contentContainerStyle={{ padding: menuExpression.density === 'compact' ? 6 : 8, gap: menuExpression.motion === 'precision' ? 0 : menuExpression.motion === 'organic' ? 5 : 2 }}
          >
            {visibleActions.map((item, index) => (
              <MessageActionSheetRow key={item.id} action={item} onPress={() => run(item)}
                controlRef={index === 0 ? firstActionRef : undefined} />
            ))}
            {!showMore && overflowActions.length ? (
              <MessageActionSheetRow
                action={{
                  id: 'more',
                  label: t('messageBubble.moreActions'),
                  icon: 'more',
                  onPress: () => setShowMore(true),
                }}
                onPress={() => setShowMore(true)}
                controlRef={primaryActions.length === 0 ? firstActionRef : undefined}
              />
            ) : null}
          </ScrollView>
        </MotiView>
      </View>
    </Modal>
  )
}

function MessageActionSheetRow({ action, onPress, controlRef }: {
  action: MessageActionSheetAction
  onPress: () => void
  controlRef?: RefObject<View | null>
}) {
  const { colors, isLiquidGlass, canonicalThemeId } = useAppTheme()
  const actionChrome = resolveMessageActionChrome(colors, isLiquidGlass)
  const menuExpression = resolveThemeComponentExpression(canonicalThemeId, 'menu')
  const foreground = action.danger
    ? colors.ui.tone.danger.foreground
    : action.emphasized
      ? colors.ui.icon.accentForeground
      : colors.textSecondary
  const background = action.danger
    ? colors.ui.tone.danger.background
    : action.emphasized
      ? colors.ui.actionBar.itemActiveBackground
      : menuExpression.surface === 'boundary'
        ? 'transparent'
        : menuExpression.surface === 'atmosphere'
          ? colors.ui.semantic.surface.base
          : menuExpression.surface === 'tonal'
            ? colors.ui.semantic.surface.muted
            : actionChrome.itemSurface
  const rowRadius = menuExpression.shape === 'angular'
    ? 0
    : menuExpression.shape === 'soft'
      ? 16
      : menuExpression.shape === 'material'
        ? 12
        : 18
  const iconSurface = menuExpression.motion === 'organic'
    ? colors.ui.icon.accentBackground
    : menuExpression.motion === 'fluid'
      ? colors.ui.semantic.chrome.background
      : 'transparent'
  const pressedOpacity = menuExpression.interaction === 'direct'
    ? 0.72
    : menuExpression.interaction === 'physical'
      ? 0.86
      : 0.9
  return (
    <IslePressable
      ref={controlRef}
      haptic
      testID={`message-action-menu-item-${canonicalThemeId}-${action.id}`}
      accessibilityRole={Platform.OS === 'web' ? 'button' : 'menuitem'}
      accessibilityLabel={action.label}
      disabled={action.disabled}
      accessibilityState={{ busy: action.disabled }}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 50,
        flexDirection: 'row',
        alignItems: 'center',
        gap: menuExpression.density === 'airy' ? 13 : 10,
        paddingHorizontal: menuExpression.density === 'compact' ? 10 : 13,
        borderRadius: rowRadius,
        backgroundColor: pressed ? colors.ui.actionBar.itemActiveBackground : background,
        borderWidth: action.danger || menuExpression.border === 'edge-highlight' ? StyleSheet.hairlineWidth : 0,
        borderBottomWidth: !action.danger && menuExpression.border === 'divider' ? StyleSheet.hairlineWidth : undefined,
        borderColor: action.danger ? colors.ui.tone.danger.border : actionChrome.itemBorder,
        opacity: pressed ? pressedOpacity : 1,
      })}
    >
      <View style={{ width: menuExpression.motion === 'precision' ? 24 : 30, height: menuExpression.motion === 'precision' ? 24 : 30, borderRadius: menuExpression.motion === 'organic' || menuExpression.motion === 'fluid' ? 15 : menuExpression.motion === 'material' ? 8 : 0, alignItems: 'center', justifyContent: 'center', backgroundColor: iconSurface, borderWidth: menuExpression.motion === 'fluid' ? StyleSheet.hairlineWidth : 0, borderColor: actionChrome.itemBorder }}>
        <AppIcon name={action.icon} color={foreground} size={17} strokeWidth={appIconStroke.strong} />
      </View>
      <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: foreground, fontSize: menuExpression.density === 'compact' ? 13 : 13.5, lineHeight: 18, fontWeight: menuExpression.motion === 'material' ? '600' : '800', letterSpacing: menuExpression.motion === 'precision' ? 0.15 : 0 }}>
        {action.label}
      </Text>
      {action.id === 'more' ? <AppIcon name="back-next" color={colors.textTertiary} size={16} /> : null}
    </IslePressable>
  )
}

function WorkArtifactQuickActions({
  hapticsEnabled,
  onCopy,
  copyPhase = 'idle',
  onContinue,
}: {
  hapticsEnabled: boolean
  onCopy?: () => void
  copyPhase?: ActionFeedbackPhase
  onContinue?: () => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const { t } = useTranslation()
  const actionChrome = resolveMessageActionChrome(colors, isLiquidGlass)
  if (!onCopy && !onContinue) return null

  function run(action?: () => void) {
    return () => {
      if (!action) return
      if (hapticsEnabled) void Haptics.selectionAsync()
      action()
    }
  }

  return (
    <View
      style={{
        alignSelf: 'flex-end',
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        flexShrink: 0,
        gap: 6,
        marginTop: 10,
      }}
    >
      {onCopy ? (
        <WorkArtifactQuickActionButton
          label={t(copyPhase === 'success' ? 'common.copied' : 'messageBubble.copyWorkArtifact')}
          disabled={copyPhase === 'pending'}
          onPress={run(onCopy)}
          backgroundColor={actionChrome.itemSurface}
          borderColor={actionChrome.itemBorder}
        >
          <AppIcon name={copyPhase === 'success' ? 'check' : 'list-check'} color={copyPhase === 'success' ? colors.ui.tone.success.foreground : colors.textSecondary} size={16} strokeWidth={appIconStroke.strong} />
        </WorkArtifactQuickActionButton>
      ) : null}
      {onContinue ? (
        <WorkArtifactQuickActionButton
          label={t('messageBubble.continueWorkArtifact')}
          onPress={run(onContinue)}
          backgroundColor={actionChrome.itemSurface}
          borderColor={actionChrome.itemBorder}
        >
          <AppIcon name="spark" color={colors.ui.icon.accentForeground} size={16} strokeWidth={appIconStroke.strong} />
        </WorkArtifactQuickActionButton>
      ) : null}
    </View>
  )
}

function WorkArtifactQuickActionButton({
  label,
  children,
  backgroundColor,
  borderColor,
  onPress,
  disabled = false,
}: {
  label: string
  children: ReactNode
  backgroundColor: string
  borderColor: string
  onPress: () => void
  disabled?: boolean
}) {
  const { colors } = useAppTheme()
  return (
    <IslePressable
      onPress={onPress}
      disabled={disabled}
      accessibilityState={{ busy: disabled }}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => ({
        width: 44,
        height: 44,
        borderRadius: colors.ui.radius.controlSmall,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor,
        opacity: pressed ? 0.78 : 1,
      })}
    >
      {children}
    </IslePressable>
  )
}

function MessageBodyReveal({ active, children }: { active: boolean; children: ReactNode }) {
  if (!active) return <View>{children}</View>

  return (
    <View style={{ marginTop: active ? 4 : 0 }}>
      {children}
    </View>
  )
}

function canShowActionBar({
  message,
  displayText,
  isLastAssistant,
  onCopy,
  canCopyProcessTrace,
  canCopyWorkArtifact,
  canContinueWorkArtifact,
  canConfirmAction,
  canContinueAgentWorkflow,
  canPrepareAndroidUndo,
  canRepairAgentEvidence,
  canOpenWorkflowSettings,
  canSaveWorkflowSkill,
  canDeleteMessage,
  canQuoteMessage,
  canEditMessage,
  canStartMessageMultiSelect,
  onRetry,
  onRegenerate,
  onSpeak,
  onConfigure,
}: {
  message: Message
  displayText: string
  isLastAssistant: boolean
  onCopy?: (message: Message) => void
  canCopyProcessTrace: boolean
  canCopyWorkArtifact: boolean
  canContinueWorkArtifact: boolean
  canConfirmAction: boolean
  canContinueAgentWorkflow: boolean
  canPrepareAndroidUndo: boolean
  canRepairAgentEvidence: boolean
  canOpenWorkflowSettings: boolean
  canSaveWorkflowSkill: boolean
  canDeleteMessage: boolean
  canQuoteMessage: boolean
  canEditMessage: boolean
  canStartMessageMultiSelect: boolean
  onRetry?: (message: Message) => void
  onRegenerate?: () => void
  onSpeak?: () => void
  onConfigure?: (message: Message) => void
}): boolean {
  if (message.status === 'sending') return false
  const hasText = displayText.length > 0
  if (message.role === 'user') return (hasText && !!onCopy) || canDeleteMessage || canQuoteMessage || canEditMessage || canStartMessageMultiSelect
  const hasCommonActions = (hasText && (!!onCopy || !!onSpeak)) || canCopyProcessTrace || canCopyWorkArtifact || canContinueWorkArtifact || canQuoteMessage
  const hasRegenerate = isLastAssistant && message.status !== 'streaming' && !!onRegenerate
  const hasRecoveryActions = (message.status === 'error' && !!onConfigure) || ((message.status === 'error' || message.status === 'cancelled') && !!onRetry)
  return hasCommonActions || hasRegenerate || canConfirmAction || canContinueAgentWorkflow || canPrepareAndroidUndo || canRepairAgentEvidence || canOpenWorkflowSettings || canSaveWorkflowSkill || hasRecoveryActions || canDeleteMessage || canStartMessageMultiSelect
}

function translateMessageBubbleLabel(t: TFunction, key: string, fallback: string): string {
  const translated = t(key, { defaultValue: fallback })
  return typeof translated === 'string' && translated !== key ? translated : fallback
}

function TypingDots({ motion }: { motion: MotionIntensity }) {
  const { colors, canonicalThemeId } = useAppTheme()
  const grammar = resolveThemeComponentExpression(canonicalThemeId, 'loading').motion

  if (grammar === 'precision') {
    return (
      <View testID={`message-streaming-indicator-${canonicalThemeId}`} style={{ gap: 4, paddingVertical: 6 }}>
        {[14, 9, 5].map((width, index) => (
          <MotiView
            key={width}
            from={motion === 'full' ? { opacity: 0.22 } : { opacity: index === 0 ? 0.88 : 0.52 }}
            animate={{ opacity: index === 0 ? 0.88 : 0.52 }}
            transition={{ loop: motion === 'full', type: 'timing', duration: motion === 'full' ? 420 : 1, delay: motion === 'full' ? index * 60 : 0 }}
            style={{ width, height: 2, borderRadius: 1, backgroundColor: colors.textSecondary }}
          />
        ))}
      </View>
    )
  }

  if (grammar === 'material') {
    return (
      <View testID={`message-streaming-indicator-${canonicalThemeId}`} style={{ width: 38, height: 4, marginVertical: 8, borderRadius: 4, overflow: 'hidden', backgroundColor: colors.ui.semantic.surface.muted }}>
        <MotiView
          from={{ translateX: motion === 'full' ? -14 : 10, opacity: 0.78 }}
          animate={{ translateX: motion === 'full' ? 38 : 10, opacity: 1 }}
          transition={{ loop: motion === 'full', type: 'timing', duration: motion === 'full' ? 680 : 1 }}
          style={{ width: 14, height: 4, borderRadius: 4, backgroundColor: colors.ui.control.primaryBackground }}
        />
      </View>
    )
  }

  if (grammar === 'fluid') {
    return (
      <View testID={`message-streaming-indicator-${canonicalThemeId}`} style={{ width: 42, height: 12, marginVertical: 5, borderRadius: 8, overflow: 'hidden', backgroundColor: colors.ui.actionBar.itemBackground, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.actionBar.itemBorder }}>
        <MotiView
          from={{ translateX: motion === 'full' ? -18 : 13, opacity: 0.32, scaleX: 0.72 }}
          animate={{ translateX: motion === 'full' ? 42 : 13, opacity: 0.92, scaleX: 1 }}
          transition={{ loop: motion === 'full', type: 'timing', duration: motion === 'full' ? 920 : 1 }}
          style={{ width: 16, height: 10, marginTop: 1, borderRadius: 7, backgroundColor: colors.ui.icon.accentForeground }}
        />
      </View>
    )
  }

  return (
    <View testID={`message-streaming-indicator-${canonicalThemeId}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 7 }}>
      {[0, 1, 2].map((item) => (
        <MotiView
          key={item}
          from={motion === 'full' ? { opacity: 0.24, scale: 0.8, translateY: 2 } : { opacity: 0.82, scale: 1, translateY: 0 }}
          animate={{ opacity: 0.82, scale: 1, translateY: motion === 'full' ? -2 : 0 }}
          transition={{ loop: motion === 'full', type: 'timing', duration: motion === 'full' ? 760 : 1, delay: motion === 'full' ? item * 150 : 0 }}
          style={{ width: item === 1 ? 9 : 7, height: item === 1 ? 9 : 7, borderRadius: 6, backgroundColor: colors.textSecondary }}
        />
      ))}
    </View>
  )
}

/**
 * 消息属性比较函数 - 优化渲染性能
 * 返回 true 表示属性相同，跳过重新渲染
 */
const areMessagesEqual = (
  prevProps: MessageBubbleProps,
  nextProps: MessageBubbleProps
): boolean => {
  const prevMsg = prevProps.message
  const nextMsg = nextProps.message

  // 基础字段比较
  if (prevProps.conversationId !== nextProps.conversationId) return false
  if (prevMsg.id !== nextMsg.id) return false
  if (prevMsg.role !== nextMsg.role) return false
  if (prevMsg.content !== nextMsg.content) return false
  if (prevMsg.responseText !== nextMsg.responseText) return false
  if (prevMsg.errorCode !== nextMsg.errorCode) return false
  if (prevMsg.errorHasPartialResponse !== nextMsg.errorHasPartialResponse) return false
  if (prevMsg.status !== nextMsg.status) return false
  if (prevMsg.timestamp !== nextMsg.timestamp) return false
  if (prevMsg.citations !== nextMsg.citations) return false
  if (prevMsg.usageExecution !== nextMsg.usageExecution) return false
  if (prevMsg.usage !== nextMsg.usage) return false
  if (prevMsg.durationMs !== nextMsg.durationMs) return false
  if (prevMsg.estimatedTokens !== nextMsg.estimatedTokens) return false
  if (responseLifecycleSignature(prevMsg.responseLifecycle) !== responseLifecycleSignature(nextMsg.responseLifecycle)) return false

  // 附件和 traces 长度比较
  if (prevMsg.attachments?.length !== nextMsg.attachments?.length) return false
  if (Boolean(prevProps.onPrepareAndroidUndo) !== Boolean(nextProps.onPrepareAndroidUndo)) return false
  if (prevMsg.toolCalls !== nextMsg.toolCalls || prevMsg.reasoning !== nextMsg.reasoning || prevMsg.retrievalTrace !== nextMsg.retrievalTrace) {
    const previous = collectVisibleProcessTraces(prevMsg)
    const next = collectVisibleProcessTraces(nextMsg)
    // The text signature omits the manifest used by the undo action and its callback.
    if (nextProps.onPrepareAndroidUndo && (hasAndroidUndoFollowUp(previous) || hasAndroidUndoFollowUp(next))) return false
    if (createProcessTraceSignature(previous) !== createProcessTraceSignature(next)) return false
  }

  // 其他关键 props 比较
  if (prevProps.index !== nextProps.index) return false
  if (prevProps.motion !== nextProps.motion) return false
  if (prevProps.providerBrand !== nextProps.providerBrand) return false
  if (prevProps.isLastAssistant !== nextProps.isLastAssistant) return false
  if (prevProps.showThinkingStatus !== nextProps.showThinkingStatus) return false
  if (prevProps.activeActionMessageId !== nextProps.activeActionMessageId) return false
  if (prevProps.multiSelectActive !== nextProps.multiSelectActive) return false
  if (prevProps.selected !== nextProps.selected) return false
  if (Boolean(prevProps.onBranch) !== Boolean(nextProps.onBranch)) return false
  if (Boolean(prevProps.onRetry) !== Boolean(nextProps.onRetry)) return false
  if (Boolean(prevProps.onCreateDocument) !== Boolean(nextProps.onCreateDocument)) return false
  if (Boolean(prevProps.onReport) !== Boolean(nextProps.onReport)) return false
  if (prevProps.reportingAvailable !== nextProps.reportingAvailable) return false
  if (prevProps.onResumePaused !== nextProps.onResumePaused) return false
  if (prevProps.onSpeak !== nextProps.onSpeak || prevProps.onStopSpeaking !== nextProps.onStopSpeaking) return false

  return true
}

function responseLifecycleSignature(lifecycle: MessageResponseLifecycle | undefined): string {
  if (!lifecycle) return ''
  return JSON.stringify(lifecycle)
}

/**
 * 使用 memo 优化的 MessageBubble 组件
 *
 * 性能提升：在长对话（100+消息）中，当新消息流式更新时，
 * 其他消息不会重新渲染，滚动性能提升约 2 倍
 */
export const MessageBubble = memo(MessageBubbleComponent, areMessagesEqual)
import { MessageTextAttachments } from './MessageTextAttachments'

import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useIsleDialog } from '@/components/ui/isle'
import { FloatingComposer } from './FloatingComposer'
import { useConversationLock } from '@/hooks/useConversationLock'
import { useCompactKeyboardEditing } from '@/presentation/layout/useCompactKeyboardEditing'
import { useChatStore } from '@/store/chatStore'
import {
  useChatActiveComposerDockState,
} from './chatActiveComposerDockState'
import { StreamingIntentSheet } from './StreamingIntentSheet'

export type ChatActiveComposerDockProps = import('./chatActiveComposerDockState').ChatActiveComposerDockProps

export function ChatActiveComposerDock({
  conversation: activeConversation,
  chromeCollapsed,
  provider,
  insets,
  isStreaming,
  pendingNotice,
  initialDraft,
  initialDraftKey,
  initialAttachments,
  restoreInitialDraftIfEmpty,
  runtimeRepairIntent,
  intentDraft,
  composerCommands,
  composerReferences,
  multimodalPolicy,
  reasoningEffort,
  readyProviders,
  modelAccessSettings,
  confirmSwitchModel,
  composerOutputMode,
  supportsReasoningQuick,
  modeShowReasoningControl,
  modeShowOutputControl,
  modeComposerPlaceholder,
  modeSystemPromptPlaceholder,
  onToggleComposerOutputMode,
  modeOutputLocked,
  setPendingStreamingMessage,
  keyboardLift,
  keyboardMotion,
  composerPanel,
  setComposerPanel,
  collapseQuickTools,
  setComposerHeight,
  motion,
  markChromeActive,
  updateConversation,
  setIntentDraft,
  setPagerGestureLocked,
  showOptions,
  setShowOptions,
  keyboardVisible,
  setComposerFocused,
  setChromeCollapsed,
  onApplyStarter,
  goKnowledge,
  openWorkspaceReview,
  rememberCommandReference,
  safeStopMessage,
  scrollToLatestMessage,
}: ChatActiveComposerDockProps) {
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const onReplyStartFailure = useCallback((conversationId: string) => {
    if (useChatStore.getState().currentId !== conversationId) return
    dialog.toast({ title: t('chat.replyStartFailedAfterSave'), tone: 'warning', dedupeKey: 'reply-start-failed-after-save' })
  }, [dialog, t])
  const conversationLocked = useConversationLock(activeConversation.id)
  const compactEditing = useCompactKeyboardEditing()
  const repairConversationSelected = useChatStore((state) => Boolean(runtimeRepairIntent) && state.currentId === activeConversation.id)
  const {
    applyRuntimeRepairIntentDraft,
    applyStreamingIntent,
    cancelStreamingIntent,
    dismissRuntimeRepairIntent,
    handleClearPending,
    handleInputBlur,
    handleInputFocus,
    handleInteract,
    handleInteractEnd,
    handleOpenModelPicker,
    handleReasoningChange,
    handleSend,
    handleSendWhileStreaming,
    handleStop,
    handleSystemPromptChange,
    systemPrompt,
    runtimeRepairSubmission,
    sendRuntimeRepairIntent,
    visibleRuntimeRepairIntent,
  } = useChatActiveComposerDockState({
    conversation: activeConversation,
    runtimeRepairIntent: repairConversationSelected ? runtimeRepairIntent : undefined,
    intentDraft,
    composerOutputMode,
    setPendingStreamingMessage,
    composerPanel,
    setComposerPanel,
    collapseQuickTools,
    markChromeActive,
    updateConversation,
    setIntentDraft,
    setPagerGestureLocked,
    showOptions,
    setShowOptions,
    keyboardVisible,
    setComposerFocused,
    setChromeCollapsed,
    onApplyStarter,
    onReplyStartFailure,
    safeStopMessage,
    scrollToLatestMessage,
  })

  return (
    <>
      {intentDraft ? (
        <StreamingIntentSheet
          draft={intentDraft}
          insets={insets}
          keyboardLift={keyboardLift}
          onCancel={cancelStreamingIntent}
          onChoose={(intent) => void applyStreamingIntent(intent)}
        />
      ) : null}
      <FloatingComposer
        showAppNavigation={chromeCollapsed}
        showModelSelector={chromeCollapsed || compactEditing}
        insets={insets}
        streaming={isStreaming}
        pendingNotice={pendingNotice}
        initialDraft={initialDraft}
        initialDraftKey={initialDraftKey}
        initialAttachments={initialAttachments}
        restoreInitialDraftIfEmpty={restoreInitialDraftIfEmpty}
        externalSubmission={runtimeRepairSubmission}
        runtimeRepairIntent={visibleRuntimeRepairIntent}
        commands={composerCommands}
        references={composerReferences}
        multimodalPolicy={multimodalPolicy}
        reasoningEffort={reasoningEffort}
        provider={provider}
        conversation={activeConversation}
        requestedOutput={composerOutputMode}
        showReasoning={supportsReasoningQuick}
        showReasoningControl={modeShowReasoningControl}
        showOutputControl={modeShowOutputControl}
        onReasoningChange={handleReasoningChange}
        systemPrompt={systemPrompt}
        onSystemPromptChange={handleSystemPromptChange}
        inputPlaceholder={modeComposerPlaceholder}
        systemPromptPlaceholder={modeSystemPromptPlaceholder}
        onOpenModelPicker={handleOpenModelPicker}
        switchableProviders={readyProviders}
        modelAccessSettings={modelAccessSettings}
        onSwitchModel={confirmSwitchModel}
        modelSwitchDisabled={conversationLocked}
        onOpenReasoningPicker={handleOpenModelPicker}
        onOpenKnowledge={goKnowledge}
        onOpenWorkspaceReview={openWorkspaceReview}
        onToggleRequestedOutput={onToggleComposerOutputMode}
        outputModeLocked={modeOutputLocked}
        onClearPending={handleClearPending}
        onRuntimeRepairSubmit={sendRuntimeRepairIntent}
        onRuntimeRepairApplyDraft={applyRuntimeRepairIntentDraft}
        onRuntimeRepairDismiss={dismissRuntimeRepairIntent}
        disabled={conversationLocked || (!provider && activeConversation.providerId !== 'local-setup')}
        onStop={handleStop}
        onReferenceSelected={rememberCommandReference}
        onSend={handleSend}
        onSendWhileStreaming={handleSendWhileStreaming}
        onInteract={handleInteract}
        onInteractEnd={handleInteractEnd}
        onInputFocus={handleInputFocus}
        onInputBlur={handleInputBlur}
        keyboardLift={keyboardLift}
        keyboardMotion={keyboardMotion}
        panel={composerPanel}
        onPanelChange={setComposerPanel}
        onCollapseTools={collapseQuickTools}
        onLayoutHeight={setComposerHeight}
        motion={motion}
      />
    </>
  )
}

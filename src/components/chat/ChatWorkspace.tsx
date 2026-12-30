import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { CompactKeyboardEditingContext } from '@/presentation/layout/useCompactKeyboardEditing'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  Platform,
} from 'react-native'
import type { FlashListRef } from '@shopify/flash-list'
import { router } from 'expo-router'
import { useNavigationState, useRoute } from 'expo-router/react-navigation'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useIsleDialog, type IsleBackgroundState } from '@/components/ui/isle'
import { PageFeedbackBoundary } from '@/components/ui/PageFeedback'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { useMainPagerGestureLock } from '@/components/main/MainPagerGestureLock'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { sendConversationMessage as sendMessage } from '@/presentation/features/conversations/conversationMessageCommand'
import { getConversationMetrics, isMessageResponseActive, projectConversationDisplay } from '@/modules/conversations'
import type { ConversationChatWorkflowRuntimeRequestedOutput } from '@/modules/tasks'
import type { Attachment, Conversation, Message } from '@/types/chatContracts'
import { getConversationReasoningEffortOptions } from '@/bootstrap/providerConversationGeneration'
import {
  CHAT_PRESENTATION_CATALOG,
  type ChatStarterDefinition,
} from '@/presentation/features/chat/chatPresentationCatalog'
import { resolveChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import { resolveEffectiveProviderCapabilityManifest as resolveProviderCapabilityManifest } from '@/bootstrap/providerModelExecutionProfile'
import { buildWorkflowSettingsParams } from './workflowPresentation'
import {
  pickModelAccessSettings,
  resolveRuntimeTarget,
  type ModelAccessSettings,
} from './chatModelSelection'
import { useChatComposerSourceState } from './chatComposerSourceState'
import { useChatSetupWorkspaceState } from './chatSetupWorkspaceState'
import { useChatCompressionToast } from './chatCompressionToast'
import { findLatestCompressionSummary, type CompressionSummary } from './compressionSummary'
import type { RuntimeRepairIntent } from './RuntimeRepairIntentCard'
import type { ComposerPanel } from './FloatingComposer'
import { useChatFloatingChromeState } from './chatFloatingChromeState'
import { useChatMessageSearch } from './useChatMessageSearch'
import { ChatSetupWorkspace } from './ChatSetupWorkspace'
import { ChatActiveWorkspace } from './ChatActiveWorkspace'
import { ChatWorkspaceReviewSheet } from './ChatWorkspaceReviewSheet'
import { resolveChatAssistantDisplayName, resolveChatIdentityTitle } from './chatIdentityPresentation'
import { useChatWorkspaceReviewState } from './chatWorkspaceReviewState'
import { buildPendingStreamingNotice, getMessageActivityLabel } from './messageActivityPreview'
import { usePendingStreamingMessageDispatch } from './chatStreamingIntentActions'
import { ChatWorkspaceDraftContext, useChatWorkspaceDraftSession } from './useChatWorkspaceDraftSession'
import { pushChatSettingsRoute } from './chatSettingsRoutes'
import { useChatWorkspaceKeyboardState } from './chatWorkspaceKeyboard'
import { useChatWorkspaceConversationRecovery, useChatWorkspaceOverlayNavigation } from './chatWorkspaceLifecycleState'
import { useChatWorkspaceProviderHealthState } from './chatWorkspaceProviderHealthState'
import { useChatFallbackConfirmation } from './useChatFallbackConfirmation'
import { ChatContextDraftProvider } from './chatContextDraft'
import { ChatComposerRetentionContext, useChatWorkspaceRetention } from './useChatWorkspaceRetention'

export type { RuntimeRepairIntent } from './RuntimeRepairIntentCard'

interface ChatWorkspaceProps {
  conversation: Conversation | null
  active?: boolean
  focusMessageId?: string
  onDismissMessageFocus?: () => void
  showBack?: boolean
  embedded?: boolean
  initialDraft?: string
  initialDraftKey?: string | number
  restoreInitialDraftIfEmpty?: boolean
  initialRequestedOutputMode?: ConversationChatWorkflowRuntimeRequestedOutput
  shellNavigation?: boolean
  topChromeInset?: number
  showSetupEmptyState?: boolean
  runtimeRepairIntent?: RuntimeRepairIntent
  settingsTransitionActive?: boolean
  onHistory?: () => void
  onSettings?: () => void
}

export function ChatWorkspace(props: ChatWorkspaceProps) {
  const route = useRoute()
  const foregroundConversationKey = useNavigationState(state => {
    const current = state.routes[state.index]
    return current?.name === 'index' || current?.name === 'chat/[id]' ? current.key : undefined
  })
  const selectedConversationId = useChatStore(state => state.currentId)
  const retainComposer = useChatWorkspaceRetention({ active: props.active ?? true,
    conversationId: props.conversation?.id ?? null, selectedConversationId,
    workspaceRouteKey: route.key, foregroundConversationKey })
  // Transfer the editor and share unsent input by conversation identity.
  // Execution observers stay in their existing workspace while it is covered.
  return <ChatComposerRetentionContext.Provider value={retainComposer}>
    <PageFeedbackBoundary scopeKey={props.conversation?.id}>
      <ChatContextDraftProvider scopeKey={props.conversation?.id}>
        <ChatWorkspaceDraftOwner {...props} />
      </ChatContextDraftProvider>
    </PageFeedbackBoundary>
  </ChatComposerRetentionContext.Provider>
}

function ChatWorkspaceDraftOwner(props: ChatWorkspaceProps) {
  const dialog = useIsleDialog()
  const onInserted = useCallback((title: string) => dialog.toast({ title, tone: 'mint' }), [dialog])
  const draftSession = useChatWorkspaceDraftSession(props.conversation?.id ?? null, props.active === false ? undefined : onInserted)
  return <ChatWorkspaceDraftContext.Provider value={draftSession}>
    <ChatWorkspaceBody {...props} />
  </ChatWorkspaceDraftContext.Provider>
}

function ChatWorkspaceBody({ conversation, active = true, focusMessageId, onDismissMessageFocus, showBack = false, embedded = false, initialDraft, initialDraftKey, restoreInitialDraftIfEmpty, initialRequestedOutputMode = 'auto', shellNavigation = false, topChromeInset = 0, showSetupEmptyState = true, runtimeRepairIntent, settingsTransitionActive = false, onHistory, onSettings }: ChatWorkspaceProps) {
  const { colors, isLiquidGlass } = useAppTheme()
  const { t } = useTranslation()
  const chatSystemPromptPlaceholder = t(CHAT_PRESENTATION_CATALOG.systemPromptPlaceholderKey)
  const dialog = useIsleDialog()
  const insets = useSafeAreaInsets()
  const visualTopInset = embedded ? 0 : Math.max(insets.top, 0)
  const { height: windowHeight, width: windowWidth } = useWorkspaceViewport()
  const motion = useMotionPreference(true)
  const chatMotion = Platform.OS === 'android' && !isLiquidGlass && motion === 'full' ? 'reduced' : motion
  const updateConversation = useChatStore((state) => state.updateConversation)
  const switchConversationModel = useChatStore((state) => state.switchConversationModel)
  const removeMessage = useChatStore((state) => state.removeMessage)
  const createConversation = useChatStore((state) => state.createDraft)
  const selectConversation = useChatStore((state) => state.select)
  const providers = useSettingsStore((state) => state.providers)
  const settings = useSettingsStore((state) => state.settings)
  useChatFallbackConfirmation({ active, conversationId: conversation?.id, providers, dialog, t })
  const hydrateProviderKey = useSettingsStore((state) => state.hydrateProviderKey)
  const updateProvider = useSettingsStore((state) => state.updateProvider)
  const assistantDisplayName = resolveChatAssistantDisplayName(settings.assistantDisplayName)
  const chatEmptyTitle = resolveChatIdentityTitle(assistantDisplayName, t(CHAT_PRESENTATION_CATALOG.emptyTitleKey))
  const chatComposerPlaceholder = t(CHAT_PRESENTATION_CATALOG.composerPlaceholderKey)
  const pagerGestureLock = useMainPagerGestureLock()
  const setPagerGestureLocked = pagerGestureLock?.setLocked
  const listRef = useRef<FlashListRef<Message>>(null)
  const [showOptions, setShowOptions] = useState(false)
  const { pendingStreamingMessage, setPendingStreamingMessage, intentDraft, setIntentDraft,
    quickStartDraft, applyQuickStartDraft: retainQuickStartDraft } = useContext(ChatWorkspaceDraftContext)!
  const [composerPanel, setComposerPanel] = useState<ComposerPanel>(null)
  const [composerOutputMode, setComposerOutputMode] = useState<ConversationChatWorkflowRuntimeRequestedOutput>(initialRequestedOutputMode)
  const lastScrollOffset = useRef(0)
  const autoStickToBottom = useRef(true)
  const modelAccessSettings = useMemo(
    () => pickModelAccessSettings(settings),
    [settings.providerAllowlist, settings.providerBlocklist, settings.modelAllowlist, settings.modelBlocklist]
  )
  const runtimeTarget = resolveRuntimeTarget(conversation, providers, modelAccessSettings)
  const runtimeConversation = runtimeTarget?.conversation ?? conversation
  const workspaceReview = useChatWorkspaceReviewState({
    active,
    conversationId: runtimeConversation?.id,
    t,
  })
  const provider = runtimeTarget?.provider
  const runtimeReasoningModel = runtimeConversation?.model ?? undefined
  const supportsReasoningQuick = !!provider && getConversationReasoningEffortOptions(provider, runtimeReasoningModel ?? '').length > 0
  const runtimeMultimodalPolicy = useMemo(
    () => resolveChatMultimodalPolicy({
      provider,
      model: runtimeReasoningModel,
      resolveProviderCapabilityManifest,
    }),
    [provider, runtimeReasoningModel]
  )
  const { providerHealth, setProviderHealth } = useChatWorkspaceProviderHealthState({
    active,
    conversationId: conversation?.id,
    hydrateProviderKey,
    modelAccessSettings,
    provider,
    providers,
    runtimeConversation,
    t,
  })
  const metrics = useMemo(() => getConversationMetrics(runtimeConversation), [runtimeConversation])
  const streamingMessage = runtimeConversation?.messages.find((message) => message.status === 'streaming' && isMessageResponseActive(message))
  const isStreaming = !!streamingMessage
  const runtimeConversationId = runtimeConversation?.id
  const runtimeConversationTitle = runtimeConversation?.title
  const display = useMemo(() => runtimeConversation ? projectConversationDisplay(runtimeConversation) : undefined,
    [runtimeConversation?.messages, runtimeConversation?.answerVersionSelections])
  const latestAnswerGroup = display?.latestGroup
  const latestCompression = useMemo<CompressionSummary | null>(() => findLatestCompressionSummary(latestAnswerGroup), [latestAnswerGroup])
  const lastAnswer = latestAnswerGroup?.selected
  const regenerableAssistantId = !isStreaming && lastAnswer?.role === 'assistant' && runtimeConversation?.messages.some(message => message.role === 'user')
    ? lastAnswer.id : undefined
  const activityLabel = streamingMessage
    ? getMessageActivityLabel(streamingMessage, t, assistantDisplayName)
    : ''
  const compactViewport = windowHeight < 620 || windowWidth < 360
  const mobileChatViewport = windowWidth < 600
  const messageSearch = useChatMessageSearch(runtimeConversation, active, t, focusMessageId)
  const keepChromeExpanded = !runtimeConversation || showOptions || !!messageSearch?.bar || !!providerHealth?.code
  const {
    chromeCollapsed,
    markChromeActive,
    restoreChrome,
    setChromeCollapsed,
  } = useChatFloatingChromeState({
    active,
    hasProviderHealthIssue: !!providerHealth?.code,
    isStreaming,
    keepChromeExpanded,
    showOptions,
  })
  const applyQuickStartDraft = useCallback((draft: string, attachments: Attachment[] = [], restoreIfEmpty = false, insertedTitle?: string) => {
    if (!draft.trim() && attachments.length === 0) return
    retainQuickStartDraft(draft, attachments, restoreIfEmpty, insertedTitle)
    setShowOptions(false)
    setComposerPanel(null)
    markChromeActive()
  }, [markChromeActive, retainQuickStartDraft])
  const setupState = useChatSetupWorkspaceState({
    active,
    applyQuickStartDraft,
    composerOutputMode,
    conversation,
    createConversation,
    dialog,
    markChromeActive,
    modelAccessSettings,
    providers,
    setComposerPanel,
    setShowOptions,
    settings,
    t,
    updateConversation,
  })
  const { modelAccessHasRules, quickModelProviders, setupReasoningEffort } = setupState
  const reasoningEffort = runtimeConversation ? runtimeConversation.reasoningEffort : setupReasoningEffort
  const {
    composerCommands,
    composerReferences,
    memoryItems,
    refreshSkills,
  } = useChatComposerSourceState({
    active,
    applyQuickStartDraft,
    dialog,
    modelAccessHasRules,
    modelAccessSettings,
    onOpenKnowledge: () => pushChatSettingsRoute('/settings/knowledge', { focus: 'import' }),
    onOpenModelPicker: () => {
      markChromeActive()
      setComposerPanel(null)
      setShowOptions(true)
    },
    providers,
    runtimeConversation,
    setup: runtimeConversation ? undefined : {
      setupConversation: setupState.setupConversation,
      applySetupSkill: setupState.applySetupSkill,
    },
    settings,
    switchConversationModel,
    t,
    updateConversation,
  })
  const boundaryMemoryStatus = useMemo(() => {
    let active = 0
    let pending = 0
    for (const item of memoryItems) {
      if (item.status === 'active') active += 1
      else if (item.status === 'pending') pending += 1
    }
    return { active, pending }
  }, [memoryItems])
  const switchableProviders = quickModelProviders
  const {
    compactKeyboardEditing,
    composerBottomInset,
    composerLayout,
    keyboardLift,
    keyboardMotion,
    keyboardVisible,
    setComposerFocused,
    setComposerHeight,
  } = useChatWorkspaceKeyboardState({
    active,
    windowHeight,
    windowWidth,
    safeAreaBottom: insets.bottom,
  })
  const effectiveInitialDraft = quickStartDraft?.content ?? initialDraft
  const effectiveInitialDraftKey = quickStartDraft?.key ?? initialDraftKey
  const effectiveInitialAttachments = quickStartDraft?.attachments
  const effectiveRestoreInitialDraftIfEmpty = quickStartDraft?.restoreIfEmpty ?? restoreInitialDraftIfEmpty
  const backgroundState: IsleBackgroundState = providerHealth?.code
    ? 'error'
    : showOptions || composerPanel || intentDraft || workspaceReview.sheetProps.open
      ? 'modal'
      : keyboardVisible
        ? 'input'
        : isStreaming
          ? 'active'
          : 'idle'
  const goHistory = useCallback(() => {
    if (onHistory) {
      onHistory()
      return
    }
    router.push('/conversations')
  }, [onHistory])
  const goSettings = useCallback(() => {
    if (onSettings) {
      onSettings()
      return
    }
    router.push('/settings')
  }, [onSettings])
  const goBack = useCallback(() => {
    if (showBack && onHistory) {
      onHistory()
      return
    }
    if (router.canGoBack()) {
      router.back()
      return
    }
    goHistory()
  }, [goHistory, onHistory, showBack])
  const startNewConversation = useCallback(() => {
    selectConversation(null)
    setShowOptions(false)
    setComposerPanel(null)
    markChromeActive()
    router.replace('/')
  }, [markChromeActive, selectConversation])
  const goProviders = () => pushChatSettingsRoute('/settings/providers')
  const goMemoryReview = () => pushChatSettingsRoute('/settings/memory', { focus: 'review' })
  const goKnowledge = () => pushChatSettingsRoute('/settings/knowledge', { focus: 'import' })
  const openWorkflowSettings = useCallback((message: Message) => {
    const params = buildWorkflowSettingsParams(message)
    if (params) {
      pushChatSettingsRoute('/settings/skills', params)
      return
    }
    goSettings()
  }, [goSettings])
  const pendingNotice = buildPendingStreamingNotice(pendingStreamingMessage, t)

  useChatCompressionToast({ active, conversationId: runtimeConversationId, compression: latestCompression, dialog, t })

  function applyChatStarter(starter: ChatStarterDefinition) {
    applyQuickStartDraft(t(starter.promptKey), [], true)
  }

  const collapseQuickTools = useCallback(() => {
    setComposerPanel(null)
  }, [])

  function toggleComposerOutputMode() {
    if (CHAT_PRESENTATION_CATALOG.outputModeLocked) return
    setComposerOutputMode((current) => current === 'work-artifact' ? 'auto' : 'work-artifact')
  }

  useChatWorkspaceConversationRecovery({
    active,
    conversationId: conversation?.id,
    onConversationActivated: collapseQuickTools,
  })

  const { overlayLocked: workspaceOverlayLocked } = useChatWorkspaceOverlayNavigation({
    active,
    composerPanel,
    intentDraft,
    keyboardVisible,
    onCloseMessageSearch: messageSearch?.bar?.onClose,
    onCloseWorkspaceReview: workspaceReview.sheetProps.onClose,
    onUnhandledAndroidBack: showBack ? goBack : undefined,
    setComposerPanel,
    setIntentDraft,
    setPagerGestureLocked,
    setShowOptions,
    showOptions,
    workspaceReviewOpen: workspaceReview.sheetProps.open,
  })

  useEffect(() => {
    if (!active) return
    setComposerOutputMode(initialRequestedOutputMode)
  }, [active, initialRequestedOutputMode])

  usePendingStreamingMessageDispatch({
    active,
    conversation: runtimeConversation,
    isStreaming,
    onApplyStarter: applyQuickStartDraft,
    onReplyStartFailure: (conversationId) => {
      if (useChatStore.getState().currentId !== conversationId) return
      dialog.toast({ title: t('chat.replyStartFailedAfterSave'), tone: 'warning', dedupeKey: 'reply-start-failed-after-save' })
    },
    pendingStreamingMessage,
    onSendFailure: saved => dialog.toast({ title: t(saved ? 'chat.pendingSendFailedMessage' : 'chat.pendingSendNotSaved'),
      tone: 'warning', dedupeKey: 'pending-send-failed' }),
    sendMessage,
    setPendingStreamingMessage,
  })

  if (!conversation) {
    return (
      <CompactKeyboardEditingContext.Provider value={compactKeyboardEditing}>
      <ChatSetupWorkspace
        backgroundState={backgroundState}
        collapseQuickTools={collapseQuickTools}
        compactViewport={compactViewport}
        composerBottomInset={composerBottomInset}
        composerCommands={composerCommands}
        composerOutputMode={composerOutputMode}
        composerPanel={composerPanel}
        composerReferences={composerReferences}
        effectiveInitialAttachments={effectiveInitialAttachments}
        effectiveInitialDraft={effectiveInitialDraft}
        effectiveInitialDraftKey={effectiveInitialDraftKey}
        effectiveRestoreInitialDraftIfEmpty={effectiveRestoreInitialDraftIfEmpty}
        embedded={embedded}
        goHistory={goHistory}
        goKnowledge={goKnowledge}
        goSettings={goSettings}
        insets={insets}
        keyboardLift={keyboardLift}
        keyboardMotion={keyboardMotion}
        keyboardVisible={keyboardVisible}
        latestCompression={latestCompression}
        markChromeActive={markChromeActive}
        modelAccessSettings={modelAccessSettings}
        chatComposerPlaceholder={chatComposerPlaceholder}
        chatEmptyTitle={chatEmptyTitle}
        motion={chatMotion}
        onNewConversation={startNewConversation}
        onStarter={applyChatStarter}
        onToggleComposerOutputMode={toggleComposerOutputMode}
        setChromeCollapsed={setChromeCollapsed}
        setComposerFocused={setComposerFocused}
        setComposerHeight={setComposerHeight}
        setComposerPanel={setComposerPanel}
        setPagerGestureLocked={setPagerGestureLocked}
        setShowOptions={setShowOptions}
        settingsTransitionActive={settingsTransitionActive}
        setupState={setupState}
        showOptions={showOptions}
        showSetupEmptyState={showSetupEmptyState}
        topChromeInset={topChromeInset}
        visualTopInset={visualTopInset}
      />
      </CompactKeyboardEditingContext.Provider>
    )
  }

  if (!runtimeConversation || !display) return null
  return (
    <CompactKeyboardEditingContext.Provider value={compactKeyboardEditing}>
      <ChatActiveWorkspace
      active={active}
      focusMessageId={focusMessageId}
      onDismissMessageFocus={onDismissMessageFocus}
      messageSearch={messageSearch}
      conversation={runtimeConversation}
      display={display}
      provider={provider}
      providerHealth={providerHealth}
      latestCompression={latestCompression}
      showOptions={showOptions}
      chromeCollapsed={chromeCollapsed}
      isStreaming={isStreaming}
      activityLabel={activityLabel}
      pendingNotice={pendingNotice}
      initialDraft={effectiveInitialDraft}
      initialDraftKey={effectiveInitialDraftKey}
      initialAttachments={effectiveInitialAttachments}
      restoreInitialDraftIfEmpty={effectiveRestoreInitialDraftIfEmpty}
      runtimeRepairIntent={runtimeRepairIntent}
      intentDraft={active ? intentDraft : null}
      composerCommands={composerCommands}
      composerReferences={composerReferences}
      multimodalPolicy={runtimeMultimodalPolicy}
      memoryStatus={boundaryMemoryStatus}
      supportsReasoningQuick={supportsReasoningQuick}
      reasoningEffort={reasoningEffort}
      metrics={metrics}
      regenerableAssistantId={regenerableAssistantId}
      switchableProviders={switchableProviders}
      readyProviders={quickModelProviders}
      composerBottomInset={composerBottomInset}
      messageListBottomPadding={composerLayout.messageListBottomPadding}
      insets={insets}
      visualTopInset={visualTopInset}
      colors={colors}
      embedded={embedded}
      backgroundState={backgroundState}
      compactViewport={compactViewport}
      mobileViewport={mobileChatViewport}
      viewportHeight={windowHeight}
      showBack={showBack}
      shellNavigation={shellNavigation}
      topChromeInset={topChromeInset}
      goHistory={goHistory}
      goSettings={goSettings}
      onNewConversation={startNewConversation}
      goProviders={goProviders}
      goMemoryReview={goMemoryReview}
      openWorkspaceReview={workspaceReview.openReview}
      goKnowledge={goKnowledge}
      openAgentWorkflowSettings={openWorkflowSettings}
      onApplyStarter={applyQuickStartDraft}
      refreshSkills={refreshSkills}
      updateConversation={updateConversation}
      switchConversationModel={switchConversationModel}
      removeMessage={removeMessage}
      hydrateProviderKey={hydrateProviderKey}
      updateProvider={updateProvider}
      dialog={dialog}
      listRef={listRef}
      setShowOptions={setShowOptions}
      setChromeCollapsed={setChromeCollapsed}
      setPendingStreamingMessage={setPendingStreamingMessage}
      setIntentDraft={setIntentDraft}
      composerOutputMode={composerOutputMode}
      onToggleComposerOutputMode={toggleComposerOutputMode}
      setProviderHealth={setProviderHealth}
      composerPanel={composerPanel}
      setComposerPanel={setComposerPanel}
      setComposerHeight={setComposerHeight}
      collapseQuickTools={collapseQuickTools}
      motion={chatMotion}
      markChromeActive={markChromeActive}
      restoreChrome={restoreChrome}
      lastScrollOffset={lastScrollOffset}
      autoStickToBottom={autoStickToBottom}
      keyboardLift={keyboardLift}
      keyboardMotion={keyboardMotion}
      keyboardVisible={keyboardVisible}
      workspaceOverlayLocked={workspaceOverlayLocked}
      settings={settings}
      modelAccessSettings={modelAccessSettings}
      modeEmptyTitle={chatEmptyTitle}
      modeEmptyDescription={t(CHAT_PRESENTATION_CATALOG.emptyDescriptionKey)}
      modeComposerPlaceholder={chatComposerPlaceholder}
      modeSystemPromptPlaceholder={chatSystemPromptPlaceholder}
      modeOutputLocked={CHAT_PRESENTATION_CATALOG.outputModeLocked}
      modeShowOutputControl={CHAT_PRESENTATION_CATALOG.showOutputControl}
      modeShowReasoningControl={CHAT_PRESENTATION_CATALOG.showReasoningControl}
      setComposerFocused={setComposerFocused}
      setPagerGestureLocked={setPagerGestureLocked}
      settingsTransitionActive={settingsTransitionActive}
      />
      <ChatWorkspaceReviewSheet {...workspaceReview.sheetProps} />
    </CompactKeyboardEditingContext.Provider>
  )
}

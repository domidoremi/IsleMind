import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { useCompactKeyboardEditing } from '@/presentation/layout/useCompactKeyboardEditing'
import { Keyboard, Platform, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useTranslation } from 'react-i18next'
import { useState, type Dispatch, type SetStateAction } from 'react'
import type { EdgeInsets } from 'react-native-safe-area-context'

import type { IsleBackgroundState } from '@/components/ui/isle'
import { ProviderBrandIcon, resolveProviderBrand } from '@/components/ui/ProviderBrandIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { MotionIntensity } from '@/theme/themeMotion'
import type { ConversationChatWorkflowRuntimeRequestedOutput } from '@/modules/tasks'
import { resolveProductMobileChatSetupLayout } from '@/presentation/layout/productMobileLayout'
import type { Attachment, CommandReference } from '@/types/chatContracts'
import { getProviderDisplayModel } from '@/utils/providerModels'
import { CHAT_PRESENTATION_CATALOG, type ChatStarterDefinition } from '@/presentation/features/chat/chatPresentationCatalog'

import type { ComposerCommand } from './Composer'
import { ChatAiConfigurationSheet } from './ChatAiConfigurationSheet'
import { ChatPersistentHeader } from './ChatPersistentHeader'
import { CompressionBanner } from './ChatStatusBanners'
import { ChatScreenFrame } from './chatScreenFrame'
import { FloatingComposer, type ComposerPanel } from './FloatingComposer'
import type { ModelAccessSettings } from './chatModelSelection'
import type { ChatSetupWorkspaceState } from './chatSetupWorkspaceState'
import { ChatEntryTasks } from './ChatEntryTasks'
import type { ComposerDraftPresence } from './composerDraftState'
import type { CompressionSummary } from './compressionSummary'
import type { ComposerKeyboardMotion } from './chatWorkspaceKeyboard'
import { ChatSetupThemeExperience } from './theme-experiences/ChatSetupThemeExperience'

const CHAT_SETUP_HEADER_HEIGHT = 58
// Leave room for the title, a wrapped hint, the connection button and their spacing.
const CHAT_SETUP_INTRO_MIN_HEIGHT = 184

interface ChatSetupWorkspaceProps {
  backgroundState: IsleBackgroundState
  collapseQuickTools: () => void
  compactViewport: boolean
  composerBottomInset: number
  composerCommands: ComposerCommand[]
  composerOutputMode: ConversationChatWorkflowRuntimeRequestedOutput
  composerPanel: ComposerPanel
  composerReferences: CommandReference[]
  effectiveInitialAttachments?: Attachment[]
  effectiveInitialDraft?: string
  effectiveInitialDraftKey?: string | number
  effectiveRestoreInitialDraftIfEmpty?: boolean
  embedded: boolean
  goHistory: () => void
  goKnowledge: () => void
  goSettings: () => void
  insets: EdgeInsets
  keyboardLift: number
  keyboardMotion: ComposerKeyboardMotion
  keyboardVisible: boolean
  latestCompression: CompressionSummary | null
  markChromeActive: () => void
  modelAccessSettings: ModelAccessSettings
  chatComposerPlaceholder: string
  chatEmptyTitle: string
  motion: MotionIntensity
  onNewConversation: () => void
  onStarter: (starter: ChatStarterDefinition) => void
  onToggleComposerOutputMode: () => void
  setChromeCollapsed: Dispatch<SetStateAction<boolean>>
  setComposerFocused: Dispatch<SetStateAction<boolean>>
  setComposerHeight: Dispatch<SetStateAction<number>>
  setComposerPanel: Dispatch<SetStateAction<ComposerPanel>>
  setPagerGestureLocked?: (locked: boolean) => void
  setShowOptions: Dispatch<SetStateAction<boolean>>
  settingsTransitionActive: boolean
  setupState: ChatSetupWorkspaceState
  showOptions: boolean
  showSetupEmptyState: boolean
  topChromeInset: number
  visualTopInset: number
}

export function ChatSetupWorkspace({
  backgroundState,
  collapseQuickTools,
  compactViewport,
  composerBottomInset,
  composerCommands,
  composerOutputMode,
  composerPanel,
  composerReferences,
  effectiveInitialAttachments,
  effectiveInitialDraft,
  effectiveInitialDraftKey,
  effectiveRestoreInitialDraftIfEmpty,
  embedded,
  goHistory,
  goKnowledge,
  goSettings,
  insets,
  keyboardLift,
  keyboardMotion,
  keyboardVisible,
  latestCompression,
  markChromeActive,
  modelAccessSettings,
  chatComposerPlaceholder,
  chatEmptyTitle,
  motion,
  onNewConversation,
  onStarter,
  onToggleComposerOutputMode,
  setChromeCollapsed,
  setComposerFocused,
  setComposerHeight,
  setComposerPanel,
  setPagerGestureLocked,
  setShowOptions,
  settingsTransitionActive,
  setupState,
  showOptions,
  showSetupEmptyState,
  topChromeInset,
  visualTopInset,
}: ChatSetupWorkspaceProps) {
  const { colors, canonicalThemeId, isDark } = useAppTheme()
  const { t } = useTranslation()
  const compactEditing = useCompactKeyboardEditing()
  const [draftPresence, setDraftPresence] = useState<ComposerDraftPresence>('loading')
  const { width: setupViewportWidth, height: setupViewportHeight } = useWorkspaceViewport()
  const setupLayout = resolveProductMobileChatSetupLayout(
    setupViewportWidth,
    setupViewportHeight,
  )
  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState(0)
  // Theme materials and large text can make the real chrome taller than 58dp.
  const setupHeaderBottom = Math.max(measuredHeaderHeight, visualTopInset + topChromeInset + CHAT_SETUP_HEADER_HEIGHT)
  const setupContentTopPadding = setupLayout.compactLandscape
    ? setupHeaderBottom + setupLayout.contentHeaderGap
    : Math.max(setupHeaderBottom + 12, compactViewport ? 68 : 80)
  const entryHeight = setupViewportHeight - composerBottomInset - keyboardLift - setupContentTopPadding
  const hideSetupContent = compactEditing || (keyboardVisible && entryHeight < 112)
  const chatSystemPromptPlaceholder = t(CHAT_PRESENTATION_CATALOG.systemPromptPlaceholderKey)
  const setupModelTitle = setupState.setupConversation.routingPlan?.name ?? setupState.emptyHeaderSubtitle ?? getProviderDisplayModel(setupState.homeProvider, setupState.setupConversation.model)
  const openAiConfiguration = () => {
    collapseQuickTools()
    setupState.openSetupAiConfiguration()
  }
  const setupNeedsConfiguration = !setupState.hasAvailableModel

  const setupStatus = latestCompression?.metadata ? (
          <View pointerEvents="box-none" style={{ position: 'absolute', top: visualTopInset + topChromeInset + 38, left: 0, right: 0, zIndex: 44, paddingHorizontal: 14 }}>
            <CompressionBanner
              compression={latestCompression}
              onOpenDetails={markChromeActive}
              compact={compactViewport}
            />
          </View>
        ) : null

  const setupChrome = (
    <View
      testID="chat-entry-header"
      onLayout={event => setMeasuredHeaderHeight(event.nativeEvent.layout.height)}
      pointerEvents="box-none"
      style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 40, paddingHorizontal: 8, paddingTop: visualTopInset + topChromeInset, paddingBottom: 4 }}
    >
      <ChatPersistentHeader
        themeId={canonicalThemeId}
        colors={colors}
        title={setupNeedsConfiguration ? t('chat.newConversation') : setupModelTitle}
        modelIcon={!setupNeedsConfiguration ? <ProviderBrandIcon brand={resolveProviderBrand(setupState.homeProvider, setupState.setupConversation.model ?? '')} size={18} variant={isDark ? 'onDark' : 'onLight'} /> : undefined}
        modelMenuOpen={showOptions}
        leadingGlyph="conversation"
        leadingLabel={t('appNavigation.destinations.history')}
        onLeadingPress={goHistory}
        onModelPress={setupNeedsConfiguration && showSetupEmptyState ? undefined : openAiConfiguration}
        modelAccessibilityLabel={`${t('chat.model')}: ${setupModelTitle}`}
        modelAccessibilityHint={t('chat.quickModelAccessibilityHint')}
        onNewConversation={showSetupEmptyState ? undefined : onNewConversation}
        onSettings={goSettings}
        navigationOnLeft
        settingsTransitionActive={settingsTransitionActive}
      />
    </View>
  )

  const setupContent = showSetupEmptyState ? (
          <ScrollView
            testID="chat-entry-scroll"
            aria-hidden={hideSetupContent}
            accessibilityElementsHidden={hideSetupContent}
            importantForAccessibility={hideSetupContent ? 'no-hide-descendants' : 'auto'}
            style={[
              { flex: 1, marginBottom: composerBottomInset + keyboardLift, opacity: hideSetupContent ? 0 : 1 },
              Platform.OS === 'web' && hideSetupContent ? { display: 'none' } : null,
            ]}
            pointerEvents={hideSetupContent ? 'none' : 'auto'}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            onTouchStart={() => { if (!Keyboard.isVisible()) Keyboard.dismiss() }}
            contentContainerStyle={{
              flexGrow: 1,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: 20,
              paddingTop: setupContentTopPadding,
              paddingBottom: 24,
            }}
          >
            <ChatEntryTasks title={chatEmptyTitle} ready={setupState.hasAvailableModel} hasProvider={setupState.hasEnabledProvider}
              showIntroDescription={setupLayout.showIntroDescription && entryHeight >= CHAT_SETUP_INTRO_MIN_HEIGHT}
              draftPresence={draftPresence} composing={keyboardVisible} onStarter={onStarter} onConfigure={openAiConfiguration} />
          </ScrollView>
        ) : (
          <View style={{ flex: 1 }} />
        )

  const setupControls = null

  const setupComposer = (
      <FloatingComposer
          setup
          insets={insets}
          streaming={false}
          initialDraft={effectiveInitialDraft}
          initialDraftKey={effectiveInitialDraftKey}
          initialAttachments={effectiveInitialAttachments}
          restoreInitialDraftIfEmpty={effectiveRestoreInitialDraftIfEmpty}
          commands={composerCommands}
          references={composerReferences}
          multimodalPolicy={setupState.setupMultimodalPolicy}
          reasoningEffort={setupState.setupReasoningEffort}
          provider={setupState.homeProvider ?? undefined}
          conversation={setupState.setupConversation}
          requestedOutput={composerOutputMode}
          showReasoning={setupState.supportsSetupReasoningQuick}
          showReasoningControl={CHAT_PRESENTATION_CATALOG.showReasoningControl}
          showOutputControl={CHAT_PRESENTATION_CATALOG.showOutputControl}
          onReasoningChange={setupState.setSetupReasoningEffort}
          systemPrompt={setupState.setupSystemPrompt}
          onSystemPromptChange={setupState.setSetupSystemPrompt}
          inputPlaceholder={chatComposerPlaceholder}
          showModelSelector={!showSetupEmptyState || compactEditing}
          onModelSelectorPress={setupNeedsConfiguration ? openAiConfiguration : undefined}
          systemPromptPlaceholder={chatSystemPromptPlaceholder}
          onOpenModelPicker={openAiConfiguration}
          switchableProviders={setupState.quickModelProviders}
          modelAccessSettings={modelAccessSettings}
          onSwitchModel={setupState.switchSetupProviderModel}
          onOpenKnowledge={goKnowledge}
          onToggleRequestedOutput={onToggleComposerOutputMode}
          outputModeLocked={CHAT_PRESENTATION_CATALOG.outputModeLocked}
          onClearPending={() => undefined}
          disabled={false}
          onStop={() => undefined}
          onReferenceSelected={() => undefined}
          onSend={(content, attachments, draftSubmissionId, onCommitted) => {
            collapseQuickTools()
            return setupState.submitSetup(content, attachments, draftSubmissionId, onCommitted)
          }}
          onSendWhileStreaming={(content, attachments) => {
            collapseQuickTools()
            return setupState.submitSetup(content, attachments)
          }}
          onInteract={() => {
            setPagerGestureLocked?.(true)
            if (showOptions) setShowOptions(false)
          }}
          onInteractEnd={() => {
            if (!showOptions && !composerPanel && !keyboardVisible) setPagerGestureLocked?.(false)
          }}
          onInputFocus={() => {
            collapseQuickTools()
            setComposerFocused(true)
            setChromeCollapsed(true)
          }}
          onInputBlur={() => setComposerFocused(false)}
          onDraftPresenceChange={setDraftPresence}
          keyboardLift={keyboardLift}
          keyboardMotion={keyboardMotion}
          panel={composerPanel}
          onPanelChange={setComposerPanel}
          onCollapseTools={collapseQuickTools}
          onOpenReasoningPicker={openAiConfiguration}
          reasoningUnavailableMessage={setupState.supportsSetupReasoningQuick ? undefined : (setupState.hasAvailableModel ? t('chat.reasoningUnsupported') : t('chat.syncModelsBeforeChat'))}
          onLayoutHeight={setComposerHeight}
          motion={motion}
        />
  )

  return (
    <>
      <ChatScreenFrame embedded={embedded} backgroundState={backgroundState} compactViewport={compactViewport}>
        <ChatSetupThemeExperience
          themeId={canonicalThemeId}
          colors={colors}
          compactViewport={compactViewport}
          chrome={setupChrome}
          status={setupStatus}
          content={setupContent}
          controls={setupControls}
          composer={setupComposer}
        />
      </ChatScreenFrame>
      <ChatAiConfigurationSheet
        visible={showOptions}
        initialView={setupNeedsConfiguration ? 'providers' : 'configuration'}
        autoOpenProviderAdd={!setupState.hasEnabledProvider}
        scope="essential"
        conversation={setupState.setupConversation}
        provider={setupState.homeProvider}
        switchableProviders={setupState.quickModelProviders}
        settings={modelAccessSettings}
        onSwitchModel={(provider, model, plan, intent) => {
          const changed = setupState.switchSetupProviderModel(provider, model, plan, intent)
          if (changed && intent !== 'routing-preference') setShowOptions(false)
          return changed
        }}
        onDraftChange={(updates) => {
          if ('reasoningEffort' in updates) setupState.setSetupReasoningEffort(updates.reasoningEffort)
        }}
        onClose={() => setShowOptions(false)}
      />
    </>
  )
}

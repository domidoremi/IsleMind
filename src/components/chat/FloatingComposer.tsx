import { buildSameModelRoutingPlans, resolveRoutingPlanSelection } from '@/bootstrap/providerRoutingGroups'
import { modelRoutingPlanTargets } from '@/core/modelRoutingPlan'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { useCompactKeyboardEditing } from '@/presentation/layout/useCompactKeyboardEditing'
import { AppNavigationButton } from '@/presentation/app-shell/AppNavigationButton'
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent } from 'react'
import { KeyboardAvoidingView, Platform, StyleSheet, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native'
import { Text, TextInput } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import type { EdgeInsets } from 'react-native-safe-area-context'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { ProviderBrandIcon, resolveProviderBrand } from '@/components/ui/ProviderBrandIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import {
  Composer,
  type ComposerCommand,
  type ComposerPresentationState,
} from '@/components/chat/Composer'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import { useChatStore } from '@/store/chatStore'
import type { MotionIntensity } from '@/theme/themeMotion'
import { composerDraftKeyForConversation, SETUP_COMPOSER_DRAFT_KEY } from '@/modules/conversations'
import type { ConversationChatWorkflowRuntimeRequestedOutput } from '@/modules/tasks'
import type { Attachment, Conversation, CommandReference } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { getProviderModelSource } from '@/utils/providerModelSources'
import { PRODUCT_MOBILE_COMPOSER_COMPACT_BREAKPOINT, resolveProductMobileComposerLayout } from '@/presentation/layout/productMobileLayout'
import type { ChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import { ComposerToolButton } from './FloatingComposerControls'
import { ChatComposerRetentionContext } from './useChatWorkspaceRetention'
import { useComposerReasoningControl } from './useComposerReasoningControl'
import { ComposerReasoningBar } from './ComposerReasoningBar'
import { RuntimeRepairIntentCard, type RuntimeRepairIntent } from './RuntimeRepairIntentCard'
import { createChatConnectionLabels, resolveChatModelDisplayName } from './chatIdentityPresentation'
import { buildModelQuickOptions, getChatRoutingChoices, getModelQuickOptionId, type ModelAccessSettings } from './chatModelSelection'
import { ComposerOverlay, ModelMenu, ModelSelector, type ModelMenuItem } from './FloatingComposerSurfaces'
import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { COMPOSER_INPUT_MIN_HEIGHT } from './floatingComposerGeometry'
import type { ComposerKeyboardMotion } from './chatWorkspaceKeyboard'
import type { ComposerDraftPresence, ComposerExternalSubmission, ComposerSendResult } from './composerDraftState'

export type ComposerPanel = 'prompt' | 'more' | 'reasoning' | null

const QUICK_TOOL_HIT_SLOP = { top: 8, right: 6, bottom: 8, left: 6 }

export function FloatingComposer({
  insets,
  streaming,
  showAppNavigation = false,
  pendingNotice,
  initialDraft,
  initialDraftKey,
  initialAttachments,
  restoreInitialDraftIfEmpty,
  externalSubmission,
  runtimeRepairIntent,
  commands,
  references,
  multimodalPolicy,
  reasoningEffort,
  provider,
  conversation,
  setup = false,
  requestedOutput,
  showReasoning,
  showReasoningControl = true,
  showOutputControl = true,
  systemPrompt,
  inputPlaceholder,
  systemPromptPlaceholder,
  keyboardLift,
  keyboardMotion,
  onReasoningChange,
  onSystemPromptChange,
  onOpenModelPicker,
  showModelSelector = true,
  onModelSelectorPress,
  switchableProviders,
  modelAccessSettings,
  onSwitchModel,
  modelSwitchDisabled = false,
  onOpenKnowledge,
  onOpenWorkspaceReview,
  onToggleRequestedOutput,
  outputModeLocked,
  onClearPending,
  onRuntimeRepairSubmit,
  onRuntimeRepairApplyDraft,
  onRuntimeRepairDismiss,
  disabled,
  onStop,
  onReferenceSelected,
  onSend,
  onSendWhileStreaming,
  onInteract,
  onInteractEnd,
  onInputFocus,
  onInputBlur,
  onDraftPresenceChange,
  panel,
  onPanelChange,
  onCollapseTools,
  onLayoutHeight,
  motion,
}: {
  insets: EdgeInsets
  streaming: boolean
  showAppNavigation?: boolean
  pendingNotice?: string
  initialDraft?: string
  initialDraftKey?: string | number
  initialAttachments?: Attachment[]
  restoreInitialDraftIfEmpty?: boolean
  externalSubmission?: ComposerExternalSubmission
  runtimeRepairIntent?: RuntimeRepairIntent
  commands: ComposerCommand[]
  references: CommandReference[]
  multimodalPolicy: ChatMultimodalPolicy
  reasoningEffort: Conversation['reasoningEffort']
  provider: AIProvider | undefined
  conversation: Conversation
  setup?: boolean
  requestedOutput: ConversationChatWorkflowRuntimeRequestedOutput
  showReasoning: boolean
  showReasoningControl?: boolean
  showOutputControl?: boolean
  systemPrompt: string
  inputPlaceholder?: string
  systemPromptPlaceholder?: string
  keyboardLift: number
  keyboardMotion: ComposerKeyboardMotion
  onReasoningChange: (effort: Conversation['reasoningEffort']) => void
  onSystemPromptChange: (systemPrompt: string) => void
  onOpenModelPicker: () => void
  showModelSelector?: boolean
  onModelSelectorPress?: () => void
  switchableProviders?: AIProvider[]
  modelAccessSettings?: ModelAccessSettings
  onSwitchModel?: (provider: AIProvider, model: string, routingPlan?: Conversation['routingPlan']) => boolean
  modelSwitchDisabled?: boolean
  onOpenReasoningPicker?: () => void
  onOpenKnowledge: () => void
  onOpenWorkspaceReview?: () => void
  onToggleRequestedOutput: () => void
  outputModeLocked?: boolean
  onClearPending: () => void
  onRuntimeRepairSubmit?: () => void
  onRuntimeRepairApplyDraft?: () => void
  onRuntimeRepairDismiss?: () => void
  disabled: boolean
  onStop: () => void
  onReferenceSelected: (reference: CommandReference) => void
  onSend: (content: string, attachments: Attachment[], draftSubmissionId?: string, onCommitted?: () => void) => Promise<ComposerSendResult> | ComposerSendResult
  onSendWhileStreaming: (content: string, attachments: Attachment[], draftSubmissionId?: string) => Promise<ComposerSendResult> | ComposerSendResult
  onInteract?: () => void
  onInteractEnd?: () => void
  onInputFocus?: () => void
  onInputBlur?: () => void
  onDraftPresenceChange?: (presence: ComposerDraftPresence) => void
  panel: ComposerPanel
  onPanelChange: (panel: ComposerPanel) => void
  onCollapseTools: () => void
  reasoningUnavailableMessage?: string
  onLayoutHeight: (height: number) => void
  motion: MotionIntensity
}) {
  const { colors, isLiquidGlass, canonicalThemeId, isDark } = useAppTheme()
  const { t } = useTranslation()
  const compactEditing = useCompactKeyboardEditing()
  const retainComposer = useContext(ChatComposerRetentionContext)
  const [composerPresentation, setComposerPresentation] =
    useState<ComposerPresentationState>({
      sizeMode: 'compact',
      activityState: 'idle',
      messageInputHeight: COMPOSER_INPUT_MIN_HEIGHT,
    })
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [keepModelSelector, setKeepModelSelector] = useState(false)
  const [modelSelectorAnchor, setModelSelectorAnchor] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  const modelSelectorRef = useRef<View>(null)
  const modelMenuRequest = useRef(0)
  const toolsTriggerRef = useRef<View>(null)
  const firstToolRef = useRef<View>(null)
  const focusToolsOnOpen = useRef(false)
  const modelDisplayAliases = useSettingsStore((state) => state.settings.modelDisplayAliases)
  const routingPlans = useSettingsStore((state) => state.settings.modelRoutingPlans)
  const setupHandoff = useChatStore((state) => state.setupDraftId === conversation.id && state.draftConversationIds.has(conversation.id))
  const {
    width: composerWindowWidth,
    height: composerWindowHeight,
  } = useWorkspaceViewport()
  const draftPersistenceKey = setup || setupHandoff
    ? SETUP_COMPOSER_DRAFT_KEY
    : composerDraftKeyForConversation(conversation.id)
  const composerLayout = resolveProductMobileComposerLayout(composerWindowWidth, {
    safeAreaBottom: insets.bottom,
    keyboardLift,
  })
  const promptOpen = panel === 'prompt'
  const toolsOpen = panel === 'more'
  const reasoningOpen = panel === 'reasoning'
  useLayoutEffect(() => {
    if (!toolsOpen || !focusToolsOnOpen.current) return
    focusToolsOnOpen.current = false
    firstToolRef.current?.focus()
  }, [toolsOpen])
  const reasoningControlDisabled = disabled || streaming || composerPresentation.activityState === 'sending'
  const { options: reasoningOptions, value: availableReasoningEffort } = useComposerReasoningControl({
    provider, model: conversation.model ?? '', value: reasoningEffort,
    disabled: reasoningControlDisabled, onChange: onReasoningChange,
  })
  const reasoningAvailable = showReasoning && reasoningOptions.length > 0
  const promptStatusLabel = systemPrompt.trim() ? t('chat.quickPromptActive') : t('chat.quickPromptEmpty')
  const outputStatusLabel = requestedOutput === 'work-artifact'
    ? t('chat.quickOutputWorkArtifact')
    : requestedOutput === 'reply'
      ? t('chat.quickOutputReply')
      : t('chat.quickOutputAuto')
  const outputActive = requestedOutput !== 'auto'
  // Inner panels embedded in the glass composer must use the translucent
  // floating material, never the chrome tint — a solid tint inside the lens
  // reads as a white rectangle.
  const panelChromeSurface = canonicalThemeId === 'minimal'
    ? 'transparent'
    : isLiquidGlass
      ? colors.design?.semantic.surface.floating.background ?? colors.ui.semantic.chrome.background
      : canonicalThemeId === 'material'
        ? colors.ui.semantic.surface.muted
        : colors.ui.semantic.surface.base
  const panelChromeBorder = canonicalThemeId === 'minimal'
    ? 'transparent'
    : isLiquidGlass
      ? colors.ui.actionBar.itemBorder
      : canonicalThemeId === 'material'
        ? colors.ui.semantic.chrome.border
        : 'transparent'
  const chipSurface = canonicalThemeId === 'minimal'
    ? 'transparent'
    : isLiquidGlass
      ? 'transparent'
      : colors.ui.semantic.surface.muted
  const subtleBorderWidth = canonicalThemeId === 'minimal' ? 0 : colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const panelRadius = canonicalThemeId === 'minimal'
    ? 0
    : canonicalThemeId === 'liquid-glass'
      ? colors.ui.radius.panel
      : canonicalThemeId === 'monet'
        ? colors.ui.radius.controlMiddle
        : colors.ui.radius.controlLarge
  const outputModeFixed = outputModeLocked === true
  const modelStatusLabel = conversation.routingPlan?.name ?? (provider
    ? resolveChatModelDisplayName(provider, conversation.model, modelDisplayAliases)
    : t('chat.configure'))
  const modelStatusAccessibilityLabel = provider
    ? modelStatusLabel
    : t('chat.configureProviders')
  const compactComposer = composerWindowWidth < PRODUCT_MOBILE_COMPOSER_COMPACT_BREAKPOINT
  const contextRailBudget = composerWindowWidth
    - composerLayout.horizontalPadding * 2
    - ISLE_MIN_TOUCH_TARGET
    - 18
  const modelSelectorMaxWidth = Math.max(
    108,
    Math.min(
      compactComposer ? 156 : 176,
      Math.round(contextRailBudget),
      composerPresentation.activityState === 'idle' ? 124 : 112,
    ),
  )

  const menuPlans = useMemo(() => {
    const saved = getChatRoutingChoices(conversation.routingPlan, routingPlans)
    if (!switchableProviders || switchableProviders.length < 2) return saved
    const generated = buildSameModelRoutingPlans(switchableProviders, modelAccessSettings, model => t('routing.allMatchingGroup', { model }), saved)
    return [...saved, ...generated.slice(0, 12)]
  }, [conversation.routingPlan, routingPlans, switchableProviders, modelAccessSettings, t])

  const modelMenuItems = useMemo<ModelMenuItem[]>(() => {
    const providers = switchableProviders ?? []
    const labels = createChatConnectionLabels(providers, t('providerSettings.customProvider'), t('routing.memberUnavailable'))
    const options = buildModelQuickOptions(providers, modelAccessSettings, conversation.routingPlan ? undefined : {
      providerId: conversation.providerId, model: conversation.model,
    })
    const regular = options.map((option) => {
      const source = getProviderModelSource(option.provider, option.model)
      const sourceLabel = source?.automatic ? t('providerSettings.automaticRouting') : source?.name
      return {
        id: option.id,
        providerId: option.provider.id,
        providerLabel: [labels.connection(option.provider.id), sourceLabel].filter(Boolean).join(' · '),
        model: option.model,
        modelLabel: resolveChatModelDisplayName(option.provider, option.model, modelDisplayAliases),
        brand: resolveProviderBrand(option.provider, option.model),
      }
    })
    const planned: ModelMenuItem[] = menuPlans.flatMap((plan, index) => {
      const selection = resolveRoutingPlanSelection(plan, providers, modelAccessSettings)
      if (!selection) return []
      const primary = selection.provider
      return [{ id: `routing:${plan.id}:${index}`, providerId: primary.id, providerLabel: plan.group
        ? `${t('routing.members', { count: plan.group.members.length })} · ${t(`routing.strategyName.${plan.group.strategy}`)}`
        : `${t(`routing.${plan.mode}`)} · ${modelRoutingPlanTargets(plan).map(labels.target).join(' → ')}`,
        model: selection.model, modelLabel: plan.name, brand: resolveProviderBrand(primary, selection.model), routingPlan: plan }]
    })
    return [...planned, ...regular]
  }, [modelAccessSettings, modelDisplayAliases, switchableProviders, t, menuPlans, conversation.routingPlan, conversation.providerId, conversation.model])
  const selectedModelMenuId = conversation.routingPlan
    ? `routing:${conversation.routingPlan.id}:0`
    : provider && conversation.model ? getModelQuickOptionId(provider.id, conversation.model) : undefined

  function handleOpenModelMenu() {
    onCollapseTools()
    const request = ++modelMenuRequest.current
    modelSelectorRef.current?.measureInWindow((x, y, width, height) => {
      if (request !== modelMenuRequest.current) return
      setModelSelectorAnchor((current) => current && current.x === x && current.y === y && current.width === width && current.height === height
        ? current
        : { x, y, width, height })
      setModelMenuOpen(true)
    })
  }

  const handleCloseModelMenu = useCallback(() => {
    modelMenuRequest.current += 1
    setModelMenuOpen(false)
  }, [])

  useLayoutEffect(() => {
    setModelMenuOpen(false)
    setKeepModelSelector(false)
    return () => { modelMenuRequest.current += 1 }
  }, [conversation.id, retainComposer])

  useLayoutEffect(() => {
    if (panel) handleCloseModelMenu()
  }, [panel, handleCloseModelMenu])

  function handleInputFocus() {
    onCollapseTools()
    onInputFocus?.()
  }

  function handleWebComposerBlur(event: unknown) {
    // Shift+Tab leaves the input before focus reaches its leading button.
    // Keep that button through the menu's focus trap so Escape can return to it.
    if (modelMenuOpen) return
    const next = (event as FocusEvent<HTMLElement>).relatedTarget
    const anchor = modelSelectorRef.current as unknown as HTMLElement | null
    setKeepModelSelector(!!next && !!anchor?.contains(next))
  }

  function handlePromptInputFocus() {
    onInteract?.()
  }

  function handleLayout(event: LayoutChangeEvent) {
    if (panel) return
    // The parent uses this value for message-list clearance only. Keep it
    // stable while the keyboard is open so the composer can animate freely.
    const measuredHeight = Math.ceil(event.nativeEvent.layout.height)
    onLayoutHeight(measuredHeight)
  }

  function handleOpenKnowledgeFromComposer() {
    onPanelChange(null)
    onOpenKnowledge()
  }

  function handleOpenWorkspaceReviewFromComposer() {
    onPanelChange(null)
    onOpenWorkspaceReview?.()
  }

  const renderQuickPanelDoneButton = () => (
    <IslePressable
      haptic
      onPress={() => {
        if (Platform.OS === 'web') toolsTriggerRef.current?.focus()
        onPanelChange(null)
      }}
      accessibilityRole="button"
      accessibilityLabel={t('common.done')}
      accessibilityHint={t('chat.closeQuickPanelAccessibilityHint')}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: colors.ui.radius.controlLarge, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, backgroundColor: chipSurface, borderWidth: subtleBorderWidth, borderColor: panelChromeBorder }}
    >
      <AppIcon name="check" color={colors.textSecondary} size={13} strokeWidth={appIconStroke.strong} />
      <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 10.5, lineHeight: 14, fontWeight: '800', includeFontPadding: false, textAlignVertical: 'center' }}>{t('common.done')}</Text>
    </IslePressable>
  )

  const renderOutputModeButton = ({ iconOnly = false, compact = false, maxWidth }: { iconOnly?: boolean; compact?: boolean; maxWidth?: number } = {}) => (
    <ComposerToolButton
      ref={toolsOpen && !outputModeFixed ? firstToolRef : undefined}
      label={t('chat.quickOutput')}
      stateLabel={outputStatusLabel}
      accessibilityHint={t('chat.quickOutputAccessibilityHint')}
      accessibilityState={{ selected: outputActive, disabled: outputModeFixed || undefined }}
      active={outputActive}
      iconOnly={iconOnly}
      compact={compact}
      maxWidth={maxWidth}
      disabled={outputModeFixed}
      onPress={() => {
        if (outputModeFixed) return
        onToggleRequestedOutput()
      }}
    >
      <AppIcon name="menu-output" color={outputActive ? colors.ui.control.primaryForeground : colors.textSecondary} size={17} strokeWidth={appIconStroke.strong} />
    </ComposerToolButton>
  )

  const renderComposerToolsPanel = () => (
    <View
      testID="chat-composer-tools-panel"
      style={{ marginBottom: 5, borderRadius: panelRadius, padding: 8, backgroundColor: panelChromeSurface, borderWidth: subtleBorderWidth, borderColor: panelChromeBorder, gap: 7 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
        {showOutputControl ? renderOutputModeButton({ compact: true }) : null}
        <ComposerToolButton
          ref={!showOutputControl || outputModeFixed ? firstToolRef : undefined}
          label={t('chat.quickPrompt')}
          stateLabel={promptStatusLabel}
          accessibilityHint={t('chat.quickPromptAccessibilityHint')}
          accessibilityState={{ expanded: promptOpen, selected: !!systemPrompt.trim() }}
          active={promptOpen || !!systemPrompt.trim()}
          compact
          onPress={() => {
            onPanelChange('prompt')
          }}
        >
          <AppIcon name="prompt" color={(promptOpen || systemPrompt.trim()) ? colors.ui.control.primaryForeground : colors.textSecondary} size={17} />
        </ComposerToolButton>
        {onOpenWorkspaceReview ? (
          <ComposerToolButton
            label={t('chat.workspaceReviewToolbox')}
            accessibilityHint={t('chat.workspaceReviewToolbox')}
            active={false}
            compact
            onPress={handleOpenWorkspaceReviewFromComposer}
          >
            <AppIcon name="list-check" color={colors.textSecondary} size={17} strokeWidth={appIconStroke.strong} />
          </ComposerToolButton>
        ) : null}
        {renderQuickPanelDoneButton()}
      </View>
    </View>
  )

  const renderComposerContextRail = () => (
    <View
      style={{
        width: ISLE_MIN_TOUCH_TARGET,
        minWidth: ISLE_MIN_TOUCH_TARGET,
        maxWidth: modelSelectorMaxWidth,
        flexShrink: 0,
      }}
    >
      <View
        ref={modelSelectorRef}
        {...(Platform.OS === 'web' ? {
          // Keep the focused layout until click opens the menu. Blur can move
          // this selector before mouseup and send the click to the canvas.
          onMouseDown: (event: MouseEvent) => {
            if (event.button === 0) event.preventDefault()
          },
        } : {})}
        style={{ height: ISLE_MIN_TOUCH_TARGET, minWidth: 0, flexShrink: 1 }}
      >
        <ModelSelector
          testID="chat-model-selector"
          family={canonicalThemeId}
          colors={colors}
          isDark={isDark}
          label={modelStatusLabel}
          icon={<ProviderBrandIcon brand={resolveProviderBrand(provider, conversation.model ?? '')} size={17} variant={isDark ? 'onDark' : 'onLight'} />}
          accessibilityLabel={`${t('chat.model')}: ${modelStatusAccessibilityLabel}`}
          accessibilityHint={t('chat.quickModelAccessibilityHint')}
          maxWidth={modelSelectorMaxWidth}
          expanded={modelMenuOpen}
          iconOnly
          ellipsizeMode="middle"
          onPress={() => {
            onPanelChange(null)
            if (onModelSelectorPress) onModelSelectorPress()
            else handleOpenModelMenu()
          }}
        />
      </View>
    </View>
  )

  const renderComposerToolsTrigger = () => (
    <ComposerToolButton
      ref={toolsTriggerRef}
      testID="chat-composer-tools-trigger"
      iconOnly
      label={t('chat.quickTools')}
      stateLabel={toolsOpen || promptOpen ? t('chat.quickToolsOpen') : t('chat.quickToolsReady')}
      accessibilityHint={t('chat.quickToolsAccessibilityHint')}
      accessibilityState={{ expanded: toolsOpen || promptOpen }}
      active={toolsOpen || promptOpen}
      activeSurface="quiet"
      onPress={(event: GestureResponderEvent) => {
        const quickPanelOpen = toolsOpen || promptOpen
        if (Platform.OS === 'web' && !quickPanelOpen) {
          // The tools are visually above the trigger and precede it in Tab order.
          const press = (event?.nativeEvent ?? event) as unknown as Event | undefined
          focusToolsOnOpen.current = press?.type === 'keyup' || (press?.type === 'click' && (press as globalThis.MouseEvent).detail === 0)
        }
        onPanelChange(quickPanelOpen ? null : 'more')
      }}
    >
      <AppIcon name="add" color={toolsOpen || promptOpen ? colors.ui.icon.accentForeground : colors.textSecondary} size={18} strokeWidth={appIconStroke.strong} />
    </ComposerToolButton>
  )

  return (
    <ComposerOverlay
      viewportWidth={composerWindowWidth}
      horizontalPadding={composerLayout.horizontalPadding}
      keyboardLift={composerLayout.floatingBottomOffset}
      keyboardMotion={keyboardMotion}
      sizeMode={composerPresentation.sizeMode}
      activityState={composerPresentation.activityState}
      motion={motion}
      onLayout={handleLayout}
    >
      <KeyboardAvoidingView
        enabled={false}
        behavior={undefined}
        keyboardVerticalOffset={0}
        style={{ width: '100%' }}
        onTouchStart={onInteract}
        onTouchMove={onInteract}
        onTouchEnd={onInteractEnd}
        onTouchCancel={onInteractEnd}
      >
        <View
          pointerEvents="box-none"
          onBlur={Platform.OS === 'web' ? handleWebComposerBlur : undefined}
          style={{ width: '100%', paddingHorizontal: 0, paddingTop: composerLayout.innerTopPadding, paddingBottom: composerLayout.innerBottomPadding }}
        >
          {toolsOpen ? renderComposerToolsPanel() : null}
          {promptOpen ? (
            <View
              key={conversation.id}
              style={{ marginBottom: 5, borderRadius: panelRadius, padding: 10, backgroundColor: panelChromeSurface, borderWidth: subtleBorderWidth, borderColor: panelChromeBorder }}
            >
              <Text style={{ color: colors.textSecondary, fontSize: 11, fontWeight: '700', marginBottom: 6 }}>{t('chat.systemPrompt')}</Text>
              <TextInput
                value={systemPrompt}
                onChangeText={onSystemPromptChange}
                onFocus={handlePromptInputFocus}
                onBlur={onInputBlur}
                multiline
                placeholder={systemPromptPlaceholder ?? t('chat.systemPromptExample')}
                placeholderTextColor={colors.textTertiary}
                accessibilityLabel={t('chat.systemPrompt')}
                accessibilityHint={t('chat.systemPromptAccessibilityHint')}
                style={{ minHeight: 58, maxHeight: 112, borderRadius: colors.ui.radius.field, paddingHorizontal: 12, paddingVertical: 10, color: colors.text, backgroundColor: colors.ui.input.background, borderWidth: subtleBorderWidth, borderColor: colors.ui.input.border, fontSize: 13, lineHeight: 19, textAlignVertical: 'top' }}
              />
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                <IslePressable
                  haptic
                  onPress={() => onSystemPromptChange('')}
                  accessibilityRole="button"
                  accessibilityLabel={t('chat.clearSystemPrompt')}
                  accessibilityHint={t('chat.clearSystemPromptAccessibilityHint')}
                  hitSlop={QUICK_TOOL_HIT_SLOP}
                  style={{ minHeight: 44, borderRadius: colors.ui.radius.controlLarge, paddingHorizontal: 12, justifyContent: 'center', backgroundColor: chipSurface, borderWidth: subtleBorderWidth, borderColor: panelChromeBorder }}
                >
                  <Text style={{ color: colors.textSecondary, fontSize: 11, fontWeight: '800' }}>{t('chat.clearSystemPrompt')}</Text>
                </IslePressable>
                <IslePressable
                  haptic
                  onPress={() => onPanelChange(null)}
                  accessibilityRole="button"
                  accessibilityLabel={t('common.done')}
                  accessibilityHint={t('chat.closeQuickPanelAccessibilityHint')}
                  hitSlop={QUICK_TOOL_HIT_SLOP}
                  style={{ minHeight: 44, borderRadius: colors.ui.radius.controlLarge, paddingHorizontal: 12, justifyContent: 'center', backgroundColor: colors.ui.control.primaryBackground, borderWidth: subtleBorderWidth, borderColor: colors.ui.control.primaryBorder }}
                >
                  <Text style={{ color: colors.ui.control.primaryForeground, fontSize: 11, fontWeight: '800' }}>{t('common.done')}</Text>
                </IslePressable>
              </View>
            </View>
          ) : null}
          {runtimeRepairIntent ? (
            <RuntimeRepairIntentCard
              intent={runtimeRepairIntent}
              onSubmit={disabled || externalSubmission ? undefined : onRuntimeRepairSubmit}
              onApplyDraft={onRuntimeRepairApplyDraft}
              onDismiss={onRuntimeRepairDismiss}
            />
          ) : null}
          {retainComposer && <Composer
            key={`composer:${draftPersistenceKey}`}
            compactEditing={compactEditing}
            disabled={disabled}
            streaming={streaming}
            pendingNotice={pendingNotice}
            initialDraft={initialDraft}
            initialDraftKey={initialDraftKey}
            initialAttachments={initialAttachments}
            restoreInitialDraftIfEmpty={restoreInitialDraftIfEmpty}
            draftPersistenceKey={draftPersistenceKey}
            externalSubmission={externalSubmission}
            commands={commands}
            references={references}
            multimodalPolicy={multimodalPolicy}
            utilitiesOpen={toolsOpen}
            utilitiesTriggerRef={toolsTriggerRef}
            showInlineUtilities={false}
            showInlineVoice={false}
            showCommandAction={false}
            leadingAccessory={showModelSelector || keepModelSelector ? renderComposerContextRail() : undefined}
            middleAccessory={showReasoningControl && reasoningAvailable ? <ComposerReasoningBar
              modelKey={`${provider?.id}:${conversation.model}`}
              options={reasoningOptions}
              value={availableReasoningEffort}
              disabled={reasoningControlDisabled}
              onChange={onReasoningChange}
              onExpand={() => onPanelChange('reasoning')}
              compact={composerPresentation.sizeMode === 'compact' && composerPresentation.activityState === 'idle'}
            /> : null}
            controlActive={reasoningAvailable && reasoningOpen}
            trailingAccessory={<View style={{ flexDirection: 'row' }}>{renderComposerToolsTrigger()}{compactEditing || showAppNavigation ? <AppNavigationButton /> : null}</View>}
            onStop={onStop}
            placeholder={inputPlaceholder}
            onClearPending={onClearPending}
            onReferenceSelected={onReferenceSelected}
            onSend={onSend}
            onSendWhileStreaming={onSendWhileStreaming}
            onFocus={handleInputFocus}
            onBlur={onInputBlur}
            onDraftPresenceChange={onDraftPresenceChange}
            viewportHeight={composerWindowHeight}
            horizontalPadding={composerLayout.horizontalPadding}
            safeAreaTop={insets.top}
            safeAreaBottom={insets.bottom}
            keyboardLift={keyboardLift}
            motion={motion}
            onComposerPresentationChange={setComposerPresentation}
            onOpenKnowledge={handleOpenKnowledgeFromComposer}
            onRequestCloseUtilities={() => onPanelChange(null)}
          />}
        </View>
      </KeyboardAvoidingView>
      <ModelMenu
        visible={modelMenuOpen}
        anchor={modelSelectorAnchor}
        anchorRef={modelSelectorRef}
        items={modelMenuItems}
        selectedId={selectedModelMenuId}
        colors={colors}
        isDark={isDark}
        motion={motion}
        selectionDisabled={modelSwitchDisabled || streaming || composerPresentation.activityState === 'sending' || !onSwitchModel}
        selectionDisabledLabel={streaming ? t('chat.generating') : t('chat.modelSwitchBlocked')}
        onSelect={(item) => {
          const selectedProvider = switchableProviders?.find((candidate) => candidate.id === item.providerId)
          return selectedProvider && onSwitchModel ? onSwitchModel(selectedProvider, item.model, item.routingPlan) : false
        }}
        onOpenConfiguration={() => {
          handleCloseModelMenu()
          setKeepModelSelector(false)
          onOpenModelPicker()
        }}
        onClose={handleCloseModelMenu}
      />
    </ComposerOverlay>
  )
}

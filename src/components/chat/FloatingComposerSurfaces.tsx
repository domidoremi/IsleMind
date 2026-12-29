import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react'
import Animated, {
  cancelAnimation,
  Easing,
  KeyboardState,
  interpolateColor,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated'
import { Keyboard, Platform, StyleSheet, View, useWindowDimensions, type LayoutChangeEvent, type TextInputSubmitEditingEvent, type TextInputProps } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Modal } from '@/components/ui/AppModal'
import { Text, TextInput } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { ProviderBrandIcon, type ProviderBrand } from '@/components/ui/ProviderBrandIcon'
import { HighFrameSpinner } from '@/components/ui/HighFrameSpinner'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import type { MotionIntensity } from '@/theme/themeMotion'
import type { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { PRODUCT_MOBILE_READING_COLUMN_MAX_WIDTH } from '@/presentation/layout/productMobileLayout'
import type { CanonicalThemeId } from '@/types/settingsContracts'

import type {
  ComposerMarkdownAction,
  ComposerTextSelection,
} from './composerMarkdownEditing'
import type { ComposerSizeMode } from './composerLongDraftState'
import {
  COMPOSER_LARGE_HEADER_HEIGHT,
  COMPOSER_TOOLBAR_HEIGHT,
  resolveFloatingComposerWidth,
  resolveModelMenuPlacement,
  type ComposerActivityState,
} from './floatingComposerGeometry'
import type { ComposerKeyboardMotion } from './chatWorkspaceKeyboard'
import { useModelMenuWebViewport, webModelMenuStyle } from './modelMenuWebViewport'

type ThemeColors = ReturnType<typeof useAppTheme>['colors']

export interface MessageInputToolLabels {
  characterCount: string
  undo: string
  undoHint: string
  redo: string
  redoHint: string
  unorderedList: string
  unorderedListHint: string
  orderedList: string
  orderedListHint: string
  quote: string
  quoteHint: string
  codeBlock: string
  codeBlockHint: string
  collapse: string
  collapseHint: string
  expand: string
  expandHint: string
  more: string
  moreHint: string
  back: string
  backHint: string
  copyAll: string
  copyAllHint: string
  clearText: string
  clearTextHint: string
}

export interface MessageInputLongDraftTools {
  editLocked?: boolean
  labels: MessageInputToolLabels
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  onMarkdown: (action: ComposerMarkdownAction) => void
  onCopyAll: () => void
  onClearText: () => void
  onExpand: () => void
  onCollapse: () => void
}

const MOTION_CONFIG = {
  duration: 232,
  easing: Easing.inOut(Easing.cubic),
} as const

function geometryDuration(motion: MotionIntensity): number {
  if (motion === 'none') return 0
  if (motion === 'reduced') return 90
  return MOTION_CONFIG.duration
}

function keyboardEasing(easing: ComposerKeyboardMotion['easing']) {
  if (easing === 'linear') return Easing.linear
  if (easing === 'easeIn') return Easing.in(Easing.cubic)
  if (easing === 'easeOut') return Easing.out(Easing.cubic)
  return Easing.inOut(Easing.cubic)
}

const AnimatedView = Animated.createAnimatedComponent(View)

export function ComposerOverlay({
  viewportWidth,
  horizontalPadding,
  keyboardLift,
  keyboardMotion,
  sizeMode,
  activityState,
  motion,
  onLayout,
  children,
}: {
  viewportWidth: number
  horizontalPadding: number
  keyboardLift: number
  keyboardMotion: ComposerKeyboardMotion
  sizeMode: ComposerSizeMode
  activityState: ComposerActivityState
  motion: MotionIntensity
  onLayout?: (event: LayoutChangeEvent) => void
  children: ReactNode
}) {
  const targetWidth = resolveFloatingComposerWidth({
    viewportWidth,
    horizontalPadding,
    readingColumnMaxWidth: PRODUCT_MOBILE_READING_COLUMN_MAX_WIDTH,
    sizeMode,
    activityState,
  })
  const animatedWidth = useSharedValue(targetWidth)
  const keyboardProgress = useSharedValue(Math.max(0, keyboardLift))
  const nativeHidden = useSharedValue(false)
  const nativeFrame = keyboardMotion.nativeFrame
  const nativeSettleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelNativeSettle = useCallback(() => {
    if (nativeSettleTimer.current) clearTimeout(nativeSettleTimer.current)
    nativeSettleTimer.current = null
  }, [])
  const reconcileNativeSettle = useCallback(() => {
    cancelNativeSettle()
    // Rotation can deliver CLOSING after the completed hide event and finish
    // OPEN with the old height. Allow queued keyboard events to settle, then
    // reconcile against RN's global keyboard visibility without remounting.
    nativeSettleTimer.current = setTimeout(() => {
      nativeSettleTimer.current = null
      if (nativeFrame?.state.value === KeyboardState.OPEN && !Keyboard.isVisible()) {
        nativeHidden.value = true
      }
    }, 80)
  }, [cancelNativeSettle, nativeFrame, nativeHidden])
  useEffect(() => cancelNativeSettle, [cancelNativeSettle])

  useAnimatedReaction(() => nativeFrame?.state.value ?? KeyboardState.UNKNOWN, (state, previous) => {
    if (state === previous) return
    if (state === KeyboardState.OPENING || state === KeyboardState.CLOSING) {
      nativeHidden.value = false
      runOnJS(cancelNativeSettle)()
    } else if (state === KeyboardState.OPEN) {
      runOnJS(reconcileNativeSettle)()
    } else {
      runOnJS(cancelNativeSettle)()
    }
  })

  useEffect(() => {
    // A completed hide can precede a stale OPEN frame. Keep that override
    // until the next transition, while shown keyboards use live native height.
    nativeHidden.value = keyboardMotion.phase === 'hide'
  }, [keyboardMotion.phase, keyboardMotion.durationMs, nativeHidden])

  useEffect(() => {
    animatedWidth.value = withTiming(targetWidth, {
      duration: geometryDuration(motion),
      easing: Easing.inOut(Easing.cubic),
    })
  }, [animatedWidth, motion, targetWidth])

  useEffect(() => {
    keyboardProgress.value = withTiming(Math.max(0, keyboardLift), {
      duration: keyboardMotion.durationMs,
      easing: keyboardEasing(keyboardMotion.easing),
    })
  }, [
    keyboardLift,
    keyboardMotion.durationMs,
    keyboardMotion.easing,
    keyboardProgress,
  ])

  const widthStyle = useAnimatedStyle(() => ({ width: animatedWidth.value }))
  const keyboardStyle = useAnimatedStyle(() => {
    // Follow the IME on the UI thread while it moves. Completed JS events still
    // own settled layout/reading clearance and provide the platform fallback.
    let height = keyboardProgress.value
    if (nativeFrame) {
      const state = nativeFrame.state.value
      if (state === KeyboardState.CLOSED) height = 0
      else if (state === KeyboardState.OPEN) height = nativeHidden.value ? 0 : nativeFrame.height.value
      else if (state !== KeyboardState.UNKNOWN) height = nativeFrame.height.value
    }
    return { transform: [{ translateY: -Math.max(0, height) }] }
  })

  return (
    <AnimatedView
      testID="composer-keyboard-frame"
      pointerEvents="box-none"
      style={[styles.overlay, keyboardStyle]}
    >
      <AnimatedView
        testID="composer-overlay"
        onLayout={onLayout}
        style={[styles.overlaySurface, { maxWidth: '100%', paddingHorizontal: 0 }, widthStyle]}
      >
        {children}
      </AnimatedView>
    </AnimatedView>
  )
}

export function ModelSelector({
  family,
  colors,
  isDark,
  label,
  accessibilityLabel,
  accessibilityHint,
  maxWidth,
  selected = false,
  expanded = false,
  iconOnly = false,
  ellipsizeMode = 'tail',
  icon,
  onPress,
  testID = 'chat-model-selector',
}: {
  family: CanonicalThemeId
  colors: ThemeColors
  isDark: boolean
  label: string
  accessibilityLabel: string
  accessibilityHint?: string
  maxWidth: number
  selected?: boolean
  expanded?: boolean
  iconOnly?: boolean
  ellipsizeMode?: 'head' | 'middle' | 'tail' | 'clip'
  icon?: ReactNode
  onPress: () => void
  testID?: string
}) {
  const foreground = selected ? colors.ui.icon.accentForeground : colors.textSecondary
  const activeMaterial = colors.design?.semantic.surface.active
  return (
    <IslePressable
      testID={testID}
      haptic
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ selected, expanded }}
      onPress={onPress}
      style={[
        styles.independentSurface,
        {
          minWidth: iconOnly ? 44 : 96,
          maxWidth,
          height: 44,
          paddingHorizontal: iconOnly ? 0 : 8,
          borderRadius: family === 'minimal' ? 4 : colors.design?.semantic.radius.medium ?? 12,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 7,
          backgroundColor: selected ? activeMaterial?.background ?? colors.ui.actionBar.itemActiveBackground : 'transparent',
          borderWidth: selected ? StyleSheet.hairlineWidth : 0,
          borderColor: selected ? activeMaterial?.border ?? colors.ui.control.primaryBorder : 'transparent',
          shadowOpacity: 0,
          elevation: 0,
        },
      ]}
    >
      <View style={{ width: 22, height: 22, alignItems: 'center', justifyContent: 'center' }}>
        {icon ?? <AppIcon name="model" color={foreground} size={15} strokeWidth={appIconStroke.strong} />}
      </View>
      {!iconOnly ? <Text numberOfLines={1} ellipsizeMode={ellipsizeMode} style={{ flex: 1, minWidth: 0, color: foreground, fontSize: 11, lineHeight: 15, fontWeight: '800', includeFontPadding: false }}>{label}</Text> : null}
      <AppIcon name="collapse" color={colors.textTertiary} size={14} strokeWidth={appIconStroke.strong} />
    </IslePressable>
  )
}

export function MessageInput({
  value,
  onChangeText,
  surfaceHeight,
  bodyHeight,
  paddingVertical,
  toolbarBottomPadding,
  sizeMode,
  motion,
  focused,
  colors,
  placeholder,
  accessibilityLabel,
  accessibilityHint,
  accessibilityState,
  accessibilityValue,
  editable,
  multiline,
  scrollEnabled,
  submitBehavior,
  selection,
  inputRef,
  onSelectionChange,
  onSubmitEditing,
  onContentHeightChange,
  onFocus,
  onBlur,
  reviewExpandVisible,
  tools,
  inputProps,
}: {
  value: string
  onChangeText: (value: string, selection?: ComposerTextSelection) => void
  surfaceHeight: number
  bodyHeight: number
  paddingVertical: number
  toolbarBottomPadding: number
  sizeMode: ComposerSizeMode
  motion: MotionIntensity
  focused: boolean
  colors: ThemeColors
  placeholder: string
  accessibilityLabel: string
  accessibilityHint: string
  accessibilityState: TextInputProps['accessibilityState']
  accessibilityValue?: TextInputProps['accessibilityValue']
  editable: boolean
  multiline: boolean
  scrollEnabled: boolean
  submitBehavior: TextInputProps['submitBehavior']
  selection: ComposerTextSelection
  inputRef: RefObject<TextInput | null>
  onSelectionChange: (selection: ComposerTextSelection) => void
  onSubmitEditing: (event: TextInputSubmitEditingEvent) => void
  onContentHeightChange: (height: number) => void
  onFocus: () => void
  onBlur: () => void
  reviewExpandVisible: boolean
  tools: MessageInputLongDraftTools
  inputProps?: Partial<TextInputProps>
}) {
  const interactiveMaterial = colors.design?.semantic.surface.interactive
  const activeMaterial = colors.design?.semantic.surface.active
  const isLiquidGlass = colors.design?.family === 'liquid-glass'
  const ruledInput = colors.design?.family === 'minimal' || colors.design?.family === 'monet'
  const [toolMode, setToolMode] = useState<'formatting' | 'more'>('formatting')
  const pendingTextSelection = useRef<{ text: string; selection?: ComposerTextSelection } | undefined>(undefined)
  const animatedSurfaceHeight = useSharedValue(surfaceHeight)
  const largeProgress = useSharedValue(sizeMode === 'large' ? 1 : 0)
  const focusProgress = useSharedValue(focused ? 1 : 0)
  const reviewProgress = useSharedValue(
    sizeMode === 'review' && reviewExpandVisible ? 1 : 0,
  )
  const duration = geometryDuration(motion)
  const chromeDuration = motion === 'full' ? 150 : motion === 'reduced' ? 40 : 0

  useEffect(() => {
    animatedSurfaceHeight.value = withTiming(surfaceHeight, {
      duration,
      easing: Easing.inOut(Easing.cubic),
    })
  }, [animatedSurfaceHeight, duration, surfaceHeight])

  useEffect(() => {
    focusProgress.value = withTiming(focused ? 1 : 0, {
      duration: chromeDuration,
      easing: Easing.inOut(Easing.cubic),
    })
  }, [chromeDuration, focusProgress, focused])

  useEffect(() => {
    largeProgress.value = withTiming(sizeMode === 'large' ? 1 : 0, {
      duration: chromeDuration,
      easing: Easing.inOut(Easing.cubic),
    })
    reviewProgress.value = withTiming(
      sizeMode === 'review' && reviewExpandVisible ? 1 : 0,
      {
        duration: chromeDuration,
        easing: Easing.inOut(Easing.cubic),
      },
    )
    if (sizeMode !== 'large') setToolMode('formatting')
  }, [chromeDuration, largeProgress, reviewExpandVisible, reviewProgress, sizeMode])

  const surfaceStyle = useAnimatedStyle(() => ({
    height: animatedSurfaceHeight.value,
  }))
  const focusStyle = useAnimatedStyle(() => {
    return {
      backgroundColor: interpolateColor(
        focusProgress.value,
        [0, 1],
        isLiquidGlass || ruledInput
          ? ['transparent', 'transparent']
          : [interactiveMaterial?.background ?? colors.ui.input.background, activeMaterial?.background ?? colors.ui.input.backgroundFocused],
      ),
      borderColor: interpolateColor(
        focusProgress.value,
        [0, 1],
        // Liquid glass: the frosted pill IS the input surface. Drawing a focus
        // ring on this inner surface (r12) inside the pill (r16) reads as an
        // independent inner rectangle against the dark backdrop, so the focus
        // border stays transparent and the pill + keyboard signal focus instead.
        isLiquidGlass
          ? ['transparent', 'transparent']
          : [interactiveMaterial?.border ?? colors.ui.input.border, colors.ui.input.focus],
      ),
    }
  })
  const headerStyle = useAnimatedStyle(() => ({
    height: COMPOSER_LARGE_HEADER_HEIGHT * largeProgress.value,
    opacity: largeProgress.value,
  }))
  const reviewStyle = useAnimatedStyle(() => ({
    height: 36 * reviewProgress.value,
    opacity: reviewProgress.value,
  }))
  const toolbarStyle = useAnimatedStyle(() => ({
    height:
      (COMPOSER_TOOLBAR_HEIGHT + toolbarBottomPadding) *
      largeProgress.value,
    opacity: largeProgress.value,
    transform: [{ translateY: (1 - largeProgress.value) * 6 }],
  }))
  const singleLineInput = !value.includes('\n') && sizeMode !== 'large' && bodyHeight <= 56

  const renderToolButton = ({
    key,
    label,
    hint,
    disabled = false,
    onPress,
    children,
  }: {
    key: string
    label: string
    hint: string
    disabled?: boolean
    onPress: () => void
    children: (foreground: string, disabled: boolean) => ReactNode
  }) => (
    <IslePressable
      key={key}
      testID={'composer-tool-' + key}
      haptic
      disabled={disabled}
      onPressIn={() => inputRef.current?.focus()}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      hitSlop={{ top: 2, bottom: 2, left: 0, right: 0 }}
      style={{
        width: 44,
        height: 40,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {children(disabled ? colors.ui.control.disabledForeground : colors.textSecondary, disabled)}
    </IslePressable>
  )

  const formattingTools = [
    renderToolButton({
      key: 'undo',
      label: tools.labels.undo,
      hint: tools.labels.undoHint,
      disabled: tools.editLocked || !tools.canUndo,
      onPress: tools.onUndo,
      children: (foreground) => <AppIcon name="undo" color={foreground} size={16} />,
    }),
    renderToolButton({
      key: 'redo',
      label: tools.labels.redo,
      hint: tools.labels.redoHint,
      disabled: tools.editLocked || !tools.canRedo,
      onPress: tools.onRedo,
      children: (foreground) => (
        <AppIcon
          name="undo"
          color={foreground}
          size={16}
          style={{ transform: [{ scaleX: -1 }] }}
        />
      ),
    }),
    renderToolButton({
      key: 'unordered-list',
      label: tools.labels.unorderedList,
      hint: tools.labels.unorderedListHint,
      disabled: tools.editLocked,
      onPress: () => tools.onMarkdown('unordered-list'),
      children: (foreground) => <Text style={{ color: foreground, fontSize: 18 }}>•</Text>,
    }),
    renderToolButton({
      key: 'ordered-list',
      label: tools.labels.orderedList,
      hint: tools.labels.orderedListHint,
      disabled: tools.editLocked,
      onPress: () => tools.onMarkdown('ordered-list'),
      children: (foreground) => <Text style={{ color: foreground, fontSize: 12, fontWeight: '900' }}>1.</Text>,
    }),
    renderToolButton({
      key: 'quote',
      label: tools.labels.quote,
      hint: tools.labels.quoteHint,
      disabled: tools.editLocked,
      onPress: () => tools.onMarkdown('quote'),
      children: (foreground) => <Text style={{ color: foreground, fontSize: 16, fontWeight: '900' }}>❯</Text>,
    }),
    renderToolButton({
      key: 'code-block',
      label: tools.labels.codeBlock,
      hint: tools.labels.codeBlockHint,
      disabled: tools.editLocked,
      onPress: () => tools.onMarkdown('code-block'),
      children: (foreground) => <AppIcon name="code" color={foreground} size={16} />,
    }),
  ]

  const moreTools = [
    renderToolButton({
      key: 'copy-all',
      label: tools.labels.copyAll,
      hint: tools.labels.copyAllHint,
      onPress: tools.onCopyAll,
      children: (foreground) => <AppIcon name="copy" color={foreground} size={16} />,
    }),
    renderToolButton({
      key: 'clear-text',
      label: tools.labels.clearText,
      hint: tools.labels.clearTextHint,
      disabled: tools.editLocked,
      onPress: tools.onClearText,
      children: (foreground, disabled) => (
        <AppIcon
          name="delete"
          color={disabled ? foreground : colors.ui.tone.danger.foreground}
          size={16}
        />
      ),
    }),
  ]

  return (
    <AnimatedView
      testID="message-input-surface"
      style={[
        styles.messageInputSurface,
        {
          borderRadius: ruledInput ? 0 : colors.design?.family === 'material' ? 20 : 12,
          borderWidth: ruledInput ? 0 : StyleSheet.hairlineWidth,
          borderBottomWidth: ruledInput ? StyleSheet.hairlineWidth : undefined,
        },
        surfaceStyle,
        focusStyle,
      ]}
    >
      {sizeMode === 'large' ? <AnimatedView
        pointerEvents={sizeMode === 'large' ? 'auto' : 'none'}
        style={[styles.longDraftHeader, headerStyle]}
      >
        <Text
          numberOfLines={1}
          style={{ color: colors.textTertiary, fontSize: 10, fontWeight: '800' }}
        >
          {tools.labels.characterCount}
        </Text>
      </AnimatedView> : null}
      {/* Android may report the fixed input viewport while applying a JS draft.
          Measure the same text independently so that height cannot measure itself. */}
      {Platform.OS === 'android' ? <Text
        testID="composer-text-measurement"
        pointerEvents="none"
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
        textBreakStrategy={inputProps?.textBreakStrategy}
        allowFontScaling={inputProps?.allowFontScaling}
        maxFontSizeMultiplier={inputProps?.maxFontSizeMultiplier}
        style={[styles.messageInput, colors.design?.semantic.typography.body, {
          position: 'absolute', top: 0, left: 0, opacity: 0,
          paddingTop: paddingVertical, paddingBottom: paddingVertical,
        }]}
        onLayout={event => onContentHeightChange(event.nativeEvent.layout.height)}
      >{value || ' '}</Text> : null}
      <TextInput
        {...inputProps}
        ref={inputRef}
        testID="message-input"
        value={value}
        selection={selection}
        onSelectionChange={(event) =>
          onSelectionChange(event.nativeEvent.selection)
        }
        onChange={event => {
          // RN sends the caret before its string-only onChangeText callback.
          const change = event.nativeEvent as typeof event.nativeEvent & { selection?: ComposerTextSelection }
          pendingTextSelection.current = { text: change.text, selection: change.selection }
          inputProps?.onChange?.(event)
        }}
        onChangeText={text => {
          const change = pendingTextSelection.current
          pendingTextSelection.current = undefined
          onChangeText(text, change?.text === text ? change.selection : undefined)
        }}
        multiline={multiline}
        scrollEnabled={scrollEnabled}
        editable={editable}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={accessibilityState}
        accessibilityValue={accessibilityValue}
        returnKeyType={multiline ? 'default' : 'send'}
        submitBehavior={submitBehavior}
        onSubmitEditing={onSubmitEditing}
        placeholder={placeholder}
        placeholderTextColor={colors.ui.input.placeholderForeground}
        underlineColorAndroid="transparent"
        onContentSizeChange={Platform.OS === 'android' ? undefined : event => onContentHeightChange(event.nativeEvent.contentSize.height)}
        onFocus={onFocus}
        onBlur={onBlur}
        style={[
          styles.messageInput,
          colors.design?.semantic.typography.body,
          {
            height: bodyHeight,
            color: colors.text,
            backgroundColor: 'transparent',
            // Content-size measurements include text padding. Keep it independent
            // of bodyHeight so a native measurement cannot change its own input.
            paddingTop: paddingVertical,
            paddingBottom: paddingVertical,
            textAlignVertical: singleLineInput ? 'center' : 'top',
          },
        ]}
      />
      {sizeMode === 'review' && reviewExpandVisible ? <AnimatedView
        pointerEvents={
          sizeMode === 'review' && reviewExpandVisible ? 'auto' : 'none'
        }
        style={[styles.reviewExpandRow, reviewStyle]}
      >
        <IslePressable
          testID="composer-expand-draft"
          onPressIn={() => inputRef.current?.focus()}
          onPress={tools.onExpand}
          accessibilityRole="button"
          accessibilityLabel={tools.labels.expand}
          accessibilityHint={tools.labels.expandHint}
          hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
          style={styles.reviewExpandButton}
        >
          <AppIcon
            name="arrow-up"
            color={colors.textSecondary}
            size={15}
            strokeWidth={appIconStroke.strong}
          />
          <Text style={{ color: colors.textSecondary, fontSize: 10, fontWeight: '800' }}>
            {tools.labels.expand}
          </Text>
        </IslePressable>
      </AnimatedView> : null}
      {sizeMode === 'large' ? <AnimatedView
        testID="composer-long-draft-toolbar"
        pointerEvents={sizeMode === 'large' ? 'auto' : 'none'}
        style={[
          styles.longDraftToolbar,
          { paddingBottom: toolbarBottomPadding },
          toolbarStyle,
        ]}
      >
        {renderToolButton({
          key: 'collapse',
          label: tools.labels.collapse,
          hint: tools.labels.collapseHint,
          onPress: tools.onCollapse,
          children: (foreground) => <AppIcon name="collapse" color={foreground} size={16} />,
        })}
        <View style={styles.toolTrackFrame}>
          <ScrollView
            testID="composer-tool-track"
            horizontal
            keyboardShouldPersistTaps="always"
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.toolTrackContent}
          >
            {toolMode === 'formatting' ? formattingTools : moreTools}
          </ScrollView>
          <View pointerEvents="none" style={[styles.toolEdgeHint, { left: 0, backgroundColor: colors.ui.section.divider }]} />
          <View pointerEvents="none" style={[styles.toolEdgeHint, { right: 0, backgroundColor: colors.ui.section.divider }]} />
        </View>
        {renderToolButton({
          key: toolMode === 'formatting' ? 'more' : 'back',
          label:
            toolMode === 'formatting' ? tools.labels.more : tools.labels.back,
          hint:
            toolMode === 'formatting'
              ? tools.labels.moreHint
              : tools.labels.backHint,
          onPress: () =>
            setToolMode((current) =>
              current === 'formatting' ? 'more' : 'formatting'
            ),
          children: (foreground) => (
            <AppIcon
              name={toolMode === 'formatting' ? 'more' : 'back-previous'}
              color={foreground}
              size={16}
            />
          ),
        })}
      </AnimatedView> : null}
    </AnimatedView>
  )
}

export function SendButton({
  visible,
  disabled = false,
  canSend,
  sending,
  streaming,
  hasSendableDraft,
  activityState,
  motion,
  onSend,
  onStop,
  colors,
  accessibilityLabel,
  accessibilityHint,
}: {
  visible: boolean
  disabled?: boolean
  canSend: boolean
  sending: boolean
  streaming: boolean
  hasSendableDraft: boolean
  activityState: ComposerActivityState
  motion: MotionIntensity
  onSend: () => void
  onStop?: () => void
  colors: ThemeColors
  accessibilityLabel: string
  accessibilityHint: string
}) {
  const state = disabled ? 'disabled' : sending ? 'sending' : streaming && !hasSendableDraft ? 'stop' : canSend ? 'send' : 'disabled'
  const transition = useSharedValue(1)
  const sizeProgress = useSharedValue(activityState === 'idle' ? 0 : 1)
  const stateColorProgress = useSharedValue(
    state === 'disabled' ? 0 : state === 'stop' ? 2 : 1,
  )
  const stateDuration = motion === 'full' ? 160 : motion === 'reduced' ? 40 : 0

  useEffect(() => {
    transition.value = 0
    transition.value = withTiming(1, {
      duration: stateDuration,
      easing: Easing.out(Easing.cubic),
    })
    stateColorProgress.value = withTiming(
      state === 'disabled' ? 0 : state === 'stop' ? 2 : 1,
      {
        duration: stateDuration,
        easing: Easing.inOut(Easing.cubic),
      },
    )
  }, [state, stateColorProgress, stateDuration, transition])

  useEffect(() => {
    sizeProgress.value = withTiming(activityState === 'idle' ? 0 : 1, {
      duration: geometryDuration(motion),
      easing: Easing.inOut(Easing.cubic),
    })
  }, [activityState, motion, sizeProgress])

  const transitionStyle = useAnimatedStyle(() => ({
    opacity: transition.value,
    transform: [{ scale: motion === 'full' ? 0.94 + transition.value * 0.06 : 1 }],
  }))
  const sizeStyle = useAnimatedStyle(() => {
    const size = ISLE_MIN_TOUCH_TARGET + sizeProgress.value * 4
    return {
      width: size,
      minWidth: size,
      height: size,
      borderRadius: 20 + sizeProgress.value * 2,
      backgroundColor: interpolateColor(
        stateColorProgress.value,
        [0, 1, 2],
        [
          colors.ui.control.disabledBackground,
          colors.ui.control.primaryBackground,
          colors.ui.tone.danger.background,
        ],
      ),
    }
  })

  if (!visible) return null

  const stopMode = state === 'stop'
  const enabled = !disabled && (stopMode || canSend)
  return (
    <AnimatedView
      {...(Platform.OS === 'web' && enabled ? {
        // Keep the editor focused until click: blur collapses the composer and
        // moves Send away from the pointer before mouseup. Keyboard focus stays native.
        onMouseDown: (event: MouseEvent) => {
          if (event.button === 0) event.preventDefault()
        },
      } : {})}
      style={[
        styles.independentSurface,
        {
          borderRadius: 22,
          shadowOpacity: 0,
          elevation: 0,
        },
        sizeStyle,
      ]}
    >
      <IslePressable
        testID="send-button"
        haptic
        disabled={!enabled}
        onPress={() => {
          if (stopMode && onStop) {
            onStop()
            return
          }
          onSend()
        }}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        accessibilityState={{ disabled: !enabled, busy: sending }}
        hitSlop={{ top: 12, right: 10, bottom: 12, left: 10 }}
        style={{
          flex: 1,
          minWidth: ISLE_MIN_TOUCH_TARGET,
          minHeight: ISLE_MIN_TOUCH_TARGET,
          borderRadius: 22,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: 'transparent',
          borderWidth: enabled ? 0 : colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
          borderColor: enabled ? 'transparent' : colors.ui.control.disabledBorder,
        }}
      >
        <AnimatedView style={transitionStyle}>
          {state === 'sending' ? (
            <HighFrameSpinner color={colors.ui.control.primaryForeground} size={16} />
          ) : state === 'stop' ? (
            <AppIcon name="stop" color={colors.ui.tone.danger.foreground} size={16} strokeWidth={appIconStroke.bold} fill={colors.ui.tone.danger.foreground} />
          ) : (
            <AppIcon name="send" color={canSend ? colors.ui.control.primaryForeground : colors.ui.control.disabledForeground} size={18} strokeWidth={appIconStroke.bold} />
          )}
        </AnimatedView>
      </IslePressable>
    </AnimatedView>
  )
}

export interface ModelMenuItem {
  routingPlan?: import('@/core/modelRoutingPlan').ModelRoutingPlan
  id: string
  providerId: string
  providerLabel: string
  model: string
  modelLabel: string
  brand: ProviderBrand
}

export function ModelMenu({
  visible,
  anchor,
  anchorRef,
  items,
  selectedId,
  colors,
  isDark,
  motion,
  selectionDisabled = false,
  selectionDisabledLabel,
  onSelect,
  onOpenConfiguration,
  onClose,
}: {
  visible: boolean
  anchor: { x: number; y: number; width: number; height: number } | null
  anchorRef?: RefObject<View | null>
  items: ModelMenuItem[]
  selectedId?: string
  colors: ThemeColors
  isDark: boolean
  motion: MotionIntensity
  selectionDisabled?: boolean
  selectionDisabledLabel?: string
  onSelect: (item: ModelMenuItem) => boolean
  onOpenConfiguration: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const windowSize = useWindowDimensions()
  const safeArea = useSafeAreaInsets()
  const [mounted, setMounted] = useState(visible)
  const menuRootRef = useRef<View>(null)
  const viewport = useModelMenuWebViewport(visible && mounted, menuRootRef, anchorRef, anchor)
  const windowWidth = viewport?.width ?? windowSize.width
  const windowHeight = viewport?.height ?? windowSize.height
  const menuAnchor = viewport?.anchor ?? anchor
  const safeTop = Math.max(safeArea.top, viewport?.obscured.top ?? 0)
  const safeRight = Math.max(safeArea.right, viewport?.obscured.right ?? 0)
  const safeBottom = Math.max(safeArea.bottom, viewport?.obscured.bottom ?? 0)
  const safeLeft = Math.max(safeArea.left, viewport?.obscured.left ?? 0)
  const [selectionFailed, setSelectionFailed] = useState(false)
  const closing = useRef(false)
  // Reserve a short status line so a rejection never changes the menu's anchor.
  const estimatedMenuHeight = 80 + Math.min(items.length, 4) * 60 + 60
  const progress = useSharedValue(visible ? 1 : 0)
  const menuDuration = motion === 'full'
    ? Math.min(200, colors.design?.semantic.motion.panel ?? 180)
    : motion === 'reduced' ? 90 : 0

  const placement = useMemo(() => resolveModelMenuPlacement({
    safeAreaInsets: { top: safeTop, right: safeRight, bottom: safeBottom, left: safeLeft },
    anchor: menuAnchor,
    windowWidth,
    windowHeight,
    estimatedMenuHeight,
  }), [menuAnchor, estimatedMenuHeight, safeBottom, safeLeft, safeRight, safeTop, windowHeight, windowWidth])

  const placementStyle = viewport
    ? webModelMenuStyle(placement, { top: safeTop, right: safeRight, bottom: safeBottom, left: safeLeft }, windowWidth, windowHeight, estimatedMenuHeight)
    : placement.top === undefined
    ? { left: placement.left, bottom: placement.bottom, width: placement.width, maxHeight: placement.maxHeight }
    : { left: placement.left, top: placement.top, width: placement.width, maxHeight: placement.maxHeight }

  const closeMenu = useCallback(() => {
    if (!visible || closing.current) return
    closing.current = true
    onClose()
  }, [onClose, visible])

  useEffect(() => {
    if (!visible) return
    closing.current = false
    setSelectionFailed(false)
  }, [visible])

  useEffect(() => {
    if (visible) {
      setMounted(true)
      progress.value = withTiming(1, {
        easing: Easing.out(Easing.cubic),
        duration: menuDuration,
      })
    } else {
      progress.value = withTiming(0, {
        easing: Easing.out(Easing.cubic),
        duration: menuDuration,
      }, (finished) => {
        if (finished) runOnJS(setMounted)(false)
      })
    }
    return () => cancelAnimation(progress)
  }, [menuDuration, progress, visible])

  useEffect(() => {
    if (Platform.OS !== 'web' || !mounted) return undefined
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [mounted, closeMenu])

  const menuMotionStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ translateY: motion === 'full' ? (1 - progress.value) * (placement.openAbove ? 6 : -6) : 0 }],
  }))
  const backdropMotionStyle = useAnimatedStyle(() => ({ opacity: progress.value * 0.18 }))

  if (!mounted) return null

  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={closeMenu}
    >
      <View ref={menuRootRef} style={styles.menuRoot} accessibilityViewIsModal>
        <AnimatedView testID="model-menu-backdrop" style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }, backdropMotionStyle]}>
          <AppBackdrop
            testID="model-menu-dismiss"
            onPress={closeMenu}
            style={StyleSheet.absoluteFill}
          />
        </AnimatedView>
        <AnimatedView
          testID="model-menu"
          pointerEvents={visible ? 'auto' : 'none'}
          style={[
            styles.modelMenu,
            placementStyle,
            {
              backgroundColor: colors.ui.semantic.surface.raised,
              borderColor: colors.ui.semantic.chrome.border,
              borderRadius: colors.ui.radius.panel,
              shadowColor: colors.shadowTint,
              shadowOpacity: colors.ui.card.shadowOpacity,
              shadowRadius: colors.ui.card.shadowRadius,
              shadowOffset: { width: 0, height: colors.ui.card.shadowOffset },
              elevation: colors.ui.minimal ? 0 : 8,
            },
            menuMotionStyle,
            colors.ui.liquidGlass ? glassShadowStyle(colors, 'floating') : null,
          ]}
        >
          <View testID="model-menu-header" style={[styles.modelMenuHeader, { borderBottomColor: colors.ui.section.divider }]}>
            <View style={styles.modelMenuTitleRow}>
              <ProviderBrandIcon brand={selectedId ? (items.find((item) => item.id === selectedId)?.brand ?? 'generic') : 'generic'} size={17} variant={isDark ? 'onDark' : 'onLight'} />
              <Text style={{ flex: 1, color: colors.textSecondary, fontSize: 10, fontWeight: '900', letterSpacing: 0.3, textTransform: 'uppercase' }}>{t('chat.model')}</Text>
              <IslePressable
                onPress={closeMenu}
                accessibilityRole="button"
                accessibilityLabel={t('dialog.closeLayer')}
                style={styles.menuIconButton}
              >
                <AppIcon name="close" color={colors.textSecondary} size={14} strokeWidth={appIconStroke.strong} />
              </IslePressable>
            </View>
            {selectionFailed || selectionDisabled ? (
              <Text
                accessibilityRole={selectionFailed ? 'alert' : undefined}
                accessibilityLiveRegion="polite"
                style={{ color: selectionFailed ? colors.ui.tone.danger.foreground : colors.textSecondary, fontSize: 12, lineHeight: 18, paddingBottom: 4 }}
              >
                {selectionFailed ? t('chat.modelSwitchBlocked') : selectionDisabledLabel ?? t('chat.modelSwitchBlocked')}
              </Text>
            ) : null}
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            style={{ maxHeight: Math.min(280, (viewport?.visibleHeight ?? windowHeight) * 0.42), flexShrink: 1 }}
            contentContainerStyle={{ padding: 8, gap: 2 }}
          >
            {items.length ? items.map((item) => {
              const active = item.id === selectedId
              const consent = item.routingPlan && item.routingPlan.mode !== 'fixed' ? t(`routing.${item.routingPlan.crossProvider}`) : undefined
              return (
                <IslePressable
                  key={item.id}
                  haptic
                  disabled={selectionDisabled || !visible}
                  onPress={() => {
                    if (selectionDisabled || !visible || closing.current) return
                    try {
                      if (onSelect(item)) {
                        setSelectionFailed(false)
                        closeMenu()
                      } else setSelectionFailed(true)
                    } catch {
                      setSelectionFailed(true)
                    }
                  }}
                  accessibilityRole="radio"
                  accessibilityLabel={[item.providerLabel, item.modelLabel, consent].filter(Boolean).join(' · ')}
                  accessibilityState={{ checked: active, selected: active, disabled: selectionDisabled || !visible }}
                  style={{
                    minHeight: 48,
                    paddingHorizontal: 11,
                    paddingVertical: 4,
                    borderRadius: colors.ui.radius.field,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 9,
                    backgroundColor: active ? colors.ui.actionBar.itemActiveBackground : 'transparent',
                    borderWidth: active ? StyleSheet.hairlineWidth : 0,
                    borderColor: active ? colors.ui.control.primaryBorder : 'transparent',
                  }}
                >
                  <View style={{ width: 26, height: 26, borderRadius: colors.ui.radius.controlSmall, alignItems: 'center', justifyContent: 'center', backgroundColor: active ? colors.ui.icon.accentBackground : 'transparent' }}>
                    <ProviderBrandIcon brand={item.brand} size={16} variant={isDark ? 'onDark' : 'onLight'} />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={{ color: colors.text, fontSize: 13, lineHeight: 18, fontWeight: active ? '700' : '500' }}>{item.modelLabel}</Text>
                    <Text style={{ color: colors.textSecondary, fontSize: 11, lineHeight: 16, marginTop: 1 }}>{item.providerLabel}</Text>
                    {consent ? <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 17 }}>{consent}</Text> : null}
                  </View>
                  <View style={{ width: 16, height: 16, borderRadius: 8, borderWidth: 2, borderColor: active ? colors.ui.control.primaryBackground : colors.ui.semantic.chrome.border, alignItems: 'center', justifyContent: 'center' }}>
                    {active ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.ui.control.primaryBackground }} /> : null}
                  </View>
                </IslePressable>
              )
            }) : (
              <Text style={{ color: colors.textTertiary, fontSize: 11, fontWeight: '700', padding: 10 }}>{t('chat.noAvailableModels')}</Text>
            )}
            <IslePressable
              haptic
              onPress={() => {
                if (!visible || closing.current) return
                closeMenu()
                onOpenConfiguration()
              }}
              accessibilityRole="button"
              accessibilityLabel={t('chat.aiConfiguration')}
              style={{ minHeight: 44, marginTop: 6, paddingHorizontal: 11, flexDirection: 'row', alignItems: 'center', gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.semantic.chrome.border }}
            >
              <AppIcon name="settings-sliders" color={colors.textSecondary} size={15} strokeWidth={appIconStroke.strong} />
              <Text style={{ color: colors.textSecondary, fontSize: 12, fontWeight: '600' }}>{t('chat.aiConfiguration')}</Text>
            </IslePressable>
          </ScrollView>
        </AnimatedView>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 40,
  },
  overlaySurface: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  independentSurface: {
    flexShrink: 0,
  },
  messageInputSurface: {
    flex: 1,
    minWidth: 0,
    marginHorizontal: 0,
    borderRadius: 12,
    overflow: 'hidden',
  },
  messageInput: {
    width: '100%',
    flexGrow: 0,
    flexShrink: 0,
    fontSize: 15,
    lineHeight: 22,
    includeFontPadding: false,
    paddingHorizontal: 16,
  },
  longDraftHeader: {
    flexShrink: 0,
    overflow: 'hidden',
    paddingHorizontal: 16,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  reviewExpandRow: {
    flexShrink: 0,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  reviewExpandButton: {
    minWidth: 112,
    height: 36,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  longDraftToolbar: {
    flexShrink: 0,
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 2,
  },
  toolTrackFrame: {
    flex: 1,
    minWidth: 0,
    height: 40,
    position: 'relative',
  },
  toolTrackContent: {
    minHeight: 40,
    alignItems: 'center',
  },
  toolEdgeHint: {
    position: 'absolute',
    top: 8,
    bottom: 8,
    width: StyleSheet.hairlineWidth,
  },
  menuRoot: {
    flex: 1,
  },
  modelMenu: {
    position: 'absolute',
    overflow: 'hidden',
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    shadowOpacity: 0.16,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  modelMenuHeader: {
    paddingHorizontal: 10,
    paddingTop: 8,
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modelMenuTitleRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  menuIconButton: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
})

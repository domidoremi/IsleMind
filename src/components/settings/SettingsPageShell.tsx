import { AppNavigationButton } from '@/presentation/app-shell/AppNavigationButton'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { BackHandler, Keyboard, Platform, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { Text, TextInput } from '@/components/ui/AppText'
import { router, useLocalSearchParams, useNavigation, usePathname } from 'expo-router'
import { useIsFocused } from 'expo-router/react-navigation'
import { useTranslation } from 'react-i18next'
import { AnimatedNavigationTrigger } from '@/components/navigation/AnimatedNavigationTrigger'
import { IslePressable, IsleScreen } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { PageFeedbackBoundary, PageFeedbackIndicator, PageFeedbackRegion } from '@/components/ui/PageFeedback'
import { resolveSettingsChildReturnAction } from '@/presentation/app-shell/routeReturnPolicy'
import { restoreAccessibilityFocus } from '@/platform/native/restoreAccessibilityFocus'
import type { GestureResponderEvent } from 'react-native'
import { settingsHelpTopic } from '@/presentation/features/settings/settingsRegistry'
import { SettingsHelpButton } from './SettingsHelp'
import { SettingsEditBoundary, useSettingsLeave } from './SettingsEditBoundary'
import { SettingsSectionContext, type SettingsTaskNavigation, type SettingsUndoAction } from './SettingsSection'
import { LiquidGlassSettingsPageExperience, MaterialSettingsPageExperience, MinimalSettingsPageExperience, MonetSettingsPageExperience } from './theme-experiences/SettingsPageExperiences'

type Props = { title: string; subtitle?: string; children: ReactNode; focusKey?: string; scrollable?: boolean }
const CONTENT_PADDING_TOP = 8
const CONTENT_PADDING_BOTTOM = 48
export function SettingsPageShell(props: Props) {
  const pathname = usePathname()
  return <PageFeedbackBoundary scopeKey={pathname}><SettingsEditBoundary><SettingsPageFrame {...props} /></SettingsEditBoundary></PageFeedbackBoundary>
}
function SettingsPageFrame({ title, subtitle, children, scrollable = true }: Props) {
  const { colors, canonicalThemeId, mode } = useAppTheme()
  const { t } = useTranslation()
  const pathname = usePathname()
  const params = useLocalSearchParams<{ returnTo?: string | string[]; section?: string; locate?: string }>()
  const { width, fontScale } = useWorkspaceViewport()
  const compact = width / fontScale < 430
  const motion = useMotionPreference(true)
  const motionRef = useRef(motion)
  motionRef.current = motion
  const leave = useSettingsLeave()
  const navigation = useNavigation()
  const focused = useIsFocused()
  const scrollRef = useRef<ScrollView>(null)
  const scrollOffset = useRef(0)
  const taskListOffset = useRef(0)
  const pendingTaskRestore = useRef<number | null>(null)
  const scrollLayout = useRef({ height: 0, contentHeight: 0, revision: 0 })
  const contentRef = useRef<View>(null)
  const nodes = useRef(new Map<string, View>())
  const positions = useRef(new Map<string, number>())
  const viewport = useRef<{ id: string; offset: number } | null>(null)
  const restore = useRef<{ id: string; offset: number } | null>(null)
  const previousSize = useRef({ width, fontScale })
  const epoch = useRef(0)
  useLayoutEffect(() => {
    if (previousSize.current.width !== width || previousSize.current.fontScale !== fontScale) {
      // Measurements from the old layout cannot restore the new viewport.
      epoch.current += 1
      restore.current = viewport.current
    }
    previousSize.current = { width, fontScale }
  }, [width, fontScale])
  const consumed = useRef<string | undefined>(undefined)
  const keyboardFrame = useRef<number | null>(null)
  const keyboardViewport = useRef<{ screenY: number; height: number } | null>(null)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [taskNavigation, setTaskNavigation] = useState<SettingsTaskNavigation>()
  const [undoAction, setUndoAction] = useState<SettingsUndoAction>()
  const titleRef = useRef<View>(null)
  const previousTaskTitle = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (previousTaskTitle.current === taskNavigation?.title) return
    previousTaskTitle.current = taskNavigation?.title
    if (titleRef.current) return restoreAccessibilityFocus(titleRef.current as unknown as GestureResponderEvent['currentTarget'])
  }, [taskNavigation?.title])
  const [highlight, setHighlight] = useState<string>()
  const [keyboardHeight, setKeyboardHeight] = useState(0)
  const contentPaddingBottom = CONTENT_PADDING_BOTTOM + (Platform.OS === 'android' ? keyboardHeight : 0)
  const contentPaddingBottomRef = useRef(contentPaddingBottom)
  contentPaddingBottomRef.current = contentPaddingBottom
  // Native initial routes also emit transitionEnd from onAppear. Their index
  // does not establish that the native scroll container has finished mounting.
  const [transitioning, setTransitioning] = useState(Platform.OS !== 'web')
  const ready = useRef(false)
  ready.current = focused && !transitioning
  const target = typeof params.section === 'string' ? params.section : undefined
  const targetRef = useRef(target)
  targetRef.current = target
  const revealKeyboardInput = useCallback(() => {
    if (Platform.OS === 'web' || !keyboardViewport.current || !ready.current
      || (targetRef.current && nodes.current.has(targetRef.current) && consumed.current !== targetRef.current)) return
    if (keyboardFrame.current !== null) cancelAnimationFrame(keyboardFrame.current)
    const request = epoch.current
    keyboardFrame.current = requestAnimationFrame(() => {
      keyboardFrame.current = null
      const input = TextInput.State.currentlyFocusedInput()
      const keyboard = keyboardViewport.current
      if (!input || !keyboard || !ready.current || request !== epoch.current) return
      const revision = scrollLayout.current.revision
      input.measureInWindow((_x, y, _width, height) => {
        if (!ready.current || request !== epoch.current || revision !== scrollLayout.current.revision
          || keyboardViewport.current !== keyboard || TextInput.State.currentlyFocusedInput() !== input || height <= 0) return
        const overflow = y + height + 24 - keyboard.screenY
        if (overflow > 0) scrollRef.current?.scrollTo({ y: Math.max(0, scrollOffset.current + overflow), animated: motionRef.current === 'full' })
      })
    })
  }, [])
  useLayoutEffect(() => { revealKeyboardInput() }, [canonicalThemeId, mode, revealKeyboardInput])
  const locate = useCallback(() => {
    const searching = Boolean(targetRef.current && consumed.current !== targetRef.current)
    const restoration = searching ? null : restore.current
    const id = searching ? targetRef.current : restoration?.id
    const node = id ? nodes.current.get(id) : undefined
    if (!id || !node || !contentRef.current || !ready.current) return
    const layout = scrollLayout.current
    if (layout.height <= 0 || layout.contentHeight <= 0) return
    const request = epoch.current
    const revision = layout.revision
    const content = contentRef.current
    const current = () => request === epoch.current && revision === scrollLayout.current.revision && ready.current
      && nodes.current.get(id) === node
      && (searching ? targetRef.current === id && consumed.current !== id : restore.current === restoration)
    content.measure((_x, _y, _width, contentHeight) => {
      if (!current() || contentHeight <= 0) return
      // Child measurements may already reflect an expansion while native
      // scrollTo still clamps against the previous scroll-content height.
      const expectedHeight = contentHeight + CONTENT_PADDING_TOP + contentPaddingBottomRef.current
      if (Math.abs(expectedHeight - scrollLayout.current.contentHeight) > 1) return
      node.measureLayout(content, (_x, y, _width, height) => {
        if (!current() || height <= 0 || y + height > contentHeight) return
        restore.current = null
        if (restoration) {
          scrollRef.current?.scrollTo({ y: Math.max(0, y + restoration.offset), animated: false })
          return
        }
        consumed.current = id
        scrollRef.current?.scrollTo({ y: Math.max(0, y - 12), animated: motionRef.current === 'full' })
        setHighlight(id)
        if (highlightTimer.current) clearTimeout(highlightTimer.current)
        highlightTimer.current = setTimeout(() => setHighlight(undefined), 1800)
      }, () => undefined)
    })
  }, [])
  const register = useCallback((id: string, node: View | null) => {
    if (node) {
      nodes.current.set(id, node)
      const request = epoch.current
      const revision = scrollLayout.current.revision
      if (contentRef.current) node.measureLayout(contentRef.current, (_x, y) => {
        if (request !== epoch.current || revision !== scrollLayout.current.revision || nodes.current.get(id) !== node) return
        positions.current.set(id, y)
      }, () => undefined)
    } else { nodes.current.delete(id); positions.current.delete(id) }
    locate()
  }, [locate])
  const cancel = useCallback(() => {
    epoch.current += 1; restore.current = null; consumed.current = targetRef.current
    pendingTaskRestore.current = null
    if (keyboardFrame.current !== null) { cancelAnimationFrame(keyboardFrame.current); keyboardFrame.current = null }
  }, [])
  useLayoutEffect(() => {
    epoch.current += 1
    restore.current = null
    consumed.current = undefined
    locate()
  }, [target, params.locate, pathname, locate])
  useEffect(() => {
    if (!focused) { cancel(); return }
    locate()
    revealKeyboardInput()
  }, [focused, transitioning, locate, cancel, revealKeyboardInput])
  useEffect(() => {
    const nav = navigation as unknown as { addListener: (name: string, listener: () => void) => () => void }
    const start = nav.addListener('transitionStart', () => { epoch.current += 1; ready.current = false; setTransitioning(true) })
    const end = nav.addListener('transitionEnd', () => setTransitioning(false))
    return () => { start(); end() }
  }, [navigation])
  useEffect(() => () => {
    epoch.current += 1
    if (keyboardFrame.current !== null) cancelAnimationFrame(keyboardFrame.current)
    if (highlightTimer.current) clearTimeout(highlightTimer.current)
  }, [])
  const returnToSettings = useCallback(() => {
    if (taskNavigation && !target) { taskNavigation.onBack(); return }
    void leave(() => {
      const action = resolveSettingsChildReturnAction(params.returnTo, router.canGoBack())
      if (action.kind === 'back') router.back()
      else router.replace(action.pathname)
    })
  }, [params.returnTo, leave, taskNavigation, target])
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', event => {
      keyboardViewport.current = event.endCoordinates
      setKeyboardHeight(event.endCoordinates.height)
      revealKeyboardInput()
    })
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardViewport.current = null
      setKeyboardHeight(0)
      if (keyboardFrame.current !== null) { cancelAnimationFrame(keyboardFrame.current); keyboardFrame.current = null }
    })
    return () => { show.remove(); hide.remove(); if (keyboardFrame.current !== null) cancelAnimationFrame(keyboardFrame.current) }
  }, [revealKeyboardInput])
  useEffect(() => {
    if (!focused || Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (keyboardHeight) Keyboard.dismiss()
      else returnToSettings()
      return true
    })
    return () => subscription.remove()
  }, [focused, keyboardHeight, returnToSettings])
  const Experience = canonicalThemeId === 'monet' ? MonetSettingsPageExperience : canonicalThemeId === 'material' ? MaterialSettingsPageExperience : canonicalThemeId === 'liquid-glass' ? LiquidGlassSettingsPageExperience : MinimalSettingsPageExperience
  const leading = <AnimatedNavigationTrigger variant="iconButton" label={t('common.back')} size="sm" glyph="back" onNavigate={returnToSettings} color={colors.text} />
  const undoControl = undoAction ? <IslePressable haptic testID="settings-undo" accessibilityRole="button"
    accessibilityLabel={t('settingsWorkspace.undo')} disabled={undoAction.disabled}
    accessibilityState={{ disabled: undoAction.disabled, busy: undoAction.disabled }} onPress={undoAction.onPress}
    style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: colors.ui.radius.controlLarge }}>
    <AppIcon name="undo" size={18} color={colors.textSecondary} />
  </IslePressable> : undefined
  const content = <View ref={contentRef} collapsable={false} style={{ width: '100%', maxWidth: 860, alignSelf: 'center', flex: scrollable ? undefined : 1 }}>
    <Experience titleRef={titleRef} title={taskNavigation?.title ?? title} subtitle={taskNavigation ? undefined : subtitle} trailing={<View style={{ flexDirection: 'row', alignItems: 'center' }}><PageFeedbackIndicator action={undoControl} /><SettingsHelpButton compact topic={settingsHelpTopic(pathname, target)} /><AppNavigationButton beforeNavigate={leave} /></View>} rootTitle={t('settings.title')} routeKey={pathname.split('/').filter(Boolean).pop() ?? 'settings'} compact={compact} leading={leading}>
      {null}
    </Experience>
    <View style={scrollable ? undefined : { flex: 1 }}>{children}</View>
  </View>
  return <IsleScreen padded={false} background="default" backgroundState={keyboardHeight ? 'input' : 'idle'}>
    <PageFeedbackRegion style={{ marginHorizontal: compact ? 14 : 18, marginTop: 8 }} />
    <SettingsSectionContext.Provider value={{ target: focused && !transitioning ? target : undefined, highlight, register, setTaskNavigation, setUndoAction, resetScroll: (restoreList = false) => {
      cancel()
      if (!restoreList) taskListOffset.current = scrollOffset.current
      else pendingTaskRestore.current = taskListOffset.current
      scrollRef.current?.scrollTo({ y: restoreList ? taskListOffset.current : 0, animated: false })
    } }}>
      {scrollable ? <ScrollView ref={scrollRef} onLayout={event => {
        scrollLayout.current = { ...scrollLayout.current, height: event.nativeEvent.layout.height, revision: scrollLayout.current.revision + 1 }
        locate()
        revealKeyboardInput()
      }} {...(Platform.OS === 'web' ? { onWheel: cancel, onTouchMove: cancel } : {})} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets removeClippedSubviews={false} onScrollBeginDrag={cancel} scrollEventThrottle={64} onScroll={event => {
        const offset = event.nativeEvent.contentOffset.y
        if (pendingTaskRestore.current === null) scrollOffset.current = offset
        const entry = [...positions.current].filter(([, y]) => y <= offset + 16).sort((a, b) => b[1] - a[1])[0]
        viewport.current = entry ? { id: entry[0], offset: offset - entry[1] } : null
      }} onContentSizeChange={(_width, contentHeight) => {
        scrollLayout.current = { ...scrollLayout.current, contentHeight, revision: scrollLayout.current.revision + 1 }
        if (pendingTaskRestore.current !== null) {
          const y = Math.min(pendingTaskRestore.current, Math.max(0, contentHeight - scrollLayout.current.height))
          pendingTaskRestore.current = null
          scrollOffset.current = y
          scrollRef.current?.scrollTo({ y, animated: false })
        }
        nodes.current.forEach((node, id) => register(id, node)); locate(); revealKeyboardInput()
      }} contentContainerStyle={{ alignItems: 'center', paddingHorizontal: compact ? 14 : 18, paddingTop: CONTENT_PADDING_TOP, paddingBottom: contentPaddingBottom }}>{content}</ScrollView> : content}
    </SettingsSectionContext.Provider>
  </IsleScreen>
}

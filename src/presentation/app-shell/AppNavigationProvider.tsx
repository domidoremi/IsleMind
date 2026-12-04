import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Keyboard, Platform, StyleSheet, View, useWindowDimensions, type GestureResponderEvent } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { router, usePathname, useNavigationContainerRef } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Modal } from '@/components/ui/AppModal'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IsleMotionFrame, IslePressable } from '@/components/ui/isle'
import { GlassSurface } from '@/components/ui/isle/GlassSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useAccessibilityFocus } from '@/hooks/useAccessibilityFocus'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'
import { AppNavigationContext, type NavigationOrigin, type NavigationSource } from './AppNavigationContext'
import { APP_WORKSPACES, appNavigationStack, appDestinationForPath, resolveAppNavigation, type AppDestination } from './appNavigationPolicy'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { AppNavigationSidebar } from './AppNavigationSidebar'
import { GlobalGenerationStatusLayer } from '@/components/ui/GlobalGenerationStatusLayer'
import { useGlobalGenerationStatus } from '@/components/ui/useGlobalGenerationStatus'
import type { GlobalGenerationStatus } from '@/components/ui/globalGenerationStatusState'
import { useChatStore } from '@/store/chatStore'
import { resolveGenerationNavigation } from './appNavigationPolicy'
import { resolveAppNavigationLayout } from './appNavigationLayout'
import { recordMainPagerNavigationIntent } from './mainPagerNavigationIntent'
import { useBrowserHistoryRoutes } from './useBrowserLeaveGuard'

type NavigationStack = ReturnType<typeof appNavigationStack>
type BoundNavigationOrigin = NavigationOrigin & { stackKey?: string; routeKey?: string }
const activeRouteKey = (stack: NavigationStack) => stack.routes[stack.index ?? stack.routes.length - 1]?.key
const belongsToStack = (origin: BoundNavigationOrigin, stack: NavigationStack) =>
  origin.stackKey === stack.key && origin.routeKey === activeRouteKey(stack)
const bindOrigin = (origin: NavigationOrigin, stack: NavigationStack): BoundNavigationOrigin =>
  ({ ...origin, stackKey: stack.key, routeKey: activeRouteKey(stack) })

/** A temporary route chooser. Conversations, drafts and execution stay with their owners. */
export function AppNavigationProvider({ children }: { children: ReactNode }) {
  const generationStatus = useGlobalGenerationStatus()
  const pathname = usePathname()
  const navigationRef = useNavigationContainerRef()
  useBrowserHistoryRoutes(useCallback(() => navigationRef.getRootState(), [navigationRef]))
  const [origin, setOrigin] = useState<NavigationOrigin | null>(null)
  const window = useWindowDimensions()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const layout = resolveAppNavigationLayout(window.width, window.height, window.fontScale, sidebarCollapsed)
  const viewport = useMemo(() => ({ ...window, width: layout.contentWidth }), [window.width, window.height, window.scale, window.fontScale, layout.contentWidth])
  const sources = useRef(new Map<string, NavigationSource>())
  const [activeSource, setActiveSource] = useState<NavigationSource>()
  const registerSource = useCallback((id: string, source: NavigationSource) => {
    sources.current.set(id, source)
    setActiveSource(source)
    return () => {
      if (sources.current.get(id) !== source) return
      sources.current.delete(id)
      setActiveSource(current => current === source ? [...sources.current.values()].at(-1) : current)
    }
  }, [])
  const stackAtRender = appNavigationStack(navigationRef.getRootState())
  const activeKey = activeRouteKey(stackAtRender)
  const pageSource = activeSource?.routeKey === activeKey ? activeSource : undefined
  const originRef = useRef<BoundNavigationOrigin | null>(null)
  const pendingDeparture = useRef<BoundNavigationOrigin | null>(null)
  const navigationEpoch = useRef(0)
  const previousPath = useRef(pathname)
  const focus = useAccessibilityFocus()
  const cancelFocus = focus.cancel
  useEffect(() => () => { navigationEpoch.current += 1; cancelFocus() }, [cancelFocus])
  const invalidateOrigin = useCallback(() => {
    navigationEpoch.current += 1
    cancelFocus()
    originRef.current = null
    pendingDeparture.current = null
    setOrigin(null)
  }, [cancelFocus])
  useEffect(() => {
    if (previousPath.current === pathname) return
    previousPath.current = pathname
    invalidateOrigin()
  }, [pathname, invalidateOrigin])
  useEffect(() => navigationRef.addListener('state', () => {
    const source = originRef.current ?? pendingDeparture.current
    if (source && !belongsToStack(source, appNavigationStack(navigationRef.getRootState()))) invalidateOrigin()
  }), [navigationRef, invalidateOrigin])
  const show = useCallback((next: NavigationOrigin) => {
    navigationEpoch.current += 1
    cancelFocus()
    pendingDeparture.current = null
    originRef.current = bindOrigin(next, appNavigationStack(navigationRef.getRootState()))
    Keyboard.dismiss()
    setOrigin(next)
  }, [navigationRef, cancelFocus])
  const close = () => {
    navigationEpoch.current += 1
    pendingDeparture.current = null
    const source = originRef.current
    originRef.current = null
    setOrigin(null)
    if (!source) return
    focus.restore(() => {
      const currentStack = appNavigationStack(navigationRef.getRootState())
      if (!belongsToStack(source, currentStack)) return null
      if (!source.resolveControl) return source.control
      const original = source.resolveControl()
      if (original) return original
      // Dismissing the keyboard can replace the Composer trigger with the header.
      // Resolve after commit; the old host node is no longer a focus destination.
      for (const candidate of [...sources.current.values()].reverse()) {
        if (candidate.routeKey !== source.routeKey) continue
        const control = candidate.resolveControl?.()
        if (control) return control
      }
      return null
    }, true)
  }
  const afterLeave = (source: BoundNavigationOrigin, action: (latest: NavigationStack) => void) => {
    originRef.current = null
    pendingDeparture.current = source
    cancelFocus()
    setOrigin(null)
    const request = ++navigationEpoch.current
    const navigate = () => {
      if (navigationEpoch.current !== request) return
      navigationEpoch.current += 1
      pendingDeparture.current = null
      const latest = appNavigationStack(navigationRef.getRootState())
      if (!belongsToStack(source, latest)) return
      Keyboard.dismiss()
      action(latest)
    }
    if (source.beforeNavigate) void source.beforeNavigate(navigate)
    else navigate()
  }
  const select = (destination: AppDestination) => {
    const source = originRef.current
    if (!source) return
    const stack = appNavigationStack(navigationRef.getRootState())
    if (!belongsToStack(source, stack)) { invalidateOrigin(); return }
    const previousIndex = stack.index ?? stack.routes.length - 1
    const action = resolveAppNavigation(destination, stack.routes, stack.index)
    if (source.main?.current === destination || (!source.main && action.kind === 'stay')) { close(); return }
    afterLeave(source, latest => {
      const rootPager = stack.routes[previousIndex]?.name === 'index'
      if (source.main && (destination === 'history' || destination === 'settings' || (destination === 'chat' && rootPager))) {
        source.main.navigate(destination)
        return
      }
      if (action.kind === 'stay') return
      if (action.kind === 'dismiss') {
        // A delayed leave decision must not pop routes added after the menu action.
        const index = latest.index ?? latest.routes.length - 1
        if (index !== previousIndex || latest.routes[index - action.count]?.key !== stack.routes[previousIndex - action.count]?.key) return
        navigationRef.dispatch({ type: 'POP', target: stack.key, payload: { count: action.count } })
        return
      }
      if ('mainPath' in action && action.mainPath) recordMainPagerNavigationIntent(action.mainPath)
      router[action.kind](action.href)
    })
  }
  const resumeConversation = useCallback(() => {
    const stack = appNavigationStack(navigationRef.getRootState())
    const action = resolveAppNavigation('chat', stack.routes, stack.index)
    if (action.kind !== 'push' && action.kind !== 'dismissTo') return
    if (action.mainPath) recordMainPagerNavigationIntent(action.mainPath)
    router[action.kind](action.href)
  }, [navigationRef])
  const openGeneration = (conversationId: string) => {
    const source = originRef.current
    if (!source) return
    const currentStack = appNavigationStack(navigationRef.getRootState())
    if (!belongsToStack(source, currentStack)) { invalidateOrigin(); return }
    const currentAction = resolveGenerationNavigation(conversationId, useChatStore.getState().currentId, currentStack.routes, currentStack.index)
    const currentRoute = currentStack.routes[currentStack.index ?? currentStack.routes.length - 1]
    if (currentAction.kind === 'stay'
      || (currentAction.mainPath === '/' && currentRoute?.name === 'index' && source.main?.current === 'chat')) {
      close()
      return
    }
    afterLeave(source, stack => {
      const action = resolveGenerationNavigation(conversationId, useChatStore.getState().currentId, stack.routes, stack.index)
      if (action.kind === 'stay') return
      if (action.mainPath === '/' && source.main && stack.routes[stack.index ?? stack.routes.length - 1]?.name === 'index') {
        source.main.navigate('chat')
        return
      }
      if (action.mainPath) recordMainPagerNavigationIntent(action.mainPath)
      router[action.kind](action.href)
    })
  }
  const value = useMemo(() => ({ open: Boolean(origin), sidebarVisible: layout.desktop, generationStatus, show, resumeConversation, registerSource }),
    [origin, layout.desktop, generationStatus, show, resumeConversation, registerSource])
  return <AppNavigationContext.Provider value={value}>
    <View style={{ flex: 1, flexDirection: 'row', minWidth: 0 }}>
      {layout.desktop ? <AppNavigationSidebar key="sidebar" width={layout.sidebarWidth}
        generationStatus={generationStatus}
        onOpenGeneration={(conversationId, control) => {
          const stack = appNavigationStack(navigationRef.getRootState())
          if (!pageSource || pageSource.routeKey !== activeRouteKey(stack)) return
          originRef.current = bindOrigin({ ...pageSource, control }, stack)
          openGeneration(conversationId)
        }}
        collapsed={sidebarCollapsed} current={pageSource?.current ?? appDestinationForPath(pathname)} ready={Boolean(pageSource)}
        onToggle={() => setSidebarCollapsed(value => !value)}
        onSelect={(destination, control) => {
          const stack = appNavigationStack(navigationRef.getRootState())
          if (!pageSource || pageSource.routeKey !== activeRouteKey(stack)) return
          originRef.current = bindOrigin({ ...pageSource, control }, stack)
          select(destination)
        }} /> : null}
      <View key="workspace" testID="app-workspace-viewport" style={{ flex: 1, minWidth: 0 }}>
        <WorkspaceViewport value={viewport}>{children}</WorkspaceViewport>
      </View>
    </View>
    {origin ? <AppNavigationMenu current={origin.current ?? appDestinationForPath(pathname)} onClose={close} onSelect={select}
      generationStatus={generationStatus} onOpenGeneration={openGeneration} /> : null}
  </AppNavigationContext.Provider>
}

function AppNavigationMenu({ current, onClose, onSelect, generationStatus, onOpenGeneration }: {
  current?: AppDestination
  onClose: () => void
  onSelect: (destination: AppDestination) => void
  generationStatus: GlobalGenerationStatus | null
  onOpenGeneration: (conversationId: string) => void
}) {
  const { colors, canonicalThemeId, design } = useAppTheme()
  const { t } = useTranslation()
  const { width, fontScale } = useWindowDimensions()
  const insets = useSafeAreaInsets()
  const closeRef = useRef<View>(null)
  const focus = useAccessibilityFocus()
  const geometry = pageSurfaceGeometry(design, 'support')
  const panelWidth = Math.min(width - 24, fontScale > 1.2 ? 420 : 360)
  const web = Platform.OS === 'web'
  const dialogLabel = t('appNavigation.title')
  return <Modal transparent visible animationType="none" statusBarTranslucent navigationBarTranslucent
    accessibilityLabel={web ? dialogLabel : undefined}
    onRequestClose={onClose} onShow={() => {
      if (closeRef.current) focus.restore(closeRef.current as unknown as GestureResponderEvent['currentTarget'])
    }}>
    <View style={styles.modal}>
      <AppBackdrop onPress={onClose}
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }]} />
      <IsleMotionFrame role="overlay" direction="backward" style={{ width: panelWidth, maxWidth: '100%', flex: 1 }}>
        <GlassSurface colors={colors} enabled={canonicalThemeId === 'liquid-glass'} variant="floating" shadow="floating"
          style={[geometry, styles.panel, { paddingTop: insets.top, paddingBottom: insets.bottom, paddingLeft: insets.left,
            backgroundColor: colors.material.sheet.surface, borderColor: colors.material.sheet.border }]}>
          <View accessibilityViewIsModal role={web ? undefined : 'dialog'} aria-modal={web ? undefined : true}
            accessibilityLabel={web ? undefined : dialogLabel} testID="app-navigation-menu" style={{ flex: 1, minHeight: 0 }}>
            <View style={[styles.heading, { borderBottomColor: colors.ui.section.divider }]}>
              <Text accessibilityRole="header" style={[design.semantic.typography.title, { flex: 1, color: colors.text }]}>IsleMind</Text>
              <IslePressable ref={closeRef} testID="app-navigation-close" accessibilityRole="button" accessibilityLabel={t('appNavigation.close')}
                onPress={onClose} style={styles.close}>
                <AppIcon name="close" color={colors.textSecondary} size={20} />
              </IslePressable>
            </View>
            <ScrollView testID="app-navigation-scroll" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.navItems}>
              <GlobalGenerationStatusLayer status={generationStatus} onOpen={onOpenGeneration} />
                {APP_WORKSPACES.map(entry => {
                  const selected = entry.id === current
                  return <IslePressable key={entry.id} testID={'app-navigation-' + entry.id} accessibilityRole="button"
                    accessibilityLabel={t('appNavigation.destinations.' + entry.id)} accessibilityState={{ selected }} haptic
                    onPress={() => onSelect(entry.id)}
                    style={[styles.entry, { borderRadius: design.semantic.radius.medium,
                      backgroundColor: selected ? colors.ui.icon.accentBackground : 'transparent' }]}>
                    <AppIcon name={entry.icon} size={20} color={selected ? colors.ui.icon.accentForeground : colors.textSecondary} />
                    <Text style={[design.semantic.typography.label, { flex: 1, minWidth: 0, color: selected ? colors.text : colors.textSecondary }]}>{t('appNavigation.destinations.' + entry.id)}</Text>
                    {selected ? <View accessible={false} style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: colors.ui.icon.accentForeground }} /> : null}
                  </IslePressable>
                })}
            </ScrollView>
          </View>
        </GlassSurface>
      </IsleMotionFrame>
    </View>
  </Modal>
}

const styles = StyleSheet.create({
  modal: { flex: 1, flexDirection: 'row', alignItems: 'stretch' },
  panel: { flex: 1, borderRadius: 0, borderRightWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  heading: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  navItems: { paddingHorizontal: 12, paddingVertical: 8, gap: 4 },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  entry: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 12, paddingVertical: 10 },
})

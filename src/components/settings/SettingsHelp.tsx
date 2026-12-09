import { AppNavigationButton } from '@/presentation/app-shell/AppNavigationButton'
import { APP_FONT_FAMILY } from '@/theme/font'
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { NavigationContext } from 'expo-router/react-navigation'
import { Keyboard, Linking, Platform, StyleSheet, View, useWindowDimensions, type GestureResponderEvent, type TextInput } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Modal } from '@/components/ui/AppModal'
import { Text } from '@/components/ui/AppText'
import Markdown, { type RenderFunction, type RenderRules } from 'react-native-markdown-display'
import { SvgXml } from 'react-native-svg'
import { useTranslation } from 'react-i18next'
import { IsleButton, IslePressable, IsleScreen, IsleSearchField } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { userGuide } from '@/generated/userGuide'
import { guideSearchText, normalizeGuideSearch } from './guideSearchText'
import { safeHttpUrl } from '@/utils/sourceUrlSafety'
import { restoreAccessibilityFocus } from '@/platform/native/restoreAccessibilityFocus'
import { WorkspaceHeader } from '@/presentation/layout/WorkspaceHeader'
import { useKeyboardViewportInset } from '@/presentation/layout/useKeyboardScrollViewport'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useReadingChrome } from '@/presentation/layout/useReadingChrome'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import type { GuideIndexPosition } from './helpIndexHistory'

const guideHeading: RenderFunction = (node, children, _parents, styles) => {
  const level = Number(node.type.slice(-1))
  return <View key={node.key} accessible accessibilityRole="header"
    {...(Platform.OS === 'web' ? { 'aria-level': level, ...(level === 2 ? { tabIndex: -1 as const } : {}) } : {})}
    style={styles[`_VIEW_SAFE_${node.type}`]}>{children}</View>
}
const guideHeadings = { heading1: guideHeading, heading2: guideHeading, heading3: guideHeading, heading4: guideHeading, heading5: guideHeading, heading6: guideHeading }

function focusedWebPressTarget(event?: { currentTarget: unknown; target: unknown }) {
  if (Platform.OS !== 'web' || !event) return undefined
  // RN Web may dispatch a keyboard press from a document-level keyup listener.
  const targets = [event.currentTarget, event.target] as unknown as (HTMLElement | undefined)[]
  return targets.find(target => target && target.ownerDocument?.activeElement === target)
}

type AnchorFocus = { trigger: HTMLElement; fromContentKey: string | null }

export function GuideReader({ initialSlug, initialAnchor, onClose, navigation = false, onOpenChapter, onContents, takeRouteFocus,
  initialIndexPosition, onIndexPositionChange, rebuiltIndexOpener }: {
  initialSlug?: string; initialAnchor?: string; onClose: () => void; navigation?: boolean
  onOpenChapter?: (slug: string, anchor?: string, trigger?: HTMLElement) => void; onContents?: (trigger?: HTMLElement) => void
  takeRouteFocus?: () => HTMLElement | undefined
  initialIndexPosition?: GuideIndexPosition
  onIndexPositionChange?: (change: Partial<GuideIndexPosition>) => void
  rebuiltIndexOpener?: { slug: string; ref: Ref<View> }
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design?.semantic.typography
  const spacing = colors.design!.semantic.spacing
  const motion = useMotionPreference(true)
  const window = useWindowDimensions()
  const workspace = useWorkspaceViewport()
  // A route fits beside the desktop sidebar; a full-screen modal owns the window.
  const { width, height, fontScale } = navigation ? workspace : window
  const compact = width / fontScale < 430
  const pagePadding = compact ? 14 : 20
  const illustrationWidth = Math.max(120, Math.min(720, width - 32) - pagePadding * 2 - 2)
  const language = i18n.language.startsWith('zh') ? 'zh-CN' : i18n.language.startsWith('ja') ? 'ja' : 'en'
  const chapters: readonly { id: string; title: string; body: string; anchors: readonly string[] }[] = userGuide.chapters[language]
  const [slug, setSlug] = useState(initialSlug)
  const readingChrome = useReadingChrome(language + ':' + (slug ?? 'index'))
  const [query, setQuery] = useState(initialIndexPosition?.query ?? '')
  const [viewportHeight, setViewportHeight] = useState(height)
  const keyboardViewport = useKeyboardViewportInset()
  const shortIndex = !slug && (keyboardViewport.visibleHeight ?? viewportHeight) / fontScale < 320
  const [contentsExpanded, setContentsExpanded] = useState(false)
  const scroll = useRef<ScrollView>(null)
  const searchInput = useRef<TextInput>(null)
  const searchToolbar = useRef<View>(null)
  const contentRoot = useRef<View>(null)
  const pageTitle = useRef<View>(null)
  const chapterFocusFrom = useRef<HTMLElement | undefined>(undefined)
  const contentsFocusFrom = useRef<HTMLElement | undefined>(undefined)
  const indexOffset = useRef(initialIndexPosition?.offset ?? 0)
  const restoreIndex = useRef(indexOffset.current > 0)
  const contentKey = language + ':' + (slug ?? 'index')
  const pendingAnchor = useRef<{
    contentKey: string; anchor: string; animated: boolean
    focusFrom?: AnchorFocus
  } | undefined>(undefined)
  const anchorMeasurement = useRef(0)
  const anchorViews = useRef(new Map<string, View>())
  const readyContent = useRef<string | undefined>(undefined)
  const chapter = chapters.find(item => item.id === slug)
  const chapterId = chapter?.id
  const searchTerm = normalizeGuideSearch(query)
  const results = searchTerm && !slug ? chapters.filter(item => guideSearchText(item).includes(searchTerm)) : chapters
  const blocks = useMemo(() => chapter?.body.split(/<a id="([a-z0-9-]+)"><\/a>/) ?? [], [chapter])
  useEffect(() => {
    readyContent.current = contentKey
    if (pendingAnchor.current?.contentKey !== contentKey) pendingAnchor.current = undefined
    restoreIndex.current = !slug
    scroll.current?.scrollTo({ y: slug ? 0 : indexOffset.current, animated: false })
    measurePendingAnchor()
  }, [slug, language])
  useEffect(() => {
    if (!initialAnchor || !slug) return
    const trigger = Platform.OS === 'web' ? takeRouteFocus?.() : undefined
    requestAnchor(slug, initialAnchor, false, trigger && { trigger, fromContentKey: null })
  }, [initialAnchor, slug, language, takeRouteFocus])
  useEffect(() => {
    const trigger = chapterFocusFrom.current
    chapterFocusFrom.current = undefined
    if (Platform.OS !== 'web' || !chapterId || (!trigger && (!navigation || initialAnchor))) return
    const title = pageTitle.current as unknown as HTMLElement | null
    if (!title?.ownerDocument) return
    const { activeElement, body } = title.ownerDocument
    // The Web stack hides the previous screen before Chromium blurs its button.
    const hiddenRouteControl = navigation && activeElement?.getClientRects().length === 0
    if (activeElement === body || activeElement === trigger || hiddenRouteControl) title.focus({ preventScroll: true })
  }, [chapterId, initialAnchor, navigation])
  useEffect(() => {
    if (Platform.OS !== 'web' || slug) return
    const trigger = takeRouteFocus?.() ?? contentsFocusFrom.current
    contentsFocusFrom.current = undefined
    if (!trigger) return
    const { activeElement, body } = trigger.ownerDocument
    if (activeElement !== trigger && activeElement !== body) return
    const target = (shortIndex ? searchToolbar.current : pageTitle.current) as unknown as HTMLElement | null
    // Leave the saved index scroll in place and avoid opening a soft keyboard.
    target?.focus({ preventScroll: true })
  }, [slug, takeRouteFocus, shortIndex])
  useEffect(() => () => {
    pendingAnchor.current = undefined
    readyContent.current = undefined
    anchorViews.current.clear()
  }, [])
  function cancelAnchor() {
    pendingAnchor.current = undefined
    restoreIndex.current = false
  }
  function measurePendingAnchor() {
    const request = pendingAnchor.current
    const viewport = scroll.current
    const nodeKey = request ? request.contentKey + ':' + request.anchor : ''
    const node = anchorViews.current.get(nodeKey)
    const content = contentRoot.current
    if (!viewport || !request || request.contentKey !== contentKey || readyContent.current !== contentKey || !node || !content) return
    const measurement = ++anchorMeasurement.current
    // Measure through all surface wrappers against the actual scroll content.
    node.measureLayout(content, (_x, y) => {
      if (anchorMeasurement.current !== measurement || pendingAnchor.current !== request || scroll.current !== viewport || contentRoot.current !== content
        || readyContent.current !== request.contentKey || anchorViews.current.get(nodeKey) !== node || !Number.isFinite(y)) return
      pendingAnchor.current = undefined
      viewport.scrollTo({ y: Math.max(0, y), animated: request.animated })
      const from = request.focusFrom
      if (!from) return
      const { trigger } = from
      const { activeElement, body } = trigger.ownerDocument
      // The previous Web route can stay connected even after its link loses focus.
      const leftSource = from.fromContentKey === null || (from.fromContentKey !== request.contentKey && !trigger.isConnected)
      if (activeElement === trigger || (leftSource && activeElement === body)) {
        (node as unknown as HTMLElement).querySelector<HTMLElement>('[aria-level="2"]')?.focus({ preventScroll: true })
      }
    })
  }
  function requestAnchor(nextSlug: string, anchor: string, animated: boolean, focusFrom?: AnchorFocus) {
    pendingAnchor.current = {
      contentKey: language + ':' + nextSlug, anchor, animated, focusFrom,
    }
    measurePendingAnchor()
  }
  function open(nextSlug: string, anchor?: string, focusFrom?: HTMLElement) {
    cancelAnchor()
    if (onOpenChapter && nextSlug !== slug) { onOpenChapter(nextSlug, anchor, focusFrom); return }
    if (anchor) requestAnchor(nextSlug, anchor, nextSlug === slug && motion === 'full', focusFrom && { trigger: focusFrom, fromContentKey: contentKey })
    if (nextSlug === slug) {
      if (!anchor) scroll.current?.scrollTo({ y: 0, animated: motion === 'full' })
    } else {
      chapterFocusFrom.current = anchor ? undefined : focusFrom
      setContentsExpanded(false)
      setSlug(nextSlug)
    }
  }
  function contents(event: GestureResponderEvent) {
    cancelAnchor()
    const trigger = focusedWebPressTarget(event)
    if (onContents) onContents(trigger)
    else {
      contentsFocusFrom.current = trigger
      setSlug(undefined)
    }
  }
  function link(href: string, focusFrom?: HTMLElement) {
    const safe = safeHttpUrl(href)
    if (safe) { void Linking.openURL(safe).catch(() => undefined); return false }
    const [file, anchor] = href.split('#')
    if ((!file || /^[a-z0-9-]+\.md$/.test(file)) && (file || slug)) open(file ? file.replace(/\.md$/, '') : slug!, anchor, focusFrom)
    return false
  }
  // Markdown generates fresh element keys when its props change. Keep focus,
  // selection and nested scroll positions through reading chrome updates.
  const linkHandler = useRef(link)
  useLayoutEffect(() => { linkHandler.current = link })
  const onLinkPress = useCallback((href: string, focusFrom?: HTMLElement) => linkHandler.current(href, focusFrom), [])
  const codeLabel = t('documents.codeBlock')
  const tableLabel = t('documents.table')
  const markdownStyle = useMemo(() => ({
    body: { fontFamily: APP_FONT_FAMILY, fontSize: 16, lineHeight: 26, ...typography?.body, color: colors.text },
    heading1: { fontSize: 28, lineHeight: 36, ...typography?.headline, marginBottom: 16, color: colors.text },
    heading2: { fontSize: 21, lineHeight: 30, ...typography?.title, marginTop: 20, marginBottom: 8, color: colors.text },
    heading3: { fontSize: 18, lineHeight: 28, ...typography?.body, fontWeight: typography?.title.fontWeight ?? '600' as const, color: colors.text },
    heading4: { fontSize: 16, lineHeight: 26, ...typography?.body, color: colors.text },
    heading5: { fontSize: 16, lineHeight: 26, ...typography?.body, color: colors.text },
    heading6: { fontSize: 16, lineHeight: 26, ...typography?.body, color: colors.text },
    link: { color: colors.primary, textDecorationLine: 'underline' as const },
    paragraph: { marginBottom: 12 },
    code_inline: {
      ...typography?.code, color: colors.text, backgroundColor: colors.ui.semantic.surface.muted,
      borderColor: colors.ui.section.divider, borderWidth: StyleSheet.hairlineWidth,
      borderRadius: colors.ui.radius.controlSmall, paddingHorizontal: spacing.xs, paddingVertical: spacing.xxs,
    },
    th: { flex: 1, minWidth: 144, padding: 12, backgroundColor: colors.ui.semantic.surface.muted },
    td: { flex: 1, minWidth: 144, padding: 12 },
    tr: { borderColor: colors.ui.section.divider, borderBottomWidth: StyleSheet.hairlineWidth },
    blockquote: { backgroundColor: colors.ui.semantic.surface.muted, borderColor: colors.ui.icon.accentForeground },
    hr: { backgroundColor: colors.ui.section.divider },
  }), [colors, spacing, typography])
  const markdownRules = useMemo<RenderRules>(() => {
    const code: RenderFunction = node => <ScrollView key={node.key} horizontal nestedScrollEnabled
      testID="guide-code-scroll" accessibilityLabel={codeLabel}
      style={{ flexGrow: 0, minWidth: 0, maxWidth: '100%', marginVertical: 8, backgroundColor: colors.ui.semantic.surface.muted }}
      contentContainerStyle={{ padding: 14 }}>
      <Text selectable style={{ ...typography?.code, color: colors.text, flexShrink: 0 }}>{node.content.replace(/\n$/, '')}</Text>
    </ScrollView>
    return {
      ...guideHeadings, fence: code, code_block: code,
      table: (node, children) => <ScrollView key={node.key} horizontal nestedScrollEnabled
        testID="guide-table-scroll" accessibilityLabel={tableLabel}
        style={{ flexGrow: 0, minWidth: 0, maxWidth: '100%', marginVertical: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.section.divider }}>
        <View style={{ minWidth: Math.max(320, (node.children[0]?.children[0]?.children.length ?? 1) * 144) }}>{children}</View>
      </ScrollView>,
      link: (node, children, _parents, styles) => <Text key={node.key} accessibilityRole="link" style={styles.link} onPress={() => onLinkPress(node.attributes.href)} {...(Platform.OS === 'web' ? { focusable: true, onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Enter') { event.preventDefault(); onLinkPress(node.attributes.href, focusedWebPressTarget(event)) }
      } } : {})}>{children}</Text>,
      image: node => {
        const xml = userGuide.assets[node.attributes.src as keyof typeof userGuide.assets]
        return xml ? <View key={node.key} accessible accessibilityLabel={node.content || node.attributes.alt}><SvgXml xml={xml} width={illustrationWidth} height={illustrationWidth * 140 / 640} style={{ width: illustrationWidth, maxWidth: '100%' }} /></View> : null
      },
    }
  }, [codeLabel, colors, illustrationWidth, onLinkPress, tableLabel, typography])
  return <IsleScreen padded={false}>
    <View testID="guide-frame" ref={keyboardViewport.frameRef} collapsable={false} style={{ flex: 1, minHeight: 0 }} onLayout={keyboardViewport.onFrameLayout}>
    <View testID="guide-viewport" style={{ flex: 1, minHeight: 0, marginBottom: keyboardViewport.bottomInset }} onLayout={event => {
      const { height } = event.nativeEvent.layout
      // A retained Web index reports zero height while its chapter is visible.
      if (Platform.OS !== 'web' || height > 0) setViewportHeight(height)
    }}>
    <View style={{ width: '100%', maxWidth: 860, alignSelf: 'center', paddingHorizontal: width / fontScale < 430 ? 14 : 18, paddingTop: shortIndex ? 0 : 8 }}>
      <View style={shortIndex ? { display: 'none' } : undefined} accessibilityElementsHidden={shortIndex} importantForAccessibility={shortIndex ? 'no-hide-descendants' : 'auto'}>
      <WorkspaceHeader title={chapter?.title ?? t('settingsWorkspace.manual')} titleRef={pageTitle}
        scrolled={readingChrome.scrolled} readingProgress={slug ? readingChrome.progress : 0}
        contextLabel={slug ? t('settingsWorkspace.manual') : t('settingsWorkspace.offline')} compact={width / fontScale < 430}
        leading={<IslePressable accessibilityRole="button" accessibilityLabel={t('settingsWorkspace.contents')}
          disabled={!slug} onPress={contents}
          style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
          <AppIcon name="back-previous" size={18} color={slug ? colors.text : colors.textTertiary} />
        </IslePressable>}
        trailing={slug ? <><IsleButton tone="soft" compact label={t('settingsWorkspace.closeManual')} onPress={onClose} />{navigation ? <AppNavigationButton /> : null}</> : undefined} />
      </View>
      {!slug ? <View ref={searchToolbar} testID="guide-search-toolbar"
        {...(Platform.OS === 'web' && shortIndex ? { tabIndex: -1 as const, role: 'region' as const, accessibilityLabel: t('settingsWorkspace.contents') } : {})}
        style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, minHeight: 44, paddingBottom: shortIndex ? 0 : 12 }}>
        <IsleSearchField inputRef={searchInput} value={query} onChangeText={text => {
          setQuery(text)
          onIndexPositionChange?.({ query: text })
        }} placeholder={t('settingsWorkspace.searchManual')}
          accessibilityLabel={t('settingsWorkspace.searchManual')} clearAccessibilityLabel={t('common.clearSearch')}
          onClear={Platform.OS === 'web' ? () => searchInput.current?.focus() : undefined}
          onFocus={keyboardViewport.onFrameLayout} containerStyle={{ flexGrow: 1, flexShrink: 1, flexBasis: 240, minWidth: 0 }} />
        <IsleButton tone="soft" compact label={t('settingsWorkspace.closeManual')} onPress={onClose} />
        {navigation ? <AppNavigationButton /> : null}
      </View> : null}
    </View>
    <ScrollView ref={scroll} testID="guide-scroll" keyboardShouldPersistTaps="handled" scrollEventThrottle={64}
      onScroll={event => {
        readingChrome.onScroll(event)
        if (slug || restoreIndex.current) return
        indexOffset.current = event.nativeEvent.contentOffset.y
        onIndexPositionChange?.({ offset: indexOffset.current })
      }}
      onContentSizeChange={(_width, height) => {
        if (slug) { measurePendingAnchor(); return }
        if (!restoreIndex.current || height === 0) return
        restoreIndex.current = false
        scroll.current?.scrollTo({ y: indexOffset.current, animated: false })
      }}
      onScrollBeginDrag={cancelAnchor} onTouchStart={cancelAnchor}
      {...(Platform.OS === 'web' ? { onWheel: cancelAnchor, onKeyDown: (event: { key: string }) => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelAnchor()
      } } : {})} >
      <View ref={contentRoot} testID="guide-content" collapsable={false} onLayout={measurePendingAnchor}
        style={{ padding: shortIndex ? 4 : 16, paddingBottom: shortIndex ? 4 : 48 }}>
      <View style={{ maxWidth: 720, width: '100%', alignSelf: 'center' }}>
      <WorkspaceSurface role="reading" style={{ padding: chapter ? pagePadding : shortIndex ? 0 : 8, ...(!chapter ? { backgroundColor: 'transparent', borderWidth: 0 } : {}) }}>
        {!slug ? <>
          <View accessibilityRole="list" style={{ marginTop: shortIndex ? 0 : 12 }}>
            {results.map((item, index) => <IslePressable key={item.id} ref={rebuiltIndexOpener?.slug === item.id ? rebuiltIndexOpener.ref : undefined} haptic accessibilityRole="button" accessibilityLabel={item.title} onPress={event => open(item.id, undefined, focusedWebPressTarget(event))} style={{ minHeight: shortIndex ? 44 : 68, flexDirection: 'row', alignItems: 'center', gap: 16, paddingVertical: shortIndex ? 8 : 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.ui.section.divider }}>
              <Text accessible={false} importantForAccessibility="no" style={{ fontSize: 12, lineHeight: 18, color: colors.textTertiary }}>{String(index + 1).padStart(2, '0')}</Text>
              <Text style={{ flex: 1, minWidth: 0, ...typography?.title, color: colors.text }}>{item.title}</Text>
              <AppIcon name="arrow-right" size={18} color={colors.textTertiary} />
            </IslePressable>)}
          </View>
          {!results.length ? <Text style={{ fontSize: 16, color: colors.text }}>{t('settingsWorkspace.notFound')}</Text> : null}
        </> : !chapter ? <Text style={{ fontSize: 16, color: colors.text }}>{t('settingsWorkspace.notFound')}</Text> : <>
          <View style={{ marginBottom: 12 }}>
            <IslePressable accessibilityRole="button" accessibilityLabel={t('settingsWorkspace.chapterContents')} accessibilityState={{ expanded: contentsExpanded }} onPress={() => setContentsExpanded(value => !value)} style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12 }}>
              <AppIcon name={contentsExpanded ? 'collapse' : 'back-next'} size={20} color={colors.textSecondary} />
              <Text style={{ flex: 1, fontSize: 16, lineHeight: 24, color: colors.text }}>{t('settingsWorkspace.chapterContents')}</Text>
            </IslePressable>
            {contentsExpanded ? chapter.anchors.map(anchor => {
              const at = blocks.indexOf(anchor)
              const title = blocks[at + 1]?.match(/## ([^\n]+)/)?.[1] ?? anchor
              return <IslePressable key={anchor} accessibilityRole="button" accessibilityLabel={title} onPress={event => open(chapter.id, anchor, focusedWebPressTarget(event))} style={{ minHeight: 48, justifyContent: 'center', paddingVertical: 12, paddingHorizontal: 16, borderBottomWidth: 1, borderColor: colors.ui.semantic.chrome.border }}>
                <Text style={{ fontSize: 16, lineHeight: 24, color: colors.primary }}>{title}</Text>
              </IslePressable>
            }) : null}
          </View>
          {blocks.map((body, index) => {
          if (index % 2) return null
          const anchor = index ? blocks[index - 1] : 'title'
          return <View key={`${slug}-${anchor}`} testID={`guide-anchor-${anchor}`} collapsable={false}
            ref={node => {
              const key = contentKey + ':' + anchor
              if (node) anchorViews.current.set(key, node)
              else anchorViews.current.delete(key)
            }} onLayout={measurePendingAnchor}>
            <Markdown style={markdownStyle} onLinkPress={onLinkPress} rules={markdownRules}>{body}</Markdown>
          </View>
        })}</>}
      </WorkspaceSurface>
      </View>
      </View>
    </ScrollView>
    </View>
    </View>
  </IsleScreen>
}

/** The owner stays mounted: reading must never blur-commit or serialize a draft. */
export function SettingsHelpButton({ topic = 'quick-start', compact = false }: { topic?: string; compact?: boolean }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const navigation = useContext(NavigationContext)
  const [open, setOpen] = useState(false)
  const trigger = useRef<GestureResponderEvent['currentTarget'] | null>(null)
  const historyId = useId()
  const guideEntry = useRef<{ url: string; routerId: string; active: boolean } | undefined>(undefined)
  const backPending = useRef(false)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open) { wasOpen.current = true; return }
    if (!wasOpen.current) return
    wasOpen.current = false
    const control = trigger.current
    if (Platform.OS !== 'web') trigger.current = null
    if (!control) return
    return restoreAccessibilityFocus(control)
  }, [open])
  useEffect(() => {
    if (Platform.OS !== 'web') return
    const syncHistory = (event: PopStateEvent) => {
      backPending.current = false
      const entry = guideEntry.current
      if (!entry) return
      const state = event.state as { id?: string; settingsGuide?: string } | null
      const matchesRoute = window.location.href === entry.url && state?.id === entry.routerId && navigation?.isFocused() !== false
      const opensGuide = matchesRoute && state.settingsGuide === historyId
      const closesGuide = matchesRoute && state.settingsGuide === undefined && entry.active
      // The guide duplicates the owning route's entry. Letting Expo reset it
      // would rewrite the guide marker and can remount the editor underneath.
      if (opensGuide || closesGuide) event.stopImmediatePropagation()
      else if (entry.active) trigger.current = null
      entry.active = opensGuide
      setOpen(opensGuide)
    }
    window.addEventListener('popstate', syncHistory, true)
    return () => window.removeEventListener('popstate', syncHistory, true)
  }, [historyId, navigation])
  function close() {
    const entry = guideEntry.current
    if (Platform.OS === 'web' && entry?.active && window.location.href === entry.url
      && window.history.state?.id === entry.routerId && window.history.state.settingsGuide === historyId) {
      if (backPending.current) return
      backPending.current = true
      window.history.back()
    } else {
      if (entry) entry.active = false
      setOpen(false)
    }
  }
  function show(event: GestureResponderEvent) {
    const control = event.currentTarget
    if (Platform.OS === 'web') {
      const focused = focusedWebPressTarget(event)
      trigger.current = focused ? focused as unknown as typeof control : typeof control?.focus === 'function' ? control : null
    } else trigger.current = control
    Keyboard.dismiss()
    if (Platform.OS === 'web') {
      const state = window.history.state as { id?: string; settingsGuide?: string } | null
      if (typeof state?.id === 'string' && !state.settingsGuide) {
        window.history.pushState({ ...state, settingsGuide: historyId }, '')
        guideEntry.current = { url: window.location.href, routerId: state.id, active: true }
      }
    }
    setOpen(true)
  }
  return <>
    {compact ? <IslePressable accessibilityRole="button" accessibilityLabel={t('settingsWorkspace.openManual')} onPress={show}
      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}><AppIcon name="info" color={colors.textSecondary} size={20} /></IslePressable>
      : <IsleButton tone="soft" label={t('settingsWorkspace.openManual')} onPress={show} />}
    {open ? <Modal visible statusBarTranslucent navigationBarTranslucent animationType="none" presentationStyle="fullScreen" onRequestClose={close}><GuideReader initialSlug={topic} onClose={close} /></Modal> : null}
  </>
}

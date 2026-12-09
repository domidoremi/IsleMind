import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { router, useIsFocused, useNavigationContainerRef } from 'expo-router'
import { Platform, type View } from 'react-native'
import { appNavigationStack } from '@/presentation/app-shell/appNavigationPolicy'
import { helpCloseCount, helpSessionHasContents } from '@/presentation/app-shell/helpNavigation'
import { discardHelpIndex, finishHelpIndexRestoration, peekHelpIndexRestoration, rememberHelpIndex, type HelpIndexSnapshot } from './helpIndexHistory'
import { GuideReader } from './SettingsHelp'

const pendingRouteFocus = new WeakMap<ReturnType<typeof useNavigationContainerRef>, {
  slug?: string; anchor?: string; trigger?: HTMLElement
}>()

export function HelpRouteScreen({ slug, anchor }: { slug?: string; anchor?: string }) {
  const navigation = useNavigationContainerRef()
  const focused = useIsFocused()
  const browser = Platform.OS === 'web' && typeof window !== 'undefined' ? window : undefined
  const [restoredIndex] = useState(() => browser && !slug ? peekHelpIndexRestoration(browser) : undefined)
  const indexSnapshot = useRef<HelpIndexSnapshot>(restoredIndex ?? { query: '', offset: 0 })
  const rebuiltOpener = useRef<View>(null)
  const restoreRebuiltOpener = useRef(Boolean(restoredIndex?.opener))
  const returnTo = useRef<HTMLElement | undefined>(undefined)
  function updateIndex(change: Partial<HelpIndexSnapshot>) {
    if (!browser || slug || !focused) return
    indexSnapshot.current = { ...indexSnapshot.current, ...change }
    rememberHelpIndex(browser, indexSnapshot.current)
  }
  const takeRouteFocus = useCallback(() => {
    const request = pendingRouteFocus.get(navigation)
    if (!request || request.slug !== slug || request.anchor !== anchor) return
    pendingRouteFocus.delete(navigation)
    return request.trigger
  }, [navigation, slug, anchor])

  useLayoutEffect(() => {
    if (!focused) return
    if (browser && !slug) finishHelpIndexRestoration(browser)
    const opener = returnTo.current ?? (restoreRebuiltOpener.current ? rebuiltOpener.current as unknown as HTMLElement | null : undefined)
    returnTo.current = undefined
    restoreRebuiltOpener.current = false
    if (!opener?.isConnected || !opener.getClientRects().length) return
    // Explicit navigation has priority over returning to a retained route.
    const request = pendingRouteFocus.get(navigation)
    if (request && request.slug === slug && request.anchor === anchor) return
    const { activeElement, body } = opener.ownerDocument
    if (activeElement === body || activeElement?.getClientRects().length === 0) opener.focus({ preventScroll: true })
  }, [focused, browser, navigation, slug, anchor])

  // The retained index consumes on reveal. Keep chapter callbacks stable across blur/refocus.
  const readFocus = slug || focused ? takeRouteFocus : undefined
  return <GuideReader navigation initialSlug={slug} initialAnchor={anchor}
    takeRouteFocus={readFocus}
    initialIndexPosition={restoredIndex}
    onIndexPositionChange={browser && !slug ? updateIndex : undefined}
    rebuiltIndexOpener={restoredIndex?.opener ? { slug: restoredIndex.opener, ref: rebuiltOpener } : undefined}
    onOpenChapter={(nextSlug, nextAnchor, trigger) => {
      returnTo.current = trigger
      updateIndex({ opener: trigger ? nextSlug : undefined })
      if (nextAnchor && trigger) pendingRouteFocus.set(navigation, { slug: nextSlug, anchor: nextAnchor, trigger })
      else pendingRouteFocus.delete(navigation)
      router.push({ pathname: '/help/[slug]', params: { slug: nextSlug, ...(nextAnchor ? { anchor: nextAnchor } : {}) } })
    }}
    onContents={trigger => {
      const stack = appNavigationStack(navigation.getRootState())
      // A pointer press may not carry focus, but it is still an explicit return to Contents.
      if (Platform.OS === 'web') pendingRouteFocus.set(navigation, { trigger })
      if (helpSessionHasContents(stack)) router.dismissTo('/help')
      else {
        if (browser) discardHelpIndex(browser)
        router.replace('/help')
      }
    }}
    onClose={() => {
      const stack = appNavigationStack(navigation.getRootState())
      const count = helpCloseCount(stack)
      if (count > 0) router.dismiss(count)
      else {
        // A cold link has no caller. Replace the first help entry, not just the latest chapter.
        if ((stack.index ?? stack.routes.length - 1) > 0) router.dismissAll()
        else if (browser) discardHelpIndex(browser)
        router.replace('/settings')
      }
    }} />
}

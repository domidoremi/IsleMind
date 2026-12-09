import { useCallback, useLayoutEffect, useRef } from 'react'
import { router, useIsFocused, useNavigationContainerRef } from 'expo-router'
import { Platform } from 'react-native'
import { appNavigationStack } from '@/presentation/app-shell/appNavigationPolicy'
import { helpCloseCount, helpSessionHasContents } from '@/presentation/app-shell/helpNavigation'
import { GuideReader } from './SettingsHelp'

const pendingRouteFocus = new WeakMap<ReturnType<typeof useNavigationContainerRef>, {
  slug?: string; anchor?: string; trigger?: HTMLElement
}>()

export function HelpRouteScreen({ slug, anchor }: { slug?: string; anchor?: string }) {
  const navigation = useNavigationContainerRef()
  const focused = useIsFocused()
  const returnTo = useRef<HTMLElement | undefined>(undefined)
  const takeRouteFocus = useCallback(() => {
    const request = pendingRouteFocus.get(navigation)
    if (!request || request.slug !== slug || request.anchor !== anchor) return
    pendingRouteFocus.delete(navigation)
    return request.trigger
  }, [navigation, slug, anchor])

  useLayoutEffect(() => {
    if (!focused) return
    const opener = returnTo.current
    returnTo.current = undefined
    if (!opener?.isConnected || !opener.getClientRects().length) return
    // Explicit navigation has priority over returning to a retained route.
    const request = pendingRouteFocus.get(navigation)
    if (request && request.slug === slug && request.anchor === anchor) return
    const { activeElement, body } = opener.ownerDocument
    if (activeElement === body || activeElement?.getClientRects().length === 0) opener.focus({ preventScroll: true })
  }, [focused, navigation, slug, anchor])

  // The retained index consumes on reveal. Keep chapter callbacks stable across blur/refocus.
  const readFocus = slug || focused ? takeRouteFocus : undefined
  return <GuideReader navigation initialSlug={slug} initialAnchor={anchor}
    takeRouteFocus={readFocus}
    onOpenChapter={(nextSlug, nextAnchor, trigger) => {
      returnTo.current = trigger
      if (nextAnchor && trigger) pendingRouteFocus.set(navigation, { slug: nextSlug, anchor: nextAnchor, trigger })
      else pendingRouteFocus.delete(navigation)
      router.push({ pathname: '/help/[slug]', params: { slug: nextSlug, ...(nextAnchor ? { anchor: nextAnchor } : {}) } })
    }}
    onContents={trigger => {
      const stack = appNavigationStack(navigation.getRootState())
      // A pointer press may not carry focus, but it is still an explicit return to Contents.
      if (Platform.OS === 'web') pendingRouteFocus.set(navigation, { trigger })
      if (helpSessionHasContents(stack)) router.dismissTo('/help')
      else router.replace('/help')
    }}
    onClose={() => {
      const stack = appNavigationStack(navigation.getRootState())
      const count = helpCloseCount(stack)
      if (count > 0) router.dismiss(count)
      else {
        // A cold link has no caller. Replace the first help entry, not just the latest chapter.
        if ((stack.index ?? stack.routes.length - 1) > 0) router.dismissAll()
        router.replace('/settings')
      }
    }} />
}

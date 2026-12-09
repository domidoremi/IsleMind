import { useCallback } from 'react'
import { router, useIsFocused, useNavigationContainerRef } from 'expo-router'
import { appNavigationStack } from '@/presentation/app-shell/appNavigationPolicy'
import { helpCloseCount, helpSessionHasContents } from '@/presentation/app-shell/helpNavigation'
import { GuideReader } from './SettingsHelp'

const pendingRouteFocus = new WeakMap<ReturnType<typeof useNavigationContainerRef>, {
  slug?: string; anchor?: string; trigger: HTMLElement
}>()

export function HelpRouteScreen({ slug, anchor }: { slug?: string; anchor?: string }) {
  const navigation = useNavigationContainerRef()
  const focused = useIsFocused()
  const takeRouteFocus = useCallback(() => {
    const request = pendingRouteFocus.get(navigation)
    if (!request || request.slug !== slug || request.anchor !== anchor) return
    pendingRouteFocus.delete(navigation)
    return request.trigger
  }, [navigation, slug, anchor])

  // The retained index consumes on reveal. Keep chapter callbacks stable across blur/refocus.
  const readFocus = slug || focused ? takeRouteFocus : undefined
  return <GuideReader navigation initialSlug={slug} initialAnchor={anchor}
    takeRouteFocus={readFocus}
    onOpenChapter={(nextSlug, nextAnchor, trigger) => {
      if (nextAnchor && trigger) pendingRouteFocus.set(navigation, { slug: nextSlug, anchor: nextAnchor, trigger })
      else pendingRouteFocus.delete(navigation)
      router.push({ pathname: '/help/[slug]', params: { slug: nextSlug, ...(nextAnchor ? { anchor: nextAnchor } : {}) } })
    }}
    onContents={trigger => {
      const stack = appNavigationStack(navigation.getRootState())
      if (trigger) pendingRouteFocus.set(navigation, { trigger })
      else pendingRouteFocus.delete(navigation)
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

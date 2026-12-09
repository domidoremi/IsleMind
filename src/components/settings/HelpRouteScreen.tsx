import { useCallback } from 'react'
import { router, useIsFocused, useNavigationContainerRef } from 'expo-router'
import { appNavigationStack } from '@/presentation/app-shell/appNavigationPolicy'
import { helpCloseCount, helpSessionHasContents } from '@/presentation/app-shell/helpNavigation'
import { GuideReader } from './SettingsHelp'

const pendingContentsFocus = new WeakMap<ReturnType<typeof useNavigationContainerRef>, HTMLElement>()

export function HelpRouteScreen({ slug, anchor }: { slug?: string; anchor?: string }) {
  const navigation = useNavigationContainerRef()
  const focused = useIsFocused()
  // The index may stay mounted under a chapter or be mounted by replace.
  const takeContentsFocus = useCallback(() => {
    const trigger = pendingContentsFocus.get(navigation)
    pendingContentsFocus.delete(navigation)
    return trigger
  }, [navigation])

  return <GuideReader navigation initialSlug={slug} initialAnchor={anchor}
    takeContentsFocus={focused ? takeContentsFocus : undefined}
    onOpenChapter={(nextSlug, nextAnchor) => router.push({ pathname: '/help/[slug]', params: { slug: nextSlug, ...(nextAnchor ? { anchor: nextAnchor } : {}) } })}
    onContents={trigger => {
      const stack = appNavigationStack(navigation.getRootState())
      if (trigger) pendingContentsFocus.set(navigation, trigger)
      else pendingContentsFocus.delete(navigation)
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

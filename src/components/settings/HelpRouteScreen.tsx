import { router, useNavigationContainerRef } from 'expo-router'
import { appNavigationStack } from '@/presentation/app-shell/appNavigationPolicy'
import { helpCloseCount, helpSessionHasContents } from '@/presentation/app-shell/helpNavigation'
import { GuideReader } from './SettingsHelp'

export function HelpRouteScreen({ slug, anchor }: { slug?: string; anchor?: string }) {
  const navigation = useNavigationContainerRef()
  return <GuideReader navigation initialSlug={slug} initialAnchor={anchor}
    onOpenChapter={(nextSlug, nextAnchor) => router.push({ pathname: '/help/[slug]', params: { slug: nextSlug, ...(nextAnchor ? { anchor: nextAnchor } : {}) } })}
    onContents={() => {
      const stack = appNavigationStack(navigation.getRootState())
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

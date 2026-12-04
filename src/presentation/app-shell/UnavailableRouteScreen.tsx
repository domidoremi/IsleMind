import { ScrollView } from '@/components/ui/AppScrollView'
import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { IsleEmptyState } from '@/components/ui/isle'
import type { AppDestination } from './appNavigationPolicy'
import { ThemeDetailFrame } from './ThemeDetailFrame'
import { useRouteRecovery } from './useRouteRecovery'

export function routeRecoveryDestination(pathname: string): AppDestination {
  const root = pathname.split('/').filter(Boolean)[0]
  if (root === 'settings') return 'settings'
  if (root === 'documents') return 'documents'
  if (root === 'help') return 'help'
  if (root === 'agent') return 'tasks'
  if (root === 'chat' || root === 'conversations') return 'history'
  return 'chat'
}

export function UnavailableRouteScreen({ destination }: { destination: AppDestination }) {
  const { t } = useTranslation()
  const recover = useRouteRecovery(destination)
  const label = t(`appNavigation.destinations.${destination}`)
  return <ThemeDetailFrame kind="missing-page" title={t('routeUnavailable.title')} contextLabel={label}
    backLabel={t('common.back')} onBack={() => router.canGoBack() ? router.back() : recover()}>
    <ScrollView testID="unavailable-route-scroll" contentContainerStyle={{ flexGrow: 1, width: '100%', maxWidth: 760, alignSelf: 'center', paddingVertical: 24 }}>
      <IsleEmptyState contextual compact icon="search" testID="unavailable-route"
        title={t('routeUnavailable.heading')} description={t('routeUnavailable.description', { destination: label })}
        actionLabel={t('routeUnavailable.open', { destination: label })} onAction={recover} />
    </ScrollView>
  </ThemeDetailFrame>
}

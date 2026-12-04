import { useLocalSearchParams, router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { SettingsPageShell } from '@/components/settings/SettingsPageShell'
import { createLazyComponent } from '@/utils/lazyLoad'
import { scenePlanRuntime } from '@/bootstrap/scenePlanRuntime'
import { conversationPersistence } from '@/bootstrap/conversationPersistence'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { usageRouteIdentity } from '@/presentation/features/settings/usageNavigation'

const ScenePlansScreen = createLazyComponent(() => import('@/presentation/features/settings/ScenePlansScreen')
  .then(module => ({ default: module.ScenePlansScreen })))

export default function ScenePlansRoute() {
  const { t } = useTranslation()
  const params = useLocalSearchParams<{ conversationId?: string; action?: string; planId?: string | string[] }>()
  const conversationId = typeof params.conversationId === 'string' ? params.conversationId : undefined
  return <SettingsPageShell title={t('scenes.title')} subtitle={t('scenes.subtitle')}>
    <ScenePlansScreen port={scenePlanRuntime} conversations={conversationPersistence} conversationId={conversationId}
      planId={usageRouteIdentity(params.planId)}
      captureOnOpen={params.action === 'capture'}
      onOpenConversation={id => router.push({ pathname: '/chat/[id]', params: { id: encodeConversationRouteParam(id), returnTo: 'scenes' } })} />
  </SettingsPageShell>
}

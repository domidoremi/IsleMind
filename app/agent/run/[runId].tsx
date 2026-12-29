import { router, useLocalSearchParams } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { createLazyComponent } from '@/utils/lazyLoad'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { encodeDynamicRouteParam } from '@/presentation/app-shell/routeParams'

const Content = createLazyComponent(async () => {
  const [{ AgentRunScreen }, { agentTaskRuntime }, { loadWorkspaceEditReview }] = await Promise.all([
    import('@/presentation/features/agents/AgentRunScreen'), import('@/bootstrap/agentTaskRuntime'),
    import('@/bootstrap/workspaceEditReview'),
  ])
  return { default: ({ runId }: { runId: string }) => <AgentRunScreen runtime={agentTaskRuntime} runId={runId} loadWorkspaceEditReview={loadWorkspaceEditReview}
    onOpenDocument={(id) => router.push({ pathname: '/documents/edit', params: { id: encodeURIComponent(id) } })}
    onOpenConversation={(conversationId, messageId) => router.push({ pathname: '/chat/[id]', params: {
      id: encodeDynamicRouteParam(conversationId), ...(messageId ? { messageId: encodeURIComponent(messageId) } : {}), returnTo: 'tasks',
    } })}
    onFreshRun={(conversationId) => router.push({ pathname: '/agent', params: { conversationId: encodeURIComponent(conversationId) } })}
    onOpenRun={(id) => router.push({ pathname: '/agent/run/[runId]', params: { runId: encodeDynamicRouteParam(id) } })} /> }
})
/** Stable notification target. Navigation is deliberately not an approval/resume action. */
export default function AgentRunRoute() {
  const { t } = useTranslation(); const params = useLocalSearchParams<{ runId?: string }>()
  return <ThemeDetailFrame kind="agents" title={t('agentTasks.title')} onBack={() => router.canGoBack() ? router.back() : router.replace('/agent')} backLabel={t('common.back')}>
    <Content runId={typeof params.runId === 'string' ? params.runId : ''} />
  </ThemeDetailFrame>
}

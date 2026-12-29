import { useCallback, useRef, useState, type RefObject } from 'react'
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useTranslation } from 'react-i18next'
import type { View } from 'react-native'
import { createLazyComponent } from '@/utils/lazyLoad'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { encodeDynamicRouteParam } from '@/presentation/app-shell/routeParams'
import type { AgentTaskSource } from '@/presentation/features/agents/AgentTasksScreen'

const DocumentPicker = createLazyComponent(async () => ({ default: (await import('@/components/chat/SavedDocumentPicker')).SavedDocumentPicker }))

const Content = createLazyComponent(async () => {
  const [{ AgentTasksScreen }, { agentTaskRuntime }, { AgentTaskSourcePicker }, { conversationPersistence }, { agentTaskScheduling }] = await Promise.all([
    import('@/presentation/features/agents/AgentTasksScreen'), import('@/bootstrap/agentTaskRuntime'),
    import('@/presentation/features/agents/AgentTaskSourcePicker'), import('@/bootstrap/conversationPersistence'),
    import('@/bootstrap/agentTaskScheduling'),
  ])
  const taskCommands = { ...agentTaskRuntime, start: agentTaskScheduling.startTask }
  return { default: function AgentTasksContent({ conversationId, titleRef }: { conversationId?: string; titleRef: RefObject<View | null> }) {
    const [choosingSource, setChoosingSource] = useState(false)
    const [source, setSource] = useState<{ id: string; value: AgentTaskSource }>()
    const [retry, setRetry] = useState(0)
    useFocusEffect(useCallback(() => {
      if (!conversationId) return () => setChoosingSource(false)
      let active = true
      setSource({ id: conversationId, value: { phase: 'loading' } })
      void conversationPersistence.loadRecord(conversationId).then(record => {
        if (active) setSource({ id: conversationId, value: record ? { phase: 'ready', title: record.title } : { phase: 'missing' } })
      }).catch(() => { if (active) setSource({ id: conversationId, value: { phase: 'failed' } }) })
      return () => { active = false }
    }, [conversationId, retry]))
    const sourceState = conversationId ? source?.id === conversationId ? source?.value : { phase: 'loading' as const } : undefined
    return <>
      <AgentTasksScreen runtime={taskCommands} scheduling={agentTaskScheduling} conversationId={conversationId} pageHeadingRef={titleRef} DocumentPicker={DocumentPicker}
        source={sourceState} onRetrySource={() => setRetry(value => value + 1)}
        onNewTask={!conversationId ? () => setChoosingSource(true) : undefined}
        onOpenConversation={conversationId ? () => router.push({ pathname: '/chat/[id]', params: { id: encodeDynamicRouteParam(conversationId), returnTo: 'tasks' } }) : undefined}
        onOpenDesktop={!conversationId ? () => router.push('/desktop-agent') : undefined}
        onOpenRun={runId => router.push({ pathname: '/agent/run/[runId]', params: { runId: encodeDynamicRouteParam(runId) } })}
        onOpenScheduleSource={id => router.push({ pathname: '/agent', params: { conversationId: encodeURIComponent(id) } })}
        onManageAgents={() => router.push('/settings/agents')} />
      {!conversationId && choosingSource ? <AgentTaskSourcePicker repository={conversationPersistence}
        onClose={() => setChoosingSource(false)}
        onSelect={id => { setChoosingSource(false); router.push({ pathname: '/agent', params: { conversationId: encodeURIComponent(id) } }) }}
        onOpenChat={() => { setChoosingSource(false); router.push('/') }} /> : null}
    </>
  } }
})
export default function AgentTasksRoute() {
  const { t } = useTranslation(); const params = useLocalSearchParams<{ conversationId?: string }>()
  const titleRef = useRef<View>(null)
  const conversationId = typeof params.conversationId === 'string' && params.conversationId ? params.conversationId : undefined
  return <ThemeDetailFrame kind="agents" title={t('agentTasks.title')} titleRef={titleRef} navigationMode={conversationId ? 'detail' : 'workspace'}
    onBack={() => router.canGoBack() ? router.back() : router.replace(conversationId ? '/agent' : '/')} backLabel={t('common.back')}>
    <Content conversationId={conversationId} titleRef={titleRef} />
  </ThemeDetailFrame>
}

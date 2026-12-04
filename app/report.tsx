import { useEffect, useState } from 'react'
import { router, useLocalSearchParams } from 'expo-router'
import { contentReporting } from '@/bootstrap/contentReporting'
import { conversationPersistence } from '@/bootstrap/conversationPersistence'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { ContentReportScreen } from '@/presentation/features/conversations/ContentReportScreen'
import { sanitizeInternalChatOutputText } from '@/services/chatInternalOutputGuard'
import { useChatStore } from '@/store/chatStore'

export default function ReportRoute() {
  const { conversationId, messageId } = useLocalSearchParams<{ conversationId?: string; messageId?: string }>()
  return <ReportSource key={JSON.stringify([conversationId, messageId])} conversationId={conversationId} messageId={messageId} />
}

function ReportSource({ conversationId, messageId }: { conversationId?: string; messageId?: string }) {
  const [source, setSource] = useState<string | null>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setSource(undefined)
    setLoadFailed(false)
    void (async () => {
      if (typeof conversationId !== 'string' || typeof messageId !== 'string') { if (active) setSource(null); return }
      const cached = useChatStore.getState().conversations.find(item => item.id === conversationId)
      // Cached conversations contain every message. A missing message may have
      // just been deleted; do not resurrect it from an older persistence snapshot.
      const conversation = cached ?? await conversationPersistence.loadRecord(conversationId)
      const message = conversation?.messages.find(item => item.id === messageId)
      if (!active) return
      const visible = message?.role === 'assistant' && !['sending', 'streaming'].includes(message.status)
        ? sanitizeInternalChatOutputText(message.responseText ?? message.content) : ''
      setSource(visible.trim() ? visible : null)
    })().catch(() => { if (active) { setSource(null); setLoadFailed(true) } })
    return () => { active = false }
  }, [conversationId, messageId, attempt])
  return <ContentReportScreen source={source} reporting={contentReporting}
    loadFailed={loadFailed} onRetry={() => setAttempt(value => value + 1)}
    onClose={() => {
      if (router.canGoBack()) { router.back(); return }
      if (typeof conversationId === 'string' && conversationId && typeof messageId === 'string' && messageId) {
        router.replace({ pathname: '/chat/[id]', params: {
          id: encodeConversationRouteParam(conversationId), messageId: encodeURIComponent(messageId),
        } })
      } else router.replace('/')
    }} />
}

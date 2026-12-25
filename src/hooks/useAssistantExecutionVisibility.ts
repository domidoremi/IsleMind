import { useEffect } from 'react'
import { AppState, Platform, type AppStateStatus } from 'react-native'
import { assistantExecutionHost } from '@/bootstrap/assistantExecutionHostRuntime'
import { st } from '@/i18n/service'
import {
  getConversationStoreRestoreRevision,
  isConversationStoreRevisionCurrent,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { getActiveStream, listActiveStreamConversationIds } from '@/services/chatStreamLifecycle'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'

function checkpointActiveReplies(): void {
  const revision = getConversationStoreRestoreRevision()
  for (const conversationId of listActiveStreamConversationIds()) {
    if (!isConversationStoreRevisionCurrent(revision)) return
    const stream = getActiveStream(conversationId)
    if (!stream || stream.controller.signal.aborted) continue
    try {
      // Drain the provider projection before the host can pause its owner.
      stream.flush?.()
      if (stream !== getActiveStream(conversationId) || stream.controller.signal.aborted
        || !isConversationStoreRevisionCurrent(revision)) continue
      useChatStreamingStore.getState().checkpointStreamingText(conversationId, stream.messageId)
    } catch {
      useChatStore.getState().setError(st('storage.sqliteSyncFailed', { message: st('error.unknownError') }))
    }
  }
}

export function useAssistantExecutionVisibility(ready: boolean): void {
  useEffect(() => {
    if (!ready || Platform.OS !== 'android') return
    let disposed = false
    const onChange = (state: AppStateStatus | null) => {
      if (disposed) return
      try {
        if (state === 'inactive' || state === 'background') checkpointActiveReplies()
      } finally {
        assistantExecutionHost.setVisible(state === 'active')
      }
    }
    assistantExecutionHost.start()
    onChange(AppState.currentState)
    const listener = AppState.addEventListener('change', onChange)
    return () => {
      disposed = true
      listener.remove()
      assistantExecutionHost.stop()
    }
  }, [ready])
}

import { st } from '@/i18n/service'
import { useChatStore } from '@/store/chatStore'
import { logStorageOperationFailure } from '@/services/runtimeHealthLog'

/** Use existing local feedback; no notification or external message is sent. */
export function reportAgentTaskScheduleFailure(error: unknown): void {
  useChatStore.getState().setError(st('agentTasks.failed'))
  void logStorageOperationFailure({ operation: 'load', detail: 'agentTaskScheduling', error })
    .catch(() => undefined) // Diagnostics cannot replace the scheduling failure.
}

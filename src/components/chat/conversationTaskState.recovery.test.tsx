import { act, renderHook } from '@testing-library/react-native'
import { useConversationTaskStatus } from './conversationTaskState'
import {
  CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS,
  bindConversationTaskActivityCancellation,
  clearConversationTaskActivitiesForTest,
  startConversationTaskActivity,
} from '@/modules/tasks'
import type { Conversation } from '@/types/chatContracts'

const conversation: Conversation = {
  id: 'conversation', title: 'Tasks', providerId: 'fixture', model: 'fixture', systemPrompt: '',
  temperature: 0, maxTokens: 128, createdAt: 1, updatedAt: 1, messages: [],
}

beforeEach(() => {
  jest.useFakeTimers({ now: 1000 })
})

afterEach(() => {
  clearConversationTaskActivitiesForTest()
  jest.useRealTimers()
})

async function tick(milliseconds: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(milliseconds)
  })
}

it('refreshes a retained conversation when an unupdated task passes the stale boundary', async () => {
  startConversationTaskActivity({
    kind: 'chat-workflow',
    conversationId: conversation.id,
    messageId: 'message',
  })
  const view = await renderHook(() => useConversationTaskStatus({ conversation }))
  expect(view.result.current.activeConversationTasks).toHaveLength(1)

  await tick(CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS)
  expect(view.result.current.activeConversationTasks).toHaveLength(1)

  await tick(1)

  expect(view.result.current.activeConversationTasks).toEqual([])
  expect(view.result.current.primaryConversationTask).toBeUndefined()
  expect(view.result.current.conversationTasks).toMatchObject([
    { status: 'failed', metadata: { reason: 'stale_task_expired' } },
  ])
})

it('expires queued work behind a live run, then drops the abandoned run on release', async () => {
  const identity = { conversationId: conversation.id, messageId: 'live' }
  const live = startConversationTaskActivity({ ...identity, kind: 'chat-workflow' })
  const release = bindConversationTaskActivityCancellation({
    ...identity, assistantRunId: 'run', requestCancellation: async () => 'cancelled',
  })
  await tick(100)
  const queued = startConversationTaskActivity({
    conversationId: conversation.id, messageId: 'queued', status: 'queued', kind: 'chat-workflow',
  })
  const view = await renderHook(() => useConversationTaskStatus({ conversation }))
  expect(view.result.current.primaryConversationTask).toBe(queued)

  await tick(CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1 - 100)
  expect(view.result.current.activeConversationTasks).toEqual([queued, live])
  await tick(100)
  expect(view.result.current.activeConversationTasks).toEqual([live])
  expect(view.result.current.primaryConversationTask).toBe(live)

  release()
  await tick(0)
  expect(view.result.current.activeConversationTasks).toEqual([])
})

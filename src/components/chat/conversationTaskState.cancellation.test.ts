import { cancelConversationTask } from './conversationTaskState'
import {
  bindConversationTaskActivityCancellation,
  clearConversationTaskActivitiesForTest,
  listConversationTaskActivities,
  pauseConversationTaskActivityForMessage,
  requestConversationTaskActivityCancellation,
  resumeConversationTaskActivityForMessage,
  startConversationTaskActivity,
  subscribeConversationTaskActivities,
} from '@/modules/tasks/application/conversationTaskActivityRuntime'
import type { Conversation } from '@/types/chatContracts'

jest.mock('@/modules/tasks', () => ({
  ...jest.requireActual('@/modules/tasks/application/conversationTaskActivityRuntime'),
  ...jest.requireActual('@/modules/tasks/application/conversationTaskStatusProjection'),
}))

const identity = { conversationId: 'conversation', messageId: 'reply' }
const conversation: Conversation = {
  id: identity.conversationId, title: 'Tasks', providerId: 'fixture', model: 'fixture',
  systemPrompt: '', temperature: 0, maxTokens: 128, createdAt: 1, updatedAt: 1,
  messages: [{ id: identity.messageId, role: 'assistant', content: '', status: 'done', timestamp: 1 }],
}

beforeEach(() => clearConversationTaskActivitiesForTest())
afterEach(() => clearConversationTaskActivitiesForTest())

it.each([
  ['cancelled', 'rebound'], ['unavailable', 'rebound'],
  ['cancelled', 'resumed'], ['unavailable', 'resumed'],
  ['failed', 'rebound'], ['failed', 'resumed'],
] as const)('does not apply a late %s cancellation after the same activity is %s', async (status, transition) => {
  const task = startConversationTaskActivity({ ...identity, kind: 'chat-workflow' }, 1000)
  const pending = Promise.withResolvers<typeof status>()
  const oldCancellation = jest.fn(() => pending.promise)
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'same-run', requestCancellation: oldCancellation })
  const stopStreaming = jest.fn()
  const stopping = cancelConversationTask({ conversation, task, stopStreaming })
  await Promise.resolve()
  expect(oldCancellation).toHaveBeenCalledTimes(1)

  if (transition === 'resumed') {
    pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1100)
    resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1200)
  }
  const newCancellation = jest.fn(async () => 'cancelled' as const)
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'same-run', requestCancellation: newCancellation })
  const onActivity = jest.fn()
  subscribeConversationTaskActivities(onActivity)
  pending.resolve(status)
  await expect(stopping).resolves.toBe(status === 'cancelled' ? 'durable-cancelled' : 'superseded')

  expect(listConversationTaskActivities(1300)).toEqual([expect.objectContaining({ id: task.id, status: 'running' })])
  expect(onActivity).not.toHaveBeenCalled()
  expect(stopStreaming).not.toHaveBeenCalled()
  expect(newCancellation).not.toHaveBeenCalled()
  await expect(requestConversationTaskActivityCancellation({ activityId: task.id, ...identity }))
    .resolves.toMatchObject({ status: 'cancelled', assistantRunId: 'same-run' })
  expect(newCancellation).toHaveBeenCalledTimes(1)
})

it('preserves an activity bound after an unowned cancellation was requested', async () => {
  const task = startConversationTaskActivity({ ...identity, kind: 'chat-workflow' }, 1000)
  const stopping = cancelConversationTask({ conversation, task, stopStreaming: jest.fn() })
  const newCancellation = jest.fn(async () => 'cancelled' as const)
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'new-run', requestCancellation: newCancellation })
  await expect(stopping).resolves.toBe('superseded')

  expect(listConversationTaskActivities(1100)[0]).toMatchObject({ id: task.id, status: 'running' })
  await expect(requestConversationTaskActivityCancellation({ activityId: task.id, ...identity }))
    .resolves.toMatchObject({ status: 'cancelled', assistantRunId: 'new-run' })
  expect(newCancellation).toHaveBeenCalledTimes(1)
})

it('remembers a replacement owner even if it releases before the old result arrives', async () => {
  const task = startConversationTaskActivity({ ...identity, kind: 'chat-workflow' }, 1000)
  const pending = Promise.withResolvers<'cancelled'>()
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'old-run', requestCancellation: () => pending.promise })
  const stopping = cancelConversationTask({ conversation, task, stopStreaming: jest.fn() })
  await Promise.resolve()
  const releaseNew = bindConversationTaskActivityCancellation({
    ...identity, assistantRunId: 'new-run', requestCancellation: async () => 'cancelled',
  })
  releaseNew()
  pending.resolve('cancelled')
  await stopping

  expect(listConversationTaskActivities(1100)[0]).toMatchObject({ id: task.id, status: 'running' })
})

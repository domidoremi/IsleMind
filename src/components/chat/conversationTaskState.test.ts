import { cancelConversationTask } from './conversationTaskState'
import {
  finishConversationTaskActivity,
  requestConversationTaskActivityCancellation,
  type ConversationTaskActivityRecord,
} from '@/modules/tasks'
import { clearActiveStream, getActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
import type { Conversation } from '@/types/chatContracts'

jest.mock('@/modules/tasks', () => ({
  finishConversationTaskActivity: jest.fn(),
  requestConversationTaskActivityCancellation: jest.fn(),
}))

const task = {
  id: 'old-task', kind: 'chat-workflow', status: 'running',
  conversationId: 'conversation', messageId: 'old-reply', createdAt: 1, updatedAt: 1,
} satisfies ConversationTaskActivityRecord
const conversation: Conversation = {
  id: 'conversation', title: 'Tasks', providerId: 'fixture', model: 'fixture',
  systemPrompt: '', temperature: 0, maxTokens: 128, createdAt: 1, updatedAt: 1,
  messages: [{ id: 'old-reply', role: 'assistant', content: '', status: 'streaming', timestamp: 1 }],
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(requestConversationTaskActivityCancellation).mockResolvedValue({
    status: 'cancelled', activityId: task.id, assistantRunId: 'old-run',
  })
})

afterEach(() => clearActiveStream(conversation.id))

it('cancels the exact old task without stopping another message that now owns streaming', async () => {
  const newer = { controller: new AbortController(), messageId: 'new-reply' }
  setActiveStream(conversation.id, newer)
  const stopStreaming = jest.fn(async () => { newer.controller.abort() })
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe('durable-cancelled')
  expect(stopStreaming).not.toHaveBeenCalled()
  expect(newer.controller.signal.aborted).toBe(false)
  expect(getActiveStream(conversation.id)).toBe(newer)
  expect(requestConversationTaskActivityCancellation).toHaveBeenCalledWith({
    activityId: task.id, conversationId: task.conversationId, messageId: task.messageId,
  })
  expect(finishConversationTaskActivity).toHaveBeenCalledWith(task.id, 'cancelled', { metadata: { reason: 'user_stopped' } })
})

it.each(['owned', 'absent'] as const)('preserves live or recovered message Stop when its stream is %s', async owner => {
  if (owner === 'owned') setActiveStream(conversation.id, { controller: new AbortController(), messageId: task.messageId })
  const stopStreaming = jest.fn(async () => undefined)
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe('stream-stopped')
  expect(stopStreaming).toHaveBeenCalledWith(conversation.id)
  expect(requestConversationTaskActivityCancellation).not.toHaveBeenCalled()
  expect(finishConversationTaskActivity).not.toHaveBeenCalled()
})

it.each(['failed', 'unavailable'] as const)('preserves the new stream when old activity cancellation is %s', async status => {
  const newer = { controller: new AbortController(), messageId: 'new-reply' }
  setActiveStream(conversation.id, newer)
  jest.mocked(requestConversationTaskActivityCancellation).mockResolvedValueOnce({ status, activityId: task.id })
  const stopStreaming = jest.fn(async () => { newer.controller.abort() })
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe(
    status === 'failed' ? 'failed' : 'observational-cancelled',
  )
  expect(stopStreaming).not.toHaveBeenCalled()
  expect(newer.controller.signal.aborted).toBe(false)
  expect(getActiveStream(conversation.id)).toBe(newer)
  if (status === 'failed') expect(finishConversationTaskActivity).not.toHaveBeenCalled()
  else expect(finishConversationTaskActivity).toHaveBeenCalledWith(task.id, 'cancelled', { metadata: { reason: 'user_stopped' } })
})

it('does not mark a task cancelled when its matching message Stop fails', async () => {
  setActiveStream(conversation.id, { controller: new AbortController(), messageId: task.messageId })
  const stopStreaming = jest.fn(async () => false)
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe('failed')
  expect(requestConversationTaskActivityCancellation).not.toHaveBeenCalled()
  expect(finishConversationTaskActivity).not.toHaveBeenCalled()
})

it.each(['done', 'error', 'cancelled'] as const)('uses the exact activity for a task whose message is %s', async status => {
  const stopStreaming = jest.fn(async () => undefined)
  await expect(cancelConversationTask({
    conversation: { ...conversation, messages: [{ ...conversation.messages[0], status }] }, task, stopStreaming,
  })).resolves.toBe('durable-cancelled')
  expect(stopStreaming).not.toHaveBeenCalled()
  expect(requestConversationTaskActivityCancellation).toHaveBeenCalledTimes(1)
})

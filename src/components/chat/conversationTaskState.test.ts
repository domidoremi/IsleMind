import { cancelConversationTask } from './conversationTaskState'
import {
  cancelConversationTaskActivity,
  type ConversationTaskActivityRecord,
} from '@/modules/tasks'
import { clearActiveStream, getActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
import type { Conversation } from '@/types/chatContracts'

jest.mock('@/modules/tasks', () => ({
  cancelConversationTaskActivity: jest.fn(),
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
  jest.mocked(cancelConversationTaskActivity).mockResolvedValue('durable-cancelled')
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
  expect(cancelConversationTaskActivity).toHaveBeenCalledWith({
    activityId: task.id, conversationId: task.conversationId, messageId: task.messageId,
  })
})

it.each(['owned', 'absent'] as const)('preserves live or recovered message Stop when its stream is %s', async owner => {
  if (owner === 'owned') setActiveStream(conversation.id, { controller: new AbortController(), messageId: task.messageId })
  const stopStreaming = jest.fn(async () => undefined)
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe('stream-stopped')
  expect(stopStreaming).toHaveBeenCalledWith(conversation.id)
  expect(cancelConversationTaskActivity).not.toHaveBeenCalled()
})

it.each(['failed', 'observational-cancelled', 'superseded'] as const)('preserves the new stream when old activity cancellation is %s', async outcome => {
  const newer = { controller: new AbortController(), messageId: 'new-reply' }
  setActiveStream(conversation.id, newer)
  jest.mocked(cancelConversationTaskActivity).mockResolvedValueOnce(outcome)
  const stopStreaming = jest.fn(async () => { newer.controller.abort() })
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe(outcome)
  expect(stopStreaming).not.toHaveBeenCalled()
  expect(newer.controller.signal.aborted).toBe(false)
  expect(getActiveStream(conversation.id)).toBe(newer)
})

it('does not mark a task cancelled when its matching message Stop fails', async () => {
  setActiveStream(conversation.id, { controller: new AbortController(), messageId: task.messageId })
  const stopStreaming = jest.fn(async () => false)
  await expect(cancelConversationTask({ conversation, task, stopStreaming })).resolves.toBe('failed')
  expect(cancelConversationTaskActivity).not.toHaveBeenCalled()
})

it.each(['done', 'error', 'cancelled'] as const)('uses the exact activity for a task whose message is %s', async status => {
  const stopStreaming = jest.fn(async () => undefined)
  await expect(cancelConversationTask({
    conversation: { ...conversation, messages: [{ ...conversation.messages[0], status }] }, task, stopStreaming,
  })).resolves.toBe('durable-cancelled')
  expect(stopStreaming).not.toHaveBeenCalled()
  expect(cancelConversationTaskActivity).toHaveBeenCalledTimes(1)
})

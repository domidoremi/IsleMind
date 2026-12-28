import type { Conversation, Message } from '@/types/chatContracts'
import { stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { setActiveStream } from '@/services/chatStreamLifecycle'
import { startConversationTaskActivity } from '@/modules/tasks'
import { conversationAssistantReplySessionRuntime } from './conversationAssistantReplySessionRuntime'

jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({ stopConversationMessage: jest.fn() }))
jest.mock('@/services/chatStreamLifecycle', () => ({ setActiveStream: jest.fn() }))
jest.mock('@/modules/tasks', () => ({ startConversationTaskActivity: jest.fn() }))
jest.mock('@/bootstrap/conversationAssistantMessageProjection', () => ({ projectConversationAssistantFailure: jest.fn() }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => mockChat } }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: () => ({ setStreaming: jest.fn() }) } }))

const question: Message = { id: 'question', role: 'user', content: 'Current request', timestamp: 1, status: 'done' }
const mockChat = {
  conversations: [] as Conversation[],
  addMessage: jest.fn(async (_id: string, message: Message): Promise<void> => { mockChat.conversations[0].messages.push({ ...message }) }),
  removeMessage: jest.fn((_id: string, id: string): void => {
    mockChat.conversations[0].messages = mockChat.conversations[0].messages.filter(item => item.id !== id)
  }),
}

beforeEach(() => {
  jest.clearAllMocks()
  mockChat.conversations = [{ id: 'chat', messages: [question] } as Conversation]
})

it.each(['removed', 'replaced', 'superseded'])('does not append a reply for a %s question while stopping the old response', async change => {
  const stopping = Promise.withResolvers<void>()
  jest.mocked(stopConversationMessage).mockReturnValueOnce(stopping.promise)
  const pending = conversationAssistantReplySessionRuntime.start({ conversationId: 'chat' })
  const replacement = { ...question, content: 'Another topic' }
  mockChat.conversations[0].messages = change === 'removed' ? [] : change === 'replaced'
    ? [replacement] : [question, { ...replacement, id: 'next' }]
  stopping.resolve()
  await expect(pending).rejects.toThrow('conversation_answer_target_changed')
  expect(mockChat.addMessage).not.toHaveBeenCalled()
  expect(startConversationTaskActivity).not.toHaveBeenCalled()
  expect(setActiveStream).not.toHaveBeenCalled()
})

function holdAppend() {
  const started = Promise.withResolvers<void>(), appended = Promise.withResolvers<void>()
  mockChat.addMessage.mockImplementationOnce(async (_id, message) => {
    mockChat.conversations[0].messages.push({ ...message })
    started.resolve()
    await appended.promise
  })
  const pending = conversationAssistantReplySessionRuntime.start({ conversationId: 'chat' })
  return { pending, started: started.promise, finish: appended.resolve }
}

it('retires only the unstarted placeholder when a newer turn arrives during append', async () => {
  const append = holdAppend()
  await append.started
  const next = { ...question, id: 'next' }
  mockChat.conversations[0].messages.push(next)
  append.finish()
  await expect(append.pending).rejects.toThrow('conversation_answer_target_changed')
  expect(mockChat.conversations[0].messages).toEqual([question, next])
  expect(startConversationTaskActivity).not.toHaveBeenCalled()
  expect(setActiveStream).not.toHaveBeenCalled()
})

it.each(['replaced', 'cancelled', 'restored'])('never starts or withdraws a %s placeholder with the same ID', async change => {
  const append = holdAppend()
  await append.started
  const messages = mockChat.conversations[0].messages
  const replacement = { ...messages[1], content: 'Retained reply' }
  if (change === 'restored') {
    await withConversationStoreRestore(async () => { messages.splice(0, 2, { ...question }, replacement) })
  } else {
    if (change === 'cancelled') replacement.status = 'cancelled'
    messages[1] = replacement
  }
  append.finish()
  if (change === 'restored') await expect(append.pending).rejects.toThrow('conversation_restore_write_blocked')
  else await expect(append.pending).resolves.toMatchObject({ kind: 'missing' })
  expect(mockChat.removeMessage).not.toHaveBeenCalled()
  expect(mockChat.conversations[0].messages[1]).toBe(replacement)
  expect(startConversationTaskActivity).not.toHaveBeenCalled()
  expect(setActiveStream).not.toHaveBeenCalled()
})

it('still starts after earlier history changes without replacing the current request', async () => {
  const current = mockChat.conversations[0]
  current.messages.unshift({ ...question, id: 'older' })
  const pending = conversationAssistantReplySessionRuntime.start({ conversationId: 'chat' })
  mockChat.conversations[0] = { ...current, title: 'Renamed', messages: [question] }
  await expect(pending).resolves.toMatchObject({ kind: 'ready', conversation: { title: 'Renamed' } })
  expect(setActiveStream).toHaveBeenCalledTimes(1)
})

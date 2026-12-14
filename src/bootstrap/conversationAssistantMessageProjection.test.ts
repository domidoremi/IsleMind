import { projectConversationAssistantFailure } from './conversationAssistantMessageProjection'
import { getActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'

let mockCurrentId: string | null
const mockUpdateMessage = jest.fn()
const mockSetError = jest.fn()
const mockClearStreaming = jest.fn()
const mockFinishTask = jest.fn()

jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({
  currentId: mockCurrentId,
  conversations: [{ id: 'original', messages: [{ id: 'answer', role: 'assistant', status: 'streaming', content: 'partial' }] }],
  updateMessage: mockUpdateMessage,
  setError: mockSetError,
}) } }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: () => ({
  commitStreamingText: jest.fn(), commitStreamingTraces: jest.fn(), clearStreaming: mockClearStreaming,
}) } }))
jest.mock('@/modules/tasks', () => ({
  finishConversationTaskActivityForMessage: (...args: unknown[]) => mockFinishTask(...args),
}))

it.each(['original', 'other', null])('keeps failed replies in their conversation with %s selected', currentId => {
  jest.clearAllMocks()
  mockCurrentId = currentId
  setActiveStream('original', { controller: new AbortController(), messageId: 'answer' })

  projectConversationAssistantFailure({ conversationId: 'original', assistantMessageId: 'answer', content: 'Request failed' })

  expect(mockUpdateMessage).toHaveBeenCalledWith('original', 'answer', expect.objectContaining({
    status: 'error', content: 'partial', errorHasPartialResponse: true,
  }))
  expect(mockFinishTask).toHaveBeenCalledWith('original', 'answer', 'failed', expect.objectContaining({ error: 'Request failed' }))
  expect(mockClearStreaming).toHaveBeenCalledWith('original', 'answer')
  expect(getActiveStream('original')).toBeUndefined()
  if (currentId === 'original') expect(mockSetError).toHaveBeenCalledWith('Request failed')
  else expect(mockSetError).not.toHaveBeenCalled()
})

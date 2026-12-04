import { AssistantToolRemoteCompactRequiredError } from '@/modules/assistant-runtime'
import type { Message } from '@/types/chatContracts'
import { conversationAssistantStreamFailureRuntime } from './conversationAssistantStreamFailureRuntime'

const mockUpdateMessage = jest.fn()
const mockFinishTask = jest.fn()
const mockRecordTrace = jest.fn()
const mockReportError = jest.fn()
let mockMessage: Message

jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({
  conversations: [{ id: 'fixture', messages: [mockMessage] }],
  updateMessage: mockUpdateMessage, upsertMessageTrace: mockRecordTrace, setError: mockReportError,
}) } }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: () => ({
  activeStreams: new Map(), commitStreamingText: jest.fn(), commitStreamingTraces: jest.fn(), clearStreaming: jest.fn(),
}) } }))
jest.mock('@/services/chatStreamLifecycle', () => ({ getActiveStream: () => undefined }))
jest.mock('@/modules/tasks', () => ({ finishConversationTaskActivityForMessage: (...args: unknown[]) => mockFinishTask(...args) }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

beforeEach(() => {
  jest.clearAllMocks()
  mockMessage = { id: 'response', role: 'assistant', status: 'streaming', content: '', timestamp: 1, startedAt: 1 }
})

it('persists only actionable guidance when required compaction blocks tagged tool continuation', () => {
  const privateResponse = '<islemind_mcp_call>{"arguments":{"path":"private fixture"}}</islemind_mcp_call>'
  const usage = { source: 'provider' as const, inputTokens: 41, outputTokens: 9 }
  mockMessage = { ...mockMessage, content: privateResponse, responseText: privateResponse, usage }
  const guidance = 'Tool continuation requires Auto or Off for remote compaction.'
  const result = conversationAssistantStreamFailureRuntime.projectCompletionFailure({
    conversationId: 'fixture', assistantMessageId: mockMessage.id, providerId: 'provider',
    error: new AssistantToolRemoteCompactRequiredError(guidance),
  })

  expect(result).toMatchObject({ kind: 'projected_failure', message: guidance })
  expect(mockUpdateMessage).toHaveBeenCalledWith('fixture', mockMessage.id, expect.objectContaining({
    status: 'error', errorHasPartialResponse: false,
    content: `chatRunner.error.sendFailed\n(${guidance})`, responseText: `chatRunner.error.sendFailed\n(${guidance})`,
    usage, usageAccounting: 'provider-attempts',
  }))
  expect(mockRecordTrace).toHaveBeenCalledWith('fixture', mockMessage.id, expect.objectContaining({
    status: 'error', content: expect.stringContaining(guidance),
  }))
  expect(mockFinishTask).toHaveBeenCalledWith('fixture', mockMessage.id, 'failed',
    expect.objectContaining({ error: expect.stringContaining(guidance) }))
  expect(JSON.stringify([mockUpdateMessage.mock.calls, mockRecordTrace.mock.calls, mockReportError.mock.calls]))
    .not.toContain('private fixture')
})

it('keeps a visible partial answer on ordinary completion failure', () => {
  mockMessage = { ...mockMessage, content: 'Partial answer' }
  conversationAssistantStreamFailureRuntime.projectCompletionFailure({
    conversationId: 'fixture', assistantMessageId: mockMessage.id, error: new Error('Connection lost'),
  })

  expect(mockUpdateMessage).toHaveBeenCalledWith('fixture', mockMessage.id, expect.objectContaining({
    status: 'error', content: 'Partial answer', errorHasPartialResponse: true,
  }))
})

import { act, render } from '@testing-library/react-native'
import { router } from 'expo-router'
import ReportRoute from '../../../../app/report'
import { ContentReportScreen } from '@/presentation/features/conversations/ContentReportScreen'
import { conversationPersistence } from '@/bootstrap/conversationPersistence'
import type { Message } from '@/types/chatContracts'

let mockParams = { conversationId: 'synthetic-chat', messageId: 'synthetic-answer' }
let mockCanGoBack = true
let mockConversations: { id: string; messages: Message[] }[] = []
jest.mock('expo-router', () => ({ useLocalSearchParams: () => mockParams, router: { canGoBack: () => mockCanGoBack, back: jest.fn(), replace: jest.fn() } }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({ conversations: mockConversations }) } }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: { loadRecord: jest.fn() } }))
jest.mock('@/bootstrap/contentReporting', () => ({ contentReporting: { configuration: null } }))
jest.mock('@/presentation/features/conversations/ContentReportScreen', () => ({ ContentReportScreen: jest.fn(() => null) }))
jest.mock('@/i18n/service', () => ({ st: (_key: string, _values: unknown, fallback: string) => fallback }))

const message: Message = { id: mockParams.messageId, role: 'assistant', status: 'done', timestamp: 1,
  content: 'Fallback must not be sent', responseText: '<think>private reasoning</think>Visible synthetic answer',
  reasoning: [{ id: 'trace', type: 'tool', title: 'Private tool activity', status: 'done', content: 'Never attach me' }] }
const lastSource = () => jest.mocked(ContentReportScreen).mock.calls.at(-1)![0].source
beforeEach(() => {
  jest.clearAllMocks(); mockCanGoBack = true
  mockParams = { conversationId: 'synthetic-chat', messageId: 'synthetic-answer' }
  mockConversations = [{ id: mockParams.conversationId, messages: [message] }]
})

it('captures only the selected visible answer, not hidden reasoning, activity or earlier messages', async () => {
  mockConversations[0].messages.unshift({ ...message, id: 'another-answer', responseText: 'Other private answer' })
  await render(<ReportRoute />)
  expect(lastSource()).toBe('Visible synthetic answer')
  expect(conversationPersistence.loadRecord).not.toHaveBeenCalled()
})

it.each(['streaming', 'sending'] as const)('does not capture a %s answer', async status => {
  mockConversations[0].messages = [{ ...message, status }]
  await render(<ReportRoute />)
  expect(lastSource()).toBeNull()
})

it('reads only the addressed conversation when it is not already loaded', async () => {
  mockConversations = []
  jest.mocked(conversationPersistence.loadRecord).mockResolvedValue({ id: mockParams.conversationId, messages: [message] } as never)
  await render(<ReportRoute />)
  expect(conversationPersistence.loadRecord).toHaveBeenCalledWith(mockParams.conversationId)
  expect(lastSource()).toBe('Visible synthetic answer')
})

it('does not resurrect a removed message from persistence behind a complete live snapshot', async () => {
  mockConversations[0].messages = []
  await render(<ReportRoute />)
  expect(lastSource()).toBeNull()
  expect(conversationPersistence.loadRecord).not.toHaveBeenCalled()
})

it('distinguishes failed reads from missing replies and retries the same identity', async () => {
  mockConversations = []
  jest.mocked(conversationPersistence.loadRecord).mockRejectedValueOnce(Error('private storage details'))
    .mockResolvedValueOnce({ id: mockParams.conversationId, messages: [message] } as never)
  await render(<ReportRoute />)
  expect(jest.mocked(ContentReportScreen).mock.calls.at(-1)![0].loadFailed).toBe(true)
  await act(() => jest.mocked(ContentReportScreen).mock.calls.at(-1)![0].onRetry!())
  expect(lastSource()).toBe('Visible synthetic answer')
  expect(jest.mocked(ContentReportScreen).mock.calls.at(-1)![0].loadFailed).toBe(false)
})

it('ignores a late source from the previous route and returns a deep link to its exact message', async () => {
  mockConversations = []
  mockCanGoBack = false
  let resolve!: (value: unknown) => void
  jest.mocked(conversationPersistence.loadRecord).mockImplementationOnce(() => new Promise(settle => { resolve = settle as never }))
    .mockResolvedValueOnce({ id: 'second-chat', messages: [{ ...message, id: 'second-answer', responseText: 'Second answer' }] } as never)
  const screen = await render(<ReportRoute />)
  mockParams = { conversationId: 'second-chat', messageId: 'second-answer' }
  await screen.rerender(<ReportRoute />)
  await act(() => resolve({ id: 'synthetic-chat', messages: [message] }))
  expect(lastSource()).toBe('Second answer')
  await act(() => jest.mocked(ContentReportScreen).mock.calls.at(-1)![0].onClose())
  expect(router.replace).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'second-chat', messageId: 'second-answer' } })
})

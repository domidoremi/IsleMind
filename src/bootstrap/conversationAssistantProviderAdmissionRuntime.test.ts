import { conversationAssistantProviderAdmissionRuntime } from './conversationAssistantProviderAdmissionRuntime'
import type { Conversation } from '@/types/chatContracts'
import type { Settings } from '@/types/settingsContracts'

const mockAdmission = jest.fn()
const mockStop = jest.fn()
const mockFailure = jest.fn()
let mockController: AbortController | undefined
jest.mock('@/bootstrap/conversationProviderAdmissionRuntime', () => ({ conversationProviderAdmissionRuntime: { admitConversation: (...args: unknown[]) => mockAdmission(...args) } }))
jest.mock('@/bootstrap/conversationAssistantMessageProjection', () => ({ projectConversationAssistantFailure: (...args: unknown[]) => mockFailure(...args) }))
jest.mock('@/bootstrap/providerRuntimeDiagnostics', () => ({ createProviderCompatibilityTrace: jest.fn() }))
jest.mock('@/services/chatStreamLifecycle', () => ({ getActiveStream: () => mockController ? { controller: mockController, messageId: 'm' } : undefined }))
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({ stopConversationMessage: (...args: unknown[]) => mockStop(...args) }))
jest.mock('@/services/chatErrorUtils', () => ({ buildSetupGuide: () => 'setup' }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({
  conversations: [{ id: 'c', messages: [{ id: 'm', role: 'assistant', status: 'streaming' }] }],
}) } }))
jest.mock('@/modules/tasks', () => ({ finishConversationTaskActivityForMessage: jest.fn() }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: jest.fn() } }))

beforeEach(() => { jest.clearAllMocks(); mockController = new AbortController() })

it.each(['owned', 'superseded', 'already-stopped'] as const)('settles %s declined consent without an error or cancelling a newer turn', async state => {
  const signal = mockController!.signal
  if (state === 'superseded') mockController = new AbortController()
  if (state === 'already-stopped') mockController = undefined
  mockAdmission.mockResolvedValue({ kind: 'rejected', reason: 'confirmation_declined', code: 'unknown', providerId: 'p' })
  const outcome = await conversationAssistantProviderAdmissionRuntime.admit({ conversationId: 'c', assistantMessageId: 'm',
    conversation: { id: 'c', providerId: 'p', model: 'm' } as Conversation, providers: [], settings: {} as Settings, signal })
  expect(outcome).toEqual({ kind: 'cancelled' })
  expect(mockStop).toHaveBeenCalledTimes(state === 'owned' ? 1 : 0)
  if (state === 'owned') expect(mockStop).toHaveBeenCalledWith('c')
  expect(mockFailure).not.toHaveBeenCalled()
})

it.each(['superseded', 'stopped'] as const)('ignores a late refusal after the reply is %s', async change => {
  const controller = mockController!
  mockAdmission.mockImplementationOnce(async () => {
    if (change === 'stopped') controller.abort()
    mockController = change === 'stopped' ? undefined : new AbortController()
    return { kind: 'rejected', reason: 'offline', code: 'network_error', providerId: 'p' }
  })
  const outcome = await conversationAssistantProviderAdmissionRuntime.admit({ conversationId: 'c', assistantMessageId: 'm',
    conversation: { id: 'c', providerId: 'p', model: 'm' } as Conversation, providers: [], settings: {} as Settings, signal: controller.signal })
  expect(outcome).toEqual({ kind: 'cancelled' })
  expect(mockFailure).not.toHaveBeenCalled()
  expect(mockStop).not.toHaveBeenCalled()
})

it.each(['cancelled', 'exception'] as const)('ignores lookup result %s for a different reply on the same controller', async kind => {
  const controller = mockController!
  const failure = new Error('failed to choose model')
  if (kind === 'exception') mockAdmission.mockRejectedValueOnce(failure)
  else mockAdmission.mockResolvedValueOnce({ kind: 'cancelled' })
  const outcome = conversationAssistantProviderAdmissionRuntime.admit({ conversationId: 'c', assistantMessageId: 'old',
    conversation: { id: 'c', providerId: 'p', model: 'm' } as Conversation, providers: [], settings: {} as Settings, signal: controller.signal })
  if (kind === 'exception') await expect(outcome).rejects.toBe(failure)
  else await expect(outcome).resolves.toEqual({ kind: 'cancelled' })
  expect(mockFailure).not.toHaveBeenCalled()
  expect(mockStop).not.toHaveBeenCalled()
  expect(controller.signal.aborted).toBe(false)
})

it('keeps actual admission failures as failures with localized content', async () => {
  mockAdmission.mockResolvedValue({ kind: 'rejected', reason: 'policy_blocked', code: 'unknown', providerId: 'p', messageKey: 'modelStatus.policyBlocked' })
  await conversationAssistantProviderAdmissionRuntime.admit({ conversationId: 'c', assistantMessageId: 'm',
    conversation: { id: 'c', providerId: 'p', model: 'm' } as Conversation, providers: [], settings: {} as Settings, signal: mockController!.signal })
  expect(mockFailure).toHaveBeenCalledWith(expect.objectContaining({ content: 'modelStatus.policyBlocked' }))
  expect(mockStop).not.toHaveBeenCalled()
})

it.each([
  ['model_unavailable', 'chatRunner.userError.modelUnavailable'],
  ['missing_key', 'chatRunner.error.missingKey'],
  ['disabled_provider', 'chatRunner.error.providerDisabled'],
] as const)('preserves the %s code and copy in the terminal reply', async (code, content) => {
  mockAdmission.mockResolvedValue({ kind: 'rejected', reason: code, code, providerId: 'p' })
  const outcome = await conversationAssistantProviderAdmissionRuntime.admit({ conversationId: 'c', assistantMessageId: 'm',
    conversation: { id: 'c', providerId: 'p', model: 'm' } as Conversation, providers: [], settings: {} as Settings, signal: mockController!.signal })
  expect(outcome).toMatchObject({ kind: 'projected_failure', source: 'rejected' })
  expect(mockFailure).toHaveBeenCalledWith({ conversationId: 'c', assistantMessageId: 'm', content, errorCode: code, providerId: 'p' })
})

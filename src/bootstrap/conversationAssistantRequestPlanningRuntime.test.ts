import { createAssistantConversationRequestPlanningRuntime } from '@/modules/assistant-runtime'
import { providerRemoteCompactLifecycle } from '@/bootstrap/providerRemoteCompactLifecycle'
import './conversationAssistantRequestPlanningRuntime'

jest.mock('@/core', () => ({ resolveGenerationParameterSources: jest.fn() }))
jest.mock('@/modules/conversations', () => ({ projectConversationTextAttachments: jest.fn() }))
jest.mock('@/modules/assistant-runtime', () => ({
  createAssistantConversationRequestPlanningRuntime: jest.fn(() => ({ plan: jest.fn() })),
  planUnifiedConversationCapabilities: jest.fn(),
}))
jest.mock('@/modules/providers', () => ({
  resolveProviderContextManagement: jest.fn(() => ({
    strategy: 'native-openai-responses',
    capabilityKind: 'native-compaction',
    remoteClassification: 'remote-available',
  })),
}))
jest.mock('@/bootstrap/contextContributionRuntime', () => ({ buildChatContextRuntime: jest.fn() }))
jest.mock('@/bootstrap/contextPlanning', () => ({ planChatContext: jest.fn() }))
jest.mock('@/bootstrap/contextPacking', () => ({ packChatMessages: jest.fn() }))
jest.mock('@/bootstrap/conversationProviderNativeSearchAdmission', () => ({
  conversationProviderNativeSearchAdmission: { admit: jest.fn() },
}))
jest.mock('@/bootstrap/providerRequestPolicies', () => ({ usesOpenAIResponses: jest.fn() }))
jest.mock('@/bootstrap/providerRemoteCompactLifecycle', () => ({
  providerRemoteCompactLifecycle: {
    resolvePreviousState: jest.fn(),
    getCompactionGuardState: jest.fn(),
    recordApplicationCompactionResult: jest.fn(),
  },
}))
jest.mock('@/bootstrap/providerCompactUsage', () => ({ recordCompactUsage: jest.fn() }))
jest.mock('@/bootstrap/conversationAssistantMessageProjection', () => ({
  projectConversationAssistantFailure: jest.fn(),
}))
jest.mock('@/i18n/service', () => ({ st: jest.fn() }))
jest.mock('@/services/promptEngineering', () => ({ buildSystemPrompt: jest.fn() }))
jest.mock('@/services/chatTraceUtils', () => ({ completeTrace: jest.fn(), sanitizeTrace: jest.fn() }))
jest.mock('@/services/runtimeEvents', () => ({ emitRuntimeEvent: jest.fn() }))
jest.mock('@/services/conversationLock', () => ({ lockConversation: jest.fn() }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: jest.fn() } }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: jest.fn() } }))
jest.mock('./providerModelParameterRuntime', () => ({ resolveProviderModelParametersForDispatch: jest.fn() }))

const bootstrapCall = jest.mocked(createAssistantConversationRequestPlanningRuntime).mock.calls[0]
if (!bootstrapCall) throw new Error('Expected bootstrap to initialize the request planning runtime')
const planningDependencies = bootstrapCall[0]

describe('conversation request planning bootstrap', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    { state: 'active', preAborted: false },
    { state: 'pre-aborted', preAborted: true },
  ])('forwards the same $state signal to the compact-state lifecycle', async ({ preAborted }) => {
    const controller = new AbortController()
    if (preAborted) controller.abort()
    const input = {
      conversationId: 'conversation',
      providerId: 'provider',
      provider: { id: 'provider', type: 'openai' },
      model: 'model',
      settings: { language: 'en', remoteCompactMode: 'auto' },
      signal: controller.signal,
    }
    const previousState = { previousResponseId: 'previous-response' }
    const resolvePreviousState = jest.mocked(providerRemoteCompactLifecycle.resolvePreviousState)
    resolvePreviousState.mockResolvedValueOnce(previousState)

    await expect(planningDependencies.resolvePreviousCompactState(input)).resolves.toBe(previousState)

    expect(resolvePreviousState).toHaveBeenCalledTimes(1)
    expect(resolvePreviousState).toHaveBeenCalledWith({
      conversationId: input.conversationId,
      providerId: input.providerId,
      model: input.model,
      settings: input.settings,
      signal: controller.signal,
      strategy: 'native-openai-responses',
      capabilityKind: 'native-compaction',
      remoteClassification: 'remote-available',
    })
    expect(resolvePreviousState.mock.calls[0]?.[0].signal).toBe(controller.signal)
  })
})

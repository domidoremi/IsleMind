import { createPlainChatRuntime, resumeConversationModelOperation, resumePausedConversationRun } from './conversationRuntime'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import type { ProviderChatExecutionConstraint } from '@/modules/providers'

const mockCreateRun = jest.fn(), mockCreateAdapter = jest.fn(), mockContextPort = jest.fn()
const mockRetrieve = jest.fn(), mockModelSession = jest.fn(), mockPlan = jest.fn()
const mockResumePaused = jest.fn(), mockPrepareUserResume = jest.fn()
const mockResolveParameters = jest.fn()
const mockResolveDashScopeReservation = jest.fn()
const mockAttributeUsage = jest.fn(), mockStreamProvider = jest.fn(), mockResumeOperation = jest.fn()
jest.mock('@/platform/storage', () => ({
  ...jest.requireActual('@/platform/storage'),
  createExpoSqliteDatabaseProvider: () => ({}),
}))
jest.mock('@/modules/conversations', () => ({
  createSqliteConversationRepository: () => ({}),
  createConversationRunUseCase: (input: unknown) => { mockCreateRun(input); return { ...input as object, resumePausedRun: mockResumePaused, resumeModelOperation: mockResumeOperation } },
}))
jest.mock('@/modules/knowledge', () => ({
  appendProviderContext: (prompt: string) => prompt,
  createSqliteContextSnapshotRepository: () => ({}),
  createContextSnapshotAssembler: (input: unknown) => input,
  createKnowledgeContextRetriever: (input: unknown) => input,
  createConversationContextRetrievalPort: (input: unknown) => { mockContextPort(input); return input },
}))
jest.mock('@/modules/providers', () => ({
  ...jest.requireActual('@/modules/providers'),
  createProviderGateway: (adapters: unknown) => adapters,
  createSameProviderFallbackResolver: jest.fn(),
}))
jest.mock('@/modules/assistant-runtime', () => ({
  ...jest.requireActual('@/modules/assistant-runtime'),
  buildAssistantContextPlanReceipt: () => ({}), planUnifiedConversationCapabilities: () => ({}),
}))
jest.mock('./applicationAssistantRuntime', () => ({
  applicationAssistantRuntime: {}, assistantRunPersistence: {},
  bindAssistantRuntimeGateway: (gateway: unknown) => gateway,
}))
jest.mock('./assistantExecutionHostRuntime', () => ({ assistantExecutionHost: { prepareUserResume: (...args: unknown[]) => mockPrepareUserResume(...args) } }))
jest.mock('./providerRuntime', () => ({
  createProviderRuntimeAdapter: (input: unknown) => { mockCreateAdapter(input); return input },
  streamProviderChat: (...args: unknown[]) => mockStreamProvider(...args),
}))
jest.mock('./conversationUsageRuntime', () => ({ attributeConversationUsageRequest: (...args: unknown[]) => mockAttributeUsage(...args) }))
jest.mock('./knowledgeContextRuntime', () => ({ retrieveConversationKnowledgeContext: (...args: unknown[]) => mockRetrieve(...args) }))
jest.mock('./conversationModelOperationRuntime', () => ({ createConversationModelOperationSession: (input: unknown) => mockModelSession(input) }))
jest.mock('./contextPlanning', () => ({ planChatContext: (...args: unknown[]) => mockPlan(...args) }))
jest.mock('./providerRequestPolicies', () => ({
  resolveProviderRequestParameters: (...args: unknown[]) => mockResolveParameters(...args),
}))
jest.mock('./providerRequestBinding', () => ({
  resolveExplicitDashScopeOutputReservation: (...args: unknown[]) => mockResolveDashScopeReservation(...args),
}))
jest.mock('./contextContributionRuntime', () => ({
  buildChatContextRuntime: () => ({ counts: { memory: 0, knowledge: 0 }, retrievalSources: [], contextSources: [] }),
}))
jest.mock('./plainChatMessageIdentity', () => ({ preserveMessageIdentity: () => [] }))
jest.mock('@/services/promptEngineering', () => ({ buildSystemPrompt: () => 'Bound prompt' }))
jest.mock('@/types/modelCatalog', () => ({
  getModelConfig: () => ({ contextWindow: 4096, maxOutputTokens: 1024, defaultMaxTokens: 512 }),
}))
jest.mock('@/utils/providerModels', () => ({ resolveProviderModelAlias: (_provider: unknown, model: string) => model }))

function input() {
  return {
    conversation: { id: 'reviewed-chat', title: 'Reviewed title', model: 'reviewed-model', messages: [] } as unknown as Conversation,
    responseMessageId: 'reviewed-answer',
    provider: { id: 'reviewed-provider', apiKey: 'synthetic-key', baseUrl: 'https://reviewed.invalid/v1' } as AIProvider,
    settings: { memoryEnabled: true, knowledgeEnabled: true, language: 'en', proxyMode: 'off' } as Settings,
  }
}
beforeEach(() => {
  jest.clearAllMocks()
  mockRetrieve.mockResolvedValue({ sources: [], prompt: '' })
  mockPlan.mockReturnValue({ packed: { estimatedInputTokens: 1, budgetTokens: 4096 }, messages: [], contextPrompt: '' })
  mockResolveParameters.mockImplementation(request => ({ maxTokens: request.maxTokens }))
  mockResolveDashScopeReservation.mockReturnValue(undefined)
  mockResumePaused.mockResolvedValue({ ok: true, value: { status: 'running' } })
  mockResumeOperation.mockResolvedValue({ ok: true, value: { status: 'succeeded' } })
  mockAttributeUsage.mockImplementation(request => ({ ...request, attributed: true }))
})

it('binds delayed plain-chat retrieval to one detached conversation, provider and settings snapshot', async () => {
  const admitted = input()
  createPlainChatRuntime(admitted)
  admitted.provider.apiKey = 'synthetic-changed-key'; admitted.provider.baseUrl = 'https://changed.invalid/v1'
  admitted.settings.memoryEnabled = false; admitted.settings.knowledgeEnabled = false
  admitted.conversation.title = 'Changed title'; admitted.conversation.model = 'changed-model'
  const port = mockContextPort.mock.calls[0][0], signal = new AbortController().signal
  const draft = { id: 'draft', content: 'Question' }
  await port.retrieveContext(port.conversation, draft, { signal })
  expect(mockRetrieve).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Reviewed title', model: 'reviewed-model' }), draft, signal,
    expect.objectContaining({
      settings: expect.objectContaining({ memoryEnabled: true, knowledgeEnabled: true }),
      provider: expect.objectContaining({ apiKey: 'synthetic-key', baseUrl: 'https://reviewed.invalid/v1' }),
    }),
  )
})

it('keeps model-operation admission consistent with the already captured plain-chat provider and preferences', () => {
  const admitted = input()
  createPlainChatRuntime(admitted)
  admitted.settings.proxyMode = 'custom-base-url'; admitted.settings.proxyBaseUrl = 'https://changed.invalid'
  admitted.conversation.model = 'changed-model'; admitted.provider.id = 'changed-provider'
  mockCreateRun.mock.calls[0][0].createModelOperationSession()
  expect(mockModelSession).toHaveBeenCalledWith(expect.objectContaining({
    conversation: expect.objectContaining({ model: 'reviewed-model' }),
    provider: expect.objectContaining({ id: 'reviewed-provider' }),
    settings: expect.objectContaining({ proxyMode: 'off' }),
  }))
  expect(mockCreateAdapter.mock.calls[0][0].provider.id).toBe('reviewed-provider')
  expect(mockCreateRun.mock.calls[0][0].providerGatewayOptions).toBeUndefined()
})

it('uses captured settings during delayed canonical conversation request preparation', async () => {
  const admitted = input()
  createPlainChatRuntime(admitted)
  const preparation = mockCreateRun.mock.calls[0][0].requestPreparation
  admitted.provider.id = 'changed-provider'; admitted.settings.language = 'ja'
  const result = await preparation.prepare({
    cancellationSignal: new AbortController().signal, conversation: { systemPrompt: '' },
    request: { conversationId: 'reviewed-chat', providerId: 'stored-provider', model: 'stored-model',
      messages: [{ id: 'draft', role: 'user', text: 'Question' }], maxTokens: 512 },
  } as never)
  expect(result.request.providerId).toBe('reviewed-provider')
  expect(result.request.model).toBe('reviewed-model')
  expect(mockPlan.mock.calls[0][0].settings.language).toBe('en')
})

it('reserves the captured model output override and retains caller values for later target changes', async () => {
  const admitted = input()
  admitted.provider.modelParameterOverrides = {
    schema: 'islemind.provider-model-parameters.v1',
    models: { 'reviewed-model': { maxTokens: 768 } },
  }
  createPlainChatRuntime(admitted)
  admitted.provider.modelParameterOverrides.models['reviewed-model'].maxTokens = 2048
  const result = await mockCreateRun.mock.calls[0][0].requestPreparation.prepare({
    cancellationSignal: new AbortController().signal, conversation: { systemPrompt: '' },
    request: {
      conversationId: 'reviewed-chat', providerId: 'stored-provider', model: 'stored-model',
      messages: [{ id: 'draft', role: 'user', text: 'Question' }], maxTokens: 512,
      generationParameterSources: { maxTokens: 'provider-default' },
    },
  })
  expect(mockPlan.mock.calls[0][0].maxOutputTokens).toBe(768)
  expect(result.request).toMatchObject({
    maxTokens: 768, generationParameterSources: { maxTokens: 'explicit' },
    modelParameterBaseline: {
      values: { maxTokens: 512 }, sources: { maxTokens: 'provider-default' },
    },
  })
})

it.each(['off', 'custom-base-url'] as const)('uses the admitted route and %s proxy snapshot for packing without changing the dispatch request', async (proxyMode) => {
  const admitted = input()
  const proxyBaseUrl = 'https://reviewed-relay.invalid/gateway'
  const reservation = proxyMode === 'off' ? 8202 : undefined
  admitted.settings.proxyMode = proxyMode
  admitted.settings.proxyBaseUrl = proxyBaseUrl
  mockResolveDashScopeReservation.mockReturnValue(reservation)
  createPlainChatRuntime(admitted)
  admitted.settings.proxyMode = proxyMode === 'off' ? 'custom-base-url' : 'off'
  admitted.settings.proxyBaseUrl = 'https://later-relay.invalid'
  const result = await mockCreateRun.mock.calls[0][0].requestPreparation.prepare({
    cancellationSignal: new AbortController().signal, conversation: { systemPrompt: '' },
    request: {
      conversationId: 'reviewed-chat', providerId: 'stored-provider', model: 'stored-model',
      messages: [{ id: 'draft', role: 'user', text: 'Question' }], maxTokens: 8192,
      generationParameterSources: { maxTokens: 'explicit' }, reasoningEffort: 'high',
    },
  })
  expect(mockResolveDashScopeReservation).toHaveBeenCalledWith(expect.objectContaining({
    provider: expect.objectContaining({ id: 'reviewed-provider' }), model: 'reviewed-model',
    maxTokens: 8192, generationParameterSources: { maxTokens: 'explicit' }, reasoningEffort: 'high',
    settings: expect.objectContaining({ proxyMode, proxyBaseUrl }),
  }))
  expect(mockCreateAdapter.mock.calls[0][0].settings).toMatchObject({ proxyMode, proxyBaseUrl })
  expect(mockPlan.mock.calls[0][0].reservedOutputTokens).toBe(reservation)
  expect(result.request.maxTokens).toBe(8192)
  expect(result.request).not.toHaveProperty('reservedOutputTokens')
})

it('prepares the visible execution host and forwards admission and settlement as separate resume lifetimes', async () => {
  const admitted = input(), projection = jest.fn(), onSettled = jest.fn()
  const signal = new AbortController().signal
  await expect(resumePausedConversationRun({ ...admitted, runId: 'selected-run', expectedJournalSequence: 9,
    cancellationSignal: signal, projection, onSettled })).resolves.toBe(true)
  expect(mockPrepareUserResume).toHaveBeenCalledWith('selected-run')
  expect(mockResumePaused).toHaveBeenCalledWith({
    runId: 'selected-run', expectedJournalSequence: 9, cancellationSignal: signal, projection, onSettled,
  })
  expect(admitted.conversation.model).toBe('reviewed-model')
})

it('does not re-enable resources or construct a provider adapter for an already cancelled resume', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(resumePausedConversationRun({ ...input(), runId: 'run', expectedJournalSequence: 9,
    cancellationSignal: controller.signal, projection: jest.fn() })).resolves.toBe(false)
  expect(mockPrepareUserResume).not.toHaveBeenCalled()
  expect(mockCreateAdapter).not.toHaveBeenCalled()
  expect(mockResumePaused).not.toHaveBeenCalled()
})

it('passes the approval lifetime to both catalog discovery and the resume command', async () => {
  const controller = new AbortController()
  const signal = controller.signal
  mockResumeOperation.mockImplementationOnce(async command => {
    await mockCreateRun.mock.calls[0][0].createModelOperationSession()
    expect(command.cancellationSignal).toBe(signal)
    return { ok: true, value: { status: 'succeeded' } }
  })
  await expect(resumeConversationModelOperation({ ...input(), runId: 'run', approved: true,
    continuationToken: 'reviewed-token', continuationDigest: 'reviewed-digest', cancellationSignal: signal, projection: jest.fn(),
  })).resolves.toBe(true)
  expect(mockModelSession.mock.calls[0]?.[0].signal).toBe(signal)
})

it('attributes only actual dispatches to the captured response and forwards stream callbacks unchanged', async () => {
  const admitted = input()
  createPlainChatRuntime(admitted)
  admitted.responseMessageId = 'different-answer'
  admitted.conversation.id = 'different-chat'
  expect(mockAttributeUsage).not.toHaveBeenCalled()
  expect(mockStreamProvider).not.toHaveBeenCalled()
  const dispatch = mockCreateAdapter.mock.calls[0][0].streamChat
  const callbacks = Array.from({ length: 5 }, () => jest.fn())
  const handle = { controller: new AbortController(), done: Promise.resolve() }
  mockStreamProvider.mockResolvedValue(handle)
  const request = { conversationId: 'reviewed-chat', model: 'reviewed-model', signal: new AbortController().signal }
  expect(await dispatch(request, ...callbacks)).toBe(handle)
  expect(mockAttributeUsage).toHaveBeenCalledWith(request, 'reviewed-chat', 'reviewed-answer', 'chat')
  expect(mockStreamProvider).toHaveBeenCalledWith({ ...request, attributed: true }, ...callbacks)
  const continuation = { ...request, usageContext: { source: 'tool-continuation' } }
  await dispatch(continuation, ...callbacks)
  expect(mockAttributeUsage).toHaveBeenLastCalledWith(continuation, 'reviewed-chat', 'reviewed-answer', 'tool-continuation')
})

it.each(['paused', 'confirmation'])('keeps exact response attribution after %s resume', async mode => {
  const admitted = input()
  if (mode === 'paused') {
    await resumePausedConversationRun({ ...admitted, runId: 'run', expectedJournalSequence: 9, projection: jest.fn() })
  } else {
    await resumeConversationModelOperation({ ...admitted, runId: 'run', approved: true,
      continuationToken: 'reviewed-token', continuationDigest: 'reviewed-digest', projection: jest.fn() })
  }
  expect(mockAttributeUsage).not.toHaveBeenCalled()
  const request = { conversationId: 'reviewed-chat', model: 'resumed-model' }
  await mockCreateAdapter.mock.calls[0][0].streamChat(request, jest.fn(), jest.fn(), jest.fn())
  expect(mockAttributeUsage).toHaveBeenCalledWith(mode === 'paused' ? {
    ...request, usageContext: { runId: 'run', source: 'chat' },
  } : request, 'reviewed-chat', 'reviewed-answer', 'chat')
})

it('carries the original paused route and live fence to the wire without further failover', async () => {
  const executionConstraint: ProviderChatExecutionConstraint = {
    identity: { providerId: 'reviewed-provider', model: 'reviewed-model', credentialSource: { kind: 'group', groupId: 'original-slot' },
      protocolAdapterId: 'openai-chat', endpointVariant: 'direct' },
    scope: { scopeId: 'original-scope', epoch: 'original-epoch' }, fallbackUsed: false,
  }
  const isSelectionPolicyCurrent = jest.fn(() => true)
  const signal = new AbortController().signal
  await resumePausedConversationRun({ ...input(), runId: 'run', expectedJournalSequence: 9,
    executionConstraint, cancellationSignal: signal, isSelectionPolicyCurrent, projection: jest.fn() })
  await mockCreateRun.mock.calls[0][0].createModelOperationSession()
  expect(mockModelSession.mock.calls[0]?.[0].signal).toBe(signal)
  const request = { conversationId: 'reviewed-chat', model: 'reviewed-model', usageContext: { source: 'tool-continuation' } }
  await mockCreateAdapter.mock.calls[0][0].streamChat(request, jest.fn(), jest.fn(), jest.fn())
  expect(mockStreamProvider.mock.calls[0][0]).toMatchObject({ executionConstraint, allowFallback: false,
    failoverPolicy: { mode: 'off' }, isSelectionPolicyCurrent, usageContext: { source: 'tool-continuation', runId: 'run' } })
})

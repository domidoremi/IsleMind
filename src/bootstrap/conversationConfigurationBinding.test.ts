import type { Settings } from '@/types/settingsContracts'
import type { Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { ProviderChatExecutionConstraint } from '@/modules/providers'
import { getModelConfig } from '@/types/modelCatalog'
import { resolveProviderNativeToolSupport } from '@/services/chatProviderNativeToolUtils'
import { planChatContext } from './contextPlanning'
import { conversationAssistantContextAcquisitionRuntime } from './conversationAssistantContextAcquisitionRuntime'
import { runConversationMemoryExtraction } from './conversationMemoryExtractionRuntime'
import { conversationRagFinalizationRuntime } from './conversationRagFinalizationRuntime'
import { conversationAssistantPlainChatHandoffRuntime } from './conversationAssistantPlainChatHandoffRuntime'
import { projectConversationAssistantFailure } from './conversationAssistantMessageProjection'
import { clearActiveStream, getActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
import type { BoundConversation } from '@/types/chatContracts'

let mockSettings: Settings
let mockReads = 0
const mockConfiguredProviders = jest.fn()
const mockKnowledgeRetrieve = jest.fn()
const mockExtract = jest.fn()
const mockFlareRetrieve = jest.fn()
const mockRecord = jest.fn()
const mockStartPlain = jest.fn()
const mockLeaseRelease = jest.fn()
let mockPlainConversation: Conversation | undefined
let mockDetachedController: AbortController

jest.mock('@/modules/assistant-runtime', () => ({
  ...jest.requireActual('@/modules/assistant-runtime/application/assistantConversationContextAcquisitionRuntime'),
  ...jest.requireActual('@/modules/assistant-runtime/application/assistantConversationKnowledgeContextRuntime'),
  ...jest.requireActual('@/modules/assistant-runtime/application/assistantConversationPlainChatHandoffRuntime'),
  ...jest.requireActual('@/modules/assistant-runtime/application/contextPackingPolicy'),
  ...jest.requireActual('@/modules/assistant-runtime/application/contextPlanningPolicy'),
}))
jest.mock('@/modules/knowledge', () => ({
  ...jest.requireActual('@/modules/knowledge/application/conversationMemoryExtractionRuntime'),
  ...jest.requireActual('@/modules/knowledge/application/conversationRagFinalizationRuntime'),
  verifyRagGeneration: jest.fn(),
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => {
  mockReads++
  return { settings: mockSettings, getConfiguredProviders: mockConfiguredProviders }
} } }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({
  conversations: mockPlainConversation ? [mockPlainConversation] : [], upsertMessageTrace: mockRecord,
  transitionMessageLifecycle: jest.fn(),
}) } }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: () => ({
  activeStreams: new Map(), upsertTrace: mockRecord,
}) } }))
jest.mock('@/bootstrap/knowledgeContextRuntime', () => ({
  retrieveConversationKnowledgeContext: (...args: unknown[]) => mockKnowledgeRetrieve(...args),
  retrieveConversationFlareContext: (...args: unknown[]) => mockFlareRetrieve(...args),
}))
jest.mock('@/bootstrap/knowledgeMemoryExtraction', () => ({
  extractConversationMemories: (...args: unknown[]) => mockExtract(...args),
}))
jest.mock('@/bootstrap/conversationMcpContextRuntime', () => ({ conversationMcpContextRuntime: {
  resolveConversationMcpContext: async () => ({ kind: 'disabled', prompt: '', tools: [], traces: [] }),
} }))
jest.mock('@/bootstrap/conversationAssistantMessageProjection', () => ({ projectConversationAssistantFailure: jest.fn() }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({ conversationAssistantDetachedWorkRegistry: {
  acquire: () => ({ signal: mockDetachedController.signal, release: mockLeaseRelease, settle: mockLeaseRelease }),
} }))
jest.mock('@/bootstrap/conversationRuntime', () => ({ createPlainChatRuntime: jest.fn() }))
jest.mock('@/modules/conversations', () => ({
  selectConversationRequestMessages: jest.requireActual('@/modules/conversations').selectConversationRequestMessages,
  hasConversationModelPreference: (value: Conversation) => Boolean(value.providerId && value.model),
}))
jest.mock('@/presentation/features/conversations/plainChatCommand', () => ({
  isPlainChatEligible: jest.requireActual('@/presentation/features/conversations/plainChatController').isPlainChatEligible,
  tryStartPlainChatRun: (...args: unknown[]) => mockStartPlain(...args),
}))
jest.mock('@/services/chatStreamLifecycle', () => ({ setActiveStream: jest.fn(), getActiveStream: jest.fn(), clearActiveStream: jest.fn() }))
jest.mock('@/bootstrap/ragEvaluationRepository', () => ({ ragEvaluationRepository: { log: jest.fn(async () => undefined) } }))
jest.mock('@/modules/integrations', () => ({ MCP_TOOL_CALL_TAG: 'fixture', resolveSearchProvider: () => 'off' }))
jest.mock('@/services/chatTraceUtils', () => ({ completeTrace: (value: unknown) => value, sanitizeTrace: (value: unknown) => value }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('@/services/runtimeEvents', () => ({ emitRuntimeEvent: jest.fn() }))

beforeEach(() => {
  jest.clearAllMocks()
  mockStartPlain.mockReset()
  mockReads = 0
  mockPlainConversation = undefined
  mockDetachedController = new AbortController()
  mockSettings = { memoryEnabled: false, knowledgeEnabled: false, mcpEnabled: false } as Settings
  mockConfiguredProviders.mockResolvedValue([])
  mockKnowledgeRetrieve.mockResolvedValue({ sources: [], prompt: '' })
  mockExtract.mockResolvedValue([])
  mockFlareRetrieve.mockResolvedValue({ sources: [], prompt: '', trace: [] })
})
const provider = { id: 'provider', apiKey: 'fixture-key' } as AIProvider
const conversation = { id: 'conversation', model: 'model', messages: [{ id: 'user', role: 'user', content: 'request' }] } as Conversation

it('bootstrap fallback selection and knowledge retrieval use the displayed admitted settings/provider catalog', async () => {
  const controller = new AbortController()
  const settings = { memoryEnabled: true, knowledgeEnabled: true, mcpEnabled: false } as Settings
  await conversationAssistantContextAcquisitionRuntime.acquire({
    conversationId: 'conversation', assistantMessageId: 'response',
    runtimeConversation: conversation, lastUserMessage: conversation.messages[0],
    settings, provider, providers: [provider], signal: controller.signal,
  })
  expect(mockConfiguredProviders).toHaveBeenCalledWith({ settings, providers: [provider], signal: controller.signal })
  expect(mockKnowledgeRetrieve).toHaveBeenCalledWith(conversation, conversation.messages[0], controller.signal, { settings, provider })
})

it('bootstrap memory extraction honors supplied settings without reading the live memory switch', async () => {
  const controller = new AbortController()
  const settings = { memoryEnabled: true, knowledgeEnabled: true } as Settings
  const recordTrace = jest.fn()
  await runConversationMemoryExtraction({ conversationId: 'conversation', assistantMessageId: 'response',
    messages: conversation.messages, provider, model: 'model', settings, signal: controller.signal, recordTrace })
  expect(mockExtract).toHaveBeenCalledWith('conversation', conversation.messages, provider, 'model', controller.signal, { settings })
  expect(mockReads).toBe(0)
  expect(recordTrace.mock.calls.map(([trace]) => trace.metadata.memoryEnabled)).toEqual([true, true])
})

it('bootstrap memory extraction retains the admitted signal and trace sink across extractor settlement', async () => {
  let finish!: (items: string[]) => void
  mockExtract.mockImplementationOnce(() => new Promise<string[]>(resolve => { finish = resolve }))
  const controller = new AbortController()
  const firstTrace = jest.fn()
  const replacementTrace = jest.fn()
  mockSettings.memoryEnabled = true
  const input = { conversationId: 'conversation', assistantMessageId: 'response',
    messages: conversation.messages as readonly Message[], provider, model: 'model',
    signal: controller.signal, recordTrace: firstTrace }
  const pending = runConversationMemoryExtraction(input)
  input.signal = new AbortController().signal
  input.recordTrace = replacementTrace
  controller.abort()
  finish(['effect-may-remain'])
  await expect(pending).resolves.toMatchObject({ status: 'cancelled' })
  expect(replacementTrace).not.toHaveBeenCalled()
  expect(firstTrace.mock.calls.at(-1)?.[0]).toMatchObject({
    status: 'cancelled', metadata: { memoryEnabled: true, signalAborted: true },
  })
  expect(mockReads).toBe(1)
})

it('bootstrap supplemental retrieval preserves supplied settings rather than allowing a downstream live fallback', async () => {
  const settings = { knowledgeEnabled: true } as Settings
  await conversationRagFinalizationRuntime.resolveSupplementalEvidence({
    conversationId: 'conversation', assistantMessageId: 'response', conversation,
    plan: { query: 'query', enabledTechniques: ['flare'] } as Parameters<typeof conversationRagFinalizationRuntime.resolveSupplementalEvidence>[0]['plan'],
    contextSources: [], citations: [], settings,
    verification: { needsFlare: true, confidence: 0.2, factualClaimCount: 1, citedClaimCount: 0,
      unsupportedClaimCount: 1, reasons: [] }, signal: new AbortController().signal,
  })
  expect(mockFlareRetrieve).toHaveBeenCalledWith(expect.objectContaining({ settings }))
})

it('Plain reply completion forwards admitted settings to detached memory extraction despite a later live switch', async () => {
  let complete!: () => void
  const done = new Promise<void>(resolve => { complete = resolve })
  mockStartPlain.mockResolvedValueOnce({ done })
  const settings = { memoryEnabled: true, knowledgeEnabled: true } as Settings
  mockPlainConversation = { ...conversation, providerId: 'provider', systemPrompt: '', temperature: 0, maxTokens: 8,
    messages: [...conversation.messages, { id: 'response', role: 'assistant', content: 'committed answer', status: 'done', timestamp: 2 }] }
  const outcome = await conversationAssistantPlainChatHandoffRuntime.handoff({
    conversationId: 'conversation', assistantMessageId: 'response',
    runtimeConversation: mockPlainConversation as BoundConversation, provider, settings,
    hasAttachments: false, requestController: new AbortController(),
  })
  settings.memoryEnabled = false
  complete()
  expect(outcome.kind).toBe('started')
  if (outcome.kind !== 'started') throw new Error('Plain fixture did not start')
  await outcome.handle.done
  for (let index = 0; index < 8; index++) await Promise.resolve()
  expect(mockExtract).toHaveBeenCalledWith('conversation', mockPlainConversation.messages, provider, 'model',
    mockDetachedController.signal, { settings: { memoryEnabled: true, knowledgeEnabled: true } })
  expect(mockReads).toBe(0)
  expect(mockLeaseRelease).toHaveBeenCalledTimes(1)
})

it.each(['eligible', 'opted out', 'default tools', 'native tools', 'non-Chat protocol', 'six visible messages'] as const)(
  'lets an ordinary reply reach budgeted summary planning only for the supported configuration (%s)', async scenario => {
    const nativeTools = scenario === 'native tools'
    const model = nativeTools ? 'deepseek-chat' : 'fixture-chat-model'
    const shortReply = 'Keep the original decision.'
    const config = { ...getModelConfig(model, 'openai-compatible'), id: model, contextWindow: 8_192, supportsTools: nativeTools }
    const compatible: AIProvider = { id: 'provider', name: 'Fixture', type: 'openai-compatible', baseUrl: 'https://example.invalid/v1',
      apiKey: '', models: [model], modelConfigs: [config], enabled: true,
      ...(nativeTools ? { presetId: 'deepseek' } : {}) }
    const executionConstraint: ProviderChatExecutionConstraint = { identity: { providerId: compatible.id, model,
      credentialSource: { kind: 'primary' }, endpointVariant: 'compatible',
      protocolAdapterId: scenario === 'non-Chat protocol' ? 'openai-compatible-responses' : 'openai-compatible-chat' },
    scope: { scopeId: 'fixture-scope', epoch: 'fixture-epoch' }, fallbackUsed: false }
    const settings = { ...mockSettings, modelContextCompressionEnabled: scenario !== 'opted out', remoteCompactMode: 'auto' as const }
    const runtimeConversation = { ...conversation, providerId: compatible.id, model, systemPrompt: 'Use the latest request.',
      temperature: 0, maxTokens: 100,
      messages: [
        ...Array.from({ length: 4 }, (_, index): Message[] => [
          { id: `archive-question-${index}`, role: 'user', status: 'done', timestamp: index * 2, content: 'What did we decide?' },
          { id: `archive-answer-${index}`, role: 'assistant',
            status: scenario === 'six visible messages' && index > 0 ? 'cancelled' : 'done', timestamp: index * 2 + 1,
            content: index === 0 ? 'Archived history. '.repeat(5_000) : shortReply },
        ]).flat(),
        { id: 'current', role: 'user', status: 'done', timestamp: 8, content: 'Use the decision in the revised plan.' },
      ],
      ...(scenario === 'default tools' ? {} : { resourceScopeOverride: {
        schema: 'islemind.conversation-resource-scope.v1', tools: 'none',
      } }),
    } satisfies BoundConversation
    mockPlainConversation = runtimeConversation
    expect(resolveProviderNativeToolSupport(compatible, config).supported).toBe(nativeTools)
    if (scenario !== 'eligible') mockStartPlain.mockResolvedValueOnce({ done: Promise.resolve() })

    const result = await conversationAssistantPlainChatHandoffRuntime.handoff({ conversationId: runtimeConversation.id,
      assistantMessageId: 'response', runtimeConversation, provider: compatible, settings, executionConstraint,
      hasAttachments: false, requestController: new AbortController() })
    if (scenario !== 'eligible') {
      expect(result.kind).toBe('started')
      expect(mockStartPlain).toHaveBeenCalledTimes(1)
      return
    }

    expect(result).toMatchObject({ kind: 'continue' })
    expect(mockStartPlain).not.toHaveBeenCalled()
    const plan = planChatContext({ messages: runtimeConversation.messages, modelContextWindow: config.contextWindow,
      maxOutputTokens: runtimeConversation.maxTokens, systemPrompt: runtimeConversation.systemPrompt,
      provider: compatible, providerType: compatible.type, model, settings })
    expect(plan.compactDecision).toMatchObject({ enabled: true, nativeServerCompact: false, reason: 'harness_admission_required' })
    expect(plan.packed.compressionTriggered).toBe(true)
  },
)

it('keeps an already-cancelled summary candidate behind the Plain handoff cancellation fence', async () => {
  const compatibilityProvider: AIProvider = { ...provider, type: 'openai-compatible' }
  const executionConstraint: ProviderChatExecutionConstraint = {
    identity: { providerId: provider.id, model: 'model', credentialSource: { kind: 'primary' }, endpointVariant: 'compatible',
      protocolAdapterId: 'openai-compatible-chat' },
    scope: { scopeId: 'fixture-scope', epoch: 'fixture-epoch' }, fallbackUsed: false,
  }
  const admitted = { ...conversation, providerId: provider.id, model: 'model', systemPrompt: '', temperature: 0, maxTokens: 100,
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', tools: 'none' },
    messages: Array.from({ length: 8 }, (_, index): Message => ({ id: `reply-${index}`, role: index % 2 ? 'assistant' : 'user',
      status: 'done', timestamp: index, content: 'Visible history. '.repeat(1_000) })),
  } satisfies BoundConversation
  mockPlainConversation = { ...admitted, messages: [...admitted.messages,
    { id: 'response', role: 'assistant', status: 'cancelled', timestamp: 8, content: '' }] }
  const result = await conversationAssistantPlainChatHandoffRuntime.handoff({ conversationId: admitted.id,
    assistantMessageId: 'response', runtimeConversation: admitted, provider: compatibilityProvider, executionConstraint,
    settings: { ...mockSettings, modelContextCompressionEnabled: true, remoteCompactMode: 'auto' },
    hasAttachments: false, requestController: new AbortController() })

  expect(result).toEqual({ kind: 'cancelled' })
  expect(mockStartPlain).not.toHaveBeenCalled()
})

it.each(['stopped', 'replaced', 'current'] as const)('settles only the owning Plain reply (%s)', async reason => {
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  mockStartPlain.mockResolvedValueOnce({ done })
  const controller = new AbortController()
  mockPlainConversation = { ...conversation, providerId: 'provider', systemPrompt: '', temperature: 0, maxTokens: 8,
    messages: [...conversation.messages, { id: 'response', role: 'assistant', content: 'answer', status: 'done', timestamp: 2 }] }
  const outcome = await conversationAssistantPlainChatHandoffRuntime.handoff({
    conversationId: 'conversation', assistantMessageId: 'response',
    runtimeConversation: mockPlainConversation as BoundConversation, provider, settings: { ...mockSettings, memoryEnabled: true },
    hasAttachments: false, requestController: controller,
  })
  if (outcome.kind !== 'started') throw new Error('Plain fixture did not start')
  if (reason === 'stopped') controller.abort()
  const active = { messageId: 'response', controller: reason === 'replaced' ? new AbortController() : controller }
  jest.mocked(getActiveStream).mockReturnValue(active)
  try {
    finish()
    await outcome.handle.done
    expect(clearActiveStream).toHaveBeenCalledTimes(reason === 'replaced' ? 0 : 1)
    expect(mockExtract).toHaveBeenCalledTimes(reason === 'current' ? 1 : 0)
  } finally {
    jest.mocked(getActiveStream).mockReset()
  }
})

it.each(['stopped', 'superseded', 'retried'] as const)('does not register a %s Plain reply after its start returns late', async (reason) => {
  let returnHandle!: (handle: { done: Promise<void> }) => void
  mockStartPlain.mockImplementationOnce(() => new Promise(resolve => { returnHandle = resolve }))
  const controller = new AbortController()
  mockPlainConversation = { ...conversation, providerId: 'provider', systemPrompt: '', temperature: 0, maxTokens: 8,
    messages: [...conversation.messages, { id: 'response', role: 'assistant', content: '', status: 'streaming', timestamp: 2 }] }
  const pending = conversationAssistantPlainChatHandoffRuntime.handoff({
    conversationId: 'conversation', assistantMessageId: 'response',
    runtimeConversation: mockPlainConversation as BoundConversation, provider, settings: mockSettings,
    hasAttachments: false, requestController: controller,
  })
  expect(mockStartPlain).toHaveBeenCalledTimes(1)

  const replacement = { controller: new AbortController(), messageId: reason === 'retried' ? 'response' : 'replacement' }
  jest.mocked(getActiveStream).mockReturnValueOnce(replacement)
  if (reason === 'stopped') controller.abort()
  returnHandle({ done: Promise.reject(new Error('late old reply settlement')) })

  await expect(pending).resolves.toEqual({ kind: 'cancelled' })
  expect(controller.signal.aborted).toBe(true)
  expect(replacement.controller.signal.aborted).toBe(false)
  expect(setActiveStream).not.toHaveBeenCalled()
  expect(clearActiveStream).not.toHaveBeenCalled()
  expect(projectConversationAssistantFailure).not.toHaveBeenCalled()
})

it('does not project a Plain startup failure after the reply was stopped', async () => {
  let failStart!: (error: Error) => void
  mockStartPlain.mockImplementationOnce(() => new Promise((_resolve, reject) => { failStart = reject }))
  const controller = new AbortController()
  mockPlainConversation = { ...conversation, providerId: 'provider', systemPrompt: '', temperature: 0, maxTokens: 8 }
  const pending = conversationAssistantPlainChatHandoffRuntime.handoff({
    conversationId: 'conversation', assistantMessageId: 'response',
    runtimeConversation: mockPlainConversation as BoundConversation, provider, settings: mockSettings,
    hasAttachments: false, requestController: controller,
  })
  expect(mockStartPlain).toHaveBeenCalledTimes(1)
  controller.abort()
  failStart(new Error('late startup failure'))

  await expect(pending).resolves.toEqual({ kind: 'cancelled' })
  expect(projectConversationAssistantFailure).not.toHaveBeenCalled()
})

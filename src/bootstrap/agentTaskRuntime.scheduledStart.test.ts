import * as Crypto from 'expo-crypto'
import { asAssistantRunId, asContextSnapshotId, err, ok, sha256Hex } from '@/core'
import { createAgentDefinition, encodeAgentDefinition, type AgentDefinition, type AssistantModelOperationSession, type AssistantRun, type AssistantRuntime } from '@/modules/assistant-runtime'
import { createProviderGateway } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { agentTaskRuntime, type AgentTaskScheduledStartOptions } from './agentTaskRuntime'
import { agentDefinitionManagement } from './agentDefinitionManagement'
import { applicationAssistantRuntime, bindAssistantRuntimeGateway } from './applicationAssistantRuntime'
import { assistantExecutionHost } from './assistantExecutionHostRuntime'
import { createConversationModelOperationSession } from './conversationModelOperationRuntime'
import { conversationPersistence } from './conversationPersistence'
import { readApplicationDataRecord } from './applicationDataRecords'
import { packChatMessages } from './contextPacking'

type HarnessStart = AssistantRuntime['start']
const mockHarnessStart = jest.fn<ReturnType<HarnessStart>, Parameters<HarnessStart>>()
const mockHarnessCancel = jest.fn()
const mockAssemble = jest.fn()
const mockHydrateProviderKey = jest.fn()
const mockForAgent = jest.fn()
const mockGateway = { describe: jest.fn(), stream: jest.fn() }

jest.mock('expo-crypto', () => ({ randomUUID: jest.fn(() => 'manual-fixture') }))
jest.mock('@/modules/assistant-runtime', () => {
  const actual = jest.requireActual<typeof import('@/modules/assistant-runtime')>('@/modules/assistant-runtime')
  return { createAgentDefinition: actual.createAgentDefinition, freezeAgentDefinition: actual.freezeAgentDefinition,
    encodeAgentDefinition: actual.encodeAgentDefinition, agentDefinitionDigest: actual.agentDefinitionDigest,
    resolveAgentTaskScope: actual.resolveAgentTaskScope, agentTaskDelegateCount: actual.agentTaskDelegateCount }
})
jest.mock('@/modules/knowledge', () => ({
  createContextSnapshotAssembler: jest.fn(() => ({ assemble: (...args: unknown[]) => mockAssemble(...args) })),
  createSqliteContextSnapshotRepository: jest.fn(() => ({})),
}))
jest.mock('@/modules/providers', () => ({ createProviderGateway: jest.fn(() => mockGateway) }))
jest.mock('@/platform/storage', () => ({ createExpoSqliteDatabaseProvider: jest.fn(() => ({})) }))
jest.mock('@/types/modelCatalog', () => ({ getModelConfig: jest.fn() }))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: {}, hydrateProviderKey: mockHydrateProviderKey }) },
}))
jest.mock('./agentDefinitionManagement', () => ({ agentDefinitionManagement: { get: jest.fn() } }))
jest.mock('./agentModelBinding', () => ({ assertAgentModelBinding: jest.fn() }))
jest.mock('./applicationAssistantRuntime', () => ({
  applicationAssistantRuntime: { cancel: jest.fn(), subscribe: jest.fn() },
  assistantRunPersistence: {},
  bindAssistantRuntimeGateway: jest.fn(() => ({ start: mockHarnessStart, cancel: mockHarnessCancel })),
}))
jest.mock('./assistantExecutionHostRuntime', () => ({
  assistantExecutionHost: { backgroundEnabled: jest.fn(() => false), enableBackground: jest.fn(async () => undefined),
    prepareUserResume: jest.fn() },
}))
jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: {} }))
jest.mock('./executionResources', () => ({ assertExecutionResourcesAvailable: jest.fn() }))
jest.mock('./conversationModelOperationRuntime', () => ({ createConversationModelOperationSession: jest.fn() }))
jest.mock('./providerRuntime', () => ({ createProviderRuntimeAdapter: jest.fn(() => ({})) }))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: { loadRecord: jest.fn(), loadResourceSummary: jest.fn() } }))
jest.mock('./applicationDataRecords', () => ({ readApplicationDataRecord: jest.fn() }))
jest.mock('./contextPacking', () => ({ packChatMessages: jest.fn() }))
jest.mock('./documentLibrary', () => ({ documentLibrary: { create: jest.fn() } }))
jest.mock('./taskRuntime', () => ({ taskEffectHistory: {} }))

const input = { conversationId: 'fixture-conversation', agentId: 'fixture-agent', agentRevision: 4, text: '  inspect the fixture  ' }
const fixedRunId = asAssistantRunId('run-scheduled-fixture')
const context = { schema: 'islemind.context-snapshot.v1' as const, id: asContextSnapshotId('fixture-context'), createdAt: 1000,
  conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] }
let definition: AgentDefinition
let unscopedSession: AssistantModelOperationSession
let readOnlySession: AssistantModelOperationSession

function operationSession(): AssistantModelOperationSession {
  return { prepareRequest: jest.fn(request => request), validatePending: jest.fn(() => false),
    evaluateTurn: jest.fn(async () => ({ kind: 'no-operation' as const })),
    resume: jest.fn(async () => ({ kind: 'no-operation' as const })) }
}

function scheduledOptions(overrides: Partial<AgentTaskScheduledStartOptions> = {}): AgentTaskScheduledStartOptions {
  return { runId: fixedRunId, agentRevision: definition.revision, analysisOnly: false,
    assertCurrent: jest.fn(async () => undefined), ...overrides }
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  jest.clearAllMocks()
  definition = createAgentDefinition({ id: input.agentId, name: 'Fixture Agent', providerId: 'fixture-provider', modelId: 'fixture-model' })
  definition.revision = 4
  definition.modelBinding = { ...definition.modelBinding, actionCapability: 'native_tool_calling', capabilityRevision: 'fixture-capability' }
  definition.allowedToolIds = ['rag:context_pack']
  definition.knowledgeIds = ['fixture-knowledge']
  readOnlySession = operationSession()
  unscopedSession = { ...operationSession(), forAgent: mockForAgent }
  mockForAgent.mockReset().mockResolvedValue(readOnlySession)
  mockHarnessCancel.mockReset()
  // This mock admission value is not evidence of a real Harness/SQLite run.
  mockHarnessStart.mockReset().mockImplementation(async value => ok({ id: value.runId!, status: 'running' } as AssistantRun))
  mockAssemble.mockReset().mockResolvedValue(ok({ snapshot: context }))
  mockHydrateProviderKey.mockReset().mockResolvedValue({ id: 'fixture-provider', name: 'Fixture', type: 'openai', enabled: true } as AIProvider)
  jest.mocked(agentDefinitionManagement.get).mockReset().mockResolvedValue(definition)
  jest.mocked(conversationPersistence.loadRecord).mockReset().mockResolvedValue({ id: input.conversationId } as NonNullable<Awaited<ReturnType<typeof conversationPersistence.loadRecord>>>)
  jest.mocked(conversationPersistence.loadResourceSummary).mockReset().mockResolvedValue({ id: input.conversationId })
  jest.mocked(createConversationModelOperationSession).mockReset().mockResolvedValue(unscopedSession)
  jest.mocked(readApplicationDataRecord).mockReset().mockResolvedValue([])
  jest.mocked(getModelConfig).mockReset().mockReturnValue({ id: 'fixture-model', contextWindow: 8192, defaultMaxTokens: 128 } as ReturnType<typeof getModelConfig>)
  jest.mocked(packChatMessages).mockReset().mockImplementation(value => ({ messages: value.messages } as ReturnType<typeof packChatMessages>))
  jest.mocked(assistantExecutionHost.enableBackground).mockReset().mockResolvedValue(undefined)
})

test('manual start keeps a fresh UUID, normal session and bound Harness', async () => {
  const result = await agentTaskRuntime.start({ ...input, taskKind: 'research' })
  expect(agentDefinitionManagement.get).toHaveBeenCalledTimes(1)
  expect(conversationPersistence.loadResourceSummary).not.toHaveBeenCalled()
  expect(Crypto.randomUUID).toHaveBeenCalledTimes(1)
  expect(result.id).toBe('run-manual-fixture')
  expect(bindAssistantRuntimeGateway).toHaveBeenCalledWith(mockGateway)
  expect(createProviderGateway).toHaveBeenCalledTimes(1)
  expect(mockHarnessStart).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-manual-fixture',
    agentDefinition: definition, context, modelOperationSession: unscopedSession, taskKind: 'research',
    request: expect.objectContaining({ conversationId: input.conversationId,
      messages: [expect.objectContaining({ text: 'inspect the fixture' })] }),
    agentResolver: undefined }))
  expect(mockForAgent).not.toHaveBeenCalled()
  expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  expect(mockGateway.stream).not.toHaveBeenCalled()
})

test.each(['manual', 'scheduled'])('%s Agent operation discovery keeps the source settings but no transcript or answer selection', async mode => {
  const source = { id: input.conversationId, title: 'Fixture source', providerId: 'other-provider', model: 'other-model',
    temperature: 0.5, maxTokens: 512, createdAt: 1, updatedAt: 2, systemPrompt: 'Fixture prompt',
    toolDeclarationModeOverride: 'auto' as const, enabledTools: ['rag:context_pack'], knowledgeSources: ['fixture-knowledge'],
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', tools: 'selected', knowledge: 'selected' } as const,
    messages: [{ id: 'reply', role: 'assistant' as const, status: 'done' as const, timestamp: 2, content: 'Unrelated source message' }],
    answerVersionSelections: { reply: 'reply' } }
  jest.mocked(conversationPersistence.loadRecord).mockResolvedValueOnce(source)
  jest.mocked(conversationPersistence.loadResourceSummary).mockResolvedValueOnce(source)
  await agentTaskRuntime.start(input, mode === 'scheduled' ? scheduledOptions() : undefined)
  const captured = jest.mocked(createConversationModelOperationSession).mock.calls[0][0].conversation
  expect(captured.messages).toEqual([])
  expect(captured.answerVersionSelections).toBeUndefined()
  expect(captured).toMatchObject({ id: source.id, title: source.title, systemPrompt: source.systemPrompt, toolDeclarationModeOverride: 'auto',
    enabledTools: source.enabledTools, knowledgeSources: source.knowledgeSources, resourceScopeOverride: source.resourceScopeOverride,
    providerId: 'fixture-provider', model: 'fixture-model' })
  expect(source.messages[0].content).toBe('Unrelated source message')
  expect(source.answerVersionSelections).toEqual({ reply: 'reply' })
  expect(mockHarnessStart.mock.calls[0][0].request.messages).toEqual([expect.objectContaining({ text: 'inspect the fixture' })])
})

test.each(['manual', 'scheduled'])('%s start does not depend on unrelated skills storage', async mode => {
  jest.mocked(readApplicationDataRecord).mockRejectedValueOnce(new Error('Synthetic unreadable skills'))
  await agentTaskRuntime.start(input, mode === 'scheduled' ? scheduledOptions() : undefined)
  expect(readApplicationDataRecord).not.toHaveBeenCalled()
  expect(mockHarnessStart).toHaveBeenCalledTimes(1)
})

test.each(['available', 'missing', 'read failed'] as const)('scheduled skill binding: %s', async availability => {
  definition.skillIds = ['selected']
  const skills = jest.mocked(readApplicationDataRecord)
  if (availability === 'read failed') skills.mockRejectedValueOnce(new Error('Synthetic unreadable skills'))
  if (availability === 'available') skills.mockResolvedValueOnce([
    { id: 'selected', name: 'Fixture', systemPrompt: 'Selected instructions' },
    { id: 'other', name: 'Unrelated', systemPrompt: 'Other instructions' },
  ])
  const started = agentTaskRuntime.start(input, scheduledOptions())
  if (availability === 'available') {
    await started
    const prompt = mockHarnessStart.mock.calls[0][0].request.systemPrompt
    expect(prompt).toContain('Selected instructions')
    expect(prompt).not.toContain('Other instructions')
  } else {
    await expect(started).rejects.toThrow(availability === 'missing' ? 'Agent skill is unavailable' : 'Synthetic unreadable skills')
    expect(mockAssemble).not.toHaveBeenCalled()
    expect(mockHarnessStart).not.toHaveBeenCalled()
  }
  expect(skills).toHaveBeenCalledWith('SKILLS')
})

test.each(['provider', 'session', 'skills'] as const)('aborted preparation during %s does not start the next read or persist unused context', async stage => {
  const controller = new AbortController(), options = scheduledOptions({ signal: controller.signal })
  definition.skillIds = ['selected']
  const skills = jest.mocked(readApplicationDataRecord)
  skills.mockImplementationOnce(async () => {
    if (stage === 'skills') controller.abort()
    return [{ id: 'selected', name: 'Fixture', systemPrompt: 'Selected instructions' }]
  })
  if (stage === 'provider') mockHydrateProviderKey.mockImplementationOnce(async () => {
    controller.abort()
    return { id: 'fixture-provider', name: 'Fixture', type: 'openai', enabled: true }
  })
  if (stage === 'session') jest.mocked(createConversationModelOperationSession).mockImplementationOnce(async () => {
    controller.abort()
    return unscopedSession
  })
  await expect(agentTaskRuntime.start(input, options)).rejects.toMatchObject({ name: 'AbortError' })
  expect(createConversationModelOperationSession).toHaveBeenCalledTimes(stage === 'provider' ? 0 : 1)
  expect(skills).toHaveBeenCalledTimes(stage === 'skills' ? 1 : 0)
  expect(packChatMessages).not.toHaveBeenCalled()
  expect(mockAssemble).not.toHaveBeenCalled()
  expect(options.assertCurrent).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test('the preparation signal reaches provider selection and context assembly but not an admitted operation session', async () => {
  const { signal } = new AbortController()
  await agentTaskRuntime.start(input, scheduledOptions({ signal }))
  expect(mockHydrateProviderKey).toHaveBeenCalledWith(definition.modelBinding.providerId, { signal })
  expect(mockAssemble).toHaveBeenCalledWith(expect.objectContaining({ cancellationSignal: signal }))
  expect(jest.mocked(createConversationModelOperationSession).mock.calls[0][0].signal).toBeUndefined()
  expect(mockHarnessStart.mock.calls[0][0]).not.toHaveProperty('signal')
})

test('manual background start retains explicit opt-in before Harness admission', async () => {
  await agentTaskRuntime.start({ ...input, background: true })
  expect(assistantExecutionHost.enableBackground).toHaveBeenCalledTimes(1)
  expect(assistantExecutionHost.enableBackground).toHaveBeenCalledWith(asAssistantRunId('run-manual-fixture'), true)
  expect(jest.mocked(assistantExecutionHost.enableBackground).mock.invocationCallOrder[0])
    .toBeLessThan(mockHarnessStart.mock.invocationCallOrder[0])
})

test('scheduled start uses the pinned revision and fixed run ID without UUID or background opt-in', async () => {
  const onAdmissionStarted = jest.fn(), scheduled = scheduledOptions({ onAdmissionStarted })
  jest.mocked(agentDefinitionManagement.get).mockResolvedValueOnce(definition).mockResolvedValueOnce({ ...definition })
  const result = await agentTaskRuntime.start(input, scheduled)
  expect(result.id).toBe(fixedRunId)
  expect(agentDefinitionManagement.get).toHaveBeenCalledWith(input.agentId)
  expect(scheduled.assertCurrent).toHaveBeenCalledTimes(1)
  expect(conversationPersistence.loadRecord).toHaveBeenCalledTimes(1)
  const recheck = jest.mocked(conversationPersistence.loadResourceSummary)
  expect(recheck).toHaveBeenCalledTimes(1)
  expect(mockAssemble.mock.invocationCallOrder[0]).toBeLessThan(recheck.mock.invocationCallOrder[0])
  expect(recheck.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(scheduled.assertCurrent).mock.invocationCallOrder[0])
  expect(onAdmissionStarted).toHaveBeenCalledTimes(1)
  expect(jest.mocked(scheduled.assertCurrent).mock.invocationCallOrder[0]).toBeLessThan(onAdmissionStarted.mock.invocationCallOrder[0])
  expect(onAdmissionStarted.mock.invocationCallOrder[0]).toBeLessThan(mockHarnessStart.mock.invocationCallOrder[0])
  expect(mockHarnessStart).toHaveBeenCalledWith(expect.objectContaining({ runId: fixedRunId, agentDefinition: definition, taskKind: 'chat' }))
  expect(Crypto.randomUUID).not.toHaveBeenCalled()
  expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
})

test('a changed pinned Agent revision rejects before task preparation', async () => {
  const onPreparationRejected = jest.fn()
  const scheduled = scheduledOptions({ agentRevision: definition.revision - 1, onPreparationRejected })
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('The scheduled Agent revision has changed')
  expect(onPreparationRejected.mock.calls).toEqual([['agent-unavailable']])
  expect(conversationPersistence.loadRecord).not.toHaveBeenCalled()
  expect(mockAssemble).not.toHaveBeenCalled()
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
  expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
})

test.each(['absent', 'read failed'] as const)('only a successful lookup can confirm a missing Agent (%s)', async outcome => {
  const onPreparationRejected = jest.fn(), scheduled = scheduledOptions({ onPreparationRejected })
  if (outcome === 'absent') jest.mocked(agentDefinitionManagement.get).mockResolvedValueOnce(undefined)
  else jest.mocked(agentDefinitionManagement.get).mockRejectedValueOnce(new Error('Agent definition is unavailable'))
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('Agent definition is unavailable')
  expect(onPreparationRejected.mock.calls).toEqual(outcome === 'absent' ? [['agent-unavailable']] : [])
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test.each([
  ['loadRecord', 'absent'], ['loadRecord', 'read failed'],
  ['loadResourceSummary', 'absent'], ['loadResourceSummary', 'read failed'],
] as const)('only a successful %s can confirm a missing source conversation (%s)', async (lookup, outcome) => {
  const onPreparationRejected = jest.fn(), scheduled = scheduledOptions({ onPreparationRejected })
  const read = jest.mocked(conversationPersistence[lookup])
  if (outcome === 'absent') read.mockResolvedValueOnce(undefined)
  else read.mockRejectedValueOnce(new Error('Conversation is unavailable'))
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('Conversation is unavailable')
  expect(onPreparationRejected.mock.calls).toEqual(outcome === 'absent' ? [['conversation-unavailable']] : [])
  expect(mockHydrateProviderKey).toHaveBeenCalledTimes(lookup === 'loadRecord' ? 0 : 1)
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test.each(['loadRecord', 'loadResourceSummary'] as const)('an interrupted %s cannot confirm a missing conversation', async lookup => {
  const controller = new AbortController(), onPreparationRejected = jest.fn()
  const scheduled = scheduledOptions({ signal: controller.signal, onPreparationRejected })
  const read = jest.mocked(conversationPersistence[lookup])
  read.mockImplementationOnce(async () => {
    controller.abort()
    return undefined
  })
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toMatchObject({ name: 'AbortError' })
  expect(read).toHaveBeenCalledWith(input.conversationId, controller.signal)
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(onPreparationRejected).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test('a resource change rejects the prepared session before dispatch without classifying a missing conversation', async () => {
  const onPreparationRejected = jest.fn(), onAdmissionStarted = jest.fn()
  const scheduled = scheduledOptions({ onPreparationRejected, onAdmissionStarted })
  jest.mocked(conversationPersistence.loadResourceSummary).mockResolvedValueOnce({ id: input.conversationId,
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }, knowledgeSources: [] })
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('resource scope has changed')
  expect(onPreparationRejected.mock.calls).toEqual([['conversation-scope-changed']])
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(onAdmissionStarted).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test('a stale schedule cannot start with different instructions at the same Agent ID and revision', async () => {
  const scheduled = scheduledOptions({ agentDefinitionDigest: sha256Hex(encodeAgentDefinition(definition)) })
  jest.mocked(agentDefinitionManagement.get).mockResolvedValue({ ...definition, instructions: 'Replacement from restore' })
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('The scheduled Agent definition has changed')
  expect(conversationPersistence.loadRecord).not.toHaveBeenCalled()
  expect(mockAssemble).not.toHaveBeenCalled()
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test('a changed Agent during scoped preparation never crosses the scheduling barrier', async () => {
  const onAdmissionStarted = jest.fn(), scheduled = scheduledOptions({ analysisOnly: true, onAdmissionStarted })
  mockForAgent.mockImplementationOnce(async () => {
    jest.mocked(agentDefinitionManagement.get).mockResolvedValue({ ...definition, allowedToolIds: [] })
    return readOnlySession
  })
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('The scheduled Agent definition has changed')
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(onAdmissionStarted).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test('analysis-only start forwards the restricted session selected by independentReadOnly binding', async () => {
  const onAdmissionStarted = jest.fn()
  await agentTaskRuntime.start(input, scheduledOptions({ analysisOnly: true, onAdmissionStarted }))
  expect(mockForAgent).toHaveBeenCalledTimes(1)
  expect(mockForAgent).toHaveBeenCalledWith(definition, { independentReadOnly: true })
  const frozenDefinition = mockForAgent.mock.calls[0][0]
  expect(frozenDefinition).not.toBe(definition)
  expect(Object.isFrozen(frozenDefinition)).toBe(true)
  expect(mockHarnessStart.mock.calls[0][0].modelOperationSession).toBe(readOnlySession)
  expect(mockForAgent.mock.invocationCallOrder[0]).toBeLessThan(onAdmissionStarted.mock.invocationCallOrder[0])
})

test('analysisOnly false keeps the original session without an independent binding', async () => {
  await agentTaskRuntime.start(input, scheduledOptions({ analysisOnly: false }))
  expect(mockForAgent).not.toHaveBeenCalled()
  expect(mockHarnessStart.mock.calls[0][0].modelOperationSession).toBe(unscopedSession)
})

test('analysis-only session without forAgent rejects explicitly rather than forwarding the broad session', async () => {
  jest.mocked(createConversationModelOperationSession).mockResolvedValueOnce(operationSession())
  const scheduled = scheduledOptions({ analysisOnly: true })
  await expect(agentTaskRuntime.start(input, scheduled)).rejects.toThrow('Analysis-only Agent tool binding is unavailable')
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
  expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
})

test('an already aborted scheduled start does not begin preparation', async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(agentTaskRuntime.start(input, scheduledOptions({ signal: controller.signal })))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(agentDefinitionManagement.get).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

test.each(['agent lookup', 'context preparation', 'scoped session', 'Agent recheck'] as const)(
  'abort during %s prevents late Harness dispatch', async stage => {
    const controller = new AbortController(), onAdmissionStarted = jest.fn()
    const entered = deferred<void>()
    const release = deferred<void>()
    if (stage === 'agent lookup' || stage === 'Agent recheck') {
      if (stage === 'Agent recheck') jest.mocked(agentDefinitionManagement.get).mockResolvedValueOnce(definition)
      jest.mocked(agentDefinitionManagement.get).mockImplementationOnce(async () => {
        entered.resolve(undefined); await release.promise; return definition
      })
    } else if (stage === 'context preparation') {
      mockAssemble.mockImplementationOnce(async () => {
        entered.resolve(undefined); await release.promise; return ok({ snapshot: context })
      })
    } else {
      mockForAgent.mockImplementationOnce(async () => {
        entered.resolve(undefined); await release.promise; return readOnlySession
      })
    }
    const started = agentTaskRuntime.start(input, scheduledOptions({ analysisOnly: true, signal: controller.signal, onAdmissionStarted }))
    await entered.promise
    controller.abort()
    release.resolve(undefined)
    await expect(started).rejects.toMatchObject({ name: 'AbortError' })
    expect(onAdmissionStarted).not.toHaveBeenCalled()
    expect(mockHarnessStart).not.toHaveBeenCalled()
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  },
)

test('abort while assertCurrent is pending prevents dispatch even when the recheck later resolves', async () => {
  const controller = new AbortController(), onAdmissionStarted = jest.fn()
  const entered = deferred<void>()
  const release = deferred<void>()
  const assertCurrent = jest.fn(async () => { entered.resolve(undefined); await release.promise })
  const started = agentTaskRuntime.start(input, scheduledOptions({ signal: controller.signal, assertCurrent, onAdmissionStarted }))
  await entered.promise
  controller.abort()
  release.resolve(undefined)
  await expect(started).rejects.toMatchObject({ name: 'AbortError' })
  expect(onAdmissionStarted).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
  expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
})

test.each(['foreground ownership lost', 'execution plan changed'])(
  'a post-preparation recheck rejecting %s prevents dispatch', async reason => {
    const assertCurrent = jest.fn(async () => { throw new Error(reason) }), onAdmissionStarted = jest.fn()
    await expect(agentTaskRuntime.start(input, scheduledOptions({ assertCurrent, onAdmissionStarted }))).rejects.toThrow(reason)
    expect(mockAssemble).toHaveBeenCalledTimes(1)
    expect(assertCurrent).toHaveBeenCalledTimes(1)
    expect(onAdmissionStarted).not.toHaveBeenCalled()
    expect(mockHarnessStart).not.toHaveBeenCalled()
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  },
)

test.each(['refusal', 'lost reply'] as const)('observes the Harness invocation before a %s, without claiming successful admission', async failure => {
  const onAdmissionStarted = jest.fn(), error = new Error('Synthetic Harness admission uncertainty')
  if (failure === 'refusal') mockHarnessStart.mockResolvedValueOnce(err('run_not_active', error.message))
  else mockHarnessStart.mockRejectedValueOnce(error)
  await expect(agentTaskRuntime.start(input, scheduledOptions({ onAdmissionStarted }))).rejects.toThrow(error.message)
  expect(onAdmissionStarted).toHaveBeenCalledTimes(1)
  expect(mockHarnessStart).toHaveBeenCalledTimes(1)
  expect(onAdmissionStarted.mock.invocationCallOrder[0]).toBeLessThan(mockHarnessStart.mock.invocationCallOrder[0])
})

test.each(['matching', 'different run', 'no proof', 'lost reply', 'accepted'] as const)(
  'forwards only a confirmed pre-creation refusal for this scheduled run (%s)', async scenario => {
    const onPreparationRejected = jest.fn()
    mockHarnessStart.mockImplementationOnce(async value => {
      if (scenario !== 'no proof') value.onPreparationRejected?.(scenario === 'different run' ? asAssistantRunId('other') : fixedRunId)
      if (scenario === 'lost reply') throw new Error('Synthetic lost reply')
      if (scenario === 'accepted') return ok({ id: fixedRunId, status: 'running' } as AssistantRun)
      return err('provider_failed', 'Synthetic preparation failure')
    })
    const started = agentTaskRuntime.start(input, scheduledOptions({ onPreparationRejected }))
    if (scenario === 'accepted') expect(await started).toMatchObject({ id: fixedRunId })
    else await expect(started).rejects.toThrow(scenario === 'lost reply' ? 'Synthetic lost reply' : 'Synthetic preparation failure')
    expect(onPreparationRejected).toHaveBeenCalledTimes(scenario === 'matching' ? 1 : 0)
  },
)

test.each(['during admission', 'after acceptance'] as const)(
  'driver abort %s never becomes Harness cancellation', async stage => {
    const controller = new AbortController()
    const entered = deferred<void>()
    const release = deferred<void>()
    const accepted = { id: fixedRunId, status: 'running' } as AssistantRun
    mockHarnessStart.mockImplementationOnce(async () => { entered.resolve(undefined); await release.promise; return ok(accepted) })
    const started = agentTaskRuntime.start(input, scheduledOptions({ signal: controller.signal }))
    await entered.promise
    if (stage === 'during admission') controller.abort()
    release.resolve(undefined)
    expect(await started).toBe(accepted)
    if (stage === 'after acceptance') controller.abort()
    await Promise.resolve()
    expect(mockHarnessStart.mock.calls[0][0]).not.toHaveProperty('cancellationSignal')
    expect(mockHarnessStart.mock.calls[0][0]).not.toHaveProperty('signal')
    expect(mockHarnessCancel).not.toHaveBeenCalled()
    expect(applicationAssistantRuntime.cancel).not.toHaveBeenCalled()
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  },
)

test('scheduled background opt-in is rejected before any preparation', async () => {
  const scheduled = scheduledOptions()
  await expect(agentTaskRuntime.start({ ...input, background: true }, scheduled))
    .rejects.toThrow('Scheduled tasks cannot enable background execution')
  expect(agentDefinitionManagement.get).not.toHaveBeenCalled()
  expect(scheduled.assertCurrent).not.toHaveBeenCalled()
  expect(mockHarnessStart).not.toHaveBeenCalled()
  expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
})

test.each([
  ['manual foreground', false, false],
  ['scheduled foreground', true, false],
  ['manual background', false, true],
] as const)('Harness refusal cleans up only explicit background opt-in: %s', async (_name, scheduled, background) => {
  mockHarnessStart.mockResolvedValueOnce(err('run_not_active', 'fixture admission refused'))
  await expect(agentTaskRuntime.start({ ...input, background }, scheduled ? scheduledOptions() : undefined))
    .rejects.toThrow('fixture admission refused')
  expect(mockHarnessStart).toHaveBeenCalledTimes(1)
  expect(jest.mocked(assistantExecutionHost.enableBackground).mock.calls).toEqual(background
    ? [[asAssistantRunId('run-manual-fixture'), true], [asAssistantRunId('run-manual-fixture'), false]] : [])
})

test('a rejected explicit background opt-in neither starts Harness nor disables an unacquired opt-in', async () => {
  jest.mocked(assistantExecutionHost.enableBackground).mockRejectedValueOnce(new Error('fixture opt-in unavailable'))
  await expect(agentTaskRuntime.start({ ...input, background: true })).rejects.toThrow('fixture opt-in unavailable')
  expect(jest.mocked(assistantExecutionHost.enableBackground).mock.calls).toEqual([[asAssistantRunId('run-manual-fixture'), true]])
  expect(mockHarnessStart).not.toHaveBeenCalled()
})

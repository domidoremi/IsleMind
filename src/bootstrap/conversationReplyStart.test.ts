import { initializeConversationReplyStart } from './conversationReplyStart'
import { assistantExecutionHost } from './assistantExecutionHostRuntime'
import { createConversationActionConfirmationController, type ConversationActionPendingAction } from '@/presentation/features/conversations/conversationActionConfirmationController'
import { startConversationAssistantReplyAfterHistoryProjection } from './conversationAssistantReplyStartRuntime'
import { resolveConversationChatWorkflowAssistantMessage } from './conversationChatWorkflowResolutionRuntime'
import { cancelConversationAssistantDetachedWork, conversationAssistantDetachedWorkRegistry } from './conversationAssistantDetachedWorkRegistry'
import { asAssistantRunId } from '@/core'
import type { ConversationMessageRuntime } from '@/presentation/features/conversations/conversationMessageRuntimeBinding'
import {
  CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { AssistantModelOperationSession, AssistantRun } from '@/modules/assistant-runtime'
import { createConversationRunUseCase, type ConversationRunProjection } from '@/modules/conversations'
import {
  finishConversationTaskActivityForMessage,
  pauseConversationTaskActivityForMessage,
  resumeConversationTaskActivityForMessage,
  type WorkflowRunLimits,
  type WorkflowStepToolRequest,
} from '@/modules/tasks'
import { lockConversation } from '@/services/conversationLock'
import type { Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'

let mockRuntime: ConversationMessageRuntime
let mockConversation: Conversation | undefined
let mockCurrentId: string | null
let mockProvider: AIProvider | undefined
let mockSettings: Settings
const mockHydrate = jest.fn()
const mockLatestRun = jest.fn()
const mockResume = jest.fn()
const mockPausedResume = jest.fn()
const mockCancelRun = jest.fn()
const mockBindTaskCancellation = jest.fn()
const mockReleaseTaskCancellation = jest.fn()
const mockRevalidatePausedRoute = jest.fn()
const mockStop = jest.fn()
const mockAddMessage = jest.fn()
const mockRemoveMessage = jest.fn()
const mockUpdateMessage = jest.fn()
const mockStartTask = jest.fn()
const mockStartWorkflow = jest.fn()
const mockSetActiveStream = jest.fn()
const mockClearActiveStream = jest.fn()
const mockSetError = jest.fn()
const mockCreateProjection = jest.fn()
const mockRecoverProjection = jest.fn()
const mockProject = jest.fn()
const mockActiveStream = jest.fn()
const mockLifecycle = jest.fn()
const mockSetStreaming = jest.fn()
const mockResetStreamingContent = jest.fn()
const mockClearStreaming = jest.fn()
const mockFlushStreaming = jest.fn()
const mockPersistStreaming = jest.fn()
const mockCommitStreamingText = jest.fn()
const mockCommitStreamingTraces = jest.fn()
const mockPersistStreamingText = jest.fn()
let mockActiveStreams: Map<string, boolean>
let mockLiveStreamingStore: typeof import('@/store/chatStreamingStore').useChatStreamingStore | undefined
let mockLiveTaskActivityRuntime: typeof import('@/modules/tasks/application/conversationTaskActivityRuntime') | undefined

jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({
  currentId: mockCurrentId,
  conversations: mockConversation ? [mockConversation] : [],
  addMessage: mockAddMessage, removeMessage: mockRemoveMessage,
  transitionMessageLifecycle: mockLifecycle, updateMessage: mockUpdateMessage, setError: mockSetError,
  commitStreamingContent: mockCommitStreamingText, commitStreamingTraceSnapshot: mockCommitStreamingTraces,
  persistStreamingContentSnapshot: mockPersistStreamingText, flushStreamingMessage: mockPersistStreaming,
}) } }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({
  providers: mockProvider ? [mockProvider] : [], settings: mockSettings, hydrateProviderKey: mockHydrate,
}) } }))
jest.mock('@/store/chatStreamingStore', () => ({ useChatStreamingStore: { getState: () => mockLiveStreamingStore?.getState() ?? ({
  activeStreams: mockActiveStreams, setStreaming: mockSetStreaming,
  resetContent: mockResetStreamingContent,
  commitStreamingText: mockCommitStreamingText, commitStreamingTraces: mockCommitStreamingTraces,
  clearStreaming: mockClearStreaming, flushStreamingMessage: mockFlushStreaming,
}) } }))
jest.mock('@/presentation/features/conversations/conversationMessageRuntimeBinding', () => ({
  bindConversationMessageRuntime: (runtime: ConversationMessageRuntime) => { mockRuntime = runtime },
  releaseConversationMessageRuntime: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/plainChatProjection', () => ({
  createPlainChatProjection: (...args: unknown[]) => mockCreateProjection(...args),
  recoverChatProjection: (...args: unknown[]) => mockRecoverProjection(...args),
}))
jest.mock('@/bootstrap/conversationRuntime', () => ({
  resumeConversationModelOperation: (...args: unknown[]) => mockResume(...args),
  resumePausedConversationRun: (...args: unknown[]) => mockPausedResume(...args),
  cancelConversationResponseRun: (...args: unknown[]) => mockCancelRun(...args),
  getLatestConversationResponseRun: (...args: unknown[]) => mockLatestRun(...args),
}))
jest.mock('@/bootstrap/providerChatResolutionRuntime', () => ({
  providerChatResolutionRuntime: { revalidate: (...args: unknown[]) => mockRevalidatePausedRoute(...args) },
}))
jest.mock('@/services/chatStreamLifecycle', () => ({
  getActiveStream: (...args: unknown[]) => mockActiveStream(...args),
  clearActiveStream: (...args: unknown[]) => mockClearActiveStream(...args),
  setActiveStream: (...args: unknown[]) => mockSetActiveStream(...args), registerStreamAborter: jest.fn(),
  registerStreamStateCleaner: jest.fn(),
}))
jest.mock('@/bootstrap/assistantExecutionHostRuntime', () => ({ assistantExecutionHost: { prepareUserResume: jest.fn() } }))
jest.mock('@/modules/tasks', () => ({
  bindConversationTaskActivityCancellation: (...args: unknown[]) => mockBindTaskCancellation(...args),
  finishConversationTaskActivityForMessage: jest.fn(),
  pauseConversationTaskActivityForMessage: jest.fn(), resumeConversationTaskActivityForMessage: jest.fn(),
  resolveWorkflowRunLimitsFromSettings: jest.fn(), startConversationTaskActivity: (...args: unknown[]) => mockStartTask(...args),
}))
jest.mock('@/bootstrap/conversationChatWorkflowResolutionRuntime', () => ({ resolveConversationChatWorkflowAssistantMessage: jest.fn() }))
jest.mock('@/bootstrap/knowledgeContextRuntime', () => ({ retrieveConversationKnowledgeContextInLocalJob: jest.fn() }))
jest.mock('@/bootstrap/chatWorkflowRuntime', () => ({ createChatWorkflowRuntime: () => ({ start: mockStartWorkflow }) }))
jest.mock('@/bootstrap/conversationAssistantReplyStartRuntime', () => ({ startConversationAssistantReplyAfterHistoryProjection: jest.fn(async () => {}) }))
jest.mock('@/bootstrap/workflowSkills', () => ({
  extractWorkflowDefinitionsFromSkillSnapshot: () => [], listBlockedWorkflowStatesForSkillSnapshot: jest.fn(),
  listEnabledWorkflowIdsForSkillSnapshot: jest.fn(), saveApprovedWorkflowSkillSuggestion: jest.fn(),
}))
jest.mock('@/bootstrap/workflowSearchToolAdmission', () => ({ filterLocalSearchToolManifests: jest.fn() }))
jest.mock('@/bootstrap/conversationToolCatalog', () => ({ listConversationToolManifests: jest.fn(), resolveConversationTool: jest.fn() }))
jest.mock('@/bootstrap/tavernWorkspace', () => ({ resolveChatWorkspaceReviewRuntime: jest.fn() }))
jest.mock('@/presentation/features/conversations/chatWorkspaceReviewCommand', () => ({
  bindChatWorkspaceReviewRuntime: jest.fn(), releaseChatWorkspaceReviewRuntime: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({ stopConversationMessage: (...args: unknown[]) => mockStop(...args) }))
jest.mock('@/services/chatErrorUtils', () => ({ classifyChatError: jest.fn(), toUserFacingError: (message: string) => message }))
jest.mock('@/services/chatMessageUtils', () => ({ normalizeUserContent: (content: string) => content.trim() }))
jest.mock('@/services/tokenUsage', () => ({ buildEstimatedUsage: jest.fn(), estimateTextTokens: jest.fn() }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

const identity = { continuationToken: 'reviewed-token', continuationDigest: 'reviewed-digest' }
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}
const deletionStates = ['still locked', 'completed'] as const
function beginDeletion(state: (typeof deletionStates)[number]) {
  const unlock = lockConversation(mockConversation!.id)
  if (state === 'completed') {
    mockConversation = undefined
    unlock()
  }
  return unlock
}
function response(): Message {
  return mockConversation!.messages[0]
}
function resume(signal?: AbortSignal) {
  return mockRuntime.resumePendingModelOperation!('conversation', 'response', 'run', true, identity, signal)
}
function event(status: AssistantRun['status'] = 'running'): Parameters<ConversationRunProjection>[0] {
  return {
    conversationId: 'conversation',
    run: { id: 'run', conversationId: 'conversation', responseMessageId: 'response', status } as AssistantRun,
    journalEntry: {
      schema: 'islemind.assistant-run-journal-entry.v1', runId: 'run' as AssistantRun['id'], sequence: 1,
      occurredAt: 2, type: status === 'running' ? 'run.confirmation-resolved' : 'run.succeeded',
    },
  }
}
beforeAll(() => initializeConversationReplyStart())
beforeEach(() => {
  jest.clearAllMocks()
  mockLiveStreamingStore = undefined
  mockLiveTaskActivityRuntime = undefined
  mockCurrentId = 'conversation'
  mockConversation = {
    id: 'conversation', title: 'Review', providerId: 'provider', model: 'reviewed-model',
    systemPrompt: '', temperature: 0, maxTokens: 128, createdAt: 1, updatedAt: 1,
    enabledTools: ['fixture.read'], knowledgeSources: ['reviewed-source'],
    messages: [{ id: 'response', role: 'assistant', content: '', status: 'streaming', timestamp: 1,
      responseLifecycle: { stage: 'tool_calling', startedAt: 1, stageStartedAt: 1, history: [] },
      reasoning: [{ id: 'pending', type: 'system', title: 'Review', status: 'running',
        metadata: { pendingModelOperationRunId: 'run' } }] }],
  }
  mockProvider = { id: 'provider', type: 'openai', name: 'Fixture', apiKey: '', enabled: true,
    baseUrl: 'https://fixture.invalid/v1', models: ['reviewed-model'] }
  mockSettings = { mcpEnabled: true, webSearchEnabled: false } as Settings
  mockActiveStreams = new Map()
  mockHydrate.mockImplementation(async () => ({ ...mockProvider!, apiKey: 'local-fixture-key' }))
  mockLatestRun.mockResolvedValue({
    id: 'run', conversationId: 'conversation', responseMessageId: 'response', status: 'awaiting-confirmation',
    providerId: 'provider', model: 'reviewed-model', pendingModelOperation: { ...identity },
  })
  mockActiveStream.mockReturnValue(undefined)
  mockSetActiveStream.mockImplementation((_id, handle) => mockActiveStream.mockReturnValue(handle))
  mockClearActiveStream.mockImplementation(() => mockActiveStream.mockReturnValue(undefined))
  mockStartWorkflow.mockReturnValue({ runId: 'workflow-run', completion: Promise.resolve({ ok: true, value: { status: 'succeeded' } }) })
  mockAddMessage.mockImplementation(() => undefined)
  mockRemoveMessage.mockImplementation(() => undefined)
  mockResume.mockResolvedValue(false)
  mockPausedResume.mockResolvedValue(false)
  mockCancelRun.mockResolvedValue({ status: 'cancelled' })
  mockBindTaskCancellation.mockReturnValue(mockReleaseTaskCancellation)
  jest.mocked(finishConversationTaskActivityForMessage).mockReset()
  jest.mocked(pauseConversationTaskActivityForMessage).mockReset()
  jest.mocked(resumeConversationTaskActivityForMessage).mockReset()
  mockRevalidatePausedRoute.mockResolvedValue(undefined)
  mockProject.mockResolvedValue(undefined)
  mockRecoverProjection.mockResolvedValue(undefined)
  mockFlushStreaming.mockResolvedValue(undefined)
  mockPersistStreaming.mockResolvedValue(undefined)
  mockCreateProjection.mockImplementation(input => {
    mockLifecycle(input.conversation.id, input.assistantMessageId, 'waiting')
    return mockProject
  })
})
afterEach(() => {
  mockLiveTaskActivityRuntime?.clearConversationTaskActivitiesForTest()
  mockLiveTaskActivityRuntime = undefined
  mockLiveStreamingStore?.getState().clearAllStreaming()
  mockLiveStreamingStore = undefined
  jest.useRealTimers()
})

function setupPausedResponse() {
  response().reasoning = []
  response().responseLifecycle = {
    stage: 'paused', startedAt: 1, stageStartedAt: 2,
    history: [{ stage: 'paused', startedAt: 2, traceId: 'harness-pause-v1:run:9' }],
  }
  const run = {
    id: 'run', conversationId: 'conversation', responseMessageId: 'response', status: 'paused',
    engineVersion: 'islemind.harness.v1', journalSequence: 9, providerId: 'provider', model: 'reviewed-model',
    lifecycleCheckpoint: { phase: 'provider', recovery: 'resumable', request: {
      conversationId: 'conversation', providerId: 'provider', model: 'reviewed-model',
    } },
  }
  mockLatestRun.mockResolvedValue(run)
  mockCreateProjection.mockImplementation(() => mockProject)
  return run
}
function resumePause(signal?: AbortSignal) {
  return mockRuntime.resumePausedResponse!('conversation', 'response', { runId: 'run', journalSequence: 9 }, signal)
}
function resumedEvent(): Parameters<ConversationRunProjection>[0] {
  const next = event()
  return { ...next, run: { ...next.run, journalSequence: 10 }, journalEntry: { ...next.journalEntry!, sequence: 10, type: 'run.resumed' } }
}

function setupPausedTaskActivity() {
  const runtime = jest.requireActual<typeof import('@/modules/tasks/application/conversationTaskActivityRuntime')>(
    '@/modules/tasks/application/conversationTaskActivityRuntime',
  )
  mockLiveTaskActivityRuntime = runtime
  runtime.clearConversationTaskActivitiesForTest()
  mockBindTaskCancellation.mockImplementation(runtime.bindConversationTaskActivityCancellation)
  jest.mocked(finishConversationTaskActivityForMessage).mockImplementation(runtime.finishConversationTaskActivityForMessage)
  jest.mocked(pauseConversationTaskActivityForMessage).mockImplementation(runtime.pauseConversationTaskActivityForMessage)
  jest.mocked(resumeConversationTaskActivityForMessage).mockImplementation(runtime.resumeConversationTaskActivityForMessage)
  const projection = jest.requireActual<typeof import('@/presentation/features/conversations/plainChatProjection')>(
    '@/presentation/features/conversations/plainChatProjection',
  )
  mockCreateProjection.mockImplementation(projection.createPlainChatProjection)
  const activity = runtime.startConversationTaskActivity({ conversationId: 'conversation', messageId: 'response' }, 1)
  runtime.pauseConversationTaskActivityForMessage('conversation', 'response', 2)
  return { runtime, activity, request: { activityId: activity.id, conversationId: 'conversation', messageId: 'response' } }
}

describe.each(['ordinary', 'workflow', 'workflow fallback'] as const)('%s startup feedback', kind => {
  it.each(['selected', 'switched', 'restored'] as const)('only shows late failures in the original chat (%s)', async state => {
    const ready = deferred<void>()
    const fail = async () => { await ready.promise; throw new Error('reply failed') }
    const ordinary = jest.mocked(startConversationAssistantReplyAfterHistoryProjection)
    if (kind === 'workflow') mockStop.mockImplementationOnce(fail)
    else ordinary.mockImplementationOnce(fail)
    await mockRuntime.dispatchAfterUserProjection({ conversation: mockConversation!, content: 'Question',
      requestedOutput: kind === 'ordinary' ? 'reply' : 'work-artifact' })
    if (kind === 'workflow fallback') {
      await new Promise<void>(resolve => setImmediate(resolve))
      const [{ executor, cancellationSignal }] = mockStartWorkflow.mock.calls[0]
      jest.mocked(resolveConversationChatWorkflowAssistantMessage).mockResolvedValueOnce({
        handled: false, reply: { handled: false, content: '', status: 'skipped', traces: [] },
      })
      await executor.execute({ run: { id: 'workflow-run' }, signal: cancellationSignal })
    }
    expect(kind === 'workflow' ? mockStop : ordinary).toHaveBeenCalledTimes(1)
    if (state === 'switched') mockCurrentId = 'other-chat'
    if (state === 'restored') await withConversationStoreRestore(async () => {
      mockConversation = { ...mockConversation!, messages: [] }
    })
    ready.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockSetError).toHaveBeenCalledTimes(state === 'selected' ? 1 : 0)
    if (state === 'selected') expect(mockSetError).toHaveBeenCalledWith(expect.stringContaining('reply failed'))
  })
})

it.each(['selected', 'switched'] as const)('keeps workflow failures on the original message (%s)', async state => {
  const completion = deferred<{ ok: false; error: Error }>()
  mockAddMessage.mockImplementationOnce((_id, message) => {
    mockConversation = { ...mockConversation!, messages: [message] }
  })
  mockStartWorkflow.mockReturnValueOnce({ runId: 'workflow-run', completion: completion.promise })
  const reply = mockRuntime.startConfirmedWorkflowReply(mockConversation!, 'Question', {
    explicitToolRequest: { toolId: 'fixture.read' }, limits: {}, userConfirmed: true,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(mockStartWorkflow).toHaveBeenCalledTimes(1)
  if (state === 'switched') mockCurrentId = 'other-chat'
  completion.resolve({ ok: false, error: new Error('workflow failed') })
  await reply
  expect(mockUpdateMessage).toHaveBeenCalledWith('conversation', mockAddMessage.mock.calls[0][1].id,
    expect.objectContaining({ status: 'error', content: 'workflow failed' }))
  expect(mockSetError.mock.calls).toEqual(state === 'selected' ? [['workflow failed']] : [])
})

it.each(['selected', 'switched'] as const)('projects a durable workflow pause before completion without replay or terminal output (%s)', async state => {
  const completion = deferred<{ ok: true; value: AssistantRun }>()
  mockAddMessage.mockImplementationOnce((_id, message) => {
    mockConversation = { ...mockConversation!, messages: [...mockConversation!.messages, message] }
  })
  const runId = asAssistantRunId('workflow-run')
  mockStartWorkflow.mockReturnValueOnce({ runId, completion: completion.promise })
  const actual = jest.requireActual<typeof import('@/presentation/features/conversations/plainChatProjection')>(
    '@/presentation/features/conversations/plainChatProjection',
  )
  mockCreateProjection.mockImplementation(actual.createPlainChatProjection)
  const starting = mockRuntime.startConfirmedWorkflowReply(mockConversation!, 'Question', {
    explicitToolRequest: { toolId: 'fixture.read' }, limits: {}, userConfirmed: true,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  const [input] = mockStartWorkflow.mock.calls[0]
  const paused = {
    run: { ...event('paused').run, id: runId, responseMessageId: input.responseMessageId },
    journalEntry: { ...event('paused').journalEntry!, runId, type: 'run.paused' as const },
  }
  if (state === 'switched') mockCurrentId = 'other-chat'
  expect(input.projection).toEqual(expect.any(Function))
  await input.projection({ run: { ...paused.run, status: 'running' } })
  await input.projection({ run: { ...paused.run, status: 'succeeded', result: { outputText: 'Do not replace workflow output', streamEventCount: 0 } } })
  expect(mockCreateProjection).not.toHaveBeenCalled()
  await input.projection(paused)
  expect(mockLifecycle).toHaveBeenLastCalledWith('conversation', input.responseMessageId, 'paused', {
    at: paused.journalEntry.occurredAt, summary: 'agentTasks.status.paused', traceId: 'harness-pause:workflow-run',
  })
  expect(mockFlushStreaming).toHaveBeenCalledTimes(1)
  expect(mockPersistStreaming).toHaveBeenCalledTimes(1)
  expect(mockActiveStream().messageId).toBe(input.responseMessageId)
  expect(mockActiveStream().controller.signal).toBe(input.cancellationSignal)
  expect(mockUpdateMessage).not.toHaveBeenCalled()
  expect(mockResume).not.toHaveBeenCalled()
  expect(mockPausedResume).not.toHaveBeenCalled()
  expect(resolveConversationChatWorkflowAssistantMessage).not.toHaveBeenCalled()
  completion.resolve({ ok: true, value: paused.run })
  await starting
  expect(mockActiveStream()).toBeUndefined()
  expect(mockClearActiveStream).toHaveBeenCalledTimes(1)
  expect(mockSetError).not.toHaveBeenCalled()
  expect(mockStartWorkflow).toHaveBeenCalledTimes(1)
})

it.each(['aborted', 'restored', 'replaced', 'locked', 'settled'] as const)('ignores a workflow pause after its owner is %s', async change => {
  const completion = deferred<{ ok: true; value: AssistantRun }>()
  mockAddMessage.mockImplementationOnce((_id, message) => {
    mockConversation = { ...mockConversation!, messages: [...mockConversation!.messages, message] }
  })
  const runId = asAssistantRunId('workflow-run')
  mockStartWorkflow.mockReturnValueOnce({ runId, completion: completion.promise })
  const starting = mockRuntime.startConfirmedWorkflowReply(mockConversation!, 'Question', {
    explicitToolRequest: { toolId: 'fixture.read' }, limits: {}, userConfirmed: true,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  const [input] = mockStartWorkflow.mock.calls[0]
  const paused = { run: { ...event('paused').run, id: runId } }
  let unlock: (() => void) | undefined
  try {
    if (change === 'aborted') mockActiveStream().controller.abort()
    if (change === 'restored') await withConversationStoreRestore(async () => undefined)
    if (change === 'replaced') mockActiveStream.mockReturnValue({ controller: new AbortController(), messageId: input.responseMessageId })
    if (change === 'locked') unlock = lockConversation('conversation')
    if (change === 'settled') { completion.resolve({ ok: true, value: paused.run }); await starting }
    expect(input.projection).toEqual(expect.any(Function))
    await input.projection(paused)
    expect(mockCreateProjection).not.toHaveBeenCalled()
    expect(mockLifecycle.mock.calls.some(([, , stage]) => stage === 'paused')).toBe(false)
  } finally {
    unlock?.()
    completion.resolve({ ok: true, value: paused.run })
    await starting
  }
})

function setupWorkflowConfirmation() {
  const action: ConversationActionPendingAction<WorkflowStepToolRequest> = {
    id: 'pending-tool', confirmable: true, resumeToolRequest: { toolId: 'fixture.read' },
  }
  mockConversation = { ...mockConversation!, messages: [
    { id: 'user', role: 'user', content: 'Reviewed request', status: 'done', timestamp: 1 },
    { id: 'response', role: 'assistant', content: 'Confirmation required', status: 'done', timestamp: 2 },
  ] }
  mockAddMessage.mockImplementation((_id, message: Message) => {
    mockConversation = { ...mockConversation!, messages: [...mockConversation!.messages, message] }
  })
  mockRemoveMessage.mockImplementation((_id, messageId: string) => {
    mockConversation = { ...mockConversation!, messages: mockConversation!.messages.filter(message => message.id !== messageId) }
  })
  return createConversationActionConfirmationController<
    WorkflowStepToolRequest, typeof action, { id: string }, Partial<WorkflowRunLimits>
  >({
    getConversation: () => mockConversation,
    getPendingAction: message => message.id === 'response' ? action : undefined,
    listToolManifests: async () => [{ id: 'fixture.read' }],
    resolveConfirmedTool: ({ manifests }) => manifests[0],
    getRunLimits: () => ({}), stopConversation: mockStop, removeMessage: mockRemoveMessage,
    startWorkflowReply: (...args) => mockRuntime.startConfirmedWorkflowReply(...args),
  })
}

it('keeps the original workflow confirmation retryable after foreground admission rejects', async () => {
  const controller = setupWorkflowConfirmation()
  jest.mocked(assistantExecutionHost.prepareUserResume).mockImplementationOnce(() => { throw new Error('Resume requires a visible Activity') })
  await expect(controller.confirm('conversation', 'response')).rejects.toThrow('Resume requires a visible Activity')
  expect(mockConversation!.messages.map(message => message.id)).toEqual(['user', 'response'])
  expect(mockRemoveMessage).not.toHaveBeenCalled()
  expect(mockAddMessage).not.toHaveBeenCalled()
  expect(mockStartWorkflow).not.toHaveBeenCalled()

  await expect(controller.confirm('conversation', 'response')).resolves.toBe(true)
  expect(mockConversation!.messages.map(message => message.id)).toEqual(['user', mockAddMessage.mock.calls[0][1].id])
  expect(mockRemoveMessage).toHaveBeenCalledTimes(1)
  expect(mockStartWorkflow).toHaveBeenCalledTimes(1)
  expect(mockStartWorkflow.mock.calls[0][0].conversationMessageIds).toEqual(['user'])
})

it.each(['departure', 'restore', 'new turn'] as const)('keeps a workflow confirmation when %s occurs during the starter Stop', async change => {
  const controller = setupWorkflowConfirmation()
  const stopped = deferred<void>()
  mockStop.mockResolvedValueOnce(undefined).mockReturnValueOnce(stopped.promise)
  const lifetime = new AbortController()
  let revisionCurrent = true
  const attempt = controller.confirm('conversation', 'response', lifetime.signal, () => revisionCurrent)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(mockStop).toHaveBeenCalledTimes(2)
  if (change === 'departure') lifetime.abort()
  else if (change === 'restore') revisionCurrent = false
  else mockConversation = { ...mockConversation!, messages: [...mockConversation!.messages,
    { id: 'new-user', role: 'user', content: 'New request', status: 'done', timestamp: 3 }] }
  stopped.resolve()
  const outcome = await attempt.catch(error => error)
  if (change === 'new turn') expect(outcome).toBeInstanceOf(Error)
  else expect(outcome).toBe(false)
  expect(mockConversation!.messages.some(message => message.id === 'response')).toBe(true)
  expect(mockRemoveMessage).not.toHaveBeenCalled()
  expect(mockAddMessage).not.toHaveBeenCalled()
  expect(mockStartWorkflow).not.toHaveBeenCalled()
})

it.each(deletionStates)('does not start a structured reply when history deletion is %s after Stop settles', async state => {
  const stop = deferred<void>()
  mockStop.mockReturnValueOnce(stop.promise)
  const attempt = mockRuntime.startConfirmedWorkflowReply(mockConversation!, 'fixture request', {
    explicitToolRequest: { toolId: 'fixture.read' }, limits: {}, userConfirmed: true,
  })
  expect(mockStop).toHaveBeenCalledWith('conversation')
  const unlock = beginDeletion(state)
  try {
    stop.resolve()
    await expect(attempt).resolves.toBeUndefined()
    expect(mockAddMessage).not.toHaveBeenCalled()
    expect(mockStartTask).not.toHaveBeenCalled()
    expect(mockSetActiveStream).not.toHaveBeenCalled()
    expect(mockLifecycle).not.toHaveBeenCalled()
    expect(mockStartWorkflow).not.toHaveBeenCalled()
  } finally {
    unlock()
  }
})

it.each(['in progress', 'already completed'] as const)('does not start a structured reply when restore is %s after Stop settles', async state => {
  const stop = deferred<void>()
  const gateEntered = deferred<void>()
  const finishRestore = deferred<void>()
  const original: Conversation = {
    ...mockConversation!, messages: [{ id: 'original-user', role: 'user', content: 'Original request', timestamp: 1, status: 'done' }],
  }
  mockConversation = original
  mockStop.mockReturnValueOnce(stop.promise)
  mockStartWorkflow.mockReturnValueOnce({ runId: 'unexpected-start', completion: Promise.resolve({ ok: true }) })
  const attempt = mockRuntime.startConfirmedWorkflowReply(original, 'Original request', {
    explicitToolRequest: { toolId: 'fixture.read' }, limits: {}, userConfirmed: true,
  })
  const restoring = withConversationStoreRestore(async () => {
    gateEntered.resolve()
    await finishRestore.promise
    mockConversation = { ...original, messages: [{ ...original.messages[0], id: 'restored-user', content: 'Restored history' }] }
  })
  try {
    expect(mockStop).toHaveBeenCalledWith(original.id)
    await gateEntered.promise
    if (state === 'already completed') {
      finishRestore.resolve()
      await restoring
    }
    stop.resolve()
    await expect(attempt).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
    expect(mockAddMessage).not.toHaveBeenCalled()
    expect(mockStartTask).not.toHaveBeenCalled()
    expect(mockSetActiveStream).not.toHaveBeenCalled()
    expect(mockStartWorkflow).not.toHaveBeenCalled()
  } finally {
    stop.resolve()
    finishRestore.resolve()
    await Promise.allSettled([attempt, restoring])
    mockStartWorkflow.mockReset()
  }
})

it.each(['removed before Stop', 'removed during Stop', 'prior document removed', 'newer turn', 'unchanged'] as const)(
  'binds a structured document reply to its submitted history: %s', async change => {
    const stop = deferred<void>()
    if (change !== 'removed before Stop') mockStop.mockReturnValueOnce(stop.promise)
    const documentTurn = (id: string, body: string): Message => ({
      id, role: 'user', content: 'Summarize this document', timestamp: 2, status: 'done',
      attachments: [{ id: `saved-document:${id}`, type: 'text', uri: '', name: 'Report', mimeType: 'text/plain', size: body.length,
        textSnapshot: { schema: 'islemind.document-attachment.v1', documentId: id, revision: 'v2', title: 'Report', text: body, updatedAt: 2 } }],
    })
    const older = documentTurn('older', 'Earlier document content')
    const submitted = documentTurn('submitted', 'Exact committed V2')
    const previousStream = response()
    const conversation = { ...mockConversation!, messages: [older, previousStream, submitted] }
    mockConversation = conversation
    const dispatch = mockRuntime.dispatchAfterUserProjection({
      conversation, content: submitted.content, attachments: submitted.attachments, requestedOutput: 'work-artifact',
    })
    if (change === 'removed before Stop') mockConversation = { ...conversation, messages: [older, previousStream] }
    await dispatch
    if (change === 'removed during Stop') mockConversation = { ...conversation, messages: [older, previousStream] }
    if (change === 'prior document removed') mockConversation = { ...conversation, messages: [previousStream, submitted] }
    if (change === 'newer turn') mockConversation = { ...conversation, messages: [...conversation.messages, documentTurn('newer', 'New turn')] }
    if (change === 'unchanged') mockConversation = { ...conversation, messages: [older, { ...previousStream, status: 'cancelled' }, submitted] }
    stop.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(mockStop).toHaveBeenCalledTimes(change === 'removed before Stop' ? 0 : 1)
    if (change !== 'unchanged') {
      expect(mockStartWorkflow).not.toHaveBeenCalled()
      expect(mockAddMessage).not.toHaveBeenCalled()
      expect(mockStartTask).not.toHaveBeenCalled()
      expect(mockSetError).toHaveBeenCalledWith('chat.replyStartFailedAfterSave')
      return
    }

    expect(mockStartWorkflow).toHaveBeenCalledTimes(1)
    const [{ executor, cancellationSignal, requestMessageId }] = mockStartWorkflow.mock.calls[0]
    expect(requestMessageId).toBe(submitted.id)
    const resolve = jest.mocked(resolveConversationChatWorkflowAssistantMessage).mockResolvedValueOnce({
      handled: false, reply: { handled: false, content: '', status: 'skipped', traces: [] },
    })
    await executor.execute({ run: { id: 'workflow-run' }, signal: cancellationSignal })
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('"documentId":"submitted","revision":"v2","text":"Exact committed V2"'),
    }))
  },
)

describe.each(['paused response', 'pending approval'] as const)('%s', kind => {
  const attemptResume = kind === 'paused response' ? resumePause : resume
  const runtimeResume = kind === 'paused response' ? mockPausedResume : mockResume

  it('rejects a resume during store restore before looking up the run', async () => {
    if (kind === 'paused response') setupPausedResponse()
    await expect(withConversationStoreRestore(() => attemptResume())).resolves.toBe(false)
    expect(mockLatestRun).not.toHaveBeenCalled()
    expect(mockHydrate).not.toHaveBeenCalled()
    expect(runtimeResume).not.toHaveBeenCalled()
  })

  it('skips provider hydration when restore starts during the run lookup', async () => {
    if (kind === 'paused response') setupPausedResponse()
    const attempt = attemptResume()
    expect(mockLatestRun).toHaveBeenCalledTimes(1)
    await withConversationStoreRestore(async () => undefined)
    await expect(attempt).resolves.toBe(false)
    expect(mockHydrate).not.toHaveBeenCalled()
    expect(runtimeResume).not.toHaveBeenCalled()
  })

  it('allows a new resume while a pre-restore credential read is still pending', async () => {
    if (kind === 'paused response') setupPausedResponse()
    const previous = deferred<AIProvider>(), current = deferred<AIProvider>()
    mockHydrate.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
    runtimeResume.mockResolvedValueOnce(true)
    const first = attemptResume()
    await Promise.resolve()
    expect(mockHydrate).toHaveBeenCalledTimes(1)
    await withConversationStoreRestore(async () => { mockConversation = JSON.parse(JSON.stringify(mockConversation)) })
    const second = attemptResume()
    try {
      await Promise.resolve()
      expect(mockHydrate).toHaveBeenCalledTimes(2)
      previous.resolve(mockProvider!)
      await expect(first).resolves.toBe(false)
      expect(runtimeResume).not.toHaveBeenCalled()
      await expect(attemptResume()).resolves.toBe(false)
      expect(mockHydrate).toHaveBeenCalledTimes(2)
      current.resolve(mockProvider!)
      await expect(second).resolves.toBe(true)
      expect(runtimeResume).toHaveBeenCalledTimes(1)
    } finally {
      previous.resolve(mockProvider!)
      current.resolve(mockProvider!)
      await Promise.allSettled([first, second])
    }
  })

  it('cancels a resume before a late persisted event can update identical restored history', async () => {
    if (kind === 'paused response') setupPausedResponse()
    const caller = new AbortController()
    runtimeResume.mockImplementationOnce(async input => {
      await withConversationStoreRestore(async () => { mockConversation = JSON.parse(JSON.stringify(mockConversation)) })
      expect(input.cancellationSignal.aborted).toBe(true)
      await input.projection(event('cancelled'))
      return false
    })
    await expect(attemptResume(caller.signal)).resolves.toBe(false)
    expect(runtimeResume).toHaveBeenCalledTimes(1)
    expect(caller.signal.aborted).toBe(false)
    expect(mockRecoverProjection).not.toHaveBeenCalled()
    expect(mockFlushStreaming).not.toHaveBeenCalled()
  })

  it.each(deletionStates)('does not resume when history deletion is %s after credential hydration', async state => {
    if (kind === 'paused response') setupPausedResponse()
    const hydrationStarted = deferred<string>()
    const hydrated = deferred<AIProvider>()
    const credential = { ...mockProvider!, apiKey: 'local-fixture-key' }
    mockHydrate.mockImplementationOnce(providerId => {
      hydrationStarted.resolve(providerId)
      return hydrated.promise
    })
    const attempt = kind === 'paused response' ? resumePause() : resume()
    await expect(Promise.race([hydrationStarted.promise, attempt])).resolves.toBe('provider')
    const unlock = beginDeletion(state)
    try {
      hydrated.resolve(credential)
      await expect(attempt).resolves.toBe(false)
      expect(mockPausedResume).not.toHaveBeenCalled()
      expect(mockResume).not.toHaveBeenCalled()
      expect(mockCreateProjection).not.toHaveBeenCalled()
      expect(mockSetActiveStream).not.toHaveBeenCalled()
      expect(mockSetStreaming).not.toHaveBeenCalled()
      expect(mockLifecycle).not.toHaveBeenCalled()
    } finally {
      unlock()
    }
  })
})

it('does not turn a paused click or credential restoration into unacknowledged generation', async () => {
  setupPausedResponse()
  expect(mockPausedResume).not.toHaveBeenCalled()
  await expect(resumePause()).resolves.toBe(false)
  expect(mockPausedResume).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run', responseMessageId: 'response', expectedJournalSequence: 9 }))
  expect(mockSetActiveStream).not.toHaveBeenCalled()
  expect(mockSetStreaming).not.toHaveBeenCalled()
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockBindTaskCancellation).not.toHaveBeenCalled()
  expect(response().responseLifecycle?.stage).toBe('paused')
})

it('keeps the preferred model while restoring the actual durable checkpoint route', async () => {
  const run = setupPausedResponse()
  run.model = 'actual-model'
  run.lifecycleCheckpoint.request.model = 'actual-model'
  await resumePause()
  expect(mockPausedResume.mock.calls[0][0].conversation.model).toBe('actual-model')
  expect(mockPausedResume.mock.calls[0][0].provider.apiKey).toBe('local-fixture-key')
  expect(mockConversation!.model).toBe('reviewed-model')
  expect(response().completedAt).toBeUndefined()
})

const scopedPauseRoute = {
  schema: 'islemind.assistant-run-route-details.v1', attemptId: 'original-attempt',
  scope: { scopeId: 'provider-scope', epoch: 'original-epoch' },
  credentialSource: { kind: 'group', groupId: 'original-slot' },
  protocolAdapterId: 'openai-chat', endpointVariant: 'direct',
} as const

it.each(['changed-scope', 'missing-scope'] as const)('keeps a paused reply intact if its observed route has %s', async variant => {
  const run = setupPausedResponse()
  Object.assign(run, { routeDetails: { ...scopedPauseRoute, ...(variant === 'missing-scope' ? { scope: undefined } : {}) } })
  await expect(resumePause()).resolves.toBe(false)
  expect(mockRevalidatePausedRoute).toHaveBeenCalledTimes(variant === 'missing-scope' ? 0 : 1)
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockPausedResume).not.toHaveBeenCalled()
  expect(mockSetActiveStream).not.toHaveBeenCalled()
  expect(response().responseLifecycle?.stage).toBe('paused')
})

it('continues on the scoped producing slot rather than the current preferred key', async () => {
  Object.assign(setupPausedResponse(), { routeDetails: scopedPauseRoute })
  const provider = { ...mockProvider!, apiKey: 'original-slot-fixture', apiKeySource: scopedPauseRoute.credentialSource }
  mockRevalidatePausedRoute.mockResolvedValueOnce({ provider })
  mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
  await expect(resumePause()).resolves.toBe(true)
  const [constraint, validation] = mockRevalidatePausedRoute.mock.calls[0]
  expect(constraint).toMatchObject({ scope: scopedPauseRoute.scope, identity: { providerId: 'provider', model: 'reviewed-model',
    credentialSource: scopedPauseRoute.credentialSource, endpointVariant: scopedPauseRoute.endpointVariant,
    protocolAdapterId: scopedPauseRoute.protocolAdapterId } })
  expect(validation).toMatchObject({ targetCredentialGroupId: 'original-slot', allowFallback: false })
  const input = mockPausedResume.mock.calls[0][0]
  expect(input.provider).toEqual(provider)
  expect(input.executionConstraint).toEqual(constraint)
  expect(input.isSelectionPolicyCurrent()).toBe(true)
  mockSettings.webSearchEnabled = true
  expect(input.isSelectionPolicyCurrent()).toBe(false)
  await input.onSettled({ ok: true, value: { status: 'cancelled' } })
})

it('rejects the old pause sequence before reading a credential', async () => {
  const run = setupPausedResponse()
  run.journalSequence = 11
  await expect(resumePause()).resolves.toBe(false)
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockPausedResume).not.toHaveBeenCalled()
})

it.each(['operation', 'confirmation', 'pending-decision', 'complete', 'reconciliation', 'child', 'engine', 'request-owner', 'running'])(
  'rejects an unsafe %s durable continuation without dispatch', async variant => {
    const run = setupPausedResponse()
    if (variant === 'operation' || variant === 'confirmation' || variant === 'complete') run.lifecycleCheckpoint.phase = variant
    if (variant === 'pending-decision') Object.assign(run, { pendingModelOperation: { continuationToken: 'unreviewed' } })
    if (variant === 'reconciliation') run.lifecycleCheckpoint.recovery = 'reconciliation-required'
    if (variant === 'child') Object.assign(run, { parentRunId: 'parent' })
    if (variant === 'engine') run.engineVersion = 'legacy'
    if (variant === 'request-owner') run.lifecycleCheckpoint.request.conversationId = 'another-chat'
    if (variant === 'running') run.status = 'running'
    await expect(resumePause()).resolves.toBe(false)
    expect(mockHydrate).not.toHaveBeenCalled()
    expect(mockPausedResume).not.toHaveBeenCalled()
  },
)

it.each(['cancelled', 'new-message', 'provider-disabled', 'settings', 'new-pause', 'new-live', 'aborted'])(
  'rechecks %s after an awaited credential read and retains the paused projection', async variant => {
    setupPausedResponse()
    const hydrated = deferred<AIProvider>()
    const credential = { ...mockProvider!, apiKey: 'local-fixture-key' }
    mockHydrate.mockReturnValueOnce(hydrated.promise)
    const lifetime = new AbortController()
    const attempt = resumePause(lifetime.signal)
    await Promise.resolve()
    expect(mockHydrate).toHaveBeenCalledTimes(1)
    if (variant === 'cancelled') response().status = 'cancelled'
    if (variant === 'new-message') mockConversation!.messages.push({ id: 'new-user', role: 'user', content: 'new request', status: 'done', timestamp: 3 })
    if (variant === 'provider-disabled') mockProvider!.enabled = false
    if (variant === 'settings') mockSettings.webSearchEnabled = true
    if (variant === 'new-pause') response().responseLifecycle!.history[0].traceId = 'harness-pause-v1:run:11'
    if (variant === 'new-live') mockActiveStream.mockReturnValue({ controller: new AbortController(), messageId: 'new-response' })
    if (variant === 'aborted') lifetime.abort()
    hydrated.resolve(credential)
    await expect(attempt).resolves.toBe(false)
    expect(mockPausedResume).not.toHaveBeenCalled()
    expect(mockCreateProjection).not.toHaveBeenCalled()
    expect(mockClearActiveStream).not.toHaveBeenCalled()
  },
)

it('retains Stop, the cancellation lifetime and the duplicate fence after durable resume admission', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementation(async input => {
    await input.projection(resumedEvent())
    return true
  })
  const lifetime = new AbortController()
  await expect(resumePause(lifetime.signal)).resolves.toBe(true)
  const input = mockPausedResume.mock.calls[0][0]
  expect(mockSetActiveStream).toHaveBeenCalledTimes(1)
  expect(mockActiveStream()).toMatchObject({ messageId: 'response', controller: expect.any(AbortController) })
  expect(mockFlushStreaming).not.toHaveBeenCalled()
  expect(mockClearActiveStream).not.toHaveBeenCalled()
  expect(mockBindTaskCancellation).toHaveBeenCalledTimes(1)
  expect(mockBindTaskCancellation).toHaveBeenCalledWith({
    conversationId: 'conversation', messageId: 'response', assistantRunId: 'run', requestCancellation: expect.any(Function),
  })
  expect(mockProject.mock.invocationCallOrder[0]).toBeLessThan(mockBindTaskCancellation.mock.invocationCallOrder[0])
  expect(mockReleaseTaskCancellation).not.toHaveBeenCalled()
  await input.projection(resumedEvent())
  expect(mockBindTaskCancellation).toHaveBeenCalledTimes(1)
  await expect(resumePause()).resolves.toBe(false)
  expect(mockPausedResume).toHaveBeenCalledTimes(1)
  lifetime.abort()
  expect(input.cancellationSignal.aborted).toBe(true)
  await input.onSettled({ ok: true, value: { status: 'cancelled' } })
  expect(mockFlushStreaming).toHaveBeenCalledWith('conversation', 'response', expect.any(Function))
  expect(mockClearActiveStream).toHaveBeenCalledTimes(1)
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
  await input.onSettled({ ok: true, value: { status: 'cancelled' } })
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
  mockPausedResume.mockResolvedValueOnce(false)
  await expect(resumePause()).resolves.toBe(false)
  expect(mockPausedResume).toHaveBeenCalledTimes(2)
})

it('opens generation only on run.resumed, not an arbitrary running snapshot', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementation(async input => {
    await input.projection({ ...resumedEvent(), journalEntry: { ...resumedEvent().journalEntry!, type: 'run.checkpointed' } })
    expect(mockSetActiveStream).not.toHaveBeenCalled()
    expect(mockCreateProjection).not.toHaveBeenCalled()
    expect(mockBindTaskCancellation).not.toHaveBeenCalled()
    await input.projection(resumedEvent())
    await input.onSettled({ ok: true, value: { status: 'succeeded' } })
    return true
  })
  await expect(resumePause()).resolves.toBe(true)
  expect(mockCreateProjection).toHaveBeenCalledTimes(1)
  expect(mockProject).toHaveBeenCalledWith(resumedEvent())
})

it('waits for the shared resume projection before binding activity cancellation', async () => {
  setupPausedResponse()
  const projecting = deferred<void>(), projected = deferred<void>()
  mockProject.mockImplementationOnce(() => { projecting.resolve(); return projected.promise })
  mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
  const attempt = resumePause()
  try {
    await projecting.promise
    expect(mockBindTaskCancellation).not.toHaveBeenCalled()
    projected.resolve()
    await expect(attempt).resolves.toBe(true)
    expect(mockBindTaskCancellation).toHaveBeenCalledTimes(1)
  } finally {
    projected.resolve()
    await attempt
    await mockPausedResume.mock.calls[0][0].onSettled({ ok: true, value: { status: 'succeeded' } })
  }
})

it.each(['aborted', 'restored', 'replaced', 'newer-message', 'locked', 'settled'] as const)(
  'does not bind a late activity cancellation after its projecting owner is %s', async change => {
    setupPausedResponse()
    const projecting = deferred<void>(), projected = deferred<void>()
    const caller = new AbortController()
    mockProject.mockImplementationOnce(() => { projecting.resolve(); return projected.promise })
    mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
    const attempt = resumePause(caller.signal)
    let unlock: (() => void) | undefined
    try {
      await projecting.promise
      const input = mockPausedResume.mock.calls[0][0]
      if (change === 'aborted') caller.abort()
      if (change === 'restored') await withConversationStoreRestore(async () => undefined)
      if (change === 'replaced') mockActiveStream.mockReturnValue({ controller: new AbortController(), messageId: 'response' })
      if (change === 'newer-message') mockConversation!.messages.push({ id: 'new-turn', role: 'user', content: 'Next', status: 'done', timestamp: 3 })
      if (change === 'locked') unlock = lockConversation('conversation')
      if (change === 'settled') await input.onSettled({ ok: true, value: { status: 'cancelled' } })
      projected.resolve()
      await expect(attempt).resolves.toBe(true)
      expect(mockBindTaskCancellation).not.toHaveBeenCalled()
    } finally {
      projected.resolve()
      await attempt
      await mockPausedResume.mock.calls[0][0].onSettled({ ok: true, value: { status: 'cancelled' } })
      unlock?.()
    }
  },
)

it.each(['cancelled', 'succeeded', 'failed', 'rejected'] as const)(
  'keeps a real resumed activity live and reports durable cancellation %s accurately', async outcome => {
    setupPausedResponse()
    const { runtime, activity, request } = setupPausedTaskActivity()
    const staleAt = 2 + runtime.CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1
    if (outcome === 'rejected') mockCancelRun.mockRejectedValueOnce(new Error('Local cancellation persistence failed'))
    else mockCancelRun.mockResolvedValueOnce({ status: outcome })
    mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
    await expect(resumePause()).resolves.toBe(true)
    const input = mockPausedResume.mock.calls[0][0]
    expect(runtime.listConversationTaskActivities(staleAt)).toEqual([expect.objectContaining({ id: activity.id, status: 'running' })])
    expect(runtime.sweepStaleConversationTaskActivities(staleAt)).toBe(0)
    expect(mockCancelRun).not.toHaveBeenCalled()
    await expect(runtime.requestConversationTaskActivityCancellation(request)).resolves.toMatchObject({
      status: outcome === 'cancelled' ? 'cancelled' : outcome === 'rejected' ? 'failed' : 'unavailable',
      assistantRunId: 'run',
    })
    expect(mockCancelRun).toHaveBeenCalledTimes(1)
    expect(mockCancelRun).toHaveBeenCalledWith('run')
    expect(input.cancellationSignal.aborted).toBe(outcome === 'cancelled')
    await input.onSettled({ ok: true, value: { status: outcome === 'rejected' ? 'failed' : outcome } })
    await expect(runtime.requestConversationTaskActivityCancellation(request)).resolves.toMatchObject({ status: 'unavailable' })
    expect(mockCancelRun).toHaveBeenCalledTimes(1)
  },
)

it.each(['succeeded', 'failed', 'cancelled', 'paused'] as const)(
  'releases the resumed activity authority when its invocation settles as %s', async status => {
    setupPausedResponse()
    mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
    await resumePause()
    await mockPausedResume.mock.calls[0][0].onSettled({ ok: true, value: { status } })
    expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
  },
)

it('releases resumed activity cancellation even when the streaming flush rejects', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
  await resumePause()
  const input = mockPausedResume.mock.calls[0][0]
  const failure = new Error('Streaming persistence failed')
  mockFlushStreaming.mockRejectedValueOnce(failure)
  await expect(input.onSettled({ ok: true, value: { status: 'succeeded' } })).rejects.toBe(failure)
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
  expect(mockClearActiveStream).toHaveBeenCalledTimes(1)
  await input.onSettled({ ok: true, value: { status: 'succeeded' } })
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
})

it('keeps a newer activity authority when the previous resume cleanup finishes', async () => {
  setupPausedResponse()
  const { runtime, request } = setupPausedTaskActivity()
  mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
  await resumePause()
  const input = mockPausedResume.mock.calls[0][0]
  const paused = event('paused')
  await input.projection({ ...paused, journalEntry: { ...paused.journalEntry!, type: 'run.paused', sequence: 11 } })
  await expect(runtime.requestConversationTaskActivityCancellation(request)).resolves.toMatchObject({ status: 'unavailable' })
  expect(runtime.listConversationTaskActivities(3)[0].status).toBe('paused')
  runtime.resumeConversationTaskActivityForMessage('conversation', 'response', 4)
  const newerCancellation = jest.fn(async () => 'cancelled' as const)
  const releaseNewer = runtime.bindConversationTaskActivityCancellation({
    conversationId: 'conversation', messageId: 'response', assistantRunId: 'newer-run', requestCancellation: newerCancellation,
  })
  try {
    await input.onSettled({ ok: true, value: { status: 'paused' } })
    await expect(runtime.requestConversationTaskActivityCancellation(request)).resolves.toMatchObject({ status: 'cancelled', assistantRunId: 'newer-run' })
    expect(newerCancellation).toHaveBeenCalledTimes(1)
    expect(mockCancelRun).not.toHaveBeenCalled()
  } finally {
    releaseNewer()
  }
})

it('aborts a no-longer-owned resume before projecting or dispatching the acknowledged request', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementation(async input => {
    mockConversation!.messages.push({ id: 'new-user', role: 'user', content: 'new question', status: 'done', timestamp: 4 })
    await input.projection(resumedEvent())
    expect(input.cancellationSignal.aborted).toBe(true)
    await input.onSettled({ ok: true, value: { status: 'cancelled' } })
    return false
  })
  await expect(resumePause()).resolves.toBe(false)
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockSetActiveStream).not.toHaveBeenCalled()
  expect(mockBindTaskCancellation).not.toHaveBeenCalled()
})

it('does not clear a replacement live controller when the previous resume settles', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementation(async input => {
    await input.projection(resumedEvent())
    return true
  })
  await resumePause()
  const input = mockPausedResume.mock.calls[0][0]
  const replacement = { controller: new AbortController(), messageId: 'new-response' }
  mockActiveStream.mockReturnValue(replacement)
  await input.onSettled({ ok: true, value: { status: 'cancelled' } })
  expect(mockFlushStreaming).not.toHaveBeenCalled()
  expect(mockClearActiveStream).not.toHaveBeenCalled()
  expect(mockActiveStream()).toBe(replacement)
})

it('surfaces a post-admission persistence failure and releases its lifetime without inventing completion', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementation(async input => { await input.projection(resumedEvent()); return true })
  await resumePause()
  await mockPausedResume.mock.calls[0][0].onSettled({ ok: false, error: { code: 'persistence_failed', message: 'fixture' } })
  expect(mockSetError).toHaveBeenCalledWith('messageBubble.resumeFailed')
  expect(mockClearActiveStream).toHaveBeenCalledTimes(1)
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
  expect(response().completedAt).toBeUndefined()
})

it('retires an admitted pause on restore without flushing or reporting into the restored conversation', async () => {
  setupPausedResponse()
  mockPausedResume.mockImplementationOnce(async input => { await input.projection(resumedEvent()); return true })
  await expect(resumePause()).resolves.toBe(true)
  const input = mockPausedResume.mock.calls[0][0]
  await withConversationStoreRestore(async () => { mockConversation = JSON.parse(JSON.stringify(mockConversation)) })
  expect(input.cancellationSignal.aborted).toBe(true)
  await input.onSettled({ ok: false, error: { code: 'persistence_failed', message: 'fixture' } })
  expect(mockSetError).not.toHaveBeenCalled()
  expect(mockFlushStreaming).not.toHaveBeenCalled()
  expect(mockClearActiveStream).toHaveBeenCalledTimes(1)
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
})

it('aborts and releases a resume lifetime if its caller fails after admission', async () => {
  setupPausedResponse()
  const failure = new Error('unexpected caller failure')
  mockPausedResume.mockImplementationOnce(async input => {
    await input.projection(resumedEvent())
    throw failure
  })
  await expect(resumePause()).rejects.toBe(failure)
  const input = mockPausedResume.mock.calls[0][0]
  expect(input.cancellationSignal.aborted).toBe(true)
  expect(mockClearActiveStream).toHaveBeenCalledTimes(1)
  expect(mockReleaseTaskCancellation).toHaveBeenCalledTimes(1)
  await expect(resumePause()).resolves.toBe(false)
  expect(mockPausedResume).toHaveBeenCalledTimes(2)
  expect(response().completedAt).toBeUndefined()
})

it('does not project an unacknowledged resume as streaming or waiting when runtime rejects it', async () => {
  await expect(resume()).resolves.toBe(false)
  expect(mockHydrate).toHaveBeenCalledWith('provider')
  expect(mockResume).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run', ...identity }))
  expect(mockSetStreaming).not.toHaveBeenCalled()
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(response().responseLifecycle?.stage).toBe('tool_calling')
})

it('keeps pre-admission failures visible without fabricating a message lifecycle', async () => {
  const failure = new Error('catalog restoration failed')
  mockResume.mockRejectedValueOnce(failure)
  await expect(resume()).rejects.toBe(failure)
  expect(mockSetStreaming).not.toHaveBeenCalled()
  expect(mockLifecycle).not.toHaveBeenCalled()
})

const hydrationChanges: [string, () => void][] = [
  ['removed conversation', () => { mockConversation = undefined }],
  ['removed provider', () => { mockProvider = undefined }],
  ['disabled provider', () => { mockProvider!.enabled = false }],
  ['changed provider endpoint', () => { mockProvider!.baseUrl = 'https://new.invalid/v1' }],
  ['changed model', () => { mockConversation!.model = 'unreviewed-model' }],
  ['changed knowledge scope', () => { mockConversation!.knowledgeSources!.push('unreviewed-source') }],
  ['changed settings', () => { mockSettings.mcpEnabled = false }],
  ['cancelled response', () => { response().status = 'cancelled' }],
  ['removed response', () => { mockConversation!.messages = [] }],
  ['changed run marker', () => { response().reasoning![0].metadata!.pendingModelOperationRunId = 'new-run' }],
  ['newer turn', () => { mockConversation!.messages.push({ id: 'new-user', role: 'user', content: 'New turn', timestamp: 2, status: 'done' }) }],
]
it.each(hydrationChanges)('rejects %s while local credentials are hydrating', async (_label, change) => {
  const wait = deferred<AIProvider>()
  mockHydrate.mockReturnValueOnce(wait.promise)
  const hydrated = { ...mockProvider!, apiKey: 'local-fixture-key' }
  const result = resume()
  await Promise.resolve()
  await Promise.resolve()
  expect(mockHydrate).toHaveBeenCalledTimes(1)
  change()
  wait.resolve(hydrated)
  await expect(result).resolves.toBe(false)
  expect(mockResume).not.toHaveBeenCalled()
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockSetStreaming).not.toHaveBeenCalled()
})

it('does not replace a newer live stream registered during hydration', async () => {
  const wait = deferred<AIProvider>()
  mockHydrate.mockReturnValueOnce(wait.promise)
  const result = resume()
  await Promise.resolve()
  await Promise.resolve()
  mockActiveStream.mockReturnValue({ messageId: 'new-response', controller: new AbortController() })
  wait.resolve({ ...mockProvider!, apiKey: 'local-fixture-key' })
  await expect(result).resolves.toBe(false)
  expect(mockResume).not.toHaveBeenCalled()
  expect(mockClearStreaming).not.toHaveBeenCalled()
})

it.each(['entry', 'hydration'] as const)('honors pending-review lifetime cancellation at %s', async boundary => {
  const lifetime = new AbortController()
  const wait = deferred<AIProvider>()
  if (boundary === 'entry') lifetime.abort()
  else mockHydrate.mockReturnValueOnce(wait.promise)
  const result = resume(lifetime.signal)
  if (boundary === 'hydration') {
    await Promise.resolve()
    await Promise.resolve()
    expect(mockHydrate).toHaveBeenCalledTimes(1)
  }
  lifetime.abort()
  wait.resolve({ ...mockProvider!, apiKey: 'local-fixture-key' })
  await expect(result).resolves.toBe(false)
  if (boundary === 'entry') expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockResume).not.toHaveBeenCalled()
})

it('does not share caller-owned continuation identity across credential hydration', async () => {
  const wait = deferred<AIProvider>()
  mockHydrate.mockReturnValueOnce(wait.promise)
  const approvedIdentity = { ...identity }
  const result = mockRuntime.resumePendingModelOperation!('conversation', 'response', 'run', true, approvedIdentity)
  approvedIdentity.continuationToken = 'unreviewed-token'
  approvedIdentity.continuationDigest = 'unreviewed-digest'
  wait.resolve({ ...mockProvider!, apiKey: 'local-fixture-key' })
  await result
  expect(mockResume).toHaveBeenCalledWith(expect.objectContaining({ ...identity, responseMessageId: 'response' }))
})

it('detaches restored runtime configuration from later store mutations', async () => {
  let restored: Parameters<typeof mockResume>[0]
  mockResume.mockImplementationOnce(async input => {
    restored = input
    mockConversation!.knowledgeSources!.push('later-source')
    mockSettings.mcpEnabled = false
    return false
  })
  await resume()
  expect(restored!.conversation.knowledgeSources).toEqual(['reviewed-source'])
  expect(restored!.settings.mcpEnabled).toBe(true)
})

it('creates one projection only after a matching durable event, then clears its own flags', async () => {
  mockResume.mockImplementationOnce(async input => {
    expect(mockCreateProjection).not.toHaveBeenCalled()
    await input.projection(event())
    await input.projection(event('succeeded'))
    return true
  })
  await expect(resume()).resolves.toBe(true)
  expect(mockCreateProjection).toHaveBeenCalledTimes(1)
  expect(mockProject).toHaveBeenCalledTimes(2)
  expect(mockFlushStreaming).toHaveBeenCalledWith('conversation', 'response', expect.any(Function))
  expect(mockClearStreaming).not.toHaveBeenCalled()
})

it('ignores projections for another durable owner', async () => {
  mockResume.mockImplementationOnce(async input => {
    await input.projection({ ...event(), run: { ...event().run, id: 'other-run' } })
    return false
  })
  await resume()
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockProject).not.toHaveBeenCalled()
})

it('does not clear streaming state acquired by a newer owner while resume settles', async () => {
  mockResume.mockImplementationOnce(async input => {
    await input.projection(event())
    response().reasoning![0].metadata!.pendingModelOperationRunId = 'new-run'
    mockActiveStream.mockReturnValue({ messageId: 'response', controller: new AbortController() })
    return false
  })
  await resume()
  expect(mockClearStreaming).not.toHaveBeenCalled()
})

it('admits one restoration per conversation and releases it after failure', async () => {
  const wait = deferred<AIProvider>()
  mockHydrate.mockReturnValueOnce(wait.promise)
  const first = resume()
  const duplicate = resume()
  wait.resolve({ ...mockProvider!, apiKey: 'local-fixture-key' })
  await expect(Promise.all([first, duplicate])).resolves.toEqual([false, false])
  expect(mockHydrate).toHaveBeenCalledTimes(1)
  expect(mockResume).toHaveBeenCalledTimes(1)
  await resume()
  expect(mockHydrate).toHaveBeenCalledTimes(2)
})

it('retains the review lifetime through the canonical admission boundary', async () => {
  const lifetime = new AbortController()
  const addListener = jest.spyOn(lifetime.signal, 'addEventListener')
  const removeListener = jest.spyOn(lifetime.signal, 'removeEventListener')
  mockResume.mockImplementationOnce(async input => {
    lifetime.abort()
    expect(input.cancellationSignal.aborted).toBe(true)
    await input.projection(event())
    return false
  })
  await expect(resume(lifetime.signal)).resolves.toBe(false)
  const cancelListener = addListener.mock.calls.find(([type]) => type === 'abort')?.[1]
  expect(cancelListener).toEqual(expect.any(Function))
  expect(removeListener).toHaveBeenCalledWith('abort', cancelListener)
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockSetStreaming).not.toHaveBeenCalled()
})

it.each(['deletion', 'restore'] as const)('cancels an approved operation when %s starts during tool catalog restoration', async change => {
  const runId = asAssistantRunId('run')
  const entered = deferred<void>()
  const catalog = deferred<AssistantModelOperationSession>()
  const unexpected = () => { throw new Error('Cancelled approval must not invoke this fixture port') }
  const dispatch = jest.fn(unexpected)
  const session: AssistantModelOperationSession = {
    prepareRequest: unexpected, evaluateTurn: unexpected, validatePending: unexpected, resume: unexpected,
  }
  const useCase = createConversationRunUseCase({ clock: { now: () => 2 }, ids: { next: () => runId },
    conversations: {
      get: unexpected, loadRecord: unexpected, loadAll: unexpected, loadPage: unexpected,
      loadReplacementSnapshot: unexpected, save: unexpected, replaceAll: unexpected, clear: unexpected,
    },
    assistantRuntime: {
      start: unexpected, steer: unexpected, pause: unexpected, resume: unexpected, approve: unexpected,
      execute: unexpected, executeActivity: unexpected, resumeModelOperation: dispatch, cancel: unexpected,
      getRun: unexpected, recoverInterruptedRuns: unexpected, subscribe: unexpected,
    },
    createModelOperationSession: () => { entered.resolve(); return catalog.promise },
  })
  let approvalSignal: AbortSignal | undefined
  mockResume.mockImplementationOnce(async input => {
    approvalSignal = input.cancellationSignal
    return (await useCase.resumeModelOperation({ ...input, runId })).ok
  })
  const caller = new AbortController()
  const anotherConversation = conversationAssistantDetachedWorkRegistry.acquire({ conversationId: 'other', workId: 'unrelated-work' })
  const attempt = resume(caller.signal)
  let unlock: (() => void) | undefined
  try {
    await expect(Promise.race([entered.promise.then(() => true), attempt.then(() => false)])).resolves.toBe(true)
    if (change === 'restore') await withConversationStoreRestore(async () => undefined)
    else {
      // History sends this synchronously before it acquires the deletion lock.
      cancelConversationAssistantDetachedWork('conversation')
      unlock = beginDeletion('still locked')
    }
    expect(approvalSignal?.aborted).toBe(true)
    expect(caller.signal.aborted).toBe(false)
    expect(anotherConversation.signal.aborted).toBe(false)
    catalog.resolve(session)
    await expect(attempt).resolves.toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
    expect(mockCreateProjection).not.toHaveBeenCalled()
  } finally {
    catalog.resolve(session)
    unlock?.()
    anotherConversation.release()
  }
})

it('does not clear a previously active response when resume produces no durable event', async () => {
  mockActiveStreams.set('conversation:response', true)
  await expect(resume()).resolves.toBe(false)
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockClearStreaming).not.toHaveBeenCalled()
})

it('hydrates the durable producing route without rewriting the selected conversation preference', async () => {
  mockProvider = { ...mockProvider!, id: 'durable-provider', models: ['durable-model'] }
  mockLatestRun.mockResolvedValueOnce({
    id: 'run', conversationId: 'conversation', responseMessageId: 'response', status: 'awaiting-confirmation',
    providerId: 'durable-provider', model: 'durable-model', pendingModelOperation: { ...identity },
  })
  await resume()
  expect(mockHydrate).toHaveBeenCalledWith('durable-provider')
  expect(mockResume).toHaveBeenCalledWith(expect.objectContaining({
    conversation: expect.objectContaining({ providerId: 'durable-provider', model: 'durable-model' }),
    provider: expect.objectContaining({ id: 'durable-provider' }),
  }))
  expect(mockConversation).toMatchObject({ providerId: 'provider', model: 'reviewed-model' })
})

it('rejects changed continuation identity before hydrating a durable provider route', async () => {
  mockLatestRun.mockResolvedValueOnce({
    id: 'run', conversationId: 'conversation', responseMessageId: 'response', status: 'awaiting-confirmation',
    providerId: 'provider', model: 'reviewed-model',
    pendingModelOperation: { continuationToken: 'new-token', continuationDigest: 'new-digest' },
  })
  await expect(resume()).resolves.toBe(false)
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockResume).not.toHaveBeenCalled()
})

it('reconciles acknowledged cancellation after leaving without creating an optimistic waiting projection', async () => {
  const lifetime = new AbortController()
  const cancelled = event('cancelled')
  mockResume.mockImplementationOnce(async input => {
    lifetime.abort()
    await input.projection(cancelled)
    return false
  })
  await expect(resume(lifetime.signal)).resolves.toBe(false)
  expect(mockRecoverProjection).toHaveBeenCalledWith(cancelled.run, expect.any(Function))
  expect(mockCreateProjection).not.toHaveBeenCalled()
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockSetStreaming).not.toHaveBeenCalled()
  expect(mockFlushStreaming).toHaveBeenCalledWith('conversation', 'response', expect.any(Function))
  expect(mockClearStreaming).not.toHaveBeenCalled()
})

it('retains the durable owner guard inside queued streaming-buffer cleanup', async () => {
  let guard: (() => boolean) | undefined
  mockFlushStreaming.mockImplementationOnce(async (_conversation, _message, owns) => {
    guard = owns
    response().reasoning![0].metadata!.pendingModelOperationRunId = 'replacement-run'
  })
  mockResume.mockImplementationOnce(async input => {
    await input.projection(event())
    return true
  })
  await resume()
  expect(mockFlushStreaming).toHaveBeenCalledWith('conversation', 'response', expect.any(Function))
  expect(guard?.()).toBe(false)
  expect(mockClearStreaming).not.toHaveBeenCalled()
})

it.each(['text', 'trace'])('preserves late same-owner %s through the complete resume cleanup', async kind => {
  jest.useFakeTimers()
  mockLiveStreamingStore = jest.requireActual<typeof import('@/store/chatStreamingStore')>(
    '@/store/chatStreamingStore',
  ).useChatStreamingStore
  const streaming = mockLiveStreamingStore.getState()
  streaming.clearAllStreaming()
  streaming.appendContent('conversation', 'response', 'reviewed')
  const persisting = deferred<void>()
  const entered = deferred<void>()
  mockPersistStreaming.mockImplementationOnce(() => {
    entered.resolve()
    return persisting.promise
  })
  mockResume.mockImplementationOnce(async input => {
    await input.projection(event())
    return true
  })
  const finished = resume()
  await entered.promise
  if (kind === 'text') streaming.appendContent('conversation', 'response', ' and late')
  else streaming.upsertTrace('conversation', 'response', {
    id: 'late-trace', type: 'tool', title: 'Late operation', status: 'running', startedAt: 2,
  })
  persisting.resolve()
  await expect(finished).resolves.toBe(true)
  expect(mockLiveStreamingStore.getState().activeStreams.get('conversation:response')).toBe(true)
  if (kind === 'text') {
    expect(mockLiveStreamingStore.getState().getStreamingText('conversation', 'response')).toBe('reviewed and late')
    jest.advanceTimersByTime(420)
    expect(mockPersistStreamingText).toHaveBeenCalledWith('conversation', 'response', 'reviewed and late')
  } else {
    expect(mockLiveStreamingStore.getState().getStreamingTraceSnapshot('conversation', 'response')?.toolCalls)
      .toEqual([expect.objectContaining({ id: 'late-trace' })])
  }
})

it('clears acknowledged unchanged buffers through the store-owned resume cleanup', async () => {
  mockLiveStreamingStore = jest.requireActual<typeof import('@/store/chatStreamingStore')>(
    '@/store/chatStreamingStore',
  ).useChatStreamingStore
  const streaming = mockLiveStreamingStore.getState()
  streaming.clearAllStreaming()
  streaming.appendContent('conversation', 'response', 'reviewed')
  mockResume.mockImplementationOnce(async input => {
    await input.projection(event())
    return true
  })
  await expect(resume()).resolves.toBe(true)
  expect(mockCommitStreamingText).toHaveBeenCalledWith('conversation', 'response', 'reviewed')
  expect(mockPersistStreaming).toHaveBeenCalledTimes(1)
  expect(mockLiveStreamingStore.getState().activeStreams.has('conversation:response')).toBe(false)
  expect(mockLiveStreamingStore.getState().getStreamingText('conversation', 'response')).toBe('')
})

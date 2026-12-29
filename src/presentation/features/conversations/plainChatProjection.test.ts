import { createPlainChatProjection, finishPlainChatProjectionFailure, projectPendingModelOperation, recoverChatProjection } from './plainChatProjection'
import type { PlainChatProjectionInput } from './plainChatController'
import type { AssistantRun, HarnessPauseReason, PendingModelOperation } from '@/modules/assistant-runtime'
import { createHarnessCheckpoint, HARNESS_ENGINE_VERSION } from '@/modules/assistant-runtime'
import { CHAT_REQUEST_SCHEMA } from '@/core'
import type { Message } from '@/types/chatContracts'

let mockMessage: Message
let mockCurrentId: string | null
let mockLive = false
const mockSetError = jest.fn()
const mockClearStreaming = jest.fn()
const mockStreamingText = jest.fn(() => '')
const mockCommitTraces = jest.fn()
const mockFlushBuffers = jest.fn()
const mockFlushMessage = jest.fn()
const mockFinishTask = jest.fn()
const mockPauseTask = jest.fn()
const mockResumeTask = jest.fn()
const mockUpsertTrace = jest.fn()
const mockLifecycle = jest.fn()
const mockSetStreaming = jest.fn()
const mockUpdateMessage = jest.fn((_conversationId: string, _messageId: string, patch: Partial<Message>) => {
  Object.assign(mockMessage, patch)
})
const mockResetContent = jest.fn()

jest.mock('@/store/chatStore', () => ({
  useChatStore: { getState: () => ({
    currentId: mockCurrentId,
    setError: mockSetError,
    conversations: [{ id: 'conversation-gap', messages: [mockMessage] }],
    updateMessage: mockUpdateMessage,
    flushStreamingMessage: mockFlushMessage,
    transitionMessageLifecycle: mockLifecycle,
  }) },
}))
jest.mock('@/store/chatStreamingStore', () => ({
  useChatStreamingStore: { getState: () => ({
    flushStreamingMessage: mockFlushBuffers, upsertTrace: mockUpsertTrace, resetContent: mockResetContent,
    setStreaming: mockSetStreaming, clearStreaming: mockClearStreaming,
    getStreamingText: mockStreamingText, commitStreamingTraces: mockCommitTraces,
  }) },
}))
jest.mock('@/services/chatStreamLifecycle', () => ({ hasActiveStream: () => mockLive }))
jest.mock('@/services/tokenUsage', () => ({
  buildEstimatedUsage: (_messages: unknown, text: string) => ({ source: 'estimated', outputTokens: text.length }),
  estimateTextTokens: (text: string) => text.length,
}))
jest.mock('@/modules/tasks', () => ({
  finishConversationTaskActivityForMessage: (...args: unknown[]) => mockFinishTask(...args),
  pauseConversationTaskActivityForMessage: (...args: unknown[]) => mockPauseTask(...args),
  resumeConversationTaskActivityForMessage: (...args: unknown[]) => mockResumeTask(...args),
}))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

const output = 'Committed terminal output: 繁體 日本語 😀\n'
const run = {
  id: 'terminal-run', conversationId: 'conversation-gap', responseMessageId: 'message-gap',
  kind: 'chat', providerId: 'fixture', model: 'fixture', contextSnapshotId: 'context-gap',
  status: 'succeeded', createdAt: 10, completedAt: 20, journalSequence: 7,
  result: { outputText: output, streamEventCount: 2 },
} as AssistantRun

beforeEach(() => {
  jest.clearAllMocks()
  mockCurrentId = run.conversationId
  mockMessage = { id: 'message-gap', role: 'assistant', content: '', status: 'streaming', timestamp: 10, startedAt: 10 }
  mockLive = false
  mockFlushBuffers.mockResolvedValue(undefined)
  mockFlushMessage.mockResolvedValue(undefined)
})

it.each(['conversation-gap', 'other', null])('keeps projection failures in their conversation with %s selected', async currentId => {
  mockCurrentId = currentId
  mockMessage.content = 'partial'
  await finishPlainChatProjectionFailure({
    conversation: { id: run.conversationId }, assistantMessageId: mockMessage.id, provider: { id: 'fixture' },
  } as PlainChatProjectionInput, 'Request failed')

  expect(mockMessage).toMatchObject({ status: 'error', content: 'partial', errorHasPartialResponse: true })
  expect(mockClearStreaming).toHaveBeenCalledWith(run.conversationId, mockMessage.id)
  if (currentId === run.conversationId) expect(mockSetError).toHaveBeenCalledWith('Request failed')
  else expect(mockSetError).not.toHaveBeenCalled()
})

it('keeps buffered output and finishes the task when a run fails without a terminal event', async () => {
  mockMessage.content = 'older'
  mockStreamingText.mockReturnValueOnce(output)
  await finishPlainChatProjectionFailure({
    conversation: { id: run.conversationId }, assistantMessageId: mockMessage.id, provider: { id: 'fixture' },
  } as PlainChatProjectionInput, 'Request failed')

  expect(mockMessage).toMatchObject({ status: 'error', content: output, responseText: output,
    errorHasPartialResponse: true, tokenCount: output.length })
  expect(mockCommitTraces).toHaveBeenCalledWith(run.conversationId, mockMessage.id)
  expect(mockCommitTraces.mock.invocationCallOrder[0]).toBeLessThan(mockClearStreaming.mock.invocationCallOrder[0])
  expect(mockFinishTask).toHaveBeenCalledWith(run.conversationId, mockMessage.id, 'failed',
    expect.objectContaining({ error: 'chatRunner.error.sendFailed' }))
})

it.each(['done', 'error', 'cancelled'] as const)('ignores a fallback failure after the message is %s', async status => {
  mockMessage.status = status
  await finishPlainChatProjectionFailure({
    conversation: { id: run.conversationId }, assistantMessageId: mockMessage.id, provider: { id: 'fixture' },
  } as PlainChatProjectionInput, 'Late failure')

  expect(mockUpdateMessage).not.toHaveBeenCalled()
  expect(mockClearStreaming).not.toHaveBeenCalled()
  expect(mockSetError).not.toHaveBeenCalled()
  expect(mockFinishTask).not.toHaveBeenCalled()
})

it('projects durable tool receipts into independent traces and links the lifecycle to the same activity', async () => {
  const project = createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput, jest.fn())
  const active = { ...run, status: 'running' as const }
  const journal = { schema: 'islemind.assistant-run-journal-entry.v1' as const, runId: run.id, sequence: 2, occurredAt: 20 }
  await project({ conversationId: run.conversationId, run: active, journalEntry: { ...journal, type: 'run.checkpointed', data: { phase: 'operation', stepIndex: 0,
    operation: { callId: 'call', operationId: 'exec_command', inputSummary: 'exit 2' } } } })
  await project({ conversationId: run.conversationId, run: active, journalEntry: { ...journal, type: 'model-operation.selected', data: { receipt: {
    schema: 'islemind.model-operation-receipt.v1', stepIndex: 0, callId: 'call', operationId: 'exec_command',
    status: 'failed', code: 'execution_failed', output: 'Exit code 2',
  } } } })
  const [first, second] = mockUpsertTrace.mock.calls.map(call => call[2])
  expect(first).toMatchObject({ status: 'running', metadata: { inputSummary: 'exit 2' } })
  expect(second).toMatchObject({ id: first.id, status: 'error', content: 'Exit code 2' })
  expect(mockLifecycle).toHaveBeenLastCalledWith('conversation-gap', 'message-gap', 'tool_result', { at: 20, traceId: first.id })
})

it('persists a review entry without claiming an awaiting-confirmation response has completed', async () => {
  await projectPendingModelOperation({ conversationId: 'conversation-gap', messageId: 'message-gap' }, {
    runId: run.id, callId: 'reviewed-call', operationId: 'builtin:edit_file', requestedAt: 20,
  } as PendingModelOperation)
  expect(mockUpsertTrace).toHaveBeenCalledWith('conversation-gap', 'message-gap', expect.objectContaining({
    metadata: expect.objectContaining({ pendingModelOperationRunId: run.id,
      pendingAction: expect.objectContaining({ confirmable: true, reason: 'permission_required' }) }),
  }))
  expect(mockFlushBuffers).toHaveBeenCalledWith('conversation-gap', 'message-gap')
  expect(mockMessage.status).toBe('streaming')
  expect(mockFinishTask).not.toHaveBeenCalled()
})

it.each(['reasoning', 'toolCalls', 'retrievalTrace'] as const)('removes resolved review markers from %s, preserving unrelated evidence', async key => {
  const unrelated = { id: 'retained', type: 'system' as const, title: 'Other evidence', status: 'done' as const }
  mockMessage[key] = [unrelated, { id: 'pending', type: 'system', title: 'Agent workflow', status: 'running',
    metadata: { pendingModelOperationRunId: run.id } }]
  const project = createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput, jest.fn())
  await project({ conversationId: run.conversationId, run: { ...run, status: 'running' }, journalEntry: {
    schema: 'islemind.assistant-run-journal-entry.v1', runId: run.id, sequence: 8, occurredAt: 20, type: 'run.confirmation-resolved',
  } })
  expect(mockMessage[key]).toEqual([unrelated])
})

it('reconstructs committed output once under concurrent and repeated recovery, then awaits persistence', async () => {
  let finish!: () => void
  mockFlushMessage.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
  let acknowledged = false
  const recovery = Promise.all([recoverChatProjection(run), recoverChatProjection(run)])
    .then(() => { acknowledged = true })
  await Promise.resolve()
  await Promise.resolve()
  expect(mockMessage).toMatchObject({ status: 'done', content: output, responseText: output, completedAt: 20 })
  expect(mockUpdateMessage).toHaveBeenCalledTimes(1)
  expect(mockFinishTask).toHaveBeenCalledTimes(1)
  expect(mockFlushMessage).toHaveBeenCalledTimes(1)
  expect(acknowledged).toBe(false)
  finish()
  await recovery
  await recoverChatProjection(run)
  expect(mockUpdateMessage).toHaveBeenCalledTimes(1)
})

it.each(['cancelled', 'done', 'error'] as const)('does not overwrite an existing %s message', async (status) => {
  mockMessage.status = status
  await recoverChatProjection(run)
  expect(mockFlushBuffers).not.toHaveBeenCalled()
  expect(mockUpdateMessage).not.toHaveBeenCalled()
})

it('rechecks authoritative cancellation after the asynchronous buffer flush', async () => {
  mockFlushBuffers.mockImplementation(async () => { mockMessage.status = 'cancelled' })
  await recoverChatProjection(run)
  expect(mockMessage.status).toBe('cancelled')
  expect(mockUpdateMessage).not.toHaveBeenCalled()
})

it('does not terminalize newly live work after the asynchronous buffer flush', async () => {
  mockFlushBuffers.mockImplementation(async () => { mockLive = true })
  await recoverChatProjection(run)
  expect(mockMessage.status).toBe('streaming')
  expect(mockUpdateMessage).not.toHaveBeenCalled()
})

it.each(['failed', 'cancelled'] as const)('reconstructs partial output without falsely succeeding a %s run', async (status) => {
  await recoverChatProjection({ ...run, status, result: undefined, checkpoint: { outputText: output, streamEventCount: 2 } })
  expect(mockMessage.content).toBe(output)
  expect(mockMessage.status).toBe(status === 'failed' ? 'error' : 'cancelled')
  expect(mockMessage.usage).toEqual({ source: 'estimated', outputTokens: output.length })
  expect(mockFlushMessage).toHaveBeenCalledTimes(1)
})

it.each(['failed', 'cancelled'] as const)('keeps an empty %s response unmeasured after recovery', async status => {
  await recoverChatProjection({ ...run, status, result: undefined, checkpoint: undefined })
  expect(mockMessage.usage).toBeUndefined()
  expect(mockMessage.tokenCount).toBeUndefined()
  expect(mockMessage.estimatedTokens).toBeUndefined()
  expect(mockMessage.usageAccounting).toBe('provider-attempts')
})

it.each(['failed', 'cancelled', 'succeeded'] as const)('retains durable provider usage when recovering a %s response', async status => {
  mockMessage.usage = { source: 'provider', inputTokens: 19, outputTokens: 2 }
  await recoverChatProjection({ ...run, status })
  expect(mockMessage.usage).toEqual({ source: 'provider', inputTokens: 19, outputTokens: 2 })
  expect(mockMessage.estimatedTokens).toBe(false)
  expect(mockMessage.tokenCount).toBe(2)
})

it('persists partial provider usage before terminalization and never invents a total', async () => {
  const project = createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput, jest.fn())
  await project({ conversationId: run.conversationId, run: { ...run, status: 'running' }, journalEntry: {
    schema: 'islemind.assistant-run-journal-entry.v1', runId: run.id, sequence: 8, occurredAt: 20, type: 'stream.event',
    data: { eventType: 'usage', inputTokens: 19 },
  } })
  expect(mockMessage.usage).toEqual({ source: 'provider', inputTokens: 19 })
  await project({ conversationId: run.conversationId, run: { ...run, journalSequence: 9, status: 'cancelled', result: undefined } })
  expect(mockMessage.usage).toEqual({ source: 'provider', inputTokens: 19 })
  expect(mockMessage.tokenCount).toBeUndefined()
})

it.each([
  [401, 'bad_auth', 'chatRunner.userError.badAuth'],
  [403, 'access_denied', 'messageBubble.error.access_denied'],
  [408, 'timeout', 'chatRunner.userError.timeout'],
  [429, 'rate_limited', 'chatRunner.userError.rateLimited'],
  [503, 'upstream_error', 'messageBubble.error.upstream_error'],
] as const)('projects safe HTTP %s guidance into the message and activity', async (httpStatus, errorCode, copy) => {
  await recoverChatProjection({ ...run, status: 'failed', result: undefined,
    failure: { code: 'provider_failed', message: 'Unsafe internal failure must stay private', httpStatus } })
  expect(mockMessage).toMatchObject({ status: 'error', errorCode, content: copy, responseText: copy, errorHasPartialResponse: false })
  expect(mockFinishTask).toHaveBeenCalledWith('conversation-gap', 'message-gap', 'failed',
    expect.objectContaining({ error: copy }))
  expect(JSON.stringify(mockMessage)).not.toContain('Unsafe internal failure')
})

it('retains the full partial response alongside the safe authentication classification', async () => {
  await recoverChatProjection({ ...run, status: 'failed', result: undefined,
    checkpoint: { outputText: output, streamEventCount: 2 },
    failure: { code: 'provider_failed', message: 'Provider failed', httpStatus: 401 } })
  expect(mockMessage).toMatchObject({ status: 'error', content: output, responseText: output,
    errorCode: 'bad_auth', errorHasPartialResponse: true })
})

it('keeps legacy provider failures readable without guessing authentication from arbitrary error text', async () => {
  await recoverChatProjection({ ...run, status: 'failed', result: undefined,
    failure: { code: 'provider_failed', message: 'Provider 401 echoed a private request' } })
  expect(mockMessage).toMatchObject({ errorCode: 'unknown', content: 'chatRunner.error.sendFailed' })
})

it('projects a callback runtime adapter authentication code without depending on HTTP exception identity', async () => {
  await recoverChatProjection({ ...run, status: 'failed', result: undefined,
    failure: { code: 'provider_failed', message: 'Internal message', providerErrorCode: 'bad_auth' } })
  expect(mockMessage).toMatchObject({ errorCode: 'bad_auth', content: 'chatRunner.userError.badAuth' })
})

it('removes a recovered authorization only after authoritative cancellation, including buffered markers', async () => {
  const evidence = { id: 'retained', type: 'system' as const, title: 'Other evidence', status: 'done' as const }
  mockFlushBuffers.mockImplementation(async () => {
    mockMessage.retrievalTrace = [evidence, { id: 'pending', type: 'system', title: 'Pending review', status: 'running',
      metadata: { pendingModelOperationRunId: run.id, pendingAction: { confirmable: true } } }]
  })
  await recoverChatProjection({ ...run, status: 'cancelled' })
  expect(mockMessage.status).toBe('cancelled')
  expect(mockMessage.retrievalTrace).toEqual([evidence])
  expect(mockFlushMessage).toHaveBeenCalledTimes(1)
})

it('does not create an optimistic lifecycle for a projection whose owner already expired', () => {
  createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput,
    jest.fn(), () => false)
  expect(mockLifecycle).not.toHaveBeenCalled()
})

it('does not project terminal events after ownership changes', async () => {
  let current = true
  const projection = createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput,
    jest.fn(), () => current)
  jest.clearAllMocks()
  current = false
  await projection({ conversationId: run.conversationId, run })
  expect(mockFlushBuffers).not.toHaveBeenCalled()
  expect(mockUpdateMessage).not.toHaveBeenCalled()
  expect(mockFinishTask).not.toHaveBeenCalled()
})

it('retains the projection ownership predicate inside the asynchronous terminal flush', async () => {
  let current = true
  const owns = () => current
  mockFlushBuffers.mockImplementationOnce(async (_conversation, _message, guard) => {
    expect(guard).toBe(owns)
    current = false
  })
  const projection = createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput,
    jest.fn(), owns)
  await projection({ conversationId: run.conversationId, run })
  expect(mockFlushBuffers).toHaveBeenCalledWith('conversation-gap', 'message-gap', owns)
  expect(mockUpdateMessage).not.toHaveBeenCalled()
  expect(mockFinishTask).not.toHaveBeenCalled()
})

it('preserves recovery ownership through the awaited buffer flush', async () => {
  let current = true
  const owns = () => current
  mockFlushBuffers.mockImplementationOnce(async (_conversation, _message, guard) => {
    expect(guard).toBe(owns)
    current = false
  })
  await recoverChatProjection(run, owns)
  expect(mockFlushBuffers).toHaveBeenCalledWith('conversation-gap', 'message-gap', owns)
  expect(mockUpdateMessage).not.toHaveBeenCalled()
})

const pausedRun = (reason: HarnessPauseReason = 'context_capacity'): AssistantRun => ({
  ...run,
  engineVersion: HARNESS_ENGINE_VERSION,
  journalSequence: 8,
  status: 'paused',
  completedAt: undefined,
  result: undefined,
  lifecycleCheckpoint: { waitingReason: reason, phase: 'provider', recovery: 'resumable' } as AssistantRun['lifecycleCheckpoint'],
})
const pauseEvent = (reason?: HarnessPauseReason) => ({
  conversationId: run.conversationId,
  run: pausedRun(reason),
  journalEntry: {
    schema: 'islemind.assistant-run-journal-entry.v1' as const,
    runId: run.id, sequence: 8, occurredAt: 40, type: 'run.paused' as const,
  },
})

it.each(['context_capacity', 'budget_exhausted', 'process_restart'] as const)(
  'projects %s as a durable nonterminal pause, not waiting, failure or completion', async reason => {
    const terminal = jest.fn()
    const projection = createPlainChatProjection({
      conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap',
    } as PlainChatProjectionInput, terminal)
    await projection(pauseEvent(reason))
    expect(mockFlushBuffers).toHaveBeenCalledWith('conversation-gap', 'message-gap')
    expect(mockLifecycle).toHaveBeenLastCalledWith('conversation-gap', 'message-gap', 'paused', {
      at: 40, summary: `agentTasks.reason.${reason}`, traceId: `harness-pause-v1:${run.id}:8`,
    })
    expect(mockFlushMessage).toHaveBeenCalledWith('conversation-gap', 'message-gap')
    expect(mockMessage.status).toBe('streaming')
    expect(mockMessage.completedAt).toBeUndefined()
    expect(mockPauseTask).toHaveBeenCalledWith('conversation-gap', 'message-gap', 40)
    expect(mockPauseTask.mock.invocationCallOrder[0]).toBeGreaterThan(mockLifecycle.mock.invocationCallOrder[0])
    expect(mockResumeTask).not.toHaveBeenCalled()
    expect(mockFinishTask).not.toHaveBeenCalled()
    expect(terminal).not.toHaveBeenCalled()
  },
)

it.each(['operation', 'confirmation', 'pending-decision', 'complete', 'reconciliation', 'child', 'legacy'])(
  'keeps an unsafe %s pause visible without issuing a resumable UI identity', async variant => {
    const durable = pausedRun()
    if (variant === 'operation' || variant === 'confirmation' || variant === 'complete') durable.lifecycleCheckpoint = { ...durable.lifecycleCheckpoint!, phase: variant }
    if (variant === 'pending-decision') durable.pendingModelOperation = {} as PendingModelOperation
    if (variant === 'reconciliation') durable.lifecycleCheckpoint = { ...durable.lifecycleCheckpoint!, recovery: 'reconciliation-required' }
    if (variant === 'child') durable.parentRunId = run.id
    if (variant === 'legacy') durable.engineVersion = undefined
    await recoverChatProjection(durable)
    expect(mockLifecycle).toHaveBeenLastCalledWith('conversation-gap', 'message-gap', 'paused',
      expect.objectContaining({ traceId: `harness-pause:${run.id}` }))
    expect(mockFinishTask).not.toHaveBeenCalled()
  },
)

function pausedSavedSummary(): AssistantRun {
  const durable = pausedRun('process_restart')
  return { ...durable, lifecycleCheckpoint: createHarnessCheckpoint({
    request: { schema: CHAT_REQUEST_SCHEMA, conversationId: durable.conversationId, providerId: durable.providerId, model: durable.model,
      messages: [{ id: 'summary', role: 'system', text: 'Saved summary' }], generationParameterSources: {} },
    summaryRecovery: { schema: 'islemind.application-summary-recovery.v1', bodyDigest: 'a'.repeat(64),
      identity: { providerId: durable.providerId, model: durable.model, protocolAdapterId: 'openai-compatible-chat',
        endpointVariant: 'compatible', credentialSource: { kind: 'group', groupId: 'original' } },
      scope: { scopeId: 'original-slot', epoch: 'initial-epoch' } },
    phase: 'provider', recovery: 'reconciliation-required', waitingReason: 'process_restart', effectCertainty: 'none',
    stepIndex: 0, outputText: '', streamEventCount: 0, requiresOperationSession: false, steering: [],
  }) }
}

it('publishes an actionable pause for an exact saved summary before the first dispatch', async () => {
  const durable = pausedSavedSummary()
  await recoverChatProjection(durable)
  expect(mockLifecycle).toHaveBeenLastCalledWith('conversation-gap', 'message-gap', 'paused',
    expect.objectContaining({ traceId: `harness-pause-v1:${durable.id}:${durable.journalSequence}` }))
  expect(mockFlushMessage).toHaveBeenCalledWith('conversation-gap', 'message-gap')
  expect(mockFinishTask).not.toHaveBeenCalled()
})

it.each(['route recorded', 'stream started', 'cancellation requested', 'invalid binding'] as const)(
  'keeps a saved-summary pause non-actionable when %s', async variant => {
    const durable = pausedSavedSummary()
    const checkpoint = durable.lifecycleCheckpoint!
    if (variant === 'route recorded') {
      const { protocolAdapterId, endpointVariant, credentialSource } = checkpoint.summaryRecovery!.identity
      durable.routeDetails = { schema: 'islemind.assistant-run-route-details.v1', attemptId: 'already-attempted',
        protocolAdapterId, endpointVariant, credentialSource, scope: checkpoint.summaryRecovery!.scope }
    } else if (variant === 'stream started') {
      durable.checkpoint = { outputText: '', streamEventCount: 1 }
    } else if (variant === 'cancellation requested') {
      durable.cancellationRequestedAt = 45
    } else {
      durable.lifecycleCheckpoint = { ...checkpoint, summaryRecovery: { ...checkpoint.summaryRecovery!, bodyDigest: 'invalid' } }
    }
    await recoverChatProjection(durable)
    expect(mockLifecycle).toHaveBeenLastCalledWith('conversation-gap', 'message-gap', 'paused',
      expect.objectContaining({ traceId: `harness-pause:${durable.id}` }))
    expect(mockFinishTask).not.toHaveBeenCalled()
  },
)

it('keeps the existing streamed answer until instructions are consumed by a new provider turn', async () => {
  const projection = createPlainChatProjection({ conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap' } as PlainChatProjectionInput, jest.fn())
  const active = { ...run, status: 'running' as const }
  await projection({ conversationId: run.conversationId, run: active,
    journalEntry: { ...pauseEvent().journalEntry, sequence: 9, type: 'run.steered' } })
  expect(mockResetContent).not.toHaveBeenCalled()
  await projection({ conversationId: run.conversationId, run: { ...active,
    lifecycleCheckpoint: { ...pausedRun().lifecycleCheckpoint!, phase: 'provider', outputText: 'baseline', steering: [] } },
    journalEntry: { ...pauseEvent().journalEntry, sequence: 10, type: 'run.checkpointed' } })
  expect(mockResetContent).toHaveBeenCalledWith('conversation-gap', 'message-gap', 'baseline')
})

it.each(['', 'Completed tool summary'])('resets interrupted text to the durable resume baseline %j', async outputText => {
  mockMessage.content = 'Interrupted provider partial'
  mockMessage.responseLifecycle = { stage: 'paused', startedAt: 10, stageStartedAt: 40, history: [] }
  const projection = createPlainChatProjection({
    conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap',
  } as PlainChatProjectionInput, jest.fn())
  expect(mockResetContent).not.toHaveBeenCalled()
  await projection({
    conversationId: run.conversationId, run: { ...run, status: 'running', checkpoint: { outputText, streamEventCount: 1 }, journalSequence: 9 },
    journalEntry: { ...pauseEvent().journalEntry, sequence: 9, type: 'run.resumed' },
  })
  expect(mockResetContent).toHaveBeenCalledWith('conversation-gap', 'message-gap', outputText)
  expect(mockSetStreaming).toHaveBeenCalledWith('conversation-gap', 'message-gap')
  expect(mockResumeTask).toHaveBeenCalledWith('conversation-gap', 'message-gap', 40)
  expect(mockPauseTask).not.toHaveBeenCalled()
})

it('retains saved source citations when a resumed request adds another source', async () => {
  mockMessage.citations = [{ id: 'retained', type: 'knowledge', title: 'Saved source' }]
  const projection = createPlainChatProjection({
    conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap',
  } as PlainChatProjectionInput, jest.fn())
  await projection({
    conversationId: run.conversationId, run: { ...run, status: 'running', journalSequence: 10 },
    journalEntry: { ...pauseEvent().journalEntry, sequence: 10, type: 'stream.event',
      data: { eventType: 'citation', citationId: 'new-source', title: 'New source' } },
  })
  expect(mockMessage.citations?.map(citation => citation.id)).toEqual(['retained', 'new-source'])
})

it('does not acknowledge a paused projection before its persistence settles', async () => {
  let persist!: () => void
  mockFlushMessage.mockReturnValueOnce(new Promise<void>(resolve => { persist = resolve }))
  let acknowledged = false
  const recovery = recoverChatProjection(pausedRun('process_restart')).then(() => { acknowledged = true })
  await Promise.resolve()
  await Promise.resolve()
  expect(mockLifecycle).toHaveBeenCalledWith('conversation-gap', 'message-gap', 'paused', expect.any(Object))
  expect(acknowledged).toBe(false)
  persist()
  await recovery
  expect(acknowledged).toBe(true)
  expect(mockFinishTask).not.toHaveBeenCalled()
})

it('leaves a new live owner untouched during pause recovery', async () => {
  mockFlushBuffers.mockImplementationOnce(async () => { mockLive = true })
  await recoverChatProjection(pausedRun())
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockFlushMessage).not.toHaveBeenCalled()
  expect(mockPauseTask).not.toHaveBeenCalled()
})

it('keeps cancellation authoritative while a pause flush is pending', async () => {
  mockFlushBuffers.mockImplementationOnce(async () => { mockMessage.status = 'cancelled' })
  await recoverChatProjection(pausedRun())
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockMessage.status).toBe('cancelled')
  expect(mockPauseTask).not.toHaveBeenCalled()
})

it('retains the pause projection ownership fence through its awaited flush', async () => {
  let current = true
  const owns = () => current
  mockFlushBuffers.mockImplementationOnce(async (_conversation, _message, guard) => {
    expect(guard).toBe(owns)
    current = false
  })
  await recoverChatProjection(pausedRun(), owns)
  expect(mockFlushBuffers).toHaveBeenCalledWith('conversation-gap', 'message-gap', owns)
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockFinishTask).not.toHaveBeenCalled()
  expect(mockPauseTask).not.toHaveBeenCalled()
})

it('reopens paused presentation only for durable resume and ignores an older pause', async () => {
  const projection = createPlainChatProjection({
    conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap',
  } as PlainChatProjectionInput, jest.fn())
  await projection(pauseEvent())
  jest.clearAllMocks()
  await projection({
    conversationId: run.conversationId, run: { ...run, status: 'running' },
    journalEntry: { ...pauseEvent().journalEntry, sequence: 9, occurredAt: 50, type: 'stream.event',
      data: { eventType: 'trace' } },
  })
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockResumeTask).not.toHaveBeenCalled()
  await projection({
    conversationId: run.conversationId, run: { ...run, status: 'running', journalSequence: 10 },
    journalEntry: { ...pauseEvent().journalEntry, sequence: 10, occurredAt: 60, type: 'run.resumed' },
  })
  expect(mockSetStreaming).toHaveBeenCalledWith('conversation-gap', 'message-gap')
  expect(mockLifecycle).toHaveBeenLastCalledWith('conversation-gap', 'message-gap', 'working', { at: 60 })
  expect(mockResumeTask).toHaveBeenCalledWith('conversation-gap', 'message-gap', 60)
  jest.clearAllMocks()
  await projection(pauseEvent())
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockFlushBuffers).not.toHaveBeenCalled()
  expect(mockPauseTask).not.toHaveBeenCalled()
  expect(mockResumeTask).not.toHaveBeenCalled()
})

it('does not resume task activity for an expired projection owner', async () => {
  const projection = createPlainChatProjection({
    conversation: { id: 'conversation-gap' }, assistantMessageId: 'message-gap',
  }, jest.fn(), () => false)
  await projection({
    conversationId: run.conversationId, run: { ...run, status: 'running', journalSequence: 9 },
    journalEntry: { ...pauseEvent().journalEntry, sequence: 9, type: 'run.resumed' },
  })
  expect(mockResumeTask).not.toHaveBeenCalled()
  expect(mockLifecycle).not.toHaveBeenCalled()
  expect(mockSetStreaming).not.toHaveBeenCalled()
})

it('keeps the real paused activity across inactivity, durable resume and recovered Stop', async () => {
  const activities = jest.requireActual<typeof import('@/modules/tasks/application/conversationTaskActivityRuntime')>(
    '@/modules/tasks/application/conversationTaskActivityRuntime',
  )
  activities.clearConversationTaskActivitiesForTest()
  mockPauseTask.mockImplementation(activities.pauseConversationTaskActivityForMessage)
  mockResumeTask.mockImplementation(activities.resumeConversationTaskActivityForMessage)
  mockFinishTask.mockImplementation(activities.finishConversationTaskActivityForMessage)
  try {
    const activity = activities.startConversationTaskActivity({ conversationId: run.conversationId, messageId: mockMessage.id }, 10)
    const projection = createPlainChatProjection({
      conversation: { id: run.conversationId }, assistantMessageId: mockMessage.id,
    }, jest.fn())
    await projection(pauseEvent())
    const afterStaleWindow = 40 + activities.CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1
    expect(activities.listConversationTaskActivities(afterStaleWindow)).toEqual([expect.objectContaining({
      id: activity.id, status: 'paused', updatedAt: 40,
    })])
    await projection({
      conversationId: run.conversationId, run: { ...run, status: 'running', journalSequence: 9 },
      journalEntry: { ...pauseEvent().journalEntry, sequence: 9, occurredAt: afterStaleWindow, type: 'run.resumed' },
    })
    expect(activities.listConversationTaskActivities(afterStaleWindow)[0]).toMatchObject({ id: activity.id, status: 'running' })
    await projection({
      conversationId: run.conversationId, run: { ...pausedRun(), journalSequence: 10 },
      journalEntry: { ...pauseEvent().journalEntry, sequence: 10, occurredAt: afterStaleWindow + 1 },
    })
    expect(activities.listConversationTaskActivities(afterStaleWindow + 1)[0].status).toBe('paused')
    await recoverChatProjection({ ...run, status: 'cancelled', completedAt: afterStaleWindow + 2, journalSequence: 11 })
    expect(activities.listConversationTaskActivities(afterStaleWindow + 2)[0]).toMatchObject({ id: activity.id, status: 'cancelled' })
    expect(mockMessage.status).toBe('cancelled')
  } finally {
    mockPauseTask.mockReset()
    mockResumeTask.mockReset()
    mockFinishTask.mockReset()
    activities.clearConversationTaskActivitiesForTest()
  }
})

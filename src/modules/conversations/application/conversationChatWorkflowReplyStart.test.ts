import { createConversationChatWorkflowReplyStarter } from './conversationChatWorkflowReplyStart'
import type { ConversationChatWorkflowReplyActiveStream, ConversationChatWorkflowReplyStartDependencies, ConversationChatWorkflowReplyRunStartInput } from './conversationChatWorkflowReplyStart'
import type { AssistantChatWorkflowRunHandle } from '@/modules/assistant-runtime'
import type { ConversationChatWorkflowRuntimeInput, ConversationChatWorkflowRuntimeResolution } from '@/modules/tasks'
import type { Conversation, Message } from '@/types/chatContracts'
import type { Settings } from '@/types/settingsContracts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail })
  return { promise, resolve, reject }
}

it('captures workflow settings, conversation and reviewed options before stop and deferred executor admission', async () => {
  const stop = deferred<void>()
  const completion = deferred<never>()
  const settings = { memoryEnabled: true, agentWorkflowMaxSteps: 2 } as Settings
  const conversation = { id: 'conversation', title: 'Original', messages: [
    { id: 'user', role: 'user', content: 'original request' },
  ] } as Conversation
  const options = { workflowId: 'reviewed-workflow', enabledWorkflowIds: ['reviewed-workflow'], userConfirmed: true }
  let admitted!: ConversationChatWorkflowReplyRunStartInput
  const resolveChatWorkflowReply = jest.fn(async (_input: ConversationChatWorkflowRuntimeInput) => ({
    handled: false, reply: { handled: false, content: '', status: 'skipped' as const, traces: [] },
  }))
  const dependencies: ConversationChatWorkflowReplyStartDependencies = {
    clock: { now: () => 1 }, createMessageId: () => 'response', createAbortController: () => new AbortController(),
    stopConversation: () => stop.promise, addMessage: jest.fn(), getConversation: () => conversation,
    getMessage: () => undefined, updateMessage: jest.fn(), removeMessage: jest.fn(),
    startConversationTaskActivity: jest.fn(), bindConversationTaskCancellation: () => () => undefined,
    finishConversationTaskActivity: jest.fn(), getActiveStream: () => undefined,
    setActiveStream: jest.fn(), clearActiveStream: jest.fn(), commitStreamingText: jest.fn(),
    commitStreamingTraces: jest.fn(), clearStreaming: jest.fn(), readSettings: () => settings,
    resolveRunLimits: () => ({ maxSteps: 2, maxToolCallsPerStep: 1, allowReadOnlyTools: true,
      allowReadWriteTools: false, allowDestructiveTools: false, allowBackgroundContinuation: false,
      requireTrace: true, outputCharLimit: 1024 }), retrieveContext: jest.fn(),
    createChatWorkflowRuntime: () => ({ workflowCheckpoints: {} }) as ReturnType<ConversationChatWorkflowReplyStartDependencies['createChatWorkflowRuntime']>,
    startChatWorkflowRun: input => {
      admitted = input
      return { runId: 'workflow-run', completion: completion.promise } as unknown as ReturnType<ConversationChatWorkflowReplyStartDependencies['startChatWorkflowRun']>
    },
    resolveChatWorkflowReply, startOrdinaryReply: jest.fn(async () => undefined),
    classifyChatError: () => 'unknown', toUserFacingError: value => value, sendFailedFallback: () => 'failed',
    reportError: jest.fn(), buildEstimatedUsage: jest.fn(), estimateTextTokens: () => 1,
  }
  const start = createConversationChatWorkflowReplyStarter(dependencies)
  const pending = start(conversation, 'original request', options)
  settings.memoryEnabled = false
  settings.agentWorkflowMaxSteps = 99
  conversation.title = 'Later'
  conversation.messages[0].content = 'later request'
  options.workflowId = 'unreviewed-workflow'
  options.enabledWorkflowIds.push('unreviewed-workflow')
  stop.resolve()
  for (let index = 0; index < 8; index++) await Promise.resolve()
  await admitted.executor.execute({
    run: { id: 'workflow-run' }, signal: admitted.controller.signal,
  } as Parameters<typeof admitted.executor.execute>[0])
  expect(resolveChatWorkflowReply).toHaveBeenCalledWith(expect.objectContaining({
    conversation: { id: 'conversation', title: 'Original', messages: [
      { id: 'user', role: 'user', content: 'original request' },
    ] },
    settings: { memoryEnabled: true, agentWorkflowMaxSteps: 2 },
    workflowId: 'reviewed-workflow', enabledWorkflowIds: ['reviewed-workflow'], userConfirmed: true,
    signal: admitted.controller.signal,
  }))
  completion.resolve({ ok: true, value: { status: 'succeeded' } } as never)
  await pending
})

function fixture() {
  let conversation = { id: 'conversation', title: 'Reviewed', messages: [
    { id: 'user', role: 'user', content: 'original request', timestamp: 1, status: 'done' },
    { id: 'confirmation', role: 'assistant', content: 'Confirm this action', timestamp: 2, status: 'done' },
  ] } as Conversation
  let activeStream: ConversationChatWorkflowReplyActiveStream | undefined
  const startGuard = jest.fn()
  const stop = jest.fn(async (): Promise<void> => undefined)
  const addMessage = jest.fn((_id: string, message: Message) => {
    conversation = { ...conversation, messages: [...conversation.messages, message] }
  })
  const removeMessage = jest.fn((_id: string, messageId: string) => {
    conversation = { ...conversation, messages: conversation.messages.filter(message => message.id !== messageId) }
  })
  const updateMessage = jest.fn((_id: string, messageId: string, updates: Partial<Message>) => {
    conversation = { ...conversation, messages: conversation.messages.map(message =>
      message.id === messageId ? { ...message, ...updates } : message) }
  })
  const startActivity = jest.fn()
  const finishActivity = jest.fn()
  const createController = jest.fn(() => new AbortController())
  const setActiveStream = jest.fn((_id: string, stream: ConversationChatWorkflowReplyActiveStream) => { activeStream = stream })
  const clearActiveStream = jest.fn(() => { activeStream = undefined })
  const releaseCancellation = jest.fn()
  const bindCancellation = jest.fn(() => releaseCancellation)
  const lifecycleStage = jest.fn()
  const runtime = { workflowCheckpoints: {} } as ReturnType<ConversationChatWorkflowReplyStartDependencies['createChatWorkflowRuntime']>
  const createRuntime = jest.fn(() => runtime)
  const completed = { ok: true, value: { status: 'succeeded' } } as Awaited<AssistantChatWorkflowRunHandle['completion']>
  const startRun = jest.fn((_input: ConversationChatWorkflowReplyRunStartInput): AssistantChatWorkflowRunHandle => ({
    runId: 'workflow-run' as AssistantChatWorkflowRunHandle['runId'], completion: Promise.resolve(completed),
  }))
  const reportError = jest.fn()
  const dependencies: ConversationChatWorkflowReplyStartDependencies = {
    clock: { now: () => 3 }, createMessageId: () => 'response', createAbortController: createController,
    captureStartGuard: () => startGuard, stopConversation: stop, addMessage, removeMessage, updateMessage,
    getConversation: () => conversation, getMessage: (_id, messageId) => conversation.messages.find(message => message.id === messageId),
    projectLifecycleStage: lifecycleStage, startConversationTaskActivity: startActivity,
    finishConversationTaskActivity: finishActivity, bindConversationTaskCancellation: bindCancellation,
    getActiveStream: () => activeStream, setActiveStream, clearActiveStream,
    commitStreamingText: jest.fn(), commitStreamingTraces: jest.fn(), clearStreaming: jest.fn(),
    readSettings: () => ({} as Settings), resolveRunLimits: jest.fn(), retrieveContext: jest.fn(),
    createChatWorkflowRuntime: createRuntime, startChatWorkflowRun: startRun, resolveChatWorkflowReply: jest.fn(),
    startOrdinaryReply: jest.fn(), classifyChatError: () => 'unknown', toUserFacingError: message => message,
    sendFailedFallback: () => 'request changed', reportError, buildEstimatedUsage: jest.fn(), estimateTextTokens: () => 1,
  }
  const canStart = jest.fn(() => true)
  const onReplyProjected = jest.fn((_responseMessageId: string) => {
    removeMessage(conversation.id, 'confirmation')
    return true
  })
  return {
    start: createConversationChatWorkflowReplyStarter(dependencies),
    read: () => conversation, replace: (next: Conversation) => { conversation = next },
    request: () => ({ ...conversation, messages: conversation.messages.filter(message => message.id !== 'confirmation')
      .map(message => ({ ...message })) }),
    active: () => activeStream, lifecycle: { canStart, onReplyProjected },
    startGuard, stop, addMessage, removeMessage, startActivity, finishActivity, createController, setActiveStream,
    clearActiveStream, releaseCancellation, bindCancellation, lifecycleStage, createRuntime, startRun, reportError,
    resolveReply: jest.mocked(dependencies.resolveChatWorkflowReply),
  }
}

it('rechecks admission after its Stop and consumes confirmation only after the replacement is projected', async () => {
  const test = fixture()
  const stop = deferred<void>()
  test.stop.mockReturnValueOnce(stop.promise)
  test.lifecycle.canStart.mockImplementationOnce(() => {
    expect(test.startGuard).toHaveBeenCalledTimes(2)
    expect(test.addMessage).not.toHaveBeenCalled()
    return true
  })
  test.lifecycle.onReplyProjected.mockImplementationOnce(responseMessageId => {
    expect(responseMessageId).toBe('response')
    expect(test.read().messages.map(message => message.id)).toEqual(['user', 'confirmation', 'response'])
    expect(test.startActivity).not.toHaveBeenCalled()
    expect(test.startRun).not.toHaveBeenCalled()
    test.removeMessage('conversation', 'confirmation')
    return true
  })
  const request = test.request()
  expect(request.messages[0]).not.toBe(test.read().messages[0])
  const pending = test.start(request, 'original request', { userConfirmed: true }, test.lifecycle)
  expect(test.stop).toHaveBeenCalledWith('conversation')
  expect(test.lifecycle.canStart).not.toHaveBeenCalled()
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'confirmation'])
  stop.resolve()
  await pending
  expect(test.lifecycle.canStart).toHaveBeenCalledTimes(1)
  expect(test.lifecycle.onReplyProjected).toHaveBeenCalledTimes(1)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response'])
  expect(test.startRun).toHaveBeenCalledTimes(1)
  expect(test.startRun).toHaveBeenCalledWith(expect.objectContaining({
    conversationMessageIds: ['user'], requestMessageId: 'user', responseMessageId: 'response',
  }))
})

it('keeps confirmation available when the final admission check declines', async () => {
  const test = fixture()
  test.lifecycle.canStart.mockReturnValueOnce(false)
  await test.start(test.request(), 'original request', {}, test.lifecycle)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'confirmation'])
  expect(test.addMessage).not.toHaveBeenCalled()
  expect(test.removeMessage).not.toHaveBeenCalled()
  expect(test.lifecycle.onReplyProjected).not.toHaveBeenCalled()
  expect(test.startRun).not.toHaveBeenCalled()
  await test.start(test.request(), 'original request', {}, test.lifecycle)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response'])
  expect(test.startRun).toHaveBeenCalledTimes(1)
})

it.each(['stop', 'projection'] as const)('preserves confirmation and permits retry after %s rejects before a replacement exists', async stage => {
  const test = fixture()
  const failure = new Error(`${stage} failed`)
  if (stage === 'stop') test.stop.mockRejectedValueOnce(failure)
  else test.addMessage.mockImplementationOnce(() => { throw failure })
  await expect(test.start(test.request(), 'original request', {}, test.lifecycle)).rejects.toBe(failure)
  expect(test.lifecycle.onReplyProjected).not.toHaveBeenCalled()
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'confirmation'])
  expect(test.startActivity).not.toHaveBeenCalled()
  expect(test.startRun).not.toHaveBeenCalled()
  await test.start(test.request(), 'original request', {}, test.lifecycle)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response'])
  expect(test.startRun).toHaveBeenCalledTimes(1)
})

it('removes only its new placeholder when projection introduces newer history and consent is declined', async () => {
  const test = fixture()
  test.addMessage.mockImplementationOnce((_id, message) => {
    test.replace({ ...test.read(), messages: [...test.read().messages, message, {
      id: 'new-user', role: 'user', content: 'New request', status: 'done', timestamp: 4,
    }] })
  })
  test.lifecycle.onReplyProjected.mockImplementationOnce(() => {
    expect(test.read().messages.at(-1)?.id).toBe('new-user')
    return false
  })
  await test.start(test.request(), 'original request', {}, test.lifecycle)
  expect(test.removeMessage.mock.calls).toEqual([['conversation', 'response']])
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'confirmation', 'new-user'])
  expect(test.startActivity).not.toHaveBeenCalled()
  expect(test.createController).not.toHaveBeenCalled()
  expect(test.startRun).not.toHaveBeenCalled()
})

it.each(['removed', 'changed', 'newer user'] as const)('rejects detached request history that is %s during Stop', async change => {
  const test = fixture()
  const stop = deferred<void>()
  test.stop.mockReturnValueOnce(stop.promise)
  const pending = test.start(test.request(), 'original request', {}, test.lifecycle)
  const current = test.read()
  const messages = change === 'removed' ? current.messages.filter(message => message.id !== 'user')
    : change === 'changed' ? current.messages.map(message => message.id === 'user' ? { ...message, content: 'Changed request' } : message)
      : [...current.messages, { id: 'new-user', role: 'user' as const, content: 'New request', timestamp: 4, status: 'done' as const }]
  test.replace({ ...current, messages })
  stop.resolve()
  await expect(pending).rejects.toThrow('request changed')
  expect(test.lifecycle.canStart).not.toHaveBeenCalled()
  expect(test.addMessage).not.toHaveBeenCalled()
  expect(test.startRun).not.toHaveBeenCalled()
})

it('retains the ordinary three-argument history identity guard', async () => {
  const test = fixture()
  const stop = deferred<void>()
  test.stop.mockReturnValueOnce(stop.promise)
  const request = test.read()
  const pending = test.start(request, 'original request', {})
  test.replace({ ...request, messages: request.messages.map(message => ({ ...message })) })
  stop.resolve()
  await expect(pending).rejects.toThrow('request changed')
  expect(test.addMessage).not.toHaveBeenCalled()
  expect(test.startRun).not.toHaveBeenCalled()
})

const setupFailures = ['activity', 'controller', 'stream', 'sending', 'runtime', 'waiting', 'run', 'binding', 'registered stream'] as const

it.each(setupFailures)('keeps synchronous %s failure on the replacement and cleans up its resources', async stage => {
  const test = fixture()
  const failure = new Error(`${stage} failed`)
  const fail = () => { throw failure }
  if (stage === 'activity') test.startActivity.mockImplementationOnce(fail)
  if (stage === 'controller') test.createController.mockImplementationOnce(fail)
  if (stage === 'stream') test.setActiveStream.mockImplementationOnce(fail)
  if (stage === 'sending' || stage === 'waiting') test.lifecycleStage.mockImplementation(input => {
    if (input.stage === stage) throw failure
  })
  if (stage === 'runtime') test.createRuntime.mockImplementationOnce(fail)
  if (stage === 'run') test.startRun.mockImplementationOnce(fail)
  if (stage === 'binding') test.bindCancellation.mockImplementationOnce(fail)
  if (stage === 'registered stream') {
    test.setActiveStream.mockImplementationOnce(test.setActiveStream.getMockImplementation()!).mockImplementationOnce(fail)
  }
  await test.start(test.request(), 'original request', {}, test.lifecycle)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response'])
  expect(test.read().messages.at(-1)).toEqual(expect.objectContaining({
    status: 'error', content: failure.message, responseText: failure.message,
  }))
  expect(test.reportError).toHaveBeenCalledWith(failure.message)
  expect(test.finishActivity).toHaveBeenCalledWith('conversation', 'response', 'failed', expect.anything())
  expect(test.active()).toBeUndefined()
  expect(test.startRun).toHaveBeenCalledTimes(['run', 'binding', 'registered stream'].includes(stage) ? 1 : 0)
  const created = test.createController.mock.results.find(result => result.type === 'return')?.value
  if (created) expect(created.signal.aborted).toBe(true)
  expect(test.releaseCancellation).toHaveBeenCalledTimes(stage === 'registered stream' ? 1 : 0)
  expect(test.lifecycle.onReplyProjected).toHaveBeenCalledTimes(1)
})

it.each(['failure result', 'rejection'] as const)('keeps completion %s on one replacement without replaying the workflow', async kind => {
  const test = fixture()
  const completion = deferred<Awaited<AssistantChatWorkflowRunHandle['completion']>>()
  const failure = new Error('workflow failed')
  test.startRun.mockReturnValueOnce({ runId: 'workflow-run' as AssistantChatWorkflowRunHandle['runId'], completion: completion.promise })
  const pending = test.start(test.request(), 'original request', {}, test.lifecycle)
  await Promise.resolve()
  expect(test.startRun).toHaveBeenCalledTimes(1)
  const streamDone = test.active()?.done
  if (kind === 'failure result') {
    completion.resolve({ ok: false, error: { code: 'context_assembly_failed', message: failure.message, retryable: true } })
  } else completion.reject(failure)
  await pending
  await expect(streamDone).resolves.toBeUndefined()
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response'])
  expect(test.read().messages.at(-1)).toEqual(expect.objectContaining({ status: 'error', content: failure.message }))
  expect(test.startRun).toHaveBeenCalledTimes(1)
  expect(test.addMessage).toHaveBeenCalledTimes(1)
  expect(test.releaseCancellation).toHaveBeenCalledTimes(1)
  expect(test.active()).toBeUndefined()
})

it.each(['cancelled', 'done', 'fallback'] as const)('does not project a late %s resolution after the runtime pauses its executor', async kind => {
  const test = fixture()
  const completion = deferred<Awaited<AssistantChatWorkflowRunHandle['completion']>>()
  const resolution = deferred<ConversationChatWorkflowRuntimeResolution>()
  test.startRun.mockReturnValueOnce({ runId: 'workflow-run' as AssistantChatWorkflowRunHandle['runId'], completion: completion.promise })
  test.resolveReply.mockReturnValueOnce(resolution.promise)
  const pending = test.start(test.request(), 'original request', {}, test.lifecycle)
  await Promise.resolve()
  const [input] = test.startRun.mock.calls[0]
  const execution = new AbortController()
  const executing = input.executor.execute({ run: { id: 'workflow-run' }, signal: execution.signal } as Parameters<typeof input.executor.execute>[0])
  execution.abort()
  expect(input.controller.signal.aborted).toBe(false)
  resolution.resolve({
    handled: kind !== 'fallback',
    reply: { handled: kind !== 'fallback', status: kind === 'fallback' ? 'skipped' : kind, content: 'Late workflow result', traces: [] },
    ...(kind === 'fallback' ? {} : { patch: { status: kind, content: 'Late workflow result', responseText: 'Late workflow result', completedAt: 4 } }),
  })
  await expect(executing).resolves.toEqual({ outputText: '', eventCount: 0 })
  expect(test.finishActivity).not.toHaveBeenCalled()
  expect(test.removeMessage.mock.calls).toEqual([['conversation', 'confirmation']])
  expect(test.read().messages.at(-1)).toMatchObject({ id: 'response', status: 'streaming', content: '' })
  expect(test.clearActiveStream).not.toHaveBeenCalled()
  expect(test.releaseCancellation).not.toHaveBeenCalled()
  completion.resolve({ ok: true, value: { status: 'paused' } } as Awaited<AssistantChatWorkflowRunHandle['completion']>)
  await pending
  expect(test.reportError).not.toHaveBeenCalled()
  expect(test.releaseCancellation).toHaveBeenCalledTimes(1)
  expect(test.active()).toBeUndefined()
})

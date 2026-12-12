import { createAssistantConversationReplySessionRuntime } from './assistantConversationReplySessionRuntime'

describe('assistant conversation reply session identity', () => {
  it('does not start a reply when the assistant placeholder was removed while append was pending', async () => {
    const conversation = { providerId: 'p', model: 'm' }
    const messages = new Set<string>()
    let finishAppend!: () => void
    const pendingAppend = new Promise<void>(resolve => { finishAppend = resolve })
    let markAppendStarted!: () => void
    const appendStarted = new Promise<void>(resolve => { markAppendStarted = resolve })
    const getConversation = jest.fn((_id: string, requiredMessageId?: string) =>
      requiredMessageId === undefined || messages.has(requiredMessageId) ? conversation : undefined)
    const startConversationTaskActivity = jest.fn()
    const setStreaming = jest.fn()
    const createRequestController = jest.fn(() => new AbortController())
    const setActiveStream = jest.fn()
    const runtime = createAssistantConversationReplySessionRuntime({
      stopConversationMessage: jest.fn(), getConversation,
      now: () => 42, generateId: () => 'placeholder', deferPersistenceUntilAdmission: true,
      appendMessage: (_id, message) => {
        messages.add(message.id)
        markAppendStarted()
        return pendingAppend
      },
      startConversationTaskActivity, setStreaming, createRequestController, setActiveStream,
    })

    const starting = runtime.start({ conversationId: 'conversation' })
    await appendStarted
    expect(messages.delete('placeholder')).toBe(true)
    finishAppend()

    await expect(starting).resolves.toEqual({
      kind: 'missing', reason: 'conversation_not_found', conversationId: 'conversation',
    })
    expect(getConversation.mock.calls).toEqual([['conversation'], ['conversation', 'placeholder']])
    expect(startConversationTaskActivity).not.toHaveBeenCalled()
    expect(setStreaming).not.toHaveBeenCalled()
    expect(createRequestController).not.toHaveBeenCalled()
    expect(setActiveStream).not.toHaveBeenCalled()
  })

  it('does not register activity or a stream when the restore guard changes while append is pending', async () => {
    const failure = new Error('conversation_restore_write_blocked')
    let canStart = true
    let finishAppend!: () => void
    const pendingAppend = new Promise<void>(resolve => { finishAppend = resolve })
    let markAppendStarted!: () => void
    const appendStarted = new Promise<void>(resolve => { markAppendStarted = resolve })
    const startConversationTaskActivity = jest.fn()
    const setStreaming = jest.fn()
    const createRequestController = jest.fn(() => new AbortController())
    const setActiveStream = jest.fn()
    const runtime = createAssistantConversationReplySessionRuntime({
      captureStartGuard: () => () => {
        if (!canStart) throw failure
      },
      stopConversationMessage: jest.fn(),
      getConversation: jest.fn(() => ({ providerId: 'p', model: 'm' })),
      now: () => 42,
      generateId: () => 'placeholder',
      deferPersistenceUntilAdmission: true,
      appendMessage: () => {
        markAppendStarted()
        return pendingAppend
      },
      startConversationTaskActivity,
      setStreaming,
      createRequestController,
      setActiveStream,
    })

    const starting = runtime.start({ conversationId: 'conversation' })
    await appendStarted
    canStart = false
    finishAppend()

    await expect(starting).rejects.toBe(failure)
    expect(startConversationTaskActivity).not.toHaveBeenCalled()
    expect(setStreaming).not.toHaveBeenCalled()
    expect(createRequestController).not.toHaveBeenCalled()
    expect(setActiveStream).not.toHaveBeenCalled()
  })

  it('projects an append persistence failure and propagates the original error', async () => {
    const failure = new Error('placeholder write failed')
    const getConversation = jest.fn(() => ({ providerId: 'p', model: 'm' }))
    const projectAppendFailure = jest.fn()
    const startConversationTaskActivity = jest.fn()
    const setActiveStream = jest.fn()
    const runtime = createAssistantConversationReplySessionRuntime({
      stopConversationMessage: jest.fn(), getConversation,
      now: () => 42, generateId: () => 'placeholder',
      appendMessage: async () => { throw failure },
      projectAppendFailure, startConversationTaskActivity, setActiveStream,
      setStreaming: jest.fn(), createRequestController: () => new AbortController(),
    })

    await expect(runtime.start({ conversationId: 'conversation' })).rejects.toBe(failure)
    expect(projectAppendFailure).toHaveBeenCalledWith({
      conversationId: 'conversation', assistantMessageId: 'placeholder', error: failure,
    })
    expect(getConversation).toHaveBeenCalledTimes(1)
    expect(startConversationTaskActivity).not.toHaveBeenCalled()
    expect(setActiveStream).not.toHaveBeenCalled()
  })

  it('forwards the exact answer target after stop, and never registers an active request when append rejects a stale target', async () => {
    let finishStop!: () => void
    const stopping = new Promise<void>(resolve => { finishStop = resolve })
    const appendMessage = jest.fn(async () => { throw new Error('conversation_answer_target_changed') })
    const setActiveStream = jest.fn()
    const runtime = createAssistantConversationReplySessionRuntime({
      stopConversationMessage: () => stopping,
      getConversation: () => ({ providerId: 'p', model: 'm' }),
      now: () => 42, generateId: () => 'new-attempt', appendMessage, setActiveStream,
      deferPersistenceUntilAdmission: true,
      startConversationTaskActivity: jest.fn(), setStreaming: jest.fn(), createRequestController: () => new AbortController(),
    })
    const starting = runtime.start({ conversationId: 'conversation', answerVersionOf: 'old-answer' })
    expect(appendMessage).not.toHaveBeenCalled()
    finishStop()
    await expect(starting).rejects.toThrow('conversation_answer_target_changed')
    expect(appendMessage).toHaveBeenCalledWith('conversation', expect.objectContaining({ id: 'new-attempt' }), { persist: false, answerVersionOf: 'old-answer' })
    expect(setActiveStream).not.toHaveBeenCalled()
  })
  it('does not append or start a replacement reply if durable cancellation fails', async () => {
    const appendMessage = jest.fn()
    const setActiveStream = jest.fn()
    const failure = new Error('cancellation write failed')
    let rejectStop!: (error: Error) => void
    const stopping = new Promise<void>((_resolve, reject) => { rejectStop = reject })
    const runtime = createAssistantConversationReplySessionRuntime({
      stopConversationMessage: () => stopping,
      getConversation: () => ({ providerId: 'unused', model: 'unused' }),
      now: () => 42, generateId: () => 'replacement', appendMessage, setActiveStream,
      startConversationTaskActivity: jest.fn(), setStreaming: jest.fn(),
      createRequestController: () => new AbortController(),
    })
    const starting = runtime.start({ conversationId: 'conversation-1' })
    await Promise.resolve()
    expect(appendMessage).not.toHaveBeenCalled()
    rejectStop(failure)
    await expect(starting).rejects.toBe(failure)
    expect(appendMessage).not.toHaveBeenCalled()
    expect(setActiveStream).not.toHaveBeenCalled()
  })

  it('leaves placeholder attribution unknown until evidence identifies the actual producing route', async () => {
    const appended: unknown[] = []
    const runtime = createAssistantConversationReplySessionRuntime({
      stopConversationMessage: jest.fn(),
      getConversation: () => ({ providerId: 'openai-primary', model: 'gpt-5.2' }),
      now: () => 42,
      generateId: () => 'assistant-1',
      appendMessage: (_conversationId, message) => {
        appended.push(message)
      },
      startConversationTaskActivity: jest.fn(),
      setStreaming: jest.fn(),
      createRequestController: () => new AbortController(),
      setActiveStream: jest.fn(),
    })

    await runtime.start({ conversationId: 'conversation-1' })

    expect(appended).toEqual([{
      id: 'assistant-1', role: 'assistant', content: '', status: 'streaming',
      timestamp: 42, startedAt: 42,
    }])
    expect(appended[0]).not.toHaveProperty('providerId')
    expect(appended[0]).not.toHaveProperty('model')
    expect(appended[0]).not.toHaveProperty('generationProtocol')
  })
})

import {
  createAssistantConversationProviderStreamingRuntime,
  createAssistantStreamProjectionPolicy,
  type AssistantConversationActiveProviderStream,
  type AssistantConversationProviderStreamingRuntimeDependencies,
  type AssistantConversationProviderStreamingRuntimeInput,
} from '@/modules/assistant-runtime'

describe('assistant provider streaming runtime', () => {
  it('admits only the first terminal callback', async () => {
    const requestController = new AbortController()
    const providerController = new AbortController()
    const providerDone = new Promise<void>(() => undefined)
    const result = { text: 'completed' }
    const providerError = new Error('late provider failure')
    let callbacks: {
      onDone: (value: typeof result) => void
      onError: (error: Error) => void
    } | undefined
    let activeStream: AssistantConversationActiveProviderStream | undefined
    let completionCalls = 0
    let providerFailureCalls = 0
    let clearCalls = 0

    const runtime = createAssistantConversationProviderStreamingRuntime<
      { readonly signal: AbortSignal },
      typeof result,
      Error,
      readonly unknown[],
      unknown
    >({
      createProjection() {
        return { pushText() {}, pushTrace() {}, flush() {} }
      },
      async dispatch(_request, _onChunk, onDone, onError) {
        callbacks = { onDone, onError }
        return { controller: providerController, done: providerDone }
      },
      getActiveStream() {
        return activeStream
      },
      setActiveStream(_conversationId, handle) {
        activeStream = handle
      },
      clearActiveStream() {
        clearCalls += 1
        activeStream = undefined
      },
      isMessageCancelled() {
        return false
      },
    })

    const started = await runtime.start({
      conversationId: 'conversation-stream-duplicate-terminal',
      assistantMessageId: 'assistant-stream-duplicate-terminal',
      request: { signal: requestController.signal },
      requestController,
      async complete() {
        completionCalls += 1
      },
      completionFailed() {
        throw new Error('completion failure must not be projected')
      },
      providerFailed() {
        providerFailureCalls += 1
      },
      citations() {},
      startFailed(error) {
        throw error
      },
    })

    expect(started.kind).toBe('started')
    callbacks?.onDone(result)
    callbacks?.onDone(result)
    callbacks?.onError(providerError)
    await Promise.resolve()

    expect(completionCalls).toBe(1)
    expect(providerFailureCalls).toBe(0)
    expect(clearCalls).toBe(0)
    expect(activeStream?.messageId).toBe('assistant-stream-duplicate-terminal')
  })

  it('does not project a second provider failure callback', async () => {
    const requestController = new AbortController()
    const providerController = new AbortController()
    const providerDone = new Promise<void>(() => undefined)
    const providerError = new Error('provider failed')
    let callbacks: { onError: (error: Error) => void } | undefined
    let providerFailureCalls = 0
    let clearCalls = 0

    const runtime = createAssistantConversationProviderStreamingRuntime<
      { readonly signal: AbortSignal },
      { readonly text: string },
      Error,
      readonly unknown[],
      unknown
    >({
      createProjection() {
        return { pushText() {}, pushTrace() {}, flush() {} }
      },
      async dispatch(_request, _onChunk, _onDone, onError) {
        callbacks = { onError }
        return { controller: providerController, done: providerDone }
      },
      getActiveStream() {
        return {
          controller: providerController,
          messageId: 'assistant-stream-duplicate-failure',
        }
      },
      setActiveStream() {},
      clearActiveStream() {
        clearCalls += 1
      },
      isMessageCancelled() {
        return false
      },
    })

    const started = await runtime.start({
      conversationId: 'conversation-stream-duplicate-failure',
      assistantMessageId: 'assistant-stream-duplicate-failure',
      request: { signal: requestController.signal },
      requestController,
      async complete() {},
      completionFailed() {
        throw new Error('completion failure must not be projected')
      },
      providerFailed(error) {
        providerFailureCalls += 1
        expect(error).toBe(providerError)
      },
      citations() {},
      startFailed(error) {
        throw error
      },
    })

    expect(started.kind).toBe('started')
    callbacks?.onError(providerError)
    callbacks?.onError(providerError)

    expect(providerFailureCalls).toBe(1)
    expect(clearCalls).toBe(1)
  })
})

type StreamingDependencies = AssistantConversationProviderStreamingRuntimeDependencies<
  { signal: AbortSignal }, { text: string }, Error, string[], string
>
type StreamingInput = AssistantConversationProviderStreamingRuntimeInput<
  { signal: AbortSignal }, { text: string }, Error, string[], string
>

function createStreamingHarness() {
  const requestController = new AbortController()
  const providerController = new AbortController()
  let resolveDone!: () => void
  let rejectDone!: (error: Error) => void
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  const handle = { controller: providerController, done }
  let callbacks!: {
    text: Parameters<StreamingDependencies['dispatch']>[1]
    complete: Parameters<StreamingDependencies['dispatch']>[2]
    error: Parameters<StreamingDependencies['dispatch']>[3]
    citations: Parameters<StreamingDependencies['dispatch']>[4]
    trace: Parameters<StreamingDependencies['dispatch']>[5]
  }
  const state: { active?: AssistantConversationActiveProviderStream; cancelled: boolean } = {
    cancelled: false,
  }
  const projection = { pushText: jest.fn(), pushTrace: jest.fn(), flush: jest.fn() }
  const dependencies: StreamingDependencies = {
    createProjection: jest.fn(() => projection),
    dispatch: jest.fn(async (_request, text, complete, error, citations, trace) => {
      callbacks = { text, complete, error, citations, trace }
      return handle
    }),
    getActiveStream: () => state.active,
    setActiveStream: jest.fn((_conversationId, active) => { state.active = active }),
    clearActiveStream: jest.fn(() => { state.active = undefined }),
    isMessageCancelled: () => state.cancelled,
  }
  const input: StreamingInput = {
    conversationId: 'stream-conversation',
    assistantMessageId: 'stream-message',
    request: { signal: requestController.signal },
    requestController,
    onTextDelta: jest.fn(),
    onTrace: jest.fn(),
    complete: jest.fn(async () => undefined),
    completionFailed: jest.fn(),
    providerFailed: jest.fn(),
    citations: jest.fn(),
    startFailed: jest.fn(),
  }
  return {
    runtime: createAssistantConversationProviderStreamingRuntime(dependencies),
    dependencies, input, projection, state, handle, resolveDone, rejectDone,
    get callbacks() { return callbacks },
  }
}

function expectNoProviderEffects(harness: ReturnType<typeof createStreamingHarness>) {
  expect(harness.projection.pushText).not.toHaveBeenCalled()
  expect(harness.projection.pushTrace).not.toHaveBeenCalled()
  expect(harness.input.onTextDelta).not.toHaveBeenCalled()
  expect(harness.input.onTrace).not.toHaveBeenCalled()
  expect(harness.input.citations).not.toHaveBeenCalled()
  expect(harness.input.complete).not.toHaveBeenCalled()
  expect(harness.input.providerFailed).not.toHaveBeenCalled()
  expect(harness.input.completionFailed).not.toHaveBeenCalled()
  expect(harness.input.startFailed).not.toHaveBeenCalled()
}

describe('provider stream cancellation boundaries', () => {
  it('discards buffered text and traces if the message changes owner before the timers fire', async () => {
    const harness = createStreamingHarness()
    const scheduled: Array<() => void> = []
    const appendContent = jest.fn()
    const upsertTrace = jest.fn()
    const policy = createAssistantStreamProjectionPolicy({
      schedule(callback) {
        scheduled.push(callback)
        return () => undefined
      },
      appendContent,
      upsertTrace,
      clampTraceContent: (content) => content,
    })
    harness.dependencies.createProjection = (identity) => {
      const projection = policy.start(identity)
      return {
        ...projection,
        pushTrace: (title) => projection.pushTrace({ id: 'trace', type: 'system', title, status: 'running' }),
      }
    }
    await harness.runtime.start(harness.input)
    harness.callbacks.text('buffered')
    harness.callbacks.trace('buffered trace')
    expect(scheduled).toHaveLength(2)
    harness.state.active = { controller: new AbortController(), messageId: harness.input.assistantMessageId }
    for (const callback of scheduled) callback()
    harness.resolveDone()
    await harness.handle.done

    expect(appendContent).not.toHaveBeenCalled()
    expect(upsertTrace).not.toHaveBeenCalled()
  })

  it('preserves a replacement installed synchronously during a failure flush', async () => {
    const harness = createStreamingHarness()
    await harness.runtime.start(harness.input)
    const replacement = { controller: new AbortController(), messageId: harness.input.assistantMessageId }
    harness.projection.flush.mockImplementationOnce(() => { harness.state.active = replacement })
    harness.callbacks.error(new Error('old failure'))
    expect(harness.state.active).toBe(replacement)
    expect(harness.input.providerFailed).not.toHaveBeenCalled()
    harness.resolveDone()
  })

  it('does not replace a retry when the old dispatch returns late', async () => {
    const harness = createStreamingHarness()
    const starting = harness.runtime.start(harness.input)
    const retry = { controller: new AbortController(), messageId: harness.input.assistantMessageId }
    harness.state.active = retry

    expect(await starting).toEqual({ kind: 'cancelled' })
    expect(harness.handle.controller.signal.aborted).toBe(true)
    expect(harness.state.active).toBe(retry)
    expectNoProviderEffects(harness)
    harness.resolveDone()
  })

  it.each(['error', 'complete', 'settled'] as const)(
    'preserves a retry of the same message after a late %s',
    async (terminal) => {
      const harness = createStreamingHarness()
      await harness.runtime.start(harness.input)
      const retry = { controller: new AbortController(), messageId: harness.input.assistantMessageId }
      harness.state.active = retry
      harness.callbacks.text('old')
      harness.callbacks.citations(['old source'])
      harness.callbacks.trace('old trace')
      if (terminal === 'error') harness.callbacks.error(new Error('old failure'))
      if (terminal === 'complete') harness.callbacks.complete({ text: 'old answer' })
      harness.resolveDone()
      await harness.handle.done

      expect(harness.state.active).toBe(retry)
      expectNoProviderEffects(harness)
    },
  )

  it.each(['error', 'complete', 'silent', 'disconnect'] as const)(
    'ignores old output and %s after a replacement has already settled',
    async (terminal) => {
      const first = createStreamingHarness()
      const retry = createStreamingHarness()
      await first.runtime.start(first.input)
      first.dependencies.dispatch = retry.dependencies.dispatch
      await first.runtime.start(retry.input)
      retry.callbacks.complete({ text: 'new answer' })
      retry.resolveDone()
      await retry.handle.done
      expect(first.state.active).toBeUndefined()

      first.callbacks.text('old answer')
      first.callbacks.trace('old trace')
      first.callbacks.citations(['old source'])
      if (terminal === 'error') first.callbacks.error(new Error('late error'))
      else if (terminal === 'complete') first.callbacks.complete({ text: 'old answer' })
      if (terminal === 'disconnect') first.rejectDone(new Error('old disconnect'))
      else first.resolveDone()
      await first.handle.done.catch(() => undefined)
      expectNoProviderEffects(first)
    },
  )

  it.each(['resolved', 'rejected'] as const)(
    'reports a %s transport without a terminal callback once after flushing',
    async (settlement) => {
      const harness = createStreamingHarness()
      const error = new Error('disconnected')
      await harness.runtime.start(harness.input)
      harness.callbacks.text('partial')
      if (settlement === 'rejected') harness.rejectDone(error)
      else harness.resolveDone()
      await harness.handle.done.catch(() => undefined)
      harness.callbacks.complete({ text: 'late' })
      harness.callbacks.error(new Error('late'))
      expect(harness.input.startFailed).toHaveBeenCalledTimes(1)
      const [failure] = jest.mocked(harness.input.startFailed).mock.calls[0]
      if (settlement === 'rejected') expect(failure).toBe(error)
      else expect(failure).toEqual(new Error('The provider stream ended without a terminal lifecycle callback.'))
      expect(harness.projection.flush.mock.invocationCallOrder[0]).toBeLessThan(
        jest.mocked(harness.input.startFailed).mock.invocationCallOrder[0],
      )
      expect(harness.state.active).toBeUndefined()
      expect(harness.input.complete).not.toHaveBeenCalled()
      expect(harness.input.providerFailed).not.toHaveBeenCalled()
    },
  )

  it('keeps the retry active when the old transport settles first', async () => {
    const first = createStreamingHarness()
    const retry = createStreamingHarness()
    await first.runtime.start(first.input)
    first.dependencies.dispatch = retry.dependencies.dispatch
    await first.runtime.start(retry.input)
    first.resolveDone()
    await first.handle.done
    retry.callbacks.text('new answer')
    expect(retry.input.onTextDelta).toHaveBeenCalledWith('new answer')
    expect(first.state.active?.controller).toBe(retry.handle.controller)
    retry.callbacks.complete({ text: 'new answer' })
    retry.resolveDone()
    await retry.handle.done
    await Promise.resolve()
    const { isCurrent } = jest.mocked(retry.input.complete).mock.calls[0][1]
    expect(isCurrent()).toBe(false)
    expect(first.state.active).toBeUndefined()
  })

  it.each(['provider', 'completion'] as const)(
    'keeps the pending %s failure current until a retry takes ownership',
    async (source) => {
      const first = createStreamingHarness()
      const retry = createStreamingHarness()
      let finish!: () => void
      const pending = new Promise<void>((resolve) => { finish = resolve })
      const failure = new Error('failed')
      const project = jest.fn((_error: unknown, _isCurrent?: () => boolean) => pending)
      await first.runtime.start({ ...first.input, providerFailed: project, completionFailed: project })
      if (source === 'provider') first.callbacks.error(failure)
      else {
        jest.mocked(first.input.complete).mockRejectedValueOnce(failure)
        first.callbacks.complete({ text: 'first answer' })
      }
      first.resolveDone()
      await first.handle.done
      await Promise.resolve()
      expect(project).toHaveBeenCalledTimes(1)
      const [error, isCurrent] = project.mock.calls[0]
      expect(error).toBe(failure)
      expect(isCurrent?.()).toBe(true)
      first.dependencies.dispatch = retry.dependencies.dispatch
      await first.runtime.start(retry.input)
      retry.callbacks.complete({ text: 'new answer' })
      retry.resolveDone()
      await retry.handle.done
      expect(isCurrent?.()).toBe(false)
      finish()
      await pending
    },
  )

  it('keeps pending completion current after transport settlement only until a retry starts', async () => {
    const first = createStreamingHarness()
    const retry = createStreamingHarness()
    let rejectCompletion!: (error: Error) => void
    jest.mocked(first.input.complete).mockReturnValueOnce(new Promise((_, reject) => { rejectCompletion = reject }))
    await first.runtime.start(first.input)
    first.callbacks.complete({ text: 'first answer' })
    first.resolveDone()
    await first.handle.done
    const { isCurrent } = jest.mocked(first.input.complete).mock.calls[0][1]
    expect(isCurrent()).toBe(true)

    first.dependencies.dispatch = retry.dependencies.dispatch
    await first.runtime.start(retry.input)
    retry.resolveDone()
    await retry.handle.done
    rejectCompletion(new Error('old completion failed'))
    await Promise.resolve()
    expect(isCurrent()).toBe(false)
    expect(first.input.completionFailed).not.toHaveBeenCalled()
  })

  it.each(['request', 'message'] as const)('does not dispatch a pre-cancelled %s', async (source) => {
    const harness = createStreamingHarness()
    if (source === 'request') harness.input.requestController.abort()
    else harness.state.cancelled = true

    expect(await harness.runtime.start(harness.input)).toEqual({ kind: 'cancelled' })
    expect(harness.dependencies.dispatch).not.toHaveBeenCalled()
    expect(harness.dependencies.createProjection).not.toHaveBeenCalled()
    expect(harness.dependencies.setActiveStream).not.toHaveBeenCalled()
  })

  it('forwards accepted text, traces, citations and completion unchanged', async () => {
    const harness = createStreamingHarness()
    expect(await harness.runtime.start(harness.input)).toEqual({ kind: 'started', handle: harness.handle })
    harness.callbacks.text('partial answer')
    harness.callbacks.trace('working')
    harness.callbacks.citations(['source'])
    harness.callbacks.complete({ text: 'answer' })
    harness.resolveDone()
    await harness.handle.done

    expect(harness.projection.pushText).toHaveBeenCalledWith('partial answer')
    expect(harness.input.onTextDelta).toHaveBeenCalledWith('partial answer')
    expect(harness.projection.pushTrace).toHaveBeenCalledWith('working')
    expect(harness.input.onTrace).toHaveBeenCalledWith('working')
    expect(harness.input.citations).toHaveBeenCalledWith(['source'])
    expect(harness.input.complete).toHaveBeenCalledWith({ text: 'answer' }, expect.objectContaining({
      requestController: harness.input.requestController,
      flush: harness.projection.flush,
    }))
    expect(harness.projection.flush).toHaveBeenCalled()
    expect(harness.state.active).toBeUndefined()
  })

  it.each(['request', 'provider', 'message'] as const)(
    'ignores late output and completion after %s cancellation',
    async (source) => {
      const harness = createStreamingHarness()
      await harness.runtime.start(harness.input)
      if (source === 'request') harness.input.requestController.abort()
      else if (source === 'provider') harness.handle.controller.abort()
      else harness.state.cancelled = true

      harness.callbacks.text('must not reappear')
      harness.callbacks.trace('must not restart a stopped trace')
      harness.callbacks.citations(['late source'])
      harness.callbacks.complete({ text: 'must not finalize a stopped reply' })
      harness.callbacks.error(new Error('late abort error'))
      harness.resolveDone()
      await harness.handle.done

      expectNoProviderEffects(harness)
      expect(harness.projection.flush).toHaveBeenCalled()
      expect(harness.state.active).toBeUndefined()
    },
  )

  it.each(['resolved', 'rejected', 'replaced'] as const)(
    'releases only its own stream when completion precedes the dispatch handle and transport is %s',
    async (settlement) => {
      const harness = createStreamingHarness()
      harness.dependencies.dispatch = async (_request, _text, complete) => {
        complete({ text: 'immediate answer' })
        return harness.handle
      }
      expect(await harness.runtime.start(harness.input)).toEqual({ kind: 'started', handle: harness.handle })
      const replacement = { controller: new AbortController(), messageId: harness.input.assistantMessageId }
      if (settlement === 'replaced') harness.state.active = replacement
      if (settlement === 'rejected') harness.rejectDone(new Error('late disconnect'))
      else harness.resolveDone()
      await harness.handle.done.catch(() => undefined)
      expect(harness.state.active).toBe(settlement === 'replaced' ? replacement : undefined)
      expect(harness.input.complete).toHaveBeenCalledTimes(1)
      expect(harness.input.providerFailed).not.toHaveBeenCalled()
    },
  )

  it('keeps an accepted reply current if dispatch rejects before returning a handle', async () => {
    const harness = createStreamingHarness()
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    jest.mocked(harness.input.complete).mockReturnValueOnce(pending)
    harness.dependencies.dispatch = async (_request, _text, complete) => {
      complete({ text: 'accepted' })
      throw new Error('late dispatch failure')
    }
    const result = await harness.runtime.start(harness.input)
    if (result.kind !== 'started') throw new Error('The accepted reply lost its transport handle')
    expect(result.handle.controller).toBe(harness.input.requestController)
    await result.handle.done
    expect(harness.state.active).toBeUndefined()
    expect(harness.input.complete).toHaveBeenCalledTimes(1)
    const [reply, { isCurrent }] = jest.mocked(harness.input.complete).mock.calls[0]
    expect(reply).toEqual({ text: 'accepted' })
    expect(isCurrent()).toBe(true)
    finish()
    await pending
    await Promise.resolve()
    expect(isCurrent()).toBe(false)
    expect(harness.input.startFailed).not.toHaveBeenCalled()
    expect(harness.input.providerFailed).not.toHaveBeenCalled()
    expect(harness.input.completionFailed).not.toHaveBeenCalled()
  })

  it('ignores callbacks during cancellation before dispatch returns its handle', async () => {
    const harness = createStreamingHarness()
    let returnHandle!: () => void
    const pending = new Promise<void>((resolve) => { returnHandle = resolve })
    const dispatch = harness.dependencies.dispatch
    harness.dependencies.dispatch = async (...args) => {
      const handle = await dispatch(...args)
      await pending
      return handle
    }
    const start = harness.runtime.start(harness.input)
    harness.input.requestController.abort()
    const replacement = { controller: new AbortController(), messageId: 'new-reply' }
    harness.state.active = replacement
    harness.callbacks.text('late output')
    harness.callbacks.trace('late trace')
    harness.callbacks.citations(['late source'])
    harness.callbacks.complete({ text: 'late completion' })
    returnHandle()

    expect(await start).toEqual({ kind: 'cancelled' })
    expect(harness.handle.controller.signal.aborted).toBe(true)
    expect(harness.state.active).toBe(replacement)
    expectNoProviderEffects(harness)
    harness.resolveDone()
  })

  it.each(['complete', 'error', 'settled'] as const)(
    'does not accept data after the %s terminal boundary',
    async (terminal) => {
      const harness = createStreamingHarness()
      await harness.runtime.start(harness.input)
      if (terminal === 'complete') harness.callbacks.complete({ text: 'finished' })
      else if (terminal === 'error') harness.callbacks.error(new Error('failed'))
      else {
        harness.resolveDone()
        await harness.handle.done
      }
      harness.callbacks.text('late data')
      harness.callbacks.trace('late trace')
      harness.callbacks.citations(['late source'])
      expect(harness.projection.pushText).not.toHaveBeenCalled()
      expect(harness.projection.pushTrace).not.toHaveBeenCalled()
      expect(harness.input.citations).not.toHaveBeenCalled()
      harness.resolveDone()
    },
  )

  it('clears an aborted dispatch handle without projecting a failure', async () => {
    const harness = createStreamingHarness()
    const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' })
    harness.dependencies.dispatch = jest.fn(async () => { throw aborted })
    expect(await harness.runtime.start(harness.input)).toEqual({ kind: 'cancelled' })
    expect(harness.state.active).toBeUndefined()
    expectNoProviderEffects(harness)
  })

  it('releases a failed dispatch before reporting the failure', async () => {
    const harness = createStreamingHarness()
    const error = new Error('offline')
    harness.dependencies.dispatch = jest.fn(async () => { throw error })
    expect(await harness.runtime.start(harness.input)).toEqual({ kind: 'failed', error })
    expect(harness.state.active).toBeUndefined()
    expect(harness.input.startFailed).toHaveBeenCalledWith(error, expect.any(Function))
    expect(harness.projection.flush).toHaveBeenCalled()
  })

  it('keeps a dispatch failure current during projection and releases it afterwards', async () => {
    const harness = createStreamingHarness()
    const failure = new Error('offline')
    harness.dependencies.dispatch = async () => { throw failure }
    const observations: boolean[] = []
    const startFailed = jest.fn(async (_error: unknown, isCurrent?: () => boolean) => {
      await Promise.resolve()
      observations.push(isCurrent?.() === true)
    })
    const outcome = await harness.runtime.start({ ...harness.input, startFailed })
    expect(outcome).toEqual({ kind: 'failed', error: failure })
    expect(observations).toEqual([true])
    expect(startFailed.mock.calls[0][1]?.()).toBe(false)
  })

  it('reports rejected continuation completion once and releases the matching stream', async () => {
    const harness = createStreamingHarness()
    const error = new Error('Provider continuation state exceeds the supported size limit.')
    jest.mocked(harness.input.complete).mockRejectedValueOnce(error)
    await harness.runtime.start(harness.input)
    harness.callbacks.complete({ text: 'answer' })
    await Promise.resolve()

    expect(harness.input.completionFailed).toHaveBeenCalledTimes(1)
    expect(harness.input.completionFailed).toHaveBeenCalledWith(error, expect.any(Function))
    expect(harness.state.active).toBeUndefined()
    expect(harness.projection.flush).toHaveBeenCalled()
    harness.callbacks.complete({ text: 'late answer' })
    harness.callbacks.text('late text')
    expect(harness.input.complete).toHaveBeenCalledTimes(1)
    expect(harness.projection.pushText).not.toHaveBeenCalled()
    harness.resolveDone()
  })
})

import { asSocketExecution, deferred, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it.each([
  { bound: 'context window', limit: 6_000, fits: true, failSnapshotWrite: false },
  { bound: 'context window', limit: 1_000, fits: false, failSnapshotWrite: false },
  { bound: 'context window', limit: 1_000, fits: false, failSnapshotWrite: true },
  { bound: 'output maximum', limit: 100, fits: true, failSnapshotWrite: false },
  { bound: 'output maximum', limit: 50, fits: false, failSnapshotWrite: false },
  { bound: 'revoked connection', limit: 50, fits: false, failSnapshotWrite: false },
])('rechecks the $limit-token $bound at WebSocket send (snapshot write failure: $failSnapshotWrite)', async ({ bound, limit, fits, failSnapshotWrite }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const originalSocket = globalThis.WebSocket
  const connected = deferred<FixtureSocket>()
  const send = jest.fn()
  const close = jest.fn()
  class FixtureSocket {
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    send = send
    close = close
    constructor() { connected.resolve(this) }
    message(frame: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(frame) }) }
  }
  globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket
  let pending: Promise<void> | undefined
  let controller: AbortController | undefined
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    controller = execution.controller
    const { req, input, wire, fallbackWire } = execution
    const dispatchNotice = jest.fn(() => {
      if (send.mock.calls.length === 1) throw new Error('Dispatch feedback failed after frame send')
    })
    req.onRequestDispatched = dispatchNotice
    const runId = 'socket-dispatch-budget'
    const reference = { kind: 'request' as const, id: 'socket-dispatch-capacity' }
    const tokens = { inputTokens: 2200, outputTokens: 3, totalTokens: 2203 }
    const revokedError = new Error('Reviewed socket connection changed during handshake')
    const unconstrained = bound === 'revoked connection'
    let revoked = false
    const read = jest.fn(() => {
      if (revoked) throw revokedError
      return undefined
    })
    if (unconstrained) {
      req.executionConstraint = undefined
      req.readCurrentDeploymentLimits = read
    }
    req.maxTokens = 25 // This does not change the 100 tokens in the WebSocket frame.
    req.settings = { ...req.settings, transportMode: 'auto' }
    req.messages = [{ role: 'user', content: 'Retain this exact current project constraint. '.repeat(140) }]
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    await fixture.assistantRunBudgetStore.create(runId)
    req.onExecutionTarget = async target => {
      await execution.observer(target)
      await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId: target.attemptId,
        inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
    }
    const socketExecution = asSocketExecution(execution)
    const body = { type: 'response.create', model: req.model, input: req.messages, max_output_tokens: 100 }
    socketExecution.input.pipeline.rawBody = body
    socketExecution.input.responsesWebSocketTransport = fixture.providers.createResponsesWebSocketTransport({ finalizeCompletion: result => result })
    const capacity = (window: number) => fixture.providers.checkProviderContextCapacity({ body, contextWindow: window })
    expect(() => capacity(6_000)).not.toThrow()
    expect(() => capacity(1_000)).toThrow('context_capacity')

    pending = fixture.executor.executeProviderRuntimeChat(socketExecution.input)
    const socket = await Promise.race([connected.promise, pending.then(() => undefined)])
    if (!socket?.onopen) throw new Error('Expected a connected fixture with its open event still pending')
    expect(send).not.toHaveBeenCalled()
    expect(dispatchNotice).not.toHaveBeenCalled()
    expect(execution.targets).toHaveLength(1)
    const [target] = execution.targets
    expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([
      { attemptId: target.attemptId, settled: false },
    ])
    expect(fixture.executionResources.retainedTextBytes).toBeGreaterThan(0)

    const contextBound = bound === 'context window'
    if (unconstrained) {
      expect(read.mock.calls).toEqual([[req.provider.id, req.model, 'default', undefined]])
      revoked = true
    } else {
      const { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } =
        require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
      await observeProviderModelDeploymentFailure({ ...req }, 400, JSON.stringify({ error: {
        message: contextBound ? `The maximum context length is ${limit} tokens.` : `max_output_tokens must be <= ${limit}`,
      } }), captureProviderModelDeploymentFeedbackScope())
      expect(req.provider.modelDeploymentObservations?.models[req.model]).toBeUndefined()
      expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations?.models[req.model]).toMatchObject([{
        contextWindow: contextBound ? limit : undefined, maxOutputTokens: contextBound ? undefined : limit, credentialGroupId: 'default',
      }])
    }
    expect(send).not.toHaveBeenCalled()

    const snapshotError = new Error('Socket pre-send budget snapshot write failed')
    if (failSnapshotWrite) fixture.hooks.beforeSql = async (sql, values) => {
      if (sql === 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?'
        && JSON.parse(String(values[0])).attempts[0]?.settled) throw snapshotError
    }
    const settle = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
    socket.onopen()
    expect(send).toHaveBeenCalledTimes(fits ? 1 : 0)
    // A thrown notice still allows the socket reply and budget settlement.
    expect(dispatchNotice.mock.results.map(result => result.type)).toEqual(fits ? ['throw'] : [])
    if (fits) {
      expect(JSON.parse(send.mock.calls[0][0])).toEqual(body)
      socket.message({ type: 'response.output_text.delta', delta: 'Socket answer' })
      socket.message({ type: 'response.completed', response: {
        id: 'response-offline', status: 'completed', output: [],
        usage: { input_tokens: tokens.inputTokens, output_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens },
      } })
    }
    await pending

    if (unconstrained) expect(read).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(1)
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(input.onDone).toHaveBeenCalledTimes(fits ? 1 : 0)
    expect(input.onError).toHaveBeenCalledTimes(fits ? 0 : 1)
    if (!fits) expect(input.onError).toHaveBeenCalledWith(expect.objectContaining({
      name: 'ProviderExecutionTargetObserverError',
      cause: failSnapshotWrite ? snapshotError : unconstrained ? revokedError
        : expect.objectContaining({ code: contextBound ? 'context_capacity' : 'max_tokens_exceeded' }),
    }))
    const measured = fits ? { ...tokens, source: 'provider' } : undefined
    expect(settle.mock.calls).toEqual([[{ attemptId: target.attemptId, sequence: 0, settled: true, complete: fits, usage: measured }]])
    if (failSnapshotWrite) {
      const [row] = fixture.native.prepare(`SELECT budget.snapshotJson, owner.pendingReceiptJson
        FROM harness_run_budgets AS budget JOIN harness_attempt_owners AS owner USING (rootRunId)
        WHERE budget.rootRunId = ? AND owner.attemptId = ?`).all(runId, target.attemptId)
      expect(JSON.parse(row.snapshotJson).attempts).toMatchObject([{ attemptId: target.attemptId, sequence: -1, settled: false }])
      expect(JSON.parse(row.pendingReceiptJson)).toEqual({ attemptId: target.attemptId, runId, sequence: 0, settled: true, complete: false })
    }
    const stored = (await fixture.assistantRunBudgetStore.get(runId))?.attempts
    expect(stored).toHaveLength(1)
    expect(stored?.[0]).toMatchObject({ attemptId: target.attemptId, sequence: 0, settled: true, complete: fits })
    expect(stored?.[0].usage).toEqual(measured)
    expect(fixture.executionResources.retainedTextBytes).toBe(0)

    const { loadUsageExecutionDetail } = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await loadUsageExecutionDetail(reference)
    if (fits) expect(detail?.attempts).toMatchObject([{ status: 'success', tokens }])
    else expect(detail?.attempts ?? []).toEqual([])
  } finally {
    controller?.abort()
    try { await pending }
    finally {
      globalThis.WebSocket = originalSocket
      await fixture.close()
    }
  }
})

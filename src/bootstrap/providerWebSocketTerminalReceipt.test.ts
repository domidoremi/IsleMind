import { asSocketExecution, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it.each([false, true])('retains measured WebSocket usage when the terminal budget receipt fails (concurrent stop: %s)', async stopDuringReceipt => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const originalSocket = globalThis.WebSocket
  const send = jest.fn()
  const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
  const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
  const text = 'Answer over WebSocket'
  globalThis.WebSocket = class {
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    send = send
    close() {}
    constructor() {
      queueMicrotask(() => {
        this.onopen?.()
        this.message({ type: 'response.output_text.delta', delta: text })
        this.message({ type: 'response.completed', response: { id: 'resp-offline', status: 'completed',
          model: reportedExecution.model, usage: {
            input_tokens: tokens.inputTokens, output_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens,
          } } })
      })
    }
    message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
  } as unknown as typeof WebSocket
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    const { req, controller, wire, fallbackWire, input } = execution
    const runId = 'socket-terminal-receipt'
    const reference = { kind: 'request' as const, id: runId }
    req.settings = { ...req.settings, transportMode: 'auto' }
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    await fixture.assistantRunBudgetStore.create(runId)
    let attemptId: string | undefined
    req.onExecutionTarget = async target => {
      attemptId = target.attemptId
      await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId,
        inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
    }
    const receiptError = new Error('Terminal WebSocket budget write failed')
    const stopReason = new Error('User stopped during the failed WebSocket budget write')
    const attemptedReceipt = jest.fn()
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql !== 'UPDATE harness_attempt_owners SET pendingReceiptJson = ? WHERE attemptId = ?') return
      const receipt = JSON.parse(String(values[0]))
      if (receipt.runId !== runId || !receipt.settled) return
      attemptedReceipt(receipt)
      if (stopDuringReceipt) controller.abort(stopReason)
      throw receiptError
    }
    const socket = asSocketExecution(execution)
    socket.input.responsesWebSocketTransport = fixture.providers.createResponsesWebSocketTransport({ finalizeCompletion: result => result })

    await fixture.executor.executeProviderRuntimeChat(socket.input)

    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({ type: 'response.create' })
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(input.onChunk).toHaveBeenCalledWith(text)
    expect(input.onDone).not.toHaveBeenCalled()
    expect(input.onError).toHaveBeenCalledTimes(1)
    expect(input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError' }))
    expect(jest.mocked(input.onError).mock.calls[0][0].cause).toBe(receiptError)
    expect(controller.signal.reason).toBe(stopDuringReceipt ? stopReason : undefined)
    expect(attemptedReceipt.mock.calls).toEqual([[expect.objectContaining({ attemptId, settled: true, complete: true,
      usage: { ...tokens, source: 'provider' } })]])
    expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([{ attemptId, settled: false }])
    expect(fixture.native.prepare('SELECT pendingReceiptJson FROM harness_attempt_owners WHERE rootRunId = ?')
      .get(runId)?.pendingReceiptJson).toBeNull()
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ attemptIdentity: attemptId, status: 'failed', errorCode: 'budget_settlement_failed', requestedModel: req.model,
      upstreamModel: req.model, reportedExecution, tokens, measurementSource: 'provider', firstTokenMs: expect.any(Number) }])
    expect(detail?.requests).toMatchObject([{ status: 'failed', reportedExecution, attemptCount: 1 }])
  } finally {
    globalThis.WebSocket = originalSocket
    await fixture.close()
  }
})

it('does not create a WebSocket usage row when an owned budget receipt fails before dispatch', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    const { req, controller, wire, fallbackWire, input } = execution
    const runId = 'socket-presend-receipt'
    const reference = { kind: 'request' as const, id: runId }
    req.settings = { ...req.settings, transportMode: 'auto' }
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    await fixture.assistantRunBudgetStore.create(runId)
    req.onExecutionTarget = async target => {
      await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId: target.attemptId,
        inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
      controller.abort(new Error('Stopped before WebSocket dispatch'))
    }
    const receiptError = new Error('Presend WebSocket budget write failed')
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql !== 'UPDATE harness_attempt_owners SET pendingReceiptJson = ? WHERE attemptId = ?') return
      const receipt = JSON.parse(String(values[0]))
      if (receipt.runId === runId && receipt.settled) throw receiptError
    }
    const socket = asSocketExecution(execution)

    await fixture.executor.executeProviderRuntimeChat(socket.input)

    expect(socket.run).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(input.onDone).not.toHaveBeenCalled()
    expect(input.onError).toHaveBeenCalledTimes(1)
    expect(jest.mocked(input.onError).mock.calls[0][0]).toMatchObject({ name: 'ProviderExecutionTargetObserverError', cause: receiptError })
    expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([{ settled: false }])
    expect(fixture.native.prepare('SELECT pendingReceiptJson FROM harness_attempt_owners WHERE rootRunId = ?')
      .get(runId)?.pendingReceiptJson).toBeNull()
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    expect(await usage.loadUsageExecutionDetail(reference)).toBeUndefined()
  } finally {
    await fixture.close()
  }
})

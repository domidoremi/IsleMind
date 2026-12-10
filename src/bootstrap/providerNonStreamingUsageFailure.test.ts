import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
const initialTokens = { inputTokens: 2, outputTokens: 0, totalTokens: 2 }
const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
const outcomes = [
  { name: 'length', finishReason: 'length', status: 'partial', streamStatus: 'incomplete', reason: 'length', errorName: 'ProviderStreamIncompleteError' },
  { name: 'missing protocol completion', status: 'failed', streamStatus: 'interrupted', reason: 'missing_protocol_completion', errorName: 'ProviderStreamInterruptedError' },
] as const
const cases = outcomes.flatMap(outcome => ['direct', 'automatic downgrade'].map(mode => ({ ...outcome, mode })))

it.each(cases)('retains measured non-streaming SSE usage for $name ($mode)', async scenario => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, input, wire, fallbackWire, targets } = await prepareStoreExecution(fixture, 'group', {
      type: 'openai', presetId: 'openai', model: 'gpt-4o',
    })
    expect(req.provider.type).toBe('openai')
    const downgrade = scenario.mode === 'automatic downgrade'
    const reference = { kind: 'request' as const, id: `${scenario.name}-${scenario.mode}` }
    req.stream = downgrade
    req.usageContext = {
      source: 'chat',
      execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id, requestStartedAt: Date.now() },
    }
    input.stream = downgrade
    input.url = fixture.providers.getProviderApiEndpoint(req.provider)
    input.body = JSON.stringify(fixture.requestBinding.buildProviderProtocolRequestBody(req))
    if (downgrade) {
      const initial = new Response([
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 0, total_tokens: 2 } })}`,
        'data: [DONE]', '',
      ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } })
      Object.defineProperty(initial, 'body', { value: null })
      wire.mockResolvedValueOnce(initial)
    }
    const finishReason = 'finishReason' in scenario ? scenario.finishReason : undefined
    const payload = {
      model: reportedExecution.model,
      choices: [{ delta: { content: 'Partial answer' }, ...(finishReason ? { finish_reason: finishReason } : {}) }],
      usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
    }
    const raw = `data: ${JSON.stringify(payload)}\n\n${finishReason ? 'data: [DONE]\n\n' : ''}`
    wire.mockResolvedValueOnce(new Response(raw, { headers: { 'Content-Type': 'text/event-stream' } }))

    const done = fixture.executor.executeHttpSseChat(input)
    let error: unknown
    if (downgrade) {
      await expect(done).resolves.toBeUndefined()
      expect(input.onError).toHaveBeenCalledTimes(1)
      error = jest.mocked(input.onError).mock.calls[0][0]
    } else {
      error = await done.then(() => undefined, (caught: unknown) => caught)
      expect(input.onError).not.toHaveBeenCalled()
    }
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      name: scenario.errorName,
      streamOutcome: { status: scenario.streamStatus, protocol: 'openai-chat', reason: scenario.reason },
      partialResult: { text: 'Partial answer', reportedExecution, usage: { ...tokens, source: 'provider' } },
    })
    expect(input.onChunk).not.toHaveBeenCalled()
    expect(input.onDone).not.toHaveBeenCalled()
    const attemptCount = downgrade ? 2 : 1
    expect(wire).toHaveBeenCalledTimes(attemptCount)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(targets).toHaveLength(attemptCount)
    const runtime = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await runtime.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toHaveLength(attemptCount)
    expect(new Set(detail?.attempts.map(attempt => attempt.attemptIdentity)).size).toBe(attemptCount)
    if (downgrade) {
      expect(detail?.attempts[0]).toMatchObject({
        attemptIdentity: targets[0].attemptId, attemptReason: 'initial', status: 'partial',
        measurementSource: 'provider', tokens: initialTokens, isStreaming: true,
      })
    }
    expect(detail?.attempts[attemptCount - 1]).toMatchObject({
      attemptIdentity: targets[attemptCount - 1].attemptId, attemptReason: downgrade ? 'fallback' : 'initial',
      status: scenario.status, errorCode: scenario.reason, statusCode: 200, measurementSource: 'provider',
      requestedModel: req.model, reportedExecution, tokens, isStreaming: false,
    })
    const summary = {
      inputTokens: downgrade ? 15 : 13, outputTokens: 5, totalTokens: downgrade ? 20 : 18,
      tokenSampleCount: attemptCount,
    }
    expect(detail?.summary).toMatchObject({ ...summary, requestCount: attemptCount })
    expect(detail?.requests).toMatchObject([{ reference, reportedExecution, attemptCount, summary }])
  } finally {
    await fixture.close()
  }
})

import { createHash } from 'node:crypto'
import type { ProviderExecutionTarget } from '@/modules/providers'
import { asSocketExecution, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it.each([true, false])('the constrained Chat HTTP preview matches the first sent body (stream: %s)', async stream => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, input, targets, observer, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group', {
      type: 'openai-compatible', model: 'fixture-model',
    })
    const contextPrompt = 'Use the existing context. \u696D\u52D9\u{1F4C4}'
    const request = { ...req, stream, contextPrompt, systemPrompt: 'Follow the current task.',
      conversationId: 'fixture-conversation', sessionId: 'fixture-session' }
    const counts = () => [fixture.events.length, fixture.effects.log.mock.calls.length, fixture.effects.event.mock.calls.length]
    const beforeSampling = counts()
    const beforeSql = jest.fn(async () => undefined)
    const beforeHealthRead = jest.fn(async () => undefined)
    fixture.hooks.beforeSql = beforeSql
    fixture.hooks.beforeHealthRead = beforeHealthRead
    const preview = fixture.executor.sampleProviderChatFirstDispatchBounds(request)
    expect(preview?.maximum).toBeDefined()
    expect(counts()).toEqual(beforeSampling)
    expect(beforeSql).not.toHaveBeenCalled()
    expect(beforeHealthRead).not.toHaveBeenCalled()
    expect(observer).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
    if (stream) wire.mockResolvedValueOnce(new Response([
      'data: {"choices":[{"delta":{"content":"Stream answer"},"finish_reason":"stop"}]}', 'data: [DONE]', '',
    ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } }))

    const handle = await fixture.streamRuntime.streamProviderChat({ ...request, expectedFirstDispatchBodyDigest: preview!.bodyDigest },
      input.onChunk, input.onDone, input.onError)
    await handle.done

    expect(input.onError).not.toHaveBeenCalled()
    expect(input.onDone).toHaveBeenCalledTimes(1)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).not.toHaveBeenCalled()
    const [url, options] = wire.mock.calls[0]
    expect(url).toBe('https://example.invalid/v1/chat/completions')
    expect(JSON.parse(options.body)).toMatchObject({ stream, model: req.model,
      messages: [{ role: 'system', content: `Follow the current task.\n\n${contextPrompt}` }, ...req.messages] })
    expect(preview!.bodyDigest).toBe(createHash('sha256').update(options.body, 'utf8').digest('hex'))
    expect(targets[0].tokenEstimate).toMatchObject({ inputTokens: preview!.current.inputEstimate, outputTokens: preview!.current.outputReservation })
    expect(fixture.executor.sampleProviderFirstDispatchBounds({ provider: req.provider, model: req.model, body: options.body }).maximum).toEqual(preview!.maximum)
  } finally { await fixture.close() }
})

it('stops a changed Chat body before execution reporting, budget, transport or usage', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, input, targets, observer, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group', {
      type: 'openai-compatible', model: 'fixture-model',
    })
    const onRequestDispatched = jest.fn()
    const request = { ...req, systemPrompt: 'Reviewed prompt.', onRequestDispatched }
    const preview = fixture.executor.sampleProviderChatFirstDispatchBounds(request)!
    const changed = { ...request, systemPrompt: 'Replaced prompt.' }
    const changedSample = fixture.executor.sampleProviderChatFirstDispatchBounds(changed)!
    expect(changedSample.maximum).toBeDefined()
    expect(changedSample.bodyDigest).not.toBe(preview.bodyDigest)

    const handle = await fixture.streamRuntime.streamProviderChat({ ...changed, expectedFirstDispatchBodyDigest: preview.bodyDigest },
      input.onChunk, input.onDone, input.onError)
    await handle.done

    expect(input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError',
      cause: expect.objectContaining({ message: 'provider_first_dispatch_body_changed' }) }))
    expect(input.onDone).not.toHaveBeenCalled()
    expect(targets).toHaveLength(0)
    expect(observer).not.toHaveBeenCalled()
    expect(onRequestDispatched).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
  } finally { await fixture.close() }
})

it('rejects a matching body digest for stateful HTTP and WebSocket before observing a target', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const execution = await prepareStoreExecution(fixture, 'group', { type: 'openai-compatible', model: 'fixture-model' })
    const { req, input, observer, wire, fallbackWire } = execution
    const expectedFirstDispatchBodyDigest = createHash('sha256').update(input.body, 'utf8').digest('hex')
    const unavailable = expect.objectContaining({ name: 'ProviderExecutionTargetObserverError',
      cause: expect.objectContaining({ message: 'provider_first_dispatch_body_unavailable' }) })
    const guarded = { ...req, expectedFirstDispatchBodyDigest }
    await expect(fixture.executor.executeHttpSseChat({ ...input, req: { ...guarded, settings: {
      ...req.settings, sessionAffinityEnabled: true,
    } } })).rejects.toEqual(unavailable)

    const socket = asSocketExecution({ ...execution, req: guarded })
    await fixture.executor.executeProviderRuntimeChat(socket.input)
    expect(input.onError).toHaveBeenCalledWith(unavailable)
    expect(socket.run).not.toHaveBeenCalled()
    expect(observer).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
  } finally { await fixture.close() }
})

it('checks the final HTTP bytes rather than trusting a matching request sample', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, input, observer, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group', {
      type: 'openai-compatible', model: 'fixture-model',
    })
    const request = { ...req, contextPrompt: 'Preserve exact serialized bytes.' }
    const sample = fixture.executor.sampleProviderChatFirstDispatchBounds(request)!
    const { prepareStatelessProviderChatHttpSample } = require('./providerRuntimePipeline') as typeof import('./providerRuntimePipeline')
    const prepared = prepareStatelessProviderChatHttpSample(request, { resolveRoute: fixture.requestBinding.providerRequestSerializer.serialize,
      assembleProviderRoute: input.transport.assembleRoute })!
    expect(sample.bodyDigest).toBe(createHash('sha256').update(prepared.body, 'utf8').digest('hex'))

    await expect(fixture.executor.executeHttpSseChat({ ...input, req: { ...request, expectedFirstDispatchBodyDigest: sample.bodyDigest },
      body: `${prepared.body}\n` })).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'provider_first_dispatch_body_changed' }) })
    expect(observer).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
  } finally { await fixture.close() }
})

it.each([true, false])('retains usage for the first 400 and only sends the rewritten retry without a digest (guarded: %s)', async guarded => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, input, observer, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group', {
      type: 'openai-compatible', model: 'fixture-model',
    })
    const request = { ...req, stream: false, allowFallback: false, temperature: 0.3,
      generationParameterSources: { ...req.generationParameterSources, temperature: 'explicit' as const },
      settings: { ...req.settings, upstreamMaxRetries: 0, requestRectificationEnabled: true },
    }
    const sample = fixture.executor.sampleProviderChatFirstDispatchBounds(request)!
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } }), { status: 400 }))
    const handle = await fixture.streamRuntime.streamProviderChat({ ...request,
      ...(guarded ? { expectedFirstDispatchBodyDigest: sample.bodyDigest } : {}),
    }, input.onChunk, input.onDone, input.onError)
    await handle.done

    expect(JSON.parse(wire.mock.calls[0][1].body)).toMatchObject({ temperature: 0.3 })
    expect(fixture.effects.usage.mock.calls[0][0]).toMatchObject({ status: 'failed', statusCode: 400, attempt: 0 })
    expect(wire).toHaveBeenCalledTimes(guarded ? 1 : 2)
    expect(observer).toHaveBeenCalledTimes(guarded ? 1 : 2)
    expect(fixture.effects.usage).toHaveBeenCalledTimes(guarded ? 1 : 2)
    expect(fallbackWire).not.toHaveBeenCalled()
    if (guarded) {
      expect(input.onError).toHaveBeenCalledWith(expect.objectContaining({
        cause: expect.objectContaining({ message: 'provider_first_dispatch_body_changed' }),
      }))
      expect(input.onDone).not.toHaveBeenCalled()
    } else {
      expect(JSON.parse(wire.mock.calls[1][1].body)).not.toHaveProperty('temperature')
      expect(input.onError).not.toHaveBeenCalled()
      expect(input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'fixture answer' }))
    }
  } finally { await fixture.close() }
})

it('does not prepare optional stateful, native, or non-text requests', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, observer, wire } = await prepareStoreExecution(fixture, 'group', { type: 'openai-compatible', model: 'fixture-model' })
    const preview = fixture.executor.sampleProviderChatFirstDispatchBounds
    const stopped = new AbortController()
    stopped.abort()
    for (const unsupported of [
      { ...req, signal: stopped.signal },
      { ...req, executionConstraint: undefined },
      { ...req, settings: { ...req.settings, sessionAffinityEnabled: true } },
      { ...req, settings: { ...req.settings, cacheInjectionEnabled: true } },
      { ...req, settings: { ...req.settings, proxyMode: 'custom-base-url' as const } },
      { ...req, previousResponseId: 'response-state' },
      { ...req, remoteCompactEligible: true },
      { ...req, webSearchMode: 'native' as const },
      { ...req, providerToolDeclarations: [{ name: 'fixture_tool' }] },
      { ...req, messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Non-string content.' }] }] },
    ]) expect(preview(unsupported)).toBeUndefined()
    expect(observer).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
  } finally { await fixture.close() }
})

it.each(['within the hold', 'over the hold'] as const)('checks the serialized candidate after the auxiliary receipt raises calibration: %s', async scenario => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, input, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group', {
      type: 'openai-compatible', model: 'fixture-model',
    })
    const { prepareHttpJsonRequest } = require('./providerRuntimePipeline') as typeof import('./providerRuntimePipeline')
    const { sampleProviderFirstDispatchBounds, executeHttpSseChat } = fixture.executor
    const request = (oldHistory: string) => {
      const draft = { ...req, messages: [
        { role: 'assistant' as const, content: oldHistory }, { role: 'user' as const, content: 'Keep the current task intact.' },
      ] }
      return prepareHttpJsonRequest({ ...draft, url: input.url, headers: input.headers,
        body: fixture.requestBinding.providerRequestSerializer.serialize(draft).body }).body
    }
    const sample = (body: string) => sampleProviderFirstDispatchBounds({ provider: req.provider, model: req.model, body })
    const local = request('Preserve the local transcript. '.repeat(18))
    const withinHold = scenario === 'within the hold'
    const candidate = request(withinHold ? 'A shorter generated summary.' : 'An excessive generated summary. '.repeat(36))
    const effectsBeforeSampling = [fixture.events.length, fixture.effects.log.mock.calls.length, fixture.effects.event.mock.calls.length]
    const localBounds = sample(local)
    const candidateBounds = sample(candidate)
    const hold = localBounds.maximum!
    expect(hold).toBeDefined()
    expect(candidateBounds.maximum!.inputEstimate <= hold.inputEstimate).toBe(withinHold)
    expect([fixture.events.length, fixture.effects.log.mock.calls.length, fixture.effects.event.mock.calls.length]).toEqual(effectsBeforeSampling)
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()

    const auxiliaryBody = request('Synthetic history for an auxiliary summary.')
    const auxiliaryCost = sample(auxiliaryBody).maximum!
    await fixture.assistantRunBudgetStore.create('run', { modelRequests: 2, tools: 1,
      tokens: auxiliaryCost.inputEstimate + 1 + hold.inputEstimate + hold.outputReservation, activeMs: 60000 })
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'Summary' } }],
      usage: { prompt_tokens: auxiliaryCost.inputEstimate, completion_tokens: 1 } })))
    const attempts: ProviderExecutionTarget[] = []
    const reservation = (target: ProviderExecutionTarget) => ({ attemptId: target.attemptId, runId: 'run',
      inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens })
    await executeHttpSseChat({ ...input, body: auxiliaryBody, req: { ...req, usageContext: { source: 'context', runId: 'run' },
      async onExecutionTarget(target) {
        attempts.push(target)
        await fixture.assistantRunBudgetStore.reserveWithMainHold('run', reservation(target), hold, 0)
      },
    } })
    expect(sample(local).current).toEqual(hold)
    const settledCandidate = sample(candidate).current
    expect(settledCandidate).toEqual(candidateBounds.maximum)
    const fitsHold = settledCandidate.inputEstimate <= hold.inputEstimate && settledCandidate.outputReservation <= hold.outputReservation
    const main = fitsHold ? candidate : local
    expect(fitsHold).toBe(withinHold)

    await executeHttpSseChat({ ...input, body: main, req: { ...req,
      async onExecutionTarget(target) {
        await fixture.assistantRunBudgetStore.redeemMainHold('run', attempts[0].attemptId, reservation(target), 0)
        attempts.push(target)
      },
    } })
    expect(attempts[1].tokenEstimate).toMatchObject({ inputTokens: (withinHold ? settledCandidate : hold).inputEstimate, outputTokens: hold.outputReservation })
    expect(wire.mock.calls.map(([, options]) => options.body)).toEqual([auxiliaryBody, main])
    expect(fallbackWire).not.toHaveBeenCalled()
    expect((await fixture.assistantRunBudgetStore.get('run'))?.mainRequestHolds).toBeUndefined()
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
  } finally { await fixture.close() }
})

it('does not promise a fallback when current capacity fits but maximum calibration would require a repair', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, input } = await prepareStoreExecution(fixture, 'primary', { type: 'openai-compatible', model: 'fixture-model' })
    const provider = { ...req.provider, modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1' as const,
      models: { [req.model]: { contextWindow: 400 } } } }
    const result = fixture.executor.sampleProviderFirstDispatchBounds({ provider, model: req.model, body: input.body })
    expect(result.current.inputEstimate + result.current.outputReservation).toBeLessThan(340)
    expect(result.maximum).toBeUndefined()
  } finally { await fixture.close() }
})

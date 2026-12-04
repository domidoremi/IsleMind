import { getEventListeners } from 'node:events'
import type { ProviderExecutionTarget } from '@/modules/providers'
import {
  asSocketExecution, deferred, flushAdmissionMicrotasks, loadProviderAdmissionStoreFixture, prepareStoreExecution,
  type ProviderAdmissionStoreFixture,
} from './testing/providerAdmissionStoreFixture'

let fixture: ProviderAdmissionStoreFixture
beforeEach(async () => { fixture = await loadProviderAdmissionStoreFixture() })
afterEach(async () => {
  expect(fixture.executionResources.retainedTextBytes).toBe(0)
  await fixture.close()
})

async function reserveObservedTarget(target: ProviderExecutionTarget) {
  await fixture.assistantRunBudgetStore.reserve('fixture-root', {
    attemptId: target.attemptId, runId: 'fixture-root',
    inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens,
  }, Date.now())
}

async function expectPendingPrewireReceipt() {
  const stored = () => fixture.native.prepare(`SELECT budget.snapshotJson, owner.attemptId, owner.pendingReceiptJson
    FROM harness_run_budgets AS budget JOIN harness_attempt_owners AS owner USING (rootRunId)
    WHERE budget.rootRunId = ?`).all('fixture-root')
  const [pending] = stored()
  const attemptId = pending.attemptId
  expect(JSON.parse(pending.snapshotJson).attempts).toMatchObject([{ attemptId, sequence: -1, settled: false }])
  expect(JSON.parse(pending.pendingReceiptJson)).toEqual({ attemptId, runId: 'fixture-root', sequence: 0, settled: true, complete: false })
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))?.attempts).toMatchObject([
    { attemptId, sequence: 0, settled: true, complete: false },
  ])
  expect(stored()).toEqual([pending])
}

it.each(['observer rejection', 'cancellation', 'credential revocation'] as const)(
  'real SQLite ownership receives one non-free terminal receipt after %s blocks prewire admission',
  async reason => {
    const execution = await prepareStoreExecution(fixture)
    await fixture.assistantRunBudgetStore.create('fixture-root')
    const entered = deferred<void>()
    const release = deferred<void>()
    let target!: ProviderExecutionTarget
    execution.req.onExecutionTarget = async current => {
      target = current
      await reserveObservedTarget(current)
      entered.resolve()
      await release.promise
      if (reason === 'observer rejection') throw new Error('Target journal write failed after reservation')
    }
    const pending = fixture.executor.executeHttpSseChat(execution.input)
    const outcome = pending.then(() => undefined, error => error)
    await entered.promise
    if (reason === 'cancellation') execution.controller.abort()
    if (reason === 'credential revocation') {
      await fixture.useSettingsStore.getState().setProviderApiKey('fixture-provider', 'synthetic-revoked-key')
    }
    const reserved = (await fixture.assistantRunBudgetStore.get('fixture-root'))!
    expect(fixture.providers.providerExecutionIdentityKey(target)).toBe(
      fixture.providers.providerExecutionIdentityKey(execution.req.executionConstraint!.identity),
    )
    expect(reserved.attempts).toHaveLength(1)
    expect(reserved.attempts[0].settled).toBe(false)
    release.resolve()
    expect(await outcome).toBeDefined()
    expect(execution.wire).not.toHaveBeenCalled()
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    const final = (await fixture.assistantRunBudgetStore.get('fixture-root'))!
    expect(final.attempts).toHaveLength(1)
    expect(final.attempts[0]).toMatchObject({ attemptId: target.attemptId, sequence: 0, settled: true, complete: false })
    expect(final.attempts[0].usage).toBeUndefined()
    const { runBudgetTotals, createSqliteRunBudgetStore } = require('@/modules/assistant-runtime') as typeof import('@/modules/assistant-runtime')
    expect(runBudgetTotals(final, Date.now())).toMatchObject({
      modelRequests: 1, reservedTokens: 0,
      estimatedTokens: target.tokenEstimate!.inputTokens + target.tokenEstimate!.outputTokens,
    })
    const reopened = createSqliteRunBudgetStore(fixture.provider)
    expect((await reopened.get('fixture-root'))!.attempts).toEqual(final.attempts)
    expect(fixture.effects.usage).not.toHaveBeenCalled()
    expect(fixture.native.prepare('SELECT COUNT(*) AS count FROM harness_attempt_owners').get().count).toBe(1)
  },
)

it('does not charge or mark a provider failure when the non-streaming downgrade cannot record its target', async () => {
  const { req, input, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group')
  input.stream = true
  req.settings = { ...req.settings, upstreamMaxRetries: 0 }
  const state = () => fixture.useSettingsStore.getState()
  const group = () => state().providers[0].credentialGroups![0]
  const before = { ...group() }
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const targets: ProviderExecutionTarget[] = []
  req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    targets.push(target)
    if (targets.length === 2) throw new Error('Could not persist the downgrade target')
  }
  // A transport with no readable stream can still supply a complete, empty SSE body.
  wire.mockResolvedValueOnce({ ok: true, status: 200, body: null,
    headers: new Headers({ 'Content-Type': 'text/event-stream' }),
    text: async () => 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  })

  const outcome = await fixture.executor.executeHttpSseChat(input).then(() => undefined, error => error)
  await flushAdmissionMicrotasks()
  await state().flushProviderPersistence()

  expect(wire).toHaveBeenCalledTimes(1)
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(targets).toHaveLength(2)
  expect(fixture.effects.usage.mock.calls).toEqual([[expect.objectContaining({ status: 'partial',
    isStreaming: true, attemptIdentity: targets[0].attemptId })]])
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts).toMatchObject(targets.map(target => ({
    attemptId: target.attemptId, settled: true, complete: false,
  })))
  expect({ records: (await fixture.healthRepository.load()).records, group: group() }).toEqual({ records: [], group: before })
  expect(outcome).toMatchObject({ name: 'ProviderExecutionTargetObserverError',
    cause: expect.objectContaining({ message: 'Could not persist the downgrade target' }) })
  expect(input.onDone).not.toHaveBeenCalled()
})

it('awaits the owned terminal receipt before releasing prewire text after cancellation', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const entered = deferred<void>()
  const observerRelease = deferred<void>()
  const receiptEntered = deferred<void>()
  const receiptRelease = deferred<void>()
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    entered.resolve()
    await observerRelease.promise
  }
  let settled = false
  const pending = fixture.executor.executeHttpSseChat(execution.input).finally(() => { settled = true })
  const outcome = pending.then(() => undefined, error => error)
  await entered.promise
  fixture.hooks.beforeSql = async (sql, values) => {
    if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?') return
    const snapshot = JSON.parse(String(values[0]))
    if (!snapshot.attempts[0]?.settled) return
    receiptEntered.resolve()
    await receiptRelease.promise
  }
  execution.controller.abort()
  observerRelease.resolve()
  const receiptAdmitted = await Promise.race([receiptEntered.promise.then(() => true), outcome.then(() => false)])
  if (!receiptAdmitted) {
    fixture.hooks.beforeSql = undefined
    receiptRelease.resolve()
    expect(receiptAdmitted).toBe(true)
    return
  }
  expect(settled).toBe(false)
  expect(fixture.executionResources.retainedTextBytes).toBeGreaterThan(0)
  fixture.hooks.beforeSql = undefined
  receiptRelease.resolve()
  expect(await outcome).toMatchObject({ name: 'AbortError' })
  expect(execution.wire).not.toHaveBeenCalled()
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0].settled).toBe(true)
})

it.each([
  { contextWindow: 6_000, sameCredential: true, dispatched: true },
  { contextWindow: 1_000, sameCredential: true, dispatched: false },
  { contextWindow: 1_000, sameCredential: false, dispatched: true },
])('checks a new $contextWindow-token window before dispatch (same credential: $sameCredential)', async ({ contextWindow, sameCredential, dispatched }) => {
  const execution = await prepareStoreExecution(fixture, 'group')
  const { req, input, wire, fallbackWire } = execution
  req.messages = [{ role: 'user', content: 'Retain this exact current project constraint. '.repeat(140) }]
  input.body = JSON.stringify({ model: req.model, messages: req.messages, max_tokens: 100 })
  const assembled = JSON.parse(input.body)
  const check = (contextWindow: number) => fixture.providers.checkProviderContextCapacity({ body: assembled, contextWindow })
  expect(check(6_000).limit).toBe(5_100)
  expect(() => check(1_000)).toThrow('context_capacity')
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  const reservedTarget = deferred<ProviderExecutionTarget>()
  const release = deferred<void>()
  req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    reservedTarget.resolve(target)
    await release.promise
  }
  const outcome = fixture.executor.executeHttpSseChat(input).then(() => undefined, error => error)
  const target = await Promise.race([reservedTarget.promise, outcome.then(() => undefined)])
  if (!target) throw new Error('Expected the original request to reserve its attempt before the new window is observed')
  try {
    const { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const concurrent = sameCredential ? { ...req } : {
      ...req, provider: { ...req.provider, apiKeySource: { kind: 'primary' as const } },
    }
    await observeProviderModelDeploymentFailure(concurrent, 400, JSON.stringify({ error: {
      message: `The maximum context length is ${contextWindow} tokens.`,
    } }), captureProviderModelDeploymentFeedbackScope())
    expect(req.provider.modelDeploymentObservations?.models[req.model]).toBeUndefined()
    expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations?.models[req.model]).toMatchObject([{
      contextWindow, credentialGroupId: sameCredential ? 'default' : undefined,
    }])
    expect(wire).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await outcome
  }
  expect(wire).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(jest.mocked(input.onDone)).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(fixture.effects.usage).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  const budget = await fixture.assistantRunBudgetStore.get('fixture-root')
  expect(budget?.attempts).toMatchObject([{ attemptId: target.attemptId, settled: true, complete: dispatched }])
  if (dispatched) expect(await outcome).toBeUndefined()
  else {
    expect(receipt).toHaveBeenCalledTimes(1)
    expect(budget?.attempts[0].usage).toBeUndefined()
    expect(await outcome).toMatchObject({ cause: expect.objectContaining({ code: 'context_capacity' }) })
  }
})

it.each([
  { bound: 'output maximum', limit: 100, sameCredential: true, dispatched: true },
  { bound: 'output maximum', limit: 50, sameCredential: true, dispatched: false },
  { bound: 'output maximum', limit: 50, sameCredential: false, dispatched: true },
  { bound: 'output maximum', limit: 100, sameCredential: true, dispatched: true, model: 'qwen3.8-27b', reservation: 600 },
  { bound: 'output maximum', limit: 100, sameCredential: true, dispatched: true, model: 'qwen3.8-max', reservation: 110 },
  { bound: 'context window', limit: 700, sameCredential: true, dispatched: false, model: 'qwen3.8-27b', reservation: 600 },
])('checks the $limit-token $bound against the HTTP wire body (same credential: $sameCredential, model: $model)', async ({ bound, limit, sameCredential, dispatched, model, reservation }) => {
  const execution = await prepareStoreExecution(fixture, 'group', model ? { type: 'openai-compatible', presetId: 'dashscope', model } : undefined)
  const { req, input, wire, fallbackWire } = execution
  const dispatchNotice = jest.fn(() => wire.mock.calls.length)
  req.onRequestDispatched = dispatchNotice
  const wireField = model === 'qwen3.8-max' ? 'max_completion_tokens' : 'max_tokens'
  req.maxTokens = 25 // This does not change the approved 100-token wire cap.
  input.body = JSON.stringify({ model: req.model, messages: req.messages, [wireField]: 100,
    ...(model ? { enable_thinking: true, thinking_budget: 500 } : {}) })
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  const reservedTarget = deferred<ProviderExecutionTarget>()
  const release = deferred<void>()
  req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    reservedTarget.resolve(target)
    await release.promise
  }
  const outcome = fixture.executor.executeHttpSseChat(input).then(() => undefined, error => error)
  const target = await Promise.race([reservedTarget.promise, outcome.then(() => undefined)])
  if (!target) throw new Error('Expected the original request to reserve its attempt before the new output limit is observed')
  const contextBound = bound === 'context window'
  try {
    expect(target.tokenEstimate?.outputTokens).toBe(reservation ?? 100)
    if (contextBound) expect(target.tokenEstimate!.inputTokens + 100).toBeLessThan(Math.floor(limit * 0.85))
    const { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const concurrent = sameCredential ? { ...req } : {
      ...req, provider: { ...req.provider, apiKeySource: { kind: 'primary' as const } },
    }
    await observeProviderModelDeploymentFailure(concurrent, 400, JSON.stringify({ error: {
      message: contextBound ? `The maximum context length is ${limit} tokens.` : `${wireField} must be <= ${limit}`,
    } }), captureProviderModelDeploymentFeedbackScope())
    expect(req.provider.modelDeploymentObservations?.models[req.model]).toBeUndefined()
    expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations?.models[req.model]).toMatchObject([{
      contextWindow: contextBound ? limit : undefined, maxOutputTokens: contextBound ? undefined : limit,
      credentialGroupId: sameCredential ? 'default' : undefined,
    }])
    expect(wire).not.toHaveBeenCalled()
    expect(dispatchNotice).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await outcome
  }
  expect(wire).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(dispatchNotice.mock.results).toEqual(dispatched ? [{ type: 'return', value: 1 }] : [])
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(jest.mocked(input.onDone)).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(fixture.effects.usage).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(receipt).toHaveBeenCalledTimes(1)
  const budget = await fixture.assistantRunBudgetStore.get('fixture-root')
  expect(budget?.attempts).toMatchObject([{ attemptId: target.attemptId, settled: true, complete: dispatched }])
  if (dispatched) {
    expect(wire.mock.calls[0][1]?.body).toBe(input.body)
    expect(await outcome).toBeUndefined()
  } else {
    expect(budget?.attempts[0].usage).toBeUndefined()
    expect(await outcome).toMatchObject({ cause: expect.objectContaining({ code: contextBound ? 'context_capacity' : 'max_tokens_exceeded' }) })
  }
})

it.each([
  { guard: 'tightened', dispatched: false },
  { guard: 'revoked', dispatched: false },
  { guard: 'fits', dispatched: true },
  { guard: 'absent', dispatched: true },
] as const)('an unconstrained HTTP request uses only its explicit deployment guard ($guard)', async ({ guard, dispatched }) => {
  const execution = await prepareStoreExecution(fixture, 'group')
  const { req, input, wire, fallbackWire } = execution
  req.executionConstraint = undefined
  const revoked = new Error('Reviewed test connection changed')
  let guardCurrent = false
  const read = jest.fn(() => {
    expect(guardCurrent).toBe(true)
    if (guard === 'revoked') throw revoked
    return { maxOutputTokens: guard === 'fits' ? 100 : 50 }
  })
  if (guard !== 'absent') req.readCurrentDeploymentLimits = read
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    expect(read).not.toHaveBeenCalled()
    if (guard === 'absent') {
      const { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } =
        require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
      await observeProviderModelDeploymentFailure({ ...req }, 400, JSON.stringify({ error: { message: 'max_tokens must be <= 50' } }),
        captureProviderModelDeploymentFeedbackScope())
      expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations?.models[req.model]).toMatchObject([{ maxOutputTokens: 50 }])
    }
    guardCurrent = true
  }

  const failure = await fixture.executor.executeHttpSseChat(input).then(() => undefined, (error: unknown) => error)
  expect(wire).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(fixture.effects.usage).toHaveBeenCalledTimes(dispatched ? 1 : 0)
  expect(read).toHaveBeenCalledTimes(guard === 'absent' ? 0 : 1)
  if (guard !== 'absent') expect(read).toHaveBeenCalledWith(req.provider.id, req.model, 'default', undefined)
  if (dispatched) {
    expect(failure).toBeUndefined()
    expect(wire.mock.calls[0][1]?.body).toBe(input.body)
  } else {
    expect(failure).toMatchObject({ name: 'ProviderExecutionTargetObserverError',
      cause: guard === 'revoked' ? revoked : expect.objectContaining({ code: 'max_tokens_exceeded' }) })
  }
  expect(receipt).toHaveBeenCalledTimes(1)
  const budget = await fixture.assistantRunBudgetStore.get('fixture-root')
  expect(budget?.attempts).toMatchObject([{ settled: true, complete: dispatched }])
  if (!dispatched) expect(budget?.attempts[0].usage).toBeUndefined()
})

it('keeps a provider-reported numeric output rejection from turning into an uncapped retry', async () => {
  const execution = await prepareStoreExecution(fixture, 'group', { type: 'openai-compatible', model: 'gpt-4o' })
  const { req, input, wire, fallbackWire } = execution
  req.settings = { ...req.settings, requestRectificationEnabled: true }
  await fixture.assistantRunBudgetStore.create('fixture-root')
  req.onExecutionTarget = reserveObservedTarget
  wire.mockImplementationOnce(async () => new Response(JSON.stringify({ error: {
    code: 'invalid_parameter', message: 'Invalid parameter: max_tokens must be <= 50',
  } }), { status: 400 }))

  const failure = await fixture.executor.executeHttpSseChat(input).then(() => undefined, (error: unknown) => error)
  expect(wire).toHaveBeenCalledTimes(1)
  expect(failure).toMatchObject({ code: 'max_tokens_exceeded' })
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(input.onDone).not.toHaveBeenCalled()
  expect(fixture.effects.usage.mock.calls).toHaveLength(1)
  expect(fixture.effects.usage).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', statusCode: 400, attempt: 0 }))
  expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations?.models[req.model]).toMatchObject([{
    maxOutputTokens: 50, credentialGroupId: 'default',
  }])
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))?.attempts).toMatchObject([{ settled: true, complete: false }])
})

it('a failed prewire snapshot commit is not hidden by cancellation and cannot start a paid retry', async () => {
  const execution = await prepareStoreExecution(fixture)
  const dispatchNotice = jest.fn()
  execution.req.onRequestDispatched = dispatchNotice
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    execution.controller.abort()
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql === 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?'
        && JSON.parse(String(values[0])).attempts[0]?.settled) throw new Error('Terminal receipt unavailable')
    }
  }
  const outcome = await fixture.executor.executeHttpSseChat(execution.input).then(() => undefined, error => error)
  fixture.hooks.beforeSql = undefined
  expect(outcome).toMatchObject({ name: 'ProviderExecutionTargetObserverError' })
  expect(execution.wire).not.toHaveBeenCalled()
  expect(dispatchNotice).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  await expectPendingPrewireReceipt()
})

it('observer failure before a reservation never invents budget ownership or usage', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = async () => { throw new Error('Reservation not admitted') }
  await expect(fixture.executor.executeHttpSseChat(execution.input))
    .rejects.toMatchObject({ name: 'ProviderExecutionTargetObserverError' })
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts).toEqual([])
  expect(fixture.native.prepare('SELECT COUNT(*) AS count FROM harness_attempt_owners').get().count).toBe(0)
  expect(fixture.effects.usage).not.toHaveBeenCalled()
  expect(execution.wire).not.toHaveBeenCalled()
})

it('keeps actual transport settlement and usage authoritative after a successful admission', async () => {
  const execution = await prepareStoreExecution(fixture)
  const dispatchNotice = jest.fn(() => execution.wire.mock.calls.length)
  execution.req.onRequestDispatched = dispatchNotice
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = reserveObservedTarget
  const entered = deferred<void>()
  const release = deferred<Response>()
  execution.wire.mockImplementationOnce(async () => { entered.resolve(); return release.promise })
  const pending = fixture.executor.executeHttpSseChat(execution.input)
  const outcome = pending.then(() => undefined, error => error)
  await entered.promise
  expect(dispatchNotice.mock.results).toEqual([{ type: 'return', value: 1 }])
  execution.controller.abort()
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0].settled).toBe(false)
  expect(fixture.executionResources.retainedTextBytes).toBeGreaterThan(0)
  release.resolve(new Response('{}', { status: 200 }))
  expect(await outcome).toMatchObject({ name: 'AbortError' })
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0])
    .toMatchObject({ settled: true, complete: false })
  expect(execution.wire).toHaveBeenCalledTimes(1)
  expect(execution.fallbackWire).not.toHaveBeenCalled()
})

it('settles measured HTTP usage even when feedback throws after submission', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = reserveObservedTarget
  const dispatchNotice = jest.fn(() => { throw new Error('Dispatch feedback failed') })
  execution.req.onRequestDispatched = dispatchNotice

  await fixture.executor.executeHttpSseChat(execution.input)

  expect(dispatchNotice).toHaveBeenCalledTimes(1)
  expect(execution.wire).toHaveBeenCalledTimes(1)
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect(execution.input.onDone).toHaveBeenCalledTimes(1)
  expect(execution.input.onError).not.toHaveBeenCalled()
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))?.attempts).toMatchObject([
    { settled: true, complete: true, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3, source: 'provider' } },
  ])
})

it('observer mutation cannot transfer an owned terminal receipt to another attempt', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  await fixture.assistantRunBudgetStore.create('other-root')
  await fixture.assistantRunBudgetStore.reserve('other-root', {
    attemptId: 'other-owned-attempt', runId: 'other-root', inputEstimate: 11, outputReservation: 17,
  }, Date.now())
  let attemptId = ''
  execution.req.onExecutionTarget = async target => {
    attemptId = target.attemptId
    await reserveObservedTarget(target)
    expect(Object.isFrozen(target)).toBe(true)
    expect(Object.isFrozen(target.scope)).toBe(true)
    expect(Object.isFrozen(target.tokenEstimate)).toBe(true)
    expect(Object.isFrozen(target.credentialSource)).toBe(true)
    expect(Reflect.set(target, 'attemptId', 'other-owned-attempt')).toBe(false)
    expect(Reflect.set(target.tokenEstimate!, 'inputTokens', 0)).toBe(false)
    expect(Reflect.set(target.scope!, 'epoch', 'unreviewed-epoch')).toBe(false)
    throw new Error('Journal failed after attempted identity transfer')
  }
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  await expect(fixture.executor.executeHttpSseChat(execution.input))
    .rejects.toMatchObject({ name: 'ProviderExecutionTargetObserverError' })
  expect(receipt).toHaveBeenCalledTimes(1)
  expect(receipt).toHaveBeenCalledWith({ attemptId, sequence: 0, settled: true, complete: false, usage: undefined })
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
    attemptId, settled: true, complete: false, sequence: 0,
  })
  expect((await fixture.assistantRunBudgetStore.get('other-root'))!.attempts[0]).toMatchObject({
    attemptId: 'other-owned-attempt', settled: false, complete: false, sequence: -1,
  })
  expect(execution.wire).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect(fixture.effects.usage).not.toHaveBeenCalled()
})

it('an observer cancellation reason waits for the owned receipt and retains its exact reason', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const reason = new Error('Original caller stopped the turn')
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    execution.controller.abort(reason)
    throw new Error('Later journal rejection')
  }
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  await expect(fixture.executor.executeHttpSseChat(execution.input)).rejects.toBe(reason)
  expect(receipt).toHaveBeenCalledTimes(1)
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
    settled: true, complete: false, sequence: 0,
  })
  expect(execution.wire).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
})

it('WebSocket prewire rejection settles the owned target without wire or HTTP fallback', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    throw new Error('Socket target journal failed')
  }
  const socket = asSocketExecution(execution)
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  await fixture.executor.executeProviderRuntimeChat(socket.input)
  expect(receipt).toHaveBeenCalledTimes(1)
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
    settled: true, complete: false, sequence: 0,
  })
  expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError' }))
  expect(socket.run).not.toHaveBeenCalled()
  expect(execution.wire).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
})

it('WebSocket cancellation cannot hide a failed owned snapshot commit or admit HTTP fallback', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    execution.controller.abort(new Error('Original socket stop reason'))
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql === 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?'
        && JSON.parse(String(values[0])).attempts[0]?.settled) throw new Error('Socket receipt failed')
    }
  }
  const socket = asSocketExecution(execution)
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  await fixture.executor.executeProviderRuntimeChat(socket.input)
  fixture.hooks.beforeSql = undefined
  expect(receipt).toHaveBeenCalledTimes(1)
  expect(execution.input.onError).toHaveBeenCalledTimes(1)
  expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError' }))
  await expectPendingPrewireReceipt()
  expect(socket.run).not.toHaveBeenCalled()
  expect(execution.wire).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
})

it('the real stream bootstrap retains a live admission port without cloning it as plain data', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.stream = false
  execution.req.onExecutionTarget = async target => {
    expect(Object.isFrozen(target)).toBe(true)
    expect(Object.isFrozen(target.scope)).toBe(true)
    await reserveObservedTarget(target)
  }
  const handle = await fixture.streamRuntime.streamProviderChat(
    execution.req, execution.input.onChunk, execution.input.onDone, execution.input.onError,
  )
  await handle.done
  expect(execution.wire).toHaveBeenCalledTimes(1)
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect(execution.input.onError).not.toHaveBeenCalled()
  expect(execution.input.onDone).toHaveBeenCalledTimes(1)
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
    settled: true, complete: true, usage: { source: 'provider', inputTokens: 2, outputTokens: 1, totalTokens: 3 },
  })
  expect((await fixture.availability.getAvailability(execution.req.executionConstraint!.identity)).availability).toBe('available')
})

it('retains observed HTTP stream usage when an intermediate budget write fails', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = reserveObservedTarget
  execution.input.stream = true
  const usage = { source: 'provider', inputTokens: 13, outputTokens: 5, totalTokens: 18 }
  const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
  const receiptError = new Error('Intermediate usage write failed')
  fixture.hooks.beforeSql = async (sql, values) => {
    if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?') return
    const attempt = JSON.parse(String(values[0])).attempts[0]
    if (attempt?.usage?.totalTokens === usage.totalTokens && !attempt.settled) throw receiptError
  }
  execution.wire.mockResolvedValueOnce(new Response([
    `data: ${JSON.stringify({ model: reportedExecution.model, choices: [{ delta: { content: 'Observed answer' }, finish_reason: 'stop' }] })}`,
    'data: {"choices":[],"usage":{"prompt_tokens":13,"completion_tokens":5,"total_tokens":18}}',
    'data: [DONE]', '',
  ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } }))

  await expect(fixture.executor.executeHttpSseChat(execution.input)).rejects.toMatchObject({
    name: 'ProviderExecutionTargetObserverError', cause: receiptError,
  })
  expect(execution.wire).toHaveBeenCalledTimes(1)
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect(execution.input.onChunk).toHaveBeenCalledWith('Observed answer')
  expect(execution.input.onDone).not.toHaveBeenCalled()
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))?.attempts).toMatchObject([
    { settled: true, complete: true, usage },
  ])
  expect(fixture.effects.usage.mock.calls).toEqual([[expect.objectContaining({
    status: 'failed', usage, reportedExecution, firstTokenAt: expect.any(Number),
  })]])
})

it('the real stream bootstrap settles an owned rejected observer and preserves operational lifecycle evidence', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.stream = false
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    throw new Error('Harness route journal failed after ownership')
  }
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  const handle = await fixture.streamRuntime.streamProviderChat(
    execution.req, execution.input.onChunk, execution.input.onDone, execution.input.onError,
  )
  await handle.done
  expect(receipt).toHaveBeenCalledTimes(1)
  expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError' }))
  expect(execution.wire).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
    settled: true, complete: false, sequence: 0,
  })
  expect((await fixture.availability.getAvailability(execution.req.executionConstraint!.identity)).availability).toBe('unknown')
  const row = fixture.native.prepare('SELECT classification FROM provider_model_observations ORDER BY id DESC LIMIT 1').get()
  expect(row.classification).toBe('partial')
})

it('releases a reusable caller signal after completed and blocked streams', async () => {
  const execution = await prepareStoreExecution(fixture)
  const caller = execution.controller
  const start = (request = execution.req) => fixture.streamRuntime.streamProviderChat(
    { ...request, stream: false }, execution.input.onChunk, execution.input.onDone, execution.input.onError,
  )
  const baseline = getEventListeners(caller.signal, 'abort').length
  const retainedListeners: number[] = []
  for (let index = 0; index < 3; index++) {
    const handle = await start()
    await handle.done
    retainedListeners.push(getEventListeners(caller.signal, 'abort').length - baseline)
  }
  const blocked = await start({ ...execution.req, executionConstraint: undefined,
    provider: { ...execution.req.provider, apiKey: '', apiKeySource: undefined, credentialGroups: [] } })
  await blocked.done
  retainedListeners.push(getEventListeners(caller.signal, 'abort').length - baseline)
  expect(execution.wire).toHaveBeenCalledTimes(3)
  expect(execution.input.onDone).toHaveBeenCalledTimes(3)
  expect(execution.input.onError).toHaveBeenCalledTimes(1)
  expect(retainedListeners).toEqual([0, 0, 0, 0])
})

it('releases the caller signal when stream preparation rejects', async () => {
  const execution = await prepareStoreExecution(fixture)
  const signal = execution.controller.signal
  const baseline = getEventListeners(signal, 'abort').length
  const failure = new Error('Route serialization failed during preparation')
  const serialize = jest.spyOn(fixture.requestBinding.providerRequestSerializer, 'serialize').mockImplementation(() => { throw failure })
  try {
    await expect(fixture.streamRuntime.streamProviderChat(
      { ...execution.req, stream: false }, execution.input.onChunk, execution.input.onDone, execution.input.onError,
    )).rejects.toBe(failure)
    expect(getEventListeners(signal, 'abort')).toHaveLength(baseline)
    expect(execution.wire).not.toHaveBeenCalled()
    expect(execution.input.onDone).not.toHaveBeenCalled()
  } finally { serialize.mockRestore() }
})

it.each(['before dispatch', 'in flight'] as const)('reports a text generation stopped %s as cancellation', async timing => {
  const execution = await prepareStoreExecution(fixture)
  const entered = deferred<void>()
  const response = deferred<Response>()
  const reason = new Error('The caller stopped provider text generation')
  execution.wire.mockImplementationOnce(() => {
    entered.resolve()
    return response.promise
  })
  if (timing === 'before dispatch') execution.controller.abort(reason)
  const result = fixture.streamRuntime.generateProviderText({
    ...execution.req, executionConstraint: undefined, onExecutionTarget: undefined, allowFallback: false,
  }).then(text => ({ text }), error => ({ error }))
  try {
    if (timing === 'in flight') {
      expect(await Promise.race([entered.promise.then(() => true), result.then(() => false)])).toBe(true)
      execution.controller.abort(reason)
    }
  } finally {
    response.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'Discarded reply' } }] })))
  }
  const outcome = await result
  expect('error' in outcome ? outcome.error : outcome).toBe(reason)
  expect(execution.wire).toHaveBeenCalledTimes(timing === 'in flight' ? 1 : 0)
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect(fixture.effects.usage.mock.calls.map(([attempt]) => attempt.status)).toEqual(timing === 'in flight' ? ['cancelled'] : [])
})

it('stopping the returned stream during lifecycle registration does not open a budget attempt', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.assistantRunBudgetStore.create('fixture-root')
  const entered = deferred<void>()
  const release = deferred<void>()
  const begin = fixture.availability.beginExecution
  const registration = jest.spyOn(fixture.availability, 'beginExecution').mockImplementationOnce(async (identity, attemptId) => {
    entered.resolve()
    await release.promise
    return begin(identity, attemptId)
  })
  const observer = jest.fn(reserveObservedTarget)
  const reason = new Error('User stopped during provider lifecycle registration')
  try {
    const handle = await fixture.streamRuntime.streamProviderChat({
      ...execution.req, stream: false, onExecutionTarget: observer,
    }, execution.input.onChunk, execution.input.onDone, execution.input.onError)
    expect(await Promise.race([entered.promise.then(() => true), handle.done.then(() => false)])).toBe(true)
    handle.controller.abort(reason)
    release.resolve()
    await handle.done

    expect(handle.controller.signal.reason).toBe(reason)
    expect(execution.controller.signal.aborted).toBe(false)
    const budget = await fixture.assistantRunBudgetStore.get('fixture-root')
    expect(budget?.attempts).toEqual([])
    expect(observer).not.toHaveBeenCalled()
    expect(execution.wire).not.toHaveBeenCalled()
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
    expect(execution.input.onChunk).not.toHaveBeenCalled()
    expect(execution.input.onDone).not.toHaveBeenCalled()
    expect(execution.input.onError).not.toHaveBeenCalled()
    const observation = fixture.native.prepare('SELECT classification FROM provider_model_observations').all()
    expect(observation).toEqual([{ classification: 'cancelled' }])
  } finally {
    release.resolve()
    registration.mockRestore()
  }
})

it.each(['caller', 'stream handle'] as const)('uses %s cancellation through measured settlement and releases the bridge', async stopSource => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = reserveObservedTarget
  const receiptStarted = deferred<boolean>()
  const releaseReceipt = deferred<void>()
  const caller = execution.controller
  const baseline = getEventListeners(caller.signal, 'abort').length
  fixture.hooks.beforeSql = async (sql, values) => {
    if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?') return
    if (!JSON.parse(String(values[0])).attempts[0]?.settled) return
    receiptStarted.resolve(true)
    await releaseReceipt.promise
  }
  const handle = await fixture.streamRuntime.streamProviderChat(
    { ...execution.req, stream: false }, execution.input.onChunk, execution.input.onDone, execution.input.onError,
  )
  const reason = new Error('Caller stopped during final token settlement')
  try {
    expect(await Promise.race([receiptStarted.promise, handle.done.then(() => false)])).toBe(true)
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(baseline + 1)
    if (stopSource === 'caller') caller.abort(reason)
    else handle.controller.abort(reason)
    expect(handle.controller.signal.reason).toBe(reason)
  } finally {
    releaseReceipt.resolve()
    await handle.done
    fixture.hooks.beforeSql = undefined
  }

  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(baseline)
  expect(execution.wire).toHaveBeenCalledTimes(1)
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  expect(execution.input.onDone).not.toHaveBeenCalled()
  expect(execution.input.onError).not.toHaveBeenCalled()
  expect((await fixture.assistantRunBudgetStore.get('fixture-root'))?.attempts).toMatchObject([{
    settled: true, complete: true, usage: { source: 'provider', inputTokens: 2, outputTokens: 1, totalTokens: 3 },
  }])
  const observation = fixture.native.prepare('SELECT classification FROM provider_model_observations ORDER BY id DESC LIMIT 1').get()
  expect(observation?.classification).toBe('cancelled')
})

it('real stream cancellation cannot hide a failed owned prewire snapshot commit', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.stream = false
  execution.req.onExecutionTarget = async target => {
    await reserveObservedTarget(target)
    execution.controller.abort(new Error('Original Harness stop'))
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql === 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?'
        && JSON.parse(String(values[0])).attempts[0]?.settled) throw new Error('Real stream receipt failed')
    }
  }
  const handle = await fixture.streamRuntime.streamProviderChat(
    execution.req, execution.input.onChunk, execution.input.onDone, execution.input.onError,
  )
  await handle.done
  fixture.hooks.beforeSql = undefined
  expect(execution.input.onError).toHaveBeenCalledTimes(1)
  expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError' }))
  await expectPendingPrewireReceipt()
  expect(execution.wire).not.toHaveBeenCalled()
  expect(execution.fallbackWire).not.toHaveBeenCalled()
  const row = fixture.native.prepare('SELECT classification FROM provider_model_observations ORDER BY id DESC LIMIT 1').get()
  expect(row.classification).toBe('cancelled')
})

it.each(['http', 'websocket'] as const)(
  '%s performs a synchronous wire-tail store revocation check after awaited target reporting',
  async transport => {
    const execution = await prepareStoreExecution(fixture)
    await fixture.assistantRunBudgetStore.create('fixture-root')
    execution.req.onExecutionTarget = reserveObservedTarget
    const targets = require('@/modules/providers/providerExecutionTarget') as typeof import('@/modules/providers/providerExecutionTarget')
    const report = targets.reportProviderExecutionTarget
    let revoked = false
    const reportBoundary = jest.spyOn(targets, 'reportProviderExecutionTarget').mockImplementation((...args) =>
      report(...args).then(target => {
        // Hop over reportRuntimeExecutionTarget's final continuation, not over the actual wire check.
        queueMicrotask(() => queueMicrotask(() => {
          revoked = true
          fixture.useSettingsStore.getState().updateSettings({ providerBlocklist: ['fixture-provider'] })
        }))
        return target
      }),
    )
    const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
    const socket = asSocketExecution(execution)
    try {
      if (transport === 'http') {
        await expect(fixture.executor.executeHttpSseChat(execution.input))
          .rejects.toMatchObject({ name: 'ProviderExecutionTargetObserverError' })
      } else {
        await fixture.executor.executeProviderRuntimeChat(socket.input)
        expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError' }))
      }
      expect(revoked).toBe(true)
      expect(receipt).toHaveBeenCalledTimes(1)
      expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
        settled: true, complete: false, sequence: 0,
      })
      expect(socket.run).not.toHaveBeenCalled()
      expect(execution.wire).not.toHaveBeenCalled()
      expect(execution.fallbackWire).not.toHaveBeenCalled()
      expect(fixture.effects.usage).not.toHaveBeenCalled()
    } finally { reportBoundary.mockRestore() }
  },
)

it('wire-tail cancellation preserves the original reason after one non-free owned receipt', async () => {
  const execution = await prepareStoreExecution(fixture)
  await fixture.assistantRunBudgetStore.create('fixture-root')
  execution.req.onExecutionTarget = reserveObservedTarget
  const reason = new Error('Caller stopped in the final Promise continuation')
  const targets = require('@/modules/providers/providerExecutionTarget') as typeof import('@/modules/providers/providerExecutionTarget')
  const report = targets.reportProviderExecutionTarget
  const reportBoundary = jest.spyOn(targets, 'reportProviderExecutionTarget').mockImplementation((...args) =>
    report(...args).then(target => {
      queueMicrotask(() => queueMicrotask(() => execution.controller.abort(reason)))
      return target
    }),
  )
  const receipt = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
  try {
    await expect(fixture.executor.executeHttpSseChat(execution.input)).rejects.toBe(reason)
    expect(receipt).toHaveBeenCalledTimes(1)
    expect((await fixture.assistantRunBudgetStore.get('fixture-root'))!.attempts[0]).toMatchObject({
      settled: true, complete: false, sequence: 0,
    })
    expect(execution.wire).not.toHaveBeenCalled()
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
  } finally { reportBoundary.mockRestore() }
})

it.each(['accepted', 'correctable 400', 'no room for the main request'] as const)(
  'records only an admitted summary attempt in the real executor and SQLite: %s', async scenario => {
    const execution = await prepareStoreExecution(fixture, 'group', { type: 'openai-compatible', model: 'fixture-model' })
    await fixture.assistantRunBudgetStore.create('fixture-root', { modelRequests: scenario === 'no room for the main request' ? 1 : 2,
      tokens: 25_000, activeMs: 60_000, tools: 1 })
    const { runApplicationContextSummary } = require('./providerApplicationContextSummary') as typeof import('./providerApplicationContextSummary')
    const { RunBudgetAdmissionError } = require('@/modules/assistant-runtime') as typeof import('@/modules/assistant-runtime')
    const settings = { ...execution.req.settings, modelContextCompressionEnabled: true, remoteCompactMode: 'auto' as const }
    const rejectedRequest = () => new Response(JSON.stringify({ error: { message: 'Unsupported parameter: temperature' } }), { status: 400 })
    if (scenario === 'correctable 400') {
      // Same transport/model control: a generic operation can rectify this 400
      // even when generic retries are disabled.
      execution.wire.mockResolvedValueOnce(rejectedRequest())
      await fixture.executor.executeHttpSseChat({ ...execution.input,
        req: { ...execution.req, allowFallback: false, settings: { ...settings, upstreamMaxRetries: 0, requestRectificationEnabled: true } },
        body: JSON.stringify({ ...JSON.parse(execution.input.body), temperature: 0.3 }),
      })
      expect(execution.wire).toHaveBeenCalledTimes(2)
      expect(execution.input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'fixture answer' }))
      execution.wire.mockClear().mockResolvedValueOnce(rejectedRequest())
      fixture.effects.usage.mockClear()
    }
    const reserveAttempt = jest.fn(async (target: ProviderExecutionTarget) => {
      try {
        await fixture.assistantRunBudgetStore.reserveWithMainHold('fixture-root', { attemptId: target.attemptId, runId: 'fixture-root',
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens },
        { inputEstimate: 400, outputReservation: 100 }, Date.now())
        return true
      } catch (error) {
        if (!(error instanceof RunBudgetAdmissionError)) throw error
        return false
      }
    })
    const result = await runApplicationContextSummary({
      route: { ...execution.req, settings, executionConstraint: execution.req.executionConstraint! },
      runId: 'fixture-root', conversationId: 'fixture-conversation', reserveAttempt,
      messages: Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `Synthetic conversation turn ${index}` })),
    })
    expect(result.ok).toBe(scenario === 'accepted')
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    const budget = (await fixture.assistantRunBudgetStore.get('fixture-root'))!
    if (scenario === 'no room for the main request') {
      expect(result.failureCode).toBe('not_admitted')
      expect(execution.wire).not.toHaveBeenCalled()
      expect(fixture.effects.usage).not.toHaveBeenCalled()
      expect(budget.attempts).toEqual([])
      expect(budget.mainRequestHolds).toBeUndefined()
    } else {
      expect(execution.wire).toHaveBeenCalledTimes(1)
      const attemptId = reserveAttempt.mock.calls[0][0].attemptId
      expect(budget.attempts).toMatchObject([{ attemptId, runId: 'fixture-root', settled: true, complete: scenario === 'accepted' }])
      expect(budget.mainRequestHolds).toMatchObject([{ attemptId, runId: 'fixture-root', inputEstimate: 400, outputReservation: 100 }])
      expect(fixture.effects.usage).toHaveBeenCalledTimes(1)
      expect(fixture.effects.usage).toHaveBeenCalledWith(expect.objectContaining({
        attemptIdentity: attemptId, operationSource: 'context', credentialGroupId: 'default', runId: 'fixture-root',
      }))
    }
  },
)

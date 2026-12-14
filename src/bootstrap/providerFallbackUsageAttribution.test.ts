import type { ModelRoutingPlan } from '@/core'
import type { ProviderExecutionTarget, ProviderFailoverRoute } from '@/modules/providers'
import type { Conversation } from '@/types/chatContracts'
import { buildSameModelRoutingPlans } from './providerRoutingGroups'
import { asSocketExecution, deferred, flushAdmissionMicrotasks, loadProviderAdmissionStoreFixture, prepareStoreExecution,
  type ProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

async function prepareSameModelFallback(fixture: ProviderAdmissionStoreFixture, primary: string, backup: string, mode: 'fallback' | 'group' = 'fallback', backupGroup = 'default') {
  const model = 'gpt-4o'
  const store = fixture.useSettingsStore
  for (const id of [primary, backup]) {
    const groupId = id === backup ? backupGroup : 'default'
    await store.getState().addProvider({
      id, name: id, type: 'openai', enabled: true, apiKey: '',
      baseUrl: `https://${id}.example.invalid/v1`, models: [model], lastModelSyncStatus: 'ok',
      credentialGroups: [{ id: groupId, label: 'Default', enabled: true, apiKey: '',
        availableModels: [model], source: { kind: 'group', groupId } }],
    })
    await store.getState().setProviderCredentialGroupKey(id, groupId, `synthetic-${id}`)
  }
  const settings = { ...store.getState().settings, upstreamMaxRetries: 0 }
  const providers = fixture.providers.snapshotProviderConfiguration(store.getState().providers)
  const routingPlan: ModelRoutingPlan = mode === 'group'
    ? { ...buildSameModelRoutingPlans(providers, settings, () => 'Same model')[0]!, crossProvider: 'allow' }
    : { schema: 'islemind.model-routing-plan.v1', id: 'same-model', name: 'Same model', mode: 'fallback',
      primary: { providerId: primary, model }, backup: { providerId: backup, model }, crossProvider: 'allow' }
  const controller = new AbortController()
  const signal = controller.signal
  const admission = await fixture.resolution.resolvePreferred({ preferred: routingPlan.primary, routingPlan, signal, settings,
    allowFallback: true, providers })
  if (admission.kind !== 'ready') throw new Error(`Fixture admission failed: ${admission.kind}`)
  return { model, settings, signal, controller, selection: admission.selection }
}

it('rejects a replacement key before dispatching a confirmed same-model connection', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const members = ['provider-a', 'provider-b'] as const
    const { model, settings, selection } = await prepareSameModelFallback(fixture, ...members, 'group', 'backup-key')
    const plan = { ...selection.constraint.routingPlan!, crossProvider: 'ask' as const }
    const primary = plan.primary.providerId
    const backup = members.find(id => id !== primary)!
    const groupId = backup === members[1] ? 'backup-key' : 'default'
    const state = () => fixture.useSettingsStore.getState()
    await state().updateProvider(primary, { enabled: false })
    const conversation = { id: 'confirmed-group-chat', title: 'Fixture', model, providerId: primary,
      routingPlan: plan, messages: [], systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 1 } satisfies Conversation
    const confirmed: ProviderFailoverRoute[] = []
    const unbind = fixture.providers.bindProviderFallbackConfirmation(conversation.id, async ({ candidate }) => {
      confirmed.push(candidate)
      return true
    })
    try {
      const admission = require('./conversationProviderAdmissionRuntime') as typeof import('./conversationProviderAdmissionRuntime')
      const admit = async () => {
        const signal = new AbortController().signal
        const result = await admission.conversationProviderAdmissionRuntime.admitConversation({ conversation, settings,
          providers: state().providers, signal })
        if (result.kind !== 'ready' || !result.executionConstraint) throw new Error(`Fixture admission failed: ${result.kind}`)
        return { provider: result.provider, executionConstraint: result.executionConstraint, signal }
      }
      const stale = await admit()
      const identity = { providerId: backup, model, credentialSource: { kind: 'group', groupId } }
      expect(confirmed).toMatchObject([identity])
      // Simulate a change observed by secure storage without a matching scope
      // update. The unchanged group ID and scope are not proof of the same key.
      fixture.values.set(fixture.providers.providerCredentialGroupStorageKey(backup, groupId), 'synthetic-replacement')
      const onTarget = jest.fn()
      const onError = jest.fn()
      const onDone = jest.fn()
      const onChunk = jest.fn()
      const dispatch = async (selected: typeof stale) => {
        const handle = await fixture.streamRuntime.streamProviderChat({
          ...selected, model, requestedModel: model, settings, conversationId: conversation.id, stream: false,
          messages: [{ role: 'user', content: 'Offline same-model confirmation fixture' }],
          generationParameterSources: { maxTokens: 'explicit' }, maxTokens: 100, onExecutionTarget: onTarget,
        }, onChunk, onDone, onError)
        await handle.done
      }
      fixture.effects.streamWire.mockImplementation(async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'Fixture answer' }, finish_reason: 'stop' }],
      }), { status: 200 }))
      const rejection = await dispatch(stale).catch((error: unknown) => error)
      expect(fixture.effects.streamWire.mock.calls.map(([url, options]) =>
        [new URL(url).hostname, new Headers(options.headers).get('Authorization')])).toEqual([])
      expect(rejection).toMatchObject({ message: expect.stringContaining('The admitted model route changed before dispatch') })
      expect(onTarget).not.toHaveBeenCalled()
      expect(onChunk).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
      expect(fixture.effects.usage).not.toHaveBeenCalled()

      const current = await admit()
      expect(current.executionConstraint.scope).toEqual(stale.executionConstraint.scope)
      await dispatch(current)
      expect(confirmed).toMatchObject([identity, identity])
      expect(onTarget).toHaveBeenCalledTimes(1)
      expect(onTarget).toHaveBeenCalledWith(expect.objectContaining(identity))
      expect(onDone).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
      expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
      const [url, options] = fixture.effects.streamWire.mock.calls[0]
      expect(new URL(url).hostname).toBe(`${backup}.example.invalid`)
      expect(new Headers(options.headers).get('Authorization')).toBe('Bearer synthetic-replacement')
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    } finally {
      unbind()
    }
  } finally {
    await fixture.close()
  }
})

it.each(['address', 'credential'] as const)('revokes a pending first-route approval after a saved backup %s change', async change => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const entered = deferred<ProviderFailoverRoute>()
  const accept = deferred<boolean>()
  try {
    const members = ['provider-a', 'provider-b'] as const
    const { model, selection } = await prepareSameModelFallback(fixture, ...members, 'group')
    const primary = selection.provider.id
    const backup = members.find(id => id !== primary)!
    const plan = { ...selection.constraint.routingPlan!, crossProvider: 'ask' as const }
    const conversation = { id: 'first-route-approval', title: 'Fixture', model, providerId: primary,
      routingPlan: plan, messages: [], systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 1 } satisfies Conversation
    const state = () => fixture.useSettingsStore.getState()
    await state().updateProvider(primary, { enabled: false })
    const configured = state().providers.find(provider => provider.id === backup)!
    await state().updateProvider(backup, { credentialGroups: [...configured.credentialGroups!, {
      id: 'second', label: 'Second', enabled: true, apiKey: '', availableModels: [model], source: { kind: 'group', groupId: 'second' },
    }] })
    await state().setProviderCredentialGroupKey(backup, 'second', 'synthetic-second-key')
    const { conversationProviderAdmissionRuntime } = require('./conversationProviderAdmissionRuntime') as typeof import('./conversationProviderAdmissionRuntime')
    const admit = () => conversationProviderAdmissionRuntime.admitConversation({ conversation, settings: state().settings,
      providers: state().providers, signal: new AbortController().signal })
    const confirm = jest.fn(async ({ candidate }: { candidate: ProviderFailoverRoute }) => {
      if (confirm.mock.calls.length > 1) return true
      entered.resolve(candidate)
      return accept.promise
    })
    const unsubscribe = fixture.providers.bindProviderFallbackConfirmation(conversation.id, confirm)
    const pending = admit()
    try {
      expect(await Promise.race([entered.promise, pending])).toMatchObject({ providerId: backup, model,
        credentialSource: { kind: 'group', groupId: 'default' } })
      const newAddress = 'https://replacement.invalid/v1'
      if (change === 'address') await state().updateProvider(backup, { baseUrl: newAddress })
      else {
        const current = state().providers.find(provider => provider.id === backup)!
        await state().updateProvider(backup, { credentialGroups: current.credentialGroups!.map(group =>
          group.id === 'default' ? { ...group, enabled: false } : group) })
      }
      accept.resolve(true)
      expect(await pending).toMatchObject({ kind: 'rejected', reason: 'candidate_changed', providerId: primary })
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(fixture.effects.streamWire).not.toHaveBeenCalled()
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
      expect(fixture.effects.usage).not.toHaveBeenCalled()

      const retry = await admit()
      const credentialSource = { kind: 'group', groupId: change === 'credential' ? 'second' : 'default' }
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(confirm.mock.lastCall?.[0].candidate).toMatchObject({ providerId: backup, model, credentialSource })
      expect(retry).toMatchObject({ kind: 'ready', conversation: { providerId: primary, model, routingPlan: plan },
        provider: { id: backup, baseUrl: change === 'address' ? newAddress : configured.baseUrl, apiKeySource: credentialSource },
        executionConstraint: { identity: { providerId: backup, model, credentialSource } } })
    } finally {
      accept.resolve(false)
      unsubscribe()
      await pending.catch(() => undefined)
    }
  } finally {
    await fixture.close()
  }
})

it.each(['saved', 'saving'] as const)('keeps the primary failure when a backup address change is %s during same-model fallback confirmation', async state => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const entered = deferred<ProviderFailoverRoute>()
  const accept = deferred<boolean>()
  const finishSave = deferred<void>()
  let mutation: Promise<void> | undefined
  let settled: Promise<void> | undefined
  try {
    const members = ['provider-a', 'provider-b'] as const
    const { model, settings, signal, selection } = await prepareSameModelFallback(fixture, ...members, 'group', 'backup-key')
    const primary = selection.provider.id
    const backup = members.find(id => id !== primary)!
    const groupId = backup === members[1] ? 'backup-key' : 'default'
    const conversationId = 'backup-address-change'
    const plan = { ...selection.constraint.routingPlan!, crossProvider: 'ask' as const }
    const unsubscribe = fixture.providers.bindProviderFallbackConfirmation(conversationId, async ({ candidate }) => {
      entered.resolve(candidate)
      return accept.promise
    })
    try {
      fixture.effects.streamWire.mockResolvedValueOnce(new Response('Primary temporarily unavailable', { status: 503 }))
      const onTarget = jest.fn()
      const onDone = jest.fn()
      const onError = jest.fn()
      const handle = await fixture.streamRuntime.streamProviderChat({
        provider: selection.provider, model, requestedModel: model, settings, signal, stream: true,
        executionConstraint: { ...selection.constraint, routingPlan: plan }, allowFallback: true, conversationId,
        messages: [{ role: 'user', content: 'Offline backup address change' }], generationParameterSources: { maxTokens: 'explicit' },
        maxTokens: 100, onExecutionTarget: onTarget,
      }, jest.fn(), onDone, onError)
      settled = handle.done.catch(() => undefined)
      expect(await Promise.race([entered.promise, handle.done])).toMatchObject({ providerId: backup, model,
        credentialSource: { kind: 'group', groupId } })
      const writing = deferred<void>()
      const checked = deferred<void>()
      if (state === 'saving') {
        fixture.hooks.beforeSql = async sql => {
          if (!sql.startsWith('UPDATE provider_model_scopes SET epoch')) return
          writing.resolve()
          await finishSave.promise
        }
        const capture = fixture.availability.captureConfiguration
        jest.spyOn(fixture.availability, 'captureConfiguration').mockImplementationOnce(() => {
          const check = capture()
          return () => { try { check() } finally { checked.resolve() } }
        })
      }
      mutation = fixture.useSettingsStore.getState().updateProvider(backup, { baseUrl: 'https://replacement.invalid/v1' })
      if (state === 'saved') await mutation
      else await Promise.race([writing.promise, mutation.then(() => { throw new Error('Expected a pending scope invalidation') })])
      accept.resolve(true)
      if (state === 'saving') {
        await Promise.race([checked.promise, handle.done.then(() => { throw new Error('Expected a fallback configuration check') })])
        finishSave.resolve()
        await mutation
      }
      await handle.done

      expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
      expect(onTarget.mock.calls.map(([target]) => target.providerId)).toEqual([primary])
      expect(onDone).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0][0]).toMatchObject({ chatErrorCode: 'upstream_error' })
      const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
      const { requests } = await usage.loadUsageStatistics()
      expect(requests.total).toBe(1)
      const detail = await usage.loadUsageExecutionDetail(requests.requests[0].reference)
      expect(detail?.attempts).toMatchObject([{ providerId: primary, status: 'failed', errorCode: 'http_503' }])
    } finally {
      accept.resolve(false)
      finishSave.resolve()
      unsubscribe()
      await mutation?.catch(() => undefined)
      await settled
    }
  } finally {
    await fixture.close()
  }
})

it('honors saved priority order for the one confirmed same-model HTTP fallback', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const entered = deferred<ProviderFailoverRoute>()
  const accept = deferred<boolean>()
  try {
    const model = 'gpt-4o'
    const [primary, firstBackup, lastBackup] = ['provider-a', 'provider-c', 'provider-b']
    const state = () => fixture.useSettingsStore.getState()
    const groupId = (id: string) => `${id}-key`
    for (const id of [primary, lastBackup, firstBackup]) {
      await state().addProvider({ id, name: id, type: 'openai', enabled: true, apiKey: '',
        baseUrl: `https://${id}.example.invalid/v1`, models: [model], lastModelSyncStatus: 'ok',
        credentialGroups: [{ id: groupId(id), label: 'Fixture key', enabled: true, apiKey: '', availableModels: [model] }],
      })
      await state().setProviderCredentialGroupKey(id, groupId(id), `synthetic-${id}`)
    }
    const members = [primary, firstBackup, lastBackup].map(providerId => ({ providerId, model }))
    await state().saveRoutingPlan({ schema: 'islemind.model-routing-plan.v1', id: 'priority-order', name: 'Priority order',
      mode: 'group', primary: members[0], crossProvider: 'ask', group: { model, strategy: 'priority', members } })
    const routingPlan = state().settings.modelRoutingPlans!.find(plan => plan.id === 'priority-order')!
    const settings = { ...state().settings, upstreamMaxRetries: 0 }
    const signal = new AbortController().signal
    const providers = fixture.providers.snapshotProviderConfiguration(state().providers)
    const admission = await fixture.resolution.resolvePreferred({ preferred: routingPlan.primary, routingPlan, signal, settings, providers })
    if (admission.kind !== 'ready') throw new Error(`Fixture admission failed: ${admission.kind}`)
    const selection = admission.selection
    expect(selection.provider.id).toBe(primary)

    const conversationId = 'priority-order-chat'
    const confirm = jest.fn(async ({ candidate }: { candidate: ProviderFailoverRoute }) => {
      entered.resolve(candidate)
      return accept.promise
    })
    const unsubscribe = fixture.providers.bindProviderFallbackConfirmation(conversationId, confirm)
    let settled: Promise<void> | undefined
    try {
      fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'Retry-After': '120' } }))
      fixture.effects.fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({
        model, choices: [{ message: { content: 'Priority answer' } }],
        usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
      }), { status: 200 }))
      const onChunk = jest.fn(), onDone = jest.fn(), onError = jest.fn()
      const handle = await fixture.streamRuntime.streamProviderChat({
        provider: selection.provider, model, requestedModel: model, settings, signal, stream: true,
        executionConstraint: selection.constraint, allowFallback: true, conversationId,
        messages: [{ role: 'user', content: 'Offline priority order fixture' }],
        maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
      }, onChunk, onDone, onError)
      settled = handle.done.catch(() => undefined)
      expect(await Promise.race([entered.promise, handle.done])).toMatchObject({ providerId: firstBackup, model,
        credentialSource: { kind: 'group', groupId: groupId(firstBackup) } })
      expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
      expect(onChunk).not.toHaveBeenCalled()

      accept.resolve(true)
      await handle.done
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(onChunk.mock.calls).toEqual([['Priority answer']])
      expect(onDone).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
      for (const [id, wire] of [[primary, fixture.effects.streamWire], [firstBackup, fixture.effects.fallbackWire]] as const) {
        expect(wire).toHaveBeenCalledTimes(1)
        const [url, request] = wire.mock.calls[0]
        expect(new URL(url).hostname).toBe(`${id}.example.invalid`)
        expect(new Headers(request.headers).get('Authorization')).toBe(`Bearer synthetic-${id}`)
        expect(JSON.parse(request.body).model).toBe(model)
      }

      const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
      const { requests } = await usage.loadUsageStatistics()
      expect(requests.total).toBe(1)
      const [request] = requests.requests
      expect(request).toMatchObject({ originalProviderId: primary, providerId: firstBackup, status: 'success',
        attemptCount: 2, retryCount: 0, failoverCount: 1, summary: { inputTokens: 13, outputTokens: 5, totalTokens: 18 } })
      expect((await usage.loadUsageExecutionDetail(request.reference))?.attempts).toMatchObject([
        { providerId: primary, credentialGroupId: groupId(primary), statusCode: 429, attemptReason: 'initial' },
        { providerId: firstBackup, credentialGroupId: groupId(firstBackup), status: 'success', attemptReason: 'fallback' },
      ])
    } finally {
      accept.resolve(false)
      unsubscribe()
      await settled
    }
  } finally {
    await fixture.close()
  }
})

it.each([429, 503] as const)('persists the inline HTTP %s retry deadline before another wire attempt', async status => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const execution = await prepareStoreExecution(fixture, 'group')
  const { req, wire, fallbackWire, input, controller } = execution
  let outcome: Promise<unknown> | undefined
  try {
    jest.useFakeTimers()
    const now = Date.now()
    req.settings = { ...req.settings, upstreamMaxRetries: 1 }
    wire.mockResolvedValueOnce(new Response('retry later', { status, headers: { 'Retry-After': '30' } }))
    outcome = fixture.executor.executeHttpSseChat(input).then(() => undefined, error => error)
    await jest.advanceTimersByTimeAsync(0)
    expect(wire).toHaveBeenCalledTimes(1)
    // Repository reads exclude the process-local deadline, as after restarting the app.
    const persisted = await fixture.healthRepository.load()
    expect(persisted.records).toEqual([expect.objectContaining({ providerId: req.provider.id, model: req.model,
      failures: 1, cooldownUntilMs: now + 30_000, ...(status === 429
        ? { credentialGroupId: 'default', credentialRetryAfterUntilMs: now + 30_000 }
        : { connectionRetryAfter: true }),
    })])
    expect(persisted.records[0].credentialGroupId).toBe(status === 429 ? 'default' : undefined)
    await jest.advanceTimersByTimeAsync(29_999)
    expect(wire).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(await outcome).toBeUndefined()
    expect(wire).toHaveBeenCalledTimes(2)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(input.onDone).toHaveBeenCalledTimes(1)
    expect(input.onError).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    await outcome
    jest.useRealTimers()
    await fixture.close()
  }
})

it.each([
  { slot: 'primary' as const, responseType: 'json' },
  { slot: 'group' as const, responseType: 'stream' },
  { slot: 'group' as const, responseType: 'buffered stream' },
])('omits echoed $slot credentials from $responseType model evidence and usage exports', async ({ slot, responseType }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const execution = await prepareStoreExecution(fixture, slot)
    const { req, wire, input } = execution
    const reference = { kind: 'request' as const, id: 'echoed-model-report' }
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id,
      requestStartedAt: Date.now() } }
    const key = `synthetic-${slot}-key`
    const text = 'Fixture answer'
    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const usageFields = { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 }
    wire.mockImplementationOnce(async (_url, init) => {
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${key}`)
      if (responseType === 'json') return new Response(JSON.stringify({ model: key,
        choices: [{ message: { content: text } }], usage: usageFields }))
      const events = [
        { choices: [{ delta: { content: text } }] },
        { model: `deployment:${key}:latest`, choices: [], usage: usageFields },
      ]
      const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
      const response = new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      if (responseType === 'buffered stream') Object.defineProperty(response, 'body', { value: null })
      return response
    })
    input.stream = responseType !== 'json'
    await fixture.executor.executeHttpSseChat(input)

    expect(input.onError).not.toHaveBeenCalled()
    expect(input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text, usage: expect.objectContaining(tokens) }))
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ requestedModel: req.model, upstreamModel: req.model, status: 'success',
      measurementSource: 'provider', tokens }])
    expect({
      receipt: jest.mocked(input.onDone).mock.lastCall?.[0].reportedExecution,
      attempt: detail?.attempts[0].reportedExecution,
      request: detail?.requests?.[0].reportedExecution,
      csv: (await usage.exportUsageStatistics(undefined, 'csv')).includes(key),
      json: (await usage.exportUsageStatistics(undefined, 'json')).includes(key),
      portable: JSON.stringify(await usage.usagePortableSnapshotRepository.load()).includes(key),
    }).toEqual({ receipt: undefined, attempt: undefined, request: undefined, csv: false, json: false, portable: false })
  } finally {
    await fixture.close()
  }
})

it.each([
  { text: 'Answer over WebSocket', status: 'success' },
  { text: '', status: 'failed', errorCode: 'empty_response' },
])('persists the WebSocket response model independently from the requested model ($status)', async ({ text, status, errorCode }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    const requestedModel = execution.req.model
    const reference = { kind: 'request' as const, id: 'socket-model-report' }
    execution.req.settings = { ...execution.req.settings, transportMode: 'websocket' }
    execution.req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id,
      requestStartedAt: Date.now() } }
    const socket = asSocketExecution(execution)
    const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' } as const
    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    socket.input.responsesWebSocketTransport = { async run({ onDone }) {
      onDone({ text, traces: [], reportedExecution, usage: { ...tokens, source: 'provider' } })
    } }

    await fixture.executor.executeProviderRuntimeChat(socket.input)

    expect(execution.fallbackWire).not.toHaveBeenCalled()
    if (status === 'success') {
      expect(execution.input.onError).not.toHaveBeenCalled()
      expect(execution.input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text, reportedExecution }))
    } else {
      expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'EmptyProviderResponseError' }))
      expect(execution.input.onDone).not.toHaveBeenCalled()
    }
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ requestedModel, upstreamModel: requestedModel,
      status, ...(errorCode ? { errorCode } : {}), reportedExecution, tokens }])
  } finally {
    await fixture.close()
  }
})

it.each([
  { scenario: 'incomplete', status: 'partial', outcome: 'incomplete', reason: 'max_output_tokens', withText: true },
  { scenario: 'incomplete with an echoed model', status: 'partial', outcome: 'incomplete', reason: 'max_output_tokens', withText: true, echoModel: true },
  { scenario: 'close after output', status: 'failed', outcome: 'interrupted', reason: 'missing_protocol_completion', withText: true },
  { scenario: 'close after dispatch without a reply', status: 'failed', outcome: 'interrupted', reason: 'missing_protocol_completion', withText: false },
])('records $scenario once without replaying the turn over HTTP', async ({ status, outcome, reason, withText, echoModel }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const originalSocket = globalThis.WebSocket
  const send = jest.fn()
  const close = jest.fn()
  const reportedExecution = { model: echoModel ? 'synthetic-group-key' : 'gpt-4o-2024-11-20', source: 'response.model' }
  const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
  globalThis.WebSocket = class {
    onopen?: () => void
    onclose?: () => void
    onmessage?: (event: { data: string }) => void
    send = send
    close = close
    constructor() { queueMicrotask(() => {
      this.onopen?.()
      if (withText) {
        this.message({ type: 'response.created', response: { id: 'resp-offline', model: reportedExecution.model,
          usage: { input_tokens: 13, output_tokens: 5, total_tokens: 18 } } })
        this.message({ type: 'response.output_text.delta', delta: 'Partial answer' })
      }
      if (outcome === 'incomplete') {
        this.message({ type: 'response.incomplete', response: { id: 'resp-offline', status: 'incomplete',
          incomplete_details: { reason } } })
      } else this.onclose?.()
    }) }
    message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
  } as unknown as typeof WebSocket
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    const reference = { kind: 'request' as const, id: 'socket-terminal-evidence' }
    execution.req.settings = { ...execution.req.settings, transportMode: 'auto' }
    execution.req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id,
      requestStartedAt: Date.now() } }
    const socket = asSocketExecution(execution)
    socket.input.responsesWebSocketTransport = fixture.providers.createResponsesWebSocketTransport({ finalizeCompletion: result => result })

    await fixture.executor.executeProviderRuntimeChat(socket.input)

    expect(send).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(execution.wire).not.toHaveBeenCalled()
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    expect(jest.mocked(execution.input.onChunk).mock.calls).toEqual(withText ? [['Partial answer']] : [])
    expect(execution.input.onDone).not.toHaveBeenCalled()
    expect(execution.input.onError).toHaveBeenCalledTimes(1)
    expect(execution.input.onError).toHaveBeenCalledWith(expect.objectContaining({ streamOutcome: { status: outcome, protocol: 'openai-responses',
      reason, ...(outcome === 'incomplete' ? { code: 'max_tokens_exceeded' } : {}) } }))
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ status, errorCode: reason,
      ...(withText ? { tokens, measurementSource: 'provider' } : { tokens: {}, measurementSource: 'unavailable' }) }])
    expect(detail?.attempts[0].reportedExecution).toEqual(withText && !echoModel ? reportedExecution : undefined)
    if (echoModel) expect(JSON.stringify(jest.mocked(execution.input.onError).mock.lastCall)).not.toContain(reportedExecution.model)
  } finally {
    globalThis.WebSocket = originalSocket
    await fixture.close()
  }
})

it('still tries HTTP in auto mode when the WebSocket closes before dispatch', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const originalSocket = globalThis.WebSocket
  const send = jest.fn()
  globalThis.WebSocket = class {
    onclose?: () => void
    send = send
    close = jest.fn()
    constructor() { queueMicrotask(() => this.onclose?.()) }
  } as unknown as typeof WebSocket
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    const dispatchNotice = jest.fn(() => [send.mock.calls.length, execution.wire.mock.calls.length])
    execution.req.onRequestDispatched = dispatchNotice
    execution.req.settings = { ...execution.req.settings, transportMode: 'auto' }
    execution.wire.mockResolvedValueOnce(new Response([
      'data: {"choices":[{"delta":{"content":"fixture answer"},"finish_reason":"stop"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } }))
    const socket = asSocketExecution(execution)
    socket.input.responsesWebSocketTransport = fixture.providers.createResponsesWebSocketTransport({ finalizeCompletion: result => result })

    await fixture.executor.executeProviderRuntimeChat(socket.input)

    expect(send).not.toHaveBeenCalled()
    expect(execution.wire).toHaveBeenCalledTimes(1)
    expect(dispatchNotice.mock.results).toEqual([{ type: 'return', value: [0, 1] }])
    expect(execution.input.onError).not.toHaveBeenCalled()
    expect(execution.input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'fixture answer' }))
  } finally {
    globalThis.WebSocket = originalSocket
    await fixture.close()
  }
})

it.each(['while emitting text', 'while saving the completed receipt'] as const)(
  'keeps measured WebSocket usage when stopped %s', async scenario => {
    const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
    const originalSocket = globalThis.WebSocket
    const receiptEntered = deferred<boolean>()
    const releaseReceipt = deferred<void>()
    let done: Promise<unknown> | undefined
    try {
      const execution = await prepareStoreExecution(fixture, 'group')
      const runId = 'stopped-socket-receipt'
      const reference = { kind: 'request' as const, id: 'stopped-socket-request' }
      const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
      const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
      const stop = new Error('Stopped in the WebSocket fixture')
      execution.req.settings = { ...execution.req.settings, transportMode: 'auto' }
      execution.req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
        logicalRequestId: reference.id, requestStartedAt: Date.now() } }
      await fixture.assistantRunBudgetStore.create(runId)
      execution.req.onExecutionTarget = async target => {
        await execution.observer(target)
        await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId: target.attemptId,
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
      }
      if (scenario === 'while emitting text') {
        jest.mocked(execution.input.onChunk).mockImplementation(() => execution.controller.abort(stop))
      } else {
        fixture.hooks.beforeSql = async (sql, values) => {
          if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?') return
          if (!JSON.parse(String(values[0])).attempts[0]?.settled) return
          receiptEntered.resolve(true)
          await releaseReceipt.promise
        }
      }
      const close = jest.fn()
      globalThis.WebSocket = class {
        onopen?: () => void
        onmessage?: (event: { data: string }) => void
        send = jest.fn()
        close = close
        constructor() { queueMicrotask(() => {
          this.onopen?.()
          this.message({ type: 'response.output_text.delta', delta: 'Answer', response: { model: reportedExecution.model,
            usage: { input_tokens: 13, output_tokens: 5, total_tokens: 18 } } })
          this.message({ type: 'response.completed', response: { id: 'resp-offline', status: 'completed', model: 'later-model' } })
        }) }
        message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
      } as unknown as typeof WebSocket
      const socket = asSocketExecution(execution)
      socket.input.responsesWebSocketTransport = fixture.providers.createResponsesWebSocketTransport({ finalizeCompletion: result => result })

      done = fixture.executor.executeProviderRuntimeChat(socket.input)
      if (scenario === 'while saving the completed receipt') {
        expect(await Promise.race([receiptEntered.promise, done.then(() => false)])).toBe(true)
        execution.controller.abort(stop)
        releaseReceipt.resolve()
      }
      await done

      expect(execution.controller.signal.reason).toBe(stop)
      expect(close).toHaveBeenCalledTimes(1)
      expect(execution.wire).not.toHaveBeenCalled()
      expect(execution.fallbackWire).not.toHaveBeenCalled()
      expect(execution.input.onChunk).toHaveBeenCalledTimes(1)
      expect(execution.input.onDone).not.toHaveBeenCalled()
      expect(execution.input.onError).not.toHaveBeenCalled()
      expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([
        { settled: true, complete: true, usage: { ...tokens, source: 'provider' } },
      ])
      const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
      const detail = await usage.loadUsageExecutionDetail(reference)
      expect(detail?.attempts).toMatchObject([{ status: 'cancelled', errorCode: 'cancelled', tokens,
        reportedExecution: scenario === 'while emitting text' ? reportedExecution : { ...reportedExecution, model: 'later-model' } }])
    } finally {
      releaseReceipt.resolve()
      await done
      globalThis.WebSocket = originalSocket
      await fixture.close()
    }
  },
)

it.each(['delimited event', 'unterminated final event'] as const)(
  'keeps HTTP/SSE model and usage when an output callback stops the %s', async framing => {
    const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
    try {
      const execution = await prepareStoreExecution(fixture, 'group')
      const runId = 'stopped-sse-receipt'
      const reference = { kind: 'request' as const, id: 'stopped-sse-request' }
      const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
      const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
      const stop = new Error('Stopped in the HTTP/SSE fixture')
      execution.input.stream = true
      execution.req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
        logicalRequestId: reference.id, requestStartedAt: Date.now() } }
      await fixture.assistantRunBudgetStore.create(runId)
      execution.req.onExecutionTarget = async target => {
        await execution.observer(target)
        await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId: target.attemptId,
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
      }
      jest.mocked(execution.input.onChunk).mockImplementation(() => execution.controller.abort(stop))
      const textEvent = JSON.stringify({ model: reportedExecution.model,
        choices: [{ delta: { content: 'Partial answer' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 } })
      const trailer = framing === 'delimited event' ? '\n\ndata: [DONE]\n\n' : ''
      execution.wire.mockResolvedValueOnce(new Response(`data: ${textEvent}${trailer}`, {
        status: 200, headers: { 'Content-Type': 'text/event-stream' },
      }))

      await expect(fixture.executor.executeHttpSseChat(execution.input)).rejects.toBe(stop)

      expect(execution.wire).toHaveBeenCalledTimes(1)
      expect(execution.fallbackWire).not.toHaveBeenCalled()
      expect(execution.input.onChunk).toHaveBeenCalledWith('Partial answer')
      expect(execution.input.onDone).not.toHaveBeenCalled()
      expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([
        { settled: true, complete: true, usage: { ...tokens, source: 'provider' } },
      ])
      const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
      const detail = await usage.loadUsageExecutionDetail(reference)
      expect(detail?.attempts).toMatchObject([{ status: 'cancelled', errorCode: 'cancelled', tokens, reportedExecution }])
    } finally {
      await fixture.close()
    }
  },
)

it('attributes the reported model and measured usage of an incomplete buffered SSE response', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    const reference = { kind: 'request' as const, id: 'buffered-sse-partial' }
    const report = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
    execution.input.stream = true
    execution.req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    const buffered = `data: ${JSON.stringify({ model: report.model,
      choices: [{ delta: { content: 'Partial answer' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 } })}\n\ndata: [DONE]\n\n`
    execution.wire.mockResolvedValueOnce({ ok: true, status: 200, body: null,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }), text: async () => buffered })

    await expect(fixture.executor.executeHttpSseChat(execution.input)).rejects.toMatchObject({
      streamOutcome: { status: 'incomplete', reason: 'length' },
      partialResult: { text: 'Partial answer', reportedExecution: report },
    })

    expect(execution.wire).toHaveBeenCalledTimes(1)
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    expect(execution.input.onChunk).toHaveBeenCalledWith('Partial answer')
    expect(execution.input.onDone).not.toHaveBeenCalled()
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ status: 'partial', errorCode: 'length',
      requestedModel: execution.req.model, reportedExecution: report, measurementSource: 'provider',
      tokens: { inputTokens: 13, outputTokens: 5, totalTokens: 18 } }])
  } finally {
    await fixture.close()
  }
})

it.each(['ordinary', 'buffered SSE', 'non-streaming downgrade'] as const)(
  'stops %s HTTP 200 while its body is pending', async mode => {
    const fixture = await loadProviderAdmissionStoreFixture()
    try {
      const { input, controller, wire, fallbackWire, targets } = await prepareStoreExecution(fixture, 'group')
      input.stream = mode !== 'ordinary'
      if (mode === 'non-streaming downgrade') {
        wire.mockResolvedValueOnce({ ok: true, status: 200, body: null,
          headers: new Headers({ 'Content-Type': 'text/event-stream' }),
          text: async () => 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        })
      }
      const readStarted = deferred<void>()
      const text = deferred<string>()
      const response = new Response(null, { status: 200 })
      jest.spyOn(response, 'text').mockImplementation(() => { readStarted.resolve(); return text.promise })
      wire.mockResolvedValueOnce(response)
      const stopped = new Error('Stop before the buffered reply arrives')
      const outcome = fixture.executor.executeHttpSseChat(input).then(() => undefined, (error: unknown) => error)
      try {
        await Promise.race([readStarted.promise, outcome.then(error => { throw error ?? new Error('Body read was not started') })])
        controller.abort(stopped)
        expect(await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve('pending')))])).toBe(stopped)
      } finally {
        controller.abort(stopped)
        text.resolve(JSON.stringify({ model: 'late-reported-model', choices: [{ message: { content: 'Late reply' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 } }))
        await outcome
      }

      const attempts = mode === 'non-streaming downgrade' ? 2 : 1
      expect(wire).toHaveBeenCalledTimes(attempts)
      expect(targets).toHaveLength(attempts)
      expect(fallbackWire).not.toHaveBeenCalled()
      expect(input.onChunk).not.toHaveBeenCalled()
      expect(input.onDone).not.toHaveBeenCalled()
      expect(input.onError).not.toHaveBeenCalled()
      expect((await fixture.healthRepository.load()).records).toEqual([])
      expect(fixture.effects.usage).toHaveBeenCalledTimes(attempts)
      expect(fixture.effects.usage).toHaveBeenLastCalledWith(expect.objectContaining({
        attemptIdentity: targets[attempts - 1].attemptId, statusCode: 200, status: 'cancelled', errorCode: 'cancelled',
        attemptReason: attempts === 2 ? 'fallback' : 'initial', isStreaming: mode === 'buffered SSE',
      }))
      expect(fixture.effects.usage.mock.lastCall?.[0]).not.toHaveProperty('usage')
      expect(fixture.effects.usage.mock.lastCall?.[0]).not.toHaveProperty('reportedExecution')
    } finally {
      await fixture.close()
    }
  },
)

it.each(['completed', 'stopped'] as const)('records a %s non-streaming downgrade without counting a route switch', async outcome => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, input, wire, fallbackWire, targets, controller } = await prepareStoreExecution(fixture, 'group')
    const reference = { kind: 'request' as const, id: 'buffered-sse-downgrade-text' }
    input.stream = true
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    wire.mockResolvedValueOnce({ ok: true, status: 200, body: null,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      text: async () => 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    })
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ model: 'gpt-4o-2024-11-20',
      choices: [{ message: { content: 'Recovered answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
    }), { headers: { 'Content-Type': 'application/json' } }))

    if (outcome === 'stopped') {
      const stop = new Error('Stopped as the recovered text arrived')
      jest.mocked(input.onChunk).mockImplementation(() => controller.abort(stop))
      await expect(fixture.executor.executeHttpSseChat(input)).rejects.toBe(stop)
    } else {
      await fixture.executor.executeHttpSseChat(input)
    }

    expect(wire).toHaveBeenCalledTimes(2)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(jest.mocked(input.onChunk).mock.calls).toEqual([['Recovered answer']])
    if (outcome === 'stopped') expect(input.onDone).not.toHaveBeenCalled()
    else expect(input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Recovered answer' }))
    expect(input.onError).not.toHaveBeenCalled()
    expect(targets.map(target => [target.providerId, target.credentialSource])).toEqual([
      [req.provider.id, { kind: 'group', groupId: 'default' }], [req.provider.id, { kind: 'group', groupId: 'default' }],
    ])
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    const status = outcome === 'stopped' ? 'cancelled' : 'success'
    expect(detail?.attempts).toMatchObject([
      { status: 'partial', attemptReason: 'initial', attemptIdentity: targets[0].attemptId, failoverCount: 0 },
      { status, attemptReason: 'fallback', attemptIdentity: targets[1].attemptId, failoverCount: 0,
        reportedExecution: { model: 'gpt-4o-2024-11-20', source: 'response.model' },
        tokens: { inputTokens: 13, outputTokens: 5, totalTokens: 18 },
        firstTokenMs: expect.any(Number) },
    ])
    expect(detail?.attempts[0].firstTokenMs).toBeUndefined()
    expect(detail?.requests).toMatchObject([{ reference, status, failoverCount: 0, firstVisibleTextMs: expect.any(Number) }])
    expect(detail?.summary).toMatchObject({ requestCount: 2, failoverCount: 0, totalTokens: 18 })
  } finally {
    await fixture.close()
  }
})

it.each([false, true])('retains measured HTTP usage for admission after terminal budget write failure (stream: %s)', async stream => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, input, wire, fallbackWire, observer, targets } = await prepareStoreExecution(fixture, 'group')
    const reference = { kind: 'request' as const, id: 'http-terminal-receipt' }
    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
    const receiptError = new Error('Terminal HTTP budget write failed')
    const attemptedReceipt = jest.fn()
    input.stream = stream
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    const { createSqliteRunBudgetStore, runBudgetTotals } = require('@/modules/assistant-runtime') as typeof import('@/modules/assistant-runtime')
    const nextEstimate = { inputEstimate: 100, outputReservation: 200 }
    await fixture.assistantRunBudgetStore.create(reference.id, { tokens: 350, modelRequests: 2, tools: 1, activeMs: 60_000 })
    req.onExecutionTarget = async target => {
      await observer(target)
      await fixture.assistantRunBudgetStore.reserve(reference.id, { runId: reference.id, attemptId: target.attemptId, ...nextEstimate }, Date.now())
    }
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?' || values[1] !== reference.id) return
      const attempt = JSON.parse(String(values[0])).attempts[0]
      if (!attempt?.settled) return
      attemptedReceipt(attempt)
      throw receiptError
    }

    const text = 'Measured answer'
    const usage = { prompt_tokens: tokens.inputTokens, completion_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens }
    const model = reportedExecution.model
    wire.mockResolvedValueOnce(stream ? new Response([
      `data: ${JSON.stringify({ model, choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}`,
      `data: ${JSON.stringify({ choices: [], usage })}`, 'data: [DONE]', '',
    ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } }) : new Response(JSON.stringify({
      model, choices: [{ message: { content: text }, finish_reason: 'stop' }], usage,
    }), { headers: { 'Content-Type': 'application/json' } }))

    await expect(fixture.executor.executeHttpSseChat(input)).rejects.toMatchObject({
      name: 'ProviderExecutionTargetObserverError', cause: receiptError,
    })
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(input.onChunk).toHaveBeenCalledWith(text)
    expect(input.onDone).not.toHaveBeenCalled()
    const attemptId = targets[0].attemptId
    expect(attemptedReceipt.mock.calls).toEqual([[expect.objectContaining({
      attemptId, settled: true, complete: true, usage: { ...tokens, source: 'provider' },
    })]])
    const stored = fixture.native.prepare('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get(reference.id)
    expect(JSON.parse(stored.snapshotJson).attempts).toMatchObject([{ attemptId, settled: false }])
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
    const runtime = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await runtime.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ providerId: req.provider.id, attemptIdentity: attemptId,
      requestedModel: req.model, status: 'failed', statusCode: 200, errorCode: 'budget_settlement_failed',
      measurementSource: 'provider', reportedExecution, tokens, firstTokenMs: expect.any(Number) }])
    expect(detail?.requests).toMatchObject([{ providerId: req.provider.id, status: 'failed', reportedExecution,
      attemptCount: 1, summary: { ...tokens, tokenSampleCount: 1 } }])

    fixture.hooks.beforeSql = undefined
    const reopened = createSqliteRunBudgetStore(fixture.provider)
    await reopened.reserve(reference.id, { runId: reference.id, attemptId: 'next-http-attempt', ...nextEstimate }, Date.now())
    const recovered = (await reopened.get(reference.id))!
    expect(recovered.attempts.map(attempt => attempt.attemptId)).toEqual([attemptId, 'next-http-attempt'])
    expect(runBudgetTotals(recovered, Date.now())).toMatchObject({ actualTokens: 18, reservedTokens: 300, modelRequests: 2 })
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).not.toHaveBeenCalled()
  } finally {
    await fixture.close()
  }
})

it.each([
  { contextWindow: 6_000, canRecover: true },
  { contextWindow: 1_000, canRecover: false },
])('uses a reported $contextWindow-token window to decide whether to dispatch and record a recovery attempt', async ({ contextWindow, canRecover }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, wire, fallbackWire, targets, input, catalog } = await prepareStoreExecution(fixture, 'group')
    const { onChunk, onDone, onError } = input
    const reference = { kind: 'request' as const, id: 'context-overflow-receipt' }
    const { asAssistantRunId, asContextSnapshotId, CHAT_REQUEST_SCHEMA } = require('@/core') as typeof import('@/core')
    const { buildAssistantContextPlanReceipt, createAssistantRuntime, createSqliteAssistantRunPersistence } =
      require('@/modules/assistant-runtime') as typeof import('@/modules/assistant-runtime')
    const conversationId = 'context-overflow-chat'
    const runId = asAssistantRunId('context-overflow-run')
    const systemPrompt = 'Preserve these instructions exactly.'
    const messages = [
      ...Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const,
        content: `Archived note ${index}: ${'detail from the previous project phase. '.repeat(110)}` })),
      ...Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? 'user' as const : 'assistant' as const,
        content: `Recent message ${index}: ${'retain this recent project context. '.repeat(20)}` })),
    ]
    const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
    const tokens = { inputTokens: 1_480, outputTokens: 5, totalTokens: 1_485 }
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'context_length_exceeded',
      message: `The maximum context length is ${contextWindow} tokens.` } }), { status: 400 }))
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ model: reportedExecution.model,
      choices: [{ message: { content: 'Recovered answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: tokens.inputTokens, completion_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens },
    }), { status: 200 }))

    const persistence = createSqliteAssistantRunPersistence(fixture.provider)
    const runtime = createAssistantRuntime({ clock: { now: Date.now }, ids: { next: () => 'context-overflow-fixture' },
      persistence, providerGateway: fixture.providers.createProviderGateway([]) })
    const contextReceipt = buildAssistantContextPlanReceipt({ conversationId, providerId: req.provider.id, model: req.model,
      activePrompt: { estimatedInputTokens: 4_000, budgetTokens: 5_000, fixedTokens: 100, messageTokens: 4_000 },
      plan: { manifest: { budget: { modelContextWindow: 6_000, activeContextTokens: 4_100, includedFragmentTokens: 4_100 } } } })
    const run = await runtime.executeActivity({ kind: 'chat', runId, conversationId, providerId: req.provider.id, model: req.model,
      context: { schema: 'islemind.context-snapshot.v1', id: asContextSnapshotId('context-overflow-history'), createdAt: Date.now(),
        conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] },
      request: { schema: CHAT_REQUEST_SCHEMA, conversationId, providerId: req.provider.id, model: req.model, systemPrompt,
        maxTokens: req.maxTokens, generationParameterSources: { maxTokens: 'explicit' },
        messages: messages.map(({ role, content }, index) => ({ role, text: content, id: `message-${index}` })) },
      contextReceipt,
      executor: { async execute({ recordProviderExecutionTarget }) {
        const handle = await fixture.streamRuntime.streamProviderChat({ ...req, conversationId, messages, systemPrompt, stream: false,
          settings: { ...req.settings, modelContextCompressionEnabled: true },
          usageContext: { source: 'chat', runId, execution: { schema: 'islemind.request-execution.v1',
            logicalRequestId: reference.id, requestStartedAt: Date.now() } },
          async onExecutionTarget(target) {
            await recordProviderExecutionTarget!(target)
            await req.onExecutionTarget?.(target)
          },
        }, onChunk, onDone, onError)
        await handle.done
        return canRecover ? { outputText: 'Recovered answer' } : { outcome: 'failed' }
      } },
    })
    expect(run.ok).toBe(canRecover)
    const routes = (await persistence.list(runId)).filter(entry => entry.type === 'provider.route-selected')
    expect(routes.map(entry => entry.data?.attemptId)).toEqual(targets.map(target => target.attemptId))

    const withoutEvidence = ({ modelDeploymentObservations: _observations, ...provider }: typeof catalog[number]) =>
      fixture.providers.withoutProviderCredentialHealth(provider)
    const savedProvider = fixture.useSettingsStore.getState().providers[0]
    expect(savedProvider.modelDeploymentObservations?.models[req.model]).toMatchObject([{ contextWindow, credentialGroupId: 'default' }])
    expect(withoutEvidence(savedProvider)).toEqual(withoutEvidence(catalog[0]))
    if (canRecover) expect(onError).not.toHaveBeenCalled()
    expect(wire).toHaveBeenCalledTimes(canRecover ? 2 : 1)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(targets).toHaveLength(canRecover ? 2 : 1)
    const [first, second] = wire.mock.calls.map(([, request]) => JSON.parse(request.body))
    const retained = [first.messages[0], ...first.messages.slice(-8)]
    const checkAt = (body: Record<string, unknown>, contextWindow: number) =>
      fixture.providers.checkProviderContextCapacity({ body, contextWindow })
    // The initial wire packet needs a repair even with the larger report, and
    // the immutable tail alone cannot fit the smaller reported window.
    expect(first.messages[0]).toMatchObject({ content: systemPrompt })
    expect(first.messages.slice(-8)).toEqual(messages.slice(-8))
    expect(() => checkAt(first, 6_000)).toThrow('context_capacity')
    expect(checkAt({ ...first, messages: retained }, 6_000).limit).toBe(5_100)
    expect(() => checkAt({ ...first, messages: retained }, 1_000)).toThrow('context_capacity')
    if (canRecover) {
      expect({ ...second, messages: first.messages }).toEqual(first)
      expect([second.messages[0], ...second.messages.slice(-8)]).toEqual(retained)
      expect(second.messages.length).toBeLessThan(first.messages.length)
      expect(checkAt(second, 6_000).limit).toBe(5_100)
      expect(() => checkAt(second, 1_000)).toThrow('context_capacity')
      expect(onDone).toHaveBeenCalledTimes(1)
      expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Recovered answer', reportedExecution, usage: { ...tokens, source: 'provider' } }))
      expect(targets[0].attemptId).not.toBe(targets[1].attemptId)
    } else {
      expect(onChunk).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'context_capacity' }))
    }

    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const snapshot = await usage.loadUsageStatistics()
    expect(snapshot.requests.total).toBe(1)
    const [request] = snapshot.requests.requests
    expect(request).toMatchObject({ reference, status: canRecover ? 'success' : 'failed',
      attemptCount: canRecover ? 2 : 1, retryCount: canRecover ? 1 : 0, failoverCount: 0,
      summary: { tokenSampleCount: canRecover ? 1 : 0, ...(canRecover ? tokens : {}) } })
    expect(request.reportedExecution).toEqual(canRecover ? reportedExecution : undefined)
    const detail = await usage.loadUsageExecutionDetail(request.reference)
    expect(detail?.attempts).toMatchObject([
      { status: 'failed', statusCode: 400, errorCode: 'http_400', attemptReason: 'initial', attemptIdentity: targets[0].attemptId,
        providerId: req.provider.id, credentialGroupId: 'default', requestedModel: req.model, upstreamModel: req.model,
        execution: { logicalRequestId: reference.id }, measurementSource: 'unavailable' },
      ...(canRecover ? [{ status: 'success', statusCode: 200, attemptReason: 'rectification', attemptIdentity: targets[1].attemptId,
        providerId: req.provider.id, credentialGroupId: 'default', requestedModel: req.model, upstreamModel: req.model,
        execution: { logicalRequestId: reference.id }, measurementSource: 'provider', tokens, reportedExecution }] : []),
    ])
    expect(detail?.attempts[0].tokens).toEqual({})
    expect(detail?.attempts[0].reportedExecution).toBeUndefined()
    const { loadContextCapacity } = require('./contextCapacityRuntime') as typeof import('./contextCapacityRuntime')
    const capacity = await loadContextCapacity(conversationId)
    expect(capacity).toMatchObject({ kind: 'ready', view: { runId, model: req.model, usedTokens: 4_100 } })
    expect(capacity).not.toHaveProperty('reportedInput')
    const usageAttempts = (await usage.loadAssistantRunUsageAttempts(runId, req.provider.id)).records
    expect(usageAttempts.map(attempt => [attempt.conversationId, attempt.attemptReason, attempt.tokens.inputTokens])).toEqual([
      [conversationId, 'initial', undefined], ...(canRecover ? [[conversationId, 'rectification', tokens.inputTokens]] : []),
    ])
  } finally {
    await fixture.close()
  }
})

it.each(['same-provider group', 'same-provider group with long IDs', 'another provider primary'] as const)('dispatches and records the admitted credential for an unconstrained %s fallback', async route => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const model = 'gpt-4o'
    const initialId = 'fixture-a'
    const sameProvider = route !== 'another provider primary'
    const fallbackId = sameProvider ? initialId : 'fixture-b'
    const prefix = route === 'same-provider group with long IDs' ? 'group-'.repeat(20) : ''
    const initialGroup = `${prefix}default`
    const backupGroup = `${prefix}backup`
    const group = (id: string) => ({ id, label: id, enabled: true, apiKey: '', availableModels: [model] })
    const store = fixture.useSettingsStore.getState()
    const configured = (id: string) => ({ id, name: id, type: 'openai' as const, enabled: true,
      baseUrl: `https://${id}.example.invalid/v1`, apiKey: '', models: [model], lastModelSyncStatus: 'ok' as const })
    await store.addProvider({ ...configured(initialId), credentialGroups: [group(initialGroup), ...(sameProvider ? [group(backupGroup)] : [])],
      credentialSelection: { strategy: 'balanced', preferredGroupId: initialGroup } })
    await store.setProviderCredentialGroupKey(initialId, initialGroup, 'synthetic-initial')
    if (sameProvider) await store.setProviderCredentialGroupKey(initialId, backupGroup, 'synthetic-fallback')
    else {
      await store.addProvider(configured(fallbackId))
      await store.setProviderApiKey(fallbackId, 'synthetic-fallback')
    }
    const provider = (await store.hydrateProviderKey(initialId))!
    const fallback = sameProvider ? provider : (await store.hydrateProviderKey(fallbackId))!
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({
      model: 'actual-backup-model', choices: [{ message: { content: 'Fallback answer' } }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    })))
    const targets: ProviderExecutionTarget[] = []
    const onDone = jest.fn()
    const onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({
      provider, model, messages: [{ role: 'user', content: 'Offline fallback request' }], stream: sameProvider,
      fallbackProviders: sameProvider ? [provider] : [provider, fallback], allowFallback: true,
      failoverPolicy: { mode: sameProvider ? 'same-provider' : 'capability-equivalent' },
      settings: { ...store.settings, upstreamMaxRetries: 0 },
      maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
      onExecutionTarget: async target => { targets.push(target) },
    }, jest.fn(), onDone, onError)
    await handle.done

    expect(onError).not.toHaveBeenCalled()
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
    expect(new Headers(fixture.effects.streamWire.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer synthetic-initial')
    expect(new Headers(fixture.effects.fallbackWire.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer synthetic-fallback')
    expect(targets.map(target => target.credentialSource)).toEqual([
      { kind: 'group', groupId: initialGroup }, sameProvider ? { kind: 'group', groupId: backupGroup } : { kind: 'primary' },
    ])
    const fallbackGroup = sameProvider ? backupGroup : undefined
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone.mock.calls[0][0]).toMatchObject({ text: 'Fallback answer' })
    expect(onDone.mock.calls[0][0].credentialGroupId).toBe(fallbackGroup)
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const { requests, summary } = await usage.loadUsageStatistics()
    expect(requests.total).toBe(1)
    expect(requests.requests[0]).toMatchObject({ failoverCount: 1, reportedExecution: { model: 'actual-backup-model', source: 'response.model' } })
    const expectedUsage = { requestCount: 2, successCount: 1, failoverCount: 1, totalTokens: 10 }
    expect(summary).toMatchObject(expectedUsage)
    const detail = await usage.loadUsageExecutionDetail(requests.requests[0].reference)
    expect(detail?.summary).toMatchObject(expectedUsage)
    expect(detail?.attempts.map(attempt => [attempt.providerId, attempt.credentialGroupId, attempt.attemptIdentity, attempt.status])).toEqual([
      [initialId, initialGroup, targets[0].attemptId, 'limited'], [fallbackId, fallbackGroup, targets[1].attemptId, 'success'],
    ])
  } finally {
    await fixture.close()
  }
})

it.each([429, 503])('bypasses an early retry and preserves separate HTTP %s Retry-After deadlines on fallback', async status => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const primary = 'provider-a'
  const backup = 'provider-b'
  const startedAt = Math.floor(Date.now() / 1000) * 1000
  jest.useFakeTimers({ now: startedAt })
  try {
    const { model, settings, signal, selection } = await prepareSameModelFallback(fixture, primary, backup)
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('primary unavailable', {
      status, headers: { 'Retry-After': '120' },
    })).mockResolvedValueOnce(new Response('unexpected replay', { status: 503 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(new Response('fallback unavailable', {
      status, headers: { 'Retry-After': new Date(startedAt + 180_000).toUTCString() },
    }))
    const onDone = jest.fn()
    const onError = jest.fn()
    const outcome = fixture.streamRuntime.streamProviderChat({ provider: selection.provider, model, signal,
      settings: { ...settings, upstreamMaxRetries: 1 }, stream: true, executionConstraint: selection.constraint, allowFallback: true,
      messages: [{ role: 'user', content: 'Offline Retry-After fixture' }], maxTokens: 100,
      generationParameterSources: { maxTokens: 'explicit' },
    }, jest.fn(), onDone, onError).then(handle => handle.done)
    await jest.advanceTimersByTimeAsync(0)
    const backupDispatchesBeforeInlineDelay = fixture.effects.fallbackWire.mock.calls.length
    await jest.advanceTimersByTimeAsync(30_000)
    await outcome

    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: status === 429 ? 'rate_limited' : 'upstream_error' }))
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
    expect(backupDispatchesBeforeInlineDelay).toBe(1)
    expect(new Headers(fixture.effects.streamWire.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer synthetic-provider-a')
    expect(new Headers(fixture.effects.fallbackWire.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer synthetic-provider-b')
    const { records } = await fixture.healthRepository.load()
    expect(records).toHaveLength(2)
    for (const [providerId, cooldownUntilMs] of [[primary, startedAt + 120_000], [backup, startedAt + 180_000]] as const) {
      expect(records.find(record => record.providerId === providerId)).toMatchObject({
        ...(status === 429 ? { credentialGroupId: 'default' } : { credentialGroupId: undefined, connectionRetryAfter: true }),
        status: 'cooldown', failures: 1, cooldownUntilMs,
      })
    }
    const admit = (providerId: string) => fixture.resolution.resolvePreferred({ preferred: { providerId, model },
      providers: fixture.useSettingsStore.getState().providers, settings, signal, allowFallback: false })
    jest.setSystemTime(startedAt + 120_000)
    expect(await admit(primary)).toMatchObject({ kind: 'ready' })
    expect(await admit(backup)).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    jest.setSystemTime(startedAt + 180_000)
    expect(await admit(backup)).toMatchObject({ kind: 'ready' })
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
  } finally {
    jest.useRealTimers()
    await fixture.close()
  }
})

it.each([429, 503, undefined])('keeps the received HTTP status %s and cooldown when stopping and the budget receipt fails', async status => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const receiptError = new Error('Failed to write stopped attempt receipt')
  const stop = new Error('Stopped after the upstream responded')
  try {
    const primary = 'provider-z', backup = 'provider-a'
    const reference = { kind: 'request' as const, id: 'stopped-retry-after-receipt' }
    const { model, settings, controller, selection } = await prepareSameModelFallback(fixture, primary, backup)
    const targets: ProviderExecutionTarget[] = []
    const attemptedReceipt = jest.fn()
    await fixture.assistantRunBudgetStore.create(reference.id)
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?' || values[1] !== reference.id) return
      const attempt = JSON.parse(String(values[0])).attempts[0]
      if (!attempt?.settled) return
      attemptedReceipt(attempt)
      throw receiptError
    }
    fixture.effects.streamWire.mockImplementationOnce(async () => {
      controller.abort(stop)
      if (status === undefined) throw new TypeError('fixture: no response headers')
      return new Response('temporarily unavailable', { status, headers: { 'Retry-After': '120' } })
    })
    const onChunk = jest.fn(), onDone = jest.fn(), onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({ provider: selection.provider, model,
      settings, signal: controller.signal, stream: true, executionConstraint: selection.constraint, allowFallback: true,
      messages: [{ role: 'user', content: 'Offline stopped Retry-After fixture' }], maxTokens: 100,
      generationParameterSources: { maxTokens: 'explicit' },
      usageContext: { source: 'chat', execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id, requestStartedAt: now } },
      async onExecutionTarget(target) {
        targets.push(target)
        await fixture.assistantRunBudgetStore.reserve(reference.id, { runId: reference.id, attemptId: target.attemptId,
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, now)
      },
    }, onChunk, onDone, onError)
    await handle.done

    expect(handle.controller.signal.reason).toBe(stop)
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    expect(targets.map(target => target.providerId)).toEqual([primary])
    expect(attemptedReceipt.mock.calls).toEqual([[expect.objectContaining({ attemptId: targets[0].attemptId, settled: true })]])
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()

    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ providerId: primary, attemptIdentity: targets[0].attemptId, credentialGroupId: 'default',
      status: 'failed', errorCode: 'budget_settlement_failed', ...(status === undefined ? {} : { statusCode: status }),
      measurementSource: 'unavailable', tokens: {},
    }])
    expect(detail?.requests).toMatchObject([{ attemptCount: 1, failoverCount: 0, summary: { tokenSampleCount: 0 } }])
    const health = await fixture.healthRepository.load()
    const admit = (providerId: string) => fixture.resolution.resolvePreferred({ preferred: { providerId, model },
      providers: fixture.useSettingsStore.getState().providers, settings, signal: new AbortController().signal, allowFallback: false })
    if (status === undefined) {
      expect(detail?.attempts[0]).not.toHaveProperty('statusCode')
      expect(health.records).toEqual([])
    } else {
      const deadline = now + 120_000
      expect(health.records).toEqual([expect.objectContaining({ providerId: primary, model,
        failures: 1, cooldownUntilMs: deadline, ...(status === 429
          ? { credentialGroupId: 'default', credentialRetryAfterUntilMs: deadline }
          : { connectionRetryAfter: true, credentialGroupId: undefined }),
      })])
      clock.mockReturnValue(deadline - 1)
      expect(await admit(primary)).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
      clock.mockReturnValue(deadline)
    }
    expect(await admit(backup)).toMatchObject({ kind: 'ready' })
    expect(await admit(primary)).toMatchObject({ kind: 'ready' })
  } finally {
    clock.mockRestore()
    await fixture.close()
  }
})

it('stops a same-model backup HTTP 200 while its body is pending', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const primary = 'provider-z'
    const backup = 'provider-a'
    const backupGroup = 'backup-key'
    const { model, settings, signal, controller, selection } = await prepareSameModelFallback(fixture, primary, backup, 'fallback', backupGroup)
    const readStarted = deferred<void>()
    const text = deferred<string>()
    const response = new Response(null, { status: 200 })
    jest.spyOn(response, 'text').mockImplementation(() => { readStarted.resolve(); return text.promise })
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(response)
    const targets: ProviderExecutionTarget[] = []
    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const outcome = fixture.streamRuntime.streamProviderChat({ provider: selection.provider, model, requestedModel: model, settings, signal,
      stream: true, executionConstraint: selection.constraint, allowFallback: true,
      messages: [{ role: 'user', content: 'Offline backup body fixture' }], maxTokens: 100,
      generationParameterSources: { maxTokens: 'explicit' }, onExecutionTarget: async target => { targets.push(target) },
    }, onChunk, onDone, onError).then(handle => handle.done)
    try {
      await Promise.race([readStarted.promise, outcome.then(() => { throw new Error('Backup body read was not started') })])
      controller.abort()
      expect(await Promise.race([outcome.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))])).toBe(true)
    } finally {
      controller.abort()
      text.resolve(JSON.stringify({ model: 'late-reported-model', choices: [{ message: { content: 'Late backup reply' } }],
        usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 } }))
      await Promise.allSettled([outcome])
    }

    await outcome
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
    expect(targets.map(target => target.providerId)).toEqual([primary, backup])
    expect(fixture.effects.usage.mock.calls).toEqual([
      [expect.objectContaining({ attemptIdentity: targets[0].attemptId, status: 'limited', statusCode: 429, attemptReason: 'initial' })],
      [expect.objectContaining({ attemptIdentity: targets[1].attemptId, status: 'cancelled', errorCode: 'cancelled', statusCode: 200,
        attemptReason: 'fallback', credentialGroupId: backupGroup, isStreaming: false })],
    ])
    expect(fixture.effects.usage.mock.lastCall?.[0]).not.toHaveProperty('usage')
    expect(fixture.effects.usage.mock.lastCall?.[0]).not.toHaveProperty('reportedExecution')
    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect((await fixture.healthRepository.load()).records.map(record => record.providerId)).toEqual([primary])
  } finally {
    await fixture.close()
  }
})

it.each([
  { scenario: 'stops before a 503 error body is available', status: 503, stop: true },
  { scenario: 'ignores late body-specific errors after stop', status: 400, stop: true },
  { scenario: 'classifies body-specific errors without stop', status: 400, stop: false },
])('fallback without Retry-After $scenario', async ({ status, stop }) => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const primary = 'provider-z'
    const backup = 'provider-a'
    const backupGroup = 'backup-key'
    const { model, settings, signal, controller, selection } = await prepareSameModelFallback(fixture, primary, backup, 'fallback', backupGroup)
    const readStarted = deferred<void>()
    const text = deferred<string>()
    const errorText = status === 400 ? JSON.stringify({ error: { message: 'Invalid parameter: max_tokens must be <= 50' } })
      : 'service unavailable'
    const response = new Response(null, { status })
    jest.spyOn(response, 'text').mockImplementation(() => {
      readStarted.resolve()
      return text.promise
    })
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(response)
    const targets: ProviderExecutionTarget[] = []
    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const outcome = fixture.streamRuntime.streamProviderChat({ provider: selection.provider, model, requestedModel: model, settings, signal,
      stream: true, executionConstraint: selection.constraint, allowFallback: true,
      messages: [{ role: 'user', content: 'Offline fallback error fixture' }], maxTokens: 100,
      generationParameterSources: { maxTokens: 'explicit' }, onExecutionTarget: async target => { targets.push(target) },
    }, onChunk, onDone, onError).then(handle => handle.done)
    try {
      await Promise.race([readStarted.promise, outcome.then(() => {
        const error = onError.mock.calls[0]?.[0]
        throw error?.cause ?? error ?? new Error('Request completed without reading the backup error body')
      })])
      if (stop) {
        controller.abort()
        expect(await Promise.race([outcome.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))])).toBe(true)
      }
    } finally {
      if (stop) controller.abort()
      text.resolve(errorText)
      await Promise.allSettled([outcome])
    }

    await outcome
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
    expect(targets.map(target => target.providerId)).toEqual([primary, backup])
    expect(fixture.effects.usage.mock.calls).toEqual([
      [expect.objectContaining({ attemptIdentity: targets[0].attemptId, status: 'limited', statusCode: 429, attemptReason: 'initial' })],
      [expect.objectContaining({ attemptIdentity: targets[1].attemptId, status: 'failed', statusCode: status,
        attemptReason: 'fallback', credentialGroupId: backupGroup })],
    ])
    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(stop ? 0 : 1)
    const backupState = fixture.useSettingsStore.getState().providers.find(provider => provider.id === backup)
    if (stop) {
      expect((await fixture.healthRepository.load()).records.map(record => record.providerId)).toEqual([primary])
      expect(backupState?.modelDeploymentObservations).toBeUndefined()
    } else {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'max_tokens_exceeded', credentialGroupId: backupGroup }))
      expect(backupState?.modelDeploymentObservations?.models[model]).toMatchObject([{ maxOutputTokens: 50, credentialGroupId: backupGroup }])
    }
  } finally {
    await fixture.close()
  }
})

it.each([
  { scenario: 'expires while the body is pending', stop: false },
  { scenario: 'survives stopping during the body read', stop: true },
])('fallback 503 HTTP-date Retry-After $scenario', async ({ stop }) => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const startedAt = Math.floor(Date.now() / 1000) * 1000
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt)
  try {
    const primary = 'provider-z'
    const backup = 'provider-a'
    const { model, settings, signal, controller, selection } = await prepareSameModelFallback(fixture, primary, backup, 'fallback', 'backup-key')
    const deadline = startedAt + 120_000
    const readStarted = deferred<void>()
    const text = deferred<string>()
    const response = new Response('service unavailable', {
      status: 503, headers: { 'Retry-After': new Date(deadline).toUTCString() },
    })
    jest.spyOn(response, 'text').mockImplementation(() => {
      readStarted.resolve()
      return text.promise
    })
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(response)
    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const outcome = fixture.streamRuntime.streamProviderChat({ provider: selection.provider, model, requestedModel: model, settings, signal,
      stream: true, executionConstraint: selection.constraint, allowFallback: true,
      messages: [{ role: 'user', content: 'Offline backup maintenance fixture' }], maxTokens: 100,
      generationParameterSources: { maxTokens: 'explicit' },
    }, onChunk, onDone, onError).then(handle => handle.done)
    try {
      await Promise.race([readStarted.promise, outcome.then(() => {
        const error = onError.mock.calls[0]?.[0]
        throw error?.cause ?? error ?? new Error('Request completed without reading the backup error body')
      })])
      expect((await fixture.healthRepository.load()).records).toContainEqual(expect.objectContaining({
        providerId: backup, model, connectionRetryAfter: true, cooldownUntilMs: deadline, failures: 0,
      }))
      const admit = (providerId: string) => fixture.resolution.resolvePreferred({ preferred: { providerId, model },
        providers: fixture.useSettingsStore.getState().providers, settings, signal: new AbortController().signal, allowFallback: false })
      const ready = { kind: 'ready' }
      const blocked = { kind: 'blocked', reason: 'provider_cooldown' }
      clock.mockReturnValue(deadline - 1)
      expect(await admit(primary)).toMatchObject(ready)
      expect(await admit(backup)).toMatchObject(blocked)
      if (stop) {
        controller.abort()
        expect(await Promise.race([outcome.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))])).toBe(true)
      } else {
        clock.mockReturnValue(deadline)
        expect(await admit(backup)).toMatchObject(ready)
      }

      text.resolve('service unavailable')
      await outcome
      expect(await admit(backup)).toMatchObject(stop ? blocked : ready)
      clock.mockReturnValue(deadline)
      expect(await admit(backup)).toMatchObject(ready)
      const { records } = await fixture.healthRepository.load()
      expect(records).toHaveLength(2)
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ providerId: primary, model, credentialGroupId: 'default', failures: 1 }),
        expect.objectContaining({ providerId: backup, model, connectionRetryAfter: true, credentialGroupId: undefined,
          cooldownUntilMs: deadline, failures: 1 }),
      ]))
      expect(fixture.effects.usage.mock.calls).toEqual([
        [expect.objectContaining({ provider: expect.objectContaining({ id: primary }), credentialGroupId: 'default',
          status: 'limited', statusCode: 429, attemptReason: 'initial' })],
        [expect.objectContaining({ provider: expect.objectContaining({ id: backup }), originalProviderId: primary,
          credentialGroupId: 'backup-key', status: 'failed', statusCode: 503, attemptReason: 'fallback', isStreaming: false })],
      ])
      expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
      expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
      expect(onChunk).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledTimes(stop ? 0 : 1)
    } finally {
      controller.abort()
      text.resolve('service unavailable')
      await Promise.allSettled([outcome])
    }
  } finally {
    clock.mockRestore()
    await fixture.close()
  }
})

it.each([{ echoModel: false }, { echoModel: true }])('attributes a same-model fallback to the actual provider and attempt (echo: $echoModel)', async ({ echoModel }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { model, settings, signal, selection } = await prepareSameModelFallback(fixture, 'provider-a', 'provider-b')

    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const reportedExecution = { model: echoModel ? 'synthetic-provider-b' : 'gpt-4o-2024-11-20', source: 'response.model' }
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({
      model: reportedExecution.model,
      choices: [{ message: { content: 'Answer from B' } }],
      usage: { prompt_tokens: 13, completion_tokens: 5, total_tokens: 18 },
    }), { status: 200 }))
    const targets: ProviderExecutionTarget[] = []
    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const dispatchNotice = jest.fn(() => [fixture.effects.streamWire.mock.calls.length, fixture.effects.fallbackWire.mock.calls.length])
    const handle = await fixture.streamRuntime.streamProviderChat({
      provider: selection.provider, model, requestedModel: model, settings, signal, stream: true,
      messages: [{ role: 'user', content: 'Offline usage attribution fixture' }],
      maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
      executionConstraint: selection.constraint, allowFallback: true,
      onRequestDispatched: dispatchNotice,
      conversationId: 'same-model-conversation', onExecutionTarget: async target => { targets.push(target) },
    }, onChunk, onDone, onError)
    await handle.done

    expect(onError).not.toHaveBeenCalled()
    expect(onChunk.mock.calls).toEqual([['Answer from B']])
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Answer from B', usage: expect.objectContaining(tokens) }))
    expect(onDone.mock.lastCall?.[0].reportedExecution).toEqual(echoModel ? undefined : reportedExecution)
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
    expect(dispatchNotice.mock.results).toEqual([
      { type: 'return', value: [1, 0] }, { type: 'return', value: [1, 1] },
    ])
    for (const [id, wire] of [['provider-a', fixture.effects.streamWire], ['provider-b', fixture.effects.fallbackWire]] as const) {
      const [url, request] = wire.mock.calls[0]
      expect(new URL(url).hostname).toBe(`${id}.example.invalid`)
      expect(new Headers(request.headers).get('Authorization')).toBe(`Bearer synthetic-${id}`)
      expect(JSON.parse(request.body).model).toBe(model)
    }
    expect(targets).toMatchObject(['provider-a', 'provider-b'].map(providerId => ({
      providerId, model, credentialSource: { kind: 'group', groupId: 'default' }, attemptId: expect.any(String),
    })))
    expect(targets[0].attemptId).not.toBe(targets[1].attemptId)

    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const snapshot = await usage.loadUsageStatistics()
    expect(snapshot.providers.find(provider => provider.key === 'provider-a')).toMatchObject({ tokenSampleCount: 0 })
    expect(snapshot.providers.find(provider => provider.key === 'provider-b')).toMatchObject({ ...tokens, tokenSampleCount: 1 })
    expect(snapshot.requests.total).toBe(1)
    const [request] = snapshot.requests.requests
    expect(request).toMatchObject({ reference: { kind: 'request' }, originalProviderId: 'provider-a', originalModel: model,
      providerId: 'provider-b', requestedModel: model, status: 'success', attemptCount: 2, retryCount: 0, failoverCount: 1,
      summary: { ...tokens, tokenSampleCount: 1 } })
    expect(request.reportedExecution).toEqual(echoModel ? undefined : reportedExecution)
    const detail = await usage.loadUsageExecutionDetail(request.reference)
    expect(detail?.attempts).toMatchObject([
      { providerId: 'provider-a', originalProviderId: 'provider-a', upstreamModel: model, credentialGroupId: 'default',
        status: 'limited', statusCode: 429, attemptReason: 'initial', failoverCount: 0, attemptIdentity: targets[0].attemptId,
        execution: { logicalRequestId: request.reference.id }, measurementSource: 'unavailable' },
      { providerId: 'provider-b', actualProviderId: 'provider-b', originalProviderId: 'provider-a',
        upstreamModel: model, credentialGroupId: 'default',
        status: 'success', attemptReason: 'fallback', failoverCount: 1, attemptIdentity: targets[1].attemptId,
        execution: { logicalRequestId: request.reference.id }, measurementSource: 'provider', tokens },
    ])
    expect(detail?.attempts[0].tokens).toEqual({})
    expect(detail?.attempts[1].reportedExecution).toEqual(echoModel ? undefined : reportedExecution)
  } finally {
    await fixture.close()
  }
})

it.each([
  { status: 503, message: 'service unavailable' },
  { status: 400, message: 'Invalid parameter: max_tokens must be <= 50' },
  { status: 400, message: 'The maximum context length is 6000 tokens. max_tokens must be <= 50' },
])('keeps a failed backup last at the same timestamp ($message)', async ({ status, message }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const now = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  try {
    const primary = 'provider-z'
    const backup = 'provider-a'
    const backupGroup = 'backup-key'
    const hasOutputLimit = status === 400
    const { model, settings, signal, selection } = await prepareSameModelFallback(fixture, primary, backup, 'fallback', backupGroup)
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message } }), { status }))
    const targets: ProviderExecutionTarget[] = []
    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const onExecutionFailure = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({
      provider: selection.provider, model, requestedModel: model, settings, signal, stream: true,
      messages: [{ role: 'user', content: 'Offline failed fallback fixture' }],
      maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
      executionConstraint: selection.constraint, allowFallback: true,
      onExecutionFailure,
      conversationId: 'failed-fallback-conversation', onExecutionTarget: async target => { targets.push(target) },
    }, onChunk, onDone, onError)
    await handle.done

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(targets.map(target => [target.providerId, target.credentialSource])).toEqual([
      [primary, { kind: 'group', groupId: 'default' }], [backup, { kind: 'group', groupId: backupGroup }],
    ])
    expect(targets[0].attemptId).not.toBe(targets[1].attemptId)
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(1)
    for (const [id, wire] of [[primary, fixture.effects.streamWire], [backup, fixture.effects.fallbackWire]] as const) {
      const [url, request] = wire.mock.calls[0]
      expect(new URL(url).hostname).toBe(`${id}.example.invalid`)
      expect(new Headers(request.headers).get('Authorization')).toBe(`Bearer synthetic-${id}`)
      expect(JSON.parse(request.body)).toMatchObject({ model, max_tokens: 100 })
    }

    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const snapshot = await usage.loadUsageStatistics()
    expect(snapshot.requests.total).toBe(1)
    const [request] = snapshot.requests.requests
    const detail = await usage.loadUsageExecutionDetail(request.reference)
    const expectedRequest = { originalProviderId: primary, originalModel: model, providerId: backup,
      requestedModel: model, status: 'failed', attemptCount: 2, retryCount: 0, failoverCount: 1,
      summary: { tokenSampleCount: 0, unknownCostCount: 2 } }
    expect({ request, requestOutcomes: snapshot.requestOutcomes, detail }).toMatchObject({
      request: expectedRequest,
      requestOutcomes: { requestCount: 1, failedCount: 1, limitedCount: 0 },
      detail: { requests: [expectedRequest], attempts: [
        { providerId: primary, originalProviderId: primary, actualProviderId: primary,
          upstreamModel: model, credentialGroupId: 'default', status: 'limited', statusCode: 429,
          attemptReason: 'initial', attemptIdentity: targets[0].attemptId,
          occurredAt: now, completedAt: now, measurementSource: 'unavailable' },
        { providerId: backup, originalProviderId: primary, actualProviderId: backup,
          upstreamModel: model, credentialGroupId: backupGroup, status: 'failed', statusCode: status,
          attemptReason: 'fallback', attemptIdentity: targets[1].attemptId,
          occurredAt: now, completedAt: now, measurementSource: 'unavailable' },
      ] },
    })
    expect(detail?.attempts.map(attempt => attempt.tokens)).toEqual([{}, {}])
    expect(detail?.attempts.map(attempt => attempt.reportedExecution)).toEqual([undefined, undefined])
    expect(request.reportedExecution).toBeUndefined()
    expect(detail?.summary.totalTokens).toBeUndefined()
    expect(detail?.summary.totalCostNanodollars).toBeUndefined()
    if (hasOutputLimit) {
      const saved = fixture.useSettingsStore.getState().providers
      expect(saved.find(provider => provider.id === primary)?.modelDeploymentObservations).toBeUndefined()
      expect(saved.find(provider => provider.id === backup)?.modelDeploymentObservations?.models[model]).toMatchObject([{
        maxOutputTokens: 50, credentialGroupId: backupGroup,
      }])
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'max_tokens_exceeded', credentialGroupId: backupGroup }))
      expect(onExecutionFailure).toHaveBeenLastCalledWith('max_tokens_exceeded')
    } else {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'rate_limited', credentialGroupId: 'default' }))
    }
  } finally {
    clock.mockRestore()
    await fixture.close()
  }
})

it.each([
  { scenario: 'initial HTTP 429', path: 'initial', statusCode: 429 },
  { scenario: 'fallback HTTP 503', path: 'fallback', statusCode: 503 },
  { scenario: 'fallback transport rejection', path: 'fallback', statusCode: undefined },
  { scenario: 'fallback HTTP 200 with an over-limit body', path: 'fallback', statusCode: 200 },
] as const)('retains the $scenario attempt when its budget receipt fails', async ({ path, statusCode }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const receiptError = new Error('Failed budget settlement for a rejected HTTP request')
  try {
    const primary = 'provider-z', backup = 'provider-a', backupGroup = 'backup-key'
    const { model, settings, signal, selection } = await prepareSameModelFallback(fixture, primary, backup, 'fallback', backupGroup)
    const reference = { kind: 'request' as const, id: 'rejected-receipt-failure' }
    const backupDispatched = path === 'fallback'
    const rejectedIndex = backupDispatched ? 1 : 0
    const attemptedReceipt = jest.fn()
    const targets: ProviderExecutionTarget[] = []
    await fixture.assistantRunBudgetStore.create(reference.id)
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?' || values[1] !== reference.id) return
      const attempt = JSON.parse(String(values[0])).attempts[rejectedIndex]
      if (!attempt?.settled) return
      attemptedReceipt(attempt)
      throw receiptError
    }
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    if (statusCode === undefined) {
      fixture.effects.fallbackWire.mockRejectedValueOnce(new TypeError('fixture: transport could not read response headers'))
    } else if (statusCode === 200) {
      fixture.effects.fallbackWire.mockResolvedValueOnce(new Response(null, { status: 200, headers: { 'Content-Length': '20000000' } }))
    } else {
      fixture.effects.fallbackWire.mockResolvedValueOnce(new Response('service unavailable', { status: 503, headers: { 'Retry-After': '120' } }))
    }
    const onChunk = jest.fn(), onDone = jest.fn(), onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({
      provider: selection.provider, model, requestedModel: model, settings, signal, executionConstraint: selection.constraint,
      allowFallback: true, stream: true, messages: [{ role: 'user', content: 'Rejected HTTP budget fixture' }], maxTokens: 100,
      generationParameterSources: { maxTokens: 'explicit' },
      usageContext: { source: 'chat', execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id, requestStartedAt: Date.now() } },
      async onExecutionTarget(target) {
        targets.push(target)
        await fixture.assistantRunBudgetStore.reserve(reference.id, { runId: reference.id, attemptId: target.attemptId,
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
      },
    }, onChunk, onDone, onError)
    await handle.done

    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).toHaveBeenCalledTimes(rejectedIndex)
    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError', cause: receiptError }))
    const target = targets[rejectedIndex]
    expect(attemptedReceipt.mock.calls).toEqual([[expect.objectContaining({ attemptId: target.attemptId, settled: true })]])
    const stored = fixture.native.prepare('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get(reference.id)
    expect(JSON.parse(stored.snapshotJson).attempts[rejectedIndex]).toMatchObject({ attemptId: target.attemptId, settled: false })
    expect(fixture.executionResources.retainedTextBytes).toBe(0)

    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([
      ...(backupDispatched ? [{ providerId: primary, attemptIdentity: targets[0].attemptId, status: 'limited', statusCode: 429 }] : []),
      { providerId: backupDispatched ? backup : primary, originalProviderId: primary, upstreamModel: model,
        credentialGroupId: backupDispatched ? backupGroup : 'default', status: 'failed',
        ...(statusCode === undefined ? {} : { statusCode }),
        errorCode: 'budget_settlement_failed', attemptIdentity: target.attemptId, attemptReason: path,
        measurementSource: 'unavailable', tokens: {} },
    ])
    if (statusCode === undefined) expect(detail?.attempts[rejectedIndex]).not.toHaveProperty('statusCode')
    expect(detail?.requests).toMatchObject([{ originalProviderId: primary, providerId: target.providerId, status: 'failed',
      attemptCount: rejectedIndex + 1, failoverCount: rejectedIndex, summary: { tokenSampleCount: 0 } }])
  } finally {
    await fixture.close()
  }
})

it.each(['caller stops', 'budget write fails'] as const)('keeps the same-model group backup usage when %s during measured settlement', async outcome => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const receiptEntered = deferred<boolean>()
  const releaseReceipt = deferred<void>()
  const receiptError = new Error('Terminal backup budget write failed')
  const attemptedReceipt = jest.fn()
  const budgetFailed = outcome === 'budget write fails'
  let done: Promise<unknown> | undefined
  try {
    const members = ['provider-a', 'provider-b'] as const
    const { model, settings, selection, controller } = await prepareSameModelFallback(fixture, ...members, 'group')
    const primary = selection.provider.id
    const backup = members.find(id => id !== primary)!
    const runId = 'stopped-group-receipt'
    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
    await fixture.assistantRunBudgetStore.create(runId)
    fixture.hooks.beforeSql = async (sql, values) => {
      if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?' || values[1] !== runId) return
      const backupReceipt = JSON.parse(String(values[0])).attempts[1]
      if (!backupReceipt?.settled || backupReceipt.usage?.totalTokens !== tokens.totalTokens) return
      attemptedReceipt(backupReceipt)
      if (budgetFailed) throw receiptError
      receiptEntered.resolve(true)
      await releaseReceipt.promise
    }
    fixture.effects.streamWire.mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
    fixture.effects.fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({
      model: reportedExecution.model,
      choices: [{ message: { content: 'Undelivered backup answer' } }],
      usage: { prompt_tokens: tokens.inputTokens, completion_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens },
    }), { status: 200 }))
    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const targets: ProviderExecutionTarget[] = []
    const handle = await fixture.streamRuntime.streamProviderChat({
      provider: selection.provider, model, requestedModel: model, settings, signal: controller.signal, stream: true,
      messages: [{ role: 'user', content: 'Offline group cancellation fixture' }],
      maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
      executionConstraint: selection.constraint, allowFallback: true,
      conversationId: 'stopped-group-conversation',
      async onExecutionTarget(target) {
        targets.push(target)
        await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId: target.attemptId,
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
      },
    }, onChunk, onDone, onError)
    done = handle.done.then(() => undefined, error => error)
    if (!budgetFailed) {
      expect(await Promise.race([receiptEntered.promise, done.then(() => false)])).toBe(true)
      const stop = new Error('Caller stopped while saving the backup receipt')
      controller.abort(stop)
      releaseReceipt.resolve()
      expect(handle.controller.signal.reason).toBe(stop)
    }
    expect(await done).toBeUndefined()

    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(budgetFailed ? 1 : 0)
    if (budgetFailed) expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError', cause: receiptError }))
    expect(targets.map(target => [target.providerId, target.model, target.credentialSource])).toEqual(
      [primary, backup].map(id => [id, model, { kind: 'group', groupId: 'default' }]),
    )
    expect(targets[0].attemptId).not.toBe(targets[1].attemptId)
    for (const [id, wire] of [[primary, fixture.effects.streamWire], [backup, fixture.effects.fallbackWire]] as const) {
      expect(wire).toHaveBeenCalledTimes(1)
      const [url, request] = wire.mock.calls[0]
      expect(new URL(url).hostname).toBe(`${id}.example.invalid`)
      expect(new Headers(request.headers).get('Authorization')).toBe(`Bearer synthetic-${id}`)
    }
    const measuredReceipt = { attemptId: targets[1].attemptId, settled: true, complete: true, usage: { ...tokens, source: 'provider' } }
    expect(attemptedReceipt.mock.calls).toEqual([[expect.objectContaining(measuredReceipt)]])
    const stored = fixture.native.prepare('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get(runId)
    expect(JSON.parse(stored.snapshotJson).attempts[1]).toMatchObject(
      budgetFailed ? { attemptId: targets[1].attemptId, settled: false } : measuredReceipt,
    )
    expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([
      { attemptId: targets[0].attemptId, settled: true, complete: false }, measuredReceipt,
    ])
    expect(fixture.executionResources.retainedTextBytes).toBe(0)

    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const snapshot = await usage.loadUsageStatistics()
    expect(snapshot.requests.total).toBe(1)
    const [request] = snapshot.requests.requests
    const detail = await usage.loadUsageExecutionDetail(request.reference)
    const status = budgetFailed ? 'failed' : 'cancelled'
    expect({ request, attempts: detail?.attempts }).toMatchObject({
      request: { originalProviderId: primary, providerId: backup, status, attemptCount: 2, failoverCount: 1,
        reportedExecution, summary: { ...tokens, tokenSampleCount: 1 } },
      attempts: [
        { providerId: primary, attemptIdentity: targets[0].attemptId, status: 'limited', statusCode: 429, measurementSource: 'unavailable' },
        { providerId: backup, attemptIdentity: targets[1].attemptId, status, statusCode: 200,
          errorCode: budgetFailed ? 'budget_settlement_failed' : 'cancelled',
          measurementSource: 'provider', reportedExecution, tokens },
      ],
    })
    expect(detail?.attempts[1].firstTokenMs).toBeUndefined()
  } finally {
    releaseReceipt.resolve()
    await done
    await fixture.close()
  }
})

it.each(['json', 'csv', 'backup'] as const)('includes completed request usage in a %s export started before the receipt commits', async format => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const commitEntered = deferred<void>()
  const releaseCommit = deferred<void>()
  try {
    const runtime = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    await runtime.loadUsageStatistics()
    const { req, input, wire, targets } = await prepareStoreExecution(fixture, 'group')
    const model = 'gpt-4o-2024-11-20'
    const text = 'Measured answer'
    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const reference = { kind: 'request' as const, id: 'request-during-usage-export' }
    input.stream = false
    req.usageContext = { source: 'chat', execution: { schema: 'islemind.request-execution.v1',
      logicalRequestId: reference.id, requestStartedAt: Date.now() } }
    const record = runtime.usageStatisticsService.record
    jest.spyOn(runtime.usageStatisticsService, 'record').mockImplementationOnce(async (...args) => {
      commitEntered.resolve()
      await releaseCommit.promise
      return record(...args)
    })
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ model, choices: [{ message: { content: text } }],
      usage: { prompt_tokens: tokens.inputTokens, completion_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens } })))

    await fixture.executor.executeHttpSseChat(input)
    expect(input.onDone).toHaveBeenCalledTimes(1)
    await commitEntered.promise
    const exported = format === 'backup'
      ? exportUsageBackup()
      : runtime.exportUsageStatistics({ providerIds: [req.provider.id] }, format)
    // Let reads reach SQLite before the paused receipt can enter it.
    await flushAdmissionMicrotasks()
    await fixture.idle()
    releaseCommit.resolve()
    const payload = await exported
    const detail = await runtime.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ attemptIdentity: targets[0].attemptId, tokens, reportedExecution: { model } }])
    if (format !== 'csv') {
      const parsed = JSON.parse(payload)
      expect(format === 'backup' ? parsed.payload.usage.records : parsed.records).toMatchObject([{ attemptIdentity: targets[0].attemptId, providerId: req.provider.id,
        status: 'success', measurementSource: 'provider', reportedExecution: { model }, tokens }])
    } else {
      const rows = payload.split(/\r?\n/u)
      expect(rows).toHaveLength(2)
      const headers = rows[0].split(',')
      const values = rows[1].split(',')
      expect(Object.fromEntries(headers.map((key, index) => [key, values[index]]))).toMatchObject({
        attempt_identity: targets[0].attemptId, actual_provider: req.provider.id, reported_model: model,
        measurement_source: 'provider', input_tokens: '13', output_tokens: '5', total_tokens: '18',
      })
    }
  } finally {
    releaseCommit.resolve()
    await fixture.close()
  }
})

function exportUsageBackup(signal?: AbortSignal) {
  const { exportAllData } = require('./portableDataPayload') as typeof import('./portableDataPayload')
  return exportAllData({ selection: { mode: 'selective', categories: ['usage'] }, signal })
}

it.each(['json', 'backup'] as const)('includes legacy measured conversation usage when %s export is the first read', async format => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const now = Date.now()
    const providerId = 'legacy-provider'
    const model = 'legacy-model'
    const tokens = { inputTokens: 10, outputTokens: 4, totalTokens: 14 }
    await conversationPersistence.save({ id: 'legacy-chat', title: 'Legacy chat', providerId, model,
      systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: now, updatedAt: now,
      messages: [{ id: 'legacy-reply', role: 'assistant', content: 'Legacy answer', status: 'done',
        timestamp: now, providerId, model, usage: { ...tokens, source: 'provider' } }],
    })

    const exported = JSON.parse(format === 'backup' ? await exportUsageBackup() : await runtime.exportUsageStatistics({ providerIds: [providerId] }, 'json'))
    expect(format === 'backup' ? exported.payload.usage.records : exported.records).toMatchObject([{ id: 'legacy-message:legacy-chat:legacy-reply', dataSource: 'legacy-message',
      measurementSource: 'provider', providerId, upstreamModel: model, tokens }])
  } finally {
    await fixture.close()
  }
})

it('rejects an incomplete usage backup if legacy usage cannot be read, then allows retry', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const now = Date.now()
    await conversationPersistence.save({ id: 'retry-legacy-chat', title: 'Legacy chat', providerId: 'legacy-provider',
      model: 'legacy-model', systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: now, updatedAt: now,
      messages: [{ id: 'legacy-reply', role: 'assistant', content: 'Legacy answer', status: 'done', timestamp: now,
        usage: { inputTokens: 17, source: 'provider' } }],
    })
    const failure = new Error('Fixture conversation read failed')
    jest.spyOn(conversationPersistence, 'loadReplacementSnapshot').mockRejectedValueOnce(failure)

    await expect(exportUsageBackup()).rejects.toBe(failure)
    const retried = JSON.parse(await exportUsageBackup())
    expect(retried.payload.usage).toMatchObject({ legacyConversationUsageImported: true, records: [
      { conversationId: 'retry-legacy-chat', dataSource: 'legacy-message', tokens: { inputTokens: 17 } },
    ] })
  } finally {
    await fixture.close()
  }
})

it('cancels a usage backup while a shared legacy scan is pending', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const controller = new AbortController()
  const scanning = deferred<void>()
  const releaseScan = deferred<void>()
  let pending: ReturnType<typeof exportUsageBackup> | undefined
  let usageRead: Promise<unknown> | undefined
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const load = conversationPersistence.loadReplacementSnapshot.bind(conversationPersistence)
    jest.spyOn(conversationPersistence, 'loadReplacementSnapshot').mockImplementationOnce(async () => {
      scanning.resolve()
      await releaseScan.promise
      return load()
    })
    pending = exportUsageBackup(controller.signal)
    const observed = pending.catch(error => error as unknown)
    await scanning.promise
    usageRead = runtime.loadUsageStatistics()
    const reason = new Error('Cancelled before backup publication')
    controller.abort(reason)
    await flushAdmissionMicrotasks()
    expect(await Promise.race([observed, Promise.resolve('Waiting for legacy scan')])).toBe(reason)
    releaseScan.resolve()
    await usageRead
  } finally {
    releaseScan.resolve()
    await Promise.allSettled([pending, usageRead])
    await fixture.close()
  }
})

it.each(['restarted', 'concurrent'] as const)('retains same-millisecond usage from two %s writers', async mode => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  type UsageRuntime = typeof import('./usageStatisticsRuntime')
  const first = require('./usageStatisticsRuntime') as UsageRuntime
  const now = Date.now()
  const input = (logicalRequestId: string, status: 'success' | 'failed'): Parameters<UsageRuntime['recordProviderUsageAttempt']>[0] => ({
    provider: { id: 'same-provider', name: 'Same provider', type: 'openai' }, upstreamModel: 'gpt-4o',
    operationSource: 'chat', status, startedAt: now, completedAt: now, attempt: 0, attemptReason: 'initial',
    execution: { schema: 'islemind.request-execution.v1', logicalRequestId, requestStartedAt: now },
  })
  const firstInput = input('first-request', 'success')
  const secondInput = input('second-request', 'failed')
  try {
    const firstWrite = first.recordProviderUsageAttempt(firstInput)
    if (mode === 'restarted') await firstWrite
    let second!: UsageRuntime
    // Reset JS writer state while retaining the exact same SQLite database.
    jest.isolateModules(() => { second = require('./usageStatisticsRuntime') })
    const writes = await Promise.all([firstWrite, second.recordProviderUsageAttempt(secondInput)])
    const snapshot = await second.loadUsageStatistics()
    const firstDetail = await second.loadUsageExecutionDetail({ kind: 'request', id: 'first-request' })
    const secondDetail = await second.loadUsageExecutionDetail({ kind: 'request', id: 'second-request' })
    expect({ writes, outcomes: snapshot.requestOutcomes, firstDetail, secondDetail }).toMatchObject({
      writes: [true, true], outcomes: { requestCount: 2, successCount: 1, failedCount: 1 },
      firstDetail: { attempts: [{ occurredAt: now, completedAt: now, status: 'success' }] },
      secondDetail: { attempts: [{ occurredAt: now, completedAt: now, status: 'failed' }] },
    })
    expect(firstDetail?.attempts[0].id).not.toBe(secondDetail?.attempts[0].id)
    expect(firstDetail?.attempts[0].attemptIdentity).not.toBe(secondDetail?.attempts[0].attemptIdentity)
  } finally {
    await fixture.close()
  }
})

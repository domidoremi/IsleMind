import type { AIProvider } from '@/types/providerContracts'
import type { ProviderExecutionTarget } from '@/modules/providers'
import { deferred, flushAdmissionMicrotasks, loadProviderAdmissionStoreFixture, prepareStoreExecution,
  type ProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

let fixture: ProviderAdmissionStoreFixture
beforeEach(async () => { fixture = await loadProviderAdmissionStoreFixture() })
afterEach(async () => { await fixture.close() })

const savedGroup = (id = 'default', providerId = 'fixture-provider') => fixture.useSettingsStore.getState().providers
  .find(provider => provider.id === providerId)!.credentialGroups!.find(group => group.id === id)!

function successfulCircuitReply() {
  return new Response([
    'data: {"model":"gpt-4o-2024-11-20","choices":[{"delta":{"content":"Healthy answer"},"finish_reason":"stop"}]}',
    'data: [DONE]', '',
  ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } })
}

function pendingCircuitErrorBody(status: number, retryAfter: string) {
  const readStarted = deferred<void>()
  const text = deferred<string>()
  const response = new Response('synthetic upstream failure', { status, headers: { 'Retry-After': retryAfter } })
  jest.spyOn(response, 'text').mockImplementation(() => {
    readStarted.resolve()
    return text.promise
  })
  return { response, readStarted: readStarted.promise, text }
}

it('persists actual successful group usage so consecutive admissions alternate keys', async () => {
  await prepareStoreExecution(fixture, 'group')
  const current = fixture.useSettingsStore.getState().providers[0]
  await fixture.useSettingsStore.getState().updateProvider(current.id, {
    credentialSelection: { strategy: 'least-recently-used' },
    credentialGroups: [...current.credentialGroups!, { id: 'second', label: 'Second', enabled: true,
      apiKey: 'synthetic-second-key', availableModels: ['gpt-4o'] }],
  })
  const selected: string[] = []
  for (let turn = 0; turn < 3; turn++) {
    const provider = (await fixture.useSettingsStore.getState().hydrateProviderKey(current.id))!
    const credential = fixture.providers.chooseCredentialForModel(provider, 'gpt-4o')
    selected.push(credential.credentialGroupId!)
    await fixture.health.recordProviderRuntimeSuccess({ req: { model: 'gpt-4o',
      provider: { ...provider, apiKey: credential.apiKey, apiKeySource: credential.source } },
    credentialGroupId: credential.credentialGroupId })
  }
  expect(selected).toEqual(['default', 'second', 'default'])
  await fixture.useSettingsStore.getState().flushProviderPersistence()
  expect(fixture.saveProviders.mock.calls.at(-1)![0][0].credentialGroups).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'default', lastUsedAt: expect.any(Number), failureCount: 0 }),
    expect.objectContaining({ id: 'second', lastUsedAt: expect.any(Number), failureCount: 0 }),
  ]))
})

it('records a real executor completion without depending on Rich message finalization', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.executor.executeHttpSseChat(execution.input)
  await flushAdmissionMicrotasks()
  expect(execution.input.onDone).toHaveBeenCalledTimes(1)
  expect(savedGroup()).toMatchObject({ lastUsedAt: expect.any(Number), failureCount: 0 })
})

async function prepareCircuitTurns(status: number, primaryOnly = false, providerId = 'fixture-provider') {
  const model = 'gpt-4o'
  const store = fixture.useSettingsStore.getState()
  await store.addProvider({ id: providerId, name: 'Reviewed provider', type: 'openai', enabled: true, apiKey: '',
    baseUrl: 'https://example.invalid/v1', models: [model], lastModelSyncStatus: 'ok',
    ...(primaryOnly ? {} : { credentialGroups: ['default', 'backup'].map(id => ({ id, label: id, enabled: true, apiKey: '', availableModels: [model] })) }),
  })
  if (primaryOnly) await store.setProviderApiKey(providerId, 'synthetic-primary')
  else {
    await store.setProviderCredentialGroupKey(providerId, 'default', 'synthetic-initial')
    await store.setProviderCredentialGroupKey(providerId, 'backup', 'synthetic-backup')
  }
  const settings = { ...store.settings, upstreamMaxRetries: 0, upstreamCircuitBreakerEnabled: true,
    upstreamCircuitBreakerFailureThreshold: 1 }
  const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
  const targets: ProviderExecutionTarget[] = []
  fixture.effects.streamWire.mockResolvedValueOnce(new Response('synthetic upstream failure', { status }))
    .mockResolvedValueOnce(successfulCircuitReply())

  const admit = (signal: AbortSignal, targetCredentialGroupId?: string) => {
    const providers = fixture.providers.snapshotProviderConfiguration(fixture.useSettingsStore.getState().providers)
    return fixture.resolution.resolvePreferred({ preferred: { providerId, model },
      providers, settings, signal, allowFallback: false, targetCredentialGroupId })
  }

  const run = async (targetCredentialGroupId?: string, signal = new AbortController().signal,
    observeTarget?: (target: ProviderExecutionTarget) => Promise<void>) => {
    const admission = await admit(signal, targetCredentialGroupId)
    if (admission.kind !== 'ready') throw new Error(`Fixture admission for ${targetCredentialGroupId} failed: ${JSON.stringify(admission)}`)
    const onDone = jest.fn()
    const onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({ provider: admission.selection.provider,
      model: admission.selection.model, executionConstraint: admission.selection.constraint, targetCredentialGroupId,
      signal, settings, allowFallback: false, stream: true, messages: [{ role: 'user', content: 'Offline request' }],
      maxTokens: 100, generationParameterSources: { maxTokens: 'explicit' },
      onExecutionTarget: async target => { targets.push(target); await observeTarget?.(target) },
    }, jest.fn(), onDone, onError)
    await handle.done
    return { onDone, onError, provider: admission.selection.provider, executionConstraint: admission.selection.constraint }
  }
  return { providerId, model, settings, reportedExecution, targets, admit, run }
}

it.each(['unchanged', 'replaced', 'restored'] as const)('persists terminal reader success only for the current endpoint (%s)', async endpoint => {
  const { providerId, model, run } = await prepareCircuitTurns(200)
  const store = () => fixture.useSettingsStore.getState()
  const readStarted = deferred<void>()
  const finishBody = deferred<void>()
  const response = new Response(new ReadableStream({
    async pull(controller) {
      readStarted.resolve()
      await finishBody.promise
      controller.enqueue(new TextEncoder().encode(await successfulCircuitReply().text()))
      controller.close()
    },
  }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'text/event-stream' } })
  const wire = fixture.effects.streamWire.mockReset().mockResolvedValueOnce(response)
  const pending = run('default')
  try {
    expect(await Promise.race([readStarted.promise.then(() => true), pending.then(() => false)])).toBe(true)
    expect((await fixture.healthRepository.load()).records).toEqual([])
    expect(savedGroup().lastUsedAt).toBeUndefined()
    if (endpoint === 'unchanged') {
      await store().updateProvider(providerId, { name: 'Renamed connection' })
    } else {
      await store().updateProvider(providerId, { baseUrl: 'https://replacement.invalid/v1' })
      if (endpoint === 'restored') await store().updateProvider(providerId, { baseUrl: 'https://example.invalid/v1' })
    }
    finishBody.resolve()
    const result = await pending
    expect(result.onError).not.toHaveBeenCalled()
    expect(result.onDone).toHaveBeenCalledTimes(1)
    await store().flushProviderPersistence()
    const { records } = await fixture.healthRepository.load()
    const persistedGroup = fixture.saveProviders.mock.calls.at(-1)?.[0]?.find(item => item.id === providerId)
      ?.credentialGroups?.find(group => group.id === 'default')
    expect(persistedGroup).toBeDefined()
    if (endpoint === 'unchanged') {
      expect(records).toEqual([expect.objectContaining({ providerId, credentialGroupId: 'default', model,
        status: 'healthy', successes: 1, failures: 0 })])
      expect(persistedGroup?.lastUsedAt).toEqual(expect.any(Number))
    } else {
      expect(records).toEqual([])
      expect(persistedGroup?.lastUsedAt).toBeUndefined()
    }
    expect(wire).toHaveBeenCalledTimes(1)
  } finally {
    finishBody.resolve()
    await Promise.allSettled([pending])
  }
})

it.each([429, 503].flatMap(status => [
  { timing: 'settled', returnsToOldUrl: false },
  { timing: 'body pending', returnsToOldUrl: false },
  { timing: 'headers pending', returnsToOldUrl: false },
  { timing: 'body pending', returnsToOldUrl: true },
  { timing: 'headers pending', returnsToOldUrl: true },
].map(test => ({ status, ...test }))))(
  'scopes HTTP $status Retry-After to its endpoint generation ($timing at save; restore original URL: $returnsToOldUrl)', async ({ status, timing, returnsToOldUrl }) => {
    const edited = await prepareCircuitTurns(status, true)
    const unrelated = await prepareCircuitTurns(status, true, 'unrelated-provider')
    const wire = fixture.effects.streamWire.mockReset().mockResolvedValueOnce(
      new Response('other endpoint cooldown', { status, headers: { 'Retry-After': '120' } }),
    )
    const firstSent = deferred<void>()
    const headers = deferred<Response>()
    const oldResponse = pendingCircuitErrorBody(status, '120')
    wire.mockImplementationOnce(() => {
      firstSent.resolve()
      return headers.promise
    }).mockImplementation(successfulCircuitReply)
    const store = () => fixture.useSettingsStore.getState()
    const save = async (updates: Partial<AIProvider>) => {
      const previous = store().providers.find(item => item.id === edited.providerId)!
      await store().updateProvider(edited.providerId, { ...previous, ...updates }, { expectedProvider: previous })
      await store().flushProviderPersistence()
      expect(fixture.saveProviders.mock.calls.at(-1)?.[0]?.find(item => item.id === edited.providerId)).toMatchObject(updates)
    }
    const admit = ({ admit: resolve }: typeof edited) => resolve(new AbortController().signal)
    const blocked = { kind: 'blocked', reason: 'provider_cooldown' }
    const ready = { kind: 'ready' }
    expect((await unrelated.run()).onError).toHaveBeenCalledTimes(1)
    const pending = edited.run()
    try {
      expect(await Promise.race([firstSent.promise.then(() => true), pending.then(() => false)])).toBe(true)
      if (timing !== 'headers pending') {
        headers.resolve(oldResponse.response)
        expect(await Promise.race([oldResponse.readStarted.then(() => true), pending.then(() => false)])).toBe(true)
        if (timing === 'settled') {
          oldResponse.text.resolve('old endpoint cooldown')
          expect((await pending).onError).toHaveBeenCalledTimes(1)
        }
        expect(await admit(edited)).toMatchObject(blocked)
      }
      await save({ name: 'Renamed connection' })
      expect(await admit(edited)).toMatchObject(timing === 'headers pending' ? ready : blocked)
      await save({ baseUrl: 'https://replacement.invalid/v1' })
      expect(await admit(unrelated)).toMatchObject(blocked)
      expect(await admit(edited)).toMatchObject(ready)
      const baseUrl = returnsToOldUrl ? 'https://example.invalid/v1' : 'https://replacement.invalid/v1'
      if (returnsToOldUrl) await save({ baseUrl })

      if (timing === 'headers pending') headers.resolve(oldResponse.response)
      oldResponse.text.resolve('old endpoint cooldown')
      expect((await pending).onError).toHaveBeenCalledTimes(1)
      expect(await admit(edited)).toMatchObject(ready)
      const replacement = await edited.run()
      expect(replacement.onError).not.toHaveBeenCalled()
      expect(replacement.onDone).toHaveBeenCalledTimes(1)
      expect(wire.mock.calls.map(([url]) => url)).toEqual([
        'https://example.invalid/v1/chat/completions', 'https://example.invalid/v1/chat/completions',
        `${baseUrl}/chat/completions`,
      ])
    } finally {
      headers.resolve(oldResponse.response)
      oldResponse.text.resolve('old endpoint cooldown')
      await Promise.allSettled([pending])
    }
  },
)

it('keeps a primary key cooldown separate from a subsequently configured default group', async () => {
  const { providerId, model, reportedExecution, targets, admit, run } = await prepareCircuitTurns(429, true)
  const primary = await run()
  expect(primary.onError).toHaveBeenCalledTimes(1)
  expect(primary.onDone).not.toHaveBeenCalled()
  const repeatPrimary = await admit(new AbortController().signal)
  expect(repeatPrimary).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
  expect((await fixture.healthRepository.load()).records).toMatchObject([
    { providerId, model, credentialSource: { kind: 'primary' }, status: 'cooldown' },
  ])

  await fixture.useSettingsStore.getState().updateProvider(providerId, { credentialGroups: [{ id: 'default', label: 'Default group',
    enabled: true, apiKey: 'synthetic-real-default', availableModels: [model] }] })
  const actualGroup = await run('default')

  expect(actualGroup.onError).not.toHaveBeenCalled()
  expect(actualGroup.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer', reportedExecution }))
  expect(fixture.effects.streamWire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization')))
    .toEqual(['Bearer synthetic-primary', 'Bearer synthetic-real-default'])
  expect(targets.map(target => target.credentialSource)).toEqual([{ kind: 'primary' }, { kind: 'group', groupId: 'default' }])
})

it('clears the known primary cooldown after replacement and keeps the attempt history', async () => {
  const { providerId, reportedExecution, run } = await prepareCircuitTurns(429, true)
  expect((await run()).onError).toHaveBeenCalledTimes(1)
  await fixture.useSettingsStore.getState().setProviderApiKey(providerId, 'synthetic-primary-replacement')

  const replacement = await run()

  expect(replacement.onError).not.toHaveBeenCalled()
  expect(replacement.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer', reportedExecution }))
  expect((await fixture.healthRepository.load()).records).toMatchObject([
    { providerId, credentialSource: { kind: 'primary' }, failures: 1, successes: 1, status: 'healthy' },
  ])
  expect(fixture.effects.streamWire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization')))
    .toEqual(['Bearer synthetic-primary', 'Bearer synthetic-primary-replacement'])
})

it('applies the default credential cooldown when a 429 carries a malformed delay', async () => {
  const { providerId, admit, run } = await prepareCircuitTurns(429)
  fixture.effects.streamWire.mockReset().mockResolvedValueOnce(new Response('rate limited', {
    status: 429, headers: { 'Retry-After': '-1' },
  }))
  const start = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  try {
    const limited = await run('default')
    expect(limited.onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'rate_limited' }))
    expect((await fixture.healthRepository.load()).records).toMatchObject([{
      providerId, credentialGroupId: 'default', cooldownUntilMs: start + 60_000,
    }])
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    expect(await admit(new AbortController().signal, 'backup')).toMatchObject({ kind: 'ready' })
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

it('honors a 503 Retry-After on both keys even when the other key was healthy', async () => {
  const { providerId, model, admit, run } = await prepareCircuitTurns(503)
  fixture.effects.streamWire.mockReset().mockResolvedValueOnce(successfulCircuitReply()).mockResolvedValueOnce(
    new Response('service unavailable', { status: 503, headers: { 'Retry-After': '120' } }),
  )
  const start = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  try {
    expect((await run('backup')).onDone).toHaveBeenCalledTimes(1)
    expect((await run('default')).onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'upstream_error' }))
    expect((await fixture.healthRepository.load()).records).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId, model, cooldownUntilMs: start + 120_000 }),
    ]))
    for (const group of ['default', 'backup']) {
      expect(await admit(new AbortController().signal, group)).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    }
    clock.mockReturnValue(start + 120_000)
    for (const group of ['default', 'backup']) {
      expect(await admit(new AbortController().signal, group)).toMatchObject({ kind: 'ready' })
    }
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(2)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

it.each([
  { status: 429, maxRetries: 0, retryAfterMs: 20_000, format: 'delay-seconds' },
  { status: 503, maxRetries: 1, retryAfterMs: 120_000, format: 'HTTP-date' },
])('honors terminal HTTP $status Retry-After ($format) while the error body is pending', async ({
  status, maxRetries, retryAfterMs, format,
}) => {
  const { providerId, model, settings, admit, run } = await prepareCircuitTurns(status)
  settings.upstreamMaxRetries = maxRetries
  settings.upstreamCircuitBreakerEnabled = false
  const controller = new AbortController()
  const admittedController = new AbortController()
  const startedAt = Date.UTC(2026, 11, 2)
  const deadline = startedAt + retryAfterMs
  const firstSent = deferred<void>()
  const firstResponse = deferred<Response>()
  const admitted = deferred<void>()
  const releaseAdmitted = deferred<void>()
  const { response, readStarted, text } = pendingCircuitErrorBody(status,
    format === 'delay-seconds' ? String(retryAfterMs / 1000) : new Date(deadline).toUTCString())
  const wire = fixture.effects.streamWire.mockReset().mockImplementationOnce(() => {
    firstSent.resolve()
    return firstResponse.promise
  }).mockImplementation(successfulCircuitReply)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt)
  const pending = run('default', controller.signal)
  let alreadyAdmitted: ReturnType<typeof run> | undefined
  const admitBoth = () => Promise.all(['default', 'backup'].map(group => admit(new AbortController().signal, group)))
  const blocked = { kind: 'blocked', reason: 'provider_cooldown' }
  const ready = { kind: 'ready' }
  const cooling = [blocked, status === 429 ? ready : blocked]
  try {
    expect(await Promise.race([firstSent.promise.then(() => true), pending.then(() => false)])).toBe(true)
    alreadyAdmitted = run(status === 429 ? 'default' : 'backup', admittedController.signal, async () => {
      admitted.resolve()
      await releaseAdmitted.promise
    })
    expect(await Promise.race([admitted.promise.then(() => true), alreadyAdmitted.then(() => false)])).toBe(true)
    firstResponse.resolve(response)
    expect(await Promise.race([readStarted.then(() => true), pending.then(() => false)])).toBe(true)
    expect(fixture.effects.usage).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status }))
    // A repository read does not consult the process-local deadline.
    expect((await fixture.healthRepository.load()).records).toEqual([expect.objectContaining({
      providerId, model, failures: 0,
      ...(status === 429 ? { credentialGroupId: 'default', credentialRetryAfterUntilMs: deadline }
        : { connectionRetryAfter: true, cooldownUntilMs: deadline }),
    })])
    clock.mockReturnValue(deadline - 2)
    const admissions = await admitBoth()
    releaseAdmitted.resolve()
    const prevented = await alreadyAdmitted
    expect({ admissions, dispatches: wire.mock.calls.length }).toMatchObject({ admissions: cooling, dispatches: 1 })
    expect(prevented.onDone).not.toHaveBeenCalled()
    expect(prevented.onError).toHaveBeenCalledTimes(1)

    text.resolve('synthetic upstream failure')
    const failed = await pending
    expect(failed.onDone).not.toHaveBeenCalled()
    expect(failed.onError).toHaveBeenCalledTimes(1)
    expect((await fixture.healthRepository.load()).records).toEqual([expect.objectContaining({
      providerId, model, cooldownUntilMs: deadline,
      ...(status === 429 ? { credentialGroupId: 'default' } : { connectionRetryAfter: true }),
    })])
    await fixture.useSettingsStore.getState().flushProviderPersistence()
    expect(fixture.saveProviders.mock.calls.at(-1)?.[0]?.find(provider => provider.id === providerId)
      ?.credentialGroups?.find(group => group.id === 'default')).toMatchObject({ failureCount: 1 })
    clock.mockReturnValue(deadline - 1)
    expect(await admitBoth()).toMatchObject(cooling)
    clock.mockReturnValue(deadline)
    expect(await admitBoth()).toMatchObject([ready, ready])
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.usage).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    admittedController.abort()
    firstResponse.resolve(response)
    releaseAdmitted.resolve()
    text.resolve('synthetic upstream failure')
    await Promise.allSettled([pending, alreadyAdmitted])
    clock.mockRestore()
  }
})

it('settles a stopped terminal 429 before the body read rejects and keeps the header deadline', async () => {
  const { providerId, model, settings, admit, run } = await prepareCircuitTurns(429)
  settings.upstreamCircuitBreakerEnabled = false
  const controller = new AbortController()
  const startedAt = Date.now()
  const deadline = startedAt + 20_000
  const { response, readStarted, text } = pendingCircuitErrorBody(429, '20')
  const wire = fixture.effects.streamWire.mockReset().mockResolvedValueOnce(response)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt)
  const pending = run('default', controller.signal)
  try {
    expect(await Promise.race([readStarted.then(() => true), pending.then(() => false)])).toBe(true)
    clock.mockReturnValue(startedAt + 5_000)
    controller.abort()
    expect(await Promise.race([pending.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))])).toBe(true)
    text.reject(new Error('synthetic read aborted'))
    const stopped = await pending
    expect(stopped.onDone).not.toHaveBeenCalled()
    expect(stopped.onError).not.toHaveBeenCalled()
    expect((await fixture.healthRepository.load()).records).toMatchObject([{
      providerId, model, credentialGroupId: 'default', cooldownUntilMs: deadline, failures: 1,
    }])
    clock.mockReturnValue(deadline - 1)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    expect(await admit(new AbortController().signal, 'backup')).toMatchObject({ kind: 'ready' })
    clock.mockReturnValue(deadline)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'ready' })
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.usage).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    text.resolve('synthetic upstream failure')
    await Promise.allSettled([pending])
    clock.mockRestore()
  }
})

it.each([
  { hint: 'an already expired HTTP date', usePastDate: true,
    responseText: 'synthetic upstream failure', errorCode: 'upstream_error', failureKind: 'provider_unavailable' },
  { hint: 'a future deadline and a missing-model body', usePastDate: false,
    responseText: '{"error":{"code":"model_not_found","message":"Model gpt-4o does not exist"}}',
    errorCode: 'model_unavailable', failureKind: 'model_not_found' },
])('honors the HTTP 503 Retry-After with $hint', async ({ usePastDate, responseText, errorCode, failureKind }) => {
  const { providerId, model, settings, admit, run } = await prepareCircuitTurns(503)
  settings.upstreamCircuitBreakerEnabled = false
  const controller = new AbortController()
  const startedAt = Date.now()
  const deadline = startedAt + 20_000
  const { response, readStarted, text } = pendingCircuitErrorBody(503, usePastDate ? new Date(startedAt - 1_000).toUTCString() : '20')
  const wire = fixture.effects.streamWire.mockReset().mockResolvedValueOnce(response)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt)
  const pending = run('default', controller.signal)
  const admitBoth = () => Promise.all(['default', 'backup'].map(group => admit(new AbortController().signal, group)))
  const ready = { kind: 'ready' }
  const blocked = { kind: 'blocked', reason: 'provider_cooldown' }
  const unavailable = { kind: 'blocked', reason: 'model_unavailable' }
  try {
    expect(await Promise.race([readStarted.then(() => true), pending.then(() => false)])).toBe(true)
    expect(await admitBoth()).toMatchObject(usePastDate ? [ready, ready] : [blocked, blocked])
    text.resolve(responseText)
    const failed = await pending
    expect(failed.onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: errorCode }))
    const { records } = await fixture.healthRepository.load()
    expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ providerId, model, lastFailureKind: failureKind })]))
    if (usePastDate) {
      expect(records.every(record => (record.cooldownUntilMs ?? 0) <= startedAt)).toBe(true)
    } else {
      expect(records).toEqual(expect.arrayContaining([expect.objectContaining({
        providerId, model, connectionRetryAfter: true, cooldownUntilMs: deadline,
      })]))
      clock.mockReturnValue(deadline - 1)
      expect(await admitBoth()).toMatchObject([unavailable, blocked])
      clock.mockReturnValue(deadline)
    }
    expect(await admitBoth()).toMatchObject(usePastDate ? [ready, ready] : [unavailable, ready])
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.usage).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    text.resolve('synthetic upstream failure')
    await Promise.allSettled([pending])
    clock.mockRestore()
  }
})

it('keeps the longest explicit deadline across overlapping 503 responses with different failure causes', async () => {
  const { providerId, model, settings, admit, run } = await prepareCircuitTurns(503)
  settings.upstreamCircuitBreakerEnabled = false
  const controller = new AbortController()
  const sent = [deferred<void>(), deferred<void>()]
  const responses = [deferred<Response>(), deferred<Response>()]
  const genuine = pendingCircuitErrorBody(503, '30')
  const misleading = pendingCircuitErrorBody(503, '120')
  const wire = fixture.effects.streamWire.mockReset()
  for (const [index, dispatch] of sent.entries()) {
    wire.mockImplementationOnce(() => { dispatch.resolve(); return responses[index].promise })
  }
  const startedAt = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt)
  const first = run('default', controller.signal)
  let second: ReturnType<typeof run> | undefined
  try {
    expect(await Promise.race([sent[0].promise.then(() => true), first.then(() => false)])).toBe(true)
    second = run('backup', controller.signal)
    expect(await Promise.race([sent[1].promise.then(() => true), second.then(() => false)])).toBe(true)
    responses[0].resolve(genuine.response)
    responses[1].resolve(misleading.response)
    expect(await Promise.race([
      Promise.all([genuine.readStarted, misleading.readStarted]).then(() => true),
      first.then(() => false), second.then(() => false),
    ])).toBe(true)
    misleading.text.resolve('model_not_found: Model gpt-4o does not exist')
    expect((await second).onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'model_unavailable' }))

    clock.mockReturnValue(startedAt + 30_000)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    genuine.text.resolve('service unavailable')
    expect((await first).onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'upstream_error' }))
    expect((await fixture.healthRepository.load()).records).toEqual(expect.arrayContaining([expect.objectContaining({
      providerId, model, connectionRetryAfter: true, cooldownUntilMs: startedAt + 120_000,
    })]))
    clock.mockReturnValue(startedAt + 119_999)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    clock.mockReturnValue(startedAt + 120_000)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'ready' })
    expect(wire).toHaveBeenCalledTimes(2)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    responses[0].resolve(genuine.response)
    responses[1].resolve(misleading.response)
    genuine.text.resolve('service unavailable')
    misleading.text.resolve('model_not_found: Model gpt-4o does not exist')
    await Promise.allSettled([first, second])
    clock.mockRestore()
  }
})

it.each([429, 503])('checks both credentials during an active HTTP %s inline backoff', async status => {
  const { settings, admit, run } = await prepareCircuitTurns(status)
  settings.upstreamMaxRetries = 1
  settings.upstreamCircuitBreakerEnabled = false
  const controller = new AbortController()
  jest.useFakeTimers()
  const wire = fixture.effects.streamWire
  wire.mockReset().mockResolvedValueOnce(new Response('synthetic upstream failure', {
    status, headers: { 'Retry-After': '30' },
  })).mockImplementation(successfulCircuitReply)
  const pending = run('default', controller.signal)
  try {
    await jest.advanceTimersByTimeAsync(5_000)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.usage).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status }))
    const signal = new AbortController().signal
    const admissions = await Promise.all([admit(signal, 'default'), admit(signal, 'backup')])
    expect(admissions).toMatchObject([
      { kind: 'blocked', reason: 'provider_cooldown' },
      status === 429 ? { kind: 'ready' } : { kind: 'blocked', reason: 'provider_cooldown' },
    ])
    if (status === 429) expect((await run('backup')).onDone).toHaveBeenCalledTimes(1)
    expect(wire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization'))).toEqual([
      'Bearer synthetic-initial', ...(status === 429 ? ['Bearer synthetic-backup'] : []),
    ])
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    await Promise.allSettled([pending])
    jest.useRealTimers()
  }
})

it.each([429, 503])('allows the original HTTP %s retry at the advertised deadline', async status => {
  const { settings, reportedExecution, run } = await prepareCircuitTurns(status)
  settings.upstreamMaxRetries = 1
  const controller = new AbortController()
  jest.useFakeTimers()
  const wire = fixture.effects.streamWire
  wire.mockReset().mockResolvedValueOnce(new Response('synthetic upstream failure', {
    status, headers: { 'Retry-After': '30' },
  })).mockResolvedValueOnce(successfulCircuitReply())
  const pending = run('default', controller.signal)
  try {
    await jest.advanceTimersByTimeAsync(29_999)
    expect(wire).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(1)
    expect(wire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization')))
      .toEqual(['Bearer synthetic-initial', 'Bearer synthetic-initial'])
    const completed = await pending
    expect(completed.onError).not.toHaveBeenCalled()
    expect(completed.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer', reportedExecution }))
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    await Promise.allSettled([pending])
    jest.useRealTimers()
  }
})

it.each([[429, 'default'], [503, 'backup']] as const)(
  'checks HTTP %s cooldown before dispatching the already admitted %s credential', async (status, groupId) => {
    const { settings, run } = await prepareCircuitTurns(status)
    settings.upstreamMaxRetries = 1
    const firstController = new AbortController()
    const firstSent = deferred<void>()
    const firstResponse = deferred<Response>()
    const secondObserved = deferred<void>()
    const releaseSecond = deferred<void>()
    jest.useFakeTimers()
    const wire = fixture.effects.streamWire
    wire.mockReset().mockImplementationOnce(() => {
      firstSent.resolve()
      return firstResponse.promise
    }).mockImplementation(successfulCircuitReply)
    const first = run('default', firstController.signal)
    let second: ReturnType<typeof run> | undefined
    try {
      expect(await Promise.race([firstSent.promise.then(() => true), first.then(() => false)])).toBe(true)
      second = run(groupId, undefined, async () => {
        secondObserved.resolve()
        await releaseSecond.promise
      })
      expect(await Promise.race([secondObserved.promise.then(() => true), second.then(() => false)])).toBe(true)
      firstResponse.resolve(new Response('synthetic upstream failure', { status, headers: { 'Retry-After': '30' } }))
      await jest.advanceTimersByTimeAsync(1_000)
      expect(fixture.effects.usage).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status }))
      releaseSecond.resolve()
      const blocked = await second
      expect(wire).toHaveBeenCalledTimes(1)
      expect(blocked.onDone).not.toHaveBeenCalled()
      expect(blocked.onError).toHaveBeenCalledTimes(1)
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    } finally {
      firstController.abort()
      firstResponse.resolve(new Response('fixture cleanup', { status }))
      releaseSecond.resolve()
      await Promise.allSettled([first, second])
      jest.useRealTimers()
    }
  },
)

it.each([429, 503])('retains the received HTTP %s deadline after stopping during inline backoff', async status => {
  const { providerId, model, settings, admit, run } = await prepareCircuitTurns(status)
  settings.upstreamMaxRetries = 1
  const controller = new AbortController()
  const start = Date.now()
  jest.useFakeTimers({ now: start })
  fixture.effects.streamWire.mockReset().mockResolvedValueOnce(new Response('synthetic upstream failure', {
    status, headers: { 'Retry-After': '30' },
  })).mockResolvedValueOnce(successfulCircuitReply())
  const pending = run('default', controller.signal)
  try {
    await jest.advanceTimersByTimeAsync(5_000)
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.usage).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status }))
    controller.abort()
    const stopped = await pending
    expect(stopped.onDone).not.toHaveBeenCalled()
    expect(stopped.onError).not.toHaveBeenCalled()
    expect((await fixture.healthRepository.load()).records).toMatchObject([{
      providerId, model, cooldownUntilMs: start + 30_000, failures: 1,
      ...(status === 429 ? { credentialGroupId: 'default' } : { connectionRetryAfter: true }),
    }])
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    expect(await admit(new AbortController().signal, 'backup')).toMatchObject({ kind: status === 429 ? 'ready' : 'blocked' })
    await jest.advanceTimersByTimeAsync(25_000)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'ready' })
    expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).toHaveBeenCalledTimes(1)
  } finally {
    controller.abort()
    await Promise.allSettled([pending])
    jest.useRealTimers()
  }
})

it.each([429, 503])('only shares the HTTP circuit across credentials for connection failures (%s)', async status => {
  const { providerId, model, settings, reportedExecution, targets, run } = await prepareCircuitTurns(status)
  const initial = await run('default')
  expect(initial.onError).toHaveBeenCalledTimes(1)
  expect(initial.onDone).not.toHaveBeenCalled()
  expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
  const backup = await run('backup')
  expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  if (status === 429) {
    expect(backup.onError).not.toHaveBeenCalled()
    expect(backup.onDone).toHaveBeenCalledTimes(1)
    expect(backup.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer', reportedExecution }))
    const { assertProviderCircuitClosed, providerCircuitKey } = fixture.providers
    const initialRoute = { provider: initial.provider, model, settings }
    expect(() => assertProviderCircuitClosed(initialRoute, providerCircuitKey(initialRoute, 'rate_limit')))
      .toThrow('circuit_breaker_open')
    const primaryRoute = { ...initialRoute, provider: { id: providerId, apiKeySource: { kind: 'primary' as const } } }
    expect(() => assertProviderCircuitClosed(primaryRoute, providerCircuitKey(primaryRoute, 'rate_limit'))).not.toThrow()
  } else {
    expect(backup.onDone).not.toHaveBeenCalled()
    expect(backup.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'circuit_breaker_open' }))
  }
  expect(fixture.effects.streamWire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization')))
    .toEqual(status === 429 ? ['Bearer synthetic-initial', 'Bearer synthetic-backup'] : ['Bearer synthetic-initial'])
  expect(targets.map(target => [target.providerId, target.model, target.credentialSource]))
    .toEqual([[providerId, model, { kind: 'group', groupId: 'default' }],
      ...(status === 429 ? [[providerId, model, { kind: 'group', groupId: 'backup' }]] : [])])
})

it.each([429, 200])('keeps an active cooldown on the same key when an overlapping request returns %s', async lateStatus => {
  const { providerId, model, settings, admit, run } = await prepareCircuitTurns(429)
  const issuedFirst = deferred<void>()
  const issuedSecond = deferred<void>()
  const firstResponse = deferred<Response>()
  const secondResponse = deferred<Response>()
  const start = Date.now()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start)
  fixture.effects.streamWire.mockReset().mockImplementationOnce(() => {
    issuedFirst.resolve()
    return firstResponse.promise
  }).mockImplementationOnce(() => {
    issuedSecond.resolve()
    return secondResponse.promise
  }).mockImplementation(successfulCircuitReply)

  const first = run('default')
  let second: ReturnType<typeof run> | undefined
  try {
    expect(await Promise.race([issuedFirst.promise.then(() => true), first.then(() => false)])).toBe(true)
    second = run('default')
    expect(await Promise.race([issuedSecond.promise.then(() => true), second.then(() => false)])).toBe(true)
    firstResponse.resolve(new Response('long rate limit', { status: 429, headers: { 'Retry-After': '120' } }))
    expect((await first).onError).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(start + 5_000)
    secondResponse.resolve(lateStatus === 429
      ? new Response('short rate limit', { status: 429, headers: { 'Retry-After': '30' } })
      : successfulCircuitReply())
    const late = await second
    if (lateStatus === 429) expect(late.onError).toHaveBeenCalledTimes(1)
    else expect(late.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer' }))

    expect((await fixture.healthRepository.load()).records).toMatchObject([{
      providerId, credentialGroupId: 'default', cooldownUntilMs: start + 120_000,
      failures: lateStatus === 429 ? 2 : 1, successes: lateStatus === 429 ? 0 : 1,
    }])
    clock.mockReturnValue(start + 35_000)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    const route = { provider: late.provider, model, settings }
    expect(() => fixture.providers.assertProviderCircuitClosed(route, fixture.providers.providerCircuitKey(route, 'rate_limit')))
      .toThrow('circuit_breaker_open')
    expect((await run('backup')).onDone).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(start + 120_000)
    expect((await run('default')).onDone).toHaveBeenCalledTimes(1)
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    firstResponse.resolve(new Response('fixture cleanup', { status: 429 }))
    secondResponse.resolve(new Response('fixture cleanup', { status: 429 }))
    await Promise.allSettled([first, second])
    clock.mockRestore()
  }
})

it('does not carry a retired credential rate limit into a replacement key in the same group', async () => {
  const { providerId, model, run, reportedExecution } = await prepareCircuitTurns(429)
  const initial = await run('default')
  expect(initial.onError).toHaveBeenCalledTimes(1)
  expect(fixture.effects.streamWire).toHaveBeenCalledTimes(1)
  const backupFailure = { providerId, model, credentialGroupId: 'backup', status: 'cooldown' as const,
    successes: 0, failures: 1, consecutiveFailures: 1, lastFailureAtMs: Date.now(), lastFailureTrigger: 'rate_limited' as const,
    cooldownUntilMs: Date.now() + 60_000 }
  await fixture.healthRepository.merge([backupFailure])
  await fixture.useSettingsStore.getState().setProviderCredentialGroupKey(providerId, 'default', 'synthetic-replacement')
  const { records } = await fixture.healthRepository.load()
  expect(records.find(record => record.credentialGroupId === 'backup')).toMatchObject(backupFailure)
  expect(records.find(record => record.credentialGroupId === 'default')).toMatchObject({ status: 'unknown', failures: 1,
    cooldownUntilMs: undefined, circuitOpenUntilMs: undefined })

  const replacement = await run('default')

  expect(replacement.executionConstraint.scope.epoch).not.toEqual(initial.executionConstraint.scope.epoch)
  expect(replacement.onError).not.toHaveBeenCalled()
  expect(replacement.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer', reportedExecution }))
  expect(fixture.effects.streamWire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization')))
    .toEqual(['Bearer synthetic-initial', 'Bearer synthetic-replacement'])
})

it('ignores a late HTTP 429 from the replaced group key in both health and circuit state', async () => {
  const { providerId, run, reportedExecution } = await prepareCircuitTurns(429)
  const sent = deferred<true>()
  const lateResponse = deferred<Response>()
  fixture.effects.streamWire.mockReset().mockImplementationOnce(() => {
    sent.resolve(true)
    return lateResponse.promise
  }).mockResolvedValueOnce(successfulCircuitReply())
  const oldTurn = run('default')
  expect(await Promise.race([sent.promise, oldTurn.then(() => false)])).toBe(true)
  try {
    await fixture.useSettingsStore.getState().setProviderCredentialGroupKey(providerId, 'default', 'synthetic-replacement')
  } finally {
    lateResponse.resolve(new Response('rate limited', { status: 429 }))
    expect((await oldTurn).onError).toHaveBeenCalledTimes(1)
  }
  expect((await fixture.healthRepository.load()).records).toEqual([])

  const replacement = await run('default')

  expect(replacement.onError).not.toHaveBeenCalled()
  expect(replacement.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Healthy answer', reportedExecution }))
  expect(fixture.effects.streamWire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization')))
    .toEqual(['Bearer synthetic-initial', 'Bearer synthetic-replacement'])
})

it('retires a live inline 429 deadline on replacement and ignores a late old-key hint', async () => {
  const { providerId, settings, admit, run } = await prepareCircuitTurns(429)
  settings.upstreamMaxRetries = 1
  const firstController = new AbortController()
  const lateController = new AbortController()
  const firstSent = deferred<void>()
  const lateSent = deferred<void>()
  const firstResponse = deferred<Response>()
  const lateResponse = deferred<Response>()
  jest.useFakeTimers()
  const wire = fixture.effects.streamWire
  wire.mockReset().mockImplementationOnce(() => {
    firstSent.resolve()
    return firstResponse.promise
  }).mockImplementationOnce(() => {
    lateSent.resolve()
    return lateResponse.promise
  }).mockImplementation(successfulCircuitReply)
  const first = run('default', firstController.signal)
  let late: ReturnType<typeof run> | undefined
  try {
    expect(await Promise.race([firstSent.promise.then(() => true), first.then(() => false)])).toBe(true)
    late = run('default', lateController.signal)
    expect(await Promise.race([lateSent.promise.then(() => true), late.then(() => false)])).toBe(true)
    const limited = () => new Response('synthetic rate limit', { status: 429, headers: { 'Retry-After': '30' } })
    firstResponse.resolve(limited())
    await jest.advanceTimersByTimeAsync(5_000)
    expect(await admit(new AbortController().signal, 'default')).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })

    await fixture.useSettingsStore.getState().setProviderCredentialGroupKey(providerId, 'default', 'synthetic-replacement')
    expect((await run('default')).onDone).toHaveBeenCalledTimes(1)

    lateResponse.resolve(limited())
    await jest.advanceTimersByTimeAsync(0)
    expect(fixture.effects.usage).toHaveBeenNthCalledWith(3, expect.objectContaining({ statusCode: 429 }))
    expect((await run('default')).onDone).toHaveBeenCalledTimes(1)
    expect(wire.mock.calls.map(([, request]) => new Headers(request.headers).get('Authorization'))).toEqual([
      'Bearer synthetic-initial', 'Bearer synthetic-initial', 'Bearer synthetic-replacement', 'Bearer synthetic-replacement',
    ])
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
  } finally {
    firstController.abort()
    lateController.abort()
    firstResponse.resolve(new Response('fixture cleanup', { status: 429 }))
    lateResponse.resolve(new Response('fixture cleanup', { status: 429 }))
    await Promise.allSettled([first, late])
    jest.useRealTimers()
  }
})

it('counts one failed request once and clears the count on the next success', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.health.recordProviderRuntimeFailure({ req: execution.req, credentialGroupId: 'default', status: 401 })
  expect(savedGroup()).toMatchObject({ lastUsedAt: expect.any(Number), lastFailureAt: expect.any(Number), failureCount: 1 })
  const failureAt = savedGroup().lastFailureAt
  await fixture.health.recordProviderRuntimeSuccess({ req: execution.req, credentialGroupId: 'default' })
  expect(savedGroup()).toMatchObject({ failureCount: 0, lastFailureAt: failureAt })
})

it('attributes fallback health to its actual provider even when group IDs match', async () => {
  const original = await prepareStoreExecution(fixture, 'group')
  const beta: AIProvider = { ...fixture.useSettingsStore.getState().providers[0], id: 'fallback-provider',
    name: 'Fallback', credentialGroups: [{ ...savedGroup(), apiKey: 'synthetic-fallback-key' }] }
  await fixture.useSettingsStore.getState().addProvider(beta)
  const provider = (await fixture.useSettingsStore.getState().hydrateProviderKey(beta.id))!
  const request = { ...original.req, provider: { ...provider, apiKey: 'synthetic-fallback-key',
    apiKeySource: { kind: 'group' as const, groupId: 'default' } } }
  const route = { providerId: beta.id, model: 'gpt-4o', credentialGroupId: 'default',
    credentialSource: { kind: 'group' as const, groupId: 'default' } }
  const effects = require('./providerRuntimeFallbackEffects').providerRuntimeFallbackEffects
  await effects.recordRouteFailure(route, 401, 'invalid credential', original.controller.signal, false, request)
  expect(savedGroup('default', beta.id)).toMatchObject({ failureCount: 1, lastUsedAt: expect.any(Number) })
  expect(savedGroup().lastUsedAt).toBeUndefined()
  await effects.recordRouteSuccess(route, original.controller.signal, request)
  expect(savedGroup('default', beta.id).failureCount).toBe(0)
  expect(savedGroup().lastUsedAt).toBeUndefined()
})

it.each(['success', 'failure'] as const)('ignores a late %s from a replaced key', async outcome => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.useSettingsStore.getState().setProviderCredentialGroupKey('fixture-provider', 'default', 'synthetic-replacement')
  const before = { ...savedGroup() }
  if (outcome === 'success') await fixture.health.recordProviderRuntimeSuccess({ req: execution.req, credentialGroupId: 'default' })
  else await fixture.health.recordProviderRuntimeFailure({ req: execution.req, credentialGroupId: 'default', status: 401 })
  expect(savedGroup()).toEqual(before)
})

it.each([false, true])('ignores late credential health after a compatibility edit (returns to auto: %s)', async returnsToAuto => {
  const { providerId, run } = await prepareCircuitTurns(401)
  const dispatched = deferred<void>()
  const response = deferred<Response>()
  fixture.effects.streamWire.mockReset().mockImplementationOnce(() => {
    dispatched.resolve()
    return response.promise
  }).mockImplementation(successfulCircuitReply)
  const pending = run('default')
  try {
    expect(await Promise.race([dispatched.promise.then(() => true), pending.then(() => false)])).toBe(true)
    const store = fixture.useSettingsStore.getState()
    await store.updateProvider(providerId, { clientCompatibilityProfile: 'islemind' })
    if (returnsToAuto) await store.updateProvider(providerId, { clientCompatibilityProfile: 'auto' })
    await store.flushProviderPersistence()
    const before = { ...savedGroup() }

    response.resolve(new Response('synthetic upstream rejection', { status: 401 }))
    expect((await pending).onError).toHaveBeenCalledTimes(1)
    expect((await fixture.healthRepository.load()).records).toEqual([])
    expect(savedGroup()).toEqual(before)

    expect((await run('default')).onDone).toHaveBeenCalledTimes(1)
    expect(savedGroup()).toMatchObject({ failureCount: 0, lastUsedAt: expect.any(Number) })
  } finally {
    response.resolve(new Response('fixture cleanup', { status: 401 }))
    await Promise.allSettled([pending])
  }
})

it('serializes a health update with key replacement and leaves the new key unused', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  const release = deferred<void>()
  const readsBefore = fixture.events.filter(event => event === 'secure-read').length
  fixture.hooks.beforeSecureRead = async () => { await release.promise }
  const pending = fixture.health.recordProviderRuntimeSuccess({ req: execution.req, credentialGroupId: 'default' })
  // Baseline never reads the actual credential. Settle it first so failure is an assertion, not a timeout.
  await flushAdmissionMicrotasks()
  const observedRead = fixture.events.filter(event => event === 'secure-read').length
  const current = fixture.useSettingsStore.getState().providers[0]
  const replacement = fixture.useSettingsStore.getState().updateProvider(current.id, {
    credentialGroups: current.credentialGroups!.map(group => ({ ...group, apiKey: 'synthetic-replacement' })),
  })
  release.resolve()
  await Promise.all([pending, replacement])
  expect(observedRead).toBeGreaterThan(readsBefore)
  expect(savedGroup()).toMatchObject({ failureCount: 0 })
  expect(savedGroup().lastUsedAt).toBeUndefined()
})

it('keeps disabled groups disabled when an already dispatched request completes', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  const current = fixture.useSettingsStore.getState().providers[0]
  await fixture.useSettingsStore.getState().updateProvider(current.id, {
    credentialGroups: current.credentialGroups!.map(group => ({ ...group, enabled: false })),
  })
  await fixture.health.recordProviderRuntimeSuccess({ req: execution.req, credentialGroupId: 'default' })
  expect(savedGroup()).toMatchObject({ enabled: false, lastUsedAt: expect.any(Number) })
})

it('does not update a synthetic default group when the request used the primary key', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.health.recordProviderRuntimeSuccess({ req: { ...execution.req, provider: {
    ...execution.req.provider, apiKey: 'synthetic-primary-key', apiKeySource: { kind: 'primary' },
  } }, credentialGroupId: 'default' })
  expect(savedGroup().lastUsedAt).toBeUndefined()
})

it('retains successful key rotation when route-health persistence fails', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  fixture.hooks.beforeHealthWrite = async () => { throw new Error('synthetic health write failure') }
  await expect(fixture.health.recordProviderRuntimeSuccess({ req: execution.req, credentialGroupId: 'default' })).resolves.toBeUndefined()
  expect(savedGroup()).toMatchObject({ lastUsedAt: expect.any(Number), failureCount: 0 })
})

it('hydrates a captured configuration with current health after an earlier turn settles', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.health.recordProviderRuntimeSuccess({ req: execution.req, credentialGroupId: 'default' })
  const hydrated = await fixture.useSettingsStore.getState().hydrateProviderKey('fixture-provider', { providers: execution.catalog })
  expect(hydrated!.credentialGroups![0].lastUsedAt).toBe(savedGroup().lastUsedAt)
  expect(hydrated!.credentialGroups![0].apiKey).toBe('synthetic-group-key')
})

it('allows a bound continuation after its own completed request updated credential health', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  await fixture.executor.executeHttpSseChat(execution.input)
  await flushAdmissionMicrotasks()
  await fixture.executor.executeHttpSseChat(execution.input)
  expect(execution.wire).toHaveBeenCalledTimes(2)
  expect(execution.input.onDone).toHaveBeenCalledTimes(2)
})

it('finishes real cross-provider fallback after recording the original failed key', async () => {
  const execution = await prepareStoreExecution(fixture, 'group')
  const beta: AIProvider = { ...fixture.useSettingsStore.getState().providers[0], id: 'fallback-provider',
    name: 'Fallback', credentialGroups: [{ ...savedGroup(), apiKey: 'synthetic-fallback-key' }] }
  await fixture.useSettingsStore.getState().addProvider(beta)
  const catalog = fixture.providers.snapshotProviderConfiguration(fixture.useSettingsStore.getState().providers)
  const routingPlan = { schema: 'islemind.model-routing-plan.v1' as const, id: 'fallback', name: 'Fallback',
    mode: 'fallback' as const, primary: { providerId: 'fixture-provider', model: 'gpt-4o' },
    backup: { providerId: beta.id, model: 'gpt-4o' }, crossProvider: 'allow' as const }
  const admission = await fixture.resolution.resolvePreferred({ preferred: routingPlan.primary,
    providers: catalog, settings: fixture.useSettingsStore.getState().settings, signal: execution.controller.signal,
    routingPlan, allowFallback: true })
  expect(admission.kind).toBe('ready')
  if (admission.kind !== 'ready') return
  execution.req.provider = admission.selection.provider
  execution.req.executionConstraint = admission.selection.constraint
  execution.req.targetCredentialGroupId = undefined
  execution.req.allowFallback = true
  execution.req.failoverPolicy = { allowCredentialFailover: true }
  execution.req.fallbackProviders = await fixture.useSettingsStore.getState().getConfiguredProviders()
  execution.input.fallbackEffects = require('./providerRuntimeFallbackEffects').providerRuntimeFallbackEffects
  execution.wire.mockResolvedValueOnce(new Response('invalid credential', { status: 401 }))
  execution.fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'fallback answer' } }] }), { status: 200 }))
  await fixture.executor.executeHttpSseChat(execution.input)
  expect(execution.targets.map(target => target.providerId)).toEqual(['fixture-provider', beta.id])
  expect(execution.input.onDone).toHaveBeenCalledTimes(1)
  expect(execution.input.onError).not.toHaveBeenCalled()
  expect(savedGroup()).toMatchObject({ failureCount: 1, lastUsedAt: expect.any(Number) })
  expect(savedGroup('default', beta.id)).toMatchObject({ failureCount: 0, lastUsedAt: expect.any(Number) })
})

import { deferred, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'
import { readModelDeploymentObservation } from '@/types/modelDeployment'

const contextError = (window: number) => JSON.stringify({ error: { message: `maximum context length is ${window} tokens.` } })

it('merges concurrent reports for the same deployment in the real settings write queue', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req } = await prepareStoreExecution(fixture, 'group')
    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const checkCurrent = captureProviderModelDeploymentFeedbackScope()
    await Promise.all([
      observeProviderModelDeploymentFailure({ ...req }, 400, contextError(6000), checkCurrent),
      observeProviderModelDeploymentFailure({ ...req }, 400, contextError(1000), checkCurrent),
      observeProviderModelDeploymentFailure({ ...req }, 400, JSON.stringify({ error: { message: 'maximum output tokens is 128 tokens.' } }), checkCurrent),
    ])
    await fixture.useSettingsStore.getState().flushProviderPersistence()
    const saved = fixture.saveProviders.mock.calls.at(-1)?.[0]?.[0]
    expect(readModelDeploymentObservation(saved, req.model, 'default')).toMatchObject({
      credentialGroupId: 'default', contextWindow: 1000, maxOutputTokens: 128,
    })
    expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations).toEqual(saved?.modelDeploymentObservations)
  } finally { await fixture.close() }
})

it('keeps both credential limits and blocks the already reserved request for the smaller deployment', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const release = deferred<void>()
  let outcome: Promise<unknown> | undefined
  try {
    const { req, input, wire, controller } = await prepareStoreExecution(fixture, 'group')
    const { id } = req.provider
    const { model } = req
    const store = fixture.useSettingsStore.getState()
    await store.updateProvider(id, { credentialGroups: [...store.providers[0].credentialGroups!, {
      id: 'alternate', label: 'Alternate', enabled: true, apiKey: 'synthetic-alternate-key',
      source: { kind: 'group', groupId: 'alternate' }, availableModels: [model],
    }] })
    const admit = async (targetCredentialGroupId: string) => {
      const result = await fixture.resolution.resolvePreferred({ preferred: { providerId: id, model }, signal: controller.signal,
        settings: store.settings, targetCredentialGroupId, allowFallback: false })
      if (result.kind !== 'ready') throw new Error(`Could not admit ${targetCredentialGroupId}: ${result.kind}`)
      return result.selection
    }
    const primary = await admit('default')
    const alternate = await admit('alternate')
    req.provider = primary.provider
    req.executionConstraint = primary.constraint
    req.messages = [{ role: 'user', content: 'Keep this project constraint as part of the current turn. '.repeat(140) }]
    const body = { model, messages: req.messages, max_tokens: 100 }
    input.body = JSON.stringify(body)
    expect(() => fixture.providers.checkProviderContextCapacity({ body, contextWindow: 1000 })).toThrow('context_capacity')
    expect(() => fixture.providers.checkProviderContextCapacity({ body, contextWindow: 6000 })).not.toThrow()
    const atBoundary = deferred<void>()
    req.onExecutionTarget = async () => { atBoundary.resolve(); await release.promise }
    outcome = fixture.executor.executeHttpSseChat(input).then(() => undefined, (error: unknown) => error)
    expect(await Promise.race([atBoundary.promise.then(() => true), outcome.then(() => false)])).toBe(true)
    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const { readCurrentProviderDeploymentLimits } = require('./providerChatResolutionRuntime') as typeof import('./providerChatResolutionRuntime')
    const checkCurrent = captureProviderModelDeploymentFeedbackScope()
    await observeProviderModelDeploymentFailure({ ...req }, 400, contextError(1000), checkCurrent)
    await observeProviderModelDeploymentFailure({ ...req, provider: alternate.provider }, 400, contextError(6000), checkCurrent)
    expect(wire).not.toHaveBeenCalled()
    const limits = ['default', 'alternate'].map(group => readCurrentProviderDeploymentLimits(id, model, group)?.contextWindow)
    release.resolve()
    const failure = await outcome
    expect({ limits, failure, sends: wire.mock.calls.length }).toMatchObject({ limits: [1000, 6000], sends: 0,
      failure: { cause: { code: 'context_capacity' } } })
    await store.flushProviderPersistence()
    await store.load()
    const reloaded = fixture.useSettingsStore.getState().providers[0]
    expect(['default', 'alternate'].map(group => readModelDeploymentObservation(reloaded, model, group)?.contextWindow)).toEqual([1000, 6000])
  } finally {
    release.resolve()
    await outcome
    await fixture.close()
  }
})

it('dispatches only after a saved preference changes the admitted window and records the exact credential after reload', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group')
    const id = req.provider.id
    const model = req.model
    const store = () => fixture.useSettingsStore.getState()
    await store().updateProvider(id, { credentialGroups: [...store().providers[0].credentialGroups!, {
      id: 'alternate', label: 'Alternate', enabled: true, apiKey: 'synthetic-alternate-key', availableModels: [model],
    }] })
    const { captureProviderModelDeploymentFeedbackScope } = require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    for (const [groupId, contextWindow] of [['default', 1000], ['alternate', 6000]] as const) {
      await store().recordProviderModelDeploymentFeedback({ expectedProvider: store().providers[0], credentialSource: { kind: 'group', groupId },
        model, limits: { contextWindow }, checkCurrent: captureProviderModelDeploymentFeedbackScope() })
    }
    const messages = [{ role: 'user' as const, content: 'Keep this project constraint as part of the current turn. '.repeat(140) }]
    const reportedModel = 'gpt-4o-2024-11-20'
    wire.mockResolvedValueOnce(new Response(JSON.stringify({ model: reportedModel,
      choices: [{ message: { content: 'Answer from the alternate key' } }],
      usage: { prompt_tokens: 1600, completion_tokens: 5, total_tokens: 1605 },
    })))
    async function send(preferredGroupId: string) {
      await store().updateProvider(id, { credentialSelection: { strategy: 'balanced', preferredGroupId } })
      await store().flushProviderPersistence()
      await store().load()
      const { providers, settings } = store()
      expect(providers[0].credentialSelection?.preferredGroupId).toBe(preferredGroupId)
      expect(['default', 'alternate'].map(groupId => readModelDeploymentObservation(providers[0], model, groupId)?.contextWindow)).toEqual([1000, 6000])
      const signal = new AbortController().signal
      const admission = await fixture.resolution.resolvePreferred({ preferred: { providerId: id, model }, providers, settings, signal, allowFallback: false })
      if (admission.kind !== 'ready') throw new Error(`Could not admit key: ${admission.kind}`)
      const selection = admission.selection
      expect(selection.constraint.identity.credentialSource).toEqual({ kind: 'group', groupId: preferredGroupId })
      return fixture.streamRuntime.generateProviderText({ provider: selection.provider, model, messages, settings, signal,
        executionConstraint: selection.constraint, allowFallback: false, onRequestDispatched: dispatched,
        generationParameterSources: { maxTokens: 'explicit' }, maxTokens: 100 })
    }
    const dispatched = jest.fn()
    await expect(send('default')).rejects.toMatchObject({ code: 'context_capacity' })
    expect(wire).not.toHaveBeenCalled()
    expect(dispatched).not.toHaveBeenCalled()
    await expect(send('alternate')).resolves.toBe('Answer from the alternate key')

    expect(dispatched).toHaveBeenCalledTimes(1)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(new Headers(wire.mock.calls[0]![1].headers).get('Authorization')).toBe('Bearer synthetic-alternate-key')
    expect(JSON.parse(String(wire.mock.calls[0]![1].body)).messages).toEqual(messages)
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const { requests } = await usage.loadUsageStatistics()
    expect(requests.total).toBe(1)
    const detail = await usage.loadUsageExecutionDetail(requests.requests[0].reference)
    expect(detail?.attempts).toMatchObject([{ providerId: id, credentialGroupId: 'alternate', requestedModel: model, status: 'success',
      reportedExecution: { model: reportedModel }, tokens: { totalTokens: 1605 } }])
  } finally { await fixture.close() }
})

it.each(['endpoint', 'same-ID key'] as const)('rejects pending deployment feedback after a queued %s change', async change => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req } = await prepareStoreExecution(fixture, 'group')
    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const checkCurrent = captureProviderModelDeploymentFeedbackScope()
    const store = fixture.useSettingsStore.getState()
    const edit = change === 'endpoint' ? store.updateProvider(req.provider.id, { baseUrl: 'https://changed.invalid/v1' })
      : store.setProviderCredentialGroupKey(req.provider.id, 'default', 'synthetic-replacement-key')
    await Promise.all([edit, observeProviderModelDeploymentFailure({ ...req }, 400, contextError(1000), checkCurrent)])
    await fixture.useSettingsStore.getState().flushProviderPersistence()
    expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations).toBeUndefined()
    expect(fixture.saveProviders.mock.calls.at(-1)?.[0]?.[0]?.modelDeploymentObservations).toBeUndefined()
    if (change === 'endpoint') expect(fixture.useSettingsStore.getState().providers[0].baseUrl).toBe('https://changed.invalid/v1')
    else expect(await store.getProviderCredentialGroupKey(req.provider.id, 'default')).toBe('synthetic-replacement-key')
  } finally { await fixture.close() }
})

it.each(['direct key', 'connection edit'] as const)('invalidates only the replaced key’s observations on a %s change and rejects the old provider generation', async change => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req } = await prepareStoreExecution(fixture, 'group')
    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const { id } = req.provider
    const { model } = req
    const state = () => fixture.useSettingsStore.getState()
    const current = () => state().providers[0]
    const getLimits = () => ['default', 'alternate'].map(group => readModelDeploymentObservation(current(), model, group)?.contextWindow)
    await state().updateProvider(id, { credentialGroups: [...current().credentialGroups!, {
      id: 'alternate', label: 'Alternate', enabled: true, apiKey: 'synthetic-alternate-key', availableModels: [model],
    }] })
    const record = (groupId: string, contextWindow: number) => state().recordProviderModelDeploymentFeedback({
      expectedProvider: current(), credentialSource: { kind: 'group', groupId }, model, limits: { contextWindow },
      checkCurrent: captureProviderModelDeploymentFeedbackScope(),
    })
    await record('default', 1000)
    await record('alternate', 6000)
    const dispatched = (await state().hydrateProviderKey(id))!
    const captured = captureProviderModelDeploymentFeedbackScope()
    const replacement = 'synthetic-replacement-key'
    if (change === 'direct key') await state().setProviderCredentialGroupKey(id, 'default', replacement)
    else await state().updateProvider(id, { credentialGroups: current().credentialGroups!.map(group => group.id === 'default' ? { ...group, apiKey: replacement } : group) })
    await observeProviderModelDeploymentFailure({ ...req, provider: { ...dispatched, apiKeySource: { kind: 'group', groupId: 'default' } } }, 400, contextError(500), captured)
    await state().flushProviderPersistence()
    await state().load()
    expect(getLimits()).toEqual([undefined, 6000])
    expect(await state().getProviderCredentialGroupKey(id, 'default')).toBe(replacement)
    // The first metadata write for the rotation guard must already have removed the old bound.
    const guarded = fixture.saveProviders.mock.calls.map(([records]) => records[0]).find(provider =>
      provider?.credentialGroups?.some(group => group.id === 'default' && !group.enabled))
    expect(readModelDeploymentObservation(guarded, model, 'default')).toBeUndefined()
    expect(readModelDeploymentObservation(guarded, model, 'alternate')?.contextWindow).toBe(6000)
    await record('default', 2000)
    expect(getLimits()).toEqual([2000, 6000])
    const beforeDelete = captureProviderModelDeploymentFeedbackScope()
    const { modelDeploymentObservations: _observations, ...configuration } = current()
    await state().removeProvider(id)
    await state().flushProviderPersistence()
    expect(fixture.saveProviders.mock.calls.at(-1)?.[0]).toEqual([])
    await state().addProvider(configuration)
    await observeProviderModelDeploymentFailure({ ...req, provider: dispatched }, 400, contextError(700), beforeDelete)
    await state().flushProviderPersistence()
    await state().load()
    expect(getLimits()).toEqual([undefined, undefined])
  } finally { await fixture.close() }
})

it('learns under the upstream model ID, fences a changed deployment, and clears current feedback without changing the manual limits', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req, controller } = await prepareStoreExecution(fixture, 'group')
    const { id } = req.provider
    const { model } = req
    const alias = 'display-name'
    const state = () => fixture.useSettingsStore.getState()
    const current = () => state().providers[0]
    const manual = { schema: 'islemind.provider-model-deployments.v1' as const, models: { [model]: { contextWindow: 24000 } } }
    const route = (upstream: string) => ({ modelConfigs: current().modelConfigs!.map(config => config.id === model
      ? { ...config, upstreamProvider: { id: upstream, name: upstream } } : config) })
    await state().updateProvider(id, { ...route('upstream-one'), modelAliases: [{ alias, model }], modelDeploymentOverrides: manual })
    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const admit = async () => {
      const result = await fixture.resolution.resolvePreferred({ preferred: { providerId: id, model: alias }, signal: controller.signal,
        settings: state().settings, targetCredentialGroupId: 'default', allowFallback: false })
      if (result.kind !== 'ready') throw new Error(`Could not admit alias: ${result.kind}`)
      expect(result.selection.constraint.identity.model).toBe(model)
      return { ...req, requestedModel: alias, model: result.selection.constraint.identity.model, provider: result.selection.provider }
    }
    const first = await admit()
    const beforeChange = captureProviderModelDeploymentFeedbackScope()
    await observeProviderModelDeploymentFailure({ ...first }, 400, contextError(1000), beforeChange)
    expect(readModelDeploymentObservation(current(), model, 'default', 'upstream-one')?.contextWindow).toBe(1000)
    expect(readModelDeploymentObservation(current(), alias, 'default', 'upstream-one')).toBeUndefined()
    expect(readModelDeploymentObservation(current(), model, 'default', 'upstream-two')).toBeUndefined()
    await state().updateProvider(id, route('upstream-two'))
    await state().updateProvider(id, route('upstream-one'))
    await observeProviderModelDeploymentFailure({ ...first }, 400, contextError(1500), beforeChange)
    expect(current().modelDeploymentObservations).toBeUndefined()
    const second = await admit()
    const beforeClear = captureProviderModelDeploymentFeedbackScope()
    const editorSnapshot = current()
    await observeProviderModelDeploymentFailure({ ...second }, 400, contextError(2000), beforeClear)
    await state().updateProvider(id, { name: 'Edited without clearing' }, { expectedProvider: editorSnapshot, preserveCredentialHealth: true })
    expect(readModelDeploymentObservation(current(), model, 'default', 'upstream-one')?.contextWindow).toBe(2000)
    await state().updateProvider(id, {}, { expectedProvider: current(), preserveCredentialHealth: true, clearDeploymentFeedbackModels: [model] })
    await observeProviderModelDeploymentFailure({ ...second }, 400, contextError(3000), beforeClear)
    await state().flushProviderPersistence()
    await state().load()
    expect(current().modelDeploymentObservations).toBeUndefined()
    expect(current().modelDeploymentOverrides).toEqual(manual)
  } finally { await fixture.close() }
})

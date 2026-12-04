import { deferred, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it.each([
  { scenario: 'a smaller context window', contextWindow: 1_000, errorCode: 'inputTooLong' },
  { scenario: 'a fitting context window', contextWindow: 12_000 },
  { scenario: 'a smaller output limit', maxOutputTokens: 128, errorCode: 'generationFailed' },
  { scenario: 'a rotated credential', errorCode: 'targetChanged' },
])('rechecks $scenario before sending an already prepared document revision', async ({ contextWindow, maxOutputTokens, errorCode }) => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const entered = deferred<void>()
  const resume = deferred<void>()
  const controller = new AbortController()
  let pending: Promise<{ proposal: string } | { error: unknown }> | undefined
  let credentialRotation: Promise<void> | undefined
  try {
    const { req, wire, fallbackWire } = await prepareStoreExecution(fixture)
    const { documentRevision } = require('./documentRevision') as typeof import('./documentRevision')
    const draft = Object.freeze({ title: 'Reviewed project plan', body: 'Retain this exact project constraint. '.repeat(125) })
    const target = Object.freeze(documentRevision.listTargets()[0])
    const request = { draft, instruction: 'Improve the wording without changing the facts.', target, sources: [] }
    fixture.hooks.beforeHealthRead = async () => { entered.resolve(); await resume.promise }
    pending = documentRevision.propose(request, controller.signal).then(proposal => ({ proposal }), error => ({ error }))
    const paused = await Promise.race([entered.promise.then(() => true), pending.then(() => false)])
    if (!paused) throw new Error(`Document revision did not reach the runtime health read: ${JSON.stringify(await pending)}`)
    expect(wire).not.toHaveBeenCalled()
    try {
      const state = fixture.useSettingsStore.getState()
      if (contextWindow === undefined && maxOutputTokens === undefined) {
        const replacementVerified = deferred<void>()
        const credentialKey = fixture.providers.providerCredentialStorageKey(target.providerId)
        fixture.hooks.beforeSecureRead = async key => {
          if (key === credentialKey && fixture.values.get(key) === 'synthetic-replacement-key') replacementVerified.resolve()
        }
        credentialRotation = state.setProviderApiKey(target.providerId, 'synthetic-replacement-key')
        // Rotation retires health records after the verified write; that cleanup shares the paused health load.
        expect(await Promise.race([
          replacementVerified.promise.then(() => true), credentialRotation.then(() => false),
        ])).toBe(true)
        // The metadata and reviewed destination are unchanged; the credential fence must catch this.
        expect(documentRevision.listTargets()[0]).toEqual(target)
      } else {
        await state.recordProviderModelDeploymentFeedback({ expectedProvider: state.providers[0], credentialSource: { kind: 'primary' },
          model: req.model, limits: { contextWindow, maxOutputTokens }, checkCurrent: () => undefined })
        expect(fixture.useSettingsStore.getState().providers[0].modelDeploymentObservations?.models[req.model]).toMatchObject([
          contextWindow === undefined ? { maxOutputTokens } : { contextWindow },
        ])
        expect(req.provider.modelDeploymentObservations?.models[req.model]).toBeUndefined()
      }
    } finally {
      fixture.hooks.beforeSecureRead = undefined
      fixture.hooks.beforeHealthRead = undefined
      resume.resolve()
    }
    await credentialRotation
    const result = await pending
    if (errorCode) {
      expect(wire).not.toHaveBeenCalled()
      expect(fixture.effects.usage).not.toHaveBeenCalled()
      expect(result).toMatchObject({ error: { name: 'DocumentRevisionError', code: errorCode } })
    } else {
      expect(result).toEqual({ proposal: 'fixture answer' })
      expect(wire).toHaveBeenCalledTimes(1)
      const [url, options] = wire.mock.calls[0]
      expect(url).toBe('https://example.invalid/v1/chat/completions')
      const body = JSON.parse(String(options.body))
      expect(body.messages.map(({ role }: { role: string }) => role)).toEqual(['system', 'user'])
      expect(JSON.parse(body.messages[1].content)).toEqual({ revisionInstruction: request.instruction, document: draft, sources: [] })
    }
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(request.draft).toBe(draft)
    expect(request.target).toBe(target)
  } finally {
    controller.abort()
    resume.resolve()
    await Promise.allSettled([pending, credentialRotation])
    await fixture.close()
  }
})

it('checks the document and output reservation against the credential that actually sends the revision', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group')
    const { documentRevision } = require('./documentRevision') as typeof import('./documentRevision')
    const store = () => fixture.useSettingsStore.getState()
    const { id } = req.provider
    const model = req.model
    // Hydration keeps the connection's primary key, but the two real groups own this model.
    await store().updateProvider(id, { credentialGroups: [...store().providers[0].credentialGroups!, {
      id: 'alternate', label: 'Alternate', enabled: true, apiKey: 'synthetic-alternate-key', availableModels: [model],
    }] })
    for (const [groupId, contextWindow, maxOutputTokens] of [[undefined, 1_000, 128], ['default', 1_000, 128], ['alternate', 6_000, 512]] as const) {
      await store().recordProviderModelDeploymentFeedback({
        expectedProvider: store().providers[0], credentialSource: groupId ? { kind: 'group', groupId } : { kind: 'primary' },
        model, limits: { contextWindow, maxOutputTokens }, checkCurrent: () => undefined,
      })
    }
    const target = documentRevision.listTargets()[0]
    const draft = Object.freeze({ title: 'Reviewed project plan', body: 'Retain this exact project constraint. '.repeat(125) })
    const request = { target, draft, instruction: 'Improve the wording without changing the facts.', sources: [] }
    const propose = async (preferredGroupId: string) => {
      await store().updateProvider(id, { credentialSelection: { strategy: 'balanced', preferredGroupId } })
      await store().flushProviderPersistence()
      await store().load()
      expect(store().providers[0].credentialSelection?.preferredGroupId).toBe(preferredGroupId)
      return documentRevision.propose(request, new AbortController().signal)
    }
    await expect(propose('default')).rejects.toMatchObject({ code: 'inputTooLong' })
    expect(wire).not.toHaveBeenCalled()
    await expect(propose('alternate')).resolves.toBe('fixture answer')
    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).not.toHaveBeenCalled()
    const [, options] = wire.mock.calls[0]!
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer synthetic-alternate-key')
    const body = JSON.parse(String(options.body))
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(512)
    expect(JSON.parse(body.messages[1].content)).toEqual({ revisionInstruction: request.instruction, document: draft, sources: [] })
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const { requests } = await usage.loadUsageStatistics()
    expect(requests.total).toBe(1)
    const detail = await usage.loadUsageExecutionDetail(requests.requests[0]!.reference)
    expect(detail?.attempts).toMatchObject([{ providerId: id, credentialGroupId: 'alternate', status: 'success', tokens: { totalTokens: 3 } }])
  } finally { await fixture.close() }
})

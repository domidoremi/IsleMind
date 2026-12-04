import { readModelDeploymentObservation } from '@/types/modelDeployment'
import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

const contextError = JSON.stringify({ error: { code: 'context_length_exceeded', message: 'The maximum context length is 1000 tokens.' } })

it('keeps a reported capacity bound for the runtime projection of a stored primary credential', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req } = await prepareStoreExecution(fixture, 'primary', { type: 'openai-compatible', presetId: 'custom-endpoint', model: 'gpt-4o' })
    const store = fixture.useSettingsStore
    const before = store.getState().providers[0]
    expect(before.credentialGroups ?? []).toEqual([])
    expect(req.provider.credentialGroups).toMatchObject([{ id: 'default', source: { kind: 'primary' } }])
    expect(req.provider.apiKeySource).toEqual({ kind: 'primary' })

    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    await observeProviderModelDeploymentFailure(req, 400, contextError, captureProviderModelDeploymentFeedbackScope())
    await store.getState().flushProviderPersistence()

    const bound = { contextWindow: 1000 }
    expect(readModelDeploymentObservation(req.provider, req.model)).toMatchObject(bound)
    expect(readModelDeploymentObservation(store.getState().providers[0], req.model)).toMatchObject(bound)
    const saved = fixture.saveProviders.mock.calls.at(-1)?.[0]?.[0]
    const observed = readModelDeploymentObservation(saved, req.model)
    expect(observed).toMatchObject(bound)
    expect(observed?.credentialGroupId).toBeUndefined()
    expect(saved?.credentialGroups ?? []).toEqual([])
    expect(saved?.apiKey).toBe('')
  } finally { await fixture.close() }
})

it('does not copy a replaced primary credential’s late feedback into the current provider', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { req } = await prepareStoreExecution(fixture)
    const store = fixture.useSettingsStore
    const { observeProviderModelDeploymentFailure, captureProviderModelDeploymentFeedbackScope } =
      require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
    const checkCurrent = captureProviderModelDeploymentFeedbackScope()
    await store.getState().setProviderApiKey(req.provider.id, 'synthetic-replacement-key')
    await observeProviderModelDeploymentFailure(req, 400, contextError, checkCurrent)
    await store.getState().flushProviderPersistence()

    expect(store.getState().providers[0].modelDeploymentObservations).toBeUndefined()
    expect(req.provider.modelDeploymentObservations).toBeUndefined()
  } finally { await fixture.close() }
})

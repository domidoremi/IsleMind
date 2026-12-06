import type { AIProvider } from '@/types/providerContracts'
import { loadProviderAdmissionStoreFixture, type ProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

const model = 'gpt-4o'
const provider: AIProvider = { id: 'fixture-provider', name: 'Fixture provider', type: 'openai',
  baseUrl: 'https://original.invalid/v1', enabled: true, apiKey: 'synthetic-original-key',
  models: [model], lastModelSyncStatus: 'ok' }
const otherProvider: AIProvider = { ...provider, id: 'other-provider', name: 'Other provider',
  baseUrl: 'https://other.invalid/v1', apiKey: 'synthetic-other-key' }
let fixture: ProviderAdmissionStoreFixture
const state = () => fixture.useSettingsStore.getState()

beforeEach(async () => { fixture = await loadProviderAdmissionStoreFixture() })
afterEach(async () => { await fixture.close() })

function admit(providerId: string) {
  const { providers, settings } = state()
  return fixture.resolution.resolvePreferred({ preferred: { providerId, model }, settings,
    signal: new AbortController().signal, providers, allowFallback: false })
}

async function send(providerId: string) {
  const admission = await admit(providerId)
  if (admission.kind !== 'ready') throw new Error(`Could not admit fixture provider: ${admission.kind}`)
  const onDone = jest.fn()
  const onError = jest.fn()
  const handle = await fixture.streamRuntime.streamProviderChat({ provider: admission.selection.provider, model,
    executionConstraint: admission.selection.constraint, allowFallback: false,
    settings: { ...state().settings, upstreamMaxRetries: 0 }, stream: true, maxTokens: 100,
    generationParameterSources: { maxTokens: 'explicit' }, messages: [{ role: 'user', content: 'Offline request' }],
  }, jest.fn(), onDone, onError)
  await handle.done
  return { onDone, onError }
}

function remaining(providerId: string) {
  return fixture.providers.providerRetryAfterRemainingMs({ provider: { id: providerId }, model })
}

async function seedMaintenance() {
  await state().addProviders([provider, otherProvider])
  fixture.effects.streamWire.mockImplementation(async () => new Response('synthetic maintenance', {
    status: 503, headers: { 'Retry-After': '120' },
  }))
  expect((await send(provider.id)).onError).toHaveBeenCalledTimes(1)
  expect((await send(otherProvider.id)).onError).toHaveBeenCalledTimes(1)
  expect(remaining(provider.id)).toBeGreaterThan(0)
  expect(remaining(otherProvider.id)).toBeGreaterThan(0)
  expect((await fixture.healthRepository.load()).records).toHaveLength(2)
  fixture.effects.streamWire.mockImplementation(async () => new Response([
    'data: {"choices":[{"delta":{"content":"New endpoint is healthy"},"finish_reason":"stop"}]}',
    'data: [DONE]', '',
  ].join('\n\n'), { headers: { 'Content-Type': 'text/event-stream' } }))
}

it('retires only the changed endpoint when importing over the same provider ID', async () => {
  await seedMaintenance()
  const replacement = { ...provider, baseUrl: 'https://replacement.invalid/v1' }
  await state().addProviders([replacement, { ...otherProvider, name: 'Renamed unchanged provider' }])
  await state().flushProviderPersistence()

  expect(state().providers.filter(item => item.id === provider.id)).toEqual([
    expect.objectContaining({ baseUrl: replacement.baseUrl }),
  ])
  expect(remaining(provider.id)).toBe(0)
  expect((await fixture.healthRepository.load()).records.map(record => record.providerId)).toEqual([otherProvider.id])
  expect(await admit(otherProvider.id)).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
  expect(remaining(otherProvider.id)).toBeGreaterThan(0)
  expect((await send(provider.id)).onDone).toHaveBeenCalledTimes(1)
  expect(fixture.effects.streamWire.mock.lastCall?.[0]).toBe(`${replacement.baseUrl}/chat/completions`)
})

it.each(['single', 'all'] as const)('retires connection cooldown after %s removal and same-ID re-add', async scope => {
  await seedMaintenance()
  const remove = scope === 'single' ? state().removeProvider(provider.id) : state().clearAllProviders()
  const add = state().addProviders([provider])
  await Promise.all([remove, add])
  await state().flushProviderPersistence()

  expect(remaining(provider.id)).toBe(0)
  if (scope === 'single') {
    expect((await fixture.healthRepository.load()).records.map(record => record.providerId)).toEqual([otherProvider.id])
    expect(await admit(otherProvider.id)).toMatchObject({ kind: 'blocked', reason: 'provider_cooldown' })
    expect(remaining(otherProvider.id)).toBeGreaterThan(0)
  } else {
    expect(state().providers.map(item => item.id)).toEqual([provider.id])
    expect((await fixture.healthRepository.load()).records).toEqual([])
    expect(remaining(otherProvider.id)).toBe(0)
  }
  expect((await send(provider.id)).onDone).toHaveBeenCalledTimes(1)
  expect(fixture.effects.streamWire.mock.lastCall?.[0]).toBe(`${provider.baseUrl}/chat/completions`)
})

it.each(['single', 'all'] as const)('preserves credentials after %s availability deletion fails and retries without post-commit deletion', async scope => {
  await state().addProviders([provider, otherProvider].map(item => ({
    ...item, credentialGroups: [{ id: 'group', label: 'Fixture group', enabled: true, apiKey: `${item.apiKey}-group` }],
  })))
  await state().flushProviderPersistence()
  for (const item of [provider, otherProvider]) {
    await fixture.availability.getAvailability({ providerId: item.id, model, credentialSource: { kind: 'primary' },
      protocolAdapterId: 'openai-chat', endpointVariant: 'fixture' })
  }
  const reviewedProviders = state().providers
  const defaultProvider = state().settings.defaultProvider
  const credentials = () => Promise.all([provider, otherProvider].flatMap(item => [
    state().getSecureApiKey(item.id), state().getProviderCredentialGroupKey(item.id, 'group'),
  ]))
  const expectedCredentials = await credentials()
  expect(expectedCredentials).toEqual([
    provider.apiKey, `${provider.apiKey}-group`, otherProvider.apiKey, `${otherProvider.apiKey}-group`,
  ])
  const scopeProviders = () => fixture.native.prepare('SELECT providerId FROM provider_model_scopes ORDER BY providerId')
    .all().map((row: { providerId: string }) => row.providerId)
  expect(scopeProviders()).toEqual([provider.id, otherProvider.id])
  fixture.saveProviders.mockClear()
  const failure = new Error('Fixture availability deletion unavailable')
  let deletionAttempts = 0
  fixture.hooks.beforeSql = async sql => {
    if (!sql.startsWith('DELETE FROM provider_model_scopes')) return
    deletionAttempts++
    if (deletionAttempts === 1) throw failure
    if (deletionAttempts > 2) throw new Error('Repeated availability deletion after metadata commit')
  }
  const remove = () => scope === 'single'
    ? state().removeProvider(provider.id, { expectedProvider: reviewedProviders.find(item => item.id === provider.id) })
    : state().clearAllProviders({ expectedProviders: reviewedProviders })

  await expect(remove()).rejects.toBe(failure)
  expect(deletionAttempts).toBe(1)
  expect(state().providers).toEqual(reviewedProviders)
  expect(state().settings.defaultProvider).toBe(defaultProvider)
  expect(await credentials()).toEqual(expectedCredentials)
  expect(fixture.saveProviders).not.toHaveBeenCalled()
  expect(scopeProviders()).toEqual([provider.id, otherProvider.id])

  await expect(remove()).resolves.toBeUndefined()
  await state().flushProviderPersistence()
  expect(deletionAttempts).toBe(2)
  expect(state().providers.map(item => item.id)).toEqual(scope === 'single' ? [otherProvider.id] : [])
  expect(state().settings.defaultProvider).toBe(scope === 'single' ? otherProvider.id : null)
  expect(await credentials()).toEqual(scope === 'single'
    ? [null, null, otherProvider.apiKey, `${otherProvider.apiKey}-group`] : [null, null, null, null])
  expect(scopeProviders()).toEqual(scope === 'single' ? [otherProvider.id] : [])
  expect(fixture.saveProviders).toHaveBeenLastCalledWith(state().providers)
})

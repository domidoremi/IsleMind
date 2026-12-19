import { invalidateProviderUsage, queryProviderUsage } from './providerUsageRuntime'
import { createProviderUsageQueryConfiguration, PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'

const mockRequest = jest.fn()
const mockGetProviderCredential = jest.fn()
const mockGetCredentialGroupCredential = jest.fn()
jest.mock('./providerTransport', () => ({ providerTransport: { request: (...args: unknown[]) => mockRequest(...args) } }))
jest.mock('./secureCredentialStorage', () => ({
  providerCredentialStorage: {
    getProviderCredential: (...args: unknown[]) => mockGetProviderCredential(...args),
    getCredentialGroupCredential: (...args: unknown[]) => mockGetCredentialGroupCredential(...args),
  },
}))
const provider: AIProvider = {
  id: 'usage-fixture', name: 'Fixture', type: 'openai-compatible', enabled: true,
  apiKey: '', baseUrl: 'https://example.test/v1', models: ['fixture-model'],
  credentialGroups: [{ id: 'alternate', label: 'Alternate', enabled: true, apiKey: '' }],
  usageQueryConfiguration: createProviderUsageQueryConfiguration(true, [
    { ...PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE, path: '/usage-a' },
    { ...PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE, path: '/usage-b' },
  ]),
}
beforeEach(() => {
  invalidateProviderUsage()
  mockRequest.mockReset()
  mockGetProviderCredential.mockReset().mockResolvedValue('fixture-primary')
  mockGetCredentialGroupCredential.mockReset().mockResolvedValue('fixture-alternate')
})

it('bounds actual transport attempts across all recipes and credentials', async () => {
  mockRequest.mockRejectedValue(new Error('fixture network failure'))
  expect(await queryProviderUsage(provider, { maxAttempts: 1 })).toBeNull()
  expect(mockRequest).toHaveBeenCalledTimes(1)
  expect(String(mockRequest.mock.calls[0][0])).toBe('https://example.test/usage-a')
})

it('returns the real numeric quota without making an additional request', async () => {
  mockRequest.mockResolvedValue(new Response('{"remaining":12.5,"unit":"USD"}', { status: 200 }))
  expect(await queryProviderUsage(provider, { forceRefresh: true, maxAttempts: 1 })).toMatchObject({ remaining: 12.5, unit: 'USD' })
  expect(mockRequest).toHaveBeenCalledTimes(1)
})

const singleRecipeProvider: AIProvider = {
  ...provider,
  credentialGroups: [],
  usageQueryConfiguration: createProviderUsageQueryConfiguration(true, [PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE]),
}

function deferred<Value>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void
  const promise = new Promise<Value>(fulfill => { resolve = fulfill })
  return { promise, resolve }
}

function cancelDuringRequest(caller: AbortController): Promise<void> {
  return new Promise(resolve => {
    mockRequest.mockImplementationOnce((_input: unknown, init: RequestInit) => {
      init.signal?.addEventListener('abort', () => { resolve() }, { once: true })
      caller.abort()
      return Promise.reject(Object.assign(new Error('Synthetic cancellation'), { name: 'AbortError' }))
    })
  })
}

it('does not cache an empty quota when the last request is cancelled', async () => {
  const caller = new AbortController()
  const cancelled = cancelDuringRequest(caller)
  await expect(queryProviderUsage(singleRecipeProvider, { signal: caller.signal })).resolves.toBeNull()
  await cancelled
  mockRequest.mockResolvedValue(new Response('{"remaining":7}', { status: 200 }))
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 7 })
  expect(mockRequest).toHaveBeenCalledTimes(2)
})

it('keeps the previous quota when a forced refresh is cancelled', async () => {
  mockRequest.mockResolvedValueOnce(new Response('{"remaining":12.5}', { status: 200 }))
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 12.5 })
  const caller = new AbortController()
  const cancelled = cancelDuringRequest(caller)
  await expect(queryProviderUsage(singleRecipeProvider, { forceRefresh: true, signal: caller.signal })).resolves.toBeNull()
  await cancelled
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 12.5 })
  expect(mockRequest).toHaveBeenCalledTimes(2)
})

it('keeps the previous quota when credential loading finishes after cancellation', async () => {
  mockRequest.mockResolvedValueOnce(new Response('{"remaining":12.5}', { status: 200 }))
  await queryProviderUsage(singleRecipeProvider)
  const caller = new AbortController()
  mockGetProviderCredential.mockImplementationOnce(async () => {
    caller.abort()
    return null
  })
  await expect(queryProviderUsage(singleRecipeProvider, { forceRefresh: true, signal: caller.signal })).resolves.toBeNull()
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 12.5 })
  expect(mockRequest).toHaveBeenCalledTimes(1)
})

it('still caches an uncancelled unsupported endpoint result', async () => {
  mockRequest.mockRejectedValue(new Error('Synthetic unsupported endpoint'))
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toBeNull()
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toBeNull()
  expect(mockRequest).toHaveBeenCalledTimes(1)
})

it('does not let an invalidated request overwrite a newer provider quota', async () => {
  const oldResponse = deferred<Response>()
  const oldRequestStarted = deferred<void>()
  mockRequest.mockImplementationOnce(() => {
    oldRequestStarted.resolve(undefined)
    return oldResponse.promise
  }).mockResolvedValueOnce(new Response('{"remaining":23}', { status: 200 }))

  const oldQuery = queryProviderUsage(singleRecipeProvider)
  await oldRequestStarted.promise
  invalidateProviderUsage(singleRecipeProvider.id)
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 23 })

  oldResponse.resolve(new Response('{"remaining":4}', { status: 200 }))
  await expect(oldQuery).resolves.toBeNull()
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 23 })
  expect(mockRequest).toHaveBeenCalledTimes(2)
})

it('does not refill an invalidated cache when an old request finishes after global invalidation', async () => {
  const oldResponse = deferred<Response>()
  const oldRequestStarted = deferred<void>()
  mockRequest.mockImplementationOnce(() => {
    oldRequestStarted.resolve(undefined)
    return oldResponse.promise
  }).mockResolvedValueOnce(new Response('{"remaining":31}', { status: 200 }))

  const oldQuery = queryProviderUsage(singleRecipeProvider)
  await oldRequestStarted.promise
  invalidateProviderUsage()
  oldResponse.resolve(new Response('{"remaining":5}', { status: 200 }))
  await expect(oldQuery).resolves.toBeNull()

  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 31 })
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 31 })
  expect(mockRequest).toHaveBeenCalledTimes(2)
})

it('does not cache missing credentials when their load finishes after provider invalidation', async () => {
  const oldCredential = deferred<string | null>()
  const credentialLoadStarted = deferred<void>()
  mockGetProviderCredential.mockImplementationOnce(() => {
    credentialLoadStarted.resolve(undefined)
    return oldCredential.promise
  })
  mockRequest.mockResolvedValueOnce(new Response('{"remaining":17}', { status: 200 }))

  const oldQuery = queryProviderUsage(singleRecipeProvider)
  await credentialLoadStarted.promise
  invalidateProviderUsage(singleRecipeProvider.id)
  oldCredential.resolve(null)
  await expect(oldQuery).resolves.toBeNull()
  expect(mockRequest).not.toHaveBeenCalled()

  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 17 })
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 17 })
  expect(mockGetProviderCredential).toHaveBeenCalledTimes(2)
  expect(mockRequest).toHaveBeenCalledTimes(1)
})

it('keeps another provider in-flight result and cache when only one provider is invalidated', async () => {
  const otherProvider: AIProvider = { ...singleRecipeProvider, id: 'other-usage-fixture' }
  const oldResponse = deferred<Response>()
  const otherResponse = deferred<Response>()
  const oldRequestStarted = deferred<void>()
  const otherRequestStarted = deferred<void>()
  mockRequest.mockImplementationOnce(() => {
    oldRequestStarted.resolve(undefined)
    return oldResponse.promise
  }).mockImplementationOnce(() => {
    otherRequestStarted.resolve(undefined)
    return otherResponse.promise
  })

  const oldQuery = queryProviderUsage(singleRecipeProvider)
  await oldRequestStarted.promise
  const otherQuery = queryProviderUsage(otherProvider)
  await otherRequestStarted.promise
  invalidateProviderUsage(singleRecipeProvider.id)
  oldResponse.resolve(new Response('{"remaining":3}', { status: 200 }))
  otherResponse.resolve(new Response('{"remaining":41}', { status: 200 }))

  await expect(oldQuery).resolves.toBeNull()
  await expect(otherQuery).resolves.toMatchObject({ remaining: 41 })
  await expect(queryProviderUsage(otherProvider)).resolves.toMatchObject({ remaining: 41 })
  expect(mockRequest).toHaveBeenCalledTimes(2)
})

it('keeps a cached provider whose ID contains the invalidated provider ID as a colon prefix', async () => {
  const alternateProvider: AIProvider = { ...singleRecipeProvider, id: 'usage-fixture:alternate' }
  mockRequest.mockResolvedValueOnce(new Response('{"remaining":11}', { status: 200 }))
    .mockResolvedValueOnce(new Response('{"remaining":37}', { status: 200 }))
    .mockResolvedValueOnce(new Response('{"remaining":19}', { status: 200 }))
    .mockRejectedValue(new Error('Unexpected quota cache miss'))

  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 11 })
  await expect(queryProviderUsage(alternateProvider)).resolves.toMatchObject({ remaining: 37 })
  expect(mockRequest).toHaveBeenCalledTimes(2)

  invalidateProviderUsage(singleRecipeProvider.id)
  await expect(queryProviderUsage(alternateProvider)).resolves.toMatchObject({ remaining: 37 })
  expect(mockRequest).toHaveBeenCalledTimes(2)

  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 19 })
  expect(mockRequest).toHaveBeenCalledTimes(3)
  await expect(queryProviderUsage(singleRecipeProvider)).resolves.toMatchObject({ remaining: 19 })
  await expect(queryProviderUsage(alternateProvider)).resolves.toMatchObject({ remaining: 37 })
  expect(mockRequest).toHaveBeenCalledTimes(3)
})

it('does not try fallback or replace a newer quota when an invalidated request returns an HTTP error', async () => {
  const oldResponse = deferred<Response>()
  const oldRequestStarted = deferred<void>()
  mockRequest.mockImplementationOnce(() => {
    oldRequestStarted.resolve(undefined)
    return oldResponse.promise
  }).mockResolvedValueOnce(new Response('{"remaining":29}', { status: 200 }))
    .mockRejectedValue(new Error('Unexpected stale fallback'))

  const oldQuery = queryProviderUsage(provider)
  await oldRequestStarted.promise
  invalidateProviderUsage(provider.id)
  await expect(queryProviderUsage(provider)).resolves.toMatchObject({ remaining: 29 })

  oldResponse.resolve(new Response('{"error":"outdated credentials"}', { status: 401 }))
  await expect(oldQuery).resolves.toBeNull()
  expect(mockRequest).toHaveBeenCalledTimes(2)
  await expect(queryProviderUsage(provider)).resolves.toMatchObject({ remaining: 29 })
  expect(mockRequest).toHaveBeenCalledTimes(2)
})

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

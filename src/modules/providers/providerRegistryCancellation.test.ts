import { createProviderRegistry } from './providerRegistry'

const registry = createProviderRegistry({
  translate: (_key, _variables, fallback) => fallback ?? 'local fixture',
  configurationIssue: () => null,
  resolveModelAccess: () => ({ allowed: true }),
  fetch: jest.fn() as unknown as typeof fetch,
})
const input = { baseUrl: 'https://probe.invalid/v1', apiKey: 'local-placeholder', name: 'Local probe' }

it('rejects an already cancelled interface probe without calling its transport', async () => {
  const abort = new AbortController()
  const reason = new Error('cancel before dispatch')
  abort.abort(reason)
  const fetcher = jest.fn()
  await expect(registry.probeProviderPreset(input, { fetch: fetcher as unknown as typeof fetch, signal: abort.signal })).rejects.toBe(reason)
  expect(fetcher).not.toHaveBeenCalled()
})

it('stops protocol fallback when a pending interface probe is cancelled', async () => {
  const abort = new AbortController()
  const reason = new Error('cancel active dispatch')
  const fetcher = jest.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error('transport abort')); return }
    options.signal?.addEventListener('abort', () => reject(new Error('transport abort')), { once: true })
  }))
  const probing = registry.probeProviderPreset(input, { fetch: fetcher as unknown as typeof fetch, signal: abort.signal })
  const outcome = probing.catch(error => error)
  expect(fetcher).toHaveBeenCalledTimes(1)
  abort.abort(reason)
  expect(await outcome).toBe(reason)
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('cancels a locked catalog reader without accepting late parsing as success', async () => {
  const abort = new AbortController()
  const reading = Promise.withResolvers<void>()
  const cancel = jest.fn()
  const body = new ReadableStream<Uint8Array>({ pull() { reading.resolve() }, cancel }, { highWaterMark: 0 })
  const response = new Response(null, { status: 200 })
  Object.defineProperty(response, 'body', { value: body })
  const fetcher = jest.fn(async () => response)
  const probing = registry.probeProviderPreset(input, { fetch: fetcher as unknown as typeof fetch, signal: abort.signal })
  const outcome = probing.catch(error => error)
  await reading.promise
  const reason = new Error('cancel response parsing')
  abort.abort(reason)
  expect(await outcome).toBe(reason)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(body.locked).toBe(false)
  expect(fetcher).toHaveBeenCalledTimes(1)
})

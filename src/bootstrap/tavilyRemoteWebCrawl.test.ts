import { MAX_PROVIDER_RESPONSE_CHARACTERS } from '@/modules/providers'
import { createTavilyRemoteWebCrawlPort } from './tavilyRemoteWebCrawl'

const input = {
  url: 'https://example.com/article',
  maxDepth: 0,
  maxPages: 2,
  maxBytes: 100_000,
  maxPageBytes: 50_000,
  maxTextCharsPerPage: 50_000,
  maxTotalTextChars: 80_000,
  sameOriginOnly: true as const,
}

function port(fetch: typeof globalThis.fetch) {
  return createTavilyRemoteWebCrawlPort({
    fetch,
    resolveConfiguration: async () => ({ enabled: true, apiKey: 'synthetic-key' }),
  })
}

it('rejects an oversized JSON response before parsing and reports a size limit', async () => {
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const response = new Response(null, {
    headers: { 'Content-Length': String(MAX_PROVIDER_RESPONSE_CHARACTERS * 4 + 1) },
  })
  Object.defineProperty(response, 'body', { value: { cancel } })
  const fetch = jest.fn().mockResolvedValue(response)

  await expect(port(fetch).crawl(input, { signal: new AbortController().signal, timeoutMs: 1_000 }))
    .rejects.toMatchObject({ name: 'BuiltInCapabilityPolicyError', code: 'size_limit_exceeded' })
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('cancels an unread failed response without waiting for cleanup', async () => {
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const text = jest.fn()
  const response = Object.assign(new Response(null, { status: 503 }), { text })
  Object.defineProperty(response, 'body', { value: { cancel } })
  const fetch = jest.fn().mockResolvedValue(response)

  await expect(port(fetch).crawl(input, { signal: new AbortController().signal, timeoutMs: 1_000 }))
    .rejects.toMatchObject({ name: 'BuiltInCapabilityPolicyError', code: 'execution_failed', retryable: true })
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(text).not.toHaveBeenCalled()
})

it('cancels and unlocks a stalled JSON response on caller abort', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull() { started.resolve() },
    cancel,
  }, { highWaterMark: 0 })
  const response = new Response(null)
  Object.defineProperty(response, 'body', { value: body })
  const fetch = jest.fn().mockResolvedValue(response)
  const pending = port(fetch).crawl(input, { signal: controller.signal, timeoutMs: 1_000 })

  await started.promise
  controller.abort(new Error('crawl cancelled'))
  await expect(pending).rejects.toMatchObject({ message: 'crawl cancelled' })
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(body.locked).toBe(false)
})

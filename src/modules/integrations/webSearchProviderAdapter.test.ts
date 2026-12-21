import { createWebSearchProviderAdapter, type WebSearchProviderConfiguration } from './webSearchProviderAdapter'
import { MAX_PROVIDER_RESPONSE_CHARACTERS } from '@/modules/providers'

const signal = () => new AbortController().signal
const emptyRss = '<rss><channel><title>Search</title></channel></rss>'
const resultHtml = '<html><body><div class="result__body"><a class="result__a" href="https://example.com/result">IsleMind release</a><a class="result__snippet">IsleMind release details</a></div></body></html>'

function adapter(fetch: jest.Mock, provider: WebSearchProviderConfiguration = { provider: 'islemind' }) {
  return createWebSearchProviderAdapter({ resolveConfiguration: async () => provider, fetch })
}

it('does not turn a service error in an HTTP 200 envelope into no results', async () => {
  const fetch = jest.fn().mockResolvedValue(Object.assign(new Response(), {
    text: async () => JSON.stringify({ error: { message: 'private service diagnostics' } }),
  }))
  await expect(adapter(fetch, { provider: 'custom', endpoint: 'https://search.example.com' })
    .search({ query: 'test' }, { signal: signal() }))
    .rejects.toMatchObject({ code: 'service_rejected', retryable: false, stage: 'response' })
})

it('distinguishes a response-body network failure from invalid JSON', async () => {
  const fetch = jest.fn().mockResolvedValue(Object.assign(new Response(), {
    text: async () => { throw Object.assign(new TypeError('terminated'), { cause: { code: 'ECONNRESET' } }) },
  }))
  await expect(adapter(fetch, { provider: 'custom', endpoint: 'https://search.example.com' })
    .search({ query: 'test' }, { signal: signal() }))
    .rejects.toMatchObject({ code: 'network_failed', retryable: true, stage: 'response' })
})

it('classifies invalid JSON as malformed data, including fetch errors from another realm', async () => {
  const fetch = jest.fn().mockResolvedValue(new Response('not JSON'))
  await expect(adapter(fetch, { provider: 'custom', endpoint: 'https://search.example.com' })
    .search({ query: 'test' }, { signal: signal() }))
    .rejects.toMatchObject({ code: 'malformed_response', retryable: false, stage: 'response' })
})

it('rejects an oversized JSON response before parsing and cancels its body', async () => {
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const json = jest.fn(async () => ({ results: [{ title: 'unexpected' }] }))
  const response = new Response(null, {
    headers: { 'Content-Length': String(MAX_PROVIDER_RESPONSE_CHARACTERS * 4 + 1) },
  })
  Object.defineProperty(response, 'body', { value: { cancel } })
  Object.defineProperty(response, 'json', { value: json })
  const fetch = jest.fn().mockResolvedValue(response)
  await expect(adapter(fetch, { provider: 'custom', endpoint: 'https://search.example.com' })
    .search({ query: 'test' }, { signal: signal() }))
    .rejects.toMatchObject({ code: 'malformed_response', retryable: false, stage: 'response' })
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(json).not.toHaveBeenCalled()
})

it.each([
  ['ENOTFOUND', 'dns_failed', true],
  ['CERT_HAS_EXPIRED', 'tls_failed', false],
  ['ECONNRESET', 'network_failed', true],
])('preserves %s instead of claiming no results', async (code, expected, retryable) => {
  const fetch = jest.fn().mockRejectedValue(Object.assign(new TypeError('private URL and credentials'), { cause: { code } }))
  await expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() }))
    .rejects.toMatchObject({ code: expected, retryable, provider: 'islemind', service: 'bing-rss', stage: 'request' })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('preserves status and Retry-After without exposing a response body', async () => {
  const fetch = jest.fn().mockResolvedValue(new Response('private response', { status: 429, headers: { 'Retry-After': '30' } }))
  await expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() }))
    .rejects.toMatchObject({ code: 'http_failed', status: 429, retryable: true, retryAfterMs: 30000 })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each([
  ['HTTP error', { status: 403 }],
  ['oversize response', { headers: { 'Content-Length': '512001' } }],
] as const)('releases the unread %s before fallback without waiting on cleanup', async (_case, init) => {
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const primary = Object.assign(new Response('', init), { text: jest.fn() })
  Object.defineProperty(primary, 'body', { value: { cancel } })
  const fetch = jest.fn().mockResolvedValueOnce(primary).mockResolvedValueOnce(new Response(resultHtml))
  await expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })).resolves.toMatchObject({ ok: true })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[1])
  expect(primary.text).not.toHaveBeenCalled()
})

it('bounds streamed RSS before allocating the whole body and continues without awaiting cancellation', async () => {
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const reader = {
    read: jest.fn()
      .mockResolvedValueOnce({ done: false, value: new Uint8Array(256_000) })
      .mockResolvedValueOnce({ done: false, value: new Uint8Array(256_001) })
      .mockResolvedValueOnce({ done: false, value: new Uint8Array(1) }),
    cancel,
    releaseLock: jest.fn(),
  }
  const primary = Object.assign(new Response(''), { text: jest.fn() })
  Object.defineProperty(primary, 'body', { value: { getReader: () => reader } })
  const fetch = jest.fn().mockResolvedValueOnce(primary).mockResolvedValueOnce(new Response(resultHtml))

  await expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })).resolves.toMatchObject({ ok: true })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(reader.read).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(reader.releaseLock).toHaveBeenCalledTimes(1)
  expect(primary.text).not.toHaveBeenCalled()
})

it('preserves UTF-8 characters split across bounded RSS chunks', async () => {
  const rss = '<rss><channel><item><title>東京の検索結果</title><link>https://example.com/result</link></item></channel></rss>'
  const bytes = new TextEncoder().encode(rss)
  const firstMultibyteSequence = bytes.findIndex(byte => byte >= 0xe0 && byte <= 0xef)
  const splitAt = firstMultibyteSequence + 1
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, splitAt))
      controller.enqueue(bytes.slice(splitAt))
      controller.close()
    },
  })
  const fetch = jest.fn().mockResolvedValue(new Response(body))

  await expect(adapter(fetch).search({ query: '検索結果' }, { signal: signal() })).resolves.toMatchObject({
    ok: true,
    results: [{ title: '東京の検索結果', url: 'https://example.com/result' }],
  })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('distinguishes a valid empty response from malformed data', async () => {
  const fetch = jest.fn().mockResolvedValueOnce(new Response(emptyRss)).mockResolvedValueOnce(new Response('<html><body>No results.</body></html>'))
  await expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })).resolves.toMatchObject({ code: 'no_results' })
  const malformed = jest.fn().mockResolvedValue(new Response('not RSS or HTML'))
  await expect(adapter(malformed).search({ query: 'IsleMind release' }, { signal: signal() })).rejects.toMatchObject({ code: 'malformed_response' })
})

it('retains caller cancellation and never attempts fallback', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled by caller')
  const fetch = jest.fn(async () => { controller.abort(reason); throw reason })
  await expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: controller.signal })).rejects.toBe(reason)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('reports attempt timeouts distinctly after bounded fallback', async () => {
  jest.useFakeTimers()
  try {
    const fetch = jest.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    }))
    const pending = expect(adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })).rejects.toMatchObject({ code: 'timed_out', retryable: true })
    await jest.runAllTimersAsync()
    await pending
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally { jest.useRealTimers() }
})

it('starts fallback on time and discards a late response when fetch ignores abort', async () => {
  jest.useFakeTimers()
  try {
    const late = Promise.withResolvers<Response>()
    const cancel = jest.fn().mockRejectedValue(new Error('already closed'))
    const primary = Object.assign(new Response(''), { text: jest.fn() })
    Object.defineProperty(primary, 'body', { value: { cancel } })
    const fetch = jest.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce(new Response(resultHtml))
    const search = adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })
    await jest.advanceTimersByTimeAsync(2500)
    const callsAtDeadline = fetch.mock.calls.length
    late.resolve(primary)
    await expect(search).resolves.toMatchObject({ ok: true })
    expect(callsAtDeadline).toBe(2)
    expect(primary.text).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)
  } finally { jest.useRealTimers() }
})

function stalledSearchStream() {
  const started = Promise.withResolvers<void>()
  const cancel = jest.fn(() => new Promise<void>(() => undefined))
  const body = new ReadableStream<Uint8Array>({
    pull() { started.resolve() },
    cancel,
  }, { highWaterMark: 0 })
  const response = new Response()
  Object.defineProperty(response, 'body', { value: body })
  return { body, cancel, started: started.promise, response }
}

it('cancels and unlocks a stalled search stream on caller abort without trying fallback', async () => {
  const controller = new AbortController()
  const reason = new Error('search dismissed')
  const stream = stalledSearchStream()
  const fetch = jest.fn().mockResolvedValue(stream.response)
  const search = adapter(fetch).search({ query: 'IsleMind release' }, { signal: controller.signal })
  await stream.started
  expect(stream.body.locked).toBe(true)
  controller.abort(reason)
  await expect(search).rejects.toBe(reason)
  expect(stream.cancel).toHaveBeenCalledTimes(1)
  expect(stream.cancel).toHaveBeenCalledWith(reason)
  expect(stream.body.locked).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('cancels and unlocks both stalled search streams at their respective deadlines', async () => {
  jest.useFakeTimers()
  try {
    const primary = stalledSearchStream()
    const fallback = stalledSearchStream()
    const fetch = jest.fn().mockResolvedValueOnce(primary.response).mockResolvedValueOnce(fallback.response)
    const search = adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })
    const check = expect(search).rejects.toMatchObject({ code: 'timed_out', stage: 'response', retryable: true })
    await jest.runAllTimersAsync()
    await check
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const stream of [primary, fallback]) {
      expect(stream.cancel).toHaveBeenCalledTimes(1)
      expect(stream.body.locked).toBe(false)
    }
    expect(primary.cancel.mock.invocationCallOrder[0]).toBeLessThan(fetch.mock.invocationCallOrder[1])
    expect(jest.getTimerCount()).toBe(0)
  } finally { jest.useRealTimers() }
})

it('stops waiting for a stalled response body on caller cancellation without trying fallback', async () => {
  const controller = new AbortController()
  const reason = new Error('search dismissed')
  const body = Promise.withResolvers<string>()
  const started = Promise.withResolvers<void>()
  const response = Object.assign(new Response(), { text: () => { started.resolve(); return body.promise } })
  const fetch = jest.fn().mockResolvedValue(response)
  const search = adapter(fetch).search({ query: 'IsleMind release' }, { signal: controller.signal })
  try {
    await started.promise
    controller.abort(reason)
    await expect(search).rejects.toBe(reason)
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally { body.resolve(emptyRss) }
})

it('reports a response timeout if both services stall while reading the body', async () => {
  jest.useFakeTimers()
  const body = Promise.withResolvers<string>()
  try {
    const fetch = jest.fn(async () => Object.assign(new Response(), { text: () => body.promise }))
    const search = adapter(fetch).search({ query: 'IsleMind release' }, { signal: signal() })
    const check = expect(search).rejects.toMatchObject({ code: 'timed_out', stage: 'response', retryable: true })
    await jest.runAllTimersAsync()
    await check
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(jest.getTimerCount()).toBe(0)
  } finally {
    body.resolve(emptyRss)
    jest.useRealTimers()
  }
})

it('rejects known browser-incompatible pages before any HTTP request', async () => {
  const fetch = jest.fn()
  const browser = createWebSearchProviderAdapter({ platform: 'web', fetch, resolveConfiguration: async () => ({ provider: 'islemind' }) })
  await expect(browser.search({ query: 'test' }, { signal: signal() })).rejects.toMatchObject({ code: 'browser_transport_required', retryable: false, stage: 'transport' })
  expect(fetch).not.toHaveBeenCalled()
})

it('uses only the explicitly configured browser search service, without a proxy or UA override', async () => {
  const fetch = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Object.assign(new Response(), {
    text: async () => JSON.stringify({ results: [{ title: 'test', url: 'https://example.com/result' }] }),
  }))
  const browser = createWebSearchProviderAdapter({ platform: 'web', fetch,
    resolveConfiguration: async () => ({ provider: 'custom', endpoint: 'https://search.example.com/?q={query}&count={limit}' }) })
  await expect(browser.search({ query: '中文 & test', limit: 2 }, { signal: signal() })).resolves.toMatchObject({ ok: true })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][0]).toBe('https://search.example.com/?q=%E4%B8%AD%E6%96%87%20%26%20test&count=2')
  expect(fetch.mock.calls[0][1]?.headers).toBeUndefined()
})

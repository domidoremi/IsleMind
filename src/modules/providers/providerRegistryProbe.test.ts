import { createProviderRegistry, PROVIDER_PRESETS } from './providerRegistry'

const registry = createProviderRegistry({
  translate: (key) => key,
  configurationIssue: () => null,
  resolveModelAccess: () => ({ allowed: true }),
  fetch: jest.fn() as unknown as typeof fetch,
})
const apiKey = 'synthetic-protocol-probe'
const input = { baseUrl: 'https://relay.invalid/v1', apiKey }
const response = (body: unknown, ok = true) => ({
  ok, status: ok ? 200 : 404, text: async () => JSON.stringify(body),
}) as Response
function stalledResponse(reading: () => void, cancel: () => void): Response {
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({ pull() { reading() }, cancel }, { highWaterMark: 0 })
  const result = new Response(null, { status: 200 })
  Object.defineProperty(result, 'body', { value: body })
  return result
}
const probe = (baseUrl: string, fetcher: jest.Mock, name?: string) => registry.probeProviderPreset({ baseUrl, apiKey, name }, { fetch: fetcher as typeof fetch })

describe('host identity boundaries', () => {
  it.each([
    'https://relay.invalid/path/api.openai.com/v1',
    'https://relay.invalid/v1?next=https://api.anthropic.com',
    'https://relay.invalid/v1#generativelanguage.googleapis.com',
    'https://api.openai.com.relay.invalid/v1',
    'https://notapi.openai.com/v1',
    'https://models.github.ai.relay.invalid/inference',
  ])('does not identify a supplier from misleading URL text: %s', baseUrl => {
    expect(registry.detectProviderPreset({ baseUrl }).presetId).toBe('custom-endpoint')
  })

  it.each(PROVIDER_PRESETS.filter(item => item.baseUrl && item.hostPatterns.length))('recognizes the preset endpoint for $id', item => {
    expect(registry.detectProviderPreset({ baseUrl: item.baseUrl }).presetId).toBe(item.id)
  })

  it.each([
    ['https://new-api.abrdns.com/', 'newapi'],
    ['https://tenant.openai.azure.com/openai/v1', 'azure-openai'],
    ['https://us-central1-aiplatform.googleapis.com', 'vertex-ai'],
    ['https://api.openai.com:8443/v1', 'openai'],
    ['http://ollama:11434/v1', 'ollama'],
    ['http://127.0.0.1:1234/v1', 'lm-studio'],
  ])('retains compatible host conventions for %s', (baseUrl, presetId) => {
    expect(registry.detectProviderPreset({ baseUrl }).presetId).toBe(presetId)
  })
})

it('uses native Anthropic authentication first for its official host', async () => {
  const fetcher = jest.fn(async (_url, init) => response({ data: [{ id: 'claude-fixture' }], has_more: false }, init.headers['x-api-key'] === apiKey))
  expect(await probe('https://api.anthropic.com/v1', fetcher)).toMatchObject({ ok: true, presetId: 'anthropic', endpoint: 'https://api.anthropic.com/v1/models' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0][1].headers).toMatchObject({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })
  expect(fetcher.mock.calls[0][1].headers.Authorization).toBeUndefined()
})

it('uses Google authentication first for its official host', async () => {
  const fetcher = jest.fn(async (_url, init) => response({ models: [{ name: 'models/gemini-fixture' }] }, init.headers['x-goog-api-key'] === apiKey))
  expect(await probe('https://generativelanguage.googleapis.com/v1beta', fetcher)).toMatchObject({ ok: true, presetId: 'google' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

describe('normalized detection configuration', () => {
  it.each([
    ['https://api.openai.com', 'openai', 'https://api.openai.com/v1', 'Authorization', 'Bearer ' + apiKey, { data: [{ id: 'fixture-model' }] }],
    ['https://api.openai.com/v1/chat/completions', 'openai', 'https://api.openai.com/v1', 'Authorization', 'Bearer ' + apiKey, { data: [{ id: 'fixture-model' }] }],
    ['https://api.anthropic.com', 'anthropic', 'https://api.anthropic.com/v1', 'x-api-key', apiKey, { data: [{ id: 'fixture-model' }] }],
    ['https://generativelanguage.googleapis.com', 'google', 'https://generativelanguage.googleapis.com/v1beta', 'x-goog-api-key', apiKey, { models: [{ name: 'models/gemini-fixture' }] }],
    ['https://relay.invalid/anthropic', 'custom-endpoint', 'https://relay.invalid/anthropic/v1', 'anthropic-version', '2023-06-01', { data: [{ id: 'fixture-model' }] }],
  ] as const)('returns a usable base address for %s', async (baseUrl, presetId, normalizedBase, header, value, body) => {
    const fetcher = jest.fn(async (url, init) => response(body, url === normalizedBase + '/models' && init.headers[header] === value))
    expect(await probe(baseUrl, fetcher)).toMatchObject({ ok: true, presetId, baseUrl: normalizedBase })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('uses the compatible root route for an unknown connection named OpenAI', async () => {
    const fetcher = jest.fn(async (url, init) => response({ data: [{ id: 'fixture-model' }] }, url === input.baseUrl + '/models' && !init.headers['anthropic-version']))
    expect(await probe('https://relay.invalid', fetcher, 'Personal OpenAI')).toMatchObject({ ok: true, presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: input.baseUrl })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

it('does not accept a Google catalog as proof of OpenAI compatibility', async () => {
  const fetcher = jest.fn(async (_url: string, _init: RequestInit) => response({ models: [{ name: 'models/gemini-fixture' }] }))
  expect(await probe(input.baseUrl, fetcher)).toMatchObject({ ok: true, presetId: 'google' })
  expect(new Headers(fetcher.mock.calls.at(-1)![1].headers).get('x-goog-api-key')).toBe(apiKey)
})

it('does not preserve an incompatible native supplier inferred only from the name', async () => {
  const fetcher = jest.fn(async () => response({ data: [{ id: 'fixture-model' }] }))
  expect(await probe(input.baseUrl, fetcher, 'Personal Claude')).toMatchObject({ ok: true, presetId: 'custom-endpoint', wireProtocol: 'openai-compatible' })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('keeps a detected compatible Anthropic protocol when the name contains OpenAI', async () => {
  const fetcher = jest.fn(async (_url, init) => response({ data: [{ id: 'fixture-model' }] }, !!init.headers['anthropic-version']))
  expect(await probe(input.baseUrl, fetcher, 'My OpenAI relay')).toMatchObject({ ok: true, presetId: 'custom-endpoint', wireProtocol: 'anthropic-compatible' })
})

it.each([
  { data: ['not-a-model-object'] },
  { data: [{ name: 'missing-id' }] },
  { data: [{ id: ' ' }] },
  { data: [{ id: 'invalid\nmodel' }] },
  { data: [], error: { message: 'access denied' } },
  { models: [{ id: 'wrong-google-field' }] },
])('rejects malformed model listings: %j', async body => {
  const fetcher = jest.fn(async () => response(body))
  expect(await probe(input.baseUrl, fetcher)).toMatchObject({ ok: false })
})

it('accepts a valid empty compatible catalog without sending a generation request', async () => {
  const fetcher = jest.fn(async (_url: string, _init: RequestInit) => response({ data: [] }))
  expect(await probe(input.baseUrl, fetcher)).toMatchObject({ ok: true, presetId: 'custom-endpoint' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher.mock.calls[0]).toEqual([input.baseUrl + '/models', expect.objectContaining({ method: 'GET', redirect: 'error' })])
  expect(fetcher.mock.calls[0][1].body).toBeUndefined()
})

it('can identify native Anthropic header authentication on a custom host', async () => {
  const fetcher = jest.fn(async (_url, init) => response({ data: [{ id: 'claude-fixture' }] }, init.headers['x-api-key'] === apiKey))
  expect(await probe(input.baseUrl, fetcher)).toMatchObject({ ok: true, presetId: 'anthropic' })
})

it('keeps the NewAPI identity when its named compatible candidate succeeds', async () => {
  const fetcher = jest.fn(async () => response({ data: [{ id: 'fixture-model' }] }))
  expect(await probe('https://relay.invalid', fetcher, 'NewAPI / OneAPI')).toMatchObject({ ok: true, presetId: 'newapi', endpoint: 'https://relay.invalid/v1/models' })
})

it('cancels a stalled catalog reader when the deadline expires', async () => {
  jest.useFakeTimers()
  try {
    const reading = jest.fn()
    const cancel = jest.fn()
    const response = stalledResponse(reading, cancel)
    const fetcher = jest.fn(async () => response)
    const outcome = registry.probeProviderPreset(input, { fetch: fetcher as unknown as typeof fetch, timeoutMs: 25 })
    await jest.advanceTimersByTimeAsync(24)
    expect(reading).toHaveBeenCalled()
    expect(response.body?.locked).toBe(true)
    await jest.advanceTimersByTimeAsync(1)
    await expect(outcome).resolves.toMatchObject({ ok: false })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(response.body?.locked).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  } finally { jest.useRealTimers() }
})

it('disposes headers delivered after a probe deadline', async () => {
  jest.useFakeTimers()
  try {
    let returnHeaders!: (response: Response) => void
    const cancel = jest.fn(() => Promise.resolve())
    const fetcher = jest.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { returnHeaders = resolve }))
      .mockImplementation(async () => response({ data: [{ id: 'fallback-model' }] }))
    const outcome = registry.probeProviderPreset(
      { baseUrl: 'https://api.anthropic.com/v1', apiKey },
      { fetch: fetcher as unknown as typeof fetch, timeoutMs: 25 },
    )
    await jest.advanceTimersByTimeAsync(25)
    await expect(outcome).resolves.toMatchObject({ ok: true })
    const lateResponse = response({ data: [{ id: 'late-model' }] })
    Object.defineProperty(lateResponse, 'body', { value: { cancel } })
    returnHeaders(lateResponse)
    await jest.advanceTimersByTimeAsync(0)
    expect(cancel).toHaveBeenCalledTimes(1)
  } finally { jest.useRealTimers() }
})

it('rejects cancellation promptly and releases a locked catalog reader', async () => {
  const abort = new AbortController(), reason = new Error('cancel catalog read')
  const reading = Promise.withResolvers<void>()
  const cancel = jest.fn()
  const response = stalledResponse(() => reading.resolve(), cancel)
  const fetcher = jest.fn(async () => response)
  const outcome = registry.probeProviderPreset(input, { fetch: fetcher as unknown as typeof fetch, signal: abort.signal }).catch(error => error)
  await reading.promise
  abort.abort(reason)
  expect(await outcome).toBe(reason)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(response.body?.locked).toBe(false)
  expect(fetcher).toHaveBeenCalledTimes(1)
})

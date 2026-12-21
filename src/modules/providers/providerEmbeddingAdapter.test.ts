import { ReadableStream } from 'node:stream/web'
import { AbortController as NativeAbortController, AbortSignal as NativeAbortSignal } from 'abort-controller'
import { installAbortSignalPatch } from 'expo/src/winter/AbortSignal'
import type { AIProvider } from '@/types/providerContracts'
import { createProviderEmbeddingAdapter, type ProviderEmbeddingAdapterDependencies } from './providerEmbeddingAdapter'
import { MAX_PROVIDER_RESPONSE_CHARACTERS, ProviderResponseLimitError } from './providerTransportUtils'

const provider: AIProvider = {
  id: 'embedding-fixture',
  type: 'openai-compatible',
  name: 'Embedding fixture',
  apiKey: 'synthetic-key',
  baseUrl: 'https://embedding.invalid/v1',
  models: ['text-embedding-3-small'],
  enabled: true,
}
const originalAbortController = globalThis.AbortController
const originalAbortSignal = globalThis.AbortSignal

beforeEach(() => { jest.useFakeTimers() })
afterEach(() => {
  try { expect(jest.getTimerCount()).toBe(0) }
  finally {
    globalThis.AbortController = originalAbortController
    globalThis.AbortSignal = originalAbortSignal
    jest.useRealTimers()
  }
})

function adapterFor(request: ProviderEmbeddingAdapterDependencies['request']) {
  return createProviderEmbeddingAdapter({
    request,
    timeoutMs: 1000,
    supportsEmbeddings: () => true,
    configurationIssue: () => undefined,
    resolveBaseUrl: () => 'https://embedding.invalid/v1',
    resolveHeaders: () => ({ Authorization: 'Bearer synthetic-key' }),
  })
}

it('returns a valid provider embedding', async () => {
  const adapter = adapterFor(async () => ({
    ok: true,
    text: async () => JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }),
  }) as Response)

  await expect(adapter.embed(provider, 'Synthetic text')).resolves.toEqual({
    embedding: [0.1, 0.2], source: 'provider', model: 'text-embedding-3-small',
  })
})

it('rejects an oversized successful embedding body before JSON parsing', async () => {
  const cancel = jest.fn(async () => undefined)
  const json = jest.fn(async () => ({ data: [{ embedding: [0.1] }] }))
  const response = { ok: true, json, text: jest.fn(), body: { cancel }, headers: { get: () => String(MAX_PROVIDER_RESPONSE_CHARACTERS * 4 + 1) } } as unknown as Response
  await expect(adapterFor(async () => response).embed(provider, 'Synthetic text'))
    .rejects.toBeInstanceOf(ProviderResponseLimitError)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(json).not.toHaveBeenCalled()
})

it.each([429, 503])('preserves an uncancelled HTTP %s response', async status => {
  const adapter = adapterFor(async () => ({
    ok: false, status, text: async () => 'Synthetic provider error',
  }) as Response)

  await expect(adapter.embed(provider, 'Synthetic text')).rejects.toMatchObject({
    name: 'ProviderHttpError', status, responseText: 'Synthetic provider error',
  })
})

function stalledResponse(status: number, signal: AbortSignal, startRead: () => void): Response {
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      const abort = () => stream.error(signal.reason
        ?? Object.assign(new Error('Synthetic body aborted'), { name: 'AbortError' }))
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    },
    pull() { startRead() },
  }, { highWaterMark: 0 })
  return new Response(body as unknown as BodyInit, { status })
}

describe.each(['modern', 'React Native'] as const)(
  '%s embedding lifetime', runtime => {
    beforeEach(() => {
      if (runtime !== 'React Native') return
      globalThis.AbortController = NativeAbortController as unknown as typeof AbortController
      globalThis.AbortSignal = installAbortSignalPatch(NativeAbortSignal as unknown as typeof AbortSignal)
    })

    it.each([200, 429, 503])('reports cancellation while reading an HTTP %s body', async status => {
      const controller = new AbortController()
      let startRead!: () => void
      const reading = new Promise<void>(resolve => { startRead = resolve })
      const request = jest.fn(async (_input: RequestInfo | URL, init: RequestInit | undefined) => {
        const signal = init?.signal
        if (!signal) throw new Error('The fixture requires a cancellation signal')
        return stalledResponse(status, signal, startRead)
      })
      const pending = adapterFor(request).embed(provider, 'Synthetic text', {
        signal: controller.signal,
      })
      const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await reading
      controller.abort()

      await cancelled
      expect(request).toHaveBeenCalledTimes(1)
    })

    it.each([200, 429, 503])('times out an HTTP %s body without a caller signal', async status => {
      const fallback = new AbortController()
      const startRead = jest.fn()
      let requestSignal: AbortSignal | null | undefined
      const request = jest.fn(async (_input: RequestInfo | URL, init: RequestInit | undefined) => {
        requestSignal = init?.signal
        return stalledResponse(status, requestSignal ?? fallback.signal, startRead)
      })
      let result: unknown
      const outcome = adapterFor(request).embed(provider, 'Synthetic text').then(
        value => { result = { value } }, error => { result = { error } },
      )
      try {
        await jest.advanceTimersByTimeAsync(999)
        expect(startRead).toHaveBeenCalled()
        expect(result).toBeUndefined()
        await jest.advanceTimersByTimeAsync(1)
        expect(result).toMatchObject({ error: { name: 'TimeoutError' } })
        expect(requestSignal?.aborted).toBe(true)
      } finally { fallback.abort() }
      await outcome
    })

    it('releases the error reader on timeout even if the transport ignores abort', async () => {
      const cancel = jest.fn()
      const body = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 })
      const response = new Response(null, { status: 503 })
      Object.defineProperty(response, 'body', { value: body })
      const pending = adapterFor(async () => response).embed(provider, 'Synthetic text')
      const outcome = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
      await jest.advanceTimersByTimeAsync(999)
      expect(body.locked).toBe(true)
      await jest.advanceTimersByTimeAsync(1)
      await outcome
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(body.locked).toBe(false)
    })

    it('uses one deadline for headers and body without cancelling its caller', async () => {
      const controller = new AbortController()
      const startRead = jest.fn()
      let requestSignal: AbortSignal | null | undefined
      const request = jest.fn(async (_input: RequestInfo | URL, init: RequestInit | undefined) => {
        requestSignal = init?.signal
        await new Promise(resolve => setTimeout(resolve, 600))
        return stalledResponse(200, requestSignal ?? controller.signal, startRead)
      })
      let result: unknown
      const outcome = adapterFor(request).embed(provider, 'Synthetic text', { signal: controller.signal }).then(
        value => { result = { value } }, error => { result = { error } },
      )
      try {
        await jest.advanceTimersByTimeAsync(999)
        expect(startRead).toHaveBeenCalled()
        expect(result).toBeUndefined()
        await jest.advanceTimersByTimeAsync(1)
        expect(result).toMatchObject({ error: { name: 'TimeoutError' } })
        expect(requestSignal?.aborted).toBe(true)
        expect(controller.signal.aborted).toBe(false)
      } finally { controller.abort() }
      await outcome
    })

    it('does not dispatch a request for an already cancelled caller', async () => {
      const controller = new AbortController()
      controller.abort()
      const request = jest.fn(async () => ({ ok: true, json: async () => ({ data: [{ embedding: [0.1] }] }) }) as Response)
      await expect(adapterFor(request).embed(provider, 'Synthetic text', { signal: controller.signal }))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(request).not.toHaveBeenCalled()
    })

    it('retains the caller-provided cancellation reason while reading a body', async () => {
      const controller = new originalAbortController()
      const reason = new Error('Synthetic caller cancellation')
      let startRead!: () => void
      const reading = new Promise<void>(resolve => { startRead = resolve })
      const request = jest.fn(async (_input: RequestInfo | URL, init: RequestInit | undefined) =>
        stalledResponse(200, init?.signal ?? controller.signal, startRead))
      const outcome = expect(adapterFor(request).embed(provider, 'Synthetic text', { signal: controller.signal }))
        .rejects.toBe(reason)
      await reading
      controller.abort(reason)
      await outcome
    })
  },
)

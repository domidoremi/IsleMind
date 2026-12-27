import { ReadableStream } from 'node:stream/web'
import { AbortController as NativeAbortController, AbortSignal as NativeAbortSignal } from 'abort-controller'
import { installAbortSignalPatch } from 'expo/src/winter/AbortSignal'
import type { AIProvider } from '@/types/providerContracts'
import { createProviderMediaAdapter, type ProviderMediaAdapterDependencies } from './providerMediaAdapter'
import {
  MAX_PROVIDER_MEDIA_RESPONSE_BYTES,
  MAX_PROVIDER_RESPONSE_CHARACTERS,
  ProviderResponseByteLimitError,
  ProviderResponseLimitError,
} from './providerTransportUtils'

const provider: AIProvider = {
  id: 'media-fixture', type: 'openai-compatible', name: 'Media fixture',
  apiKey: 'synthetic-key', models: ['whisper-1', 'gpt-4o-mini-tts'], enabled: true,
  capabilities: { chat: true, streaming: true, modelList: true, vision: false, files: false,
    audioInput: true, audioTranscription: true, speech: true, nativeSearch: false, reasoningEffort: false, topP: true },
}
const originalAbortController = globalThis.AbortController
const originalAbortSignal = globalThis.AbortSignal
type MediaKind = 'speech' | 'transcription'
type Request = ProviderMediaAdapterDependencies['request']

function mediaAdapter(request: Request) {
  return createProviderMediaAdapter({
    request, timeoutMs: 1000,
    selectProvider: value => value,
    validateConfiguration: () => undefined, supportsAudio: () => true,
    resolveBaseUrl: () => 'https://media.invalid/v1',
    resolveHeaders: () => ({ Authorization: 'Bearer synthetic-key', 'Content-Type': 'application/json' }),
  })
}

function run(kind: MediaKind, request: Request, signal?: AbortSignal) {
  const adapter = mediaAdapter(request)
  return kind === 'speech' ? adapter.synthesize({ provider, text: 'Synthetic speech', signal })
    : adapter.transcribe({ provider, audioBase64: 'AQID', mimeType: 'audio/wav', signal })
}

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

beforeEach(() => { jest.useFakeTimers() })
afterEach(() => {
  try { expect(jest.getTimerCount()).toBe(0) }
  finally {
    globalThis.AbortController = originalAbortController
    globalThis.AbortSignal = originalAbortSignal
    jest.useRealTimers()
  }
})

it.each(['speech', 'transcription'] as const)('returns a valid %s result', async kind => {
  const request = jest.fn(async () => ({
    ok: true, text: async () => JSON.stringify({ text: 'Synthetic transcript' }),
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  }) as Response)
  await expect(run(kind, request)).resolves.toBe(kind === 'speech' ? 'AQID' : 'Synthetic transcript')
  const [, init] = request.mock.calls[0] as unknown as Parameters<Request>
  expect(init?.headers).toEqual(kind === 'speech'
    ? { Authorization: 'Bearer synthetic-key', 'Content-Type': 'application/json' }
    : { Authorization: 'Bearer synthetic-key' })
})

it('sends an entire speech input at the limit and never dispatches a truncated prefix', async () => {
  const request = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => ({
    ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  }) as Response)
  const adapter = mediaAdapter(request)
  const text = '文'.repeat(3998) + '😀'
  await expect(adapter.synthesize({ provider, text })).resolves.toBe('AQID')
  expect(JSON.parse(request.mock.calls[0][1]?.body as string).input).toBe(text)

  const tooLong = '文' + text
  await expect(adapter.synthesize({ provider, text: tooLong })).rejects.toThrow('speech_input_too_long')
  const owner = new AbortController()
  owner.abort()
  await expect(adapter.synthesize({ provider, text: tooLong, signal: owner.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).toHaveBeenCalledTimes(1)
})

it('rejects an oversized speech response before binary conversion', async () => {
  const cancel = jest.fn(async () => undefined)
  const arrayBuffer = jest.fn(async () => new ArrayBuffer(0))
  const response = {
    ok: true,
    headers: { get: () => String(MAX_PROVIDER_MEDIA_RESPONSE_BYTES + 1) },
    body: { cancel },
    arrayBuffer,
  } as unknown as Response
  await expect(run('speech', async () => response)).rejects.toBeInstanceOf(ProviderResponseByteLimitError)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(arrayBuffer).not.toHaveBeenCalled()
})

describe.each(['modern', 'React Native'] as const)('%s media lifetime', runtime => {
  beforeEach(() => {
    if (runtime !== 'React Native') return
    globalThis.AbortController = NativeAbortController as unknown as typeof AbortController
    globalThis.AbortSignal = installAbortSignalPatch(NativeAbortSignal as unknown as typeof AbortSignal)
  })

  describe.each(['speech', 'transcription'] as const)('%s', kind => {
    it('rejects an oversized successful transcription body before JSON parsing', async () => {
      if (kind !== 'transcription') return
      const cancel = jest.fn(async () => undefined)
      const json = jest.fn(async () => ({ text: 'Synthetic transcript' }))
      const response = { ok: true, json, text: jest.fn(), body: { cancel }, headers: { get: () => String(MAX_PROVIDER_RESPONSE_CHARACTERS * 4 + 1) } } as unknown as Response
      await expect(run(kind, async () => response)).rejects.toBeInstanceOf(ProviderResponseLimitError)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(json).not.toHaveBeenCalled()
    })

    it.each([429, 503])('preserves an uncancelled HTTP %s error', async status => {
      await expect(run(kind, async () => ({
        ok: false, status, text: async () => 'Synthetic provider error',
      }) as Response)).rejects.toMatchObject({ name: 'ProviderHttpError', status, responseText: 'Synthetic provider error' })
    })

    it.each([200, 429, 503])('times out an HTTP %s body without a caller signal', async status => {
      const fallback = new AbortController()
      const startRead = jest.fn()
      let requestSignal: AbortSignal | null | undefined
      let result: unknown
      const outcome = run(kind, async (_input, init) => {
        requestSignal = init?.signal
        return stalledResponse(status, requestSignal ?? fallback.signal, startRead)
      }).then(value => { result = { value } }, error => { result = { error } })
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

    it('releases the error reader on cancellation even if the transport ignores abort', async () => {
      const caller = new AbortController()
      const reading = Promise.withResolvers<void>()
      const cancel = jest.fn()
      const body = new ReadableStream<Uint8Array>({ pull() { reading.resolve() }, cancel }, { highWaterMark: 0 })
      const response = new Response(null, { status: 429 })
      Object.defineProperty(response, 'body', { value: body })
      const pending = run(kind, async () => response, caller.signal)
      const outcome = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await reading.promise
      caller.abort()
      await outcome
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(body.locked).toBe(false)
    })

    it('shares one deadline between headers and body without cancelling its caller', async () => {
      const caller = new AbortController()
      const startRead = jest.fn()
      let requestSignal: AbortSignal | null | undefined
      let result: unknown
      const outcome = run(kind, async (_input, init) => {
        requestSignal = init?.signal
        await new Promise(resolve => setTimeout(resolve, 600))
        return stalledResponse(200, requestSignal ?? caller.signal, startRead)
      }, caller.signal).then(value => { result = { value } }, error => { result = { error } })
      try {
        await jest.advanceTimersByTimeAsync(999)
        expect(startRead).toHaveBeenCalled()
        expect(result).toBeUndefined()
        await jest.advanceTimersByTimeAsync(1)
        expect(result).toMatchObject({ error: { name: 'TimeoutError' } })
        expect(requestSignal?.aborted).toBe(true)
        expect(caller.signal.aborted).toBe(false)
      } finally { caller.abort() }
      await outcome
    })

    it.each([200, 429])('preserves caller cancellation while reading an HTTP %s body', async status => {
      const caller = new AbortController()
      let startRead!: () => void
      const reading = new Promise<void>(resolve => { startRead = resolve })
      const pending = run(kind, async (_input, init) => {
        if (!init?.signal) throw new Error('The fixture requires a cancellation signal')
        return stalledResponse(status, init.signal, startRead)
      }, caller.signal)
      const outcome = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await reading
      caller.abort()
      await outcome
    })
  })
})

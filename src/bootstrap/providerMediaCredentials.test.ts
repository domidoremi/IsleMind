import { AbortController as NativeAbortController, AbortSignal as NativeAbortSignal } from 'abort-controller'
import { installAbortSignalPatch } from 'expo/src/winter/AbortSignal'
import type { AIProvider } from '@/types/providerContracts'
import { embedProviderText, synthesizeProviderSpeech, transcribeProviderAudio } from './providerRuntime'
import { recordProviderUsageAttempt } from './usageStatisticsRuntime'

const mockRequest = jest.fn()
const originalAbortController = globalThis.AbortController
const originalAbortSignal = globalThis.AbortSignal
jest.mock('@/modules/providers', () => ({
  ...jest.requireActual('@/modules/providers'),
  fetchProviderWithTimeout: (...args: unknown[]) => mockRequest(...args),
}))
jest.mock('./providerModelAvailabilityRuntime', () => ({ bindProviderModelAvailabilityOperations: jest.fn() }))
jest.mock('./usageStatisticsRuntime', () => ({ recordProviderUsageAttempt: jest.fn(async () => undefined) }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

function provider(): AIProvider {
  return { id: 'media-keys', type: 'openai-compatible', presetId: 'custom-endpoint', name: 'Media',
    baseUrl: 'https://media.invalid/v1', apiKey: 'legacy-primary', enabled: true, models: ['gpt-4o-mini-tts'],
    credentialSelection: { strategy: 'balanced', preferredGroupId: 'preferred' },
    credentialGroups: [
      { id: 'first', label: 'First', apiKey: 'first-key', enabled: true },
      { id: 'preferred', label: 'Preferred', apiKey: 'preferred-key', enabled: true },
    ],
    capabilities: { chat: true, streaming: true, modelList: true, vision: false, files: false, audioInput: true,
      audioTranscription: true, speech: true, nativeSearch: false, reasoningEffort: false, topP: true },
  }
}

beforeEach(() => {
  mockRequest.mockReset().mockResolvedValue({
    ok: true,
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    text: async () => JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }),
  })
  jest.mocked(recordProviderUsageAttempt).mockClear()
})
afterEach(() => {
  globalThis.AbortController = originalAbortController
  globalThis.AbortSignal = originalAbortSignal
})

it('uses the configured key for the actual speech request', async () => {
  await expect(synthesizeProviderSpeech({ provider: provider(), text: 'Test' })).resolves.toBe('AQID')
  expect(mockRequest).toHaveBeenCalledTimes(1)
  expect(mockRequest.mock.calls[0][2].headers.Authorization).toBe('Bearer preferred-key')
})

it.each(['speech', 'transcription'] as const)('keeps an uncancelled %s rate-limit response and usage classification', async kind => {
  mockRequest.mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'Synthetic rate limit' })
  const pending = kind === 'speech' ? synthesizeProviderSpeech({ provider: provider(), text: 'Test' })
    : transcribeProviderAudio({ provider: provider(), audioBase64: 'AQID', mimeType: 'audio/wav' })

  await expect(pending).rejects.toMatchObject({ name: 'ProviderHttpError', status: 429, responseText: 'Synthetic rate limit' })
  expect(recordProviderUsageAttempt).toHaveBeenLastCalledWith(expect.objectContaining({
    operationSource: kind, status: 'limited', statusCode: 429, errorCode: 'http_429',
  }))
})

it.each([
  { failure: new TypeError('Synthetic transport failure'), status: 'failed', errorCode: 'TypeError' },
  { failure: 'Synthetic transport failure', status: 'failed', errorCode: 'request_failed' },
])('records $errorCode for a non-cancellation speech failure', async ({ failure, status, errorCode }) => {
  mockRequest.mockRejectedValueOnce(failure)

  await expect(synthesizeProviderSpeech({ provider: provider(), text: 'Test' })).rejects.toBe(failure)
  expect(recordProviderUsageAttempt).toHaveBeenLastCalledWith(expect.objectContaining({ operationSource: 'speech', status, errorCode }))
})

it('uses the configured key for embeddings and blocks a disabled pool before dispatch', async () => {
  const p = provider()
  p.models = ['text-embedding-3-small']
  p.capabilities!.embeddings = true
  mockRequest.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }) })
  await expect(embedProviderText(p, 'Test')).resolves.toMatchObject({ embedding: [0.1, 0.2] })
  expect(mockRequest.mock.calls[0][2].headers.Authorization).toBe('Bearer preferred-key')
  p.credentialGroups!.forEach(group => { group.enabled = false })
  await expect(embedProviderText(p, 'Test')).rejects.toThrow('missing_key')
  expect(mockRequest).toHaveBeenCalledTimes(1)
})

it('keeps an embedding DOMException cancellation and records its name', async () => {
  const p = provider()
  p.models = ['text-embedding-3-small']
  p.capabilities!.embeddings = true
  const failure = new DOMException('Synthetic embedding cancellation', 'AbortError')
  mockRequest.mockRejectedValueOnce(failure)

  await expect(embedProviderText(p, 'Test')).rejects.toBe(failure)
  expect(recordProviderUsageAttempt).toHaveBeenCalledTimes(1)
  expect(recordProviderUsageAttempt).toHaveBeenLastCalledWith(expect.objectContaining({
    operationSource: 'embedding', status: 'cancelled', errorCode: 'AbortError',
  }))
})

it.each(['speech', 'transcription'] as const)('does not send a %s request after every key is disabled', async kind => {
  const p = provider()
  p.credentialGroups!.forEach(group => { group.enabled = false })
  const operation = kind === 'speech' ? synthesizeProviderSpeech({ provider: p, text: 'Test' })
    : transcribeProviderAudio({ provider: p, audioBase64: 'AQID', mimeType: 'audio/wav' })
  await expect(operation).rejects.toThrow('missing_key')
  expect(mockRequest).not.toHaveBeenCalled()
})

it('does not send a transcription cancelled before dispatch', async () => {
  const controller = new AbortController()
  controller.abort()
  mockRequest.mockResolvedValueOnce({ ok: true, text: async () => JSON.stringify({ text: 'unused' }) })
  const input = { provider: provider(), audioBase64: 'AQID', mimeType: 'audio/wav', signal: controller.signal }

  await expect(transcribeProviderAudio(input)).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockRequest).not.toHaveBeenCalled()
})

it('asks transport to cancel an in-flight transcription and records it as cancelled', async () => {
  const controller = new AbortController()
  let started!: (signal: AbortSignal | null | undefined) => void
  const requestStarted = new Promise<AbortSignal | null | undefined>(resolve => { started = resolve })
  mockRequest.mockImplementationOnce((_fetch, _url, { signal }: RequestInit) => {
    started(signal)
    if (!signal) return Promise.resolve({ ok: true, json: async () => ({ text: 'unused' }) })
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Synthetic transport aborted', 'AbortError')), { once: true })
    })
  })
  const input = { provider: provider(), audioBase64: 'AQID', mimeType: 'audio/wav', signal: controller.signal }
  const pending = transcribeProviderAudio(input)
  const transportSignal = await requestStarted
  const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort()

  await result
  expect(transportSignal?.aborted).toBe(true)
  expect(recordProviderUsageAttempt).toHaveBeenLastCalledWith(expect.objectContaining({ operationSource: 'transcription', status: 'cancelled' }))
})

describe.each([['modern', AbortController], ['React Native', NativeAbortController]] as const)(
  '%s media response cancellation', (runtime, Controller) => {
    const originalAbortController = globalThis.AbortController
    const originalAbortSignal = globalThis.AbortSignal
    beforeEach(() => {
      if (runtime !== 'React Native') return
      globalThis.AbortController = NativeAbortController as unknown as typeof AbortController
      globalThis.AbortSignal = installAbortSignalPatch(NativeAbortSignal as unknown as typeof AbortSignal)
    })
    afterEach(() => {
      globalThis.AbortController = originalAbortController
      globalThis.AbortSignal = originalAbortSignal
    })

    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>(done => { resolve = done })
      return { promise, resolve }
    }

    function run(kind: 'speech' | 'transcription', signal: AbortSignal) {
      return kind === 'speech'
        ? synthesizeProviderSpeech({ provider: provider(), text: 'Synthetic speech', signal })
        : transcribeProviderAudio({ provider: provider(), audioBase64: 'AQID', mimeType: 'audio/wav', signal })
    }

    function expectCancelled(kind: 'speech' | 'transcription') {
      expect(recordProviderUsageAttempt).toHaveBeenCalledTimes(1)
      expect(recordProviderUsageAttempt).toHaveBeenLastCalledWith(expect.objectContaining({
        operationSource: kind, status: 'cancelled', errorCode: 'AbortError',
      }))
    }

    it.each(['speech', 'transcription'] as const)('skips a late %s response body after cancellation', async kind => {
      const controller = new Controller()
      const started = deferred<void>()
      const response = deferred<unknown>()
      const body = jest.fn(async () => kind === 'speech' ? new Uint8Array([1, 2, 3]).buffer : JSON.stringify({ text: 'Outdated transcript' }))
      mockRequest.mockImplementationOnce(() => { started.resolve(undefined); return response.promise })
      const pending = run(kind, controller.signal as unknown as AbortSignal)
      await started.promise
      controller.abort()
      const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      response.resolve({ ok: true, arrayBuffer: body, text: body })

      await result
      expect(body).not.toHaveBeenCalled()
      expectCancelled(kind)
    })

    it.each(['speech', 'transcription'] as const)('discards the %s body completed after cancellation', async kind => {
      const controller = new Controller()
      const started = deferred<void>()
      const body = deferred<unknown>()
      const read = jest.fn(() => { started.resolve(undefined); return body.promise })
      mockRequest.mockResolvedValueOnce({ ok: true, arrayBuffer: read, text: read })
      const pending = run(kind, controller.signal as unknown as AbortSignal)
      await started.promise
      controller.abort()
      const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      body.resolve(kind === 'speech' ? new Uint8Array([1, 2, 3]).buffer : JSON.stringify({ text: 'Outdated transcript' }))

      await result
      expect(read).toHaveBeenCalledTimes(1)
      expectCancelled(kind)
    })

    it.each(['speech', 'transcription'] as const)('records cancelled %s instead of a late rate-limit error', async kind => {
      const controller = new Controller()
      const started = deferred<void>()
      const body = deferred<string>()
      mockRequest.mockResolvedValueOnce({
        ok: false, status: 429, text: () => { started.resolve(undefined); return body.promise },
      })
      const pending = run(kind, controller.signal as unknown as AbortSignal)
      await started.promise
      controller.abort()
      const result = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      body.resolve('Synthetic rate limit')

      await result
      expectCancelled(kind)
    })
  },
)

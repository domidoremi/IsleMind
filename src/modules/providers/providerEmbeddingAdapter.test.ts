import { ReadableStream } from 'node:stream/web'
import { AbortController as NativeAbortController } from 'abort-controller'
import type { AIProvider } from '@/types/providerContracts'
import { createProviderEmbeddingAdapter, type ProviderEmbeddingAdapterDependencies } from './providerEmbeddingAdapter'

const provider: AIProvider = {
  id: 'embedding-fixture',
  type: 'openai-compatible',
  name: 'Embedding fixture',
  apiKey: 'synthetic-key',
  baseUrl: 'https://embedding.invalid/v1',
  models: ['text-embedding-3-small'],
  enabled: true,
}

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
    json: async () => ({ data: [{ embedding: [0.1, 0.2] }] }),
  }) as Response)

  await expect(adapter.embed(provider, 'Synthetic text')).resolves.toEqual({
    embedding: [0.1, 0.2], source: 'provider', model: 'text-embedding-3-small',
  })
})

it.each([429, 503])('preserves an uncancelled HTTP %s response', async status => {
  const adapter = adapterFor(async () => ({
    ok: false, status, text: async () => 'Synthetic provider error',
  }) as Response)

  await expect(adapter.embed(provider, 'Synthetic text')).rejects.toMatchObject({
    name: 'ProviderHttpError', status, responseText: 'Synthetic provider error',
  })
})

describe.each([['modern', AbortController], ['React Native', NativeAbortController]] as const)(
  '%s embedding error-body cancellation', (_runtime, Controller) => {
    it.each([429, 503])('reports cancellation while reading an HTTP %s body', async status => {
      const controller = new Controller()
      let startRead!: () => void
      const reading = new Promise<void>(resolve => { startRead = resolve })
      const request = jest.fn(async (_input: RequestInfo | URL, init: RequestInit | undefined) => {
        const signal = init?.signal
        if (!signal) throw new Error('The fixture requires a cancellation signal')
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            const abort = () => stream.error(signal.reason
              ?? Object.assign(new Error('Synthetic body aborted'), { name: 'AbortError' }))
            signal.addEventListener('abort', abort, { once: true })
            if (signal.aborted) abort()
          },
          pull() { startRead() },
        }, { highWaterMark: 0 })
        return { ok: false, status, body } as unknown as Response
      })
      const pending = adapterFor(request).embed(provider, 'Synthetic text', {
        signal: controller.signal as unknown as AbortSignal,
      })
      const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await reading
      controller.abort()

      await cancelled
      expect(request).toHaveBeenCalledTimes(1)
    })
  },
)

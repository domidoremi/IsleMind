import { setExecutionTimeout, clearExecutionTimeout } from '@/core/executionTimers'
import { throwIfProviderRetryAborted } from './providerRetryPolicy'
export function providerEndpointHost(url: string): string | undefined {
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}

export function toProviderWebSocketUrl(url: string): string {
  const parsed = new URL(url)
  parsed.protocol = parsed.protocol === 'http:' ? 'ws:' : 'wss:'
  return parsed.toString()
}

export async function fetchProviderWithTimeout(
  fetchImplementation: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  return withProviderOperationTimeout(timeoutMs, init?.signal ?? undefined, async (signal, wait) => {
    // Never forward provider credentials or prompt bodies to a redirect target.
    // Manual callers (e.g. quota queries) inspect the original 3xx themselves.
    // Bound transports that ignore abort and discard any response they deliver later.
    const request = fetchImplementation(input, { ...init, signal, redirect: init?.redirect === 'manual' ? 'manual' : 'error' })
      .then(response => {
        if (signal.aborted) {
          void response.body?.cancel().catch(() => undefined)
          throwIfProviderRetryAborted(signal)
        }
        return response
      })
    return wait(request)
  })
}

/** One configured deadline for headers, body consumption and every page of an operation. */
export async function withProviderOperationTimeout<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  operation: (signal: AbortSignal, wait: <Value>(pending: Promise<Value>) => Promise<Value>) => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid provider operation timeout')
  const controller = new AbortController()
  const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
  const timeout = setExecutionTimeout(() => {
    const error = new Error('The provider operation timed out')
    error.name = 'TimeoutError'
    controller.abort(error)
  }, timeoutMs)
  const wait = <Value>(pending: Promise<Value>) => new Promise<Value>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('Provider operation aborted'))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
  try { return await wait(operation(signal, wait)) }
  finally { clearExecutionTimeout(timeout) }
}

/** Fetches a streaming request while preserving runtimes that require an explicit body field. */
export async function fetchProviderStreamWithTimeout(
  fetchImplementation: (input: string, init?: RequestInit) => Promise<Response>,
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  // Only the timeout ends at headers. Caller cancellation must still reach
  // the native request while its body is open: Expo reader.cancel() alone
  // can leave Android's socket read blocked. Expo installs AbortSignal.any.
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  const timeout = setExecutionTimeout(() => controller.abort(), timeoutMs)
  try {
    const body = init?.body ?? undefined
    return await fetchImplementation(input, { ...init, signal, body, redirect: init?.redirect === 'manual' ? 'manual' : 'error' })
  } finally {
    clearExecutionTimeout(timeout)
  }
}

export const MAX_PROVIDER_RESPONSE_CHARACTERS = 4 * 1024 * 1024
export const MAX_PROVIDER_MEDIA_RESPONSE_BYTES = 16 * 1024 * 1024
export class ProviderResponseLimitError extends Error {
  constructor() { super('Provider response exceeds the text parsing limit'); this.name = 'ProviderResponseLimitError' }
}
export class ProviderResponseByteLimitError extends Error {
  constructor() { super('Provider response exceeds the byte limit'); this.name = 'ProviderResponseByteLimitError' }
}

export async function readProviderResponseTextWithAbort(read: () => Promise<string>, signal: AbortSignal): Promise<string> {
  throwIfProviderRetryAborted(signal)
  let onAbort!: () => void
  const abortedBody = new Promise<string>(resolve => { onAbort = () => resolve('') })
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    // The transport also receives the abort, but may not finish reading promptly.
    const responseText = await Promise.race([read(), abortedBody])
    throwIfProviderRetryAborted(signal)
    return responseText
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function safeProviderResponseJson<Value>(
  response: Pick<Response, 'text'> & Partial<Pick<Response, 'body' | 'headers'>>,
  signal?: AbortSignal,
): Promise<Value> {
  return JSON.parse(await readProviderResponseText(response, signal, true)) as Value
}

export function safeProviderResponseText(
  response: Pick<Response, 'text'> & Partial<Pick<Response, 'body' | 'headers'>>,
  signal?: AbortSignal,
): Promise<string> {
  return readProviderResponseText(response, signal, false)
}

export async function safeProviderResponseArrayBuffer(
  response: Pick<Response, 'arrayBuffer'> & Partial<Pick<Response, 'body' | 'headers'>>,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  if (signal) throwIfProviderRetryAborted(signal)
  const contentLength = Number(response.headers?.get('content-length'))
  if (contentLength > MAX_PROVIDER_MEDIA_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined)
    throw new ProviderResponseByteLimitError()
  }

  const reader = response.body?.getReader?.()
  const cancel = () => { void reader?.cancel().catch(() => undefined) }
  try {
    if (!reader) {
      // Older native fetch implementations buffer natively. Check Content-Length
      // when available, then verify the actual buffer before base64 encoding.
      const buffer = await response.arrayBuffer()
      if (signal) throwIfProviderRetryAborted(signal)
      if (buffer.byteLength > MAX_PROVIDER_MEDIA_RESPONSE_BYTES) throw new ProviderResponseByteLimitError()
      return buffer
    }

    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    const chunkSize = 64 * 1024
    const chunks: Uint8Array[] = []
    let pending = new Uint8Array(chunkSize)
    let pendingLength = 0
    let totalBytes = 0
    let reads = 0
    while (true) {
      const { done, value } = await reader.read()
      if (signal) throwIfProviderRetryAborted(signal)
      if (value?.byteLength) {
        if (value.byteLength > MAX_PROVIDER_MEDIA_RESPONSE_BYTES - totalBytes) throw new ProviderResponseByteLimitError()
        totalBytes += value.byteLength
        let sourceOffset = 0
        while (sourceOffset < value.byteLength) {
          const length = Math.min(chunkSize - pendingLength, value.byteLength - sourceOffset)
          pending.set(value.subarray(sourceOffset, sourceOffset + length), pendingLength)
          sourceOffset += length
          pendingLength += length
          if (pendingLength === chunkSize) {
            chunks.push(pending)
            pending = new Uint8Array(chunkSize)
            pendingLength = 0
          }
        }
      }
      if (done) {
        if (pendingLength) chunks.push(pending.subarray(0, pendingLength))
        const buffer = new ArrayBuffer(totalBytes)
        const output = new Uint8Array(buffer)
        let offset = 0
        for (const chunk of chunks) {
          output.set(chunk, offset)
          offset += chunk.byteLength
        }
        return buffer
      }
      if (++reads % 16 === 0) await new Promise<void>(resolve => setExecutionTimeout(resolve, 0))
    }
  } catch (error) {
    if (signal) throwIfProviderRetryAborted(signal)
    cancel()
    throw error
  } finally {
    if (reader) signal?.removeEventListener('abort', cancel)
    reader?.releaseLock()
  }
}

async function readProviderResponseText(
  response: Pick<Response, 'text'> & Partial<Pick<Response, 'body' | 'headers'>>,
  signal: AbortSignal | undefined,
  throwOnReadFailure: boolean,
): Promise<string> {
  if (signal) throwIfProviderRetryAborted(signal)
  const contentLength = Number(response.headers?.get('content-length'))
  if (contentLength > MAX_PROVIDER_RESPONSE_CHARACTERS * 4) {
    void response.body?.cancel().catch(() => undefined)
    throw new ProviderResponseLimitError()
  }
  const reader = response.body?.getReader?.()
  // A transport may ignore fetch cancellation or keep its cleanup promise pending.
  const cancel = () => { void reader?.cancel().catch(() => undefined) }
  try {
    if (!reader) {
      // Older RN transports buffer natively. Reject before JSON parsing even
      // when their native allocation cannot be interrupted from JavaScript.
      const text = await response.text()
      if (signal) throwIfProviderRetryAborted(signal)
      if (text.length > MAX_PROVIDER_RESPONSE_CHARACTERS) throw new ProviderResponseLimitError()
      return text
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const decoder = new TextDecoder()
    const chunks: string[] = []
    let characters = 0
    let pending = ''
    let reads = 0
    while (true) {
      const { done, value } = await reader.read()
      if (signal) throwIfProviderRetryAborted(signal)
      if (value && value.byteLength > MAX_PROVIDER_RESPONSE_CHARACTERS * 4) throw new ProviderResponseLimitError()
      const chunk = done ? decoder.decode() : decoder.decode(value, { stream: true })
      characters += chunk.length
      if (characters > MAX_PROVIDER_RESPONSE_CHARACTERS) throw new ProviderResponseLimitError()
      // Network chunk boundaries are untrusted. Coalesce small/empty chunks so
      // the retained array is bounded by text size, not packet fragmentation.
      pending += chunk
      if (pending.length >= 4096 || done) { if (pending) chunks.push(pending); pending = '' }
      if (done) return chunks.join('')
      if (++reads % 16 === 0) await new Promise<void>((resolve) => setExecutionTimeout(resolve, 0))
    }
  } catch (error) {
    if (signal) throwIfProviderRetryAborted(signal)
    cancel()
    if (error instanceof ProviderResponseLimitError || throwOnReadFailure) throw error
    return ''
  } finally {
    if (reader) signal?.removeEventListener('abort', cancel)
    reader?.releaseLock()
  }
}

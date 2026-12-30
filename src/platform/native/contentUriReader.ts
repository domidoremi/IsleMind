import { throwIfAborted } from '@/core/abortSignal'

export async function readContentUriBytes(uri: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  throwIfAborted(signal)
  const response = await fetch(uri, { signal })
  if (signal?.aborted || !response.ok) void response.body?.cancel().catch(() => undefined)
  throwIfAborted(signal)
  if (!response.ok) throw new Error('error.importReadFailed')
  return response.arrayBuffer()
}

export async function readContentUriUtf8(uri: string, signal?: AbortSignal): Promise<string> {
  const bytes = await readContentUriBytes(uri, signal)
  throwIfAborted(signal)
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

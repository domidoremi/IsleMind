import { throwIfAborted } from '@/core/abortSignal'

export async function readContentUriUtf8(uri: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  const response = await fetch(uri, { signal })
  throwIfAborted(signal)
  if (!response.ok) throw new Error('error.importReadFailed')
  const bytes = await response.arrayBuffer()
  throwIfAborted(signal)
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

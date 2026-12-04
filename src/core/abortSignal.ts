/** React Native's AbortSignal can lack both throwIfAborted() and reason. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const reason = signal.reason
  if (reason !== undefined) throw reason
  throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

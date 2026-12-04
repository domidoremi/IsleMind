const activeImports = new Set<AbortController>()
const pendingEffects = new Set<Promise<unknown>>()
let clearing: Promise<void> | undefined

export function beginKnowledgeImport(caller: AbortSignal) {
  const controller = new AbortController()
  const cancel = () => controller.abort(caller.reason)
  caller.addEventListener('abort', cancel, { once: true })
  if (caller.aborted) cancel()
  if (clearing) controller.abort()
  activeImports.add(controller)

  let closed = false
  let effectCount = 0

  function releaseIfSettled() {
    if (!closed || effectCount !== 0) return
    caller.removeEventListener('abort', cancel)
    activeImports.delete(controller)
  }

  return {
    signal: controller.signal,
    trackEffect<T>(effect: Promise<T>): Promise<T> {
      effectCount += 1
      pendingEffects.add(effect)
      const settle = () => {
        pendingEffects.delete(effect)
        effectCount -= 1
        releaseIfSettled()
      }
      void effect.then(settle, settle)
      return effect
    },
    close() {
      closed = true
      releaseIfSettled()
    },
  }
}

export function withKnowledgeImportsSuspended(clear: () => Promise<void>): Promise<void> {
  if (clearing) return clearing
  clearing = Promise.resolve().then(async () => {
    // A picker or source read can outlive cancellation, but cannot reach storage.
    // Wait only for effects already in progress, including background index work.
    while (pendingEffects.size) await Promise.allSettled([...pendingEffects])
    await clear()
  }).finally(() => { clearing = undefined })
  for (const controller of activeImports) controller.abort()
  return clearing
}

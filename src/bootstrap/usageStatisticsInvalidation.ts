let revision = 0
const listeners = new Set<() => void>()

export function getUsageStatisticsInvalidationRevision(): number {
  return revision
}

export function subscribeUsageStatisticsInvalidation(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Publish only after the durable usage clear has committed. */
export function notifyUsageStatisticsInvalidated(): void {
  revision += 1
  for (const listener of [...listeners]) {
    try { listener() } catch { /* A UI observer cannot turn a durable clear into a failure. */ }
  }
}

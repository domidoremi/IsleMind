import { parseModelsDevCache, parseModelsDevCatalog,
  type ModelsDevCatalog } from '@/types/modelsDevCatalog'

export const MODELS_DEV_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000
export const MODELS_DEV_RETRY_INTERVAL_MS = 60 * 60 * 1000

export interface ModelsDevSyncPorts {
  readCache(): Promise<unknown>
  writeCache(catalog: ModelsDevCatalog): Promise<void>
  publish(catalog: ModelsDevCatalog): void
  loadCatalog(): Promise<unknown>
  now?(): number
  elapsedNow?(): number
}
export type ModelsDevSyncResult = 'fresh' | 'updated' | 'failed' | 'skipped'

/** A reference-only cache; no provider configuration or credentials are accepted. */
export function createModelsDevSync(ports: ModelsDevSyncPorts) {
  const now = ports.now ?? Date.now
  const elapsedNow = ports.elapsedNow ?? (() => globalThis.performance.now())
  let completedAt: number | undefined
  let hydration: Promise<void> | undefined
  let pending: Promise<ModelsDevSyncResult> | undefined
  let retryAt: number | undefined

  function hydrate(): Promise<void> {
    return hydration ??= (async () => {
      try {
        const time = now()
        const elapsed = elapsedNow()
        const cache = parseModelsDevCache(await ports.readCache())
        if (cache) {
          // Pair clocks before I/O so clock changes while reading cannot move cache age.
          if (cache.fetchedAt <= time) completedAt = elapsed - (time - cache.fetchedAt)
          ports.publish(cache)
        }
      } catch { /* Optional reference data must never block app startup. */ }
    })()
  }
  function nextRefreshDeadline(): number | undefined {
    const freshUntil = completedAt === undefined ? undefined : completedAt + MODELS_DEV_REFRESH_INTERVAL_MS
    if (retryAt === undefined) return freshUntil
    return freshUntil === undefined ? retryAt : Math.max(retryAt, freshUntil)
  }
  function nextRefreshDelayMs(): number {
    const deadline = nextRefreshDeadline()
    return deadline === undefined ? 0 : Math.max(0, deadline - elapsedNow())
  }
  function nextRefreshAt(): number {
    const deadline = nextRefreshDeadline()
    return deadline === undefined ? 0 : now() + (deadline - elapsedNow())
  }
  async function synchronize(canRefresh?: () => boolean): Promise<ModelsDevSyncResult> {
    await hydrate()
    if (nextRefreshDelayMs() > 0) return 'fresh'
    // Hydration can yield after the caller loses foreground or network access.
    if (canRefresh?.() === false) return 'skipped'
    try {
      const result = parseModelsDevCatalog(await ports.loadCatalog(), now())
      // Persistence failure still leaves valid data usable for this session.
      completedAt = elapsedNow()
      retryAt = undefined
      ports.publish(result)
      await ports.writeCache(result).catch(() => undefined)
      return 'updated'
    } catch {
      retryAt = elapsedNow() + MODELS_DEV_RETRY_INTERVAL_MS
      return 'failed'
    }
  }
  function refresh(canRefresh?: () => boolean): Promise<ModelsDevSyncResult> {
    if (pending) return pending
    pending = synchronize(canRefresh).finally(() => { pending = undefined })
    return pending
  }
  return Object.freeze({ hydrate, refresh, nextRefreshAt, nextRefreshDelayMs })
}

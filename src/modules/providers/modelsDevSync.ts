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
}
export type ModelsDevSyncResult = 'fresh' | 'updated' | 'failed' | 'skipped'

/** A reference-only cache; no provider configuration or credentials are accepted. */
export function createModelsDevSync(ports: ModelsDevSyncPorts) {
  const now = ports.now ?? Date.now
  let cache: ModelsDevCatalog | undefined
  let hydration: Promise<void> | undefined
  let pending: Promise<ModelsDevSyncResult> | undefined
  let retryAt = 0

  function hydrate(): Promise<void> {
    return hydration ??= (async () => {
      try {
        cache = parseModelsDevCache(await ports.readCache())
        if (cache) ports.publish(cache)
      } catch { /* Optional reference data must never block app startup. */ }
    })()
  }
  function nextRefreshAt(): number {
    const checkedAt = cache && cache.fetchedAt <= now() ? cache.fetchedAt : 0
    return Math.max(retryAt, checkedAt ? checkedAt + MODELS_DEV_REFRESH_INTERVAL_MS : 0)
  }
  async function synchronize(canRefresh?: () => boolean): Promise<ModelsDevSyncResult> {
    await hydrate()
    if (now() < nextRefreshAt()) return 'fresh'
    // Hydration can yield after the caller loses foreground or network access.
    if (canRefresh?.() === false) return 'skipped'
    try {
      const result = parseModelsDevCatalog(await ports.loadCatalog(), now())
      // Persistence failure still leaves valid data usable for this session.
      cache = result
      retryAt = 0
      ports.publish(result)
      await ports.writeCache(result).catch(() => undefined)
      return 'updated'
    } catch {
      retryAt = now() + MODELS_DEV_RETRY_INTERVAL_MS
      return 'failed'
    }
  }
  function refresh(canRefresh?: () => boolean): Promise<ModelsDevSyncResult> {
    if (pending) return pending
    pending = synchronize(canRefresh).finally(() => { pending = undefined })
    return pending
  }
  return Object.freeze({ hydrate, refresh, nextRefreshAt })
}

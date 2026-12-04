import { useSyncExternalStore } from 'react'
import { getModelsDevCatalogRevision, subscribeModelsDevCatalog } from '@/types/modelsDevCatalog'

/** Reference updates rerender previews without mutating saved provider configuration or drafts. */
export function useModelsDevCatalog(): number {
  return useSyncExternalStore(subscribeModelsDevCatalog, getModelsDevCatalogRevision, getModelsDevCatalogRevision)
}

import { createModelsDevCatalogAdapter, createModelsDevSync } from '@/modules/providers'
import { publishModelsDevCatalog } from '@/types/modelsDevCatalog'
import { readApplicationDataRecord, writeApplicationDataRecord } from './applicationDataRecords'

export const modelsDevSync = createModelsDevSync({
  readCache: () => readApplicationDataRecord('MODELS_DEV_CATALOG'),
  writeCache: catalog => writeApplicationDataRecord('MODELS_DEV_CATALOG', catalog),
  publish: publishModelsDevCatalog,
  loadCatalog: createModelsDevCatalogAdapter().load,
})

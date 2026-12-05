import type { AIProvider } from '@/types/providerContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { groupProviderModelsBySource } from './providerModelSources'

const provider: AIProvider = {
  id: 'gateway', name: 'Fixture gateway', type: 'openai-compatible', apiKey: '', models: [], enabled: true,
}
const vendor = { id: 'vendor', name: 'Fixture vendor' }
const automatic = { id: 'auto', name: 'Fixture automatic', automatic: true }
const model = (id: string, upstreamProvider?: typeof vendor) => ({
  ...getModelConfig(id, provider.type), upstreamProvider,
})

it('keeps source order, exact requested IDs and the last matching catalog and alias entries', () => {
  const catalog = {
    ...provider,
    modelConfigs: [model('Auto', vendor), model('Source', vendor), model('Auto', automatic), model('source', automatic)],
    modelAliases: [{ alias: ' Route ', model: 'Auto' }, { alias: 'route', model: ' Source ' }],
  }

  expect(groupProviderModelsBySource(catalog, ['Auto', ' ROUTE ', ' Missing ', 'Source', 'source'])).toEqual([
    { ...automatic, models: ['Auto', 'source'] },
    { ...vendor, models: [' ROUTE ', 'Source'] },
    { id: '', name: provider.name, models: [' Missing '] },
  ])
  expect(groupProviderModelsBySource({ ...catalog, modelAliases: undefined }, [' ROUTE ', 'Source'])).toEqual([
    { id: '', name: provider.name, models: [' ROUTE '] },
    { ...vendor, models: ['Source'] },
  ])
})

it('keeps alias reads bounded by the alias catalog size while grouping a large model catalog', () => {
  let aliasReads = 0
  const ids = Array.from({ length: 800 }, (_, index) => `remote-${index}`)
  const aliases = Array.from({ length: 24 }, (_, index) => `shortcut-${index}`)
  const entry = model(ids[0], vendor)
  const catalog = {
    ...provider,
    modelConfigs: ids.map(id => ({ ...entry, id })),
    modelAliases: aliases.map((alias, index) => ({ get alias() { aliasReads++; return alias }, model: ids[index] })),
  }
  const requested = [...ids, ...aliases]

  expect(groupProviderModelsBySource(catalog, requested)).toEqual([{ ...vendor, models: requested }])
  expect(aliasReads).toBeLessThanOrEqual(aliases.length * 2)
})

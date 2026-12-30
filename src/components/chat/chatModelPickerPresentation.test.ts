import {
  buildChatModelPickerCandidates,
  filterChatModelPickerCandidates,
  sortChatModelPickerProviders,
} from './chatModelPickerPresentation'
import { getModelConfig } from '@/types/modelCatalog'
import type { AIProvider } from '@/types/providerContracts'

function provider(id: string, overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id, name: 'Team gateway', type: 'openai-compatible', presetId: 'custom-endpoint', wireProtocol: 'openai-compatible',
    apiKey: '', enabled: true, baseUrl: `https://${id}.example.invalid/v1`,
    models: ['upstream-shared'], manualModels: ['upstream-shared'], lastModelSyncStatus: 'ok',
    modelAliases: [{ alias: 'routing-alias', model: 'upstream-shared' }],
    modelConfigs: [{ ...getModelConfig('upstream-shared', 'openai-compatible'), name: 'Shared model',
      upstreamProvider: { id: 'upstream-vendor', name: 'Upstream Vendor' } }],
    ...overrides,
  }
}

const build = (providers: AIProvider[], overrides: Partial<Parameters<typeof buildChatModelPickerCandidates>[0]> = {}) =>
  buildChatModelPickerCandidates({ providers, currentProviderId: null, currentModel: null, providerFallbackName: 'Custom connection', ...overrides })

it('retains identical model names and routing aliases on different connections', () => {
  const candidates = build([provider('a'), provider('b')])
  expect(candidates.map((item) => [item.provider.id, item.id])).toEqual([
    ['a', 'upstream-shared'], ['a', 'routing-alias'], ['b', 'upstream-shared'], ['b', 'routing-alias'],
  ])
  expect(new Set(candidates.map((item) => item.key)).size).toBe(4)
  expect(candidates.filter((item) => item.id === 'routing-alias').map((item) => item.upstreamModel)).toEqual(['upstream-shared', 'upstream-shared'])
})

it('recognizes an explicit current model even after its catalog entry disappears, only in its original connection', () => {
  const a = provider('a')
  const candidates = build([a, provider('b')], { currentProviderId: 'a', currentModel: 'missing-current' })
  expect(candidates[0]).toMatchObject({ id: 'missing-current', provider: a })
  expect(candidates.filter((item) => item.id === 'missing-current')).toHaveLength(1)
  expect(a.models).toEqual(['upstream-shared'])
})

it('puts a current routing alias first without merging it with its upstream entry', () => {
  const candidates = build([provider('a')], { currentProviderId: 'a', currentModel: 'routing-alias' })
  expect(candidates.map((item) => item.id)).toEqual(['routing-alias', 'upstream-shared'])
})

it('checks the final display name within a connection, retaining the requested ID for every collision', () => {
  const a = provider('a', { manualModels: ['third', 'upstream-shared'] })
  const candidates = build([a, provider('b')], { displayAliases: [
    { providerId: a.id, modelId: 'routing-alias', displayName: 'UPSTREAM VENDOR /   Shared model' },
    { providerId: a.id, modelId: 'third', displayName: 'Upstream Vendor / Shared model' },
  ] })
  const matches = filterChatModelPickerCandidates({ candidates, query: 'routing-alias', scope: { kind: 'provider', providerId: a.id } })
  expect(matches).toHaveLength(1)
  expect(matches[0]).toMatchObject({ id: 'routing-alias', upstreamModel: 'upstream-shared',
    displayName: 'UPSTREAM VENDOR / Shared model', subtitle: 'routing-alias' })
  expect(candidates.find(item => item.provider.id === a.id && item.id === 'upstream-shared'))
    .toMatchObject({ displayName: 'Upstream Vendor / Shared model', subtitle: 'upstream-shared' })
  expect(candidates.find(item => item.id === 'third')).toMatchObject({ subtitle: 'third' })
  for (const item of candidates.filter(item => item.provider.id === 'b')) {
    expect(item).not.toHaveProperty('subtitle')
  }
})

it('retains the exact saved model identity under its resolved source filter', () => {
  const requested = ' ROUTING-ALIAS '
  const candidates = build([provider('a'), provider('b')], { currentProviderId: 'a', currentModel: requested })
  const matches = filterChatModelPickerCandidates({
    candidates, scope: { kind: 'provider', providerId: 'a' }, query: 'upstream vendor', sourceId: 'upstream-vendor',
  })
  expect(matches.map(item => [item.id, item.upstreamModel])).toEqual([
    [requested, 'upstream-shared'], ['upstream-shared', 'upstream-shared'], ['routing-alias', 'upstream-shared'],
  ])
  expect(new Set(matches.map(item => item.key)).size).toBe(3)
})

it.each(['b shared', 'B ROUTING-ALIAS', 'b upstream-shared', 'b friendly label', 'b upstream vendor', 'b b.example.invalid'])(
  'searches connection, requested/upstream IDs, names, display aliases, and source metadata together: %s', (query) => {
    const candidates = build([provider('a'), provider('b')], {
      displayAliases: [{ providerId: 'b', modelId: 'routing-alias', displayName: 'Friendly label' }],
    })
    const matches = filterChatModelPickerCandidates({ candidates, scope: { kind: 'all' }, query })
    expect(matches.length).toBeGreaterThan(0)
    expect(matches.every((item) => item.provider.id === 'b')).toBe(true)
  },
)

it('finds models and aliases past the old sample limits without rescanning the detailed catalog', () => {
  const models = Array.from({ length: 400 }, (_, index) => `catalog-model-${index}`)
  const tail = models[models.length - 1]
  const baseConfig = getModelConfig(models[0], 'openai-compatible')
  let configIdReads = 0
  let aliasReads = 0
  const modelConfigs = models.map((id, index) => Object.defineProperty({ ...baseConfig, id,
    name: id, source: 'remote' as const, chatCompatible: index !== 0 }, 'id', {
    enumerable: true, get: () => { configIdReads++; return id },
  }))
  const modelAliases = [
    { get alias() { aliasReads++; return 'routing-tail' }, model: tail },
    { get alias() { aliasReads++; return 'routing-non-chat' }, model: models[0] },
  ]
  const candidates = build([provider('large', { models, manualModels: [], modelAliases, modelConfigs })])
  expect(candidates.map(item => item.id)).toEqual([...models.slice(1), 'routing-tail'])
  expect(filterChatModelPickerCandidates({ candidates, scope: { kind: 'all' }, query: tail })
    .map(item => [item.id, item.upstreamModel])).toEqual([[tail, tail], ['routing-tail', tail]])
  expect(configIdReads).toBeGreaterThanOrEqual(models.length)
  expect(configIdReads).toBeLessThan(models.length * 5)
  expect(aliasReads).toBeLessThan(modelAliases.length * 6)
})

it('favorites filter by the connection and requested ID, preserving aliases and hiding unrelated upstream entries', () => {
  const candidates = build([provider('a'), provider('b')])
  const favorites = [{ providerId: 'b', modelId: 'routing-alias' }, { providerId: 'absent', modelId: 'upstream-shared' }]
  expect(filterChatModelPickerCandidates({ candidates, scope: { kind: 'favorites' }, query: '', favorites }).map((item) => [item.provider.id, item.id])).toEqual([['b', 'routing-alias']])
  expect(filterChatModelPickerCandidates({ candidates, scope: { kind: 'favorites' }, query: 'no-match', favorites })).toEqual([])
})

it('searches normalized display names on the exact saved Unicode identity in favorites', () => {
  const requested = 'cafe\u0301'
  const candidates = build([provider('p', { models: [requested], manualModels: [requested], modelAliases: [], modelConfigs: [] })], {
    displayAliases: [{ providerId: 'p', modelId: requested, displayName: 'Friendly cafe\u0301' }],
  })
  const matches = filterChatModelPickerCandidates({
    candidates, scope: { kind: 'favorites' }, query: 'friendly café', favorites: [{ providerId: 'p', modelId: requested }],
  })
  expect(matches.map((item) => item.id)).toEqual([requested])
})

it.each(['provider', 'model'] as const)('searches each display name only on its exact Unicode %s identity', field => {
  const first = { providerId: field === 'provider' ? 'cafe\u0301' : 'p', modelId: field === 'model' ? 'cafe\u0301' : 'model', displayName: 'Distinct first label' }
  const second = { providerId: field === 'provider' ? 'café' : 'p', modelId: field === 'model' ? 'café' : 'model', displayName: 'Distinct second label' }
  const providers = [...new Set([first.providerId, second.providerId])].map(id => {
    const models = [first, second].filter(item => item.providerId === id).map(item => item.modelId)
    return provider(id, { baseUrl: 'https://unicode-search.example.invalid/v1', models, manualModels: models, modelAliases: [], modelConfigs: [] })
  })
  const candidates = build(providers, { displayAliases: [first, second] })
  for (const alias of [first, second]) {
    const matches = filterChatModelPickerCandidates({ candidates, scope: { kind: 'all' }, query: alias.displayName })
    expect(matches.map(item => [item.provider.id, item.id])).toEqual([[alias.providerId, alias.modelId]])
  }
})

it('scopes a source filter to its connection and clears it for all/favorites results', () => {
  const a = provider('a', { manualModels: ['upstream-shared', 'no-source'] })
  const candidates = build([a, provider('b')])
  expect(filterChatModelPickerCandidates({ candidates, scope: { kind: 'provider', providerId: 'a' }, sourceId: 'upstream-vendor', query: '' }).map((item) => item.id)).toEqual(['upstream-shared', 'routing-alias'])
  expect(filterChatModelPickerCandidates({ candidates, scope: { kind: 'all' }, sourceId: 'missing-source', query: '' })).toEqual(candidates)
})

it('shows cached disabled connections and never fabricates favorite-only model entries', () => {
  const candidates = build([provider('disabled', { enabled: false })])
  expect(candidates).toHaveLength(2)
  expect(filterChatModelPickerCandidates({ candidates, scope: { kind: 'favorites' }, query: '', favorites: [{ providerId: 'disabled', modelId: 'not-in-catalog' }] })).toEqual([])
})

it('keeps the current connection first and gives duplicate connection names stable ordering', () => {
  const providers = [provider('z'), provider('a'), provider('current', { enabled: false }), provider('disabled', { enabled: false })]
  expect(sortChatModelPickerProviders(providers, 'current').map((item) => item.id)).toEqual(['current', 'a', 'z', 'disabled'])
  expect(providers.map((item) => item.id)).toEqual(['z', 'a', 'current', 'disabled'])
})

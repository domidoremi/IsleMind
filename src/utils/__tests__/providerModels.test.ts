import type { AIProvider, ProviderCredentialGroup } from '@/types/providerContracts'
import { normalizeProviderCredentialGroups } from '@/modules/providers'
import {
  clearHistoricalInjectedGroupModels,
  clearHistoricalInjectedProviderModels,
  getProviderSelectableModels,
} from '@/utils/providerModels'

const REMOTE_MODELS = ['deepseek-v4-pro', 'deepseek-v4-flash', 'gpt-5.2']

function provider(overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id: 'compatible-provider',
    type: 'openai-compatible',
    name: 'Compatible Provider',
    apiKey: '',
    models: [],
    enabled: true,
    ...overrides,
  }
}

function group(overrides: Partial<ProviderCredentialGroup> = {}): ProviderCredentialGroup {
  return {
    id: 'group-1',
    label: 'Group 1',
    apiKey: '',
    enabled: true,
    availableModels: REMOTE_MODELS,
    ...overrides,
  }
}

describe('provider remote model evidence', () => {
  it('preserves remotely synchronized provider and credential-group model ids', () => {
    const syncedGroup = group({ lastModelSyncStatus: 'ok' })
    const syncedProvider = provider({
      models: REMOTE_MODELS,
      lastModelSyncStatus: 'ok',
      credentialGroups: [syncedGroup],
    })

    expect(clearHistoricalInjectedProviderModels(syncedProvider)).toEqual(REMOTE_MODELS)
    expect(clearHistoricalInjectedGroupModels(syncedGroup, syncedProvider)).toEqual(REMOTE_MODELS)
    expect(normalizeProviderCredentialGroups(syncedProvider).credentialGroups?.[0]?.availableModels).toEqual(REMOTE_MODELS)
    expect(getProviderSelectableModels(syncedProvider)).toEqual(REMOTE_MODELS)
  })

  it('still removes unsynchronized historical placeholders', () => {
    const unsyncedGroup = group()
    const unsyncedProvider = provider({ models: REMOTE_MODELS, credentialGroups: [unsyncedGroup] })

    expect(clearHistoricalInjectedProviderModels(unsyncedProvider)).toEqual(['gpt-5.2'])
    expect(clearHistoricalInjectedGroupModels(unsyncedGroup, unsyncedProvider)).toEqual(['gpt-5.2'])
    expect(normalizeProviderCredentialGroups(unsyncedProvider).credentialGroups?.[0]?.availableModels).toEqual(['gpt-5.2'])
  })

  it.each([
    'https://api.deepseek.com/v1',
    'https://api.deepseek.com.attacker.example/v1',
    'https://relay.example/api.deepseek.com/v1',
  ])('only preserves historical DeepSeek ids for the exact official host in %s', baseUrl => {
    const unsyncedProvider = provider({ baseUrl, models: REMOTE_MODELS })

    expect(clearHistoricalInjectedProviderModels(unsyncedProvider)).toEqual(
      baseUrl === 'https://api.deepseek.com/v1' ? REMOTE_MODELS : ['gpt-5.2'],
    )
  })
})

it('lists a selected catalog and aliases without repeatedly scanning the saved selection or configuration', () => {
  const modelIds = Array.from({ length: 64 }, (_, index) => `catalog-model-${index}`)
  const selected = modelIds.filter((_, index) => index % 2 === 0)
  const readSelection = jest.fn((model: string) => model)
  const enabledModels = [...selected.map(model => ` ${model} `), 'Case', 'hidden', 'Friendly']
  for (const [index, model] of enabledModels.entries()) {
    Object.defineProperty(enabledModels, index, { get: () => readSelection(model) })
  }
  const readConfigId = jest.fn(() => 'hidden')
  const config = {
    get id() { return readConfigId() },
    name: 'Hidden', provider: 'openai-compatible' as const, chatCompatible: false,
  } as NonNullable<AIProvider['modelConfigs']>[number]
  const catalog = provider({
    manualModels: [...modelIds, 'Case', 'case', 'hidden'],
    enabledModels,
    modelAliases: [{ alias: 'Friendly', model: 'Case' }, { alias: 'Not selected', model: 'Case' }],
    modelConfigs: [config],
  })

  expect(getProviderSelectableModels(catalog)).toEqual([...selected, 'Case', 'Friendly'])
  expect(readSelection.mock.calls.length).toBeLessThanOrEqual(enabledModels.length * 2)
  expect(readConfigId.mock.calls.length).toBeLessThanOrEqual(2)
})

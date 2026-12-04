import { createProviderRegistry } from './providerRegistry'
import { countProviderCredentialsForModel, normalizeProviderCredentialGroups } from './providerCredentialGroups'

const registry = createProviderRegistry({
  translate: (key, _variables, fallback) => fallback ?? key,
  configurationIssue: () => null,
  resolveModelAccess: () => ({ allowed: true }),
  fetch: jest.fn() as unknown as typeof fetch,
})
const endpoint = 'https://structured-import.invalid/v1'
const parse = (value: unknown) => registry.parseProviderImportText(JSON.stringify(value))

it('imports named structured keys with their disabled state, exact ownership and preferred key', () => {
  const result = parse({ name: 'Structured', baseUrl: endpoint, models: ['Model', 'model'], enabledModels: ['Model'],
    credentialGroups: [
      { id: 'first', label: 'Primary', apiKey: 'fixture-primary', enabled: false, availableModels: ['Model'], modelCatalogKnown: true },
      { id: 'second', label: 'Backup', apiKey: 'fixture-backup', enabled: true, availableModels: ['model'], modelCatalogKnown: true },
    ], credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'second' } })
  expect(result.warnings).toEqual([])
  const provider = normalizeProviderCredentialGroups(result.providers[0])
  expect(provider.enabled).toBe(false)
  expect(provider.enabledModels).toEqual(['Model'])
  expect(provider.credentialGroups).toMatchObject([
    { label: 'Primary', apiKey: 'fixture-primary', enabled: false, availableModels: ['Model'], modelCatalogKnown: true },
    { label: 'Backup', apiKey: 'fixture-backup', enabled: true, availableModels: ['model'], modelCatalogKnown: true },
  ])
  expect(provider.credentialGroups?.map(group => group.id)).not.toEqual(['first', 'second'])
  expect(provider.credentialSelection).toEqual({ strategy: 'least-recently-used', preferredGroupId: provider.credentialGroups?.[1].id })
  expect(provider.modelAvailability).toEqual([{ modelId: 'model', credentialGroupIds: [provider.credentialGroups?.[1].id], lastSyncedAt: undefined }])
  expect(countProviderCredentialsForModel(provider, 'Model')).toBe(0)
})

it.each(['keys', 'apiKeys', 'tokens', 'credentials', 'credential_groups', 'key', 'api_key'])('accepts strings and named objects inside %s', field => {
  const result = parse({ baseUrl: endpoint, [field]: ['opaque+/value=', { name: 'Stopped', key: 'fixture-stopped', enabled: false }] })
  expect(result.providers[0].credentialGroups).toMatchObject([
    { apiKey: 'opaque+/value=', enabled: true }, { label: 'Stopped', apiKey: 'fixture-stopped', enabled: false },
  ])
})

it('keeps explicit empty model selection and a known empty owner catalog', () => {
  const provider = parse({ baseUrl: endpoint, models: ['archived'], enabledModels: [], credentialGroups: [
    { id: 'empty', apiKey: 'fixture-empty', availableModels: [], modelCatalogKnown: true },
  ] }).providers[0]
  expect(provider.models).toEqual(['archived'])
  expect(provider.enabledModels).toEqual([])
  expect(provider.credentialGroups?.[0]).toMatchObject({ modelCatalogKnown: true, availableModels: [] })
  expect(countProviderCredentialsForModel(provider, 'archived')).toBe(0)
})

it('does not reactivate a disabled structured key when the legacy apiKey repeats it', () => {
  const provider = parse({ baseUrl: endpoint, apiKey: 'fixture-disabled', credentialGroups: [
    { id: 'stopped', label: 'Stopped', apiKey: 'fixture-disabled', enabled: false },
  ], credentialSelection: { strategy: 'balanced', preferredGroupId: 'stopped' } }).providers[0]
  expect(provider.credentialGroups).toHaveLength(1)
  expect(provider.credentialGroups?.[0]).toMatchObject({ label: 'Stopped', apiKey: 'fixture-disabled', enabled: false })
  expect(provider.credentialSelection?.preferredGroupId).toBe(provider.credentialGroups?.[0].id)
})

it('preserves JSON record boundaries without an explicit endpoint on every record', () => {
  const result = parse([{ name: 'First', presetId: 'openai', apiKey: 'fixture-first' }, { name: 'Second', presetId: 'openai', apiKey: 'fixture-second' }])
  expect(result.providers.map(provider => [provider.name, provider.credentialGroups?.map(group => group.apiKey)])).toEqual([
    ['First', ['fixture-first']], ['Second', ['fixture-second']],
  ])
})

it('only lets a declared protocol override a conflicting guess made from the connection name', () => {
  const connection = { name: 'OpenAI gateway', baseUrl: endpoint, apiKey: 'fixture-auth' }
  expect(parse(connection).providers[0]).toMatchObject({ presetId: 'openai' })
  expect(parse({ ...connection, baseUrl: undefined, wireProtocol: 'openai-compatible' }).providers[0])
    .toMatchObject({ presetId: 'openai' })
  expect(parse({ ...connection, presetId: 'openai', wireProtocol: 'anthropic-compatible' }).providers[0])
    .toMatchObject({ presetId: 'openai', wireProtocol: undefined })
  expect(parse({ ...connection, baseUrl: 'https://api.openai.com/v1', wireProtocol: 'anthropic-compatible' }).providers[0])
    .toMatchObject({ presetId: 'openai', wireProtocol: undefined })
})

it('does not reinterpret JSON string contents as extra connection fields', () => {
  const provider = parse({ name: 'Display\nBase URL: https://unrelated.invalid/v1', baseUrl: endpoint,
    apiKey: 'opaque;value', models: ['relay/Model;variant', 'relay/model'] }).providers[0]
  expect(provider.baseUrl).toBe(endpoint)
  expect(provider.models).toEqual(['relay/Model;variant', 'relay/model'])
  expect(provider.credentialGroups?.map(group => group.apiKey)).toEqual(['opaque;value'])
})

it('ignores blank or non-string keys and a preferred reference to a rejected key', () => {
  const provider = parse({ baseUrl: endpoint, credentialGroups: [
    { id: 'blank', apiKey: '   ' }, { id: 'bad', apiKey: 123 }, { id: 'valid', apiKey: 'fixture-valid' },
  ], credentialSelection: { strategy: 'balanced', preferredGroupId: 'blank' } }).providers[0]
  expect(provider.credentialGroups?.map(group => group.apiKey)).toEqual(['fixture-valid'])
  expect(provider.credentialSelection?.preferredGroupId).toBeUndefined()
})

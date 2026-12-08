import {
  getSettingsModelDisplayAlias,
  normalizeSettingsIdentityPreferences,
  normalizeSettingsLastPreferredModel,
  normalizeSettingsModelDisplayAliases,
  SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT,
  SettingsModelDisplayAliasLimitError,
  upsertSettingsModelDisplayAlias,
} from './identity'
import { createSettingsPersistence } from './application/settingsPersistence'
import type { Settings } from '@/types/settingsContracts'

describe('last explicitly preferred model', () => {
  const preference = { schema: 'islemind.global-model-preference.v1' as const, providerId: 'p', model: 'alias' }
  it('validates the versioned pair without filling missing preferences', () => {
    expect(normalizeSettingsLastPreferredModel(undefined)).toBeUndefined()
    expect(normalizeSettingsLastPreferredModel({ ...preference, model: '' })).toBeUndefined()
    expect(normalizeSettingsLastPreferredModel(preference)).toEqual(preference)
    expect(() => normalizeSettingsLastPreferredModel({ ...preference, schema: 'islemind.global-model-preference.v2' })).toThrow()
  })
  it.each([
    { ...preference, providerId: 'cafe\u0301' },
    { ...preference, model: 'cafe\u0301' },
  ])('preserves opaque Unicode code points in a preferred model pair: %j', pair => {
    expect(normalizeSettingsLastPreferredModel(pair)).toEqual(pair)
  })
  it.each(['providerId', 'model'] as const)('trims %s while enforcing its original Unicode code point limit', field => {
    const id = 'e\u0301'.repeat(100)
    expect(normalizeSettingsLastPreferredModel({ ...preference, [field]: ` ${id} ` })).toEqual({ ...preference, [field]: id })
    expect(normalizeSettingsLastPreferredModel({ ...preference, [field]: `${id}x` })).toBeUndefined()
  })
  it('survives storage reconstruction without changing the configured default', async () => {
    let record: Settings | null = null
    const records = { read: async () => record, write: async (settings: Settings) => { record = JSON.parse(JSON.stringify(settings)) } }
    const settings = { defaultProvider: 'different-default', lastPreferredModel: preference } as Settings
    await createSettingsPersistence(records).save(normalizeSettingsIdentityPreferences(settings))
    expect(await createSettingsPersistence(records).load()).toEqual(settings)
  })
  it('propagates save failure rather than reporting durable global preference', async () => {
    const persistence = createSettingsPersistence({ read: async () => null, write: async () => { throw new Error('storage unavailable') } })
    await expect(persistence.save({ lastPreferredModel: preference } as Settings)).rejects.toThrow('storage unavailable')
  })
})

it('keeps Unicode display identities distinct while normalizing their visible names', () => {
  const first = { providerId: 'cafe\u0301', modelId: 'modele\u0301', displayName: 'First' }
  const second = { providerId: 'café', modelId: 'modelé', displayName: 'Second' }
  const aliases = [first, second]
  expect(normalizeSettingsModelDisplayAliases(aliases)).toEqual(aliases)
  expect(getSettingsModelDisplayAlias(aliases, first.providerId, first.modelId)).toBe('First')
  expect(upsertSettingsModelDisplayAlias(aliases, { ...first, displayName: '  Cafe\u0301   team  ' })).toEqual([
    second, { ...first, displayName: 'Café team' },
  ])
})

it('rejects a new display alias at capacity without evicting an existing identity', () => {
  const full = Array.from({ length: SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT }, (_, index) => ({
    providerId: 'saved', modelId: `model-${index}`, displayName: `Name ${index}`,
  }))
  const original = JSON.stringify(full)
  expect(() => upsertSettingsModelDisplayAlias(full, { providerId: 'new', modelId: 'model', displayName: 'New name' })).toThrow(SettingsModelDisplayAliasLimitError)
  expect(JSON.stringify(full)).toBe(original)
})

it('allows updating and clearing an existing display alias at capacity', () => {
  const full = Array.from({ length: SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT }, (_, index) => ({
    providerId: 'saved', modelId: `model-${index}`, displayName: `Name ${index}`,
  }))
  const updated = upsertSettingsModelDisplayAlias(full, { ...full[0], displayName: 'Updated name' })!
  expect(updated).toHaveLength(SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT)
  expect(getSettingsModelDisplayAlias(updated, full[0].providerId, full[0].modelId)).toBe('Updated name')
  expect(upsertSettingsModelDisplayAlias(full, { ...full[0], displayName: '' })).toEqual(full.slice(1))
})

it.each(['providerId', 'modelId'] as const)('rejects an unsupported display alias %s without returning an unchanged list as success', field => {
  const saved = [{ providerId: 'saved', modelId: 'model', displayName: 'Saved name' }]
  for (const id of ['', 'bad\u0000id', 'x'.repeat(201)]) {
    expect(() => upsertSettingsModelDisplayAlias(saved, { providerId: 'provider', modelId: 'model', [field]: id, displayName: 'New name' })).toThrow()
  }
  expect(saved).toEqual([{ providerId: 'saved', modelId: 'model', displayName: 'Saved name' }])
})

it('preserves both display alias identifiers at the code point boundary through persistence', async () => {
  const input = { providerId: '😀'.repeat(200), modelId: 'e\u0301'.repeat(100), displayName: 'Boundary name' }
  const aliases = upsertSettingsModelDisplayAlias(undefined, input)
  let record: Settings | null = null
  const persistence = createSettingsPersistence({ read: async () => record, write: async settings => { record = JSON.parse(JSON.stringify(settings)) } })
  await persistence.save({ modelDisplayAliases: aliases } as Settings)
  expect((await persistence.load())?.modelDisplayAliases).toEqual([input])
})

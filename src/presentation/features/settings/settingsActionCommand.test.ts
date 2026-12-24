import { changeAppLanguage } from '@/i18n'
import { PortableImportRecoveryPendingError } from '@/modules/data-management'
import { useSettingsStore } from '@/store/settingsStore'
import { executeSettingsAction, type SettingsActionCommandRequest } from './settingsActionCommand'

jest.mock('@/i18n', () => ({ changeAppLanguage: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/store/settingsStore', () => {
  const settings = {
    setTheme: jest.fn(),
    setThemeId: jest.fn(),
    setThemeAccent: jest.fn(),
    setLanguage: jest.fn(),
    updateSettings: jest.fn(),
  }
  return { useSettingsStore: { getState: () => settings } }
})

const mutations = [
  { name: 'set_theme_mode', arguments: { theme: 'dark' }, storeMethod: 'setTheme', value: 'dark' },
  { name: 'set_theme_family', arguments: { family: 'minimal' }, storeMethod: 'setThemeId', value: 'minimal' },
  { name: 'set_theme_accent', arguments: { color: '#123456' }, storeMethod: 'setThemeAccent', value: '#123456' },
  { name: 'set_language', arguments: { language: 'en' }, storeMethod: 'setLanguage', value: 'en' },
  { name: 'set_feature_flag', arguments: { flag: 'haptics', enabled: true }, storeMethod: 'updateSettings', value: { hapticsEnabled: true } },
] as const satisfies readonly (Pick<SettingsActionCommandRequest, 'name' | 'arguments'> & {
  storeMethod: keyof ReturnType<typeof useSettingsStore.getState>
  value: unknown
})[]

it.each(mutations)('reports a failed $name instead of success when the settings save is rejected', async ({ name, arguments: args, storeMethod, value }) => {
  jest.clearAllMocks()
  const save = jest.mocked(useSettingsStore.getState()[storeMethod])
  save.mockRejectedValueOnce(new PortableImportRecoveryPendingError())

  const result = await executeSettingsAction({ name, arguments: args, source: 'local-intent' })

  expect(save).toHaveBeenCalledWith(value)
  expect(result).toMatchObject({ ok: false, trace: { status: 'error' } })
  expect(changeAppLanguage).not.toHaveBeenCalled()
})

it('gives concurrent settings actions distinct trace identities within the same millisecond', async () => {
  jest.clearAllMocks()
  const now = jest.spyOn(Date, 'now').mockReturnValue(1234)
  try {
    const request: SettingsActionCommandRequest = {
      name: 'set_feature_flag', arguments: { flag: 'haptics', enabled: true }, source: 'builtin-tool',
    }
    const results = await Promise.all([executeSettingsAction(request), executeSettingsAction(request)])
    expect(new Set(results.map(result => result.trace.id)).size).toBe(2)
    expect(results.every(result => result.ok)).toBe(true)
  } finally { now.mockRestore() }
})

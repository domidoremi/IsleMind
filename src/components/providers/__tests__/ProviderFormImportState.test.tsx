import { useState } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { Pressable, Text } from 'react-native'
import { ProviderFormModal } from '../ProviderSettingsContent'
import { getPolicyAllowedProviderModels } from '@/bootstrap/providerModelAccess'
import { credentialCanUseProviderModel } from '@/modules/providers/providerModelCatalog'

const mockConfirm = jest.fn()
const mockToast = jest.fn()
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal', mode: 'light', isDark: false }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('expo-clipboard', () => ({ hasStringAsync: async () => false, getStringAsync: jest.fn() }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  const Button = ({ label, ...props }: any) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>
  return {
    IsleButton: Button, IsleIconButton: Button, IslePressable: Pressable, IsleOverlayPressable: Pressable,
    IsleProgress: jest.requireActual('@/components/ui/isle/IsleKit').IsleProgress,
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} />,
    useIsleDialog: () => ({ confirm: mockConfirm, notice: jest.fn(), toast: mockToast }),
  }
})

type Screen = Awaited<ReturnType<typeof render>>
const pausedKey = 'synthetic-form-import-paused'
const preferredKey = 'synthetic-form-import-preferred'
function connection(extra: Record<string, unknown> = {}) {
  return {
    name: 'Structured form fixture', baseUrl: 'http://127.0.0.1:18741/v1',
    wireProtocol: 'anthropic-compatible', models: ['Model', 'model'], enabledModels: [],
    manualModels: ['model'], modelCatalogKnown: true,
    credentialGroups: [
      { id: 'paused', label: 'Paused owner', apiKey: pausedKey, enabled: false,
        availableModels: ['Model'], modelCatalogKnown: true },
      { id: 'preferred', label: 'Empty owner', apiKey: preferredKey, enabled: true,
        availableModels: [], modelCatalogKnown: true },
    ],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'preferred' },
    ...extra,
  }
}
async function paste(screen: Screen, extra: Record<string, unknown> = {}) {
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), JSON.stringify(connection(extra)))
}
async function save(screen: Screen) {
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
}
beforeEach(() => {
  jest.clearAllMocks()
  mockConfirm.mockResolvedValue(true)
})

it('saves imported paused keys, catalogs, catalog history and preference after editing the address', async () => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { invalidatedCatalogModels: ['removed-model'] })
    await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'http://127.0.0.1:18741/edited/v1')
    await save(screen)
    expect(submit).toHaveBeenCalledTimes(1)
    const provider = submit.mock.calls[0][0]
    expect(provider).toMatchObject({ baseUrl: 'http://127.0.0.1:18741/edited/v1',
      wireProtocol: 'anthropic-compatible', enabled: false, models: ['Model', 'model'],
      enabledModels: [], manualModels: ['model'], modelCatalogKnown: true, invalidatedCatalogModels: ['removed-model'] })
    expect(provider.credentialGroups).toEqual([
      expect.objectContaining({ apiKey: pausedKey, label: 'Paused owner', enabled: false,
        availableModels: ['Model'], modelCatalogKnown: true }),
      expect.objectContaining({ apiKey: preferredKey, label: 'Empty owner', enabled: true,
        availableModels: [], modelCatalogKnown: true }),
    ])
    expect(provider.credentialSelection).toEqual({
      strategy: 'least-recently-used', preferredGroupId: provider.credentialGroups[1].id,
    })
  } finally { await screen.unmount() }
})

it('removes a deleted preferred key while keeping the remaining imported key status and selection strategy', async () => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen)
    await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), pausedKey)
    await save(screen)
    const provider = submit.mock.calls[0][0]
    expect(provider.credentialGroups).toEqual([
      expect.objectContaining({ apiKey: pausedKey, label: 'Paused owner', enabled: false,
        availableModels: ['Model'], modelCatalogKnown: true }),
    ])
    expect(provider.credentialSelection).toEqual({ strategy: 'least-recently-used', preferredGroupId: undefined })
    expect(provider.enabledModels).toEqual([])
  } finally { await screen.unmount() }
})

it('replaces the first imported model list and selection when another configuration has an empty catalog', async () => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { invalidatedCatalogModels: ['removed-model'] })
    await paste(screen, { name: 'Replacement fixture', models: [], enabledModels: [], manualModels: [] })
    await save(screen)
    expect(submit.mock.calls[0][0]).toMatchObject({
      name: 'Replacement fixture', models: [], enabledModels: [], manualModels: [], modelCatalogKnown: true,
    })
    expect(submit.mock.calls[0][0].invalidatedCatalogModels).toBeUndefined()
  } finally { await screen.unmount() }
})

it.each([
  { operation: 'adds', text: 'Model\nmodel\nnew-model', models: ['Model', 'model', 'new-model'], manual: ['model', 'new-model'] },
  { operation: 'replaces', text: 'new-model', models: ['new-model'], manual: ['new-model'] },
  { operation: 'removes', text: 'Model', models: ['Model'], manual: [] },
  { operation: 'clears', text: '', models: [], manual: [] },
])('$operation imported models while preserving remote catalog ownership', async ({ text, models, manual }) => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { enabledModels: ['model'] })
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
    await fireEvent.changeText(screen.getByLabelText('settings.models'), text)
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    expect(submit).toHaveBeenCalledTimes(1)
    const provider = submit.mock.calls[0][0]
    expect(provider.models).toEqual(models)
    expect(provider.manualModels).toEqual(manual)
    expect(provider.enabledModels).toEqual(manual)
    expect(getPolicyAllowedProviderModels(provider)).toEqual(manual)
    expect(provider.credentialGroups).toEqual([
      expect.objectContaining({ apiKey: pausedKey, enabled: false, availableModels: ['Model'], modelCatalogKnown: true }),
      expect.objectContaining({ apiKey: preferredKey, enabled: true, availableModels: [], modelCatalogKnown: true }),
    ])
    expect(credentialCanUseProviderModel(provider, provider.credentialGroups[1], 'Model')).toBe(false)
  } finally { await screen.unmount() }
})

it.each([
  { selected: undefined, allowed: ['model'] },
  { selected: [], allowed: [] },
  { selected: ['model'], allowed: ['model'] },
])('preserves unedited imported model selection $selected', async ({ selected, allowed }) => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { enabledModels: selected })
    await save(screen)
    const provider = submit.mock.calls[0][0]
    expect(provider.models).toEqual(['Model', 'model'])
    expect(provider.manualModels).toEqual(['model'])
    expect(provider.enabledModels).toEqual(selected)
    expect(getPolicyAllowedProviderModels(provider)).toEqual(allowed)
  } finally { await screen.unmount() }
})

it('keeps imported manual models and choices absent from the aggregate input when adding another model', async () => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { manualModels: ['model', 'hidden-manual'], enabledModels: ['model', 'hidden-manual'] })
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
    await fireEvent.changeText(screen.getByLabelText('settings.models'), 'Model\nmodel\nnew-model')
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    const provider = submit.mock.calls[0][0]
    expect(provider.manualModels).toEqual(['model', 'hidden-manual', 'new-model'])
    expect(provider.enabledModels).toEqual(['model', 'hidden-manual', 'new-model'])
    expect(getPolicyAllowedProviderModels(provider)).toEqual(['model', 'hidden-manual', 'new-model'])
  } finally { await screen.unmount() }
})

it.each([
  { operation: 'adds', text: 'old-model\nnew-model', models: ['old-model', 'new-model'] },
  { operation: 'replaces', text: 'new-model', models: ['new-model'] },
  { operation: 'clears', text: '', models: [] },
])('$operation legacy manual models without changing implicit model selection', async ({ text, models }) => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { models: ['old-model'], manualModels: undefined, enabledModels: undefined,
      modelCatalogKnown: undefined, credentialGroups: [{ id: 'legacy', label: 'Legacy', apiKey: preferredKey, enabled: true }] })
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
    await fireEvent.changeText(screen.getByLabelText('settings.models'), text)
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    const provider = submit.mock.calls[0][0]
    expect(provider.models).toEqual(models)
    expect(provider.manualModels).toEqual(models)
    expect(provider.enabledModels).toBeUndefined()
    expect(getPolicyAllowedProviderModels(provider)).toEqual(models)
  } finally { await screen.unmount() }
})

it.each([
  { operation: 'removes one', text: 'remote-keep', selected: ['remote-keep'] },
  { operation: 'clears all', text: '', selected: [] },
])('$operation remote model selections without deleting their credential catalogs', async ({ text, selected }) => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { models: ['remote-keep', 'remote-drop'], manualModels: [], enabledModels: undefined,
      invalidatedCatalogModels: ['removed-model'],
      credentialGroups: [
        { id: 'paused', label: 'Paused owner', apiKey: pausedKey, enabled: false,
          availableModels: ['Model'], modelCatalogKnown: true },
        { id: 'remote', label: 'Remote', apiKey: preferredKey, enabled: true,
          availableModels: ['remote-keep', 'remote-drop'], modelCatalogKnown: true },
      ] })
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
    await fireEvent.changeText(screen.getByLabelText('settings.models'), text)
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    const provider = submit.mock.calls[0][0]
    expect(provider.manualModels).toEqual([])
    expect(provider.enabledModels).toEqual(selected)
    expect(getPolicyAllowedProviderModels(provider)).toEqual(selected)
    expect(provider.credentialGroups[0]).toMatchObject({ enabled: false, availableModels: ['Model'] })
    expect(provider.credentialGroups[1].availableModels).toEqual(['remote-keep', 'remote-drop'])
    expect(provider.invalidatedCatalogModels).toEqual(['removed-model'])
  } finally { await screen.unmount() }
})

it('does not turn paused or invalidated remote models into manual models when adding their IDs', async () => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  try {
    await paste(screen, { models: ['model'], enabledModels: ['model'], invalidatedCatalogModels: ['removed-model'] })
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
    await fireEvent.changeText(screen.getByLabelText('settings.models'), 'model\nModel\nremoved-model\nnew-model')
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    const provider = submit.mock.calls[0][0]
    expect(provider.manualModels).toEqual(['model', 'new-model'])
    expect(provider.enabledModels).toEqual(['model', 'Model', 'removed-model', 'new-model'])
    expect(provider.invalidatedCatalogModels).toEqual(['removed-model'])
    expect(getPolicyAllowedProviderModels(provider)).toEqual(['model', 'new-model'])
    expect(credentialCanUseProviderModel(provider, provider.credentialGroups[1], 'Model')).toBe(false)
    expect(credentialCanUseProviderModel(provider, provider.credentialGroups[1], 'removed-model')).toBe(false)
    expect(credentialCanUseProviderModel(provider, provider.credentialGroups[1], 'new-model')).toBe(true)
  } finally { await screen.unmount() }
})

it('keeps the updated import when a pending discard approves an older catalog state', async () => {
  let settle!: (value: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { settle = resolve }))
  const close = jest.fn()
  const screen = await render(<ProviderFormModal visible onClose={close} onSubmit={jest.fn()} />)
  try {
    await paste(screen)
    await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await paste(screen, { modelCatalogKnown: false })
    await act(async () => { settle(true) })
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByLabelText('providerSettings.tokens').props.value).toContain(pausedKey)
  } finally { await screen.unmount() }
})

it('discards imported access state before a later ordinary connection is opened and saved', async () => {
  const submit = jest.fn().mockResolvedValue(undefined)
  function Session() {
    const [visible, setVisible] = useState(true)
    return <>
      <Pressable testID="reopen-import-form" onPress={() => setVisible(true)}><Text>Reopen</Text></Pressable>
      <ProviderFormModal visible={visible} onClose={() => setVisible(false)} onSubmit={submit} />
    </>
  }
  const screen = await render(<Session />)
  try {
    await paste(screen)
    await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    await fireEvent.press(screen.getByTestId('reopen-import-form'))
    await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'http://127.0.0.1:18741/v1')
    await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'synthetic-fresh-form-key')
    await save(screen)
    const provider = submit.mock.calls[0][0]
    expect(provider.models).toEqual([])
    expect(provider.credentialGroups).toHaveLength(1)
    expect(provider.credentialGroups[0].apiKey).toBe('synthetic-fresh-form-key')
    expect(provider.enabledModels).toBeUndefined()
    expect(provider.manualModels).toBeUndefined()
    expect(provider.modelCatalogKnown).toBeUndefined()
    expect(provider.credentialSelection).toBeUndefined()
  } finally { await screen.unmount() }
})

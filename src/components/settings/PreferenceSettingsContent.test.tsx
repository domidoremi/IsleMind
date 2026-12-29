import { act, fireEvent, render, within } from '@testing-library/react-native'
import { PanResponder, Platform } from 'react-native'
import { PreferenceSettingsContent } from './PreferenceSettingsContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import { SettingsSectionContext } from './SettingsSection'

let mockSettings: Record<string, unknown> = {}
const mockUpdate = jest.fn((patch: object) => Object.assign(mockSettings, patch))
const mockFlush = jest.fn()
const mockToast = jest.fn()
const mockConfirm = jest.fn()
const mockFileRuntime = jest.fn(() => true)
const mockRequestDirectory = jest.fn()
jest.mock('@/platform/native/androidFileOperations', () => ({ createAndroidFileOperationsPort: () => ({ isAvailable: () => mockFileRuntime() }) }))
jest.mock('expo-file-system/legacy', () => ({ StorageAccessFramework: { requestDirectoryPermissionsAsync: () => mockRequestDirectory() } }))
let mockSave: (() => void) | undefined
let mockRemove: (event: { data: { action: unknown } }) => void
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: Object.assign((select: any) => select({ settings: mockSettings }), { getState: () => ({ settings: mockSettings }) }) }))
jest.mock('./usePreferenceUndo', () => ({ usePreferenceUndo: () => ({ updateSettings: mockUpdate, canUndo: false }) }))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({ flushPersistedSettings: () => mockFlush() }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: jest.fn(), addListener: jest.fn() }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (_: boolean, callback: typeof mockRemove) => { mockRemove = callback } }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable: MockPressable, Text, TextInput, View } = require('react-native')
  return {
    IslePressable: MockPressable, IsleToggle: View,
    IsleField: ({ label, labelAccessory, inputProps }: any) => <View>{labelAccessory}<TextInput accessibilityLabel={label} {...inputProps} /></View>,
    IsleButton: ({ label, ...props }: any) => {
      if (label === 'settingsWorkspace.save') mockSave = props.onPress
      return <MockPressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></MockPressable>
    },
    useIsleDialog: () => ({ toast: mockToast, confirm: mockConfirm }),
  }
})
function Page() {
  return <SettingsEditBoundary><SettingsSectionContext.Provider value={{ register: () => undefined }}><PreferenceSettingsContent /></SettingsSectionContext.Provider></SettingsEditBoundary>
}
beforeEach(() => { jest.clearAllMocks(); mockSave = undefined; mockSettings = { defaultTemperature: 0.7 }; mockFlush.mockResolvedValue(undefined); mockConfirm.mockResolvedValue(true) })
afterEach(() => jest.restoreAllMocks())

it('previews scoped, confirmed and external actions on demand without requesting access', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const screen = await render(<Page />)
  const toggle = screen.getByRole('button', { name: 'deviceCapabilities.title' })
  expect(toggle.props.accessibilityState.expanded).toBe(false)
  expect(mockFileRuntime).not.toHaveBeenCalled()
  await fireEvent.press(toggle)
  expect(toggle.props.accessibilityState.expanded).toBe(true)
  const files = within(screen.getByTestId('device-tools-files'))
  for (const key of ['picker', 'readOnly', 'confirm']) expect(files.getByText(`deviceCapabilities.status.${key}`)).toBeVisible()
  const calendar = within(screen.getByTestId('device-tools-calendar'))
  expect(calendar.getByText(/calendar.open_create_event.*reminder.open_create_todo/)).toBeVisible()
  expect(calendar.getByText('deviceCapabilities.status.handoff')).toBeVisible()
  expect(within(screen.getByTestId('device-tools-alarm')).getByText('deviceCapabilities.status.confirm')).toBeVisible()
  Object.assign(mockSettings, { agentWorkflowAllowReadWriteTools: false, agentWorkflowAllowReadOnlyTools: false })
  await screen.rerender(<Page />)
  expect(files.getByText('deviceCapabilities.status.readDisabled')).toBeVisible()
  expect(files.getByText('deviceCapabilities.status.writeDisabled')).toBeVisible()
  expect(screen.queryByText('deviceCapabilities.status.handoff')).toBeNull()
  await fireEvent.press(toggle)
  expect(screen.queryByTestId('device-tools-files')).toBeNull()
  expect(mockRequestDirectory).not.toHaveBeenCalled()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each(['android', 'web'] as const)('opens the target with actual platform and file bridge limits on %s', async os => {
  jest.replaceProperty(Platform, 'OS', os)
  mockFileRuntime.mockReturnValue(false)
  try {
    const screen = await render(<SettingsEditBoundary><SettingsSectionContext.Provider value={{ target: 'device-capabilities', register: () => undefined }}>
      <PreferenceSettingsContent />
    </SettingsSectionContext.Provider></SettingsEditBoundary>)
    const files = within(screen.getByTestId('device-tools-files'))
    expect(files.getByText('deviceCapabilities.status.unavailable')).toBeVisible()
    expect(files.queryByText('deviceCapabilities.status.readOnly')).toBeNull()
    if (os === 'android') {
      expect(files.getByText('deviceCapabilities.status.picker')).toBeVisible()
      expect(within(screen.getByTestId('device-tools-storage')).getByText('deviceCapabilities.status.readOnly')).toBeVisible()
    } else {
      expect(screen.getByText('deviceCapabilities.androidOnly')).toBeVisible()
      expect(screen.getAllByText(/^deviceCapabilities.status./).every(node => node.props.children === 'deviceCapabilities.status.unavailable')).toBe(true)
    }
    expect(mockRequestDirectory).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  } finally { mockFileRuntime.mockReturnValue(true) }
})

const ignoredKeyboardEvents = [
  { key: ' ', repeat: true }, { key: 'Spacebar', repeat: true },
  { key: ' ', defaultPrevented: true }, { key: 'Spacebar', defaultPrevented: true },
  { key: 'Enter' }, { key: 'a' },
]

it.each([
  ['hapticsEnabled', 'settings.haptics'],
  ['commandPaletteEnabled', 'preferences.commandPalette'],
] as const)('changes %s with Web Space and pointer presses exactly once', async (settingKey, label) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockSettings[settingKey] = true
  const screen = await render(<Page />)
  try {
    const toggle = () => screen.getByRole('switch', { name: label })
    expect(toggle()).toBeChecked()
    for (const event of ignoredKeyboardEvents) {
      await fireEvent(toggle(), 'keyDown', { ...event, preventDefault: jest.fn(), stopPropagation: jest.fn() })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(toggle()).toBeChecked()
    }
    for (const [key, checked] of [[' ', false], ['Spacebar', true]] as const) {
      const event = { key, preventDefault: jest.fn(), stopPropagation: jest.fn() }
      await fireEvent(toggle(), 'keyDown', event)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(event.stopPropagation).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenLastCalledWith({ [settingKey]: checked })
      expect(mockSettings[settingKey]).toBe(checked)
      await screen.rerender(<Page />)
      expect(toggle().props.accessibilityState.checked).toBe(checked)
    }
    await fireEvent.press(toggle())
    expect(mockUpdate.mock.calls).toEqual([[{ [settingKey]: false }], [{ [settingKey]: true }], [{ [settingKey]: false }]])
    await screen.rerender(<Page />)
    expect(toggle()).not.toBeChecked()
  } finally {
    await screen.unmount()
    platform.restore()
  }
})

it.each([
  ['defaultTemperature', 'chat.temperature', 'generation-temperature', 0.7],
  ['defaultMaxTokens', 'chat.maxTokens', 'generation-tokens', 1024],
] as const)('selects Web default and custom input for %s without duplicate settings changes', async (settingKey, label, sectionId, saved) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  Object.assign(mockSettings, { defaultTemperature: 0.7, defaultMaxTokens: 1024 })
  const screen = await render(<Page />)
  try {
    const group = () => within(screen.getByTestId(`settings-section-${sectionId}`))
    const modelDefault = () => group().getByRole('radio', { name: 'settingsWorkspace.modelDefault' })
    const custom = () => group().getByRole('radio', { name: 'settingsWorkspace.customValue' })
    const input = () => screen.queryAllByLabelText(label).find(node => node.props.onChangeText)
    expect(custom()).toBeChecked()
    expect(input()).toHaveProp('value', String(saved))
    for (const event of ignoredKeyboardEvents) {
      await fireEvent(modelDefault(), 'keyDown', { ...event, preventDefault: jest.fn(), stopPropagation: jest.fn() })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(custom()).toBeChecked()
      expect(input()).toHaveProp('value', String(saved))
    }

    const space = { key: ' ', preventDefault: jest.fn(), stopPropagation: jest.fn() }
    await fireEvent(modelDefault(), 'keyDown', space)
    expect(space.preventDefault).toHaveBeenCalledTimes(1)
    expect(space.stopPropagation).toHaveBeenCalledTimes(1)
    expect(mockUpdate.mock.calls).toEqual([[{ [settingKey]: undefined }]])
    expect(mockSettings[settingKey]).toBeUndefined()
    await screen.rerender(<Page />)
    expect(modelDefault()).toBeChecked()
    expect(custom()).not.toBeChecked()
    expect(input()).toBeUndefined()

    const spacebar = { key: 'Spacebar', preventDefault: jest.fn(), stopPropagation: jest.fn() }
    await fireEvent(custom(), 'keyDown', spacebar)
    expect(spacebar.preventDefault).toHaveBeenCalledTimes(1)
    expect(spacebar.stopPropagation).toHaveBeenCalledTimes(1)
    expect(custom()).toBeChecked()
    expect(modelDefault()).not.toBeChecked()
    expect(input()).toHaveProp('value', '')
    expect(screen.getByText('settingsWorkspace.chooseValue')).toBeTruthy()
    expect(mockUpdate).toHaveBeenCalledTimes(1)

    await fireEvent.press(modelDefault())
    await screen.rerender(<Page />)
    expect(modelDefault()).toBeChecked()
    expect(input()).toBeUndefined()
    await fireEvent.press(custom())
    expect(custom()).toBeChecked()
    expect(input()).toHaveProp('value', '')
    expect(mockUpdate.mock.calls).toEqual([[{ [settingKey]: undefined }], [{ [settingKey]: undefined }]])
    expect(mockFlush).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    platform.restore()
  }
})

it.each([
  ['defaultTemperature', 'chat.temperature', 'generation-temperature', '1.2'],
  ['defaultMaxTokens', 'chat.maxTokens', 'generation-tokens', '2048'],
] as const)('keeps Web numeric choices locked while %s has an unsaved draft', async (settingKey, label, sectionId, draft) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  Object.assign(mockSettings, { defaultTemperature: 0.7, defaultMaxTokens: 1024 })
  const screen = await render(<Page />)
  try {
    const group = () => within(screen.getByTestId(`settings-section-${sectionId}`))
    const modelDefault = () => group().getByRole('radio', { name: 'settingsWorkspace.modelDefault' })
    const custom = () => group().getByRole('radio', { name: 'settingsWorkspace.customValue' })
    const input = () => screen.getAllByLabelText(label).find(node => node.props.onChangeText)!
    const saved = mockSettings[settingKey]
    await fireEvent.changeText(input(), draft)
    expect(modelDefault()).toBeDisabled()
    expect(custom()).toBeDisabled()
    for (const key of [' ', 'Spacebar']) {
      const event = { key, preventDefault: jest.fn(), stopPropagation: jest.fn() }
      await act(() => modelDefault().props.onKeyDown(event))
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(event.stopPropagation).toHaveBeenCalledTimes(1)
      expect(modelDefault()).not.toBeChecked()
      expect(custom()).toBeChecked()
      expect(input()).toHaveProp('value', draft)
      expect(mockSettings[settingKey]).toBe(saved)
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockFlush).not.toHaveBeenCalled()
    }
    await fireEvent.press(modelDefault())
    expect(custom()).toBeChecked()
    expect(input()).toHaveProp('value', draft)
    expect(mockUpdate).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    platform.restore()
  }
})

it('keeps Web numeric choices locked while another preference is saving', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  Object.assign(mockSettings, { defaultTemperature: 0.7, defaultMaxTokens: 1024 })
  let finish: () => void = () => undefined
  mockFlush.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  const screen = await render(<Page />)
  try {
    const input = screen.getAllByLabelText('preferences.assistantDisplayName').find(node => node.props.onChangeText)
    if (!input) throw new Error('Missing identity input')
    await fireEvent.changeText(input, 'Assistant')
    await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
    expect(mockFlush).toHaveBeenCalledTimes(1)
    for (const sectionId of ['generation-temperature', 'generation-tokens']) {
      const group = within(screen.getByTestId(`settings-section-${sectionId}`))
      const modelDefault = group.getByRole('radio', { name: 'settingsWorkspace.modelDefault' })
      const custom = group.getByRole('radio', { name: 'settingsWorkspace.customValue' })
      expect(modelDefault).toBeDisabled()
      expect(custom).toBeDisabled()
      for (const key of [' ', 'Spacebar']) {
        await act(() => modelDefault.props.onKeyDown({ key, preventDefault: jest.fn(), stopPropagation: jest.fn() }))
        expect(custom).toBeChecked()
        expect(modelDefault).not.toBeChecked()
      }
    }
    expect(mockUpdate.mock.calls).toEqual([[{ assistantDisplayName: 'Assistant' }]])
    expect(mockSettings.defaultTemperature).toBe(0.7)
    expect(mockSettings.defaultMaxTokens).toBe(1024)
  } finally {
    await act(async () => { finish(); await Promise.resolve() })
    await screen.unmount()
    platform.restore()
  }
})

it('uses measured content width at large font scale and preserves drafts across reflow', async () => {
  // Android landscape has room for two columns by window width, but not after
  // safe-area/page padding and the parent's maxWidth have been applied.
  const dimensions = jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({ width: 872, height: 393, scale: 2.75, fontScale: 2 })
  const screen = await render(<Page />)
  const input = () => screen.getAllByLabelText('chat.temperature').find(node => node.props.onChangeText)!
  await fireEvent.changeText(input(), '1.25')
  await fireEvent(screen.getByTestId('preference-settings-content'), 'layout', { nativeEvent: { layout: { width: 808, height: 600 } } })
  expect(screen.getByTestId('preference-generation-fields')).toHaveStyle({ flexDirection: 'column' })
  dimensions.mockReturnValue({ width: 1200, height: 800, scale: 2.75, fontScale: 2 })
  await screen.rerender(<Page />)
  expect(screen.getByTestId('preference-generation-fields')).toHaveStyle({ flexDirection: 'column' })
  dimensions.mockReturnValue({ width: 872, height: 393, scale: 2.75, fontScale: 1 })
  await screen.rerender(<Page />)
  expect(screen.getByTestId('preference-generation-fields')).toHaveStyle({ flexDirection: 'row' })
  await fireEvent(screen.getByTestId('preference-settings-content'), 'layout', { nativeEvent: { layout: { width: 350, height: 1000 } } })
  expect(screen.getByTestId('preference-generation-fields')).toHaveStyle({ flexDirection: 'column' })
  expect(input().props.value).toBe('1.25')
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('keeps exact numeric input on blur, rejects incomplete values, and saves only explicitly', async () => {
  const screen = await render(<Page />)
  const input = screen.getAllByLabelText('chat.temperature').find(node => node.props.onChangeText)!
  await fireEvent.changeText(input, '.')
  await fireEvent(input, 'blur')
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'settingsWorkspace.save' })).toBeDisabled()
  expect(screen.getByText('settingsWorkspace.error')).toBeTruthy()
  await fireEvent.changeText(input, '1.2')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
  expect(mockUpdate).toHaveBeenCalledWith({ defaultTemperature: 1.2 })
  expect(mockFlush).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('settings-field-defaultTemperature-status').props.accessibilityLabel).toBe('settingsWorkspace.saved')
  expect(screen.getByTestId('settings-field-defaultTemperature-status')).toHaveStyle({ width: 18, height: 18 })
  expect(mockToast).not.toHaveBeenCalled()
})

it.each([
  ['defaultTemperature', 'chat.temperature', 0.7, '1.2', '.', false],
  ['defaultTemperature', 'chat.temperature', 0.7, '1.2', '', false],
  ['defaultMaxTokens', 'chat.maxTokens', 1024, '2048', '', false],
  ['agentWorkflowMaxSteps', 'preferences.agentWorkflowMaxSteps', 4, '6', '', true],
] as const)('rejects a retained numeric save for %s (%s; saved %s, valid %s, incomplete %s, workflow %s)', async (settingKey, label, saved, valid, incomplete, workflow) => {
  mockSettings[settingKey] = saved
  const screen = await render(<Page />)
  try {
    if (workflow) await fireEvent.press(screen.getByTestId('settings-task-workflow'))
    const input = screen.getAllByLabelText(label).find(node => node.props.onChangeText)!
    await fireEvent.changeText(input, valid)
    const save = mockSave
    if (!save) throw new Error('Numeric save control is missing')
    await act(async () => { input.props.onChangeText(incomplete); save(); await Promise.resolve() })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockFlush).not.toHaveBeenCalled()
    expect(mockSettings[settingKey]).toBe(saved)
    expect(input).toHaveProp('value', incomplete)
    expect(screen.getByRole('button', { name: 'settingsWorkspace.save' })).toBeDisabled()
    expect(screen.getByText('settingsWorkspace.error')).toBeTruthy()
    await fireEvent.changeText(input, valid)
    await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith({ [settingKey]: Number(valid) })
    expect(mockFlush).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId(`settings-field-${settingKey}-status`)).toHaveProp('accessibilityLabel', 'settingsWorkspace.saved')
    expect(screen.queryByText('settingsWorkspace.error')).toBeNull()
  } finally { await screen.unmount() }
})

it.each([
  ['defaultTemperature', 'chat.temperature', 0, '−'],
  ['defaultTemperature', 'chat.temperature', 2, '+'],
  ['defaultMaxTokens', 'chat.maxTokens', 128, '−'],
  ['defaultMaxTokens', 'chat.maxTokens', 131072, '+'],
] as const)('does not resave %s at the %s boundary %s with %s', async (settingKey, label, value, direction) => {
  mockSettings[settingKey] = value
  const screen = await render(<Page />)
  await fireEvent.press(screen.getByRole('button', { name: `${label} ${direction}` }))
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('allows a custom minimum to be chosen before a numeric value has been configured', async () => {
  mockSettings.defaultTemperature = undefined
  const screen = await render(<Page />)
  await fireEvent.press(screen.getAllByRole('radio')[1])
  await fireEvent.press(screen.getByRole('button', { name: 'chat.temperature −' }))
  expect(mockUpdate).toHaveBeenCalledTimes(1)
  expect(mockUpdate).toHaveBeenCalledWith({ defaultTemperature: 0 })
})

it.each([
  ['defaultTemperature', 'chat.temperature', 0.7, 0.8],
  ['defaultMaxTokens', 'chat.maxTokens', 1024, 1280],
] as const)('persists an effective increment for %s', async (settingKey, label, value, next) => {
  mockSettings[settingKey] = value
  const screen = await render(<Page />)
  await fireEvent.press(screen.getByRole('button', { name: `${label} +` }))
  expect(mockUpdate).toHaveBeenCalledTimes(1)
  expect(mockUpdate).toHaveBeenCalledWith({ [settingKey]: next })
})

it('retries an explicit numeric save when its optimistic value already matches the draft', async () => {
  const screen = await render(<Page />)
  const input = screen.getAllByLabelText('chat.temperature').find(node => node.props.onChangeText)!
  await fireEvent.changeText(input, '1.2')
  mockFlush.mockRejectedValueOnce(new Error('storage unavailable'))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
  expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy()
  expect(mockSettings.defaultTemperature).toBe(1.2)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
  expect(mockUpdate.mock.calls).toEqual([[{ defaultTemperature: 1.2 }], [{ defaultTemperature: 1.2 }]])
  expect(mockFlush).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('settingsWorkspace.saveFailed')).toBeNull()
  expect(screen.getByTestId('settings-field-defaultTemperature-status').props.accessibilityLabel).toBe('settingsWorkspace.saved')
})

it.each(['unchanged press', 'returned drag', 'changed drag', 'unconfigured minimum'] as const)('persists a slider value only when the setting changes after %s', async gesture => {
  mockSettings.defaultTemperature = gesture === 'unconfigured minimum' ? undefined : 1
  const capture = jest.spyOn(PanResponder, 'create')
  const screen = await render(<Page />)
  if (gesture === 'unconfigured minimum') await fireEvent.press(screen.getAllByRole('radio')[1])
  const control = screen.getByTestId('settings-slider-chat.temperature')
  const callbacks = capture.mock.calls.at(-1)![0]
  await fireEvent(control, 'layout', { nativeEvent: { layout: { width: 200 } } })
  await act(() => {
    const position = gesture === 'unconfigured minimum' ? 0 : 100
    callbacks.onPanResponderGrant?.({ nativeEvent: { pageX: position, locationX: position } } as any, {} as any)
    if (gesture === 'returned drag' || gesture === 'changed drag') {
      callbacks.onPanResponderMove?.({ nativeEvent: { pageX: 150 } } as any, {} as any)
      if (gesture === 'returned drag') callbacks.onPanResponderMove?.({ nativeEvent: { pageX: 100 } } as any, {} as any)
    }
  })
  expect(mockUpdate).not.toHaveBeenCalled()
  await act(() => callbacks.onPanResponderRelease?.({} as any, {} as any))
  if (gesture === 'unchanged press' || gesture === 'returned drag') expect(mockUpdate).not.toHaveBeenCalled()
  else {
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate).toHaveBeenCalledWith({ defaultTemperature: gesture === 'changed drag' ? 1.5 : 0 })
  }
})

it('guards task navigation and clears discarded workflow input without committing', async () => {
  const screen = await render(<Page />)
  await fireEvent.press(screen.getByTestId('settings-task-workflow'))
  await fireEvent.changeText(screen.getByLabelText('preferences.agentWorkflowMaxSteps'), '6')
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(screen.getByTestId('settings-task-workflow'))
  expect(screen.getByLabelText('preferences.agentWorkflowMaxSteps').props.value).toBe('6')
  expect(mockUpdate).not.toHaveBeenCalled()
  await act(async () => { mockRemove({ data: { action: { type: 'POP' } } }); await Promise.resolve() })
  expect(screen.getByLabelText('preferences.agentWorkflowMaxSteps').props.value).toBe('3')
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('preserves identity input after persistence failure and refuses to overwrite an external update', async () => {
  const screen = await render(<Page />)
  const input = screen.getByLabelText('preferences.assistantDisplayName')
  await fireEvent.changeText(input, 'My assistant')
  await fireEvent(input, 'blur')
  expect(mockUpdate).not.toHaveBeenCalled()
  mockFlush.mockRejectedValueOnce(new Error('storage unavailable'))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
  expect(input.props.value).toBe('My assistant')
  expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy()
  expect(mockToast).not.toHaveBeenCalled()
  mockSettings.assistantDisplayName = 'Changed elsewhere'
  mockUpdate.mockClear()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(screen.getByText('settingsWorkspace.conflict')).toBeTruthy()
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.reload' }))
  expect(screen.getByLabelText('preferences.assistantDisplayName').props.value).toBe('Changed elsewhere')
})

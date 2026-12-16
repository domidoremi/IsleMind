import { act, fireEvent, render } from '@testing-library/react-native'
import { PanResponder } from 'react-native'
import { PreferenceSettingsContent } from './PreferenceSettingsContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import { SettingsSectionContext } from './SettingsSection'

let mockSettings: Record<string, unknown> = {}
const mockUpdate = jest.fn((patch: object) => Object.assign(mockSettings, patch))
const mockFlush = jest.fn()
const mockToast = jest.fn()
const mockConfirm = jest.fn()
let mockSave: (() => void) | undefined
let mockRemove: (event: { data: { action: unknown } }) => void
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: Object.assign((select: any) => select({ settings: mockSettings }), { getState: () => ({ settings: mockSettings }) }) }))
jest.mock('./usePreferenceUndo', () => ({ usePreferenceUndo: () => ({ updateSettings: mockUpdate, canUndo: false }) }))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({ flushPersistedSettings: () => mockFlush() }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: jest.fn() }),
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

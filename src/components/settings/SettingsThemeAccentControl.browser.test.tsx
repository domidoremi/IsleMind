import { act, cleanup, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getColors } from '@/theme/colors'
import { SettingsEditBoundary, useSettingsLeave } from './SettingsEditBoundary'
import { SettingsThemeAccentControl, type ThemeAccentDraft } from './SettingsThemeAccentControl'

const mockConfirm = jest.fn()
const mockNavigate = jest.fn()
const mockChange = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockNavigation = { dispatch: jest.fn() }
const mockTranslate = (key: string) => key
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog, IsleButton: () => null }))
jest.mock('@/components/ui/isle/IsleKit', () => ({ IsleInput: require('react-native').TextInput }))
jest.mock('@/components/ui/isle/Pressable', () => ({ IslePressable: require('react-native').Pressable }))
jest.mock('animal-island-ui-rn', () => ({ RadioGroup: require('react-native').View }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('./ThemeRadioMark', () => ({ ThemeRadioMark: () => null }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'raw-accent-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () =>
  jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))

let draftRef: { current: ThemeAccentDraft }
let leaveEditor: () => Promise<void>
function AccentEditor({ value }: { value?: string }) {
  const leave = useSettingsLeave()
  leaveEditor = () => leave(mockNavigate)
  return <SettingsThemeAccentControl value={value} draftRef={draftRef} onChange={mockChange} previewOnly />
}

let browser: EventTarget
let originalWindow: PropertyDescriptor | undefined
let originalPlatform: typeof Platform.OS
beforeEach(() => {
  jest.clearAllMocks()
  mockConfirm.mockReset().mockResolvedValue(false)
  jest.mocked(useAppTheme).mockReturnValue({
    colors: getColors('light', 'minimal'), canonicalThemeId: 'minimal', mode: 'light',
  } as ReturnType<typeof useAppTheme>)
  draftRef = { current: {} }
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  originalPlatform = Platform.OS
  browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
})
afterEach(async () => {
  await cleanup()
  Platform.OS = originalPlatform
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

it('protects the first incomplete raw color from unload before React renders it', async () => {
  const screen = await render(<SettingsEditBoundary><AccentEditor /></SettingsEditBoundary>)
  const unload = new Event('beforeunload', { cancelable: true })
  await act(() => {
    screen.getByTestId('settings-theme-accent-input').props.onChangeText('#1')
    browser.dispatchEvent(unload)
  })

  expect(unload.defaultPrevented).toBe(true)
  expect(draftRef.current.text).toBe('#1')
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockChange).not.toHaveBeenCalled()
})

it.each([false, true])('reviews same-batch incomplete raw input before leaving (approved: %s)', async approved => {
  mockConfirm.mockResolvedValueOnce(approved)
  const screen = await render(<SettingsEditBoundary><AccentEditor /></SettingsEditBoundary>)
  await act(async () => {
    screen.getByTestId('settings-theme-accent-input').props.onChangeText('#1')
    await leaveEditor()
  })

  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', approved ? '' : '#1')
  expect(draftRef.current.text).toBe(approved ? undefined : '#1')
  expect(mockChange).not.toHaveBeenCalled()
})

it.each([undefined, '#112233'])('permits unload and leave immediately after restoring the original raw text (%s)', async value => {
  const screen = await render(<SettingsEditBoundary><AccentEditor value={value} /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('settings-theme-accent-input').props.onChangeText('#1'))
  const unload = new Event('beforeunload', { cancelable: true })
  await act(async () => {
    screen.getByTestId('settings-theme-accent-input').props.onChangeText(value ?? '')
    browser.dispatchEvent(unload)
    await leaveEditor()
  })

  expect(unload.defaultPrevented).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', value ?? '')
  expect(mockChange).not.toHaveBeenCalled()
})

it.each([false, true])('rejects old raw-text discard consent after same-batch editing (restored: %s)', async restoreReviewed => {
  let resolveConfirmation!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirmation = resolve }))
  const screen = await render(<SettingsEditBoundary><AccentEditor /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('settings-theme-accent-input').props.onChangeText('#1'))
  let leaving!: Promise<void>
  await act(() => { leaving = leaveEditor() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)

  await act(async () => {
    const change = screen.getByTestId('settings-theme-accent-input').props.onChangeText
    change('#12')
    if (restoreReviewed) change('#1')
    resolveConfirmation(true)
    await leaving
  })

  expect(mockNavigate).not.toHaveBeenCalled()
  const retained = restoreReviewed ? '#1' : '#12'
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', retained)
  expect(draftRef.current.text).toBe(retained)
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { await leaveEditor() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', '')
  expect(mockChange).not.toHaveBeenCalled()
})

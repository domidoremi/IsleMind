import { act, cleanup, renderHook } from '@testing-library/react-native'
import type { ReactNode } from 'react'
import { Platform, type GestureResponderEvent } from 'react-native'
import type { ThemeSelection } from '@/hooks/useThemeSelection'
import type { Settings } from '@/types/settingsContracts'
import { SettingsEditBoundary, useSettingsLeave } from './SettingsEditBoundary'
import { useAppearanceDraft } from './useAppearanceDraft'

const mockConfirm = jest.fn()
const mockNavigate = jest.fn()
const mockFlush = jest.fn()
const mockUpdate = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockNavigation = { dispatch: jest.fn() }
const mockTranslate = (key: string) => key
let mockSettings: Pick<Settings, 'theme' | 'themeId' | 'themeAccent'>
const mockSelect = jest.fn(async (selection: ThemeSelection, _event?: GestureResponderEvent, canCommit?: () => boolean) => {
  if (canCommit && !canCommit()) return false
  mockSettings = { ...mockSettings, ...selection }
  return true
})
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'settings-appearance-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () =>
  jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: mockSettings, updateSettings: mockUpdate }) },
}))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({
  flushPersistedSettings: () => mockFlush(),
}))

function setup() {
  return renderHook(() => {
    const appearance = useAppearanceDraft(mockSettings, mockSelect)
    const leave = useSettingsLeave()
    return { ...appearance, leave: () => leave(mockNavigate) }
  }, { wrapper: ({ children }: { children: ReactNode }) => <SettingsEditBoundary>{children}</SettingsEditBoundary> })
}

let browser: EventTarget
let originalWindow: PropertyDescriptor | undefined
let originalPlatform: typeof Platform.OS
beforeEach(() => {
  jest.clearAllMocks()
  mockSettings = { theme: 'light', themeId: 'minimal' }
  mockConfirm.mockReset().mockResolvedValue(false)
  mockFlush.mockResolvedValue(undefined)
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

it('protects the first color preview from browser unload before React renders it', async () => {
  const editor = await setup()
  const clean = new Event('beforeunload', { cancelable: true })
  browser.dispatchEvent(clean)
  expect(clean.defaultPrevented).toBe(false)

  const unload = new Event('beforeunload', { cancelable: true })
  await act(() => {
    editor.result.current.edit({ themeAccent: '#abc' })
    expect(editor.result.current.dirty).toBe(false)
    browser.dispatchEvent(unload)
  })

  expect(unload.defaultPrevented).toBe(true)
  expect(editor.result.current.draft.themeAccent).toBe('#AABBCC')
  expect(mockSettings.themeAccent).toBeUndefined()
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockSelect).not.toHaveBeenCalled()
  expect(mockFlush).not.toHaveBeenCalled()
})

it.each([false, true])('reviews the first color preview before same-batch leave (approved: %s)', async approved => {
  mockConfirm.mockResolvedValueOnce(approved)
  const editor = await setup()
  await act(async () => {
    editor.result.current.edit({ themeAccent: '#abc' })
    await editor.result.current.leave()
  })

  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(editor.result.current.draft.themeAccent).toBe(approved ? undefined : '#AABBCC')
  expect(editor.result.current.dirty).toBe(!approved)
  expect(mockSettings.themeAccent).toBeUndefined()
  expect(mockSelect).not.toHaveBeenCalled()
  expect(mockFlush).not.toHaveBeenCalled()
})

it('immediately permits unload and leave when a color preview returns to its saved value', async () => {
  const editor = await setup()
  await act(() => editor.result.current.edit({ themeAccent: '#abc' }))
  expect(editor.result.current.dirty).toBe(true)

  const unload = new Event('beforeunload', { cancelable: true })
  await act(async () => {
    editor.result.current.edit({ themeAccent: undefined })
    browser.dispatchEvent(unload)
    await editor.result.current.leave()
  })

  expect(unload.defaultPrevented).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(editor.result.current.draft.themeAccent).toBeUndefined()
  expect(editor.result.current.dirty).toBe(false)
  expect(mockSelect).not.toHaveBeenCalled()
  expect(mockFlush).not.toHaveBeenCalled()
})

it.each([false, true])('rejects old discard consent after same-batch color edits (restored to reviewed value: %s)', async restoreReviewed => {
  let resolveConfirmation!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirmation = resolve }))
  const editor = await setup()
  await act(() => editor.result.current.edit({ themeAccent: '#abc' }))
  let leaving!: Promise<void>
  await act(() => { leaving = editor.result.current.leave() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)

  await act(async () => {
    const edit = editor.result.current.edit
    edit({ themeAccent: '#def' })
    if (restoreReviewed) edit({ themeAccent: '#abc' })
    resolveConfirmation(true)
    await leaving
  })

  expect(mockNavigate).not.toHaveBeenCalled()
  expect(editor.result.current.draft.themeAccent).toBe(restoreReviewed ? '#AABBCC' : '#DDEEFF')
  expect(editor.result.current.dirty).toBe(true)
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { await editor.result.current.leave() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(editor.result.current.draft.themeAccent).toBeUndefined()
  expect(mockSelect).not.toHaveBeenCalled()
  expect(mockFlush).not.toHaveBeenCalled()
})

it('applies the latest color preview when editing and Apply precede the same render', async () => {
  const editor = await setup()
  await act(async () => {
    editor.result.current.edit({ themeAccent: '#abc' })
    expect(await editor.result.current.apply()).toBe(true)
  })

  expect(mockSelect).toHaveBeenCalledTimes(1)
  expect(mockSelect).toHaveBeenCalledWith(
    { theme: 'light', themeId: 'minimal', themeAccent: '#AABBCC' }, undefined, expect.any(Function),
  )
  expect(mockFlush).toHaveBeenCalledTimes(1)
  expect(mockSettings.themeAccent).toBe('#AABBCC')
  expect(editor.result.current.draft.themeAccent).toBe('#AABBCC')
  expect(editor.result.current.dirty).toBe(false)
  expect(editor.result.current.saved).toBe(true)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).not.toHaveBeenCalled()
})

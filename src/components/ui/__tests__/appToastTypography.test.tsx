import { act, fireEvent, render } from '@testing-library/react-native'
import { useContext } from 'react'
import { Platform, StyleSheet, type TextStyle } from 'react-native'

import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import en from '@/i18n/resources/en.json'
import ja from '@/i18n/resources/ja.json'
import zh from '@/i18n/resources/zh-CN.json'
import { AppFontContext } from '../AppText'
import { IsleDialogProvider, useIsleDialog, type IsleDialogApi } from '../isle/Dialog'
import { IsleThemeProvider } from '../isle/IsleThemeProvider'

let mockTheme: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockCloseLabel: string

jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => {
    const colors = require('@/theme/colors').getColors(mockMode, mockTheme)
    return { colors, design: colors.design, canonicalThemeId: mockTheme, mode: mockMode,
      isDark: mockMode === 'dark', isLiquidGlass: mockTheme === 'liquid-glass' }
  },
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key === 'common.close' ? mockCloseLabel : key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))

const locales = [{ locale: 'zh-CN', copy: zh }, { locale: 'en', copy: en }, { locale: 'ja', copy: ja }]
const cases = CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).flatMap(mode =>
  (['android', 'web'] as const).flatMap(platform => locales.map(({ locale, copy }) => ({ family, mode, platform, locale, copy })))))

afterEach(() => { jest.restoreAllMocks() })

it.each(cases)('projects semantic Toast text and retains active feedback in $family/$mode/$locale/$platform', async ({ family, mode, platform, copy }) => {
  jest.replaceProperty(Platform, 'OS', platform)
  mockTheme = family
  mockMode = mode
  mockCloseLabel = copy.common.close

  let api!: IsleDialogApi
  function Capture() { api = useIsleDialog(); return null }
  function ToastHost({ selectedFont }: { selectedFont?: string }) {
    const themeFont = useContext(AppFontContext)
    return <AppFontContext.Provider value={selectedFont ?? themeFont}>
      <IsleDialogProvider><Capture /></IsleDialogProvider>
    </AppFontContext.Provider>
  }
  const tree = (selectedFont?: string) => <IsleThemeProvider><ToastHost selectedFont={selectedFont} /></IsleThemeProvider>
  const view = await render(tree())
  const title = copy.common.copyFailed
  const message = copy.chat.clipboardUnavailable
  const actionLabel = copy.common.retry
  const nextTitle = copy.common.copied
  const onAction = jest.fn(), onActionDismiss = jest.fn(), onCloseDismiss = jest.fn()
  const feedback = { title, message, actionLabel, onAction, onDismiss: onActionDismiss, durationMs: 0 }
  await act(() => {
    api.toast(feedback)
    api.toast(feedback)
    api.toast({ title: nextTitle, onDismiss: onCloseDismiss, durationMs: 0 })
  })

  const textByRole = () => ({
    title: view.getByText(title), caption: view.getByText('2'),
    body: view.getByText(message), label: view.getByText(actionLabel),
  })
  function expectTypography(selectedFont?: string) {
    const colors = getColors(mockMode, mockTheme)
    const typography = colors.design!.semantic.typography
    const nodes = textByRole()
    const expectedColors = { title: colors.text, caption: colors.textSecondary, body: colors.textSecondary, label: colors.ui.control.link }
    const roles = ['title', 'caption', 'body', 'label'] as const
    const expected = roles.map(role => {
      const token = typography[role]
      const lineHeight = platform === 'web' ? String(Math.max(1.5, token.lineHeight / token.fontSize)) : token.lineHeight
      return { role, ...token, fontFamily: selectedFont ?? token.fontFamily, lineHeight, color: expectedColors[role] }
    })
    expect(roles.map(role => ({ role, ...StyleSheet.flatten<TextStyle>(nodes[role].props.style) }))).toMatchObject(expected)
  }

  expectTypography()

  const motionHost = view.getByTestId('app-toast-motion')
  const surface = view.getByTestId(`theme-toast-${family}`)
  const alert = view.getByRole('alert')
  const text = textByRole()
  const action = view.getByRole('button', { name: actionLabel })

  const selectedFont = 'Selected App Font'
  await view.rerender(tree(selectedFont))
  expectTypography(selectedFont)

  mockTheme = CANONICAL_THEME_IDS[(CANONICAL_THEME_IDS.indexOf(family) + 1) % CANONICAL_THEME_IDS.length]
  mockMode = mode === 'dark' ? 'light' : 'dark'
  await view.rerender(tree(selectedFont))

  expectTypography(selectedFont)
  expect(view.getByTestId('app-toast-motion')).toBe(motionHost)
  expect(view.getByTestId(`theme-toast-${mockTheme}`)).toBe(surface)
  expect(view.getByRole('alert')).toBe(alert)
  expect(alert.props.accessibilityLabel).toBe([title, message, '2'].join('. '))
  const nextText = textByRole()
  for (const role of ['title', 'caption', 'body', 'label'] as const) expect(nextText[role]).toBe(text[role])
  expect(view.getByRole('button', { name: actionLabel })).toBe(action)
  expect(view.queryByText(nextTitle)).toBeNull()
  expect(onAction).not.toHaveBeenCalled()
  expect(onActionDismiss).not.toHaveBeenCalled()
  expect(onCloseDismiss).not.toHaveBeenCalled()

  await fireEvent.press(action)
  expect(onAction).toHaveBeenCalledTimes(1)
  expect(onActionDismiss).toHaveBeenCalledTimes(1)
  expect(onCloseDismiss).not.toHaveBeenCalled()
  expect(view.queryByText(title)).toBeNull()
  expect(view.getByText(nextTitle)).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: mockCloseLabel }))
  expect(onCloseDismiss).toHaveBeenCalledTimes(1)
  expect(onAction).toHaveBeenCalledTimes(1)
  expect(onActionDismiss).toHaveBeenCalledTimes(1)
  expect(view.queryByTestId('app-toast-motion')).toBeNull()
  await view.unmount()
})

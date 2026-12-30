import { fireEvent, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import { useAppTheme } from '@/hooks/useAppTheme'
import { CompactKeyboardEditingContext } from '@/presentation/layout/useCompactKeyboardEditing'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { ChatActiveChromeLayer, type ChatActiveChromeLayerProps } from './ChatActiveChromeLayer'
import { ChatMessageSearchBar, type ChatMessageSearchBarProps } from './ChatMessageSearchBar'

jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values: { current: number; total: number }) => key === 'chat.findInChat.position'
    ? `Message ${values.current} of ${values.total}` : key,
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ ProviderBrandIcon: () => null, resolveProviderBrand: jest.fn() }))
jest.mock('@/components/navigation/AnimatedNavigationIcon', () => ({ AnimatedNavigationIcon: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: (trigger: unknown) => ({ trigger, active: false, running: false }) }))
jest.mock('./ChatAiConfigurationSheet', () => ({ ChatAiConfigurationSheet: () => null }))
jest.mock('./ContextCapacitySheet', () => ({ ContextCapacitySheet: () => null }))

function props(family: CanonicalThemeId = 'minimal'): ChatMessageSearchBarProps {
  const colors = getColors('light', family)
  jest.mocked(useAppTheme).mockReturnValue({ colors, design: colors.design, canonicalThemeId: family,
    mode: 'light', isDark: false } as ReturnType<typeof useAppTheme>)
  return {
    query: 'draft', current: 2, total: 3, pending: false, failed: false, onChangeText: jest.fn(),
    onPrevious: jest.fn(), onNext: jest.fn(), onClose: jest.fn(), onRetry: jest.fn(), onLayout: jest.fn(),
  }
}

const placeholder = 'chat.findInChat.placeholder'
const previous = 'chat.findInChat.previous'
const next = 'chat.findInChat.next'
const close = 'chat.findInChat.close'

afterEach(() => { jest.restoreAllMocks() })

it('replaces the persistent model header and measures the search bar while the compact keyboard is open', async () => {
  const bar = props()
  const open = jest.fn(), onLayoutHeight = jest.fn()
  const base = {
    colors: getColors('light', 'minimal'), insets: { top: 20, bottom: 0, left: 0, right: 0 },
    visualTopInset: 20, topChromeInset: 0, motion: 'none', keyboardLift: 0,
    viewportHeight: 650, mobileViewport: true, onLayoutHeight, chromeCollapsed: false,
    conversation: { id: 'thread', title: 'A conversation', model: 'model' }, providerHealth: null,
  } as unknown as ChatActiveChromeLayerProps
  const header = (searching: boolean) => <IsleThemeProvider>
    <CompactKeyboardEditingContext.Provider value={searching}>
      <ChatActiveChromeLayer {...base} messageSearch={{ open, bar: searching ? bar : undefined, reveal: 0 }} />
    </CompactKeyboardEditingContext.Provider>
  </IsleThemeProvider>
  const view = await render(header(false))
  await fireEvent.press(view.getByRole('button', { name: 'chat.findInChat.open' }))
  expect(open).toHaveBeenCalledTimes(1)
  await view.rerender(header(true))
  expect(view.queryByTestId('chat-model-control')).toBeNull()
  expect(view.getByLabelText(placeholder)).toBeVisible()
  await fireEvent(view.getByTestId('chat-chrome-surface-minimal'), 'layout', { nativeEvent: { layout: { height: 65.5 } } })
  expect(onLayoutHeight).toHaveBeenCalledWith(90)
  await fireEvent.press(view.getByRole('button', { name: close }))
  expect(bar.onClose).toHaveBeenCalledTimes(1)
  await view.rerender(header(false))
  expect(view.queryByTestId('chat-message-search-bar')).toBeNull()
  expect(view.getByTestId('chat-model-control')).toBeVisible()
})

it.each(CANONICAL_THEME_IDS)('keeps the %s field and controls usable in a small keyboard viewport with large text', async family => {
  const search = props(family)
  const bar = (width: number, height: number, fontScale: number) => <IsleThemeProvider>
    <WorkspaceViewport value={{ width, height, fontScale, scale: 1 }}>
      <CompactKeyboardEditingContext.Provider value={height < 240}>
        <ChatMessageSearchBar {...search} />
      </CompactKeyboardEditingContext.Provider>
    </WorkspaceViewport>
  </IsleThemeProvider>
  const screen = await render(bar(900, 800, 1))
  const input = screen.getByLabelText(placeholder)
  expect(input.props).toMatchObject({ autoFocus: true, disableFullscreenUI: true, placeholder, value: search.query })
  await screen.rerender(bar(320, 180, 1.8))
  expect(screen.getByLabelText(placeholder)).toBe(input)
  expect(screen.getByLabelText('Message 2 of 3')).toHaveTextContent('2/3')
  const event = { nativeEvent: { layout: { width: 300, height: 100 } } }
  await fireEvent(screen.getByTestId(`chat-chrome-surface-${family}`), 'layout', event)
  expect(search.onLayout).toHaveBeenCalledWith(event)
  await fireEvent.changeText(input, '草稿')
  expect(search.onChangeText).toHaveBeenCalledWith('草稿')
  await fireEvent.press(screen.getByRole('button', { name: 'common.clearSearch' }))
  expect(search.onChangeText).toHaveBeenCalledTimes(2)
  expect(search.onChangeText).toHaveBeenLastCalledWith('')
  expect(search.onClose).not.toHaveBeenCalled()
  for (const [name, action] of [[previous, search.onPrevious], [next, search.onNext], [close, search.onClose]] as const) {
    const button = screen.getByRole('button', { name })
    expect(button).toHaveStyle({ width: 44, height: 44 })
    await fireEvent.press(button)
    expect(action).toHaveBeenCalledTimes(1)
  }
})

it('hides stale counts and blocks navigation while blank, pending, failed or unmatched, with retry only on failure', async () => {
  const search = props()
  const screen = await render(<ChatMessageSearchBar {...search} />)
  const input = screen.getByLabelText(placeholder)
  await screen.rerender(<ChatMessageSearchBar {...search} query="  " />)
  expect(screen.queryByText('chat.findInChat.empty')).toBeNull()
  expect(screen.queryByText('2/3')).toBeNull()
  expect(screen.getByRole('button', { name: next })).toBeDisabled()
  await screen.rerender(<ChatMessageSearchBar {...search} pending />)
  expect(screen.getByText('chat.findInChat.pending')).toBeVisible()
  expect(input.props.accessibilityState?.busy).toBe(true)
  expect(screen.queryByText('2/3')).toBeNull()
  expect(screen.getByRole('button', { name: previous })).toBeDisabled()
  await screen.rerender(<ChatMessageSearchBar {...search} failed />)
  expect(screen.getByText('chat.findInChat.failed')).toBeVisible()
  expect(screen.getByRole('button', { name: next })).toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  expect(search.onRetry).toHaveBeenCalledTimes(1)
  await screen.rerender(<ChatMessageSearchBar {...search} current={0} total={0} />)
  expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull()
  expect(screen.getByText('chat.findInChat.empty')).toBeVisible()
  expect(screen.getByRole('button', { name: previous })).toBeDisabled()
  expect(screen.getByRole('button', { name: next })).toBeDisabled()
  await fireEvent(input, 'submitEditing')
  expect(search.onNext).not.toHaveBeenCalled()
  expect(search.onPrevious).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: close }))
  expect(search.onClose).toHaveBeenCalledTimes(1)
})

it('lets the Android search key relocate a single result once without dismissing the keyboard', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const search = props()
  const screen = await render(<ChatMessageSearchBar {...search} current={1} total={1} />)
  const input = screen.getByLabelText(placeholder)
  expect(input.props).toMatchObject({ returnKeyType: 'search', submitBehavior: 'submit', blurOnSubmit: false })
  await fireEvent(input, 'keyPress', { nativeEvent: { key: 'Enter' } })
  await fireEvent(input, 'submitEditing')
  expect(search.onNext).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: previous }))
  expect(search.onPrevious).toHaveBeenCalledTimes(1)
})

it('handles Web Enter, Shift+Enter and Escape once each without intercepting IME composition or shortcuts', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const search = props()
  const screen = await render(<ChatMessageSearchBar {...search} />)
  const input = screen.getByLabelText(placeholder)
  const preventDefault = jest.fn()
  const press = (key: string, extra = {}) => fireEvent(input, 'keyPress', { nativeEvent: { key, ...extra }, preventDefault })
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    await press('Enter', extra)
    await press('Escape', extra)
  }
  expect(preventDefault).not.toHaveBeenCalled()
  await press('Enter')
  await fireEvent(input, 'submitEditing')
  await press('Enter', { repeat: true })
  await press('Enter', { shiftKey: true })
  await press('Escape')
  await press('Escape', { repeat: true })
  expect(preventDefault).toHaveBeenCalled()
  expect(search.onNext).toHaveBeenCalledTimes(1)
  expect(search.onPrevious).toHaveBeenCalledTimes(1)
  expect(search.onClose).toHaveBeenCalledTimes(1)
  expect(search.onChangeText).not.toHaveBeenCalled()
})

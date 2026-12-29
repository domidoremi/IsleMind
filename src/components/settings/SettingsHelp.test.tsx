import { useState, type ContextType } from 'react'
import { AccessibilityInfo, Keyboard, Platform, Text, TextInput } from 'react-native'
import { act, fireEvent, render } from '@testing-library/react-native'
import { router, Stack } from 'expo-router'
import { NavigationContext } from 'expo-router/react-navigation'
import { renderRouter } from 'expo-router/testing-library'
import { IsleButton } from '@/components/ui/isle'
import Markdown from 'react-native-markdown-display'
import { getColors } from '@/theme/colors'
import type { CanonicalThemeId } from '@/types/settingsContracts'
import { GuideReader, SettingsHelpButton } from './SettingsHelp'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import HelpIndexRoute from '../../../app/help'
import HelpChapterRoute from '../../../app/help/[slug]'

let mockDimensions = { width: 390, height: 844, scale: 1, fontScale: 1 }
let mockTheme: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockUseActualMarkdown = false
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  // Standalone readers are focused for their mounted lifetime; keep real routing.
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('react-native', () => {
  const original = jest.requireActual('react-native')
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(original),
    useWindowDimensions: { value: () => mockDimensions },
  })
})
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors(mockMode, mockTheme) }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput, View } = require('react-native')
  return {
    IsleScreen: View, IslePressable: Pressable, IsleSearchField: TextInput,
    IsleButton: jest.fn(({ label, onPress }: any) => <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}><Text>{label}</Text></Pressable>),
  }
})
jest.mock('react-native-markdown-display', () => ({
  __esModule: true,
  MarkdownIt: jest.requireActual('react-native-markdown-display').MarkdownIt,
  default: jest.fn((props: any) => {
    if (mockUseActualMarkdown) {
      const ActualMarkdown = jest.requireActual('react-native-markdown-display').default
      return <ActualMarkdown {...props} />
    }
    const { Text } = require('react-native')
    return <Text>{props.children}</Text>
  }),
}))
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(callback, [callback]),
}))

beforeEach(() => {
  mockDimensions = { width: 390, height: 844, scale: 1, fontScale: 1 }
  mockTheme = 'minimal'
  mockMode = 'light'
  mockUseActualMarkdown = false
})

it.each((['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const).flatMap(theme =>
  (['light', 'dark'] as const).map(mode => [theme, mode] as const),
))('keeps %s %s typography in manual chapter bodies and headings', async (theme, mode) => {
  mockTheme = theme
  mockMode = mode
  await render(<GuideReader initialSlug="models" onClose={() => undefined} />)
  const style = jest.mocked(Markdown).mock.calls.at(-1)![0].style!
  const typography = getColors(mode, theme).design!.semantic.typography
  const fontFamily = theme === 'monet' ? 'NotoSerifSC' : theme === 'animal-island-ui' ? 'LXGWWenKai' : 'NotoSansSC'
  expect(style.body).toEqual(expect.objectContaining(typography.body))
  expect(style.body).toEqual(expect.objectContaining({ fontFamily }))
  expect(style.heading1).toEqual(expect.objectContaining(typography.headline))
  expect(style.heading2).toEqual(expect.objectContaining(typography.title))
  expect(style.heading3).toEqual(expect.objectContaining({ fontFamily }))
})

it('keeps chapter navigation optional and wraps long section labels at large font sizes', async () => {
  mockDimensions = { width: 320, height: 640, scale: 1, fontScale: 2 }
  const screen = await render(<GuideReader initialSlug="models" onClose={() => undefined} />)
  const toggle = screen.getByRole('button', { name: 'settingsWorkspace.chapterContents' })
  expect(toggle.props.accessibilityState.expanded).toBe(false)
  expect(screen.queryByRole('button', { name: 'Connection drafts and save failures' })).toBeNull()
  await fireEvent.press(toggle)
  expect(toggle.props.accessibilityState.expanded).toBe(true)
  const section = screen.getByRole('button', { name: 'Connection drafts and save failures' })
  expect(section.props.style.minHeight).toBeGreaterThanOrEqual(44)
  expect(screen.getByText('Connection drafts and save failures').props.numberOfLines).toBeUndefined()
  await fireEvent.press(toggle)
  expect(screen.queryByRole('button', { name: 'Connection drafts and save failures' })).toBeNull()
  expect(screen.getByText(/Configure providers and generation parameters/)).toBeTruthy()
})

it('renders the Markdown section heading as a program-only Web focus target', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockUseActualMarkdown = true
  const screen = await render(<GuideReader initialSlug="models" onClose={() => undefined} />)
  try {
    const section = screen.getByRole('header', { name: 'Connection drafts and save failures' })
    expect(section.props['aria-level']).toBe(2)
    expect(section.props.tabIndex).toBe(-1)
  } finally { await screen.unmount(); platform.restore() }
})

it('keeps the heading host node mounted while reading progress updates', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockUseActualMarkdown = true
  const screen = await render(<GuideReader initialSlug="models" onClose={() => undefined} />)
  try {
    const heading = screen.getByRole('header', { name: 'Connection drafts and save failures' })
    expect(screen.queryByTestId('workspace-reading-progress', { includeHiddenElements: true })).toBeNull()
    await fireEvent.scroll(screen.getByTestId('guide-scroll'), { nativeEvent: {
      contentOffset: { x: 0, y: 420 }, contentSize: { width: 390, height: 1440 }, layoutMeasurement: { width: 390, height: 600 },
    } })
    expect(screen.getByTestId('workspace-reading-progress', { includeHiddenElements: true })).toHaveStyle({ width: '50%' })
    expect(screen.getByRole('header', { name: 'Connection drafts and save failures' }) === heading).toBe(true)
  } finally { await screen.unmount(); platform.restore() }
})

it('delegates chapter and contents navigation to the route while keeping same-chapter anchors local', async () => {
  const open = jest.fn(), contents = jest.fn()
  const screen = await render(<GuideReader initialSlug="models" onOpenChapter={open} onContents={contents} onClose={() => undefined} />)
  const props = jest.mocked(Markdown).mock.calls.at(-1)![0]
  await act(() => { props.onLinkPress!('privacy.md#report-ai-content') })
  expect(open).toHaveBeenCalledWith('privacy', 'report-ai-content', undefined)
  await act(() => { props.onLinkPress!('#connection-drafts-and-save-failures') })
  expect(open).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.contents' }))
  expect(contents).toHaveBeenCalledTimes(1)
})

it.each(['chapter', 'contents'] as const)('closes a direct-link manual session from %s without leaving earlier chapters in history', async destination => {
  mockUseActualMarkdown = true
  const routed = renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'help/index': HelpIndexRoute,
    'help/[slug]': HelpChapterRoute,
    'settings/index': () => <Text>Settings fallback</Text>,
  }, { initialUrl: '/help/models' })
  const screen = await routed

  const usageLink = await screen.findByRole('link', { name: 'Requests and usage' })
  await fireEvent.press(usageLink)
  expect(routed.getPathname()).toBe('/help/usage')
  if (destination === 'contents') {
    await fireEvent.press(await screen.findByRole('button', { name: 'settingsWorkspace.contents' }))
    expect(routed.getPathname()).toBe('/help')
  }
  await fireEvent.press(await screen.findByRole('button', { name: 'settingsWorkspace.closeManual' }))
  expect(await screen.findByText('Settings fallback')).toBeVisible()
  expect(routed.getPathname()).toBe('/settings')
  expect(router.canGoBack()).toBe(false)
})

it('closes a routed chapter chain back to the caller and keeps its unfinished input', async () => {
  mockUseActualMarkdown = true
  function Caller() {
    const [draft, setDraft] = useState('')
    return <>
      <TextInput testID="manual-caller-draft" value={draft} onChangeText={setDraft} />
      <IsleButton label="Open models" onPress={() => router.push('/help/models')} />
    </>
  }
  const routed = renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'help/index': HelpIndexRoute,
    'help/[slug]': HelpChapterRoute,
    'settings/index': Caller,
  }, { initialUrl: '/settings' })
  const screen = await routed
  await fireEvent.changeText(screen.getByTestId('manual-caller-draft'), 'unsaved connection')
  await fireEvent.press(screen.getByRole('button', { name: 'Open models' }))
  await fireEvent.press(await screen.findByRole('link', { name: 'Requests and usage' }))
  expect(routed.getPathname()).toBe('/help/usage')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.closeManual' }))
  expect(routed.getPathname()).toBe('/settings')
  expect(await screen.findByTestId('manual-caller-draft')).toHaveDisplayValue('unsaved connection')
  expect(router.canGoBack()).toBe(false)
})

it('fits illustrations inside the routed workspace and gives tables and code independent scrolling', async () => {
  mockDimensions = { width: 1280, height: 900, scale: 1, fontScale: 1 }
  const screen = await render(<WorkspaceViewport value={{ ...mockDimensions, width: 320 }}>
    <GuideReader navigation initialSlug="models" onClose={() => undefined} />
  </WorkspaceViewport>)
  const props = jest.mocked(Markdown).mock.calls.at(-1)![0]
  expect(props.rules?.fence).toBeDefined()
  expect(props.rules?.table).toBeDefined()
  expect(props.style!.td).toEqual(expect.objectContaining({ minWidth: 144 }))
  expect(screen.getByTestId('guide-scroll')).toBeTruthy()
})

it('keeps the local editor through help, reflow and native Back without submitting or focusing its input', async () => {
  const commit = jest.fn()
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined)
  function Editor() {
    const [draft, setDraft] = useState('')
    return <>
      <TextInput testID="draft" value={draft} onChangeText={setDraft} onSubmitEditing={() => commit(draft)} />
      <SettingsHelpButton topic="models" />
    </>
  }
  try {
    const screen = await render(<Editor />)
    await fireEvent.changeText(screen.getByTestId('draft'), 'unfinished local configuration')
    await fireEvent.press(screen.getByText('settingsWorkspace.openManual'), { currentTarget: null })
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByText('settingsWorkspace.closeManual')).toBeTruthy()
    mockDimensions = { width: 844, height: 390, scale: 1, fontScale: 2 }
    await screen.rerender(<Editor />)
    expect(screen.getByTestId('draft', { includeHiddenElements: true }).props.value).toBe('unfinished local configuration')
    const modal = screen.container.queryAll(node => typeof node.props.onRequestClose === 'function')[0]
    await fireEvent(modal, 'requestClose')
    expect(screen.queryByText('settingsWorkspace.closeManual')).toBeNull()
    expect(screen.getByTestId('draft').props.value).toBe('unfinished local configuration')
    expect(screen.getByTestId('draft').props.autoFocus).not.toBe(true)
    expect(commit).not.toHaveBeenCalled()
  } finally { dismiss.mockRestore() }
})

it('restores native accessibility focus to the activating button, not its label or a wrapper', async () => {
  const focus = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockImplementation(() => undefined)
  const control = { focus: jest.fn(), measure: jest.fn() }
  const label = { focus: jest.fn() }
  try {
    const screen = await render(<SettingsHelpButton topic="models" />)
    expect(focus).not.toHaveBeenCalled()
    const event: { currentTarget: typeof control | null; target: typeof label } = { currentTarget: control, target: label }
    const button = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settingsWorkspace.openManual')![0]
    // Dispatch directly so this test can model React clearing the same event;
    // fireEvent supplies its own host currentTarget.
    await act(() => button.onPress?.(event as unknown as Parameters<NonNullable<typeof button.onPress>>[0]))
    // React clears currentTarget after dispatch. Retain the control, not the event.
    event.currentTarget = null
    expect(focus).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByText('settingsWorkspace.closeManual'))
    expect(focus).not.toHaveBeenCalled()
    const measured = control.measure.mock.calls[0][0]
    await act(() => measured(0, 0, 100, 44, 0, 0))
    expect(focus).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledWith(control, 'focus')
    expect(control.focus).not.toHaveBeenCalled()
    expect(label.focus).not.toHaveBeenCalled()
  } finally { focus.mockRestore() }
})

it('does not restore native focus from a measurement delivered after the owner unmounts', async () => {
  const focus = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockImplementation(() => undefined)
  const control = { focus: jest.fn(), measure: jest.fn() }
  try {
    const screen = await render(<SettingsHelpButton topic="models" />)
    const button = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settingsWorkspace.openManual')![0]
    await act(() => button.onPress?.({ currentTarget: control } as unknown as Parameters<NonNullable<typeof button.onPress>>[0]))
    await fireEvent.press(screen.getByText('settingsWorkspace.closeManual'))
    const measured = control.measure.mock.calls[0][0]
    await screen.unmount()
    await act(() => measured(0, 0, 100, 44, 0, 0))
    expect(focus).not.toHaveBeenCalled()
  } finally { focus.mockRestore() }
})

function manualBrowserFixture() {
  const platform = Object.getOwnPropertyDescriptor(Platform, 'OS')!
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const entries: unknown[] = [{ id: 'other-route' }, { id: 'settings-route' }]
  let index = 1
  const history = {
    get state() { return entries[index] },
    pushState: jest.fn((state: unknown) => entries.splice(++index, entries.length, state)),
    back: jest.fn(),
  }
  const browser = Object.assign(new EventTarget(), { history, location: { href: 'http://localhost/settings/system/appearance' } })
  const routerRewrite = jest.fn(() => { entries[index] = { id: (history.state as { id: string }).id } })
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  return { history, routerRewrite, observeRouter() { browser.addEventListener('popstate', routerRewrite) }, move(delta: number) {
    index += delta
    browser.dispatchEvent(Object.assign(new Event('popstate'), { state: history.state }))
  }, restore() {
    Object.defineProperty(Platform, 'OS', platform)
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  } }
}

function openManualFromWebButton(delivery: 'button press' | 'document keyup' = 'button press') {
  const ownerDocument = { activeElement: null as object | null }
  const trigger = { focus: jest.fn(), ownerDocument }
  ownerDocument.activeElement = trigger
  const currentTarget = delivery === 'document keyup' ? ownerDocument : trigger
  const button = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settingsWorkspace.openManual')![0]
  return { trigger, activate: () => act(() => button.onPress?.({ currentTarget, target: trigger } as unknown as Parameters<NonNullable<typeof button.onPress>>[0])) }
}

it.each(['button press', 'document keyup'] as const)('keeps browser Forward and return focus over an unfinished draft after %s', async delivery => {
  const browser = manualBrowserFixture()
  function Editor() {
    const [draft, setDraft] = useState('')
    return <><TextInput testID="manual-web-draft" value={draft} onChangeText={setDraft} /><SettingsHelpButton topic="models" /></>
  }
  const screen = await render(<Editor />)
  try {
    browser.observeRouter()
    await fireEvent.changeText(screen.getByTestId('manual-web-draft'), 'unfinished connection')
    const { trigger, activate } = openManualFromWebButton(delivery)
    await activate()
    expect(screen.getByText('settingsWorkspace.closeManual')).toBeTruthy()
    expect(browser.history.state).toMatchObject({ id: 'settings-route' })
    await act(() => browser.move(-1))
    expect(screen.queryByText('settingsWorkspace.closeManual')).toBeNull()
    expect(trigger.focus).toHaveBeenCalledTimes(1)
    await act(() => browser.move(1))
    expect(screen.getByText('settingsWorkspace.closeManual')).toBeTruthy()
    expect(browser.history.pushState).toHaveBeenCalledTimes(1)
    expect(browser.routerRewrite).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByText('settingsWorkspace.closeManual'))
    expect(browser.history.back).toHaveBeenCalledTimes(1)
    await act(() => browser.move(-1))
    expect(screen.queryByText('settingsWorkspace.closeManual')).toBeNull()
    expect(trigger.focus).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('manual-web-draft')).toHaveDisplayValue('unfinished connection')
  } finally { await screen.unmount(); browser.restore() }
})

it.each(['different entry', 'unfocused route'] as const)('allows Expo to handle a same-URL traversal to a %s', async scenario => {
  const browser = manualBrowserFixture()
  const isFocused = jest.fn(() => true)
  const navigation = { isFocused } as unknown as ContextType<typeof NavigationContext>
  const screen = await render(<NavigationContext.Provider value={navigation}><SettingsHelpButton topic="models" /></NavigationContext.Provider>)
  try {
    browser.observeRouter()
    await openManualFromWebButton().activate()
    if (scenario === 'different entry') await act(() => browser.move(-2))
    else {
      await act(() => browser.move(-1))
      isFocused.mockReturnValue(false)
      await act(() => browser.move(1))
    }
    expect(browser.routerRewrite).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('settingsWorkspace.closeManual')).toBeNull()
  } finally { await screen.unmount(); browser.restore() }
})

it('requests one browser Back when the manual is closed twice before traversal completes', async () => {
  const browser = manualBrowserFixture()
  const screen = await render(<SettingsHelpButton topic="models" />)
  try {
    const { activate } = openManualFromWebButton()
    await activate()
    await activate()
    expect(browser.history.pushState).toHaveBeenCalledTimes(1)
    const close = screen.getByText('settingsWorkspace.closeManual')
    await fireEvent.press(close)
    await fireEvent.press(close)
    expect(browser.history.back).toHaveBeenCalledTimes(1)
    await act(() => browser.move(-1))
    expect(screen.queryByText('settingsWorkspace.closeManual')).toBeNull()
  } finally { await screen.unmount(); browser.restore() }
})

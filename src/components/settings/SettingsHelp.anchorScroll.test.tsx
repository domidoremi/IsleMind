import { act, fireEvent, render } from '@testing-library/react-native'
import type { ComponentProps } from 'react'
import { Platform, type GestureResponderEvent } from 'react-native'
import { IslePressable } from '@/components/ui/isle'
import Markdown from 'react-native-markdown-display'
import { HelpRouteScreen } from './HelpRouteScreen'
import { GuideReader } from './SettingsHelp'

let mockAnchorY = 125
let mockDeferMeasurement = false
let mockUseActualMarkdown = false
let mockDimensions = { width: 844, height: 390, scale: 1, fontScale: 1 }
let mockChapterTitle: ReturnType<typeof webTitleHost>['title'] | undefined
let mockContentsToolbar: typeof mockChapterTitle
let mockRouteFocused = true
const mockRouteNavigation = {}
const mockContent = {}
const mockScrollTo = jest.fn()
const mockHeadingFocus = jest.fn()
const mockHeadingQuery = jest.fn((testID: string, selector: string) => ['guide-anchor-editing', 'guide-anchor-dependencies'].includes(testID) && selector === '[aria-level="2"]'
  ? { focus: mockHeadingFocus } : null)
const mockRelativeNodes: unknown[] = []
const mockMeasurements: { finish: (x: number, y: number, width: number, height: number) => void; y: number }[] = []

jest.mock('react-native', () => {
  const original = jest.requireActual('react-native')
  const React = require('react')
  const View = React.forwardRef((props: any, ref: any) => {
    React.useImperativeHandle(ref, () => props.testID === 'guide-content' ? mockContent
      : mockContentsToolbar && props.testID === 'guide-search-toolbar' ? mockContentsToolbar
      : mockChapterTitle && props.accessibilityRole === 'header' ? mockChapterTitle : ({
      measureLayout(relative: unknown, finish: (x: number, y: number, width: number, height: number) => void) {
        mockRelativeNodes.push(relative)
        if (mockDeferMeasurement) mockMeasurements.push({ finish, y: mockAnchorY })
        else finish(0, mockAnchorY, 720, 300)
      },
      measureInWindow() {},
      querySelector: (selector: string) => mockHeadingQuery(props.testID, selector),
    }), [])
    return <original.View {...props} />
  })
  const ScrollView = React.forwardRef((props: any, ref: any) => {
    React.useImperativeHandle(ref, () => ({ scrollTo: mockScrollTo }), [])
    return <original.ScrollView {...props} />
  })
  return Object.defineProperties({}, {
    ...Object.getOwnPropertyDescriptors(original),
    View: { value: View }, ScrollView: { value: ScrollView },
    useWindowDimensions: { value: () => mockDimensions },
  })
})
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  router: { push: jest.fn() },
  useIsFocused: () => mockRouteFocused,
  useNavigationContainerRef: () => mockRouteNavigation,
}))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput, View } = require('react-native')
  return {
    IsleScreen: View, IslePressable: jest.fn((props: any) => <Pressable {...props} />), IsleSearchField: TextInput,
    IsleButton: ({ label, onPress }: any) => <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}><Text>{label}</Text></Pressable>,
  }
})
jest.mock('@/components/ui/isle/ThemeMotion', () => ({
  IsleMotionFrame: ({ children }: any) => {
    const { View } = require('react-native')
    return <View>{children}</View>
  },
}))
jest.mock('@/presentation/layout/useKeyboardScrollViewport', () => ({
  useKeyboardViewportInset: () => ({ frameRef: require('react').useRef(null), onFrameLayout() {}, bottomInset: 0 }),
}))
jest.mock('react-native-markdown-display', () => ({
  __esModule: true,
  MarkdownIt: jest.requireActual('react-native-markdown-display').MarkdownIt,
  default: jest.fn((props: ComponentProps<typeof Markdown>) => {
    if (mockUseActualMarkdown) {
      const { default: ActualMarkdown } = jest.requireActual<typeof import('react-native-markdown-display')>('react-native-markdown-display')
      return <ActualMarkdown {...props} />
    }
    const { Text } = require('react-native')
    return <Text>{props.children}</Text>
  }),
}))

beforeEach(() => {
  mockAnchorY = 125
  mockDeferMeasurement = false
  mockUseActualMarkdown = false
  mockDimensions = { width: 844, height: 390, scale: 1, fontScale: 1 }
  mockChapterTitle = undefined
  mockContentsToolbar = undefined
  mockRouteFocused = true
  mockScrollTo.mockClear()
  mockHeadingFocus.mockClear()
  mockHeadingQuery.mockClear()
  jest.mocked(IslePressable).mockClear()
  mockRelativeNodes.length = 0
  mockMeasurements.length = 0
})

function webTitleHost() {
  const body = {}
  const ownerDocument = { body, activeElement: body }
  const title = { ownerDocument, focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  return { ownerDocument, title }
}

it.each([true, false])('moves focus to a modal chapter title only from its focused search result (%s)', async focused => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const { ownerDocument, title } = webTitleHost()
    mockChapterTitle = title
    const screen = await render(<GuideReader onClose={() => undefined} />)
    await fireEvent.changeText(screen.getByPlaceholderText('settingsWorkspace.searchManual'), 'MCP')
    const result = jest.mocked(IslePressable).mock.calls.findLast(([props]) => props.accessibilityLabel === 'Tools & automation')![0]
    const trigger = { ownerDocument }
    const otherControl = {}
    ownerDocument.activeElement = focused ? trigger : otherControl
    await act(() => result.onPress?.({ currentTarget: ownerDocument, target: trigger } as unknown as GestureResponderEvent))
    expect(screen.getByRole('header', { name: 'Tools & automation' })).toBeVisible()
    expect(ownerDocument.activeElement).toBe(focused ? title : otherControl)
    await screen.unmount()
  } finally { platform.restore() }
})

it.each([
  { control: 'hidden', anchor: undefined, focusTitle: true },
  { control: 'visible', anchor: undefined, focusTitle: false },
  { control: 'hidden', anchor: 'goal', focusTitle: false },
])('handles a $control Web control on entry to a routed chapter with anchor $anchor', async ({ control, anchor, focusTitle }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const { ownerDocument, title } = webTitleHost()
    mockChapterTitle = title
    // React Navigation can hide the old screen before the browser blurs its active button.
    const currentControl = { getClientRects: () => control === 'hidden' ? [] : [{}] }
    ownerDocument.activeElement = currentControl
    const screen = await render(<GuideReader navigation initialSlug="tools" initialAnchor={anchor} onClose={() => undefined} />)
    expect(screen.getByRole('header', { name: 'Tools & automation' })).toBeVisible()
    expect(ownerDocument.activeElement).toBe(focusTitle ? title : currentControl)
    if (anchor) expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 125, animated: false })
    await screen.unmount()
  } finally { platform.restore() }
})

it.each([390, 290])(
  'returns a Web modal to its visible contents at height %i without clearing the search',
  async height => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const { ownerDocument, title } = webTitleHost()
    const toolbar = { ownerDocument, focus: jest.fn(() => { ownerDocument.activeElement = toolbar }) }
    mockDimensions = { ...mockDimensions, height }
    mockChapterTitle = title
    mockContentsToolbar = toolbar
    try {
      const screen = await render(<GuideReader onClose={() => undefined} />)
      await fireEvent.changeText(screen.getByPlaceholderText('settingsWorkspace.searchManual'), 'MCP')
      await fireEvent.press(screen.getByRole('button', { name: 'Tools & automation' }))
      expect(screen.getByRole('header', { name: 'Tools & automation' })).toBeVisible()
      const button = jest.mocked(IslePressable).mock.calls.findLast(([props]) => props.accessibilityLabel === 'settingsWorkspace.contents' && !props.disabled)![0]
      const trigger = { ownerDocument }
      ownerDocument.activeElement = trigger
      await act(() => button.onPress?.({ currentTarget: ownerDocument, target: trigger } as unknown as GestureResponderEvent))
      expect(screen.getByPlaceholderText('settingsWorkspace.searchManual')).toHaveDisplayValue('MCP')
      const target = height < 320 ? toolbar : title
      expect(ownerDocument.activeElement).toBe(target)
      expect(target.focus.mock.calls).toEqual([[{ preventScroll: true }]])
      await screen.unmount()
    } finally { platform.restore() }
  },
)

it.each(['body', 'another control'] as const)('restores a retained Web index without collapsing its heading when focus is on %s', async focus => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const { ownerDocument, title } = webTitleHost()
  mockChapterTitle = title
  const current = focus === 'body' ? ownerDocument.body : {}
  ownerDocument.activeElement = current
  const index = (takeRouteFocus?: () => HTMLElement) =>
    <GuideReader navigation onClose={() => undefined} takeRouteFocus={takeRouteFocus} />
  try {
    const screen = await render(index())
    await fireEvent.changeText(screen.getByPlaceholderText('settingsWorkspace.searchManual'), 'MCP')
    await fireEvent(screen.getByTestId('guide-viewport'), 'layout', { nativeEvent: { layout: { height: 0 } } })
    expect(title.focus).not.toHaveBeenCalled()
    await screen.rerender(index(() => ({ ownerDocument }) as unknown as HTMLElement))
    expect(screen.getByRole('header', { name: 'settingsWorkspace.manual' })).toBeVisible()
    expect(screen.getByPlaceholderText('settingsWorkspace.searchManual')).toHaveDisplayValue('MCP')
    expect(ownerDocument.activeElement).toBe(focus === 'body' ? title : current)
    await screen.unmount()
  } finally { platform.restore() }
})

it.each(['body', 'hidden chapter', 'visible control', 'removed result'] as const)(
  'returns to the activated result only when it still owns the focus handoff: %s',
  async situation => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const { ownerDocument } = webTitleHost()
    const opener = { ownerDocument, isConnected: true, getClientRects: () => [{}], focus: jest.fn() }
    try {
      const screen = await render(<HelpRouteScreen />)
      await fireEvent.changeText(screen.getByPlaceholderText('settingsWorkspace.searchManual'), 'MCP')
      const result = jest.mocked(IslePressable).mock.calls.findLast(([props]) => props.accessibilityLabel === 'Tools & automation')![0]
      ownerDocument.activeElement = opener
      await act(() => result.onPress?.({ currentTarget: opener, target: opener } as unknown as GestureResponderEvent))
      mockRouteFocused = false
      await screen.rerender(<HelpRouteScreen />)
      expect(opener.focus).not.toHaveBeenCalled()

      opener.isConnected = situation !== 'removed result'
      ownerDocument.activeElement = situation === 'body' || situation === 'removed result'
        ? ownerDocument.body : { getClientRects: () => situation === 'hidden chapter' ? [] : [{}] }
      mockRouteFocused = true
      await screen.rerender(<HelpRouteScreen />)
      expect(screen.getByPlaceholderText('settingsWorkspace.searchManual')).toHaveDisplayValue('MCP')
      expect(opener.focus.mock.calls).toEqual(situation === 'body' || situation === 'hidden chapter' ? [[{ preventScroll: true }]] : [])
      await screen.unmount()
    } finally { platform.restore() }
  },
)

it('restores the rebuilt directory after layout without saving its initial zero offset', async () => {
  const onIndexPositionChange = jest.fn()
  const screen = await render(<GuideReader navigation onClose={() => undefined}
    initialIndexPosition={{ query: 'MCP', offset: 84 }} onIndexPositionChange={onIndexPositionChange} />)
  const viewport = screen.getByTestId('guide-scroll')
  expect(screen.getByPlaceholderText('settingsWorkspace.searchManual')).toHaveDisplayValue('MCP')
  expect(screen.getByRole('button', { name: 'Tools & automation' })).toBeVisible()
  mockScrollTo.mockClear()
  const scrollEvent = (y: number) => ({
    nativeEvent: { contentOffset: { y }, contentSize: { height: 900 }, layoutMeasurement: { height: 320 } },
  })

  await fireEvent(viewport, 'contentSizeChange', 0, 0)
  await fireEvent.scroll(viewport, scrollEvent(0))
  expect(onIndexPositionChange).not.toHaveBeenCalled()
  expect(mockScrollTo).not.toHaveBeenCalled()

  await fireEvent(viewport, 'contentSizeChange', 720, 900)
  expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 84, animated: false })
  await fireEvent.scroll(viewport, scrollEvent(126))
  expect(onIndexPositionChange).toHaveBeenLastCalledWith({ offset: 126 })
})

async function editingChapter() {
  const screen = await render(<GuideReader initialSlug="models" onClose={() => undefined} />)
  const block = screen.container.queryAll(node =>
    typeof node.props.onLayout === 'function'
    && node.props.children?.type === Markdown
    && String(node.props.children.props.children).includes('## Connection drafts and save failures'),
  )[0]
  expect(block).toBeDefined()
  await fireEvent(block, 'layout', { nativeEvent: { layout: { x: 0, y: 125, width: 720, height: 300 } } })
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.chapterContents' }))
  mockScrollTo.mockClear()
  return screen
}

it('measures the requested heading after contents and viewport reflow without requiring another block layout event', async () => {
  const screen = await editingChapter()
  mockAnchorY = 582
  mockDimensions = { width: 320, height: 844, scale: 1, fontScale: 2 }
  await screen.rerender(<GuideReader initialSlug="models" onClose={() => undefined} />)
  await fireEvent.press(screen.getByRole('button', { name: 'Connection drafts and save failures' }))
  expect(mockRelativeNodes.at(-1)).toBe(mockContent)
  expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 582, animated: false })
})

it('applies changed external anchors to an already mounted chapter using current content measurements', async () => {
  const screen = await render(<GuideReader initialSlug="models" onClose={() => undefined} />)
  mockScrollTo.mockClear()
  mockAnchorY = 780
  await screen.rerender(<GuideReader initialSlug="models" initialAnchor="editing" onClose={() => undefined} />)
  expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 780, animated: false })
  mockAnchorY = 222
  await screen.rerender(<GuideReader initialSlug="models" initialAnchor="generation" onClose={() => undefined} />)
  expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 222, animated: false })
})

it('ignores an older heading measurement after another anchor has been requested', async () => {
  const screen = await editingChapter()
  mockDeferMeasurement = true
  mockAnchorY = 900
  await fireEvent.press(screen.getByRole('button', { name: 'Connection drafts and save failures' }))
  mockAnchorY = 225
  await fireEvent.press(screen.getByRole('button', { name: 'Generation parameters' }))
  expect(mockMeasurements).toHaveLength(2)
  const [older, current] = mockMeasurements
  await act(() => older.finish(0, older.y, 720, 300))
  expect(mockScrollTo).not.toHaveBeenCalled()
  await act(() => current.finish(0, current.y, 720, 300))
  expect(mockScrollTo).toHaveBeenCalledTimes(1)
  expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 225, animated: false })
})

it('waits for the current heading position when the same jump is measured again after reflow', async () => {
  const screen = await editingChapter()
  mockDeferMeasurement = true
  mockAnchorY = 225
  await fireEvent.press(screen.getByRole('button', { name: 'Connection drafts and save failures' }))

  mockAnchorY = 582
  // Layout can change without replacing the host views (e.g. when a web font loads).
  await fireEvent(screen.getByTestId('guide-content'), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 1810 } } })
  expect(mockMeasurements.map(measurement => measurement.y)).toEqual([225, 582])

  const [older, current] = mockMeasurements
  await act(() => older.finish(0, older.y, 720, 300))
  expect(mockScrollTo).not.toHaveBeenCalled()
  await act(() => current.finish(0, current.y, 320, 540))
  expect(mockScrollTo).toHaveBeenCalledTimes(1)
  expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 582, animated: false })
})

it.each([
  { delivery: 'button press', focusAtFinish: true },
  { delivery: 'document keyup', focusAtFinish: true },
  { delivery: 'document keyup', focusAtFinish: false },
])('handles $delivery when the directory button still owns focus: $focusAtFinish', async ({ delivery, focusAtFinish }) => {
  const platform = Object.getOwnPropertyDescriptor(Platform, 'OS')!
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  try {
    const screen = await editingChapter()
    mockDeferMeasurement = true
    const ownerDocument = { activeElement: null as object | null }
    const trigger = { ownerDocument }
    ownerDocument.activeElement = trigger
    const button = jest.mocked(IslePressable).mock.calls.findLast(([props]) => props.accessibilityLabel === 'Connection drafts and save failures')![0]
    const currentTarget = delivery === 'document keyup' ? ownerDocument : trigger
    await act(() => button.onPress?.({ currentTarget, target: trigger } as unknown as GestureResponderEvent))
    expect(mockMeasurements).toHaveLength(1)
    expect(mockHeadingFocus).not.toHaveBeenCalled()
    if (!focusAtFinish) ownerDocument.activeElement = {}
    const pending = mockMeasurements[0]
    await act(() => pending.finish(0, pending.y, 720, 300))
    expect(mockScrollTo.mock.calls).toEqual([[{ y: 125, animated: false }]])
    if (focusAtFinish) {
      expect(mockHeadingFocus).toHaveBeenCalledWith({ preventScroll: true })
    } else expect(mockHeadingFocus).not.toHaveBeenCalled()
    await screen.unmount()
  } finally {
    Object.defineProperty(Platform, 'OS', platform)
  }
})

it.each(['body', 'another control'] as const)('handles focus on %s after entering a linked chapter with Enter', async focus => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockUseActualMarkdown = true
  const screen = await render(<GuideReader initialSlug="knowledge" onClose={() => undefined} />)
  try {
    mockDeferMeasurement = true
    const body = {}
    const ownerDocument = { activeElement: body, body }
    const link = { ownerDocument, isConnected: true }
    ownerDocument.activeElement = link
    await fireEvent(screen.getByRole('link', { name: 'Search & retrieval' }), 'keyDown', {
      key: 'Enter', currentTarget: link, target: link, preventDefault: jest.fn(),
    })
    expect(screen.queryByRole('link', { name: 'Search & retrieval' })).toBeNull()
    expect(screen.getByRole('header', { name: 'Check the retrieval dependencies' })).toBeTruthy()
    expect(mockHeadingFocus).not.toHaveBeenCalled()
    link.isConnected = false
    ownerDocument.activeElement = focus === 'body' ? body : {}
    const pending = mockMeasurements.at(-1)!
    await act(() => pending.finish(0, pending.y, 720, 300))
    expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 125, animated: false })
    if (focus === 'body') {
      expect(mockHeadingQuery).toHaveBeenCalledWith('guide-anchor-dependencies', '[aria-level="2"]')
      expect(mockHeadingFocus).toHaveBeenCalledWith({ preventScroll: true })
    } else expect(mockHeadingFocus).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    platform.restore()
  }
})

it('passes the focused keyboard link to the routed chapter and anchor', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockUseActualMarkdown = true
  const open = jest.fn()
  try {
    const screen = await render(<GuideReader navigation initialSlug="knowledge" onOpenChapter={open} onClose={() => undefined} />)
    const ownerDocument = { activeElement: null as object | null }
    const link = { ownerDocument }
    ownerDocument.activeElement = link
    await fireEvent(screen.getByRole('link', { name: 'Search & retrieval' }), 'keyDown', {
      key: 'Enter', currentTarget: link, target: link, preventDefault: jest.fn(),
    })
    expect(open.mock.calls).toEqual([['search', 'dependencies', link]])
    await screen.unmount()
  } finally { platform.restore() }
})

it.each(['keyboard link', 'focus moved', 'direct link'] as const)('scrolls the routed anchor and only takes available keyboard focus: %s', async entry => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { ownerDocument, isConnected: true }
  const takeRouteFocus = entry === 'direct link' ? undefined : () => trigger as unknown as HTMLElement
  mockDeferMeasurement = true
  try {
    const screen = await render(<GuideReader navigation initialSlug="search" initialAnchor="dependencies"
      takeRouteFocus={takeRouteFocus} onClose={() => undefined} />)
    expect(mockHeadingFocus).not.toHaveBeenCalled()
    if (entry === 'focus moved') ownerDocument.activeElement = {}
    const pending = mockMeasurements.at(-1)!
    await act(() => pending.finish(0, pending.y, 720, 300))
    expect(mockScrollTo).toHaveBeenLastCalledWith({ y: 125, animated: false })
    if (entry === 'keyboard link') {
      expect(mockHeadingQuery).toHaveBeenCalledWith('guide-anchor-dependencies', '[aria-level="2"]')
      expect(mockHeadingFocus).toHaveBeenCalledWith({ preventScroll: true })
    } else expect(mockHeadingFocus).not.toHaveBeenCalled()
    await screen.unmount()
  } finally { platform.restore() }
})

it.each(['drag', 'contents', 'unmount'] as const)('does not apply a pending heading measurement after %s', async action => {
  const screen = await editingChapter()
  mockDeferMeasurement = true
  mockAnchorY = 900
  await fireEvent.press(screen.getByRole('button', { name: 'Connection drafts and save failures' }))
  expect(mockMeasurements).toHaveLength(1)
  const pending = mockMeasurements[0]
  if (action === 'drag') await fireEvent(screen.getByTestId('guide-scroll'), 'scrollBeginDrag')
  else if (action === 'contents') await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.contents' }))
  else await screen.unmount()
  mockScrollTo.mockClear()
  await act(() => pending.finish(0, pending.y, 720, 300))
  expect(mockScrollTo).not.toHaveBeenCalled()
})

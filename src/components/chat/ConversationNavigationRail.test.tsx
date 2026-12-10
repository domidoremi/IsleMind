import { act, fireEvent, render, within } from '@testing-library/react-native'
import { useImperativeHandle, useLayoutEffect, useState, type Ref } from 'react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/resources/en.json'
import type { Conversation, Message } from '@/types/chatContracts'
import { retainConversationMessages, selectConversationDisplayMessages } from '@/modules/conversations'
import { Platform, StyleSheet, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type PressableProps, type View, type ViewProps } from 'react-native'
import { ConversationNavigationRail } from './ConversationNavigationRail'
import { ChatActiveNavigationRail } from './ChatActiveNavigationRail'
import { useChatMessageListScrollController } from './chatMessageListScrollState'
import { buildAssistantNavigationItems } from './messageListNavigation'
import { CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS } from './chatWorkspaceConstants'

jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44, IslePressable: require('react-native').Pressable }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { canonicalThemeId: 'minimal', colors, design: colors.design }
} }))

let mockViewportWidth = 1280
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({ useWorkspaceViewport: () => ({ width: mockViewportWidth, height: 900, fontScale: 1 }) }))

const createDOMProps = require('react-native-web/dist/cjs/modules/createDOMProps')
const forwardedProps = require('react-native-web/dist/cjs/modules/forwardedProps')
const pickProps = require('react-native-web/dist/cjs/modules/pick')
const createResponderEvent = require('react-native-web/dist/cjs/modules/useResponderEvents/createResponderEvent')
function browserTrackProps(props: Record<string, unknown>) {
  return createDOMProps('div', pickProps(props, { ...forwardedProps.defaultProps, ...forwardedProps.accessibilityProps, ...forwardedProps.keyboardProps }))
}
function navigationItems(count = 15) {
  return buildAssistantNavigationItems(Array.from({ length: count }, (_, index): Message => ({
    id: `answer:${index}`, role: 'assistant', content: `Answer ${index}`, status: 'done', timestamp: index,
  })))
}
const keyboardEvent = (key: string, extra = {}) => ({ key, preventDefault: jest.fn(), stopPropagation: jest.fn(), ...extra })

it('reports one visible paragraph on the wide rail and the compact accessibility control', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const reply: Message = { id: 'reply', role: 'assistant', content: 'Visible paragraph.', status: 'done', timestamp: 1 }
  const withTool = { ...reply, responseText: '<islemind_tool_call>Private one.\n\nPrivate two.</islemind_tool_call>\n\nVisible paragraph.' }
  const items = buildAssistantNavigationItems([withTool, { ...reply, id: 'next' }])
  const label = i18n.t('chat.conversationNavigationPositionAccessibilityLabel', { current: 1, total: 2, paragraphs: 1 })
  const view = () => <I18nextProvider i18n={i18n}>
    <ConversationNavigationRail items={items} activeIndex={0} topOffset={0} bottomOffset={0}
      onSelect={jest.fn()} onInteractionStart={jest.fn()} onInteractionEnd={jest.fn()} />
  </I18nextProvider>
  const screen = await render(view())
  expect(screen.getByRole('adjustable', { name: label })).toBeTruthy()
  expect(screen.getByText(i18n.t('chat.paragraphCountShort', { count: 1 }))).toBeTruthy()

  mockViewportWidth = 360
  await screen.rerender(view())
  expect(screen.getByRole('button', { name: label })).toBeTruthy()
})

it('removes the new-message badge and accessible count when the incoming message is deleted', async () => {
  jest.useFakeTimers()
  mockViewportWidth = 1280
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const question: Message = { id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 0 }
  const answer: Message = { id: 'answer', role: 'assistant', content: 'Answer', status: 'done', timestamp: 1 }
  const incoming: Message = { id: 'new|answer', role: 'assistant', content: 'New answer', status: 'done', timestamp: 2 }
  let transcript: Conversation = { id: 'synthetic', title: 'Synthetic unread test', providerId: 'unused', model: 'unused', systemPrompt: '',
    temperature: 0.7, maxTokens: 100, createdAt: 0, updatedAt: 0, messages: [question, answer] }
  const original = JSON.stringify(transcript)
  let controller!: ReturnType<typeof useChatMessageListScrollController>
  const props: Parameters<typeof useChatMessageListScrollController>[0] = {
    conversationId: 'synthetic', listRef: { current: null }, messages: transcript.messages,
    activeActionMessageId: null, autoStickToBottom: { current: true }, chromeCollapsed: false,
    collapseChrome: jest.fn(), restoreChrome: jest.fn(), lastScrollOffset: { current: 0 },
    messageListBottomPadding: 100, messageListTopInset: 0, onCloseOverlays: jest.fn(),
    pagerGesturePersistentlyLocked: false, setActiveActionMessageId: jest.fn(),
  }
  function Harness() {
    controller = useChatMessageListScrollController({ ...props, messages: selectConversationDisplayMessages(transcript), allMessages: transcript.messages })
    return <I18nextProvider i18n={i18n}>
      <ChatActiveNavigationRail messageListController={controller} mobileNavigationExpanded={false} messageListBottomPadding={100}
        messageListTopInset={0} visualTopInset={0} onMobileNavigationExpandedChange={jest.fn()} onNavigationHeight={jest.fn()} />
    </I18nextProvider>
  }
  let screen: Awaited<ReturnType<typeof render>> | undefined
  try {
    screen = await render(<Harness />)
    await act(() => {
      controller.handleListLayout({ nativeEvent: { layout: { height: 300 } } } as LayoutChangeEvent)
      controller.handleListScrollBeginDrag()
      controller.handleListScroll({ nativeEvent: { contentOffset: { y: 80 }, layoutMeasurement: { height: 300 }, contentSize: { height: 1200 } } } as NativeSyntheticEvent<NativeScrollEvent>)
    })
    expect(screen.getByRole('button', { name: i18n.t('chat.scrollToBottom') })).toBeEnabled()
    transcript = { ...transcript, messages: [...transcript.messages, incoming] }
    await screen.rerender(<Harness />)
    const unreadLabel = i18n.t('chat.scrollToBottomWithUnread', { count: 1 })
    expect(within(screen.getByRole('button', { name: unreadLabel })).getByText('1')).toBeVisible()
    const retained = retainConversationMessages(transcript, transcript.messages.filter(item => item.id !== incoming.id))
    transcript = { ...transcript, ...retained }
    await screen.rerender(<Harness />)
    const latest = screen.getByTestId('chat-scroll-to-latest')
    expect(latest).toHaveProp('accessibilityLabel', i18n.t('chat.scrollToBottom'))
    expect(within(latest).queryByText('1')).toBeNull()
    expect(props.lastScrollOffset.current).toBe(80)
    expect(JSON.stringify(transcript)).toBe(original)
  } finally { await screen?.unmount(); jest.useRealTimers() }
})

it.each([{ width: 1280, orientation: 'vertical' }, { width: 360, orientation: 'horizontal' }])('exposes a focusable browser range on the $orientation answer track', async ({ width, orientation }) => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  mockViewportWidth = width
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const items = navigationItems(3)
  const original = JSON.stringify(items)
  const select = jest.fn()
  const view = await render(<I18nextProvider i18n={i18n}>
    <ConversationNavigationRail items={items} activeIndex={1} expanded topOffset={0} bottomOffset={0}
      onSelect={select} onInteractionStart={jest.fn()} onInteractionEnd={jest.fn()} />
  </I18nextProvider>)
  try {
    const track = view.getByRole('adjustable')
    expect(browserTrackProps(track.props)).toMatchObject({ role: 'slider', tabIndex: 0,
      'aria-valuemin': 1, 'aria-valuemax': 3, 'aria-valuenow': 2, 'aria-orientation': orientation,
      'aria-valuetext': i18n.t('chat.conversationNavigationPosition', { current: 2, total: 3 }) })
    expect(select).not.toHaveBeenCalled()
    expect(JSON.stringify(items)).toBe(original)
  } finally { await view.unmount(); Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform }) }
})

it.each([1280, 360])('navigates the %s-wide answer track with keyboard steps and endpoints', async width => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  mockViewportWidth = width
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const items = navigationItems()
  const original = JSON.stringify(items)
  const select = jest.fn(), start = jest.fn(), end = jest.fn()
  function Owner() {
    const [index, setIndex] = useState(1)
    return <I18nextProvider i18n={i18n}>
      <ConversationNavigationRail items={items} activeIndex={index} expanded topOffset={0} bottomOffset={0}
        onSelect={(item, options) => { select(item, options); setIndex(items.indexOf(item)) }} onInteractionStart={start} onInteractionEnd={end} />
    </I18nextProvider>
  }
  const view = await render(<Owner />)
  try {
    for (const [key, index] of [['ArrowRight', 2], ['ArrowUp', 3], ['ArrowLeft', 2], ['ArrowDown', 1],
      ['PageUp', 11], ['PageDown', 1], ['Home', 0], ['ArrowDown', 0], ['End', 14], ['ArrowRight', 14]] as const) {
      const event = keyboardEvent(key)
      await fireEvent(view.getByRole('adjustable'), 'keyDown', event)
      expect(browserTrackProps(view.getByRole('adjustable').props)['aria-valuenow']).toBe(index + 1)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(event.stopPropagation).toHaveBeenCalledTimes(1)
    }
    expect(select.mock.calls.map(([item]) => item.messageId)).toEqual([2, 3, 2, 1, 11, 1, 0, 14].map(index => items[index].messageId))
    expect(select.mock.calls.every(([, options]) => options.animated === true && options.settle === true)).toBe(true)
    expect(start).toHaveBeenCalledTimes(8)
    expect(end).toHaveBeenCalledTimes(8)
    expect(view.getByTestId('chat-conversation-navigation-next')).toBeDisabled()
    expect(JSON.stringify(items)).toBe(original)
  } finally { await view.unmount(); Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform }) }
})

it('preserves browser shortcuts, composition and unrelated keys on the answer track', async () => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  mockViewportWidth = 1280
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const select = jest.fn(), start = jest.fn(), end = jest.fn()
  const view = await render(<I18nextProvider i18n={i18n}>
    <ConversationNavigationRail items={navigationItems()} activeIndex={1} expanded topOffset={0} bottomOffset={0}
      onSelect={select} onInteractionStart={start} onInteractionEnd={end} />
  </I18nextProvider>)
  try {
    for (const event of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { defaultPrevented: true },
      { nativeEvent: { isComposing: true } }].map(extra => keyboardEvent('ArrowRight', extra)).concat(['Tab', 'Escape', 'Enter', 'a'].map(key => keyboardEvent(key)))) {
      await fireEvent(view.getByRole('adjustable'), 'keyDown', event)
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(event.stopPropagation).not.toHaveBeenCalled()
    }
    expect(select).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(end).not.toHaveBeenCalled()
  } finally { await view.unmount(); Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform }) }
})

it.each(['android', 'ios'])('keeps %s native steps and ignores actions beyond the answer range', async platform => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: platform })
  mockViewportWidth = 1280
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const items = navigationItems(3)
  const select = jest.fn(), start = jest.fn(), end = jest.fn()
  function Owner() {
    const [index, setIndex] = useState(0)
    return <I18nextProvider i18n={i18n}>
      <ConversationNavigationRail items={items} activeIndex={index} topOffset={0} bottomOffset={0}
        onSelect={(item, options) => { select(item, options); setIndex(items.indexOf(item)) }} onInteractionStart={start} onInteractionEnd={end} />
    </I18nextProvider>
  }
  const view = await render(<Owner />)
  try {
    const action = async (name: string) => fireEvent(view.getByRole('adjustable'), 'accessibilityAction', { nativeEvent: { actionName: name } })
    await action('increment')
    expect(select).toHaveBeenLastCalledWith(items[1], { animated: true, settle: true })
    await action('decrement')
    expect(select).toHaveBeenLastCalledWith(items[0], { animated: true, settle: true })
    const calls = select.mock.calls.length
    await action('decrement')
    await action('activate')
    expect(select).toHaveBeenCalledTimes(calls)
    expect(start).toHaveBeenCalledTimes(calls)
    expect(end).toHaveBeenCalledTimes(calls)
    const track = view.getByRole('adjustable')
    expect(track.props.accessibilityValue).toMatchObject({ min: 1, max: 3, now: 1 })
    expect(track.props.onKeyDown).toBeUndefined()
    expect(track.props.tabIndex).toBeUndefined()
    const rail = view.getByTestId('chat-conversation-navigation-minimal')
    expect(rail.props.onFocus).toBeUndefined()
    expect(rail.props.onBlur).toBeUndefined()
  } finally { await view.unmount(); Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform }) }
})

it.each([
  { width: 1280, expanded: true },
  { width: 360, expanded: true },
  { width: 360, expanded: false },
])('keeps the $width-wide navigation mounted while browser focus remains inside it (expanded: $expanded)', async ({ width, expanded }) => {
  jest.useFakeTimers()
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  mockViewportWidth = width
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const messages = navigationItems(3).map((item): Message => ({ id: item.messageId, role: 'assistant', content: item.messageId, status: 'done', timestamp: 0 }))
  const original = JSON.stringify(messages)
  let controller!: ReturnType<typeof useChatMessageListScrollController>
  const props: Parameters<typeof useChatMessageListScrollController>[0] = {
    active: true, conversationId: 'synthetic-focus', listRef: { current: null }, messages,
    activeActionMessageId: null, autoStickToBottom: { current: true }, chromeCollapsed: false,
    collapseChrome: jest.fn(), restoreChrome: jest.fn(), lastScrollOffset: { current: 0 },
    messageListBottomPadding: 100, messageListTopInset: 0, onCloseOverlays: jest.fn(),
    pagerGesturePersistentlyLocked: false, setActiveActionMessageId: jest.fn(),
  }
  function Harness() {
    controller = useChatMessageListScrollController(props)
    return <I18nextProvider i18n={i18n}>
      <ChatActiveNavigationRail messageListController={controller} mobileNavigationExpanded={expanded} messageListBottomPadding={100}
        messageListTopInset={0} visualTopInset={0} onMobileNavigationExpandedChange={jest.fn()} onNavigationHeight={jest.fn()} />
    </I18nextProvider>
  }
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<Harness />)
    await act(() => {
      controller.handleListLayout({ nativeEvent: { layout: { height: 300 } } } as LayoutChangeEvent)
      controller.handleListScrollBeginDrag()
      controller.handleListScroll({ nativeEvent: { contentOffset: { y: 80 }, layoutMeasurement: { height: 300 }, contentSize: { height: 1200 } } } as NativeSyntheticEvent<NativeScrollEvent>)
      controller.handleListScrollEndDrag()
    })
    const rail = view.getByTestId('chat-conversation-navigation-minimal')
    const track = expanded ? view.getByRole('adjustable') : view.getByTestId('chat-conversation-navigation-trigger')
    // RN Web bubbles focus and blur from its controls to this rail.
    await fireEvent(rail, 'focus', { currentTarget: {}, target: track })
    await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS + 100))
    expect(view.getByTestId('chat-conversation-navigation-minimal')).toBe(rail)
    if (expanded) {
      await fireEvent(track, 'keyDown', keyboardEvent('Home'))
      expect(browserTrackProps(view.getByRole('adjustable').props)['aria-valuenow']).toBe(1)
    }
    await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS + 100))
    expect(view.getByTestId('chat-conversation-navigation-minimal')).toBe(rail)
    const nextControl = expanded ? view.getByTestId('chat-conversation-navigation-next') : track
    if (expanded) {
      // Moving from the track to another control is still inside the same rail.
      await fireEvent(rail, 'blur', { currentTarget: { contains: (target: unknown) => target === nextControl }, target: track, relatedTarget: nextControl })
      await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS + 100))
      expect(view.getByTestId('chat-conversation-navigation-minimal')).toBe(rail)
      expect(view.getByRole('adjustable')).toBe(track)
    }
    await fireEvent(rail, 'blur', { currentTarget: { contains: () => false }, target: nextControl, relatedTarget: expanded ? {} : null })
    await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS - 1))
    expect(view.getByTestId('chat-conversation-navigation-minimal')).toBe(rail)
    await act(() => jest.advanceTimersByTime(1))
    expect(view.queryByTestId('chat-conversation-navigation-minimal')).toBeNull()
    expect(controller.unreadMessageCount).toBe(0)
    expect(JSON.stringify(messages)).toBe(original)
  } finally {
    await view?.unmount()
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
    jest.useRealTimers()
  }
})

it.each([1280, 360].flatMap(width => ['responderRelease', 'responderTerminate'].map(ending => ({ width, ending }))))(
  'keeps the $width-wide navigation mounted during a held native gesture until $ending', async ({ width, ending }) => {
    jest.useFakeTimers()
    const originalPlatform = Platform.OS
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
    mockViewportWidth = width
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    const messages = navigationItems(3).map((item): Message => ({ id: item.messageId, role: 'assistant', content: item.messageId, status: 'done', timestamp: 0 }))
    const original = JSON.stringify(messages)
    let controller!: ReturnType<typeof useChatMessageListScrollController>
    const props: Parameters<typeof useChatMessageListScrollController>[0] = {
      active: true, conversationId: 'synthetic-gesture', listRef: { current: null }, messages,
      activeActionMessageId: null, autoStickToBottom: { current: true }, chromeCollapsed: false,
      collapseChrome: jest.fn(), restoreChrome: jest.fn(), lastScrollOffset: { current: 0 },
      messageListBottomPadding: 100, messageListTopInset: 0, onCloseOverlays: jest.fn(),
      pagerGesturePersistentlyLocked: false, setActiveActionMessageId: jest.fn(),
    }
    function Harness() {
      controller = useChatMessageListScrollController(props)
      return <I18nextProvider i18n={i18n}>
        <ChatActiveNavigationRail messageListController={controller} mobileNavigationExpanded messageListBottomPadding={100}
          messageListTopInset={0} visualTopInset={0} onMobileNavigationExpandedChange={jest.fn()} onNavigationHeight={jest.fn()} />
      </I18nextProvider>
    }
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<Harness />)
      await act(() => {
        controller.handleListLayout({ nativeEvent: { layout: { height: 300 } } } as LayoutChangeEvent)
        controller.handleListScrollBeginDrag()
        controller.handleListScroll({ nativeEvent: { contentOffset: { y: 80 }, layoutMeasurement: { height: 300 }, contentSize: { height: 1200 } } } as NativeSyntheticEvent<NativeScrollEvent>)
        controller.handleListScrollEndDrag()
      })
      const rail = view.getByTestId('chat-conversation-navigation-minimal')
      const track = view.getByRole('adjustable')
      await fireEvent(track, 'responderGrant', { nativeEvent: { locationX: 0, locationY: 0 } })
      expect(controller.activeAssistantNavigationIndex).toBe(0)
      await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS + 100))
      expect(view.getByTestId('chat-conversation-navigation-minimal')).toBe(rail)
      const size = StyleSheet.flatten(track.props.style)
      const middle = { nativeEvent: { locationX: size.width / 2, locationY: size.height / 2 } }
      await fireEvent(track, 'responderMove', middle)
      expect(controller.activeAssistantNavigationIndex).toBe(1)
      await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS + 100))
      expect(view.getByRole('adjustable')).toBe(track)
      await fireEvent(track, ending, middle)
      await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS - 1))
      expect(view.getByTestId('chat-conversation-navigation-minimal')).toBe(rail)
      await act(() => jest.advanceTimersByTime(1))
      expect(view.queryByTestId('chat-conversation-navigation-minimal')).toBeNull()
      expect(JSON.stringify(messages)).toBe(original)
    } finally {
      await view?.unmount()
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
      jest.useRealTimers()
    }
  },
)

it.each([1280, 360].flatMap(width => ['cancel', 'covered', 'conversation'].map(change => ({ width, change }))))(
  'handles RN Web coordinate-free termination on the $width-wide track ($change)', async ({ width, change }) => {
    jest.useFakeTimers()
    const originalPlatform = Platform.OS
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
    mockViewportWidth = width
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
    const messages = navigationItems(3).map((item): Message => ({ id: item.messageId, role: 'assistant', content: item.messageId, status: 'done', timestamp: 0 }))
    const original = JSON.stringify(messages)
    let controller!: ReturnType<typeof useChatMessageListScrollController>
    const props: Parameters<typeof useChatMessageListScrollController>[0] = {
      active: true, conversationId: 'synthetic-termination', listRef: { current: null }, messages,
      activeActionMessageId: null, autoStickToBottom: { current: true }, chromeCollapsed: false,
      collapseChrome: jest.fn(), restoreChrome: jest.fn(), lastScrollOffset: { current: 0 },
      messageListBottomPadding: 100, messageListTopInset: 0, onCloseOverlays: jest.fn(),
      pagerGesturePersistentlyLocked: false, setActiveActionMessageId: jest.fn(),
    }
    function Harness() {
      controller = useChatMessageListScrollController(props)
      return <I18nextProvider i18n={i18n}>
        <ChatActiveNavigationRail messageListController={controller} mobileNavigationExpanded messageListBottomPadding={100}
          messageListTopInset={0} visualTopInset={0} onMobileNavigationExpandedChange={jest.fn()} onNavigationHeight={jest.fn()} />
      </I18nextProvider>
    }
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<Harness />)
      await act(controller.handleListScrollBeginDrag)
      const track = view.getByRole('adjustable')
      await fireEvent(track, 'responderGrant', { nativeEvent: { locationX: 0, locationY: 0 } })
      const size = StyleSheet.flatten(track.props.style)
      await fireEvent(track, 'responderMove', { nativeEvent: { locationX: size.width / 2, locationY: size.height / 2 } })
      expect(controller.activeAssistantNavigationIndex).toBe(1)
      const terminate = track.props.onResponderTerminate
      // ResponderSystem.removeNode calls terminateResponder, which constructs
      // this event from an empty DOM event when the current node unmounts.
      const event = createResponderEvent({}, { touchHistory: {} })
      event.currentTarget = { nodeType: 1, getBoundingClientRect: () => ({ left: 0, top: 0 }) }
      expect(Number.isFinite(event.nativeEvent.locationX)).toBe(false)
      expect(Number.isFinite(event.nativeEvent.locationY)).toBe(false)
      if (change === 'covered') props.active = false
      if (change === 'conversation') props.conversationId = 'next-synthetic'
      if (change !== 'cancel') {
        await view.rerender(<Harness />)
        expect(view.queryByTestId('chat-conversation-navigation-minimal')).toBeNull()
      }
      // The library retains this callback until its responder cleanup runs.
      await act(() => terminate(event))
      if (change === 'cancel') {
        expect(controller.activeAssistantNavigationIndex).toBe(1)
        expect(view.getByRole('adjustable')).toBe(track)
        await act(() => jest.advanceTimersByTime(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS))
      }
      expect(controller.assistantNavigationFloatingVisible).toBe(false)
      expect(view.queryByTestId('chat-conversation-navigation-minimal')).toBeNull()
      expect(props.onCloseOverlays).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(messages)).toBe(original)
    } finally {
      await view?.unmount()
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
      jest.useRealTimers()
    }
  },
)

it.each((['expand', 'collapse'] as const).flatMap(phase => [
  { phase, focused: true, documentKeyup: false, platform: 'web', moveDuringChange: false },
  { phase, focused: true, documentKeyup: true, platform: 'web', moveDuringChange: false },
  { phase, focused: false, documentKeyup: false, platform: 'web', moveDuringChange: false },
  { phase, focused: true, documentKeyup: false, platform: 'web', moveDuringChange: true },
  { phase, focused: true, documentKeyup: false, platform: 'android', moveDuringChange: false },
]))('hands $platform $phase focus to the surviving control (focused: $focused, document keyup: $documentKeyup, moved: $moveDuringChange)', async ({ phase, focused, documentKeyup, platform, moveDuringChange }) => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: platform })
  mockViewportWidth = 360
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const native = require('react-native') as typeof import('react-native')
  const isle = require('@/components/ui/isle')
  const OriginalView = native.View, OriginalPressable = isle.IslePressable
  const originalPressableDescriptor = Object.getOwnPropertyDescriptor(isle, 'IslePressable')!
  const body = {}, otherControl = {}
  const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
  function host() {
    const node = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = node }) }
    return node
  }
  const trigger = host(), track = host(), collapse = host()
  const hosts = new Map([
    ['chat-conversation-navigation-trigger', trigger], ['chat-conversation-navigation-track', track], ['chat-conversation-navigation-collapse', collapse],
  ])
  function useHost(ref: Ref<View> | undefined, testID: string | undefined) {
    const node = hosts.get(testID ?? '')
    useImperativeHandle(ref, () => node as unknown as View, [node])
    useLayoutEffect(() => {
      if (node) node.isConnected = true
      return () => {
        if (!node) return
        node.isConnected = false
        if (ownerDocument.activeElement === node) ownerDocument.activeElement = body
      }
    }, [node])
  }
  function FocusView({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    useHost(ref, props.testID)
    return <OriginalView {...props} />
  }
  function FocusPressable({ ref, ...props }: PressableProps & { ref?: Ref<View> }) {
    useHost(ref, props.testID)
    return <OriginalPressable {...props} />
  }
  const viewHost = jest.spyOn(native, 'View', 'get').mockReturnValue(FocusView as unknown as typeof View)
  Object.defineProperty(isle, 'IslePressable', { ...originalPressableDescriptor, value: FocusPressable })
  const items = navigationItems(3), original = JSON.stringify(items)
  const select = jest.fn(), start = jest.fn(), end = jest.fn(), expandedChange = jest.fn()
  function Owner() {
    const [expanded, setExpanded] = useState(phase === 'collapse')
    return <I18nextProvider i18n={i18n}>
      <ConversationNavigationRail items={items} activeIndex={1} expanded={expanded} topOffset={0} bottomOffset={0}
        onExpandedChange={value => {
          expandedChange(value)
          if (moveDuringChange) ownerDocument.activeElement = otherControl
          setExpanded(value)
        }} onSelect={select} onInteractionStart={start} onInteractionEnd={end} />
    </I18nextProvider>
  }
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<Owner />)
    const source = phase === 'expand' ? trigger : collapse, target = phase === 'expand' ? track : trigger
    ownerDocument.activeElement = focused ? source : otherControl
    const button = view.getByTestId(`chat-conversation-navigation-${phase === 'expand' ? 'trigger' : 'collapse'}`)
    await fireEvent(button, 'press', { currentTarget: documentKeyup ? ownerDocument : source, target: source, nativeEvent: { type: 'keyup', key: documentKeyup ? ' ' : 'Enter' } })
    expect(view.queryByTestId(`chat-conversation-navigation-${phase === 'expand' ? 'trigger' : 'collapse'}`)).toBeNull()
    const transfer = focused && !moveDuringChange && platform === 'web'
    if (platform === 'web') expect(ownerDocument.activeElement).toBe(transfer ? target : otherControl)
    expect(target.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
    expect(source.focus).not.toHaveBeenCalled()
    expect(expandedChange).toHaveBeenCalledTimes(1)
    expect(expandedChange).toHaveBeenCalledWith(phase === 'expand')
    expect(start).toHaveBeenCalledTimes(1)
    expect(end).toHaveBeenCalledTimes(1)
    expect(select).not.toHaveBeenCalled()
    expect(JSON.stringify(items)).toBe(original)
  } finally {
    await view?.unmount()
    viewHost.mockRestore()
    Object.defineProperty(isle, 'IslePressable', originalPressableDescriptor)
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
  }
})

import { act, renderHook } from '@testing-library/react-native'
import type { FlashListRef } from '@shopify/flash-list'
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import type { Message } from '@/types/chatContracts'
import { useChatMessageListScrollController } from './chatMessageListScrollState'

function fixture() {
  const scroll = jest.fn()
  const scrollToOffset = jest.fn()
  const scrollToIndex = jest.fn(async () => undefined)
  const native: { current: { scrollToEnd: typeof scroll } | null } = { current: { scrollToEnd: scroll } }
  const list = {
    getNativeScrollRef: () => native.current,
    // FlashList 2.0.2 waits for layout before scheduling this last step. Its
    // callback dereferences the scroll view after that view may be unmounted.
    scrollToEnd: ({ animated }: { animated: boolean }) => {
      setTimeout(() => native.current!.scrollToEnd({ animated }), 200)
    },
    getFirstVisibleIndex: () => 0,
    getFirstItemOffset: () => 80,
    getLayout: () => ({ x: 0, y: 0, width: 360, height: 1200 }),
    scrollToOffset,
    scrollToIndex,
  } as unknown as FlashListRef<Message>
  const props: Parameters<typeof useChatMessageListScrollController>[0] = {
    active: true, conversationId: 'first', listRef: { current: list },
    messages: [{ id: 'answer', role: 'assistant', content: 'Answer', timestamp: 0 } as Message],
    activeActionMessageId: null, autoStickToBottom: { current: true }, chromeCollapsed: false,
    collapseChrome: jest.fn(), restoreChrome: jest.fn(), lastScrollOffset: { current: 0 },
    messageListBottomPadding: 160, messageListTopInset: 80, onCloseOverlays: jest.fn(),
    pagerGesturePersistentlyLocked: false, setActiveActionMessageId: jest.fn(), setPagerGestureLocked: jest.fn(),
  }
  return { props, native, scroll, scrollToOffset, scrollToIndex }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())
async function advance(ms = 1000) { await act(() => jest.advanceTimersByTime(ms)) }

const viewportHeight = 640
const listLayout = { nativeEvent: { layout: { height: viewportHeight } } } as LayoutChangeEvent
const scrollEvent = (y: number, height: number) => ({ nativeEvent: {
  contentOffset: { y }, layoutMeasurement: { height: viewportHeight }, contentSize: { height },
} } as NativeSyntheticEvent<NativeScrollEvent>)

function longFeed(message: Message) {
  return Array.from({ length: 80 }, (_, index) => ({ ...message, id: `reply-${index}` }))
}

it.each(['load-first', 'layout-first'] as const)('starts an ordinary long feed at the measured bottom (%s)', async order => {
  const { props, scroll } = fixture()
  props.messages = longFeed(props.messages[0])
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  let height = 6_400
  scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(height - viewportHeight, height)))
  const load = () => result.current.handleListLoad()
  const measure = () => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, height)
  }

  await act(order === 'load-first' ? load : measure)
  await advance()
  expect(scroll).not.toHaveBeenCalled()
  await act(order === 'load-first' ? measure : load)
  // A tall tail grows as the virtualized rows finish measuring.
  height = 8_000
  await act(() => result.current.handleListContentSizeChange(360, height))
  await advance(1_500)

  expect(scroll.mock.calls[0]).toEqual([{ animated: false }])
  expect(props.lastScrollOffset.current).toBe(height - viewportHeight)
  expect(result.current.messageListAwayFromBottom).toBe(false)
})

it('aligns a seeded list when its first scroll after onLoad supplies the viewport measurements', async () => {
  const { props, scroll } = fixture()
  props.messages = longFeed(props.messages[0])
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  const height = 8_000
  const bottom = height - viewportHeight
  scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(bottom, height)))
  await act(result.current.handleListLoad)
  await advance()
  expect(scroll).not.toHaveBeenCalled()

  // The list mounted near the tail, but the measured viewport is not at the end yet.
  await act(() => result.current.handleListScroll(scrollEvent(bottom - 450, height)))
  expect(props.autoStickToBottom.current).toBe(true)
  await advance(1_500)

  expect(scroll).toHaveBeenCalledWith({ animated: false })
  expect(props.lastScrollOffset.current).toBe(bottom)
  expect(result.current.messageListAwayFromBottom).toBe(false)
})

it.each([false, true])('resumes an interrupted initial correction after returning only if still following (reader interaction: %s)', async interacted => {
  const { props, scroll } = fixture()
  props.messages = longFeed(props.messages[0])
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  const height = 8_000
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, height)
    result.current.handleListLoad()
  })
  expect(scroll).toHaveBeenCalled()
  if (interacted) await act(result.current.handleListScrollBeginDrag)

  const calls = scroll.mock.calls.length
  await rerender({ ...props, active: false })
  await advance(1_500)
  expect(scroll).toHaveBeenCalledTimes(calls)
  const bottom = height - viewportHeight
  scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(bottom, height)))
  await rerender(props)
  await advance(1_500)

  // Re-activation alone must be enough; no layout or onLoad events arrive on return.
  if (interacted) {
    expect(scroll).toHaveBeenCalledTimes(calls)
  } else {
    expect(props.lastScrollOffset.current).toBe(bottom)
    expect(result.current.messageListAwayFromBottom).toBe(false)
  }
})

it.each([{ index: 12, offset: 1_200 }, { index: null, offset: 0 }])('opens a linked row ($index) instead of going to the latest message', async ({ index, offset }) => {
  const { props, scroll, scrollToOffset } = fixture()
  props.messages = longFeed(props.messages[0])
  props.focusTarget = { key: 'linked-message', index }
  props.listRef.current!.getLayout = i => ({ x: 0, y: i * 100, width: 360, height: 100 })
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, 8_080)
    result.current.handleListLoad()
  })
  await advance(1_500)

  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset, animated: false, skipFirstItemOffset: true })
  expect(scroll).not.toHaveBeenCalled()
})

it('reveals a missing link in an empty list before onLoad and follows later messages once dismissed', async () => {
  const { props, scroll, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: {
    ...props, messages: [], focusTarget: { key: 'missing', index: null },
  } })
  await act(() => result.current.handleListLayout(listLayout))
  await advance()
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false, skipFirstItemOffset: true })
  expect(scroll).not.toHaveBeenCalled()

  await rerender({ ...props, messages: [] })
  await rerender({ ...props, messages: longFeed(props.messages[0]) })
  const height = 8_000
  const bottom = height - viewportHeight
  scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(bottom, height)))
  await act(() => {
    result.current.handleListLoad()
    result.current.handleListContentSizeChange(360, height)
  })
  await advance(1_500)

  expect(props.lastScrollOffset.current).toBe(bottom)
  expect(result.current.messageListAwayFromBottom).toBe(false)
})

it('restores the retained reading anchor after a covered chat is remeasured', async () => {
  const { props, scroll, scrollToOffset } = fixture()
  props.messages = longFeed(props.messages[0])
  let rowY = 720
  props.listRef.current!.getFirstVisibleIndex = () => 6
  props.listRef.current!.getLayout = () => ({ x: 0, y: rowY, width: 360, height: 200 })
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, 8_080)
    result.current.handleListLoad()
    result.current.handleListScrollBeginDrag()
    result.current.handleListScroll(scrollEvent(860, 8_080))
    result.current.handleListScrollEndDrag()
  })
  await rerender({ ...props, active: false })
  const oldBottomCalls = scroll.mock.calls.length
  rowY = 940
  await act(() => result.current.handleListContentSizeChange(360, 8_300))
  await rerender(props)
  await act(() => result.current.handleListLayout(listLayout))
  await advance(1_500)

  // Keep the same 60px within the visible row, with the 80px header offset.
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1_080, animated: false, skipFirstItemOffset: true })
  expect(scroll).toHaveBeenCalledTimes(oldBottomCalls)
})

it('does not let the initial bottom correction override an early jump to an older reply', async () => {
  const { props, scroll, scrollToIndex } = fixture()
  props.messages = longFeed(props.messages[0])
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, 8_080)
    result.current.handleListLoad()
  })
  expect(scroll).toHaveBeenCalled()
  const calls = scroll.mock.calls.length
  await act(() => result.current.scrollToAssistantNavigationItem(result.current.assistantNavigationItems[0], { animated: false }))
  expect(scrollToIndex).toHaveBeenCalledWith({ index: 0, animated: false, viewPosition: 0, viewOffset: 80 })
  await act(() => result.current.handleListContentSizeChange(360, 8_300))
  await advance(1_500)

  expect(scroll).toHaveBeenCalledTimes(calls)
  expect(props.autoStickToBottom.current).toBe(false)
})

it('does not offer a latest message when the empty welcome content scrolls', async () => {
  const { props } = fixture()
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: { ...props, messages: [] } })
  await advance()
  await act(result.current.handleListScrollBeginDrag)
  await act(() => result.current.handleListScroll({ nativeEvent: {
    contentOffset: { y: 0 }, layoutMeasurement: { height: 240 }, contentSize: { height: 500 },
  } } as NativeSyntheticEvent<NativeScrollEvent>))
  expect(result.current.messageListAwayFromBottom).toBe(false)
  expect(result.current.unreadMessageCount).toBe(0)
})

it('removes the latest-message action immediately when the last messages are deleted', async () => {
  const { props } = fixture()
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await advance()
  await act(result.current.handleListScrollBeginDrag)
  await act(() => result.current.handleListScroll({ nativeEvent: {
    contentOffset: { y: 80 }, layoutMeasurement: { height: 300 }, contentSize: { height: 1200 },
  } } as NativeSyntheticEvent<NativeScrollEvent>))
  expect(result.current.messageListAwayFromBottom).toBe(true)
  await rerender({ ...props, messages: [...props.messages, { ...props.messages[0], id: 'new-answer' }] })
  expect(result.current.unreadMessageCount).toBe(1)
  await rerender({ ...props, messages: [] })
  expect(result.current.messageListAwayFromBottom).toBe(false)
  expect(result.current.unreadMessageCount).toBe(0)
})

it('can leave a conversation during the initial bottom scroll without a late access to its unmounted list', async () => {
  const { props, native, scroll } = fixture()
  const { result, unmount } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, 1_200)
    result.current.handleListLoad()
  })
  expect(scroll).toHaveBeenCalled()
  const calls = scroll.mock.calls.length
  await unmount()
  native.current = null
  props.listRef.current = null
  await advance()
  expect(scroll).toHaveBeenCalledTimes(calls)
})

it('cancels scheduled and forced bottom requests while a retained conversation is covered', async () => {
  const { props, scroll } = fixture()
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await advance()
  await act(() => result.current.scrollToLatestMessage(true, 80, { force: true }))
  const beforeCover = result.current
  await rerender({ ...props, active: false })
  const calls = scroll.mock.calls.length
  await act(() => beforeCover.requestMessageLayoutScroll({ force: true }))
  await act(() => result.current.scrollToLatestMessage(false, 0, { force: true }))
  await advance()
  expect(scroll).toHaveBeenCalledTimes(calls)
})

it('rejects a previous conversation callback after the controller receives a new conversation', async () => {
  const { props, scroll } = fixture()
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await advance()
  const previous = result.current.scrollToLatestMessage
  await rerender({ ...props, conversationId: 'second' })
  await advance()
  const calls = scroll.mock.calls.length
  await act(() => previous(false, 0, { force: true }))
  await advance()
  expect(scroll).toHaveBeenCalledTimes(calls)
})

it('follows measured content growth at the bottom, stops when reading, and resumes on an explicit latest action', async () => {
  const { props, scroll } = fixture()
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, 1_200)
    result.current.handleListLoad()
  })
  await act(() => result.current.handleListScroll({ nativeEvent: {
    contentOffset: { y: 560 }, layoutMeasurement: { height: 640 }, contentSize: { height: 1200 },
  } } as NativeSyntheticEvent<NativeScrollEvent>))
  await advance()
  const atBottom = scroll.mock.calls.length
  await act(() => result.current.handleListContentSizeChange(360, 1640))
  await advance()
  expect(scroll.mock.calls.length).toBeGreaterThan(atBottom)
  await act(result.current.handleListScrollBeginDrag)
  await act(() => result.current.handleListScroll({ nativeEvent: {
    contentOffset: { y: 160 }, layoutMeasurement: { height: 640 }, contentSize: { height: 1240 },
  } } as NativeSyntheticEvent<NativeScrollEvent>))
  await act(result.current.handleListScrollEndDrag)
  await advance()
  const reading = scroll.mock.calls.length
  await act(() => result.current.handleListContentSizeChange(360, 1400))
  await advance()
  expect(scroll).toHaveBeenCalledTimes(reading)
  await act(result.current.scrollToMessageListBottom)
  await advance()
  expect(scroll.mock.calls[reading]).toEqual([{ animated: true }])
  expect(scroll.mock.calls.length).toBeGreaterThan(reading)
})

it.each([
  { scenario: 'aligns deferred growth after a no-fling drag ends at the bottom', distance: 0, growth: 48, aligns: true },
  { scenario: 'preserves an older reading position despite growth during momentum', distance: 160, growth: 48, aligns: false },
  { scenario: 'does not correct a near-bottom drag without new layout', distance: 32, growth: 0, aligns: false },
])('Android $scenario', async ({ distance, growth, aligns }) => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true })
  try {
    const { props, scroll } = fixture()
    const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
    let height = 1_200
    const bottom = height - viewportHeight
    scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(height - viewportHeight, height)))
    await act(() => {
      result.current.handleListLayout(listLayout)
      result.current.handleListContentSizeChange(360, height)
      result.current.handleListLoad()
    })
    await advance()
    expect(props.lastScrollOffset.current).toBe(bottom)
    scroll.mockClear()

    const releaseOffset = bottom - distance
    await act(() => {
      result.current.handleListScrollBeginDrag()
      result.current.handleListScroll(scrollEvent(bottom - 24, height))
      result.current.handleListScroll(scrollEvent(releaseOffset, height))
      result.current.handleListScrollEndDrag()
      // Android emits this pair even when there is no fling after release.
      result.current.handleListMomentumScrollBegin()
    })
    if (growth > 0) {
      height += growth
      await act(() => result.current.handleListContentSizeChange(360, height))
    }
    await advance(60)
    expect(scroll).not.toHaveBeenCalled()
    expect(props.lastScrollOffset.current).toBe(releaseOffset)

    await act(result.current.handleListMomentumScrollEnd)
    await advance()
    expect(props.lastScrollOffset.current).toBe(aligns ? height - viewportHeight : releaseOffset)
    if (aligns) expect(scroll).toHaveBeenCalledWith({ animated: false })
    else expect(scroll).not.toHaveBeenCalled()
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true })
  }
})

it('corrects a far jump as virtualized row heights settle and cancels those corrections on a user drag', async () => {
  const { props, scroll } = fixture()
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await advance(1500)
  await act(() => result.current.scrollToLatestMessage(false, 0, { force: true, replacePending: true }))
  await act(() => result.current.handleListScroll({ nativeEvent: {
    contentOffset: { y: 4000 }, layoutMeasurement: { height: 640 }, contentSize: { height: 5000 },
  } } as NativeSyntheticEvent<NativeScrollEvent>))
  expect(props.autoStickToBottom.current).toBe(true)
  const firstJump = scroll.mock.calls.length
  await advance(80)
  expect(scroll.mock.calls.length).toBeGreaterThan(firstJump)
  await act(result.current.handleListScrollBeginDrag)
  const manualReading = scroll.mock.calls.length
  await advance(1500)
  expect(scroll).toHaveBeenCalledTimes(manualReading)
  expect(props.autoStickToBottom.current).toBe(false)
})

it('cancels a forced latest correction on Web wheel intent and resumes only through the latest action', async () => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true })
  try {
    const { props, scroll } = fixture()
    const element = { scrollTop: 4000, scrollLeft: 0, scroll: jest.fn(), contains: () => true }
    props.listRef.current!.getScrollableNode = () => element
    const { result, unmount } = await renderHook(useChatMessageListScrollController, { initialProps: props })
    await advance(1500)
    await act(() => result.current.scrollToLatestMessage(true, 0, { force: true, replacePending: true }))
    const calls = scroll.mock.calls.length
    await act(() => result.current.webScrollIntent.onWheel!({ target: element as unknown as EventTarget, defaultPrevented: false, deltaY: -700 }))
    await act(() => result.current.handleListScroll({ nativeEvent: {
      contentOffset: { y: 3300 }, layoutMeasurement: { height: 640 }, contentSize: { height: 5000 },
    } } as NativeSyntheticEvent<NativeScrollEvent>))
    await advance(1500)
    expect(scroll).toHaveBeenCalledTimes(calls)
    expect(props.autoStickToBottom.current).toBe(false)
    expect(result.current.messageListAwayFromBottom).toBe(true)
    await act(result.current.scrollToMessageListBottom)
    expect(scroll.mock.calls.length).toBeGreaterThan(calls)
    await unmount()
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true })
  }
})

it.each([0, 200])('releases Web reading locks when leaving %dms after input without late callbacks', async delay => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true })
  try {
    const { props } = fixture()
    const element = { scrollTop: 4000, scrollLeft: 0, scroll: jest.fn(), contains: () => true }
    props.listRef.current!.getScrollableNode = () => element
    const { result, rerender, unmount } = await renderHook(useChatMessageListScrollController, { initialProps: props })
    await advance(1500)
    const wheel = { target: element as unknown as EventTarget, defaultPrevented: false, deltaY: -700 }
    await act(() => result.current.webScrollIntent.onWheel!(wheel))
    expect(props.setPagerGestureLocked).toHaveBeenLastCalledWith(true)
    await advance(delay)
    await rerender({ ...props, active: false })
    expect(props.setPagerGestureLocked).toHaveBeenLastCalledWith(false)
    await rerender(props)
    await advance(1500)
    await act(() => result.current.webScrollIntent.onWheel!(wheel))
    await unmount()
    expect(props.setPagerGestureLocked).toHaveBeenLastCalledWith(false)
    const calls = (props.setPagerGestureLocked as jest.Mock).mock.calls.length
    await advance(1500)
    expect(props.setPagerGestureLocked).toHaveBeenCalledTimes(calls)
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true })
  }
})

it('cancels a new latest request when another wheel arrives during the same input burst', async () => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true })
  try {
    const { props, scroll } = fixture()
    const element = { scrollTop: 3300, scrollLeft: 0, scroll: jest.fn(), contains: () => true }
    props.listRef.current!.getScrollableNode = () => element
    const { result, unmount } = await renderHook(useChatMessageListScrollController, { initialProps: props })
    await advance(1500)
    const wheel = { target: element as unknown as EventTarget, defaultPrevented: false, deltaY: -700 }
    await act(() => result.current.webScrollIntent.onWheel!(wheel))
    await advance(40)
    await act(result.current.scrollToMessageListBottom)
    const calls = scroll.mock.calls.length
    await advance(20)
    await act(() => result.current.webScrollIntent.onWheel!(wheel))
    await act(() => result.current.handleListScroll({ nativeEvent: {
      contentOffset: { y: 2600 }, layoutMeasurement: { height: 640 }, contentSize: { height: 5000 },
    } } as NativeSyntheticEvent<NativeScrollEvent>))
    await advance(1500)
    expect(scroll).toHaveBeenCalledTimes(calls)
    expect(props.autoStickToBottom.current).toBe(false)
    await unmount()
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true })
  }
})

import { act, renderHook } from '@testing-library/react-native'
import { createElement, type PropsWithChildren } from 'react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import type { FlashListRef } from '@shopify/flash-list'
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController'
import type { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager'
import ViewabilityManager from '@shopify/flash-list/dist/recyclerview/viewability/ViewabilityManager'
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import type { Conversation, Message } from '@/types/chatContracts'
import * as serviceTranslations from '@/i18n/service'
import * as visibleText from '@/services/chatInternalOutputGuard'
import { appendConversationAnswerAttempt, projectConversationDisplay, retainConversationMessages, selectConversationAnswerVersion, selectConversationDisplayMessages } from '@/modules/conversations'
import { resolveChatMessageFocus } from './chatMessageFocus'
import { useChatMessageListScrollController } from './chatMessageListScrollState'
import { AUTO_SCROLL_DELAY_MS, CONVERSATION_NAVIGATION_PROGRAMMATIC_LOCK_MS } from './chatWorkspaceConstants'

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

it('reuses historical paragraph counts during streaming and resets them for another conversation', async () => {
  const { props } = fixture()
  const history = { ...props.messages[0], content: 'First\n\nSecond' }
  const streaming = { ...history, id: 'streaming', content: 'Starting', status: 'streaming' as const }
  props.messages = [history, streaming]
  const read = jest.spyOn(visibleText, 'readVisibleChatMessageText')
  const view = await renderHook(useChatMessageListScrollController, { initialProps: props })
  try {
    read.mockClear()
    const nextProps = { ...props, messages: [history, { ...streaming, content: 'First\n\nSecond\n\nThird' }] }
    await view.rerender(nextProps)
    expect(view.result.current.assistantNavigationItems.map(item => item.paragraphCount)).toEqual([2, 3])
    expect(read).not.toHaveBeenCalledWith(history)
    await view.rerender({ ...nextProps, conversationId: 'second' })
    expect(read).toHaveBeenCalledWith(history)
  } finally {
    await view.unmount()
    read.mockRestore()
  }
})

it('refreshes localized paragraph counts on a language event without replacing the messages', async () => {
  const originalLanguage = serviceTranslations.getServiceLanguage()
  const translate = serviceTranslations.st
  const localized = jest.spyOn(serviceTranslations, 'st').mockImplementation((key, values, fallback) => {
    if (key === 'messageBubble.error.timeout') return serviceTranslations.getServiceLanguage() === 'ja' ? 'First\n\nSecond' : 'First'
    if (key === 'messageBubble.errorDescription.timeout') return ''
    return translate(key, values, fallback)
  })
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: {} }, ja: { translation: {} } } })
  const wrapper = ({ children }: PropsWithChildren) => createElement(I18nextProvider, { i18n, children })
  const { props } = fixture()
  props.messages = [{ ...props.messages[0], status: 'error', errorCode: 'timeout' }]
  serviceTranslations.setServiceLanguage('en')
  let view: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useChatMessageListScrollController>, typeof props>>> | undefined
  try {
    view = await renderHook(useChatMessageListScrollController, { initialProps: props, wrapper })
    expect(view.result.current.assistantNavigationItems[0].paragraphCount).toBe(1)
    await act(async () => {
      serviceTranslations.setServiceLanguage('ja')
      await i18n.changeLanguage('ja')
    })
    expect(view.result.current.assistantNavigationItems[0].paragraphCount).toBe(2)
  } finally {
    await view?.unmount()
    localized.mockRestore()
    serviceTranslations.setServiceLanguage(originalLanguage)
  }
})

it.each((['covered', 'conversation', 'single-answer'] as const).flatMap(change =>
  (['focus', 'gesture'] as const).map(owner => ({ change, owner })),
))('releases navigation $owner ownership when $change removes the rail', async ({ change, owner }) => {
  const { props } = fixture()
  props.messages = longFeed(props.messages[0]).slice(0, 3)
  const original = JSON.stringify(props.messages)
  const { result, rerender, unmount } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  try {
    await act(() => {
      result.current.handleAssistantNavigationInteractionStart()
      if (owner === 'focus') {
        result.current.handleAssistantNavigationInteractionEnd()
        result.current.handleAssistantNavigationFocus()
      }
    })
    await advance(2_300)
    expect(result.current.assistantNavigationFloatingVisible).toBe(true)
    const nextProps = change === 'covered' ? { ...props, active: false }
      : change === 'conversation' ? { ...props, conversationId: 'second' }
        : { ...props, messages: props.messages.slice(0, 1) }
    await rerender(nextProps)
    expect(result.current.assistantNavigationFloatingVisible).toBe(false)
    const restoredProps = change === 'conversation' ? nextProps : props
    await rerender(restoredProps)
    await act(() => {
      result.current.handleListScrollBeginDrag()
      result.current.handleListScrollEndDrag()
    })
    await advance(2_200)
    expect(result.current.assistantNavigationFloatingVisible).toBe(false)
    expect(JSON.stringify(props.messages)).toBe(original)
  } finally { await unmount() }
})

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
  // Focusing the composer requests a non-forced alignment, unlike sending.
  await act(() => result.current.scrollToLatestMessage(false, 0, { replacePending: true }))
  await act(() => result.current.handleListLayout(listLayout))
  await advance(1_500)

  // Keep the same 60px within the visible row, with the 80px header offset.
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1_080, animated: false, skipFirstItemOffset: true })
  expect(scroll).toHaveBeenCalledTimes(oldBottomCalls)
})

it.each(['replaced', 'linked', 'running', 'deleted'] as const)(
  'restores only the retained reading row when a retry completes behind another page (%s)', async mode => {
    const { props, scroll, scrollToOffset } = fixture()
    const question: Message = { id: 'question', role: 'user', content: 'Question', timestamp: 0, status: 'done' }
    const original: Message = { id: 'original', role: 'assistant', content: 'Original', timestamp: 1, status: 'done' }
    const retry: Message = { ...original, id: 'retry', content: 'Revised', timestamp: 2, status: 'streaming' }
    let conversation: Conversation = { id: props.conversationId, title: 'Reading', providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: 0, updatedAt: 0, messages: [question, original] }
    conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, retry, original.id) }
    const input = () => {
      const display = projectConversationDisplay(conversation)
      return { ...props, messages: display.messages, groupsBySelectedId: display.groupsBySelectedId,
        allMessages: conversation.messages, focusTarget: mode === 'linked' ? resolveChatMessageFocus(conversation, original.id, display) : undefined }
    }
    const row = mode === 'running' ? 2 : 1
    let rowHeight = 900
    props.listRef.current!.getFirstVisibleIndex = () => row
    props.listRef.current!.getLayout = index => ({ x: 0, y: index * rowHeight, width: 360, height: rowHeight })
    const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: input() })
    await act(() => {
      result.current.handleListLayout(listLayout)
      result.current.handleListContentSizeChange(360, 3_000)
      result.current.handleListLoad()
    })
    await advance()
    await act(() => {
      result.current.handleListScrollBeginDrag()
      result.current.handleListScroll(scrollEvent(row * rowHeight + 80 + 140, 3_000))
      result.current.handleListScrollEndDrag()
    })
    await rerender({ ...input(), active: false })
    scroll.mockClear()
    scrollToOffset.mockClear()
    rowHeight = 1_200
    conversation = { ...conversation, messages: conversation.messages.map(item => item.id === retry.id ? { ...item, status: 'done' } : item) }
    if (mode === 'deleted') {
      conversation = { ...conversation, ...retainConversationMessages(conversation, conversation.messages.filter(item => item.id !== original.id)) }
    }
    const restored = input()
    expect(restored.messages.map(message => message.id)).toEqual([question.id, retry.id])
    await rerender({ ...restored, active: false })
    await advance()
    expect(scrollToOffset).not.toHaveBeenCalled()
    await rerender(restored)
    await advance()
    // A new answer starts below the header. Keep the exact 140px only for the same text.
    if (mode === 'deleted') expect(scrollToOffset).not.toHaveBeenCalled()
    else expect(scrollToOffset).toHaveBeenLastCalledWith({
      offset: mode === 'replaced' ? 1_200 : 1_420, animated: false, skipFirstItemOffset: true,
    })
    expect(scroll).not.toHaveBeenCalled()
    expect(conversation.answerVersionSelections).toBeUndefined()
  },
)

it.each(['reading position', 'linked message', 'older reply'] as const)(
  'keeps following a sent message when a pending %s is measured late', async pending => {
    const { props, scroll, scrollToOffset } = fixture()
    props.messages = longFeed(props.messages[0])
    let measured = pending === 'reading position'
    props.listRef.current!.getFirstVisibleIndex = () => 6
    props.listRef.current!.getLayout = () => measured ? { x: 0, y: 720, width: 360, height: 200 } : undefined
    if (pending === 'linked message') props.focusTarget = { key: 'linked', index: 6 }
    const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
    let height = 8_080
    scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(height - viewportHeight, height)))
    await act(() => {
      result.current.handleListLayout(listLayout)
      result.current.handleListContentSizeChange(360, height)
      result.current.handleListLoad()
      if (pending === 'older reply') result.current.scrollToAssistantNavigationItem(result.current.assistantNavigationItems[6])
      if (pending === 'reading position') {
        result.current.handleListScrollBeginDrag()
        result.current.handleListScroll(scrollEvent(860, height))
        result.current.handleListScrollEndDrag()
      }
    })
    if (pending === 'reading position') {
      await rerender({ ...props, active: false })
      measured = false
      await rerender(props)
    }
    await advance(120)
    scroll.mockClear()
    await act(() => result.current.scrollToLatestMessage(false, 0, { force: true, replacePending: true }))
    expect(scroll).toHaveBeenCalledWith({ animated: false })
    await advance(380)
    measured = true
    await advance()
    expect(scrollToOffset).not.toHaveBeenCalled()
    height += 100
    await act(() => result.current.handleListContentSizeChange(360, height))
    await advance()
    expect(props.lastScrollOffset.current).toBe(height - viewportHeight)
  },
)

it('forgets the old reading position when leaving before the send scroll is reported', async () => {
  const { props, scroll, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLoad()
    result.current.handleListScrollBeginDrag()
    result.current.handleListScroll(scrollEvent(160, 1_200))
    result.current.handleListScrollEndDrag()
  })
  await act(() => result.current.scrollToLatestMessage(false, 0, { force: true, replacePending: true }))
  await rerender({ ...props, active: false })
  scroll.mockClear()
  await rerender(props)
  await advance()
  expect(scrollToOffset).not.toHaveBeenCalled()
  expect(scroll).toHaveBeenCalledWith({ animated: false })
})

it('does not let the initial bottom correction override an early jump to an older reply', async () => {
  const { props, scroll, scrollToOffset, scrollToIndex } = fixture()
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
  expect(scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false, skipFirstItemOffset: true })
  expect(scrollToIndex).not.toHaveBeenCalled()
  await act(() => result.current.handleListContentSizeChange(360, 8_300))
  await advance(1_500)

  expect(scroll).toHaveBeenCalledTimes(calls)
  expect(props.autoStickToBottom.current).toBe(false)
})

it.each(['finish', 'drag', 'cover', 'unmount'] as const)('owns an older-answer jump through actual FlashList layout steps (%s)', async action => {
  const { props } = fixture()
  props.messages = longFeed(props.messages[0])
  const scrollTo = jest.fn()
  const native = { current: { scrollTo } } as unknown as Parameters<typeof useRecyclerViewController<Message>>[2]
  const anchor = { current: null } as unknown as Parameters<typeof useRecyclerViewController<Message>>[3]
  // Synthetic measurements; the installed FlashList owns the real async scroll loop.
  const layout = (index: number) => ({ x: 0, y: index * 100, width: 360, height: 100 })
  const manager = {
    props: { data: props.messages }, firstItemOffset: 80,
    getDataLength: () => props.messages.length,
    getWindowSize: () => ({ width: 360, height: viewportHeight }),
    getLayout: layout, tryGetLayout: layout,
    getAbsoluteLastScrollOffset: () => 4_000,
    getMaxScrollOffset: () => 8_080 - viewportHeight,
    getIsFirstLayoutComplete: () => true,
    hasStableDataKeys: () => false,
    computeVisibleIndices: () => ({ startIndex: 40, endIndex: 46 }),
    setOffsetProjectionEnabled: jest.fn(), setScrollDirection: jest.fn(),
    updateScrollOffset: jest.fn((offset: number) => offset),
  } as unknown as Parameters<typeof useRecyclerViewController<Message>>[0]
  const view = await renderHook((input: typeof props) => {
    const flashList = useRecyclerViewController<Message>(manager, input.listRef, native, anchor)
    return { flashList, controller: useChatMessageListScrollController(input) }
  }, { initialProps: props })
  try {
    await act(() => {
      view.result.current.controller.handleListLayout(listLayout)
      view.result.current.controller.handleListContentSizeChange(360, 8_080)
      view.result.current.controller.handleListScrollBeginDrag()
      view.result.current.controller.handleListScroll(scrollEvent(4_000, 8_080))
      view.result.current.controller.handleListLoad()
    })
    const item = view.result.current.controller.assistantNavigationItems[12]
    await act(() => view.result.current.controller.scrollToAssistantNavigationItem(item, { animated: false }))
    if (action === 'drag') await act(view.result.current.controller.handleListScrollBeginDrag)
    if (action === 'cover') await view.rerender({ ...props, active: false })
    if (action === 'unmount') await view.unmount()
    const calls = scrollTo.mock.calls.length
    // FlashList normally releases these callbacks on its following layouts.
    for (let step = 0; step < 6; step++) await act(view.result.current.flashList.applyOffsetCorrection)
    await advance()
    if (action === 'finish') {
      expect(scrollTo).toHaveBeenLastCalledWith({ x: 0, y: 1_200, animated: false })
    } else {
      expect(scrollTo).toHaveBeenCalledTimes(calls)
    }
  } finally { if (action !== 'unmount') await view.unmount() }
})

it('waits for an older answer measurement and follows row and header changes until settled', async () => {
  const { props, scrollToOffset } = fixture()
  props.messages = longFeed(props.messages[0])
  let rowY: number | undefined
  props.listRef.current!.getLayout = () => rowY === undefined ? undefined : { x: 0, y: rowY, width: 360, height: 100 }
  const view = await renderHook(useChatMessageListScrollController, { initialProps: props })
  try {
    await act(() => view.result.current.scrollToAssistantNavigationItem(view.result.current.assistantNavigationItems[12]))
    expect(scrollToOffset).not.toHaveBeenCalled()
    rowY = 1_200
    await advance(80)
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1_200, animated: true, skipFirstItemOffset: true })
    rowY = 1_400
    await advance(80)
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1_400, animated: false, skipFirstItemOffset: true })
    await view.rerender({ ...props, messageListTopInset: 104 })
    await advance(80)
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1_376, animated: false, skipFirstItemOffset: true })
    await advance(200)
    const settledCalls = scrollToOffset.mock.calls.length
    rowY = 1_600
    await advance()
    expect(scrollToOffset).toHaveBeenCalledTimes(settledCalls)
  } finally { await view.unmount() }
})

it.each(['touch', 'conversation change', 'target deletion'] as const)('cancels older-answer corrections after %s', async action => {
  const { props, scrollToOffset } = fixture()
  props.messages = longFeed(props.messages[0])
  let rowY = 1_200
  props.listRef.current!.getLayout = () => ({ x: 0, y: rowY, width: 360, height: 100 })
  const view = await renderHook(useChatMessageListScrollController, { initialProps: props })
  try {
    const item = view.result.current.assistantNavigationItems[12]
    await act(() => view.result.current.scrollToAssistantNavigationItem(item, { animated: false }))
    expect(scrollToOffset).toHaveBeenCalledTimes(1)
    if (action === 'touch') await act(view.result.current.handleListTouchStart)
    if (action === 'conversation change') await view.rerender({ ...props, conversationId: 'second' })
    if (action === 'target deletion') await view.rerender({ ...props, messages: props.messages.filter(message => message.id !== item.messageId) })
    rowY = 1_600
    await advance()
    expect(scrollToOffset).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('replaces an older jump by message identity and lets an explicit latest action cancel the replacement', async () => {
  const { props, scrollToOffset, scroll } = fixture()
  props.messages = longFeed(props.messages[0])
  props.listRef.current!.getLayout = index => ({ x: 0, y: index * 100, width: 360, height: 100 })
  const view = await renderHook(useChatMessageListScrollController, { initialProps: props })
  try {
    await act(() => view.result.current.scrollToAssistantNavigationItem(view.result.current.assistantNavigationItems[12], { animated: false }))
    await act(() => view.result.current.scrollToAssistantNavigationItem(view.result.current.assistantNavigationItems[24], { animated: false }))
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 2_400, animated: false, skipFirstItemOffset: true })
    // An earlier row disappears; the selected message now has a different index.
    await view.rerender({ ...props, messages: props.messages.slice(1) })
    await advance(80)
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 2_300, animated: false, skipFirstItemOffset: true })
    const calls = scrollToOffset.mock.calls.length
    await act(view.result.current.scrollToMessageListBottom)
    await advance()
    expect(scrollToOffset).toHaveBeenCalledTimes(calls)
    expect(scroll).toHaveBeenCalledWith({ animated: true })
  } finally { await view.unmount() }
})

it.each(['unmeasured', 'unstable'] as const)('bounds older-answer corrections for an %s layout', async state => {
  const { props, scrollToOffset } = fixture()
  props.messages = longFeed(props.messages[0])
  let rowY = 1_200
  const layout = jest.fn(() => state === 'unmeasured' ? undefined : { x: 0, y: rowY += 100, width: 360, height: 100 })
  props.listRef.current!.getLayout = layout
  const view = await renderHook(useChatMessageListScrollController, { initialProps: props })
  try {
    await act(() => view.result.current.scrollToAssistantNavigationItem(view.result.current.assistantNavigationItems[12], { animated: false }))
    await advance()
    expect(layout).toHaveBeenCalledTimes(10)
    expect(scrollToOffset).toHaveBeenCalledTimes(state === 'unmeasured' ? 0 : 10)
    await advance()
    expect(layout).toHaveBeenCalledTimes(10)
  } finally { await view.unmount() }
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

it.each(['unread', 'read', 'tail'] as const)('keeps only surviving unread messages after removing the %s records', async removed => {
  const { props, scroll, scrollToOffset } = fixture()
  const initial = ['question', 'read-answer'].map((id, index): Message => ({
    id, role: index === 0 ? 'user' : 'assistant', content: id, timestamp: index, status: 'done',
  }))
  const incoming = ['new|answer', 'next-answer'].map((id, index): Message => ({
    id, role: 'assistant', content: id, timestamp: index + 2, status: 'done',
  }))
  let conversation: Conversation = { id: props.conversationId, title: 'Synthetic unread test', providerId: 'unused', model: 'unused',
    systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: 0, updatedAt: 0, messages: initial }
  const original = JSON.stringify([initial, incoming])
  const input = () => ({ ...props, messages: selectConversationDisplayMessages(conversation), allMessages: conversation.messages })
  const view = await renderHook(useChatMessageListScrollController, { initialProps: input() })
  try {
    await advance()
    await act(view.result.current.handleListScrollBeginDrag)
    await act(() => view.result.current.handleListScroll(scrollEvent(80, 1_200)))
    expect(view.result.current.messageListAwayFromBottom).toBe(true)
    conversation = { ...conversation, messages: [...initial, ...incoming] }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(2)
    const omitted = new Set(removed === 'unread' ? [incoming[0].id] : removed === 'read' ? [initial[1].id] : incoming.map(item => item.id))
    conversation = { ...conversation, ...retainConversationMessages(conversation, conversation.messages.filter(item => !omitted.has(item.id))) }
    await view.rerender(input())
    const expected = removed === 'unread' ? 1 : removed === 'read' ? 2 : 0
    expect(view.result.current.unreadMessageCount).toBe(expected)
    expect(view.result.current.messageListAwayFromBottom).toBe(true)
    const scrollCalls = scroll.mock.calls.length, offsetCalls = scrollToOffset.mock.calls.length
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(expected)
    expect(scroll).toHaveBeenCalledTimes(scrollCalls)
    expect(scrollToOffset).toHaveBeenCalledTimes(offsetCalls)
    expect(JSON.stringify([initial, incoming])).toBe(original)
    await act(view.result.current.scrollToMessageListBottom)
    expect(view.result.current.unreadMessageCount).toBe(0)
    const another: Message = { ...incoming[0], id: 'after-clear' }
    conversation = { ...conversation, messages: [...conversation.messages, another] }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(1)
  } finally { await view.unmount() }
})

it.each(['browse old version', 'delete hidden new version', 'delete original version'] as const)('keeps unread arrivals accurate after a regenerated answer completes: %s', async action => {
  const { props } = fixture()
  const question: Message = { id: 'question', role: 'user', content: 'Question', timestamp: 0, status: 'done' }
  const original: Message = { id: 'original|answer', role: 'assistant', content: 'Original answer', timestamp: 1, status: 'done' }
  const attempt: Message = { id: 'new-answer', role: 'assistant', content: 'New answer', timestamp: 2, status: 'streaming' }
  let conversation: Conversation = { id: props.conversationId, title: 'Synthetic versions test', providerId: 'unused', model: 'unused',
    systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: 0, updatedAt: 0, messages: [question, original] }
  const source = JSON.stringify([question, original, attempt])
  const input = () => ({ ...props, messages: selectConversationDisplayMessages(conversation), allMessages: conversation.messages })
  const view = await renderHook(useChatMessageListScrollController, { initialProps: input() })
  try {
    await advance()
    await act(view.result.current.handleListScrollBeginDrag)
    await act(() => view.result.current.handleListScroll(scrollEvent(80, 1_200)))
    conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, attempt, original.id) }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(1)
    conversation = { ...conversation, messages: conversation.messages.map(item => item.id === attempt.id ? { ...item, status: 'done' } : item) }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(1)
    if (action !== 'delete original version') {
      conversation = selectConversationAnswerVersion(conversation, original.id)
      await view.rerender(input())
      expect(view.result.current.unreadMessageCount).toBe(1)
    }
    if (action !== 'browse old version') {
      const removed = action === 'delete hidden new version' ? attempt.id : original.id
      conversation = { ...conversation, ...retainConversationMessages(conversation, conversation.messages.filter(item => item.id !== removed)) }
      await view.rerender(input())
    }
    expect(view.result.current.unreadMessageCount).toBe(action === 'delete hidden new version' ? 0 : 1)
    expect(JSON.stringify([question, original, attempt])).toBe(source)
  } finally { await view.unmount() }
})

it.each(['latest action', 'reaching bottom', 'conversation change'] as const)('does not revive cleared arrivals when the root answer is deleted (%s)', async clearedBy => {
  const { props } = fixture()
  const question: Message = { id: 'question', role: 'user', content: 'Question', timestamp: 0, status: 'done' }
  const original: Message = { id: 'original', role: 'assistant', content: 'Original answer', timestamp: 1, status: 'done' }
  const attempt: Message = { id: 'attempt', role: 'assistant', content: 'New answer', timestamp: 2, status: 'streaming' }
  let conversation: Conversation = { id: props.conversationId, title: 'Synthetic read versions', providerId: 'unused', model: 'unused',
    systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: 0, updatedAt: 0, messages: [question, original] }
  const source = JSON.stringify([question, original, attempt])
  const input = () => ({ ...props, conversationId: conversation.id, messages: selectConversationDisplayMessages(conversation), allMessages: conversation.messages })
  const view = await renderHook(useChatMessageListScrollController, { initialProps: input() })
  try {
    await advance()
    await act(view.result.current.handleListScrollBeginDrag)
    await act(() => view.result.current.handleListScroll(scrollEvent(80, 1_200)))
    conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, attempt, original.id) }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(1)
    conversation = { ...conversation, messages: conversation.messages.map(item => item.id === attempt.id ? { ...item, status: 'done' } : item) }
    await view.rerender(input())
    if (clearedBy === 'latest action') await act(view.result.current.scrollToMessageListBottom)
    if (clearedBy === 'reaching bottom') await act(() => view.result.current.handleListScroll(scrollEvent(1_200 - viewportHeight, 1_200)))
    if (clearedBy === 'conversation change') {
      conversation = { ...conversation, id: 'second' }
      await view.rerender(input())
    }
    expect(view.result.current.unreadMessageCount).toBe(0)
    await act(view.result.current.handleListScrollBeginDrag)
    await act(() => view.result.current.handleListScroll(scrollEvent(80, 1_200)))
    conversation = { ...conversation, ...retainConversationMessages(conversation, conversation.messages.filter(item => item.id !== original.id)) }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(0)
    expect(props.lastScrollOffset.current).toBe(80)
    const next: Message = { ...attempt, id: 'after-clear' }
    conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, next, attempt.id) }
    await view.rerender(input())
    expect(view.result.current.unreadMessageCount).toBe(1)
    expect(JSON.stringify([question, original, attempt])).toBe(source)
  } finally { await view.unmount() }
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

it('ignores a retained Web list viewability report while covered and accepts reports after reveal', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const { props } = fixture()
  props.messages = longFeed(props.messages[0]).slice(0, 3)
  const { result, rerender, unmount } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  let listProps = {
    data: props.messages,
    keyExtractor: (message: Message) => message.id,
    viewabilityConfig: result.current.messageListViewabilityConfig,
    onViewableItemsChanged: result.current.handleMessageViewableItemsChanged,
  }
  const viewability = new ViewabilityManager<Message>({
    get props() { return listProps },
    firstItemOffset: 0,
    getWindowSize: () => ({ width: 360, height: viewportHeight }),
    getAbsoluteLastScrollOffset: () => 0,
    getLayout: (index: number) => ({ x: 0, y: index * 120, width: 360, height: 120 }),
  } as unknown as RecyclerViewManager<Message>)
  try {
    expect(result.current.activeAssistantNavigationIndex).toBe(2)
    viewability.onVisibleIndicesChanged([0])
    // RetainedWebContent suspends this list, so it keeps the old props while
    // the controller outside its Suspense boundary receives active=false.
    await rerender({ ...props, active: false })
    await advance(result.current.messageListViewabilityConfig.minimumViewTime)
    expect(result.current.activeAssistantNavigationIndex).toBe(2)

    await rerender(props)
    listProps = { ...listProps, onViewableItemsChanged: result.current.handleMessageViewableItemsChanged }
    viewability.onVisibleIndicesChanged([1])
    await advance(result.current.messageListViewabilityConfig.minimumViewTime)
    expect(result.current.activeAssistantNavigationIndex).toBe(1)
  } finally {
    viewability.dispose()
    await unmount()
    platform.restore()
  }
})

it.each([-3_600_000, 3_600_000])('tracks the visible reply after the navigation lock despite a %i ms clock change', async shift => {
  const { props } = fixture()
  props.messages = longFeed(props.messages[0]).slice(0, 3)
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  const item = props.messages[0]
  const reportFirst = () => result.current.handleMessageViewableItemsChanged({
    viewableItems: [{ item, key: item.id, index: 0, isViewable: true, timestamp: Date.now() }],
  })
  await act(() => result.current.scrollToAssistantNavigationItem(result.current.assistantNavigationItems[1], { animated: false }))
  jest.setSystemTime(Date.now() + shift)
  await advance(CONVERSATION_NAVIGATION_PROGRAMMATIC_LOCK_MS - 1)
  await act(reportFirst)
  expect(result.current.activeAssistantNavigationIndex).toBe(1)
  await advance(1)
  await act(reportFirst)
  expect(result.current.activeAssistantNavigationIndex).toBe(0)
})

it('keeps following a growing reply after the clock moves back', async () => {
  const { props, scroll } = fixture()
  const { result } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListLayout(listLayout)
    result.current.handleListContentSizeChange(360, 1_200)
    result.current.handleListLoad()
    result.current.handleListScroll(scrollEvent(560, 1_200))
  })
  await advance()
  scroll.mockClear()
  jest.setSystemTime(Date.now() - 3_600_000)
  await act(() => result.current.handleListContentSizeChange(360, 1_640))
  await advance(AUTO_SCROLL_DELAY_MS)
  expect(scroll).toHaveBeenCalledWith({ animated: false })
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
  { platform: 'ios', phase: 'drag', distance: 0 },
  { platform: 'android', phase: 'momentum', distance: 0 },
  { platform: 'android', phase: 'drag', distance: 160 },
])('preserves follow intent when covered mid-$phase on $platform ($distance from bottom)', async ({ platform, phase, distance }) => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { value: platform, configurable: true })
  try {
    const { props, scroll } = fixture()
    const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
    let height = 1_200
    const offset = height - viewportHeight - distance
    scroll.mockImplementation(() => result.current.handleListScroll(scrollEvent(height - viewportHeight, height)))
    await act(() => {
      result.current.handleListLayout(listLayout)
      result.current.handleListContentSizeChange(360, height)
      result.current.handleListLoad()
    })
    await advance()
    scroll.mockClear()
    await act(() => {
      result.current.handleListScrollBeginDrag()
      if (phase === 'momentum') {
        result.current.handleListScrollEndDrag()
        result.current.handleListMomentumScrollBegin()
      }
      result.current.handleListScroll(scrollEvent(offset, height))
    })
    // The native view disappears without a final drag or momentum event.
    await rerender({ ...props, active: false })
    await rerender(props)
    await advance()
    height += 48
    await act(() => result.current.handleListContentSizeChange(360, height))
    await advance()
    expect(props.lastScrollOffset.current).toBe(distance ? offset : height - viewportHeight)
    if (distance) expect(scroll).not.toHaveBeenCalled()
    expect(props.setPagerGestureLocked).toHaveBeenLastCalledWith(false)
  } finally {
    Object.defineProperty(Platform, 'OS', { value: original, configurable: true })
  }
})

it.each(['covered', 'replaced'])('ignores late native gesture callbacks from a %s conversation', async change => {
  const { props } = fixture()
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  const previous = result.current
  await rerender(change === 'covered' ? { ...props, active: false } : { ...props, conversationId: 'second' })
  const lockCalls = (props.setPagerGestureLocked as jest.Mock).mock.calls.length
  await act(() => {
    previous.handleListTouchStart()
    previous.handleListScrollBeginDrag()
    previous.handleListScrollEndDrag()
    previous.handleListMomentumScrollBegin()
    previous.handleListMomentumScrollEnd()
    previous.handleListTouchEnd()
  })
  await advance()
  expect(props.setPagerGestureLocked).toHaveBeenCalledTimes(lockCalls)
  expect(props.autoStickToBottom.current).toBe(true)
})

it('cancels a pending native drag release without unlocking the overlay', async () => {
  const { props } = fixture()
  const setLocked = jest.fn()
  props.setPagerGestureLocked = setLocked
  const { result, rerender } = await renderHook(useChatMessageListScrollController, { initialProps: props })
  await act(() => {
    result.current.handleListScrollBeginDrag()
    result.current.handleListScrollEndDrag()
  })
  setLocked.mockClear()
  await rerender({ ...props, active: false, pagerGesturePersistentlyLocked: true })
  await rerender(props)
  await advance()
  expect(setLocked).not.toHaveBeenCalled()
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

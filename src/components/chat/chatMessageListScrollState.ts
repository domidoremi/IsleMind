import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { Keyboard, Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import type { FlashListRef, ViewToken } from '@shopify/flash-list'

import type { Message } from '@/types/chatContracts'
import type { ChatMessageScrollTarget } from './chatMessageFocus'
import { useChatMessageFocusScroll } from './useChatMessageFocusScroll'
import { useChatReadingPosition } from './useChatReadingPosition'
import { useChatListBottomScroll } from './useChatListBottomScroll'
import { useChatWebScrollIntent } from './useChatWebScrollIntent'

import {
  AUTO_SCROLL_DELAY_MS,
  CONVERSATION_NAVIGATION_IDLE_HIDE_DELAY_MS,
  CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS,
  CONVERSATION_NAVIGATION_PROGRAMMATIC_LOCK_MS,
  MESSAGE_LIST_MOMENTUM_ELIGIBILITY_MS,
  MESSAGE_LIST_TOUCH_PAGER_GESTURE_RELEASE_DELAY_MS,
  USER_SCROLL_PAUSE_THRESHOLD,
} from './chatWorkspaceConstants'
import {
  buildAssistantNavigationItems,
  messageObservationKey,
  buildMessageScrollViewport,
  createEmptyMessageScrollViewport,
  shouldReplaceMessageScrollViewport,
  type AssistantNavigationItem,
  type AssistantNavigationScrollOptions,
  type MessageScrollViewport,
} from './messageListNavigation'

const CHAT_CHROME_COLLAPSE_SCROLL_DISTANCE = 44
const CHAT_CHROME_RESTORE_SCROLL_DISTANCE = 16
const CHAT_CHROME_TOP_RESTORE_OFFSET = 10
const CHAT_CHROME_SCROLL_DELTA_FLOOR = 1

type ChatChromeScrollDirection = -1 | 0 | 1

export function useChatMessageListScrollController({
  active = true,
  focusTarget,
  activeActionMessageId,
  autoStickToBottom,
  chromeCollapsed,
  collapseChrome,
  restoreChrome,
  conversationId,
  lastScrollOffset,
  listRef,
  messageListBottomPadding,
  messageListTopInset,
  messages,
  allMessages = messages,
  onCloseOverlays,
  pagerGesturePersistentlyLocked,
  setActiveActionMessageId,
  setPagerGestureLocked,
}: {
  active?: boolean
  focusTarget?: ChatMessageScrollTarget
  activeActionMessageId: string | null
  autoStickToBottom: MutableRefObject<boolean>
  chromeCollapsed: boolean
  collapseChrome: () => void
  restoreChrome: () => void
  conversationId: string
  lastScrollOffset: MutableRefObject<number>
  listRef: RefObject<FlashListRef<Message> | null>
  messageListBottomPadding: number
  messageListTopInset: number
  messages: Message[]
  allMessages?: readonly Message[]
  onCloseOverlays: () => void
  pagerGesturePersistentlyLocked: boolean
  setActiveActionMessageId: Dispatch<SetStateAction<string | null>>
  setPagerGestureLocked?: (locked: boolean) => void
}) {
  const scrollOwnerRef = useRef({ active, conversationId })
  scrollOwnerRef.current = { active, conversationId }
  const canScroll = useCallback(() => scrollOwnerRef.current.active && scrollOwnerRef.current.conversationId === conversationId, [conversationId])
  const loadedConversation = useRef<string | undefined>(undefined)
  const isListLoaded = useCallback(() => loadedConversation.current === conversationId, [conversationId])
  const [messageScrollViewport, setMessageScrollViewport] = useState<MessageScrollViewport>(() => createEmptyMessageScrollViewport())
  const messageScrollViewportRef = useRef<MessageScrollViewport>(messageScrollViewport)
  const bottomScroll = useChatListBottomScroll({ active, conversationId, listRef, viewportRef: messageScrollViewportRef })
  const [unreadMessageCount, setUnreadMessageCount] = useState(0)
  const unreadMessageIdsRef = useRef(new Set<string>())
  const observedMessagesRef = useRef({
    ids: new Set(allMessages.map((message) => message.id)),
    keys: new Set(messages.map(messageObservationKey)),
  })
  const userScrollInteractionActive = useRef(false)
  const assistantNavigationItems = useMemo(() => buildAssistantNavigationItems(messages), [messages])
  const assistantNavigationVisible = assistantNavigationItems.length > 1
  const assistantNavigationSignature = assistantNavigationItems.map((item) => item.messageId).join('|')
  const messageIdentitySignature = JSON.stringify([
    messages.map((message) => [message.id, messageObservationKey(message)]),
    allMessages.map((message) => message.id),
  ])
  const latestAssistantNavigationId = assistantNavigationItems.at(-1)?.messageId ?? null
  const [activeAssistantNavigationId, setActiveAssistantNavigationId] = useState<string | null>(latestAssistantNavigationId)
  const [assistantNavigationFloatingVisible, setAssistantNavigationFloatingVisible] = useState(false)
  const [assistantNavigationJumping, setAssistantNavigationJumping] = useState(false)
  const activeAssistantNavigationItem = assistantNavigationItems.find((item) => item.messageId === activeAssistantNavigationId) ?? assistantNavigationItems.at(-1)
  const activeAssistantNavigationIndex = activeAssistantNavigationItem
    ? assistantNavigationItems.findIndex((item) => item.messageId === activeAssistantNavigationItem.messageId)
    : -1
  const messageListMaintainVisibleContentPosition = useMemo(
    () => ({
      disabled: true,
    }),
    []
  )
  const messageListViewabilityConfig = useMemo(() => ({ viewAreaCoveragePercentThreshold: 18, minimumViewTime: 80 }), [])
  const assistantNavigationHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const assistantNavigationJumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const assistantNavigationGestureActive = useRef(false)
  const assistantNavigationFocused = useRef(false)
  const assistantNavigationProgrammaticLockUntil = useRef(0)
  const layoutScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestMessageScrollTimers = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const assistantNavigationScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const assistantNavigationScroll = useRef<{
    messageId: string
    list: FlashListRef<Message>
    animated: boolean
    attempts: number
    stable: number
    lastOffset?: number
  } | null>(null)
  const assistantNavigationScrollInput = useRef({ messages, messageListTopInset })
  assistantNavigationScrollInput.current = { messages, messageListTopInset }
  const userDragMomentumEligible = useRef(false)
  const userDragMomentumEligibilityTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const androidGestureLayoutChanged = useRef(false)
  const pagerGestureScrollReleaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistentPagerGestureLockRef = useRef(false)
  const lastLayoutScrollAt = useRef(-Infinity)
  const chromeScrollAccumulator = useRef<{ direction: ChatChromeScrollDirection; distance: number }>({
    direction: 0,
    distance: 0,
  })

  const clearLatestMessageScrollTimers = useCallback(() => {
    for (const timer of latestMessageScrollTimers.current) clearTimeout(timer)
    latestMessageScrollTimers.current.clear()
  }, [])

  const clearLayoutScrollTimer = useCallback(() => {
    if (!layoutScrollTimer.current) return
    clearTimeout(layoutScrollTimer.current)
    layoutScrollTimer.current = null
  }, [])

  const clearAssistantNavigationScroll = useCallback(() => {
    if (assistantNavigationScrollTimer.current) clearTimeout(assistantNavigationScrollTimer.current)
    assistantNavigationScrollTimer.current = null
    assistantNavigationScroll.current = null
  }, [])

  const attemptAssistantNavigationScroll = useCallback(function attempt() {
    const request = assistantNavigationScroll.current
    const list = listRef.current
    if (!request || !canScroll() || !list || request.list !== list) {
      clearAssistantNavigationScroll()
      return
    }
    const input = assistantNavigationScrollInput.current
    const index = input.messages.findIndex((message) => message.id === request.messageId)
    if (index < 0) {
      clearAssistantNavigationScroll()
      return
    }
    request.attempts += 1
    const layout = list.getLayout(index)
    if (layout) {
      const offset = Math.max(0, layout.y + list.getFirstItemOffset() - Math.max(8, input.messageListTopInset))
      const unchanged = request.lastOffset !== undefined && Math.abs(offset - request.lastOffset) < 1
      request.stable = unchanged ? request.stable + 1 : 0
      if (!unchanged) {
        list.scrollToOffset({ offset, animated: request.lastOffset === undefined && request.animated, skipFirstItemOffset: true })
      }
      request.lastOffset = offset
    }
    if (request.stable >= 2 || request.attempts >= 10) {
      clearAssistantNavigationScroll()
      return
    }
    assistantNavigationScrollTimer.current = setTimeout(() => {
      assistantNavigationScrollTimer.current = null
      attempt()
    }, 80)
  }, [canScroll, clearAssistantNavigationScroll, listRef])

  const resetChromeScrollAccumulator = useCallback(() => {
    chromeScrollAccumulator.current.direction = 0
    chromeScrollAccumulator.current.distance = 0
  }, [])

  const clearAssistantNavigationHideTimer = useCallback(() => {
    if (!assistantNavigationHideTimer.current) return
    clearTimeout(assistantNavigationHideTimer.current)
    assistantNavigationHideTimer.current = null
  }, [])

  const clearAssistantNavigationJumpTimer = useCallback(() => {
    if (!assistantNavigationJumpTimer.current) return
    clearTimeout(assistantNavigationJumpTimer.current)
    assistantNavigationJumpTimer.current = null
  }, [])

  const markAssistantNavigationJumping = useCallback((durationMs: number) => {
    clearAssistantNavigationJumpTimer()
    setAssistantNavigationJumping(true)
    assistantNavigationJumpTimer.current = setTimeout(() => {
      assistantNavigationJumpTimer.current = null
      setAssistantNavigationJumping(false)
    }, Math.max(120, durationMs))
  }, [clearAssistantNavigationJumpTimer])

  const revealAssistantNavigation = useCallback((delayMs = CONVERSATION_NAVIGATION_IDLE_HIDE_DELAY_MS) => {
    if (!assistantNavigationVisible) return
    clearAssistantNavigationHideTimer()
    setAssistantNavigationFloatingVisible(true)
    if (assistantNavigationFocused.current || assistantNavigationGestureActive.current) return
    assistantNavigationHideTimer.current = setTimeout(() => {
      setAssistantNavigationFloatingVisible(false)
      assistantNavigationHideTimer.current = null
    }, delayMs)
  }, [assistantNavigationVisible, clearAssistantNavigationHideTimer])


  useEffect(() => {
    const observed = observedMessagesRef.current
    const retainedIds = new Set(allMessages.map((message) => message.id))
    const unread = unreadMessageIdsRef.current
    observedMessagesRef.current = { ids: retainedIds, keys: new Set(messages.map(messageObservationKey)) }
    if (!messages.length || !messageScrollViewportRef.current.awayFromBottom) {
      unread.clear()
      setUnreadMessageCount(0)
      return
    }
    // Browsing an older version hides an arrival without deleting it.
    for (const id of unread) {
      if (!retainedIds.has(id)) unread.delete(id)
    }
    for (const message of messages) {
      if (!observed.ids.has(message.id) && !observed.keys.has(messageObservationKey(message))) unread.add(message.id)
    }
    setUnreadMessageCount(unread.size)
  }, [conversationId, messageIdentitySignature])

  useEffect(() => () => clearAssistantNavigationHideTimer(), [clearAssistantNavigationHideTimer])

  useEffect(() => () => clearAssistantNavigationJumpTimer(), [clearAssistantNavigationJumpTimer])

  useEffect(() => {
    if (assistantNavigationVisible) return
    assistantNavigationFocused.current = false
    assistantNavigationGestureActive.current = false
    clearAssistantNavigationHideTimer()
    setAssistantNavigationFloatingVisible(false)
  }, [assistantNavigationVisible, clearAssistantNavigationHideTimer])

  useEffect(() => {
    setActiveAssistantNavigationId((current) => {
      if (autoStickToBottom.current && latestAssistantNavigationId) return latestAssistantNavigationId
      if (current && assistantNavigationItems.some((item) => item.messageId === current)) return current
      return latestAssistantNavigationId
    })
  }, [assistantNavigationItems, assistantNavigationSignature, autoStickToBottom, conversationId, latestAssistantNavigationId])

  useEffect(() => {
    persistentPagerGestureLockRef.current = pagerGesturePersistentlyLocked
  }, [pagerGesturePersistentlyLocked])

  const clearPagerGestureScrollReleaseTimer = useCallback(() => {
    if (!pagerGestureScrollReleaseTimer.current) return
    clearTimeout(pagerGestureScrollReleaseTimer.current)
    pagerGestureScrollReleaseTimer.current = null
  }, [])

  const lockPagerGestureForMessageScroll = useCallback(() => {
    clearPagerGestureScrollReleaseTimer()
    setPagerGestureLocked?.(true)
  }, [clearPagerGestureScrollReleaseTimer, setPagerGestureLocked])

  const releasePagerGestureAfterMessageScroll = useCallback((delayMs = 0) => {
    clearPagerGestureScrollReleaseTimer()
    const release = () => {
      pagerGestureScrollReleaseTimer.current = null
      if (!persistentPagerGestureLockRef.current) setPagerGestureLocked?.(false)
    }
    if (delayMs <= 0) {
      release()
      return
    }
    pagerGestureScrollReleaseTimer.current = setTimeout(release, delayMs)
  }, [clearPagerGestureScrollReleaseTimer, setPagerGestureLocked])

  const commitMessageScrollViewport = useCallback((nextViewport: MessageScrollViewport) => {
    const previous = messageScrollViewportRef.current
    if (Platform.OS === 'android' && canScroll() &&
        (userScrollInteractionActive.current || userDragMomentumEligible.current) &&
        (Math.abs(nextViewport.contentHeight - previous.contentHeight) >= 1 ||
          Math.abs(nextViewport.viewportHeight - previous.viewportHeight) >= 1)) {
      androidGestureLayoutChanged.current = true
    }
    messageScrollViewportRef.current = nextViewport
    setMessageScrollViewport((current) => {
      if (!shouldReplaceMessageScrollViewport(current, nextViewport)) return current
      return nextViewport
    })
  }, [canScroll])

  const clearPendingMessageScrolls = useCallback(() => {
    clearLatestMessageScrollTimers()
    clearLayoutScrollTimer()
    clearAssistantNavigationScroll()
    bottomScroll.cancel()
  }, [clearLatestMessageScrollTimers, clearLayoutScrollTimer, clearAssistantNavigationScroll, bottomScroll.cancel])

  useLayoutEffect(() => {
    loadedConversation.current = undefined
    assistantNavigationFocused.current = false
    assistantNavigationGestureActive.current = false
    clearAssistantNavigationHideTimer()
    setAssistantNavigationFloatingVisible(false)
    setActiveActionMessageId(null)
    const emptyViewport = createEmptyMessageScrollViewport()
    messageScrollViewportRef.current = emptyViewport
    setMessageScrollViewport(emptyViewport)
    unreadMessageIdsRef.current.clear()
    setUnreadMessageCount(0)
    observedMessagesRef.current = {
      ids: new Set(allMessages.map((message) => message.id)),
      keys: new Set(messages.map(messageObservationKey)),
    }
    userScrollInteractionActive.current = false
    userDragMomentumEligible.current = false
    androidGestureLayoutChanged.current = false
    if (userDragMomentumEligibilityTimer.current) {
      clearTimeout(userDragMomentumEligibilityTimer.current)
      userDragMomentumEligibilityTimer.current = null
    }
    clearPagerGestureScrollReleaseTimer()
    if (!persistentPagerGestureLockRef.current) setPagerGestureLocked?.(false)
    clearPendingMessageScrolls()
    clearAssistantNavigationJumpTimer()
    setAssistantNavigationJumping(false)
    resetChromeScrollAccumulator()
    restoreChrome()
    autoStickToBottom.current = true
    lastScrollOffset.current = 0
    lastLayoutScrollAt.current = -Infinity
  }, [autoStickToBottom, clearAssistantNavigationHideTimer, clearAssistantNavigationJumpTimer, clearPagerGestureScrollReleaseTimer, clearPendingMessageScrolls, conversationId, lastScrollOffset, resetChromeScrollAccumulator, restoreChrome, setActiveActionMessageId, setPagerGestureLocked])

  useEffect(() => {
    return () => {
      clearPendingMessageScrolls()
      clearAssistantNavigationJumpTimer()
      if (userDragMomentumEligibilityTimer.current) clearTimeout(userDragMomentumEligibilityTimer.current)
      clearPagerGestureScrollReleaseTimer()
      if (!persistentPagerGestureLockRef.current) setPagerGestureLocked?.(false)
    }
  }, [clearAssistantNavigationJumpTimer, clearPendingMessageScrolls, clearPagerGestureScrollReleaseTimer, setPagerGestureLocked])

  useLayoutEffect(() => {
    if (!active) {
      androidGestureLayoutChanged.current = false
      assistantNavigationFocused.current = false
      assistantNavigationGestureActive.current = false
      clearAssistantNavigationHideTimer()
      setAssistantNavigationFloatingVisible(false)
      clearPendingMessageScrolls()
    }
    return clearPendingMessageScrolls
  }, [active, conversationId, clearAssistantNavigationHideTimer, clearPendingMessageScrolls])

  const beginMessageFocus = useCallback(() => {
    clearPendingMessageScrolls()
    setActiveActionMessageId(null)
    resetChromeScrollAccumulator()
    restoreChrome()
    assistantNavigationProgrammaticLockUntil.current = globalThis.performance.now() + CONVERSATION_NAVIGATION_PROGRAMMATIC_LOCK_MS
  }, [clearPendingMessageScrolls, setActiveActionMessageId, resetChromeScrollAccumulator, restoreChrome])
  const readingPosition = useChatReadingPosition({ active, conversationId, focusKey: focusTarget?.key,
    messages, listRef, autoStickToBottom, onBegin: beginMessageFocus })
  const recordReadingPosition = useCallback(() => readingPosition.record(lastScrollOffset.current), [readingPosition.record, lastScrollOffset])
  const messageFocusScroll = useChatMessageFocusScroll({ target: focusTarget, active, listRef, autoStickToBottom,
    isListLoaded, topInset: messageListTopInset, onBegin: beginMessageFocus, onSettled: recordReadingPosition })
  const cancelMessageFocusScroll = useCallback(() => {
    messageFocusScroll.cancel()
    readingPosition.cancel()
    clearAssistantNavigationScroll()
  }, [messageFocusScroll.cancel, readingPosition.cancel, clearAssistantNavigationScroll])

  const shouldAutoFollowLatestMessage = useCallback(() => {
    return canScroll() && messages.length > 0 && isListLoaded() &&
      !readingPosition.pending() && !messageFocusScroll.pending() && autoStickToBottom.current &&
      !userScrollInteractionActive.current && !userDragMomentumEligible.current
  }, [autoStickToBottom, canScroll, isListLoaded, messageFocusScroll.pending, messages.length, readingPosition.pending])

  const canAlignBottom = useCallback(() => {
    const { viewportHeight, contentHeight } = messageScrollViewportRef.current
    return shouldAutoFollowLatestMessage() && viewportHeight > 0 && contentHeight > viewportHeight
  }, [shouldAutoFollowLatestMessage])

  const requestMessageLayoutScroll = useCallback((options?: { force?: boolean }) => {
    if (!canScroll()) return
    const force = options?.force === true
    if (force) autoStickToBottom.current = true
    if (!force && !canAlignBottom()) return
    const now = globalThis.performance.now()
    const wait = Math.max(0, AUTO_SCROLL_DELAY_MS - (now - lastLayoutScrollAt.current))
    if (wait === 0) {
      clearLayoutScrollTimer()
      lastLayoutScrollAt.current = now
      bottomScroll.request(false)
      return
    }
    clearLayoutScrollTimer()
    layoutScrollTimer.current = setTimeout(() => {
      layoutScrollTimer.current = null
      if (!canScroll() || (!force && !canAlignBottom())) return
      lastLayoutScrollAt.current = globalThis.performance.now()
      bottomScroll.request(false)
    }, wait)
  }, [autoStickToBottom, bottomScroll.request, canAlignBottom, canScroll, clearLayoutScrollTimer])

  const handleListLoad = useCallback(() => {
    if (scrollOwnerRef.current.conversationId !== conversationId) return
    loadedConversation.current = conversationId
    messageFocusScroll.handleListLoad()
    requestMessageLayoutScroll()
  }, [conversationId, messageFocusScroll.handleListLoad, requestMessageLayoutScroll])

  const scrollToLatestMessage = useCallback((animated = true, delay = 80, options?: { replacePending?: boolean; force?: boolean }) => {
    if (!canScroll()) return
    const force = options?.force === true
    if (force) {
      autoStickToBottom.current = true
    } else if (!shouldAutoFollowLatestMessage()) {
      return
    }
    if (options?.replacePending) {
      clearLatestMessageScrollTimers()
      clearLayoutScrollTimer()
      bottomScroll.cancel()
    }
    const scroll = () => {
      if (!canScroll() || (!force && !shouldAutoFollowLatestMessage())) return
      bottomScroll.request(animated)
    }
    if (delay <= 0) {
      scroll()
      return
    }
    const timer = setTimeout(() => {
      latestMessageScrollTimers.current.delete(timer)
      scroll()
    }, delay)
    latestMessageScrollTimers.current.add(timer)
  }, [autoStickToBottom, bottomScroll.cancel, bottomScroll.request, canScroll, clearLatestMessageScrollTimers, clearLayoutScrollTimer, shouldAutoFollowLatestMessage])

  const scrollToMessageListBottom = useCallback(() => {
    cancelMessageFocusScroll()
    unreadMessageIdsRef.current.clear()
    setUnreadMessageCount(0)
    if (latestAssistantNavigationId) {
      setActiveAssistantNavigationId(latestAssistantNavigationId)
      markAssistantNavigationJumping(560)
      revealAssistantNavigation(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS)
    }
    onCloseOverlays()
    scrollToLatestMessage(true, 0, { force: true, replacePending: true })
  }, [cancelMessageFocusScroll, latestAssistantNavigationId, markAssistantNavigationJumping, onCloseOverlays, revealAssistantNavigation, scrollToLatestMessage])

  const handleListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (!canScroll()) return
    const y = event.nativeEvent.contentOffset.y
    const delta = y - lastScrollOffset.current
    // A version/attempt change can still be settling list height when its
    // menu is opened. Only a user scroll dismisses the explicit action.
    if (activeActionMessageId && (userScrollInteractionActive.current || userDragMomentumEligible.current)) {
      setActiveActionMessageId(null)
    }
    const viewportHeight = event.nativeEvent.layoutMeasurement.height
    const contentHeight = event.nativeEvent.contentSize.height
    const nextViewport = buildMessageScrollViewport(contentHeight, viewportHeight, y, USER_SCROLL_PAUSE_THRESHOLD)
    const previous = messageScrollViewportRef.current
    const measuredSizeChanged = Math.abs(contentHeight - previous.contentHeight) >= 1 || Math.abs(viewportHeight - previous.viewportHeight) >= 1
    const navigationUnlocked = globalThis.performance.now() >= assistantNavigationProgrammaticLockUntil.current
    commitMessageScrollViewport(nextViewport)
    if (!nextViewport.awayFromBottom && !messageFocusScroll.pending() && !readingPosition.pending()) {
      autoStickToBottom.current = true
      unreadMessageIdsRef.current.clear()
      setUnreadMessageCount(0)
      if (
        assistantNavigationVisible &&
        latestAssistantNavigationId &&
        !assistantNavigationGestureActive.current &&
        navigationUnlocked
      ) {
        setActiveAssistantNavigationId(latestAssistantNavigationId)
      }
    } else if (userScrollInteractionActive.current || (isListLoaded() && !bottomScroll.pending() && !measuredSizeChanged && delta < -4)) {
      // A move towards older rows without an owned jump can be a scrollbar
      // or accessibility action. A forward seed or new layout isn't intent.
      autoStickToBottom.current = false
    }
    const userDrivenScroll = userScrollInteractionActive.current || userDragMomentumEligible.current
    const navigationScrollActivity = userDrivenScroll || (
      !messageFocusScroll.pending() && nextViewport.awayFromBottom &&
      Math.abs(delta) > 4 &&
      navigationUnlocked
    )
    const chromeScrollActivity = navigationScrollActivity && !readingPosition.pending()
    if (assistantNavigationVisible && navigationScrollActivity) {
      revealAssistantNavigation()
    }
    if (y <= CHAT_CHROME_TOP_RESTORE_OFFSET) {
      resetChromeScrollAccumulator()
      if (chromeCollapsed) restoreChrome()
    } else if (chromeScrollActivity && Math.abs(delta) >= CHAT_CHROME_SCROLL_DELTA_FLOOR) {
      const direction: ChatChromeScrollDirection = delta > 0 ? 1 : -1
      const accumulator = chromeScrollAccumulator.current
      if (accumulator.direction !== direction) {
        accumulator.direction = direction
        accumulator.distance = Math.abs(delta)
      } else {
        accumulator.distance += Math.abs(delta)
      }

      if (!chromeCollapsed && direction === -1 && accumulator.distance >= CHAT_CHROME_COLLAPSE_SCROLL_DISTANCE) {
        accumulator.distance = 0
        collapseChrome()
      } else if (chromeCollapsed && direction === 1 && accumulator.distance >= CHAT_CHROME_RESTORE_SCROLL_DISTANCE) {
        accumulator.distance = 0
        restoreChrome()
      }
    } else if (!chromeScrollActivity) {
      resetChromeScrollAccumulator()
    }
    lastScrollOffset.current = y
    if (!messageFocusScroll.pending()) readingPosition.record(y)
    if (measuredSizeChanged && nextViewport.awayFromBottom && !bottomScroll.pending()) requestMessageLayoutScroll()
  }, [canScroll, isListLoaded, bottomScroll.pending, readingPosition.pending, readingPosition.record, messageFocusScroll.pending, activeActionMessageId, assistantNavigationVisible, autoStickToBottom, chromeCollapsed, collapseChrome, commitMessageScrollViewport, lastScrollOffset, latestAssistantNavigationId, requestMessageLayoutScroll, resetChromeScrollAccumulator, restoreChrome, revealAssistantNavigation, setActiveActionMessageId])

  const handleListTouchStart = useCallback(() => {
    cancelMessageFocusScroll()
    Keyboard.dismiss()
    lockPagerGestureForMessageScroll()
  }, [cancelMessageFocusScroll, lockPagerGestureForMessageScroll])

  const handleListTouchEnd = useCallback(() => {
    if (userScrollInteractionActive.current || userDragMomentumEligible.current) return
    releasePagerGestureAfterMessageScroll(MESSAGE_LIST_TOUCH_PAGER_GESTURE_RELEASE_DELAY_MS)
  }, [releasePagerGestureAfterMessageScroll])

  const handleListScrollBeginDrag = useCallback(() => {
    cancelMessageFocusScroll()
    resetChromeScrollAccumulator()
    lockPagerGestureForMessageScroll()
    assistantNavigationProgrammaticLockUntil.current = 0
    revealAssistantNavigation()
    if (userDragMomentumEligibilityTimer.current) {
      clearTimeout(userDragMomentumEligibilityTimer.current)
      userDragMomentumEligibilityTimer.current = null
    }
    userScrollInteractionActive.current = true
    userDragMomentumEligible.current = true
    androidGestureLayoutChanged.current = false
    autoStickToBottom.current = false
    clearPendingMessageScrolls()
  }, [cancelMessageFocusScroll, autoStickToBottom, clearPendingMessageScrolls, lockPagerGestureForMessageScroll, resetChromeScrollAccumulator, revealAssistantNavigation])

  const restoreAutoStickIfNearBottom = useCallback(() => {
    if (!messageScrollViewportRef.current.awayFromBottom) autoStickToBottom.current = true
  }, [autoStickToBottom])

  const handleListScrollEndDrag = useCallback(() => {
    userScrollInteractionActive.current = false
    restoreAutoStickIfNearBottom()
    if (userDragMomentumEligibilityTimer.current) clearTimeout(userDragMomentumEligibilityTimer.current)
    userDragMomentumEligibilityTimer.current = setTimeout(() => {
      userDragMomentumEligible.current = false
      userDragMomentumEligibilityTimer.current = null
      androidGestureLayoutChanged.current = false
    }, MESSAGE_LIST_MOMENTUM_ELIGIBILITY_MS)
    releasePagerGestureAfterMessageScroll(MESSAGE_LIST_MOMENTUM_ELIGIBILITY_MS + 40)
  }, [releasePagerGestureAfterMessageScroll, restoreAutoStickIfNearBottom])

  const handleListMomentumScrollBegin = useCallback(() => {
    if (!userDragMomentumEligible.current) return
    lockPagerGestureForMessageScroll()
    revealAssistantNavigation()
    if (userDragMomentumEligibilityTimer.current) {
      clearTimeout(userDragMomentumEligibilityTimer.current)
      userDragMomentumEligibilityTimer.current = null
    }
    userScrollInteractionActive.current = true
    autoStickToBottom.current = false
    clearPendingMessageScrolls()
  }, [autoStickToBottom, clearPendingMessageScrolls, lockPagerGestureForMessageScroll, revealAssistantNavigation])

  const interruptWebProgrammaticScroll = useCallback(() => {
    cancelMessageFocusScroll()
    clearPendingMessageScrolls()
    assistantNavigationProgrammaticLockUntil.current = 0
    autoStickToBottom.current = false
  }, [autoStickToBottom, cancelMessageFocusScroll, clearPendingMessageScrolls])

  const cancelWebScrollInteraction = useCallback(() => {
    userScrollInteractionActive.current = false
    userDragMomentumEligible.current = false
    if (userDragMomentumEligibilityTimer.current) {
      clearTimeout(userDragMomentumEligibilityTimer.current)
      userDragMomentumEligibilityTimer.current = null
    }
    releasePagerGestureAfterMessageScroll()
  }, [releasePagerGestureAfterMessageScroll])

  const webScrollIntent = useChatWebScrollIntent({ active, conversationId, listRef,
    onStart: handleListScrollBeginDrag, onIntent: interruptWebProgrammaticScroll,
    onEnd: handleListScrollEndDrag, onCancel: cancelWebScrollInteraction })

  const handleListMomentumScrollEnd = useCallback(() => {
    if (scrollOwnerRef.current.conversationId !== conversationId) return
    const layoutChangedWhileDragging = userDragMomentumEligible.current && androidGestureLayoutChanged.current
    androidGestureLayoutChanged.current = false
    userScrollInteractionActive.current = false
    userDragMomentumEligible.current = false
    if (userDragMomentumEligibilityTimer.current) {
      clearTimeout(userDragMomentumEligibilityTimer.current)
      userDragMomentumEligibilityTimer.current = null
    }
    resetChromeScrollAccumulator()
    restoreAutoStickIfNearBottom()
    releasePagerGestureAfterMessageScroll()
    const { awayFromBottom, contentHeight, viewportHeight, scrollY } = messageScrollViewportRef.current
    // Android sends momentum end even for a slow release. Only replay a
    // layout correction the gesture suppressed, without pulling back readers.
    if (layoutChangedWhileDragging && !awayFromBottom && contentHeight - viewportHeight - scrollY >= 2) {
      requestMessageLayoutScroll()
    }
  }, [conversationId, releasePagerGestureAfterMessageScroll, requestMessageLayoutScroll, resetChromeScrollAccumulator, restoreAutoStickIfNearBottom])

  const handleListLayout = useCallback((event: LayoutChangeEvent) => {
    const viewportHeight = Math.ceil(event.nativeEvent.layout.height)
    if (scrollOwnerRef.current.conversationId !== conversationId || viewportHeight <= 0) return
    const currentViewport = messageScrollViewportRef.current
    commitMessageScrollViewport(buildMessageScrollViewport(currentViewport.contentHeight, viewportHeight, currentViewport.scrollY, USER_SCROLL_PAUSE_THRESHOLD))
    requestMessageLayoutScroll()
  }, [conversationId, commitMessageScrollViewport, requestMessageLayoutScroll])

  const handleListContentSizeChange = useCallback((_width: number, contentHeight: number) => {
    const measuredContentHeight = Math.ceil(contentHeight)
    if (scrollOwnerRef.current.conversationId !== conversationId || measuredContentHeight <= 0) return
    const currentViewport = messageScrollViewportRef.current
    commitMessageScrollViewport(buildMessageScrollViewport(measuredContentHeight, currentViewport.viewportHeight, currentViewport.scrollY, USER_SCROLL_PAUSE_THRESHOLD))
    requestMessageLayoutScroll()
  }, [conversationId, commitMessageScrollViewport, requestMessageLayoutScroll])

  const handleMessageViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken<Message>[] }) => {
    if (!active) return
    if (!messageFocusScroll.pending()) readingPosition.record(lastScrollOffset.current)
    if (assistantNavigationGestureActive.current || globalThis.performance.now() < assistantNavigationProgrammaticLockUntil.current) return
    const firstAssistant = viewableItems
      .filter((token) => token.isViewable && token.item?.role === 'assistant' && typeof token.index === 'number')
      .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))[0]
    if (firstAssistant?.item?.id) setActiveAssistantNavigationId(firstAssistant.item.id)
  }, [active, lastScrollOffset, messageFocusScroll.pending, readingPosition.record])

  const scrollToAssistantNavigationItem = useCallback((item: AssistantNavigationItem, options?: AssistantNavigationScrollOptions) => {
    if (!canScroll()) return
    cancelMessageFocusScroll()
    clearPendingMessageScrolls()
    const animated = options?.animated ?? true
    const settle = options?.settle === true
    autoStickToBottom.current = false
    if (settle) markAssistantNavigationJumping(animated ? 560 : 240)
    setActiveAssistantNavigationId(item.messageId)
    assistantNavigationProgrammaticLockUntil.current = globalThis.performance.now() + (animated ? 520 : CONVERSATION_NAVIGATION_PROGRAMMATIC_LOCK_MS)
    revealAssistantNavigation(settle ? CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS : CONVERSATION_NAVIGATION_IDLE_HIDE_DELAY_MS)
    onCloseOverlays()
    // The newest reply is also the bottom boundary of the transcript. Using
    // scrollToIndex(viewPosition: 0) would place a tall reply at the top and
    // leave its lower paragraphs underneath the mobile dock/composer. An
    // explicit latest jump should land on the bottom clearance instead.
    if (item.messageId === latestAssistantNavigationId) {
      scrollToLatestMessage(animated, 0, { force: true, replacePending: true })
      return
    }
    const list = listRef.current
    if (!list) return
    // FlashList's scrollToIndex keeps its own layout loop alive after a reader
    // interrupts. Measured offsets let this controller own every correction.
    assistantNavigationScroll.current = { messageId: item.messageId, list, animated, attempts: 0, stable: 0 }
    attemptAssistantNavigationScroll()
  }, [canScroll, cancelMessageFocusScroll, clearPendingMessageScrolls, autoStickToBottom, latestAssistantNavigationId, listRef, markAssistantNavigationJumping, onCloseOverlays, revealAssistantNavigation, scrollToLatestMessage, attemptAssistantNavigationScroll])

  const handleAssistantNavigationInteractionStart = useCallback(() => {
    assistantNavigationGestureActive.current = true
    revealAssistantNavigation(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS)
  }, [revealAssistantNavigation])

  const handleAssistantNavigationInteractionEnd = useCallback(() => {
    if (!canScroll()) return
    assistantNavigationGestureActive.current = false
    assistantNavigationProgrammaticLockUntil.current = globalThis.performance.now() + CONVERSATION_NAVIGATION_PROGRAMMATIC_LOCK_MS
    revealAssistantNavigation(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS)
  }, [canScroll, revealAssistantNavigation])

  const handleAssistantNavigationFocus = useCallback(() => {
    assistantNavigationFocused.current = true
    revealAssistantNavigation()
  }, [revealAssistantNavigation])

  const handleAssistantNavigationBlur = useCallback(() => {
    assistantNavigationFocused.current = false
    if (canScroll()) revealAssistantNavigation(CONVERSATION_NAVIGATION_INTERACTION_HIDE_DELAY_MS)
  }, [canScroll, revealAssistantNavigation])

  useEffect(() => {
    // A retained list may not emit new measurements when it becomes visible.
    // Reading restoration has already claimed ownership in its layout effect.
    requestMessageLayoutScroll()
  }, [active, messageListBottomPadding, requestMessageLayoutScroll])

  useEffect(() => {
    if (!focusTarget && messages.length === 0) autoStickToBottom.current = true
  }, [autoStickToBottom, focusTarget, messages.length])

  return {
    activeAssistantNavigationIndex,
    activeAssistantNavigationItem,
    assistantNavigationFloatingVisible,
    assistantNavigationJumping,
    assistantNavigationItems,
    assistantNavigationVisible,
    handleAssistantNavigationBlur,
    handleAssistantNavigationFocus,
    handleAssistantNavigationInteractionEnd,
    handleAssistantNavigationInteractionStart,
    handleListContentSizeChange,
    handleListLayout,
    handleListLoad,
    handleListMomentumScrollBegin,
    handleListMomentumScrollEnd,
    handleListScroll,
    handleListScrollBeginDrag,
    handleListScrollEndDrag,
    handleListTouchEnd,
    handleListTouchStart,
    handleMessageViewableItemsChanged,
    messageListAwayFromBottom: messages.length > 0 && messageScrollViewport.awayFromBottom,
    messageListMaintainVisibleContentPosition,
    messageListViewabilityConfig,
    requestMessageLayoutScroll,
    scrollToAssistantNavigationItem,
    scrollToMessageListBottom,
    scrollToLatestMessage,
    unreadMessageCount,
    webScrollIntent,
  }
}

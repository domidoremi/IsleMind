import { AppNavigationButton } from '@/presentation/app-shell/AppNavigationButton'
import { useAppNavigation } from '@/presentation/app-shell/AppNavigationContext'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { WorkspaceHeader } from '@/presentation/layout/WorkspaceHeader'
import { router } from 'expo-router'
import { useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { AppState, Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View, useWindowDimensions, type FlatListProps, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native'
import { Text, TextInput } from '@/components/ui/AppText'
import { FlatList as AppFlatList } from '@/components/ui/AppScrollView'
import { FlashList, type FlashListRef } from '@shopify/flash-list'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IslePressable, IsleSearchField, useIsleDialog } from '@/components/ui/isle'
import { ConversationRow } from '@/components/conversations/ConversationRow'
import { toConversationRowData, type ConversationRowData } from '@/components/conversations/conversationRowData'
import { useMainPagerGestureLock } from './MainPagerGestureLock'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { normalizeSearchText } from '@/utils/text'
import type { Conversation } from '@/types/chatContracts'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { AnimatedNavigationTrigger } from '@/components/navigation/AnimatedNavigationTrigger'
import { HistoryEmptyStateFrame, HistoryHeaderFrame, type HistoryVisualTokens } from './history/HistoryPresentation'
import { historySearchFieldLabel } from './history/historySearch'
import { useHistorySearch } from './history/useHistorySearch'
import { PageFeedbackBoundary, PageFeedbackIndicator, PageFeedbackRegion } from '@/components/ui/PageFeedback'
import { RetainedWebContent } from '@/components/ui/RetainedWebContent'
import { useAppScrollIndicatorStyle } from '@/hooks/useAppScrollIndicatorStyle'
import { WORKSPACE_LIST_MAX_WIDTH } from '@/presentation/layout/workspaceLayout'

interface ConversationsScreenContentProps {
  active?: boolean
  shellNavigation?: boolean
  onHome?: () => void
  onResumeConversation?: () => void
}

const LIST_INITIAL_RENDER_COUNT = 10
const LIST_RENDER_BATCH_SIZE = 8
const LIST_WINDOW_SIZE = 7
const LIST_DRAW_DISTANCE = 1600
const LIST_END_FEEDBACK_MIN_COUNT = LIST_INITIAL_RENDER_COUNT + 1
const SCROLL_TOP_ACTION_OFFSET = 360
const SCROLL_TOP_ACTION_SIZE = ISLE_MIN_TOUCH_TARGET
const FLOATING_HISTORY_ACTION_GAP = 10
const SCROLL_TOP_ACTION_CLEARANCE = 12
const SCROLL_TOP_ACTION_LOCK_MS = 416
const CURRENT_CONVERSATION_ACTION_LOCK_MS = 416
const CURRENT_CONVERSATION_SCROLL_VIEW_POSITION = 0.28
const CONVERSATION_ROW_ESTIMATED_HEIGHT = 104
const CURRENT_CONVERSATION_VISIBLE_MARGIN = 48
const CONVERSATION_LIST_RESERVED_HEIGHT = 168
const CONVERSATION_VIEWABILITY_VISIBLE_PERCENT = 36
const CONVERSATION_ROW_HEIGHT_CACHE_PREFIX_DEFAULT = 'default'
const CONVERSATION_ROW_HEIGHT_CACHE_PREFIX_SEARCH = 'search'
const RENAME_SCROLL_RETRY_DELAY_MS = 144
const RELATIVE_TIME_REFRESH_MS = 60 * 1000
const RELATIVE_TIME_SCROLL_RELEASE_DELAY_MS = 160
const LIST_INTERACTION_FAILSAFE_MS = 1200
const LIST_TOUCH_PAGER_GESTURE_RELEASE_DELAY_MS = 112
const PROGRAMMATIC_LIST_SCROLL_GUARD_MS = 512
const ICON_ACTION_HIT_SLOP = { top: 10, right: 10, bottom: 10, left: 10 }

interface VisibleConversationRange {
  start: number
  end: number
  data: readonly ConversationRowData[]
  searchActive: boolean
}

const projectedHistoryRows = new WeakMap<Conversation, ConversationRowData>()

function mergeHistoryRows(
  historyRows: readonly ConversationRowData[], loaded: readonly Conversation[],
  draftIds: ReadonlySet<string>, pinnedIds: ReadonlySet<string>,
): ConversationRowData[] {
  const liveRows = new Map<string, ConversationRowData>()
  for (const conversation of loaded) {
    if (draftIds.has(conversation.id)) continue
    let row = projectedHistoryRows.get(conversation)
    if (!row) {
      row = toConversationRowData(conversation)
      projectedHistoryRows.set(conversation, row)
    }
    liveRows.set(row.id, row)
  }

  const pagedIds = new Set(historyRows.map(row => row.id))
  const unpaged = [...liveRows.values()].filter(row => !pagedIds.has(row.id))
    .sort((left, right) => right.updatedAt - left.updatedAt)
  const pinned: ConversationRowData[] = []
  const regular: ConversationRowData[] = []
  const append = (row: ConversationRowData) => (pinnedIds.has(row.id) ? pinned : regular).push(row)
  let next = 0
  // Anchor insertions to saved timestamps so a live update cannot move another row.
  for (const row of historyRows) {
    if (draftIds.has(row.id)) continue
    while (next < unpaged.length && unpaged[next].updatedAt > row.updatedAt) append(unpaged[next++])
    append(liveRows.get(row.id) ?? row)
  }
  while (next < unpaged.length) append(unpaged[next++])
  return pinned.length ? pinned.concat(regular) : regular
}

function HistorySearchWebCell({ children, onFocusCapture, onLayout, style }: ComponentProps<NonNullable<FlatListProps<ConversationRowData>['CellRendererComponent']>>) {
  // RN Web's View forwards bubbling focus, so the list can keep the focused cell mounted.
  return (
    <View onFocus={(event) => onFocusCapture?.(event.nativeEvent as unknown as FocusEvent)} onLayout={onLayout} style={style}>
      {children}
    </View>
  )
}

export function ConversationsScreenContent(props: ConversationsScreenContentProps) {
  return (
    <PageFeedbackBoundary>
      <ConversationsScreenBody {...props} />
    </PageFeedbackBoundary>
  )
}

function ConversationsScreenBody({ active = true, shellNavigation = false, onHome, onResumeConversation }: ConversationsScreenContentProps) {
  const scrollIndicatorStyle = useAppScrollIndicatorStyle()
  const appNavigation = useAppNavigation()
  const { colors, canonicalThemeId } = useAppTheme()
  const { t, i18n } = useTranslation()
  const dialog = useIsleDialog()
  const pagerGestureLock = useMainPagerGestureLock()
  const setPagerGestureLocked = pagerGestureLock?.setLocked
  const insets = useSafeAreaInsets()
  const { height, width } = useWindowDimensions()
  const compact = width < 390
  const listHorizontalPadding = compact ? 14 : 20
  const scrollTopActionBottom = Math.max(insets.bottom, 10) + 18
  const listSafeBottomPadding = Math.max(insets.bottom, 10) + 18
  const scrollTopListBottomPadding = scrollTopActionBottom + SCROLL_TOP_ACTION_SIZE + SCROLL_TOP_ACTION_CLEARANCE
  const primaryActionSize = compact ? 46 : 50
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const floatingSecondarySurface = colors.ui.semantic.surface.muted
  const floatingSecondaryBorder = colors.ui.monet ? colors.material.strokeStrong : colors.ui.semantic.chrome.border
  const floatingSecondaryShadowOpacity = colors.ui.monet ? Math.min(colors.ui.card.shadowOpacity, 0.08) : 0
  const floatingSecondaryShadowRadius = colors.ui.monet ? Math.max(2, colors.ui.card.shadowRadius - 4) : 0
  const floatingSecondaryShadowOffset = colors.ui.monet ? Math.max(1, colors.ui.card.shadowOffset - 2) : 0
  const historyVisualTokens = useMemo<HistoryVisualTokens>(() => ({
    text: colors.text,
    textSecondary: colors.textSecondary,
    textTertiary: colors.textTertiary,
    canvas: colors.ui.semantic.surface.canvas,
    surface: colors.ui.semantic.surface.base,
    surfaceMuted: colors.ui.semantic.surface.muted,
    border: colors.ui.semantic.chrome.border,
    borderStrong: colors.material.strokeStrong,
    accent: colors.ui.icon.accentForeground,
    accentBackground: colors.ui.icon.accentBackground,
    accentBorder: colors.ui.control.primaryBorder,
    dangerBackground: colors.ui.tone.danger.background,
    dangerForeground: colors.ui.tone.danger.foreground,
    dangerBorder: colors.ui.tone.danger.border,
  }), [colors])
  const storedConversations = useChatStore((state) => state.conversations)
  const historyRows = useChatStore((state) => state.historyRows)
  const pinnedConversationIds = useChatStore((state) => state.pinnedConversationIds)
  const loadMoreConversations = useChatStore((state) => state.loadMore)
  const chatLoading = useChatStore((state) => state.isLoading)
  const hasLoadedHistoryPage = useChatStore((state) => state.hasLoadedHistoryPage)
  const historyHasMore = useChatStore((state) => state.historyHasMore)
  const historyLoadingMore = useChatStore((state) => state.historyLoadingMore)
  const historyPageFailed = useChatStore((state) => state.historyPageFailed)
  const draftConversationIds = useChatStore((state) => state.draftConversationIds)
  const failedDraft = useChatStore(state => state.failedDraftIds.length
    ? state.conversations.find(item => item.id === state.failedDraftIds[0]) : undefined)
  const conversations = useMemo(
    () => mergeHistoryRows(historyRows, storedConversations, draftConversationIds, pinnedConversationIds),
    [draftConversationIds, historyRows, pinnedConversationIds, storedConversations]
  )
  const currentId = useChatStore((state) => state.currentId)
  const select = useChatStore((state) => state.select)
  const providers = useSettingsStore((state) => state.providers)
  const listRef = useRef<FlashListRef<ConversationRowData>>(null)
  const webSearchListRef = useRef<AppFlatList<ConversationRowData>>(null)
  const searchInputRef = useRef<TextInput>(null)
  const scrollTopActionVisible = useRef(false)
  const scrollTopActionLockTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollTopActionLockedRef = useRef(false)
  const currentConversationActionVisible = useRef(false)
  const currentConversationActionLockTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const currentConversationActionLockedRef = useRef(false)
  const scrollToIndexRetry = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeConversationScrollFrame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null)
  const currentConversationVisibilityFrame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null)
  const syncCurrentConversationActionVisibilityRef = useRef<(() => void) | null>(null)
  const searchResetFrame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null)
  const searchResetKeyRef = useRef('')
  const lastNonSearchScrollOffsetRef = useRef(0)
  const searchReturnScrollOffsetRef = useRef<number | null>(null)
  const searchWasActiveRef = useRef(false)
  const renameFocusFrame = useRef<ReturnType<typeof requestAnimationFrame> | null>(null)
  const listInteractionReleaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const listInteractionFailsafeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const listTouchPagerGestureReleaseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const listInteractionActiveRef = useRef(false)
  const pagerGestureLockedByHistoryRef = useRef(false)
  const persistentPagerGestureLockRef = useRef(false)
  const viewableConversationIdsRef = useRef<Set<string> | null>(null)
  const conversationRowHeightsRef = useRef(new Map<string, number>())
  const conversationRowHeightVersionRef = useRef(0)
  const conversationListOffsetCacheRef = useRef(new Map<string, number[]>())
  const pendingRelativeTimeRefreshRef = useRef(false)
  const [query, setQuery] = useState('')
  const latestQueryRef = useRef('')
  const [showScrollTopAction, setShowScrollTopAction] = useState(false)
  const [scrollTopActionLocked, setScrollTopActionLocked] = useState(false)
  const [showCurrentConversationAction, setShowCurrentConversationAction] = useState(false)
  const [currentConversationActionLocked, setCurrentConversationActionLocked] = useState(false)
  const [searchInputFocused, setSearchInputFocused] = useState(false)
  const [visibleConversationRange, setVisibleConversationRange] = useState<VisibleConversationRange | null>(null)
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now())
  const deferredQuery = useDeferredValue(query)
  const trimmedQuery = query.trim()
  const hasRawSearchInput = query.length > 0
  const hasSearchInput = trimmedQuery.length > 0
  const searchActive = hasSearchInput
  const useOrderedWebResults = Platform.OS === 'web' && searchActive
  const historyTitle = t('appNavigation.destinations.history')
  const newConversationLabel = t('chat.newConversation')
  const reserveScrollTopActionSpace = !hasSearchInput && (showScrollTopAction || lastNonSearchScrollOffsetRef.current > SCROLL_TOP_ACTION_OFFSET)
  const reserveCurrentConversationActionSpace = !hasSearchInput && showCurrentConversationAction
  const floatingHistoryActionCount = (reserveScrollTopActionSpace ? 1 : 0) + (reserveCurrentConversationActionSpace ? 1 : 0)
  const floatingHistoryActionBottomPadding = floatingHistoryActionCount > 0
    ? scrollTopActionBottom + (SCROLL_TOP_ACTION_SIZE * floatingHistoryActionCount) + (FLOATING_HISTORY_ACTION_GAP * Math.max(0, floatingHistoryActionCount - 1)) + SCROLL_TOP_ACTION_CLEARANCE
    : listSafeBottomPadding
  const listBottomPadding = Math.max(listSafeBottomPadding, floatingHistoryActionBottomPadding)
  const listMaintainVisibleContentPosition = useMemo(
    () => searchActive ? { disabled: true } : { minIndexForVisible: 0, autoscrollToTopThreshold: SCROLL_TOP_ACTION_OFFSET },
    [searchActive]
  )
  const listViewabilityConfig = useMemo(
    () => ({ itemVisiblePercentThreshold: CONVERSATION_VIEWABILITY_VISIBLE_PERCENT }),
    []
  )
  const normalizedQuery = useMemo(() => normalizeSearchText(trimmedQuery), [trimmedQuery])
  const deferredNormalizedQuery = useMemo(
    () => searchActive ? normalizeSearchText(deferredQuery) : '',
    [deferredQuery, searchActive]
  )
  const scanQuery = active && !chatLoading && deferredNormalizedQuery === normalizedQuery ? normalizedQuery : ''
  const searchLanguage = i18n.resolvedLanguage ?? i18n.language
  const searchTranslate = useMemo(() => i18n.getFixedT(searchLanguage), [i18n, searchLanguage])
  const { results: searchResults, pending: scanPending, failed: searchFailed, historyChanged: searchHistoryChanged,
    unreadable, total: searchTotal, context: searchContext,
    retry: retrySearch, refresh: refreshSearch } = useHistorySearch(scanQuery, providers, searchTranslate)
  const pendingSearchSubmitRef = useRef<{ normalized: string; label: string; context: typeof searchContext } | null>(null)
  const updateSearchQuery = useCallback((value: string) => {
    // Input and Enter can arrive before React commits the new controlled value.
    latestQueryRef.current = value
    pendingSearchSubmitRef.current = null
    setQuery(value)
  }, [])
  const searchPending = active && searchActive && (!scanQuery || scanPending)
  const searchIncomplete = searchFailed || (!searchPending && unreadable > 0)
  // FlatList only reports changes in visible key membership, even after ranking
  // changes the visible rows' order. Remeasure when the disabled preview ends.
  const webSearchResultKey = useCallback((item: ConversationRowData) => (
    `${searchPending ? 'preview' : 'result'}:${item.id}`
  ), [searchPending])
  const refreshSearchAfterRename = useCallback((restoreFocus: boolean) => {
    if (restoreFocus) searchInputRef.current?.focus()
    refreshSearch()
  }, [refreshSearch])
  const searchConversations = useMemo(
    () => searchResults.map((result) => result.conversation),
    [searchResults]
  )
  const filteredConversations = active && searchActive ? searchConversations : conversations
  const conversationListExtraData = useMemo(
    () => ({ currentId, relativeTimeNow, searchActive, searchPending, canonicalThemeId }),
    [canonicalThemeId, currentId, relativeTimeNow, searchActive, searchPending]
  )
  const currentConversationIndex = useMemo(
    () => currentId ? conversations.findIndex((conversation) => conversation.id === currentId) : -1,
    [conversations, currentId]
  )
  const currentSearchResultIndex = useMemo(
    () => searchActive && !searchPending && currentId
      ? filteredConversations.findIndex((conversation) => conversation.id === currentId)
      : -1,
    [currentId, filteredConversations, searchActive, searchPending]
  )
  const currentConversationPositionLabel = currentConversationIndex >= 0
    ? t('conversation.currentConversationPosition', { current: currentConversationIndex + 1, total: conversations.length })
    : ''
  const visibleConversationRangeLabel = visibleConversationRange &&
    !searchPending && !searchIncomplete &&
    visibleConversationRange.data === filteredConversations &&
    visibleConversationRange.searchActive === searchActive &&
    filteredConversations.length >= LIST_END_FEEDBACK_MIN_COUNT
    ? t(searchActive ? 'conversation.visibleSearchResultRange' : 'conversation.visibleConversationRange', {
      start: visibleConversationRange.start,
      end: visibleConversationRange.end,
      total: filteredConversations.length,
    })
    : ''
  const listSummaryLabel = searchActive
    ? searchIncomplete
      ? ''
      : searchPending
        ? t('conversation.searchPendingForQuery', { query: trimmedQuery })
        : t('conversation.searchResultCountForQuery', { query: trimmedQuery, count: filteredConversations.length, total: searchTotal })
    : conversations.length
      ? currentConversationIndex >= 0
        ? t('conversation.historyCountWithCurrent', { count: conversations.length, current: currentConversationIndex + 1 })
        : t('conversation.historyCount', { count: conversations.length })
      : ''
  const currentSearchConversationLabel = searchActive && !searchPending && !searchIncomplete && currentId
    ? currentSearchResultIndex >= 0
      ? t('conversation.searchCurrentMatchPosition', { current: currentSearchResultIndex + 1 })
      : t('conversation.searchCurrentNotMatched')
    : ''
  const listSummaryDisplayLabel = [listSummaryLabel, visibleConversationRangeLabel, currentSearchConversationLabel].filter(Boolean).join(' · ')
  const listSummaryAccessibilityLabel = [listSummaryLabel, currentSearchConversationLabel].filter(Boolean).join(' · ')
  const showHistoryListSummary = searchActive || searchPending
  const listDescriptionId = useId()
  const webListDescription = active && Platform.OS === 'web' ? listSummaryDisplayLabel : ''
  const listAccessibilityValue = Platform.OS !== 'web' && listSummaryDisplayLabel ? { text: listSummaryDisplayLabel } : undefined
  const searchInputAccessibilityValue = searchActive ? listAccessibilityValue : undefined
  const historyBrowsePending = historyLoadingMore || (!hasLoadedHistoryPage && !historyPageFailed)
  const historyKnownEmpty = !chatLoading && !historyBrowsePending && !historyPageFailed && !historyHasMore && conversations.length === 0
  const listPending = searchActive ? searchPending : historyBrowsePending
  const listAccessibilityState = listPending ? { busy: true } : undefined
  const listFooter = searchActive && !searchPending && !searchIncomplete && filteredConversations.length >= LIST_END_FEEDBACK_MIN_COUNT
    ? <View accessible accessibilityLabel={t('conversation.searchResultsEnd', { count: filteredConversations.length })} /> : null
  const conversationOffsetCacheKey = useMemo(
    () => `${canonicalThemeId}:${conversations.map((conversation) => conversation.id).join('|')}`,
    [canonicalThemeId, conversations]
  )
  const filteredConversationOffsetCacheKey = useMemo(
    () => `${canonicalThemeId}:${filteredConversations.map((conversation) => conversation.id).join('|')}`,
    [canonicalThemeId, filteredConversations]
  )
  const scrollTopActionAvailable = showScrollTopAction && !searchInputFocused && !hasSearchInput
  const scrollTopActionAccessibilityState = scrollTopActionLocked
    ? { busy: true, disabled: true }
    : undefined
  const scrollTopActionAccessibilityHint = scrollTopActionLocked
    ? t('common.scrollToTopInProgressHint')
    : t('common.scrollToTopHint')
  const currentConversationActionAvailable = showCurrentConversationAction && !searchInputFocused && !hasSearchInput && currentConversationIndex >= 0
  const currentConversationActionAccessibilityState = currentConversationActionLocked
    ? { busy: true, disabled: true }
    : undefined
  const currentConversationActionAccessibilityHint = currentConversationActionLocked
    ? t('conversation.scrollToCurrentInProgressHint')
    : t('conversation.scrollToCurrentHint')
  const currentConversationActionAccessibilityValue = currentConversationPositionLabel
    ? { text: currentConversationPositionLabel }
    : undefined
  const clearScrollToIndexRetry = useCallback(() => {
    if (scrollToIndexRetry.current) clearTimeout(scrollToIndexRetry.current)
    scrollToIndexRetry.current = null
  }, [])

  const clearSearchResetFrame = useCallback(() => {
    if (searchResetFrame.current !== null) cancelAnimationFrame(searchResetFrame.current)
    searchResetFrame.current = null
  }, [])

  const conversationRowHeightCacheKey = useCallback((conversationId: string, searchMode = searchActive) => (
    `${canonicalThemeId}:${searchMode ? CONVERSATION_ROW_HEIGHT_CACHE_PREFIX_SEARCH : CONVERSATION_ROW_HEIGHT_CACHE_PREFIX_DEFAULT}:${conversationId}`
  ), [canonicalThemeId, searchActive])

  const getMeasuredConversationRowHeight = useCallback((conversationId: string, fallbackHeight = CONVERSATION_ROW_ESTIMATED_HEIGHT, searchMode = searchActive) => {
    const primaryHeight = conversationRowHeightsRef.current.get(conversationRowHeightCacheKey(conversationId, searchMode))
    if (primaryHeight !== undefined) return primaryHeight
    if (searchMode) {
      const defaultHeight = conversationRowHeightsRef.current.get(conversationRowHeightCacheKey(conversationId, false))
      if (defaultHeight !== undefined) return defaultHeight
    }
    return fallbackHeight
  }, [conversationRowHeightCacheKey, searchActive])

  const estimateConversationListOffset = useCallback((items: readonly ConversationRowData[], index: number, averageItemLength = CONVERSATION_ROW_ESTIMATED_HEIGHT, cacheSignature = conversationOffsetCacheKey, searchMode = searchActive) => {
    const fallbackHeight = Number.isFinite(averageItemLength) && averageItemLength > 0
      ? averageItemLength
      : CONVERSATION_ROW_ESTIMATED_HEIGHT
    const boundedIndex = Math.max(0, Math.floor(index))
    const offsetCacheKey = `${searchMode ? CONVERSATION_ROW_HEIGHT_CACHE_PREFIX_SEARCH : CONVERSATION_ROW_HEIGHT_CACHE_PREFIX_DEFAULT}:${conversationRowHeightVersionRef.current}:${Math.round(fallbackHeight)}:${cacheSignature}`
    let offsets = conversationListOffsetCacheRef.current.get(offsetCacheKey)
    if (!offsets) {
      offsets = [0]
      for (let rowIndex = 0; rowIndex < items.length; rowIndex += 1) {
        const conversation = items[rowIndex]
        const previousOffset = offsets[rowIndex] ?? 0
        offsets.push(previousOffset + (conversation ? getMeasuredConversationRowHeight(conversation.id, fallbackHeight, searchMode) : fallbackHeight))
      }
      conversationListOffsetCacheRef.current.clear()
      conversationListOffsetCacheRef.current.set(offsetCacheKey, offsets)
    }
    if (boundedIndex <= items.length) return Math.max(0, Math.floor(offsets[boundedIndex] ?? 0))
    const measuredOffset = offsets[items.length] ?? 0
    return Math.max(0, Math.floor(measuredOffset + (boundedIndex - items.length) * fallbackHeight))
  }, [conversationOffsetCacheKey, getMeasuredConversationRowHeight, searchActive])

  const getConversationListItemLayout = useCallback((_data: ArrayLike<ConversationRowData> | null | undefined, index: number) => {
    const boundedIndex = Math.max(0, Math.floor(index))
    const conversation = filteredConversations[boundedIndex]
    const length = conversation
      ? getMeasuredConversationRowHeight(conversation.id, CONVERSATION_ROW_ESTIMATED_HEIGHT, searchActive)
      : CONVERSATION_ROW_ESTIMATED_HEIGHT
    return {
      length,
      offset: estimateConversationListOffset(
        filteredConversations,
        boundedIndex,
        CONVERSATION_ROW_ESTIMATED_HEIGHT,
        filteredConversationOffsetCacheKey,
        searchActive
      ),
      index: boundedIndex,
    }
  }, [estimateConversationListOffset, filteredConversationOffsetCacheKey, filteredConversations, getMeasuredConversationRowHeight, searchActive])

  const handleConversationRowLayout = useCallback((conversationId: string, height: number) => {
    const measuredHeight = Math.ceil(height)
    if (!Number.isFinite(measuredHeight) || measuredHeight <= 0) return
    const cacheKey = conversationRowHeightCacheKey(conversationId)
    if (conversationRowHeightsRef.current.get(cacheKey) === measuredHeight) return
    conversationRowHeightsRef.current.set(cacheKey, measuredHeight)
    conversationRowHeightVersionRef.current += 1
    conversationListOffsetCacheRef.current.clear()
  }, [conversationRowHeightCacheKey])

  const clearActiveConversationScrollFrame = useCallback(() => {
    if (activeConversationScrollFrame.current !== null) cancelAnimationFrame(activeConversationScrollFrame.current)
    activeConversationScrollFrame.current = null
  }, [])

  const clearCurrentConversationVisibilityFrame = useCallback(() => {
    if (currentConversationVisibilityFrame.current !== null) cancelAnimationFrame(currentConversationVisibilityFrame.current)
    currentConversationVisibilityFrame.current = null
  }, [])

  const clearRenameFocusFrame = useCallback(() => {
    if (renameFocusFrame.current !== null) cancelAnimationFrame(renameFocusFrame.current)
    renameFocusFrame.current = null
  }, [])

  const clearListInteractionReleaseTimer = useCallback(() => {
    if (listInteractionReleaseTimer.current) clearTimeout(listInteractionReleaseTimer.current)
    listInteractionReleaseTimer.current = null
  }, [])

  const clearListInteractionFailsafeTimer = useCallback(() => {
    if (listInteractionFailsafeTimer.current) clearTimeout(listInteractionFailsafeTimer.current)
    listInteractionFailsafeTimer.current = null
  }, [])

  const clearListTouchPagerGestureReleaseTimer = useCallback(() => {
    if (listTouchPagerGestureReleaseTimer.current) clearTimeout(listTouchPagerGestureReleaseTimer.current)
    listTouchPagerGestureReleaseTimer.current = null
  }, [])

  const clearScrollTopActionLock = useCallback(() => {
    if (scrollTopActionLockTimer.current) {
      clearTimeout(scrollTopActionLockTimer.current)
      scrollTopActionLockTimer.current = null
    }
    scrollTopActionLockedRef.current = false
    setScrollTopActionLocked(false)
  }, [])

  const lockScrollTopAction = useCallback(() => {
    if (scrollTopActionLockTimer.current) clearTimeout(scrollTopActionLockTimer.current)
    scrollTopActionLockedRef.current = true
    setScrollTopActionLocked(true)
    scrollTopActionLockTimer.current = setTimeout(() => {
      scrollTopActionLockTimer.current = null
      scrollTopActionLockedRef.current = false
      setScrollTopActionLocked(false)
    }, SCROLL_TOP_ACTION_LOCK_MS)
  }, [])

  const clearCurrentConversationActionLock = useCallback(() => {
    if (currentConversationActionLockTimer.current) {
      clearTimeout(currentConversationActionLockTimer.current)
      currentConversationActionLockTimer.current = null
    }
    currentConversationActionLockedRef.current = false
    setCurrentConversationActionLocked(false)
  }, [])

  const lockCurrentConversationAction = useCallback(() => {
    if (currentConversationActionLockTimer.current) clearTimeout(currentConversationActionLockTimer.current)
    currentConversationActionLockedRef.current = true
    setCurrentConversationActionLocked(true)
    currentConversationActionLockTimer.current = setTimeout(() => {
      currentConversationActionLockTimer.current = null
      currentConversationActionLockedRef.current = false
      setCurrentConversationActionLocked(false)
    }, CURRENT_CONVERSATION_ACTION_LOCK_MS)
  }, [])

  const setScrollTopActionVisibility = useCallback((visible: boolean) => {
    if (scrollTopActionVisible.current === visible) return
    scrollTopActionVisible.current = visible
    setShowScrollTopAction(visible)
  }, [])

  const setCurrentConversationActionVisibility = useCallback((visible: boolean) => {
    if (currentConversationActionVisible.current === visible) return
    currentConversationActionVisible.current = visible
    setShowCurrentConversationAction(visible)
  }, [])

  const lockPagerGestureForHistory = useCallback(() => {
    if (!active || pagerGestureLockedByHistoryRef.current) return
    pagerGestureLockedByHistoryRef.current = true
    setPagerGestureLocked?.(true)
  }, [active, setPagerGestureLocked])

  const releasePagerGestureForHistory = useCallback(() => {
    if (!pagerGestureLockedByHistoryRef.current) return
    pagerGestureLockedByHistoryRef.current = false
    setPagerGestureLocked?.(false)
  }, [setPagerGestureLocked])

  const scheduleTouchPagerGestureRelease = useCallback(() => {
    clearListTouchPagerGestureReleaseTimer()
    listTouchPagerGestureReleaseTimer.current = setTimeout(() => {
      listTouchPagerGestureReleaseTimer.current = null
      if (listInteractionActiveRef.current || persistentPagerGestureLockRef.current) return
      releasePagerGestureForHistory()
    }, LIST_TOUCH_PAGER_GESTURE_RELEASE_DELAY_MS)
  }, [clearListTouchPagerGestureReleaseTimer, releasePagerGestureForHistory])

  const resetSearchAfterConversationOpen = useCallback(() => {
    clearSearchResetFrame()
    searchResetKeyRef.current = ''
    searchWasActiveRef.current = false
    searchReturnScrollOffsetRef.current = null
    setSearchInputFocused(false)
    updateSearchQuery('')
    setScrollTopActionVisibility(false)
  }, [clearSearchResetFrame, setScrollTopActionVisibility, updateSearchQuery])

  const applyRelativeTimeRefresh = useCallback(() => {
    setRelativeTimeNow(Date.now())
  }, [])

  const requestRelativeTimeRefresh = useCallback(() => {
    if (listInteractionActiveRef.current) {
      pendingRelativeTimeRefreshRef.current = true
      return
    }
    applyRelativeTimeRefresh()
  }, [applyRelativeTimeRefresh])

  const flushPendingRelativeTimeRefresh = useCallback(() => {
    if (!pendingRelativeTimeRefreshRef.current) return
    pendingRelativeTimeRefreshRef.current = false
    applyRelativeTimeRefresh()
  }, [applyRelativeTimeRefresh])

  const releaseListInteraction = useCallback(() => {
    clearListInteractionReleaseTimer()
    clearListInteractionFailsafeTimer()
    listInteractionActiveRef.current = false
    syncCurrentConversationActionVisibilityRef.current?.()
    flushPendingRelativeTimeRefresh()
    if (!persistentPagerGestureLockRef.current) releasePagerGestureForHistory()
  }, [clearListInteractionFailsafeTimer, clearListInteractionReleaseTimer, flushPendingRelativeTimeRefresh, releasePagerGestureForHistory])

  const beginListInteraction = useCallback(() => {
    clearListInteractionReleaseTimer()
    clearListInteractionFailsafeTimer()
    listInteractionActiveRef.current = true
    lockPagerGestureForHistory()
    listInteractionFailsafeTimer.current = setTimeout(() => {
      listInteractionFailsafeTimer.current = null
      releaseListInteraction()
    }, LIST_INTERACTION_FAILSAFE_MS)
  }, [clearListInteractionFailsafeTimer, clearListInteractionReleaseTimer, lockPagerGestureForHistory, releaseListInteraction])

  const scheduleListInteractionRelease = useCallback(() => {
    clearListInteractionReleaseTimer()
    listInteractionReleaseTimer.current = setTimeout(() => {
      listInteractionReleaseTimer.current = null
      releaseListInteraction()
    }, RELATIVE_TIME_SCROLL_RELEASE_DELAY_MS)
  }, [clearListInteractionReleaseTimer, releaseListInteraction])

  const guardProgrammaticListScroll = useCallback(() => {
    clearListInteractionReleaseTimer()
    clearListInteractionFailsafeTimer()
    listInteractionActiveRef.current = true
    lockPagerGestureForHistory()
    listInteractionFailsafeTimer.current = setTimeout(() => {
      listInteractionFailsafeTimer.current = null
      releaseListInteraction()
    }, PROGRAMMATIC_LIST_SCROLL_GUARD_MS)
  }, [clearListInteractionFailsafeTimer, clearListInteractionReleaseTimer, lockPagerGestureForHistory, releaseListInteraction])

  useEffect(() => {
    return () => {
      clearScrollToIndexRetry()
      clearCurrentConversationVisibilityFrame()
      clearSearchResetFrame()
      clearListInteractionReleaseTimer()
      clearListInteractionFailsafeTimer()
      clearListTouchPagerGestureReleaseTimer()
      clearScrollTopActionLock()
      clearCurrentConversationActionLock()
      persistentPagerGestureLockRef.current = false
      releasePagerGestureForHistory()
    }
  }, [clearCurrentConversationActionLock, clearCurrentConversationVisibilityFrame, clearListInteractionFailsafeTimer, clearListInteractionReleaseTimer, clearListTouchPagerGestureReleaseTimer, clearScrollToIndexRetry, clearScrollTopActionLock, clearSearchResetFrame, releasePagerGestureForHistory])

  useEffect(() => {
    const conversationIds = new Set(conversations.map((conversation) => conversation.id))
    for (const key of conversationRowHeightsRef.current.keys()) {
      const separatorIndex = key.lastIndexOf(':')
      const conversationId = separatorIndex >= 0 ? key.slice(separatorIndex + 1) : key
      if (!conversationIds.has(conversationId)) conversationRowHeightsRef.current.delete(key)
    }
  }, [conversations])

  useEffect(() => {
    if (!active) {
      persistentPagerGestureLockRef.current = false
      releasePagerGestureForHistory()
      return
    }
    persistentPagerGestureLockRef.current = searchInputFocused
    if (searchInputFocused) {
      lockPagerGestureForHistory()
      return
    }
    if (!listInteractionActiveRef.current) releasePagerGestureForHistory()
  }, [active, lockPagerGestureForHistory, releasePagerGestureForHistory, searchInputFocused])

  useEffect(() => {
    if (!active || !conversations.length) return undefined
    requestRelativeTimeRefresh()
    const timer = setInterval(requestRelativeTimeRefresh, RELATIVE_TIME_REFRESH_MS)
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') requestRelativeTimeRefresh()
    })
    return () => {
      clearInterval(timer)
      appStateSubscription.remove()
    }
  }, [active, conversations.length, requestRelativeTimeRefresh])

  const navigateToChat = useCallback((conversationId?: string, messageId?: string) => {
    if (conversationId) {
      router.push({
        pathname: '/chat/[id]',
        params: {
          id: encodeConversationRouteParam(conversationId), returnTo: 'history',
          ...(messageId ? { messageId: encodeURIComponent(messageId) } : {}),
        },
      })
      return
    }
    if (onHome) {
      onHome()
      return
    }
    router.push('/')
  }, [onHome])

  const createConversation = useCallback(() => {
    Keyboard.dismiss()
    setSearchInputFocused(false)
    select(null)
    if (latestQueryRef.current) resetSearchAfterConversationOpen()
    navigateToChat()
  }, [navigateToChat, resetSearchAfterConversationOpen, select])

  const openConversation = useCallback((id: string) => {
    pendingSearchSubmitRef.current = null
    Keyboard.dismiss()
    setSearchInputFocused(false)
    // An unloaded row is selected by the focused detail route after its addressed read succeeds.
    if (useChatStore.getState().conversations.some(conversation => conversation.id === id)) select(id)
    // Press and Enter share the winning excerpt, never a preview index from before ranking.
    const match = searchResults.find(result => result.conversation.id === id)
    navigateToChat(id, match?.messageId)
  }, [navigateToChat, searchResults, select])

  // A row can move between the press (or rename focus) and the next frame.
  // Match against the rows committed to FlashList, not a newer store snapshot.
  const scrollRowsRef = useRef<readonly ConversationRowData[]>([])
  useLayoutEffect(() => {
    scrollRowsRef.current = active && !searchPending && !useOrderedWebResults ? filteredConversations : []
  }, [active, filteredConversations, searchPending, useOrderedWebResults])

  const scrollToHistoryRow = useCallback((id: string, hint: number, viewPosition: number) => {
    if (!listRef.current || latestQueryRef.current.trim() !== trimmedQuery) return
    const rows = scrollRowsRef.current
    const index = rows[hint]?.id === id ? hint : rows.findIndex(row => row.id === id)
    if (index < 0) return
    guardProgrammaticListScroll()
    listRef.current.scrollToIndex({ index, viewPosition, animated: true })
  }, [guardProgrammaticListScroll, trimmedQuery])

  const clearRowScrollFrames = useCallback(() => {
    clearActiveConversationScrollFrame()
    clearRenameFocusFrame()
  }, [clearActiveConversationScrollFrame, clearRenameFocusFrame])

  const keepRenameInputVisible = useCallback((index: number, id: string) => {
    clearRowScrollFrames()
    renameFocusFrame.current = requestAnimationFrame(() => {
      renameFocusFrame.current = null
      scrollToHistoryRow(id, index, 0.32)
    })
  }, [clearRowScrollFrames, scrollToHistoryRow])

  const scheduleScrollToIndexRetry = useCallback((index: number, averageItemLength: number) => {
    clearScrollToIndexRetry()
    const approximateOffset = estimateConversationListOffset(filteredConversations, index, averageItemLength, filteredConversationOffsetCacheKey, searchActive)
    guardProgrammaticListScroll()
    listRef.current?.scrollToOffset({ offset: approximateOffset, animated: true })
    scrollToIndexRetry.current = setTimeout(() => {
      scrollToIndexRetry.current = null
      guardProgrammaticListScroll()
      listRef.current?.scrollToIndex({ index, viewPosition: 0.32, animated: true })
    }, RENAME_SCROLL_RETRY_DELAY_MS)
  }, [clearScrollToIndexRetry, estimateConversationListOffset, filteredConversationOffsetCacheKey, filteredConversations, guardProgrammaticListScroll, searchActive])

  const currentScrollId = active && !searchActive && !searchInputFocused && currentConversationIndex >= 0 ? currentId : null
  useLayoutEffect(() => clearActiveConversationScrollFrame, [clearActiveConversationScrollFrame, currentScrollId])
  useLayoutEffect(() => clearRenameFocusFrame, [active, clearRenameFocusFrame, searchPending, trimmedQuery])

  const scrollToCurrentConversation = useCallback(() => {
    if (currentConversationActionLockedRef.current || !currentScrollId) return
    lockCurrentConversationAction()
    clearRowScrollFrames()
    setCurrentConversationActionVisibility(false)
    activeConversationScrollFrame.current = requestAnimationFrame(() => {
      activeConversationScrollFrame.current = null
      scrollToHistoryRow(currentScrollId, currentConversationIndex, CURRENT_CONVERSATION_SCROLL_VIEW_POSITION)
    })
  }, [clearRowScrollFrames, currentConversationIndex, currentScrollId, lockCurrentConversationAction, scrollToHistoryRow, setCurrentConversationActionVisibility])

  const isConversationIndexLikelyVisible = useCallback((index: number) => {
    if (index < 0) return false
    const currentConversation = conversations[index]
    if (currentConversation && viewableConversationIdsRef.current) {
      return viewableConversationIdsRef.current.has(currentConversation.id)
    }
    const viewportHeight = Math.max(160, height - CONVERSATION_LIST_RESERVED_HEIGHT - insets.bottom)
    const scrollOffset = lastNonSearchScrollOffsetRef.current
    const rowTop = estimateConversationListOffset(conversations, index)
    const rowBottom = rowTop + (currentConversation ? getMeasuredConversationRowHeight(currentConversation.id) : CONVERSATION_ROW_ESTIMATED_HEIGHT)
    return (
      rowBottom >= scrollOffset + CURRENT_CONVERSATION_VISIBLE_MARGIN &&
      rowTop <= scrollOffset + viewportHeight - CURRENT_CONVERSATION_VISIBLE_MARGIN
    )
  }, [conversations, estimateConversationListOffset, getMeasuredConversationRowHeight, height, insets.bottom])

  const syncCurrentConversationActionVisibility = useCallback(() => {
    const visible = (
      active &&
      !searchActive &&
      !searchPending &&
      !listInteractionActiveRef.current &&
      currentConversationIndex >= 0 &&
      !isConversationIndexLikelyVisible(currentConversationIndex)
    )
    setCurrentConversationActionVisibility(visible)
    if (!visible && currentConversationActionLockedRef.current) clearCurrentConversationActionLock()
  }, [active, clearCurrentConversationActionLock, currentConversationIndex, isConversationIndexLikelyVisible, searchActive, searchPending, setCurrentConversationActionVisibility])

  useLayoutEffect(() => {
    syncCurrentConversationActionVisibilityRef.current = syncCurrentConversationActionVisibility
    return () => { syncCurrentConversationActionVisibilityRef.current = null }
  }, [syncCurrentConversationActionVisibility])

  const scheduleCurrentConversationActionVisibilitySync = useCallback(() => {
    if (currentConversationVisibilityFrame.current !== null) return
    currentConversationVisibilityFrame.current = requestAnimationFrame(() => {
      currentConversationVisibilityFrame.current = null
      syncCurrentConversationActionVisibilityRef.current?.()
    })
  }, [])

  const scrollListToOffset = useCallback((offset: number, animated = false) => {
    const targetOffset = Math.max(0, Math.floor(offset))
    clearRowScrollFrames()
    clearScrollToIndexRetry()
    if (animated) guardProgrammaticListScroll()
    if (!searchActive) lastNonSearchScrollOffsetRef.current = targetOffset
    const scrollList = useOrderedWebResults ? webSearchListRef.current : listRef.current
    scrollList?.scrollToOffset({ offset: targetOffset, animated })
    setScrollTopActionVisibility(targetOffset > SCROLL_TOP_ACTION_OFFSET)
    syncCurrentConversationActionVisibility()
  }, [clearRowScrollFrames, clearScrollToIndexRetry, guardProgrammaticListScroll, searchActive, setScrollTopActionVisibility, syncCurrentConversationActionVisibility, useOrderedWebResults])

  const scheduleListScrollToOffset = useCallback((offset: number) => {
    clearSearchResetFrame()
    searchResetFrame.current = requestAnimationFrame(() => {
      searchResetFrame.current = null
      guardProgrammaticListScroll()
      scrollListToOffset(offset, false)
    })
  }, [clearSearchResetFrame, guardProgrammaticListScroll, scrollListToOffset])

  const scheduleListResetToTop = useCallback(() => {
    scheduleListScrollToOffset(0)
  }, [scheduleListScrollToOffset])

  const captureSearchReturnScrollOffset = useCallback(() => {
    if (searchReturnScrollOffsetRef.current !== null) return
    searchReturnScrollOffsetRef.current = lastNonSearchScrollOffsetRef.current
  }, [])

  useEffect(() => {
    if (!deferredNormalizedQuery) {
      searchResetKeyRef.current = ''
      return
    }
    if (searchResetKeyRef.current === deferredNormalizedQuery) return
    searchResetKeyRef.current = deferredNormalizedQuery
    scheduleListResetToTop()
  }, [deferredNormalizedQuery, scheduleListResetToTop])

  useEffect(() => {
    viewableConversationIdsRef.current = null
    syncCurrentConversationActionVisibility()
  }, [currentId, filteredConversations, searchActive, syncCurrentConversationActionVisibility])

  useEffect(() => {
    if (searchActive) {
      clearCurrentConversationVisibilityFrame()
      setScrollTopActionVisibility(false)
      setCurrentConversationActionVisibility(false)
      clearCurrentConversationActionLock()
      return
    }
    syncCurrentConversationActionVisibility()
  }, [clearCurrentConversationActionLock, clearCurrentConversationVisibilityFrame, searchActive, setCurrentConversationActionVisibility, setScrollTopActionVisibility, syncCurrentConversationActionVisibility])

  useEffect(() => {
    if (searchActive) {
      if (!searchWasActiveRef.current) captureSearchReturnScrollOffset()
      searchWasActiveRef.current = true
      return
    }
    if (!searchWasActiveRef.current) return
    const returnOffset = searchReturnScrollOffsetRef.current
    searchWasActiveRef.current = false
    searchReturnScrollOffsetRef.current = null
    if (returnOffset !== null) scheduleListScrollToOffset(returnOffset)
  }, [captureSearchReturnScrollOffset, scheduleListScrollToOffset, searchActive])

  const handleSearchChange = useCallback((value: string) => {
    clearCurrentConversationVisibilityFrame()
    if (value.trim().length > 0 && !searchWasActiveRef.current) captureSearchReturnScrollOffset()
    updateSearchQuery(value)
  }, [captureSearchReturnScrollOffset, clearCurrentConversationVisibilityFrame, updateSearchQuery])

  const handleSearchFocus = useCallback(() => {
    clearRowScrollFrames()
    clearCurrentConversationVisibilityFrame()
    // Returning to edit after native submit withdraws the queued open, not the search.
    pendingSearchSubmitRef.current = null
    setSearchInputFocused(true)
    setScrollTopActionVisibility(false)
    setCurrentConversationActionVisibility(false)
  }, [clearCurrentConversationVisibilityFrame, clearRowScrollFrames, setCurrentConversationActionVisibility, setScrollTopActionVisibility])

  const handleSearchBlur = useCallback(() => {
    // Native Search blurs on submit. On Web, leaving the input withdraws only the queued open.
    if (Platform.OS === 'web') pendingSearchSubmitRef.current = null
    setSearchInputFocused(false)
    setScrollTopActionVisibility(!hasSearchInput && lastNonSearchScrollOffsetRef.current > SCROLL_TOP_ACTION_OFFSET)
    if (!hasSearchInput) syncCurrentConversationActionVisibility()
  }, [hasSearchInput, setScrollTopActionVisibility, syncCurrentConversationActionVisibility])

  const clearSearch = useCallback(() => {
    clearSearchResetFrame()
    searchResetKeyRef.current = ''
    const returnOffset = searchReturnScrollOffsetRef.current
    updateSearchQuery('')
    setSearchInputFocused(true)
    searchInputRef.current?.focus()
    if (!searchWasActiveRef.current && returnOffset !== null) {
      searchReturnScrollOffsetRef.current = null
      scheduleListScrollToOffset(returnOffset)
      return
    }
    if (!searchWasActiveRef.current) {
      setScrollTopActionVisibility(lastNonSearchScrollOffsetRef.current > SCROLL_TOP_ACTION_OFFSET)
      syncCurrentConversationActionVisibility()
    }
  }, [clearSearchResetFrame, scheduleListScrollToOffset, setScrollTopActionVisibility, syncCurrentConversationActionVisibility, updateSearchQuery])

  const handleListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offset = event.nativeEvent.contentOffset.y
    if (!searchActive) lastNonSearchScrollOffsetRef.current = Math.max(0, offset)
    if (offset <= 12 && scrollTopActionLockedRef.current) clearScrollTopActionLock()
    setScrollTopActionVisibility(!searchActive && offset > SCROLL_TOP_ACTION_OFFSET)
    if (!searchActive) scheduleCurrentConversationActionVisibilitySync()
  }, [clearScrollTopActionLock, scheduleCurrentConversationActionVisibilitySync, searchActive, setScrollTopActionVisibility])

  const handleListTouchStart = useCallback(() => {
    clearListTouchPagerGestureReleaseTimer()
    lockPagerGestureForHistory()
  }, [clearListTouchPagerGestureReleaseTimer, lockPagerGestureForHistory])

  const handleListTouchEnd = useCallback(() => {
    scheduleTouchPagerGestureRelease()
  }, [scheduleTouchPagerGestureRelease])

  const handleListScrollBeginDrag = useCallback(() => {
    clearRowScrollFrames()
    beginListInteraction()
  }, [beginListInteraction, clearRowScrollFrames])

  const handleListScrollEndDrag = useCallback(() => {
    scheduleListInteractionRelease()
  }, [scheduleListInteractionRelease])

  const handleListMomentumScrollBegin = useCallback(() => {
    beginListInteraction()
  }, [beginListInteraction])

  const handleListMomentumScrollEnd = useCallback(() => {
    releaseListInteraction()
  }, [releaseListInteraction])

  const handleListViewableItemsChanged = useCallback((viewableItems: ViewToken<ConversationRowData>[], fromWebSearch: boolean, changed?: ViewToken<ConversationRowData>[]) => {
    if (!active || fromWebSearch !== useOrderedWebResults) return

    function isCurrentPosition({ item, index, key }: ViewToken<ConversationRowData>) {
      return item != null && index != null && Number.isInteger(index) && index >= 0 && filteredConversations[index] === item &&
        (!fromWebSearch || key === webSearchResultKey(item))
    }

    const visibleIds = searchActive ? null : new Set<string>()
    let first = Infinity
    let last = -1
    for (const token of viewableItems) {
      const { item, index, isViewable } = token
      if (!isViewable || item == null) continue
      // Browsing actions care about identity; positional feedback also needs the current index.
      visibleIds?.add(item.id)
      if (index == null || !isCurrentPosition(token)) continue
      first = Math.min(first, index)
      last = Math.max(last, index)
    }

    if (visibleIds) {
      viewableConversationIdsRef.current = visibleIds
      syncCurrentConversationActionVisibility()
    }
    if (last >= 0) {
      const start = first + 1
      const end = last + 1
      setVisibleConversationRange((current) => current?.data === filteredConversations &&
        current.searchActive === searchActive && current.start === start && current.end === end
        ? current : { data: filteredConversations, searchActive, start, end })
    } else if (viewableItems.length === 0 && (!fromWebSearch || changed?.some(isCurrentPosition))) {
      // An empty Web report from the preview must not clear the measured result range.
      setVisibleConversationRange(null)
    }
  }, [active, filteredConversations, searchActive, syncCurrentConversationActionVisibility, useOrderedWebResults, webSearchResultKey])

  const listViewabilityRef = useRef<typeof handleListViewableItemsChanged | null>(null)
  useLayoutEffect(() => {
    listViewabilityRef.current = handleListViewableItemsChanged
    return () => { listViewabilityRef.current = null }
  }, [handleListViewableItemsChanged])
  const handleFlashListViewability = useCallback(({ viewableItems }: { viewableItems: ViewToken<ConversationRowData>[] }) => {
    listViewabilityRef.current?.(viewableItems, false)
  }, [])
  const handleWebSearchViewability = useCallback<NonNullable<FlatListProps<ConversationRowData>['onViewableItemsChanged']>>(({ viewableItems, changed }) => {
    // FlatList keeps its callback and can call it before the screen's layout effect commits the new rows.
    queueMicrotask(() => listViewabilityRef.current?.(viewableItems, true, changed))
  }, [])

  useEffect(() => {
    if (active && !useOrderedWebResults && !searchPending && !searchIncomplete && filteredConversations.length >= LIST_END_FEEDBACK_MIN_COUNT) {
      // FlashList may otherwise suppress a new report when the visible indices have not moved.
      listRef.current?.recomputeViewableItems()
    }
  }, [active, filteredConversations, searchIncomplete, searchPending, useOrderedWebResults])

  const scrollToTop = useCallback(() => {
    if (scrollTopActionLockedRef.current) return
    lockScrollTopAction()
    scrollListToOffset(0, true)
  }, [lockScrollTopAction, scrollListToOffset])

  const finishFirstSearchResultOpen = useCallback((feedbackQuery: string) => {
    pendingSearchSubmitRef.current = null
    const firstCurrentSearchMatch = filteredConversations[0]
    if (firstCurrentSearchMatch) {
      openConversation(firstCurrentSearchMatch.id)
      return
    }
    setSearchInputFocused(true)
    searchInputRef.current?.focus()
    dialog.toast({
      title: t('conversation.noSearchResults'),
      message: t('conversation.noSearchSubmitFeedback', { query: feedbackQuery }),
      tone: 'amber',
      durationMs: 2600,
    })
  }, [dialog, filteredConversations, openConversation, t])

  useEffect(() => {
    const pendingSubmit = pendingSearchSubmitRef.current
    if (!pendingSubmit) return
    if (!active || pendingSubmit.context !== searchContext) {
      pendingSearchSubmitRef.current = null
      return
    }
    if (pendingSubmit.normalized !== normalizedQuery || searchPending) return
    if (searchIncomplete) {
      pendingSearchSubmitRef.current = null
      return
    }
    finishFirstSearchResultOpen(pendingSubmit.label)
  }, [active, finishFirstSearchResultOpen, normalizedQuery, searchContext, searchIncomplete, searchPending])

  const openFirstSearchResult = useCallback(() => {
    if (!active) return
    const label = latestQueryRef.current.trim()
    if (!label) {
      clearSearch()
      return
    }
    const normalized = normalizeSearchText(label)
    if (normalized !== normalizedQuery || searchPending) {
      pendingSearchSubmitRef.current = { normalized, label, context: searchContext }
      return
    }
    if (!searchIncomplete) finishFirstSearchResultOpen(label)
  }, [active, clearSearch, finishFirstSearchResultOpen, normalizedQuery, searchContext, searchIncomplete, searchPending])

  const renderConversationRow = useCallback(
    ({ item, index }: { item: ConversationRowData; index: number }) => {
      // Format only virtualized rows, and never borrow a match from another row or snapshot.
      const result = active && searchActive ? searchResults[index] : undefined
      const searchMatch = result?.conversation === item ? result : undefined
      const fieldLabel = searchMatch ? t(historySearchFieldLabel(searchMatch.field)) : undefined
      return (
        <ConversationRow
          key={item.id}
          conversation={item}
          index={index}
          themeId={canonicalThemeId}
          active={item.id === currentId}
          interactionDisabled={!active || searchPending}
          onOpen={openConversation}
          onRenamed={searchActive ? refreshSearchAfterRename : undefined}
          // The browser reveals the focused input in the ordered Web list.
          onRenameFocus={useOrderedWebResults ? undefined : keepRenameInputVisible}
          onLayoutHeight={handleConversationRowLayout}
          searchMatchSummary={searchMatch?.preview}
          searchMatchFieldLabel={fieldLabel}
          searchMatchAccessibilitySummary={searchMatch ? t('conversation.searchMatchSummary', { field: fieldLabel, value: searchMatch.preview }) : undefined}
          now={relativeTimeNow}
        />
      )
    },
    [active, canonicalThemeId, currentId, handleConversationRowLayout, keepRenameInputVisible, openConversation, refreshSearchAfterRename, relativeTimeNow, searchActive, searchPending, searchResults, t, useOrderedWebResults]
  )

  const renderOrderedWebResult = useCallback<NonNullable<FlatListProps<ConversationRowData>['renderItem']>>((info) => (
    <View role="listitem" {...(!searchPending && !searchIncomplete ? {
      'aria-posinset': info.index + 1,
      'aria-setsize': filteredConversations.length,
    } : {})}>
      {renderConversationRow(info)}
    </View>
  ), [filteredConversations.length, renderConversationRow, searchIncomplete, searchPending])

  const historyHeader = (
    <WorkspaceHeader compact testID="conversation-history-header"
      title={historyTitle}
      leading={appNavigation ? <AppNavigationButton /> : !shellNavigation ? (
        <AnimatedNavigationTrigger
          variant="iconButton"
          label={t('common.backToChat')}
          glyph="back"
          onNavigate={onResumeConversation ?? (() => navigateToChat())}
          color={colors.text}
        />
      ) : undefined}
      trailing={
        <>
        <PageFeedbackIndicator compact />
        <AnimatedNavigationTrigger
          variant="iconButton"
           label={newConversationLabel}
           glyph="new-chat"
           tone="mint"
           onNavigate={createConversation}
           color={colors.ui.control.primaryForeground}
          style={{
            width: primaryActionSize,
            height: primaryActionSize,
            borderRadius: colors.ui.radius.controlLarge,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: colors.ui.control.primaryBackground,
            borderWidth: subtleBorderWidth,
            borderColor: colors.ui.control.primaryBorder,
            shadowColor: colors.ui.control.shadow,
            shadowOpacity: 0,
            shadowRadius: colors.ui.monet ? colors.ui.control.primaryShadowRadius : 0,
            shadowOffset: { width: 0, height: colors.ui.monet ? colors.ui.control.primaryShadowOffset : 0 },
            elevation: colors.ui.monet ? 1 : 0,
          }}
        />
        </>
      }
    />
  )

  const historySearch = historyKnownEmpty && !hasRawSearchInput && !searchInputFocused ? null : (
    <View style={{ gap: 10 }}>
      <IsleSearchField
        inputRef={searchInputRef}
        value={query}
        onChangeText={handleSearchChange}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        blurOnSubmit={Platform.OS !== 'web'}
        onSubmitEditing={openFirstSearchResult}
        onKeyPress={Platform.OS === 'web' && active && hasRawSearchInput ? event => {
          const key = event.nativeEvent
          if (key.key !== 'Escape' || ('isComposing' in key && key.isComposing) || ('keyCode' in key && key.keyCode === 229)) return
          event.preventDefault()
          clearSearch()
        } : undefined}
        onFocus={handleSearchFocus}
        onBlur={handleSearchBlur}
        placeholder={t('conversation.searchConversations')}
        accessibilityLabel={t('conversation.searchConversations')}
        accessibilityHint={t('conversation.searchConversationsAccessibilityHint')}
        accessibilityState={searchPending ? { busy: true } : undefined}
        aria-busy={Platform.OS === 'web' && searchPending ? true : undefined}
        accessibilityValue={searchInputAccessibilityValue}
        pending={searchPending}
        pendingAccessibilityLabel={t('conversation.searchPendingForQuery', { query: trimmedQuery })}
        clearAccessibilityLabel={t('common.clearSearch')}
        clearAccessibilityHint={t('common.clearSearchHint')}
        onClear={clearSearch}
        compact={compact}
        containerStyle={{
          flex: 1,
          minWidth: 0,
        }}
      />
    </View>
  )

  const listReadFailed = searchActive ? searchFailed : historyPageFailed
  const listWarning = listReadFailed
    ? t(searchActive
      ? searchHistoryChanged ? 'conversation.searchHistoryChanged' : 'conversation.searchHistoryIncomplete'
      : hasLoadedHistoryPage ? 'conversation.historyPageFailed' : 'conversation.historyInitialReadFailed')
    : searchIncomplete ? t('conversation.searchRecordsSkipped') : ''
  const refreshSearchAction = active && searchActive && !listReadFailed ? (
    <IsleButton compact label={t('conversation.refreshSearch')} disabled={searchPending}
      onPress={() => {
        pendingSearchSubmitRef.current = null
        refreshSearch()
      }} />
  ) : null
  const historySummary = listWarning ? (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 4, marginTop: 8 }}>
      <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ flexShrink: 1, color: listReadFailed ? colors.ui.tone.danger.foreground : colors.ui.tone.warning.foreground }}>
        {listWarning}
      </Text>
      {listReadFailed ? <IsleButton compact label={t('common.retry')}
        onPress={searchActive ? retrySearch : () => { void loadMoreConversations({ retry: true }) }} /> : refreshSearchAction}
    </View>
  ) : showHistoryListSummary && listSummaryDisplayLabel ? (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 4, marginTop: 8 }}>
      <Text
        accessibilityLabel={listSummaryAccessibilityLabel || undefined}
        accessibilityLiveRegion={searchActive || searchPending ? 'polite' : 'none'}
        style={{
          flexShrink: 1,
          color: colors.textTertiary,
          fontSize: 12,
          lineHeight: 16,
          paddingHorizontal: 2,
          fontWeight: '500',
        }}
      >
        {searchPending ? t('conversation.searchPending') : t('conversation.matchCount', { count: filteredConversations.length })}
      </Text>
      {refreshSearchAction}
    </View>
  ) : null

  const listProps = {
    data: filteredConversations,
    extraData: conversationListExtraData,
    accessibilityRole: 'list',
    accessibilityLabel: historyTitle,
    accessibilityState: listAccessibilityState,
    'aria-busy': Platform.OS === 'web' && listPending ? true : undefined,
    accessibilityValue: listAccessibilityValue,
    keyExtractor: (item) => item.id,
    keyboardShouldPersistTaps: 'handled',
    // RN Web also dismisses on programmatic scrolls when resetting or restoring the list.
    keyboardDismissMode: Platform.OS === 'web' ? 'none' : 'on-drag',
    automaticallyAdjustKeyboardInsets: true,
    onTouchStart: handleListTouchStart,
    onTouchEnd: handleListTouchEnd,
    onTouchCancel: handleListTouchEnd,
    onScroll: handleListScroll,
    onScrollBeginDrag: handleListScrollBeginDrag,
    onScrollEndDrag: handleListScrollEndDrag,
    onMomentumScrollBegin: handleListMomentumScrollBegin,
    onMomentumScrollEnd: handleListMomentumScrollEnd,
    viewabilityConfig: listViewabilityConfig,
    scrollEventThrottle: 16,
    contentContainerStyle: { paddingHorizontal: listHorizontalPadding, paddingBottom: listBottomPadding },
    ListEmptyComponent: listReadFailed || searchIncomplete ? null : trimmedQuery
      ? searchPending
        ? <HistoryEmptyStateFrame themeId={canonicalThemeId} tokens={historyVisualTokens} kind="search-pending" title={t('common.loading')} />
        : <HistoryEmptyStateFrame themeId={canonicalThemeId} tokens={historyVisualTokens} kind="search-empty"
          title={t('conversation.noSearchResults')} actionLabel={t('common.clearSearch')} onAction={clearSearch} />
      : historyBrowsePending
        ? <HistoryEmptyStateFrame themeId={canonicalThemeId} tokens={historyVisualTokens} kind="history-pending" title={t('common.loading')} />
        : <HistoryEmptyStateFrame themeId={canonicalThemeId} tokens={historyVisualTokens} kind="history-empty"
          title={t('conversation.emptyHistory')} actionLabel={t('chat.newConversation')} onAction={createConversation} />,
    ListFooterComponent: listFooter,
    renderItem: renderConversationRow,
  } satisfies FlatListProps<ConversationRowData>

  return (
    <KeyboardAvoidingView testID="conversation-history-screen" behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={{ flex: 1, width: '100%', maxWidth: WORKSPACE_LIST_MAX_WIDTH, alignSelf: 'center' }}>
      <HistoryHeaderFrame
        themeId={canonicalThemeId}
        tokens={historyVisualTokens}
        compact={compact}
        shellNavigation={shellNavigation}
        conversationCount={conversations.length}
        sectionLabel={historyTitle}
        documentPath={historyTitle}
        header={historyHeader}
        search={historySearch}
        summary={historySummary}
      />
      <PageFeedbackRegion style={{ marginHorizontal: 14, marginBottom: 8 }} />
      {failedDraft ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginHorizontal: 14, marginBottom: 8 }}>
          <View style={{ flex: 1, minWidth: 140 }}>
            {failedDraft.title ? <Text numberOfLines={1} style={{ color: colors.text }}>{failedDraft.title}</Text> : null}
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: colors.ui.tone.warning.foreground }}>
              {t('chat.pendingSendNotSaved')}
            </Text>
          </View>
          <IsleButton compact label={t('common.edit')} onPress={() => {
            // Only the focused route should acknowledge recovery, not a navigation request.
            if (useChatStore.getState().failedDraftIds.includes(failedDraft.id)) navigateToChat(failedDraft.id)
          }} />
        </View>
      ) : null}
      {webListDescription ? (
        <Text nativeID={listDescriptionId} testID="history-list-description" style={{ display: 'none' }}>{webListDescription}</Text>
      ) : null}
      <RetainedWebContent active={active && !useOrderedWebResults}>
        <FlashList {...listProps} ref={listRef} indicatorStyle={scrollIndicatorStyle}
          aria-describedby={webListDescription ? listDescriptionId : undefined}
          maintainVisibleContentPosition={listMaintainVisibleContentPosition}
          onViewableItemsChanged={handleFlashListViewability}
          onEndReached={active && !searchActive && hasLoadedHistoryPage && historyHasMore && !historyPageFailed ? () => { void loadMoreConversations() } : undefined}
          onEndReachedThreshold={0.5}
          drawDistance={LIST_DRAW_DISTANCE}
        />
      </RetainedWebContent>
      {/* Recycled FlashList holders can move visually without moving in Web DOM or Tab order. */}
      {useOrderedWebResults ? (
        <RetainedWebContent active={active}>
          <AppFlatList {...listProps} ref={webSearchListRef}
            aria-describedby={webListDescription ? listDescriptionId : undefined}
            keyExtractor={webSearchResultKey}
            renderItem={renderOrderedWebResult}
            CellRendererComponent={HistorySearchWebCell}
            initialNumToRender={LIST_INITIAL_RENDER_COUNT}
            maxToRenderPerBatch={LIST_RENDER_BATCH_SIZE}
            windowSize={LIST_WINDOW_SIZE}
            onViewableItemsChanged={handleWebSearchViewability}
          />
        </RetainedWebContent>
      ) : null}
      {currentConversationActionAvailable ? (
        <View pointerEvents="box-none" style={{ position: 'absolute', right: listHorizontalPadding, bottom: scrollTopActionBottom, zIndex: 20 }}>
          <IslePressable
            haptic={!currentConversationActionLocked}
            disabled={currentConversationActionLocked}
            onPress={currentConversationActionLocked ? undefined : scrollToCurrentConversation}
            accessibilityRole="button"
            accessibilityLabel={t('conversation.scrollToCurrent')}
            accessibilityHint={currentConversationActionAccessibilityHint}
            accessibilityState={currentConversationActionAccessibilityState}
            accessibilityValue={currentConversationActionAccessibilityValue}
            hitSlop={ICON_ACTION_HIT_SLOP}
            style={{
              width: SCROLL_TOP_ACTION_SIZE,
              height: SCROLL_TOP_ACTION_SIZE,
              borderRadius: 8,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: colors.ui.control.primaryBackground,
              borderWidth: subtleBorderWidth,
              borderColor: colors.ui.control.primaryBorder,
              opacity: currentConversationActionLocked ? 0.64 : 1,
            }}
          >
            <AppIcon name="message" color={colors.ui.control.primaryForeground} size={17} strokeWidth={appIconStroke.strong} />
          </IslePressable>
        </View>
      ) : null}
      {scrollTopActionAvailable ? (
        <View
          pointerEvents="box-none"
          style={{
            position: 'absolute',
            right: listHorizontalPadding,
            bottom: scrollTopActionBottom + (currentConversationActionAvailable ? SCROLL_TOP_ACTION_SIZE + FLOATING_HISTORY_ACTION_GAP : 0),
            zIndex: 20,
          }}
        >
          <IslePressable
            haptic={!scrollTopActionLocked}
            disabled={scrollTopActionLocked}
            onPress={scrollTopActionLocked ? undefined : scrollToTop}
            accessibilityRole="button"
            accessibilityLabel={t('common.scrollToTop')}
            accessibilityHint={scrollTopActionAccessibilityHint}
            accessibilityState={scrollTopActionAccessibilityState}
            hitSlop={ICON_ACTION_HIT_SLOP}
            style={{
              width: SCROLL_TOP_ACTION_SIZE,
              height: SCROLL_TOP_ACTION_SIZE,
              borderRadius: colors.ui.radius.controlMiddle,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: floatingSecondarySurface,
              borderWidth: subtleBorderWidth,
              borderColor: floatingSecondaryBorder,
              shadowColor: colors.shadowTint,
              shadowOpacity: floatingSecondaryShadowOpacity,
              shadowRadius: floatingSecondaryShadowRadius,
              shadowOffset: { width: 0, height: floatingSecondaryShadowOffset },
              elevation: colors.ui.monet && floatingSecondaryShadowOpacity > 0 ? 1 : 0,
              opacity: scrollTopActionLocked ? 0.64 : 1,
            }}
          >
            <AppIcon name="arrow-up" color={colors.textSecondary} size={17} strokeWidth={appIconStroke.bold} />
          </IslePressable>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  )
}

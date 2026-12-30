import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { router, Stack } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { createInstance } from 'i18next'
import { Platform, Text, type FlatListProps, type ViewProps } from 'react-native'
import { ConversationRenameDrafts } from '@/components/conversations/ConversationRenameDrafts'
import { ConversationsScreenContent } from './ConversationsScreenContent'
import en from '@/i18n/resources/en.json'
import zhCN from '@/i18n/resources/zh-CN.json'
import type { ConversationHistoryPage, ConversationHistoryPageInput, ConversationSearchPage, ConversationSearchPageInput, ConversationStorePersistencePort } from '@/modules/conversations'
import { ConversationSearchChangedError } from '@/modules/conversations'
import {
  bindConversationStorePersistence, deleteConversationRecord, notifyConversationEditorInvalidation,
  releaseConversationStorePersistence, replaceConversationRecords,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import ConversationRoute from '../../../app/chat/[id]'

const mockToast = jest.fn()
const mockScrollToIndex = jest.fn()
const mockLoadHistorySearchPage = jest.fn<Promise<ConversationSearchPage>, [input?: ConversationSearchPageInput]>()
const mockFormatSearchSummary = jest.fn((field?: string, value?: string) => `${field}: ${value}`)
const mockOnWebSearchCellFocus = jest.fn()
const mockOnWebSearchCellLayout = jest.fn()
const mockHistoryI18n = createInstance()
let mockHistoryProviders: AIProvider[] = []
let mockWebSearchWindowSize: number | undefined
let mockOnWebSearchLayout: ((props: MockListProps) => void) | undefined
type TranslationValues = { field?: string; value?: string; count?: number; total?: number; start?: number; end?: number }
const mockDefaultTranslate = (key: string, values?: TranslationValues) =>
  key === 'conversation.searchMatchSummary' ? mockFormatSearchSummary(values?.field, values?.value)
    : key === 'conversation.searchResultCountForQuery' ? `${values?.count} of ${values?.total} conversations`
      : key === 'conversation.visibleSearchResultRange' ? `Showing ${values?.start}-${values?.end} / ${values?.total} results` : key
const mockAlternateTranslate = (key: string, values?: TranslationValues) => key === 'conversation.searchMatchTitle'
  ? 'Title match' : mockDefaultTranslate(key, values)
let mockTranslate = mockDefaultTranslate
jest.mock('expo-router', () => {
  const actual = jest.requireActual<typeof import('expo-router')>('expo-router')
  return { ...actual, router: { ...actual.router, push: jest.fn(), dismissTo: jest.fn() } }
})
jest.mock('@/presentation/app-shell/AppNavigationContext', () => ({ useAppNavigation: () => null }))
jest.mock('@/presentation/app-shell/AppNavigationButton', () => ({ AppNavigationButton: () => null }))
jest.mock('@/presentation/layout/WorkspaceHeader', () => ({ WorkspaceHeader: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({
  AnimatedNavigationTrigger: () => null,
  useNavigationTrigger: (callback: () => void) => ({ active: false, trigger: callback }),
}))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/components/chat/ChatWorkspace', () => ({ ChatWorkspace: ({ conversation, focusMessageId }: { conversation: Conversation; focusMessageId?: string }) => {
  const { Text } = require('react-native')
  const { useChatMessageFocus } = jest.requireActual<typeof import('@/components/chat/chatMessageFocus')>('@/components/chat/chatMessageFocus')
  const { target } = useChatMessageFocus(conversation, focusMessageId)
  return <>
    <Text testID="opened-history-conversation">{conversation.title}</Text>
    {focusMessageId ? <Text testID="opened-history-message">{JSON.stringify([target?.message.id, target?.rowId])}</Text> : null}
  </>
} }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: { children: React.ReactNode }) => children }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/PageFeedback', () => ({
  PageFeedbackBoundary: require('react').Fragment, PageFeedbackIndicator: () => null, PageFeedbackRegion: () => null,
}))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }),
}))
jest.mock('@/hooks/useAppScrollIndicatorStyle', () => ({ useAppScrollIndicatorStyle: () => 'default' }))
jest.mock('@/store/settingsStore', () => {
  const state = { get providers() { return mockHistoryProviders }, settings: {} }
  return { useSettingsStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }) }
})
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: mockHistoryI18n }) }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  const Button = ({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled}><Text>{label}</Text></Pressable>
  )
  return {
    ISLE_MIN_TOUCH_TARGET: 44, IslePressable: Pressable, IsleButton: Button,
    IsleSearchField: ({ accessibilityLabel, value, onChangeText, onSubmitEditing, blurOnSubmit, onFocus, onBlur, onKeyPress,
      'aria-busy': ariaBusy }: React.ComponentProps<typeof TextInput>) => (
      <TextInput {...{ accessibilityLabel, value, onChangeText, onSubmitEditing, blurOnSubmit, onFocus, onBlur, onKeyPress }} aria-busy={ariaBusy} />
    ),
    IsleEmptyState: ({ title }: { title: string }) => <Text>{title}</Text>,
    useIsleDialog: () => ({ toast: mockToast }),
  }
})
type RowData = React.ComponentProps<typeof import('@/components/conversations/ConversationRow').ConversationRow>['conversation']
type MockListProps = Pick<ViewProps, 'accessibilityRole' | 'accessibilityLabel' | 'accessibilityState' | 'accessibilityValue' | 'aria-busy'> &
  Pick<FlatListProps<RowData>, 'keyboardDismissMode' | 'onScrollBeginDrag' | 'onScrollEndDrag' | 'onMomentumScrollBegin' | 'onMomentumScrollEnd'> & {
  data: RowData[]; renderItem: (args: { item: RowData; index: number }) => React.ReactNode
  ListEmptyComponent?: React.ReactNode; onEndReached?: () => void
  CellRendererComponent?: FlatListProps<RowData>['CellRendererComponent']
  keyExtractor?: FlatListProps<RowData>['keyExtractor']
  onViewableItemsChanged?: FlatListProps<RowData>['onViewableItemsChanged']
  'aria-describedby'?: string
}

function mockHistoryList({ data, renderItem, ListEmptyComponent, CellRendererComponent, onEndReached, onViewableItemsChanged, ...props }: MockListProps, testID: string,
  window?: { start: number; size: number; onScroll: FlatListProps<RowData>['onScroll'] }) {
  const { View } = require('react-native')
  const { accessibilityRole, accessibilityLabel, accessibilityState, accessibilityValue, 'aria-busy': ariaBusy, 'aria-describedby': describedBy } = props
  const { onScrollBeginDrag, onScrollEndDrag, onMomentumScrollBegin, onMomentumScrollEnd } = props
  const start = window?.start ?? 0
  const visible = window ? data.slice(start, start + window.size) : data
  return <View {...{ accessibilityRole, accessibilityLabel, accessibilityState, accessibilityValue, onEndReached, onViewableItemsChanged, data, keyExtractor: props.keyExtractor }}
    {...{ keyboardDismissMode: props.keyboardDismissMode, onScrollBeginDrag, onScrollEndDrag, onMomentumScrollBegin, onMomentumScrollEnd }}
    {...(window ? { onScroll: window.onScroll } : {})} testID={testID} aria-busy={ariaBusy} aria-describedby={describedBy}>
    {data.length ? visible.map((item, offset) => {
      const index = start + offset
      const content = renderItem({ item, index })
      return CellRendererComponent ? (
        <CellRendererComponent key={item.id} cellKey={item.id} item={item} index={index} style={undefined}
          onFocusCapture={event => mockOnWebSearchCellFocus(item.id, event)}
          onLayout={event => mockOnWebSearchCellLayout(item.id, event)}>
          {content}
        </CellRendererComponent>
      ) : <View key={item.id}>{content}</View>
    }) : ListEmptyComponent}
  </View>
}

function webHistoryDescription(screen: Awaited<ReturnType<typeof render>>) {
  const description = screen.getByTestId('history-list-description', { includeHiddenElements: true })
  expect(screen.getByTestId('web-history-search-list')).toHaveProp('aria-describedby', description.props.nativeID)
  return description
}

const mockRowHeight = 100

function MockWebSearchList(props: MockListProps) {
  const { useLayoutEffect, useState } = require('react') as typeof import('react')
  const [start, setStart] = useState(0)
  useLayoutEffect(() => { mockOnWebSearchLayout?.(props) }, [props])
  return mockHistoryList(props, 'web-history-search-list', mockWebSearchWindowSize === undefined ? undefined : {
    start, size: mockWebSearchWindowSize,
    onScroll: event => setStart(Math.floor(event.nativeEvent.contentOffset.y / mockRowHeight)),
  })
}

jest.mock('@shopify/flash-list', () => ({
  FlashList: function MockFlashList({ ref, ...props }: MockListProps & { ref?: React.Ref<unknown> }) {
    const { useImperativeHandle } = require('react') as typeof import('react')
    useImperativeHandle(ref, () => ({ scrollToIndex: mockScrollToIndex, scrollToOffset: jest.fn(), recomputeViewableItems: jest.fn() }), [])
    return mockHistoryList(props, 'history-list')
  },
}))
jest.mock('@/components/ui/AppScrollView', () => ({
  FlatList: MockWebSearchList,
}))
jest.mock('@/components/conversations/ConversationRow', () => ({ ConversationRow: ({
  conversation, index, onRenameFocus, onOpen, interactionDisabled, searchMatchSummary, searchMatchAccessibilitySummary,
}: React.ComponentProps<typeof import('@/components/conversations/ConversationRow').ConversationRow>) => {
  const { Pressable, Text } = require('react-native')
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={conversation.title} disabled={interactionDisabled}
      onPress={() => onOpen?.(conversation.id)} onLongPress={() => onRenameFocus?.(index, conversation.id)}>
      <Text testID={`history-row-title-${conversation.id}`}>{conversation.title}</Text>
      {conversation.preview ? <Text testID={`history-row-preview-${conversation.id}`}>{conversation.preview}</Text> : null}
      {conversation.status ? <Text testID={`history-row-status-${conversation.id}`}>{conversation.status}</Text> : null}
    </Pressable>
    {searchMatchSummary ? <Text testID={`search-preview-${conversation.id}`} accessibilityLabel={searchMatchAccessibilitySummary}>{searchMatchSummary}</Text> : null}
  </>
} }))

function record(id: string, title: string): Conversation {
  return { id, title, providerId: null, model: null, systemPrompt: '', temperature: 0.7, maxTokens: 512,
    messages: [], createdAt: 1, updatedAt: 1 }
}

function message(id: string, content: string, responseText?: string): Conversation['messages'][number] {
  return { id, role: 'assistant', content, responseText, status: 'done', timestamp: 1 }
}

function deferredPage() {
  let resolve!: (page: ConversationSearchPage) => void
  let reject!: (error: Error) => void
  const promise = new Promise<ConversationSearchPage>((complete, fail) => { resolve = complete; reject = fail })
  return { promise, resolve, reject }
}

const recent = record('recent', 'Recent notes')
const browsing = [recent]
const target = record('target', 'Archived plan')
const partial = record('partial', 'Archived summary')
const searchNextCursor = 'search-next-page'
const historyCursor = 'browse-next-page'
const searchLabel = 'conversation.searchConversations'
const loadHistoryPage = jest.fn<Promise<ConversationHistoryPage>, [input?: ConversationHistoryPageInput]>()
let persistence: ConversationStorePersistencePort & { loadSearchPage: typeof mockLoadHistorySearchPage }

function searchPage(conversations: Conversation[], nextCursor?: string, unreadable = 0): ConversationSearchPage {
  return { conversations, hasMore: nextCursor !== undefined, nextCursor, unreadable }
}

function searchCursors() {
  return mockLoadHistorySearchPage.mock.calls.map(([input]) => input?.cursor)
}

function expectBrowsingUnchanged(conversations = browsing) {
  expect(loadHistoryPage).not.toHaveBeenCalled()
  const store = useChatStore.getState()
  expect(store.conversations).toBe(conversations)
  expect(store).toMatchObject({ historyCursor, historyHasMore: true, historyLoadingMore: false, historyPageFailed: false })
}

beforeAll(async () => {
  await mockHistoryI18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: en }, 'zh-CN': { translation: zhCN } } })
})
beforeEach(() => {
  mockHistoryProviders = []
  mockToast.mockClear()
  mockScrollToIndex.mockClear()
  mockLoadHistorySearchPage.mockReset()
  jest.mocked(router.push).mockClear()
  loadHistoryPage.mockReset()
  persistence = {
    loadHistoryPage, loadSearchPage: mockLoadHistorySearchPage, loadRecord: jest.fn(), saveRecord: jest.fn(), deleteRecord: jest.fn(),
    replaceRecords: jest.fn(), readActiveSelection: jest.fn(), writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: browsing, draftConversationIds: new Set(), failedDraftIds: [], currentId: recent.id, isLoading: false,
    pinnedConversationIds: new Set(),
    historyRows: [], hasLoadedHistoryPage: true, historyCursor, historyHasMore: true, historyLoadingMore: false, historyPageFailed: false })
})
afterEach(() => releaseConversationStorePersistence(persistence))

it('matches the displayed error guidance and refreshes an unchanged query when the app language changes', async () => {
  const failed = { ...record('failed', 'Connection test'), messages: [{
    ...message('failed-reply', zhCN.chatRunner.userError.network),
    status: 'error' as const, errorCode: 'network_error' as const, errorHasPartialResponse: false,
  }] }
  mockLoadHistorySearchPage.mockResolvedValue(searchPage([failed]))
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    const english = en.messageBubble.errorDescription.network_error
    await fireEvent.changeText(input, english)
    expect((await screen.findByTestId(`search-preview-${failed.id}`)).props.children).toEqual(expect.stringContaining(english))

    await mockHistoryI18n.changeLanguage('zh-CN')
    await screen.rerender(<ConversationsScreenContent />)
    await waitFor(() => expect(searchCursors()).toEqual([undefined, undefined]))
    expect(await screen.findByText('conversation.noSearchResults')).toBeVisible()
    expect(screen.queryByTestId(`search-preview-${failed.id}`)).toBeNull()

    const chinese = zhCN.messageBubble.errorDescription.network_error
    await fireEvent.changeText(input, chinese)
    expect((await screen.findByTestId(`search-preview-${failed.id}`)).props.children).toEqual(expect.stringContaining(chinese))
    expectBrowsingUnchanged()
  } finally {
    await mockHistoryI18n.changeLanguage('en')
  }
})

it('browses lightweight older pages alongside live rows and opens the exact unloaded ID', async () => {
  const live = { ...recent, updatedAt: 35, messages: [{
    ...message('live', 'Internal content', 'Live response <tool_call>PRIVATE TOOL ARGS</tool_call> <think>PRIVATE STREAM REASONING'),
    status: 'streaming' as const,
  }] }
  const newlyCreated = { ...record('newly-created', 'New chat'), updatedAt: 30 }
  const draft = { ...record('draft', 'Draft only'), updatedAt: 40 }
  const older = { id: 'older:exact', title: 'Older notes', updatedAt: 5, preview: 'Archived response', status: 'done' as const }
  const storedConversations = [live, draft, newlyCreated]
  useChatStore.setState({
    conversations: storedConversations,
    historyRows: [
      { id: draft.id, title: 'Draft summary', updatedAt: 40, preview: '' },
      { id: recent.id, title: 'Outdated title', updatedAt: 20, preview: 'Outdated response', status: 'done' },
    ],
    draftConversationIds: new Set([draft.id]),
  })
  loadHistoryPage.mockResolvedValueOnce({ rows: [older], hasMore: false })
  const screen = await render(<ConversationsScreenContent />)
  const list = screen.getByTestId('history-list')
  expect(screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)).toEqual([newlyCreated.title, recent.title])
  expect(screen.getByTestId('history-row-preview-recent').props.children).toBe('Live response')
  expect(screen.getByTestId('history-row-status-recent')).toHaveTextContent('streaming')
  expect(screen.queryByText('Outdated response')).toBeNull()

  await act(async () => { list.props.onEndReached() })
  expect(loadHistoryPage.mock.calls).toEqual([[{ cursor: historyCursor, limit: expect.any(Number) }]])
  expect(screen.getByTestId(`history-row-preview-${older.id}`)).toHaveTextContent(older.preview)
  expect(screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)).toEqual([newlyCreated.title, recent.title, older.title])
  expect(list.props.onEndReached).toBeUndefined()

  await fireEvent.press(screen.getByRole('button', { name: older.title }))
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'older%3Aexact', returnTo: 'history' } })
  expect(useChatStore.getState().currentId).toBe(recent.id)
  expect(useChatStore.getState().conversations).toBe(storedConversations)
  expect(persistence.loadRecord).not.toHaveBeenCalled()
  expect(mockLoadHistorySearchPage).not.toHaveBeenCalled()
})

it('groups pinned live and saved rows once, preserving each group order and excluding drafts', async () => {
  const live = { ...recent, updatedAt: 90 }
  const latest = { ...record('latest', 'New chat'), updatedAt: 100 }
  const draft = { ...record('draft', 'Unsaved'), updatedAt: 105 }
  const pinned = { id: 'pinned', title: 'Old favorite', updatedAt: 1, preview: 'Old' }
  useChatStore.setState({
    conversations: [draft, latest, live],
    historyRows: [
      { id: live.id, title: 'Stale title', updatedAt: 60, preview: '' },
      { id: 'regular', title: 'Other chat', updatedAt: 50, preview: '' },
      pinned,
    ],
    draftConversationIds: new Set([draft.id]),
    pinnedConversationIds: new Set([pinned.id, live.id]),
  })
  const screen = await render(<ConversationsScreenContent />)
  const titles = () => screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)
  expect(titles()).toEqual([live.title, pinned.title, latest.title, 'Other chat'])
  persistence.setHistoryPin = jest.fn(async () => pinned)
  await act(async () => { await useChatStore.getState().setPinned(pinned.id, false) })
  expect(titles()).toEqual([live.title, latest.title, 'Other chat', pinned.title])
  expect(useChatStore.getState().currentId).toBe(live.id)
})

it('brings an older search result to the browse list without reranking matches or changing Enter', async () => {
  const best = { ...target, updatedAt: 8 }
  const older = { ...record('older', 'Field notes'), messages: [message('match', best.title)] }
  const saved = { id: older.id, title: older.title, updatedAt: 1, preview: best.title }
  const loaded = [{ ...recent, updatedAt: 12 }]
  useChatStore.setState({ conversations: loaded })
  persistence.setHistoryPin = jest.fn(async () => saved)
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([older, best]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  const titles = () => screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)
  await fireEvent.changeText(input, best.title)
  expect(await screen.findByRole('button', { name: older.title })).toBeEnabled()
  expect(titles()).toEqual([best.title, older.title])
  await act(async () => { expect(await useChatStore.getState().setPinned(older.id, true)).toBe('saved') })
  expect(titles()).toEqual([best.title, older.title])
  expect(searchCursors()).toEqual([undefined])
  await fireEvent(input, 'submitEditing')
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: best.id, returnTo: 'history' } })
  await fireEvent.changeText(input, '')
  expect(titles()).toEqual([older.title, recent.title])
  expectBrowsingUnchanged(loaded)
  expect(persistence.loadRecord).not.toHaveBeenCalled()
  await act(async () => { await useChatStore.getState().setPinned(older.id, false) })
  expect(titles()).toEqual([recent.title, older.title])
})

it('keeps a failed branch recoverable until navigation actually focuses the editor', async () => {
  const branch = record('failed-branch', 'Unsent branch')
  useChatStore.setState({ conversations: [...browsing, branch], draftConversationIds: new Set([branch.id]), failedDraftIds: [branch.id] })
  const screen = await render(<ConversationsScreenContent />)
  expect(screen.getByText('chat.pendingSendNotSaved')).toBeVisible()
  expect(screen.queryByTestId('history-row-title-failed-branch')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: branch.id, returnTo: 'history' } })
  expect(useChatStore.getState().currentId).toBe(recent.id)
  expect(useChatStore.getState().failedDraftIds).toEqual([branch.id])
  expect(screen.getByText('chat.pendingSendNotSaved')).toBeVisible()
  expect(persistence.saveRecord).not.toHaveBeenCalled()
  expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
})

it('opens a failed first turn through the history route without listing or resending its temporary branch', async () => {
  const branch = record('failed-branch', 'Unsent branch')
  useChatStore.setState({ conversations: [...browsing, branch], draftConversationIds: new Set([branch.id]), failedDraftIds: [branch.id] })
  await withHistoryRouter(async view => {
    await fireEvent.press(await view.findByRole('button', { name: 'common.edit' }))
    expect(await view.findByTestId('opened-history-conversation')).toHaveTextContent(branch.title)
    await waitFor(() => expect(useChatStore.getState()).toMatchObject({ currentId: branch.id, failedDraftIds: [] }))
    expect(persistence.loadRecord).not.toHaveBeenCalled()
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.writeActiveSelection).not.toHaveBeenCalled()
  })
})

it.each(['browse', 'search', 'message'] as const)('opens an escaped legacy ID from history %s without selecting its decoded collision', async entry => {
  const original = record('chat%2Fpart', 'Imported percent-escape notes')
  const retainedId = 'reply%2Fpart + #?&/旧'
  const selectedId = 'reply/part + #?&/旧'
  original.messages = [message(retainedId, 'Harbor light'), { ...message(selectedId, 'Revised'), answerVersionOf: retainedId }]
  original.answerVersionSelections = { [retainedId]: selectedId }
  const collision = record('chat/part', 'Different slash notes')
  const { id, title, updatedAt } = original
  useChatStore.setState({ conversations: [collision], currentId: collision.id,
    historyRows: [{ id, title, updatedAt, preview: '' }] })
  mockLoadHistorySearchPage.mockResolvedValue(searchPage([original]))
  jest.mocked(persistence.loadRecord).mockImplementation(async address => address === id ? original : undefined)
  await withHistoryRouter(async view => {
    if (entry !== 'browse') {
      await fireEvent.changeText(view.getByLabelText(searchLabel), entry === 'message' ? 'Harbor light' : 'escape')
      await waitFor(() => expect(mockLoadHistorySearchPage).toHaveBeenCalled())
    }
    await fireEvent.press(await view.findByRole('button', { name: original.title }))
    expect(await view.findByTestId('opened-history-conversation')).toHaveTextContent(original.title)
    await waitFor(() => expect(useChatStore.getState().currentId).toBe(original.id))
    if (entry === 'message') {
      expect(view.getByTestId('opened-history-message')).toHaveTextContent(JSON.stringify([retainedId, selectedId]))
      expect(useChatStore.getState().conversations.find(item => item.id === id)?.answerVersionSelections).toEqual({ [retainedId]: selectedId })
    } else expect(view.queryByTestId('opened-history-message')).toBeNull()
    expect(persistence.loadRecord).toHaveBeenCalledTimes(1)
    expect(persistence.loadRecord).toHaveBeenCalledWith(original.id, expect.any(AbortSignal))
    expect(loadHistoryPage).not.toHaveBeenCalled()
  })
})

async function withHistoryRouter(check: (view: Awaited<ReturnType<typeof renderRouter>>) => Promise<void>) {
  jest.mocked(router.push).mockImplementationOnce(jest.requireActual<typeof import('expo-router')>('expo-router').router.push)
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE
  let view: Awaited<ReturnType<typeof renderRouter>> | undefined
  try {
    view = await renderRouter({
      _layout: () => <ConversationRenameDrafts><Stack screenOptions={{ animation: 'none' }} /></ConversationRenameDrafts>,
      index: () => <Text testID="history-home">Home</Text>,
      conversations: () => <ConversationsScreenContent />,
      'chat/[id]': ConversationRoute,
    }, { initialUrl: '/conversations' })
    await check(view)
  } finally {
    // renderRouter enables fake timers, including queueMicrotask used by Web viewability.
    await view?.unmount()
    jest.useRealTimers()
    if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE
    else process.env.EXPO_ROUTER_IMPORT_MODE = importMode
  }
}

it('shows first-page loading and retry before reporting empty history', async () => {
  useChatStore.setState({ conversations: [], currentId: null, hasLoadedHistoryPage: false, historyCursor: null, historyHasMore: false, isLoading: true })
  const screen = await render(<ConversationsScreenContent />)
  expect(screen.getByText('common.loading')).toBeVisible()
  expect(screen.getByLabelText(searchLabel)).toBeVisible()
  expect(screen.getByTestId('history-list')).toHaveProp('accessibilityState', { busy: true })
  expect(screen.queryByText('conversation.emptyHistory')).toBeNull()

  await act(() => useChatStore.setState({ isLoading: false, historyPageFailed: true }))
  expect(screen.getByRole('alert')).toHaveTextContent('conversation.historyInitialReadFailed')
  expect(screen.getByLabelText(searchLabel)).toBeVisible()
  expect(screen.queryByText('conversation.emptyHistory')).toBeNull()
  loadHistoryPage.mockResolvedValueOnce({ rows: [], hasMore: false })
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  expect(await screen.findByText('conversation.emptyHistory')).toBeVisible()
  expect(screen.queryByLabelText(searchLabel)).toBeNull()
  expect(screen.getByTestId('history-list')).not.toHaveProp('accessibilityState', { busy: true })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(loadHistoryPage.mock.calls).toEqual([[{ limit: expect.any(Number) }]])
  expect(persistence.loadRecord).not.toHaveBeenCalled()
})

it('hides search only once history is exhausted and the user has left a blank field', async () => {
  useChatStore.setState({ conversations: [], currentId: null })
  const screen = await render(<ConversationsScreenContent />)
  await fireEvent(screen.getByLabelText(searchLabel), 'focus')
  await act(() => useChatStore.setState({ historyHasMore: false, historyCursor: null }))
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, '  ')
  await fireEvent(input, 'blur')
  expect(screen.getByLabelText(searchLabel)).toHaveProp('value', '  ')
  await fireEvent.changeText(input, '')
  expect(screen.queryByLabelText(searchLabel)).toBeNull()
  await act(() => useChatStore.setState({ conversations: browsing }))
  expect(screen.getByLabelText(searchLabel)).toBeVisible()
  expect(mockLoadHistorySearchPage).not.toHaveBeenCalled()
})

it('keeps visible rows and retries the same older history page', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const older = { id: 'older', title: 'Older notes', updatedAt: 0, preview: '' }
    let completeRetry!: (page: ConversationHistoryPage) => void
    const retryPage = new Promise<ConversationHistoryPage>(resolve => { completeRetry = resolve })
    loadHistoryPage.mockRejectedValueOnce(new Error('temporary history failure')).mockReturnValueOnce(retryPage)
    const screen = await render(<ConversationsScreenContent />)
    const list = screen.getByTestId('history-list')

    await act(async () => { list.props.onEndReached() })
    expect(screen.getByRole('alert')).toHaveTextContent('conversation.historyPageFailed')
    expect(screen.getByRole('button', { name: recent.title })).toBeEnabled()
    expect(list.props.onEndReached).toBeUndefined()

    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    expect(list).toHaveProp('aria-busy', true)
    expect(screen.getByRole('button', { name: recent.title })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => completeRetry({ rows: [older], hasMore: false }))

    expect(list).not.toHaveProp('aria-busy', true)
    expect(screen.getByRole('button', { name: older.title })).toBeVisible()
    expect(loadHistoryPage.mock.calls).toEqual([
      [{ cursor: historyCursor, limit: expect.any(Number) }],
      [{ cursor: historyCursor, limit: expect.any(Number) }],
    ])
    expect(persistence.loadRecord).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it('ignores stale FlashList tokens without losing valid history row visibility', async () => {
  const visible = record('visible', 'Earlier notes')
  const removed = record('removed', 'Removed notes')
  useChatStore.setState({ conversations: [recent, visible, removed] })
  const screen = await render(<ConversationsScreenContent />)
  await act(() => useChatStore.setState({ conversations: [recent, visible] }))

  const { data, onViewableItemsChanged } = screen.getByTestId('history-list').props as MockListProps
  // FlashList can emit an index past the end of its data before its types account for it.
  const stale = { item: undefined as unknown as RowData, key: '2', index: 2, isViewable: true }
  const token = (item: RowData, index: number) => ({ item, key: item.id, index, isViewable: true })
  const currentAction = { name: 'conversation.scrollToCurrent' }

  await act(() => onViewableItemsChanged!({ viewableItems: [stale, token(data[1], 1)], changed: [] }))
  expect(screen.getByRole('button', currentAction)).toBeVisible()
  // A recycled holder can still identify the current conversation with its old index.
  await act(() => onViewableItemsChanged!({ viewableItems: [stale, token(data[0], 1)], changed: [] }))
  expect(screen.queryByRole('button', currentAction)).toBeNull()
})

it.each([
  ['current', 'row removed above'], ['current', 'changed current'], ['current', 'removed target'],
  ['current', 'search'], ['current', 'focus'], ['current', 'drag'], ['current', 'inactive'],
  ['rename', 'row removed above'], ['rename', 'removed target'], ['rename', 'inactive'], ['rename', 'search'],
  ['rename', 'focus'], ['rename', 'drag'],
] as const)('resolves the %s scroll against the latest history rows: %s', async (action, change) => {
  useChatStore.setState({ conversations: [recent, target, partial], currentId: action === 'current' ? target.id : recent.id })
  jest.useFakeTimers()
  try {
    const screen = await render(<ConversationsScreenContent />)
    const list = screen.getByTestId('history-list')
    const { data, onViewableItemsChanged } = list.props as MockListProps
    expect(data[1].id).toBe(target.id)
    if (action === 'current') {
      await act(() => onViewableItemsChanged?.({
        viewableItems: [{ item: data[2], key: data[2].id, index: 2, isViewable: true }], changed: [],
      }))
      await fireEvent.press(screen.getByRole('button', { name: 'conversation.scrollToCurrent' }))
    } else {
      await fireEvent(screen.getByRole('button', { name: target.title }), 'longPress')
    }
    expect(mockScrollToIndex).not.toHaveBeenCalled()
    if (change === 'row removed above') {
      await act(() => useChatStore.setState({ conversations: [target, partial] }))
    } else if (change === 'changed current') {
      await act(() => useChatStore.setState({ currentId: recent.id }))
    } else if (change === 'removed target') {
      await act(() => useChatStore.setState({ conversations: [recent, partial] }))
    } else if (change === 'search') {
      mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial]))
      await fireEvent.changeText(screen.getByLabelText(searchLabel), 'summary')
    } else if (change === 'focus') {
      await fireEvent(screen.getByLabelText(searchLabel), 'focus')
    } else if (change === 'drag') {
      await fireEvent(list, 'scrollBeginDrag')
    } else {
      await screen.rerender(<ConversationsScreenContent active={false} />)
    }
    await act(() => { jest.advanceTimersByTime(32) })
    if (change === 'row removed above') {
      expect(mockScrollToIndex).toHaveBeenCalledTimes(1)
      expect(mockScrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0, animated: true }))
    } else expect(mockScrollToIndex).not.toHaveBeenCalled()
  } finally {
    jest.useRealTimers()
  }
})

it.each([
  { release: 'a drag without momentum', momentum: false },
  { release: 'the resulting momentum ends', momentum: true },
])('shows Find current chat after $release without another viewability report', async ({ momentum }) => {
  const older = Array.from({ length: 12 }, (_, index) => record(`older-${index}`, `Older chat ${index}`))
  useChatStore.setState({ conversations: [recent, ...older] })
  jest.useFakeTimers()
  try {
    const screen = await render(<ConversationsScreenContent />)
    const list = screen.getByTestId('history-list')
    const { data, onViewableItemsChanged } = list.props as MockListProps
    const currentAction = { name: 'conversation.scrollToCurrent' }
    const index = 8
    const item = data[index]

    await fireEvent(list, 'scrollBeginDrag')
    await act(() => onViewableItemsChanged!({ viewableItems: [{ item, key: item.id, index, isViewable: true }], changed: [] }))
    expect(screen.queryByRole('button', currentAction)).toBeNull()

    await fireEvent(list, 'scrollEndDrag')
    if (momentum) {
      await fireEvent(list, 'momentumScrollBegin')
      await act(() => { jest.advanceTimersByTime(200) })
      expect(screen.queryByRole('button', currentAction)).toBeNull()
      await fireEvent(list, 'momentumScrollEnd')
    }
    await act(() => { jest.advanceTimersByTime(200) })
    expect(screen.getByRole('button', currentAction)).toBeVisible()
  } finally {
    jest.useRealTimers()
  }
})

it.each(['ios', 'android'] as const)('keeps drag-to-dismiss for the %s history keyboard', async os => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  try {
    const screen = await render(<ConversationsScreenContent />)
    expect(screen.getByTestId('history-list')).toHaveProp('keyboardDismissMode', 'on-drag')
    expect(screen.getByLabelText(searchLabel).props.blurOnSubmit).not.toBe(false)
  } finally {
    platform.restore()
  }
})

it('keeps the Web query editable after submitting a completed search with no matches', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([]))
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Missing')
    expect(await screen.findByText('conversation.noSearchResults')).toBeVisible()
    await fireEvent(input, 'submitEditing')
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'conversation.noSearchResults' }))
    expect(router.push).not.toHaveBeenCalled()
    expect(input).toHaveDisplayValue('Missing')
    expect(input).toHaveProp('blurOnSubmit', false)
  } finally {
    platform.restore()
  }
})

it('retains Web browse history while the ordered search list reports busy and ready states', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const finalPage = deferredPage()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial], searchNextCursor)).mockReturnValueOnce(finalPage.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    const browseList = screen.getByTestId('history-list')
    expect(browseList).toHaveProp('keyboardDismissMode', 'none')
    expect(screen.queryByTestId('web-history-search-list')).toBeNull()

    await fireEvent.changeText(input, 'Archived')
    expect(await screen.findByRole('button', { name: partial.title })).toBeDisabled()
    expect(screen.getByTestId('history-list', { includeHiddenElements: true })).toBe(browseList)
    expect(browseList).not.toBeVisible()
    const pendingList = screen.getByTestId('web-history-search-list')
    expect(pendingList).toHaveProp('keyboardDismissMode', 'none')
    expect(pendingList).toHaveProp('accessibilityRole', 'list')
    expect(pendingList).toHaveProp('aria-busy', true)
    const previewItems = pendingList.queryAll(node => node.props.role === 'listitem', { matchDeepestOnly: true })
    expect(previewItems).toHaveLength(1)
    expect(previewItems[0]).not.toHaveProp('aria-posinset')
    expect(previewItems[0]).not.toHaveProp('aria-setsize')
    expect(input).toHaveProp('aria-busy', true)
    const viewability = pendingList.props.onViewableItemsChanged
    expect(viewability).toEqual(expect.any(Function))

    await act(async () => { finalPage.resolve(searchPage([target])) })
    expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
    expect(pendingList).not.toHaveProp('aria-busy', true)
    expect(input).not.toHaveProp('aria-busy', true)
    expect(pendingList.props.onViewableItemsChanged).toBe(viewability)

    await fireEvent.changeText(input, '')
    expect(screen.queryByTestId('web-history-search-list')).toBeNull()
    expect(screen.getByTestId('history-list')).toBe(browseList)
    expect(browseList).toBeVisible()
  } finally {
    platform.restore()
  }
})

it('reports Web search row focus and layout to the virtual list', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockOnWebSearchCellFocus.mockClear()
  mockOnWebSearchCellLayout.mockClear()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial, target]))
  try {
    const screen = await render(<ConversationsScreenContent />)
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    const preview = await screen.findByTestId(`search-preview-${target.id}`)
    const focus = { nativeEvent: { type: 'focusin' } }
    const layout = { nativeEvent: { layout: { x: 0, y: 100, width: 360, height: 100 } } }
    await fireEvent(preview, 'focus', focus)
    await fireEvent(preview, 'layout', layout)

    expect(mockOnWebSearchCellFocus).toHaveBeenCalledTimes(1)
    expect(mockOnWebSearchCellFocus).toHaveBeenCalledWith(target.id, focus.nativeEvent)
    expect(mockOnWebSearchCellLayout).toHaveBeenCalledTimes(1)
    expect(mockOnWebSearchCellLayout).toHaveBeenCalledWith(target.id, layout)
  } finally {
    platform.restore()
  }
})

it('ignores old visible positions when the final Web search order changes without changing its count', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const matches = Array.from({ length: 10 }, (_, index) => record(`range-${index}`, `Archived notes ${index + 1}`))
  const winner = record('range-exact', 'Archived')
  const finalPage = deferredPage()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([...matches.slice(0, 2), winner, ...matches.slice(2)], searchNextCursor))
    .mockReturnValueOnce(finalPage.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const browseViewability = (screen.getByTestId('history-list').props as MockListProps).onViewableItemsChanged!
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    expect(await screen.findByRole('button', { name: winner.title })).toBeDisabled()

    const list = screen.getByTestId('web-history-search-list')
    const props = () => list.props as MockListProps
    const viewability = props().onViewableItemsChanged!
    const token = (item: RowData, index: number) => ({ item, key: props().keyExtractor!(item, index), index, isViewable: true })
    const previousOrder = props().data
    expect(previousOrder[2].id).toBe(winner.id)
    const stale = token(previousOrder[2], 2)
    const staleUnmoved = token(previousOrder[3], 3)
    await act(async () => viewability({ viewableItems: [stale], changed: [] }))

    await act(async () => { finalPage.resolve(searchPage([])) })
    expect(await screen.findByRole('button', { name: winner.title })).toBeEnabled()
    const finalOrder = props().data
    expect(finalOrder).toHaveLength(previousOrder.length)
    expect(finalOrder[0].id).toBe(winner.id)
    expect(props().onViewableItemsChanged).toBe(viewability)
    expect(webHistoryDescription(screen)).toHaveTextContent(/11 of 11 conversations/)
    expect(webHistoryDescription(screen)).not.toHaveTextContent(/Showing/)

    await act(async () => viewability({ viewableItems: [token(finalOrder[0], 0), token(finalOrder[1], 1), stale], changed: [] }))
    expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-2 \/ 11 results/)
    await act(async () => viewability({ viewableItems: [stale], changed: [] }))
    expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-2 \/ 11 results/)
    expect(finalOrder[3]).toBe(staleUnmoved.item)
    await act(async () => viewability({ viewableItems: [staleUnmoved], changed: [staleUnmoved] }))
    expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-2 \/ 11 results/)
    await act(async () => viewability({ viewableItems: [], changed: [{ ...staleUnmoved, isViewable: false }] }))
    expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-2 \/ 11 results/)
    await act(() => browseViewability({ viewableItems: [], changed: [] }))
    expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-2 \/ 11 results/)

    await act(async () => viewability({ viewableItems: [], changed: [{ ...token(finalOrder[0], 0), isViewable: false }] }))
    expect(webHistoryDescription(screen)).not.toHaveTextContent(/Showing/)
  } finally {
    platform.restore()
  }
})

it('accepts a fresh Web search visibility report from the list layout in the same commit', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const matches = Array.from({ length: 11 }, (_, index) => record(`layout-${index}`, `Archived notes ${index + 1}`))
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage(matches))
  mockOnWebSearchLayout = ({ data, keyExtractor, onViewableItemsChanged }) => {
    if (!data.length) return
    mockOnWebSearchLayout = undefined
    onViewableItemsChanged!({ viewableItems: [{ item: data[0], key: keyExtractor!(data[0], 0), index: 0, isViewable: true }], changed: [] })
  }
  try {
    const screen = await render(<ConversationsScreenContent />)
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    await waitFor(() => expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-1 \/ 11 results/))
  } finally {
    mockOnWebSearchLayout = undefined
    platform.restore()
  }
})

it('reports the final Web search range even when the same conversations remain visible', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const records = Array.from({ length: 10 }, (_, index) => record(`window-${index}`, `Archived notes ${index + 1}`))
  const winner = record('window-exact', 'Archived')
  const finalPage = deferredPage()
  // RN FlatList only reports viewability when the set of visible keys changes.
  let previousKeys = new Set<string>()
  mockOnWebSearchLayout = ({ data, keyExtractor, onViewableItemsChanged }) => {
    const viewableItems = data.slice(0, 2).map((item, index) => ({ item, index, isViewable: true, key: keyExtractor!(item, index) }))
    const keys = new Set(viewableItems.map(item => item.key))
    if (keys.size === previousKeys.size && [...keys].every(key => previousKeys.has(key))) return
    previousKeys = keys
    onViewableItemsChanged!({ viewableItems, changed: [] })
  }
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([records[0], winner, ...records.slice(1)], searchNextCursor))
    .mockReturnValueOnce(finalPage.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    const visible = () => (screen.getByTestId('web-history-search-list').props as MockListProps).data.slice(0, 2).map(item => item.id)
    await fireEvent.changeText(input, 'Archived')
    expect(await screen.findByRole('button', { name: winner.title })).toBeDisabled()
    expect(visible()).toEqual([records[0].id, winner.id])
    expect(webHistoryDescription(screen)).not.toHaveTextContent(/Showing/)

    await act(async () => { finalPage.resolve(searchPage([])) })
    expect(await screen.findByRole('button', { name: winner.title })).toBeEnabled()
    expect(visible()).toEqual([winner.id, records[0].id])
    expect(webHistoryDescription(screen)).toHaveTextContent(/Showing 1-2 \/ 11 results/)
  } finally {
    mockOnWebSearchLayout = undefined
    platform.restore()
  }
})

it('keeps partial matches after a search page fails and retries from that cursor', async () => {
  const failedPage = deferredPage()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial], searchNextCursor))
    .mockReturnValueOnce(failedPage.promise)
    .mockResolvedValueOnce(searchPage([target]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, 'Archived')
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor]))
  await fireEvent(input, 'submitEditing')
  expect(router.push).not.toHaveBeenCalled()
  await act(async () => { failedPage.reject(new Error('temporary read failure')) })
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('conversation.searchHistoryIncomplete'))
  expect(screen.getByRole('button', { name: partial.title })).toBeEnabled()
  expect(screen.queryByText('conversation.noSearchResults')).toBeNull()
  expect(screen.queryByText('conversation.matchCount')).toBeNull()
  await fireEvent(input, 'submitEditing')
  expect(mockToast).not.toHaveBeenCalled()
  expect(router.push).not.toHaveBeenCalled()
  expect(searchCursors()).toEqual([undefined, searchNextCursor])
  expectBrowsingUnchanged()

  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  expect(screen.getByRole('button', { name: partial.title })).toBeEnabled()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(router.push).not.toHaveBeenCalled()
  expect(searchCursors()).toEqual([undefined, searchNextCursor, searchNextCursor])
  expectBrowsingUnchanged()
})

it('drops a published preview and recounts history after a cross-page conflict', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const conflictedPage = deferredPage()
  const freshPage = deferredPage()
  const finalPage = deferredPage()
  const freshCursor = 'fresh-next-page'
  const freshPreview = record('fresh-preview', 'Archived new outline')
  const winner = record('fresh-winner', 'Archived')
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial, recent], searchNextCursor, 3))
    .mockReturnValueOnce(conflictedPage.promise).mockReturnValueOnce(freshPage.promise).mockReturnValueOnce(finalPage.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Archived')
    expect(await screen.findByRole('button', { name: partial.title })).toBeDisabled()
    expect(screen.getByTestId(`search-preview-${partial.id}`)).toBeVisible()
    await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor]))
    await fireEvent(input, 'submitEditing')
    expect(router.push).not.toHaveBeenCalled()

    await act(async () => { conflictedPage.reject(new ConversationSearchChangedError()) })
    await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined]))
    const searchList = screen.getByTestId('web-history-search-list')
    expect(searchList).toHaveProp('aria-busy', true)
    expect(screen.queryByRole('button', { name: partial.title })).toBeNull()
    expect(screen.queryByTestId(`search-preview-${partial.id}`)).toBeNull()
    expect(screen.queryByText('conversation.matchCount')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => { freshPage.resolve(searchPage([freshPreview, record('unrelated', 'Other notes')], freshCursor)) })
    expect(await screen.findByRole('button', { name: freshPreview.title })).toBeDisabled()
    await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined, freshCursor]))
    expect(router.push).not.toHaveBeenCalled()

    await act(async () => { finalPage.resolve(searchPage([winner])) })
    expect(await screen.findByRole('button', { name: winner.title })).toBeEnabled()
    expect(searchList).not.toHaveProp('aria-busy', true)
    expect(webHistoryDescription(screen)).toHaveTextContent(/2 of 3 conversations/)
    expect(screen.queryByText('conversation.searchRecordsSkipped')).toBeNull()
    expect(screen.queryByRole('button', { name: partial.title })).toBeNull()
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: winner.id, returnTo: 'history' } })
    expectBrowsingUnchanged()
  } finally {
    platform.restore()
  }
})

it('offers a fresh manual retry after a second conflict without restarting again automatically', async () => {
  const firstConflict = deferredPage()
  const secondConflict = deferredPage()
  const manualPage = deferredPage()
  const restartPreview = record('restart-preview', 'Archived outline')
  const restartCursor = 'restart-next-page'
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial], searchNextCursor, 2))
    .mockReturnValueOnce(firstConflict.promise).mockResolvedValueOnce(searchPage([restartPreview], restartCursor, 1))
    .mockReturnValueOnce(secondConflict.promise).mockReturnValueOnce(manualPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, 'Archived')
  expect(await screen.findByRole('button', { name: partial.title })).toBeDisabled()
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor]))
  await fireEvent(input, 'submitEditing')
  await act(async () => { firstConflict.reject(new ConversationSearchChangedError()) })
  expect(await screen.findByRole('button', { name: restartPreview.title })).toBeDisabled()
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined, restartCursor]))
  expect(screen.queryByRole('button', { name: partial.title })).toBeNull()

  await act(async () => { secondConflict.reject(new ConversationSearchChangedError()) })
  expect(screen.getByRole('alert')).toHaveTextContent('conversation.searchHistoryChanged')
  expect(input).toHaveDisplayValue('Archived')
  expect(screen.queryByRole('button', { name: restartPreview.title })).toBeNull()
  expect(screen.queryByText('conversation.matchCount')).toBeNull()
  await fireEvent(input, 'submitEditing')
  expect(router.push).not.toHaveBeenCalled()
  expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined, restartCursor])

  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined, restartCursor, undefined]))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: restartPreview.title })).toBeNull()
  await act(async () => { manualPage.resolve(searchPage([target])) })
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  expect(input).toHaveDisplayValue('Archived')
  expect(screen.queryByText('conversation.searchRecordsSkipped')).toBeNull()
  expect(router.push).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: target.title }))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
  expectBrowsingUnchanged()
})

it('ignores a continuation conflict after departing History', async () => {
  const continuation = deferredPage()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial], searchNextCursor))
    .mockReturnValueOnce(continuation.promise).mockResolvedValueOnce(searchPage([target]))
  const screen = await render(<ConversationsScreenContent />)
  await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
  expect(await screen.findByRole('button', { name: partial.title })).toBeDisabled()
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor]))
  const signal = mockLoadHistorySearchPage.mock.calls[1][0]?.signal
  await screen.rerender(<ConversationsScreenContent active={false} />)
  expect(signal?.aborted).toBe(true)
  await act(async () => { continuation.reject(new ConversationSearchChangedError()) })
  expect(searchCursors()).toEqual([undefined, searchNextCursor])
  expect(screen.queryByRole('alert')).toBeNull()

  await screen.rerender(<ConversationsScreenContent />)
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  expect(screen.queryByRole('button', { name: partial.title })).toBeNull()
  expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined])
  expect(router.push).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

it.each([0, 2])('restarts a completed search from the first page while retaining the query and replacing %s skipped records', async unreadable => {
  const refreshed = deferredPage()
  const fresh = { ...target, title: 'Updated notes', messages: [message('fresh-match', 'Archived revised answer')] }
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial], undefined, unreadable)).mockReturnValueOnce(refreshed.promise)
  const screen = await render(<ConversationsScreenContent />)
  try {
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    expect(await screen.findByRole('button', { name: partial.title })).toBeEnabled()
    const restart = screen.getByRole('button', { name: 'conversation.refreshSearch' })
    expect(restart).toBeEnabled()
    await fireEvent.press(restart)
    await waitFor(() => expect(searchCursors()).toEqual([undefined, undefined]))
    expect(screen.getByLabelText(searchLabel)).toHaveDisplayValue('Archived')
    expect(screen.queryByRole('button', { name: partial.title })).toBeNull()
    expect(screen.getByRole('button', { name: 'conversation.refreshSearch' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'conversation.refreshSearch' }))
    expect(searchCursors()).toEqual([undefined, undefined])
    expect(router.push).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    await act(async () => refreshed.resolve(searchPage([fresh])))
    expect(await screen.findByRole('button', { name: fresh.title })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'conversation.refreshSearch' })).toBeEnabled()
    expect(screen.queryByText('conversation.searchRecordsSkipped')).toBeNull()
    expect(screen.getByLabelText(searchLabel)).toHaveDisplayValue('Archived')
    expect(router.push).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByRole('button', { name: fresh.title }))
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: fresh.id, returnTo: 'history', messageId: 'fresh-match' } })
    expectBrowsingUnchanged()
  } finally {
    refreshed.resolve(searchPage([]))
    await screen.unmount()
  }
})

it('allows searching again after no matches and keeps an unreadable rescan incomplete without looping', async () => {
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([])).mockResolvedValueOnce(searchPage([], undefined, 1))
  const screen = await render(<ConversationsScreenContent />)
  try {
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    expect(await screen.findByText('conversation.noSearchResults')).toBeVisible()
    await fireEvent.press(screen.getByRole('button', { name: 'conversation.refreshSearch' }))
    expect(await screen.findByText('conversation.searchRecordsSkipped')).toBeVisible()
    expect(screen.queryByText('conversation.noSearchResults')).toBeNull()
    expect(screen.getByLabelText(searchLabel)).toHaveDisplayValue('Archived')
    expect(screen.getByRole('button', { name: 'conversation.refreshSearch' })).toBeEnabled()
    await fireEvent(screen.getByLabelText(searchLabel), 'submitEditing')
    expect(searchCursors()).toEqual([undefined, undefined])
    expect(router.push).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expectBrowsingUnchanged()
  } finally { await screen.unmount() }
})

it('allows an explicit row choice when some records were skipped, without opening it automatically on Enter', async () => {
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target], undefined, 2))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, 'Archived')
  const result = await screen.findByRole('button', { name: target.title })
  expect(screen.getByText('conversation.searchRecordsSkipped')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull()
  await fireEvent(input, 'submitEditing')
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()

  await fireEvent.press(result)
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
  expect(useChatStore.getState().currentId).toBe(recent.id)
  expectBrowsingUnchanged()
})

it('does not report a final empty result when unreadable records may have matched', async () => {
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([], undefined, 1))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, 'Archived')
  expect(await screen.findByText('conversation.searchRecordsSkipped')).toBeVisible()
  expect(screen.queryByText('conversation.noSearchResults')).toBeNull()
  expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull()
  await fireEvent(input, 'submitEditing')
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

it.each([
  { os: 'web', matches: true, refocus: false, open: false },
  { os: 'web', matches: false, refocus: false, open: false },
  { os: 'android', matches: true, refocus: false, open: true },
  { os: 'ios', matches: true, refocus: false, open: true },
  { os: 'android', matches: true, refocus: true, open: false },
  { os: 'ios', matches: true, refocus: true, open: false },
  { os: 'ios', matches: false, refocus: true, open: false },
] as const)('handles blur after a queued Enter on $os (refocus: $refocus, matches: $matches)', async ({ os, matches, refocus, open }) => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const page = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(page.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent(input, 'focus')
    await fireEvent.changeText(input, 'Archived')
    await waitFor(() => expect(searchCursors()).toEqual([undefined]))
    await fireEvent(input, 'submitEditing')
    await fireEvent(input, 'blur')
    if (refocus) await fireEvent(input, 'focus')
    await act(async () => { page.resolve(searchPage(matches ? [target] : [])) })
    if (matches) expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
    else expect(await screen.findByText('conversation.noSearchResults')).toBeVisible()
    expect(router.push).toHaveBeenCalledTimes(open ? 1 : 0)
    expect(mockToast).not.toHaveBeenCalled()
    expect(input).toHaveDisplayValue('Archived')
    if (!open && matches) {
      await fireEvent(input, 'submitEditing')
      expect(router.push).toHaveBeenCalledTimes(1)
      expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
    }
    expect(searchCursors()).toEqual([undefined])
  } finally {
    platform.restore()
  }
})

it('cancels a Web search and queued Enter with Escape outside IME composition', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const page = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(page.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Archived')
    await waitFor(() => expect(searchCursors()).toEqual([undefined]))
    const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
    await fireEvent(input, 'submitEditing')
    const preventDefault = jest.fn()
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      await fireEvent(input, 'keyPress', { nativeEvent: { key: 'Escape', ...composing }, preventDefault })
      expect(input).toHaveDisplayValue('Archived')
    }
    expect(preventDefault).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(false)
    await fireEvent(input, 'keyPress', { nativeEvent: { key: 'Escape' }, preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(input).toHaveDisplayValue('')
    expect(signal?.aborted).toBe(true)
    await act(async () => { page.resolve(searchPage([target])) })
    expect(screen.getByTestId('history-list')).toBeVisible()
    expect(screen.queryByTestId('web-history-search-list')).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it.each(['clearing search', 'leaving history'])('aborts the search on %s and resumes from a fresh cursor', async (action) => {
  const pendingPage = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(pendingPage.promise).mockResolvedValueOnce(searchPage([target]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, 'Archived')
  await waitFor(() => expect(mockLoadHistorySearchPage).toHaveBeenCalledTimes(1))
  const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
  expect(signal?.aborted).toBe(false)
  await fireEvent(input, 'submitEditing')

  if (action === 'clearing search') await fireEvent.changeText(screen.getByLabelText(searchLabel), '')
  else await screen.rerender(<ConversationsScreenContent active={false} />)
  expect(signal?.aborted).toBe(true)
  // The transport may finish even after the caller has cancelled it.
  await act(async () => { pendingPage.resolve(searchPage([partial], searchNextCursor)) })
  expect(screen.queryByRole('button', { name: partial.title })).toBeNull()
  expect(router.push).not.toHaveBeenCalled()
  expect(searchCursors()).toEqual([undefined])
  expectBrowsingUnchanged()

  if (action === 'clearing search') await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
  else await screen.rerender(<ConversationsScreenContent />)
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  expect(screen.queryByRole('button', { name: partial.title })).toBeNull()
  expect(searchCursors()).toEqual([undefined, undefined])
  expect(router.push).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

describe('sent attachment filenames in history search', () => {
  function fileRecord(): Conversation {
    return { ...record('file-history', 'Budget discussion'), messages: [{
      ...message('sent/file?upload', 'Please review the attached file'), role: 'user',
      attachments: [{ id: 'file-a', type: 'pdf', name: 'Annual Report 日本語.pdf', mimeType: 'application/pdf', size: 42, uri: '' }],
    }] }
  }

  it.each([
    { os: 'web', query: 'report 日本語', open: 'row' },
    { os: 'ios', query: 'ANNUAL report', open: 'enter' },
  ] as const)('finds a file on $os and opens its containing message with $open', async ({ os, query, open }) => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const source = fileRecord()
    mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([source]))
    try {
      const screen = await render(<ConversationsScreenContent />)
      const input = screen.getByLabelText(searchLabel)
      await fireEvent.changeText(input, query)
      const preview = await screen.findByTestId(`search-preview-${source.id}`)
      expect(preview.props.children).toBe('Annual Report 日本語.pdf')
      expect(preview).toHaveProp('accessibilityLabel', 'conversation.searchMatchAttachment: Annual Report 日本語.pdf')
      expect(router.push).not.toHaveBeenCalled()
      if (open === 'row') await fireEvent.press(screen.getByRole('button', { name: source.title }))
      else await fireEvent(input, 'submitEditing')
      expect(router.push).toHaveBeenCalledTimes(1)
      expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: {
        id: source.id, messageId: 'sent%2Ffile%3Fupload', returnTo: 'history',
      } })
      expect(persistence.loadRecord).not.toHaveBeenCalled()
      expect(persistence.saveRecord).not.toHaveBeenCalled()
      expectBrowsingUnchanged()
    } finally { platform.restore() }
  })

  it('reveals the exact file message through the real detail route without changing saved attachment metadata', async () => {
    const source = fileRecord()
    const original = JSON.stringify(source)
    mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([source]))
    jest.mocked(persistence.loadRecord).mockImplementation(async id => id === source.id ? source : undefined)
    await withHistoryRouter(async view => {
      await fireEvent.changeText(view.getByLabelText(searchLabel), 'report 日本語')
      await fireEvent.press(await view.findByRole('button', { name: source.title }))
      expect(await view.findByTestId('opened-history-conversation')).toHaveTextContent(source.title)
      expect(view.getByTestId('opened-history-message')).toHaveTextContent(JSON.stringify([source.messages[0].id, source.messages[0].id]))
      expect(persistence.loadRecord).toHaveBeenCalledTimes(1)
      expect(persistence.loadRecord).toHaveBeenCalledWith(source.id, expect.any(AbortSignal))
      expect(persistence.saveRecord).not.toHaveBeenCalled()
      expect(useChatStore.getState().conversations.find(item => item.id === source.id)?.messages).toEqual(source.messages)
      expect(JSON.stringify(source)).toBe(original)
    })
  })
})

describe('sent document snapshots in history search', () => {
  function sourceRecord(): Conversation {
    return { ...record('source-history', 'Departure notes'), messages: [{
      ...message('sent/source?draft', 'Please review the attached source'), role: 'user',
      attachments: [{ id: 'saved-document:source', type: 'text', uri: '', name: 'Harbor checklist',
        mimeType: 'text/plain', size: 42, textSnapshot: { schema: 'islemind.document-attachment.v1',
          documentId: 'source', revision: 'captured-revision', title: 'Harbor checklist',
          text: 'Review the copper lantern before departure.', updatedAt: 1 } }],
    }] }
  }

  it.each([
    { os: 'web', query: 'Harbor checklist', open: 'row' },
    { os: 'android', query: 'copper lantern', open: 'enter' },
  ] as const)('finds the captured source on $os and opens its containing message with $open', async ({ os, query, open }) => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const source = sourceRecord()
    mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([source]))
    try {
      const screen = await render(<ConversationsScreenContent />)
      const input = screen.getByLabelText(searchLabel)
      await fireEvent.changeText(input, query)
      const preview = await screen.findByTestId(`search-preview-${source.id}`)
      expect((preview.props.children as string).toLowerCase()).toContain(query.toLowerCase())
      expect(preview).toHaveProp('accessibilityLabel', `conversation.searchMatchDocument: ${preview.props.children}`)
      expect(router.push).not.toHaveBeenCalled()
      if (open === 'row') await fireEvent.press(screen.getByRole('button', { name: source.title }))
      else await fireEvent(input, 'submitEditing')
      expect(router.push).toHaveBeenCalledTimes(1)
      expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: {
        id: source.id, messageId: 'sent%2Fsource%3Fdraft', returnTo: 'history',
      } })
      expect(persistence.loadRecord).not.toHaveBeenCalled()
      expect(persistence.saveRecord).not.toHaveBeenCalled()
      expectBrowsingUnchanged()
    } finally {
      platform.restore()
    }
  })

  it('reveals the exact historical message through the real detail route without changing its captured document', async () => {
    const source = sourceRecord()
    const original = JSON.stringify(source)
    mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([source]))
    jest.mocked(persistence.loadRecord).mockImplementation(async id => id === source.id ? source : undefined)
    await withHistoryRouter(async view => {
      await fireEvent.changeText(view.getByLabelText(searchLabel), 'copper lantern')
      await fireEvent.press(await view.findByRole('button', { name: source.title }))
      expect(await view.findByTestId('opened-history-conversation')).toHaveTextContent(source.title)
      expect(view.getByTestId('opened-history-message')).toHaveTextContent(JSON.stringify([source.messages[0].id, source.messages[0].id]))
      expect(persistence.loadRecord).toHaveBeenCalledTimes(1)
      expect(persistence.loadRecord).toHaveBeenCalledWith(source.id, expect.any(AbortSignal))
      expect(persistence.saveRecord).not.toHaveBeenCalled()
      const opened = useChatStore.getState().conversations.find(item => item.id === source.id)
      expect(opened).toMatchObject(source)
      expect(opened?.messages).toEqual(source.messages)
      expect(JSON.stringify(source)).toBe(original)
    })
  })
})

it('finds the middle of a long rendered answer and gives the reader a short excerpt at the match', async () => {
  const filler = 'Background discussion without the keyword. '.repeat(400)
  const long = { ...record('long', 'Planning notes'), messages: [message('answer', 'Internal wording only',
    `${filler}Reviewed the Copper\n\tLANTERN decision for release.${filler}`,
  )] }
  mockLoadHistorySearchPage.mockResolvedValue(searchPage([long]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, '  cOpPeR   lantern  ')
  const preview = (await screen.findByTestId('search-preview-long')).props.children as string
  expect(preview).toMatch(/Copper\s+LANTERN decision for release/)
  expect(preview.length).toBeLessThanOrEqual(240)
  expect(screen.getByLabelText(`conversation.searchMatchMessage: ${preview}`)).toBeVisible()

  await fireEvent.changeText(input, 'internal wording only')
  expect(await screen.findByText('conversation.noSearchResults')).toBeVisible()
  expect(screen.queryByTestId('search-preview-long')).toBeNull()
  expectBrowsingUnchanged()
})

describe('Web history search of persisted message bodies', () => {
  const toolTerm = 'cobalt instrument'
  const thinkingTerm = 'violet ledger'
  const assistant = {
    ...record('tagged-answer', 'Archived planning notes'),
    messages: [message('answer', 'Provider-side wording',
      `Public summary <tool_call>${toolTerm}</tool_call> Reviewed decision. <think>${thinkingTerm}`,
    )],
  }
  const user = {
    ...record('literal-tags', 'Markup examples'),
    messages: [{ ...message('example', `<tool_call>${toolTerm}</tool_call> <think>${thinkingTerm}</think>`), role: 'user' as const }],
  }

  it.each([[toolTerm, 'tool_call'], [thinkingTerm, 'think']])('finds the user-authored tag content "%s" without surfacing the assistant copy', async (term, tag) => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    try {
      mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([assistant, user]))
      const screen = await render(<ConversationsScreenContent />)

      await fireEvent.changeText(screen.getByLabelText(searchLabel), term)
      const preview = await screen.findByTestId(`search-preview-${user.id}`)
      expect(preview.props.children).toContain(`<${tag}>${term}</${tag}>`)
      expect(preview).toHaveProp('accessibilityLabel', `conversation.searchMatchMessage: ${preview.props.children}`)
      expect(screen.getByRole('button', { name: user.title })).toBeEnabled()
      expect(screen.queryByRole('button', { name: assistant.title })).toBeNull()
      expect(screen.queryByTestId(`search-preview-${assistant.id}`)).toBeNull()
      expectBrowsingUnchanged()
    } finally {
      platform.restore()
    }
  })

  it('keeps adjacent assistant prose searchable and excludes tagged internals from the visible and accessible excerpt', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    try {
      mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([assistant, user]))
      const screen = await render(<ConversationsScreenContent />)

      await fireEvent.changeText(screen.getByLabelText(searchLabel), 'reviewed decision')
      const preview = await screen.findByTestId(`search-preview-${assistant.id}`)
      const snippet = preview.props.children as string
      expect(screen.getByRole('button', { name: assistant.title })).toBeEnabled()
      expect(snippet).not.toMatch(/cobalt instrument|violet ledger|<\/?(?:tool_call|think)>/i)
      expect(snippet).toContain('Public summary')
      expect(snippet).toContain('Reviewed decision')
      expect(preview).toHaveProp('accessibilityLabel', `conversation.searchMatchMessage: ${snippet}`)
      expectBrowsingUnchanged()
    } finally {
      platform.restore()
    }
  })
})

it('finds an older interior message even when other messages exhaust the previous index budget', async () => {
  const messages = Array.from({ length: 20 }, (_, index) => message(`message-${index}`,
    index === 3 ? 'Use the amber beacon during the exercise.' : 'Unrelated long conversation material. '.repeat(100),
  ))
  const archive = { ...record('archive', 'Exercise notes'), messages }
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([archive]))
  const screen = await render(<ConversationsScreenContent />)

  await fireEvent.changeText(screen.getByLabelText(searchLabel), 'AMBER BEACON')
  expect(await screen.findByText(archive.title)).toBeVisible()
  expect(screen.getByTestId('search-preview-archive')).toHaveTextContent(/amber beacon during the exercise/)
  expectBrowsingUnchanged()
})

it('shows disabled matches in discovery order, then ranks them before honoring Enter', async () => {
  const recentMessageMatch = { ...record('recent-message', 'Weekly notes'), updatedAt: 5, messages: [message('match', 'Harbor forecast')] }
  const oldTitleMatch = record('old-title', 'Harbor forecast')
  const middlePage = deferredPage()
  const finalPage = deferredPage()
  const finalCursor = 'search-final-page'
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([recentMessageMatch], searchNextCursor))
    .mockReturnValueOnce(middlePage.promise).mockReturnValueOnce(finalPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, 'harbor forecast')
  const earlyMatch = await screen.findByRole('button', { name: recentMessageMatch.title })
  expect(earlyMatch).toBeVisible()
  expect(earlyMatch).toBeDisabled()
  expect(screen.getByTestId('search-preview-recent-message')).toHaveTextContent('Harbor forecast')
  expect(screen.queryByText('conversation.matchCount')).toBeNull()
  await fireEvent.press(earlyMatch)
  await fireEvent(input, 'submitEditing')
  expect(router.push).not.toHaveBeenCalled()
  expect(useChatStore.getState().currentId).toBe(recent.id)

  await act(async () => { middlePage.resolve(searchPage([oldTitleMatch], finalCursor)) })
  expect(await screen.findByRole('button', { name: oldTitleMatch.title })).toBeDisabled()
  expect(screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)).toEqual([recentMessageMatch.title, oldTitleMatch.title])
  expect(router.push).not.toHaveBeenCalled()

  await act(async () => { finalPage.resolve(searchPage([])) })
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: oldTitleMatch.id, returnTo: 'history' } })
  expect(screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)).toEqual([oldTitleMatch.title, recentMessageMatch.title])
  expect(screen.getByRole('button', { name: oldTitleMatch.title })).toBeEnabled()
  expect(screen.getByRole('button', { name: recentMessageMatch.title })).toBeEnabled()
  expect(searchCursors()).toEqual([undefined, searchNextCursor, finalCursor])
  expect(useChatStore.getState().currentId).toBe(recent.id)
  expectBrowsingUnchanged()
})

it('opens the final ranked message on queued Enter and the chosen message on row press', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const first = { ...record('first', 'Orchard'), messages: [message('guide/1', 'Review the harvest timing')] }
  const best = { ...record('best', 'Seasonal notes'), messages: [
    { ...message('query%2F2', 'Harvest'), role: 'user' as const }, message('reply', 'Tomorrow'),
  ] }
  const finalPage = deferredPage()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([first], searchNextCursor)).mockReturnValueOnce(finalPage.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'harvest')
    expect(await screen.findByRole('button', { name: first.title })).toBeDisabled()
    await fireEvent(input, 'submitEditing')
    expect(router.push).not.toHaveBeenCalled()
    await act(async () => { finalPage.resolve(searchPage([best])) })
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: best.id, messageId: 'query%252F2', returnTo: 'history' } })
    await fireEvent.press(screen.getByRole('button', { name: first.title }))
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/chat/[id]', params: { id: first.id, messageId: 'guide%2F1', returnTo: 'history' } })
    expectBrowsingUnchanged()
  } finally {
    platform.restore()
  }
})

it('caps the preview without truncating the final ranked results', async () => {
  const previewMatches = Array.from({ length: 24 }, (_, index) => record(`preview-${index}`, `Archived notes ${index + 1}`))
  const laterMatch = record('exact-match', 'Archived')
  const finalPage = deferredPage()
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage(previewMatches.slice(0, 12), searchNextCursor))
    .mockResolvedValueOnce(searchPage(previewMatches.slice(12), 'search-third-page'))
    .mockResolvedValueOnce(searchPage([laterMatch], 'search-final-page'))
    .mockReturnValueOnce(finalPage.promise)
  const screen = await render(<ConversationsScreenContent />)

  await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
  await waitFor(() => expect(mockLoadHistorySearchPage).toHaveBeenCalledTimes(4))
  expect(screen.getAllByTestId(/^history-row-title-/)).toHaveLength(previewMatches.length)
  expect(screen.queryByRole('button', { name: laterMatch.title })).toBeNull()

  await act(async () => { finalPage.resolve(searchPage([])) })
  expect(await screen.findByRole('button', { name: laterMatch.title })).toBeEnabled()
  const finalRows = screen.getAllByTestId(/^history-row-title-/)
  expect(finalRows).toHaveLength(previewMatches.length + 1)
  expect(finalRows[0]).toHaveTextContent(laterMatch.title)
})

it('formats search announcements only for the mounted window without truncating results', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const windowSize = 5
  const scrollStart = 200
  const matches = Array.from({ length: 360 }, (_, index) => record(`window-hit-${index}`, `Archived entry ${index + 1}`))
  const winner = record('window-exact-match', 'Archived')
  const pageSize = 12
  for (let start = 0; start < matches.length; start += pageSize) {
    mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage(matches.slice(start, start + pageSize), `window-page-${start + pageSize}`))
  }
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([winner, record('window-unrelated', 'Other notes')]))
  mockWebSearchWindowSize = windowSize
  mockFormatSearchSummary.mockClear()

  try {
    const screen = await render(<ConversationsScreenContent />)
    const browseList = screen.getByTestId('history-list')
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Archived')
    expect(await screen.findByRole('button', { name: winner.title })).toBeEnabled()

    const searchList = screen.getByTestId('web-history-search-list')
    expect(screen.getByTestId('history-list', { includeHiddenElements: true })).toBe(browseList)
    expect(browseList).not.toBeVisible()
    expect(searchList).toHaveProp('accessibilityRole', 'list')
    expect(webHistoryDescription(screen)).toHaveTextContent(/361 of 362 conversations/)
    expect(screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)).toEqual(
      [winner, ...matches.slice(0, windowSize - 1)].map(match => match.title),
    )
    // The last-page winner can displace a row rendered in the earlier preview.
    const initialExcerpts = new Set([winner, ...matches.slice(0, windowSize)].map(match => match.title))
    expect(mockFormatSearchSummary).toHaveBeenCalled()
    expect(mockFormatSearchSummary.mock.calls.every(([, value]) => initialExcerpts.has(value ?? ''))).toBe(true)

    mockFormatSearchSummary.mockClear()
    await fireEvent.scroll(searchList, { nativeEvent: { contentOffset: { x: 0, y: scrollStart * mockRowHeight } } })
    const scrolledMatches = matches.slice(scrollStart - 1, scrollStart - 1 + windowSize)
    const scrolledExcerpts = new Set(scrolledMatches.map(match => match.title))
    expect(screen.getAllByTestId(/^history-row-title-/).map(row => row.props.children)).toEqual([...scrolledExcerpts])
    expect(searchList.queryAll(node => node.props.role === 'listitem', { matchDeepestOnly: true }).map(item => ({
      position: item.props['aria-posinset'], total: item.props['aria-setsize'],
    }))).toEqual(scrolledMatches.map((_, index) => ({ position: scrollStart + index + 1, total: 361 })))
    for (const match of scrolledMatches) {
      const preview = screen.getByTestId(`search-preview-${match.id}`)
      expect(preview).toHaveTextContent(match.title)
      expect(preview).toHaveProp('accessibilityLabel', `conversation.searchMatchTitle: ${match.title}`)
    }
    expect(mockFormatSearchSummary).toHaveBeenCalled()
    expect(mockFormatSearchSummary.mock.calls.every(([, value]) => scrolledExcerpts.has(value ?? ''))).toBe(true)
    expect(screen.queryByRole('button', { name: winner.title })).toBeNull()

    mockFormatSearchSummary.mockClear()
    mockTranslate = mockAlternateTranslate
    await screen.rerender(<ConversationsScreenContent />)
    for (const match of scrolledMatches) {
      expect(screen.getByTestId(`search-preview-${match.id}`)).toHaveProp('accessibilityLabel', `Title match: ${match.title}`)
    }
    expect(new Set(mockFormatSearchSummary.mock.calls.map(([, value]) => value))).toEqual(scrolledExcerpts)
    expect(mockLoadHistorySearchPage).toHaveBeenCalledTimes(matches.length / pageSize + 1)

    await fireEvent(input, 'submitEditing')
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: winner.id, returnTo: 'history' } })
    expectBrowsingUnchanged()
  } finally {
    mockTranslate = mockDefaultTranslate
    mockWebSearchWindowSize = undefined
    mockFormatSearchSummary.mockClear()
    platform.restore()
  }
})

it('continues search and honors Enter despite live conversation updates and a browse page failure', async () => {
  useChatStore.setState({ historyPageFailed: true })
  const firstPage = deferredPage()
  const secondPage = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(firstPage.promise).mockReturnValueOnce(secondPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  expect(screen.getByRole('alert')).toHaveTextContent('conversation.historyPageFailed')

  await fireEvent.changeText(input, 'Archived')
  await waitFor(() => expect(searchCursors()).toEqual([undefined]))
  await fireEvent(input, 'submitEditing')
  await act(async () => { firstPage.resolve(searchPage([recent], searchNextCursor)) })
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor]))
  expect(screen.queryByRole('button', { name: recent.title })).toBeNull()
  expect(screen.queryByText('conversation.noSearchResults')).toBeNull()
  expect(mockToast).not.toHaveBeenCalled()

  const live = { ...recent, title: 'Updated notes', messages: [message('live', 'New live message')] }
  const liveConversations = [live]
  await act(async () => { useChatStore.setState({ conversations: liveConversations }) })
  expect(router.push).not.toHaveBeenCalled()

  await act(async () => { secondPage.resolve(searchPage([target])) })
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
  expect(screen.queryByRole('alert')).toBeNull()

  await fireEvent.changeText(input, '')
  expect(screen.getByRole('alert')).toHaveTextContent('conversation.historyPageFailed')
  expect(screen.getByRole('button', { name: live.title })).toBeVisible()
  expect(screen.queryByRole('button', { name: target.title })).toBeNull()
  expect(searchCursors()).toEqual([undefined, searchNextCursor])
  expect(loadHistoryPage).not.toHaveBeenCalled()
  expect(useChatStore.getState().conversations).toBe(liveConversations)
  expect(useChatStore.getState()).toMatchObject({ historyCursor, historyPageFailed: true, currentId: recent.id })
})

it('holds Enter during the initial history read and opens the matching result once search finishes', async () => {
  useChatStore.setState({ conversations: [], currentId: null, isLoading: true, hasLoadedHistoryPage: false, historyCursor: null, historyHasMore: false })
  const firstPage = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(firstPage.promise)
  jest.useFakeTimers()
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Archived')
    await fireEvent(input, 'submitEditing')
    await act(async () => { await jest.advanceTimersByTimeAsync(100) })

    expect(screen.queryByText('conversation.noSearchResults')).toBeNull()
    expect(mockToast).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
    expect(loadHistoryPage).not.toHaveBeenCalled()
    expect(mockLoadHistorySearchPage).not.toHaveBeenCalled()

    await act(async () => { useChatStore.setState({ conversations: browsing, isLoading: false, hasLoadedHistoryPage: true, historyCursor, historyHasMore: true }) })
    await waitFor(() => expect(searchCursors()).toEqual([undefined]))
    expect(router.push).not.toHaveBeenCalled()
    await act(async () => { firstPage.resolve(searchPage([target])) })
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
    expect(mockToast).not.toHaveBeenCalled()
    expectBrowsingUnchanged()
  } finally {
    jest.useRealTimers()
  }
})

it.each(['android', 'ios', 'web'] as const)('submits the current search text when input changes and Enter share a batch on %s', async (os) => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const replacementPage = deferredPage()
  const replacementMatch = record('replacement', 'Revised checklist')
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target])).mockReturnValueOnce(replacementPage.promise)
  try {
    const screen = await render(<ConversationsScreenContent />)
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
    const { onChangeText, onSubmitEditing } = screen.getByLabelText(searchLabel).props

    await act(async () => {
      onChangeText('Revised')
      onSubmitEditing()
    })

    expect(router.push).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    await waitFor(() => expect(searchCursors()).toEqual([undefined, undefined]))
    await act(async () => { replacementPage.resolve(searchPage([replacementMatch])) })
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: replacementMatch.id, returnTo: 'history' } })
    expect(mockToast).not.toHaveBeenCalled()
    expectBrowsingUnchanged()
  } finally {
    platform.restore()
  }
})

it.each(['empty', 'failed', 'unreadable'] as const)('queues a newly edited query from %s search state before the next render', async (previousState) => {
  const replacementPage = deferredPage()
  const replacementMatch = record('replacement', 'Revised checklist')
  if (previousState === 'failed') mockLoadHistorySearchPage.mockRejectedValueOnce(new Error('temporary read failure'))
  if (previousState === 'unreadable') mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target], undefined, 1))
  mockLoadHistorySearchPage.mockReturnValueOnce(replacementPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  if (previousState !== 'empty') {
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    expect(await screen.findByRole('alert')).toBeVisible()
  }
  const { onChangeText, onSubmitEditing } = screen.getByLabelText(searchLabel).props

  await act(async () => {
    onChangeText('Revised')
    onSubmitEditing()
  })

  expect(screen.getByLabelText(searchLabel)).toHaveProp('value', 'Revised')
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  await waitFor(() => expect(mockLoadHistorySearchPage).toHaveBeenCalledTimes(previousState === 'empty' ? 1 : 2))
  await act(async () => { replacementPage.resolve(searchPage([replacementMatch])) })
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: replacementMatch.id, returnTo: 'history' } })
  expect(mockToast).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

it.each(['', '   '])('does not open an old result when search is cleared to "%s" and submitted in one batch', async (value) => {
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target]))
  const screen = await render(<ConversationsScreenContent />)
  await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  const { onChangeText, onSubmitEditing } = screen.getByLabelText(searchLabel).props

  await act(async () => {
    onChangeText(value)
    onSubmitEditing()
  })

  expect(screen.getByLabelText(searchLabel)).toHaveProp('value', '')
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(searchCursors()).toEqual([undefined])
  expectBrowsingUnchanged()
})

it('opens complete results immediately when the latest input has the same normalized query', async () => {
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target]))
  const screen = await render(<ConversationsScreenContent />)
  await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  const { onChangeText, onSubmitEditing } = screen.getByLabelText(searchLabel).props

  await act(async () => {
    onChangeText('  ARCHIVED\t ')
    onSubmitEditing()
    expect(router.push).toHaveBeenCalledTimes(1)
  })

  expect(router.push).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
  expect(searchCursors()).toEqual([undefined])
  expect(mockToast).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

it.each(['empty', 'complete', 'incomplete'])('submits the latest input before rerendering (previous search: %s)', async previous => {
  const nextPage = deferredPage()
  const old = { ...record('original', 'Itinerary'), messages: [message('old-hit', 'Archived itinerary')] }
  const next = { ...record('replacement', 'Checklist'), messages: [message('next-hit', 'Revised itinerary')] }
  if (previous !== 'empty') mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([old], undefined, previous === 'incomplete' ? 1 : 0))
  mockLoadHistorySearchPage.mockReturnValueOnce(nextPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  if (previous !== 'empty') {
    await fireEvent.changeText(input, 'Archived')
    expect(await screen.findByRole('button', { name: old.title })).toBeEnabled()
  }

  await act(async () => {
    input.props.onChangeText(' Revised ')
    input.props.onSubmitEditing({ nativeEvent: { text: ' Revised ' } })
  })
  expect(router.push).not.toHaveBeenCalled()
  expect(input).toHaveProp('value', ' Revised ')
  await act(async () => { nextPage.resolve(searchPage([old, next])) })
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: next.id, messageId: 'next-hit', returnTo: 'history' } })
  expect(mockToast).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

it('does not open the previous match when submitting a just-cleared search', async () => {
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, 'Archived')
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  await act(async () => {
    input.props.onChangeText(' ')
    input.props.onSubmitEditing({ nativeEvent: { text: ' ' } })
  })
  expect(router.push).not.toHaveBeenCalled()
  expect(input).toHaveProp('value', '')
  expect(mockToast).not.toHaveBeenCalled()
  expectBrowsingUnchanged()
})

it('aborts the old query and discards its pending Enter when the term changes', async () => {
  const pendingPage = deferredPage()
  const replacementMatch = record('replacement', 'Revised checklist')
  mockLoadHistorySearchPage.mockReturnValueOnce(pendingPage.promise).mockResolvedValueOnce(searchPage([replacementMatch]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, 'Archived')
  await waitFor(() => expect(mockLoadHistorySearchPage).toHaveBeenCalledTimes(1))
  const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
  expect(signal?.aborted).toBe(false)
  await fireEvent(input, 'submitEditing')
  await fireEvent.changeText(input, 'Revised')
  expect(await screen.findByRole('button', { name: replacementMatch.title })).toBeEnabled()
  expect(signal?.aborted).toBe(true)

  await act(async () => { pendingPage.resolve(searchPage([target], searchNextCursor, 1)) })
  expect(screen.getByRole('button', { name: replacementMatch.title })).toBeEnabled()
  expect(screen.queryByRole('button', { name: target.title })).toBeNull()
  expect(screen.queryByText('conversation.searchRecordsSkipped')).toBeNull()
  expect(searchCursors()).toEqual([undefined, undefined])
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(useChatStore.getState().currentId).toBe(recent.id)
  expectBrowsingUnchanged()
})

const historyProvider: AIProvider = {
  id: 'local', name: 'Editorial', type: 'openai', enabled: true, models: ['stable'], apiKey: '',
}

it('withdraws queued Enter when a provider rename changes the winning history result', async () => {
  mockHistoryProviders = [historyProvider]
  const oldPage = deferredPage()
  const article = { ...record('article', 'Article'), providerId: historyProvider.id }
  const notes = { ...record('notes', 'Notes'), messages: [message('note', 'Check Editorial')] }
  const page = searchPage([article, notes])
  mockLoadHistorySearchPage.mockReturnValueOnce(oldPage.promise).mockResolvedValueOnce(page)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, 'Editorial')
  await waitFor(() => expect(searchCursors()).toEqual([undefined]))
  const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
  await fireEvent(input, 'submitEditing')

  mockHistoryProviders = [{ ...historyProvider, name: 'Publishing' }]
  await screen.rerender(<ConversationsScreenContent />)
  expect(await screen.findByRole('button', { name: notes.title })).toBeEnabled()
  expect(signal?.aborted).toBe(true)
  await act(async () => { oldPage.resolve(page) })
  expect(screen.queryByRole('button', { name: article.title })).toBeNull()
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()

  await fireEvent(input, 'submitEditing')
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: notes.id, messageId: 'note', returnTo: 'history' } })
  expectBrowsingUnchanged()
})

it('does not submit against changed model aliases while waiting for the initial history read', async () => {
  useChatStore.setState({ conversations: [], isLoading: true, hasLoadedHistoryPage: false })
  mockHistoryProviders = [{ ...historyProvider, modelAliases: [{ alias: 'stable', model: 'winter' }] }]
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([{ ...target, providerId: historyProvider.id, model: 'stable' }]))
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, 'winter')
  await fireEvent(input, 'submitEditing')
  expect(mockLoadHistorySearchPage).not.toHaveBeenCalled()

  mockHistoryProviders = [{ ...historyProvider, modelAliases: [{ alias: 'stable', model: 'summer' }] }]
  await act(async () => { useChatStore.setState({ conversations: browsing, isLoading: false, hasLoadedHistoryPage: true }) })
  expect(await screen.findByText('conversation.noSearchResults')).toBeVisible()
  expect(mockToast).not.toHaveBeenCalled()
  expect(router.push).not.toHaveBeenCalled()
  await fireEvent(input, 'submitEditing')
  expect(mockToast).toHaveBeenCalledTimes(1)
})

it('keeps the pending scan and Enter when only provider health changes', async () => {
  mockHistoryProviders = [historyProvider]
  const firstPage = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(firstPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)
  await fireEvent.changeText(input, 'Editorial')
  await waitFor(() => expect(searchCursors()).toEqual([undefined]))
  const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
  await fireEvent(input, 'submitEditing')
  mockHistoryProviders = [{ ...historyProvider, lastTestStatus: 'ok' }]
  await screen.rerender(<ConversationsScreenContent />)
  expect(signal?.aborted).toBe(false)
  await act(async () => { firstPage.resolve(searchPage([{ ...target, providerId: historyProvider.id }])) })
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
  expect(searchCursors()).toEqual([undefined])
  expectBrowsingUnchanged()
})

it('does not carry a pending Enter to matches ranked in a different app language', async () => {
  const pendingPage = deferredPage()
  const english = en.messageBubble.error.network_error
  const failed = { ...record('failed', 'Connection test'), messages: [{
    ...message('failed-reply', zhCN.chatRunner.userError.network),
    status: 'error' as const, errorCode: 'network_error' as const, errorHasPartialResponse: false,
  }] }
  const notes = { ...record('notes', 'Troubleshooting notes'), messages: [message('notes-reply', `Check for ${english}`)] }
  const page = searchPage([failed, notes])
  mockLoadHistorySearchPage.mockReturnValueOnce(pendingPage.promise).mockResolvedValueOnce(page)
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, english)
    await waitFor(() => expect(searchCursors()).toEqual([undefined]))
    const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
    await fireEvent(input, 'submitEditing')

    await mockHistoryI18n.changeLanguage('zh-CN')
    await screen.rerender(<ConversationsScreenContent />)
    expect(await screen.findByRole('button', { name: notes.title })).toBeEnabled()
    expect(signal?.aborted).toBe(true)
    await act(async () => { pendingPage.resolve(page) })
    expect(screen.queryByRole('button', { name: failed.title })).toBeNull()
    expect(router.push).not.toHaveBeenCalled()

    await fireEvent(input, 'submitEditing')
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: notes.id, messageId: 'notes-reply', returnTo: 'history' } })
    expectBrowsingUnchanged()
  } finally {
    await mockHistoryI18n.changeLanguage('en')
  }
})

it('advances short pages before yielding to a queued query replacement', async () => {
  const oldPageCount = 600
  const oldPages = Array.from({ length: oldPageCount }, (_, index) => record(`old-page-${index}`, `Archived fixture ${index}`))
  const firstPage = deferredPage()
  const replacement = record('immediate-replacement', 'Revised checklist')
  let oldSignal: AbortSignal | undefined
  let oldReads = 0
  mockLoadHistorySearchPage.mockImplementation(input => {
    if (oldSignal && input?.signal !== oldSignal) return Promise.resolve(searchPage([replacement]))
    oldSignal = input?.signal
    const index = oldReads++
    if (index === 0) return firstPage.promise
    return Promise.resolve(searchPage([oldPages[index]], index + 1 < oldPageCount ? `old-cursor-${index + 1}` : undefined))
  })

  jest.useFakeTimers()
  const now = jest.spyOn(performance, 'now').mockReturnValue(0)
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Archived')
    await fireEvent(input, 'submitEditing')
    const replaceQuery = jest.fn(() => fireEvent.changeText(input, 'Revised'))
    setTimeout(() => { void replaceQuery() }, 0)

    await act(async () => firstPage.resolve(searchPage([oldPages[0]], 'old-cursor-1')))
    expect(replaceQuery).not.toHaveBeenCalled()
    expect(oldReads).toBeGreaterThan(2)
    expect(oldReads).toBeLessThan(oldPageCount)
    expect(oldSignal?.aborted).toBe(false)
    expect(screen.getByTestId('web-history-search-list')).toHaveProp('aria-busy', true)
    expect(screen.getByRole('button', { name: oldPages[0].title })).toBeDisabled()
    expect(router.push).not.toHaveBeenCalled()

    const readsAtYield = oldReads
    await jest.advanceTimersByTimeAsync(0)
    await replaceQuery.mock.results[0]?.value
    await act(async () => { await jest.advanceTimersByTimeAsync(100) })
    expect(replaceQuery).toHaveBeenCalledTimes(1)
    expect(oldSignal?.aborted).toBe(true)
    expect(oldReads).toBe(readsAtYield)
    expect(mockLoadHistorySearchPage.mock.calls.at(-1)?.[0]?.cursor).toBeUndefined()
    expect(screen.getByRole('button', { name: replacement.title })).toBeEnabled()
    expect(screen.queryByTestId(/^search-preview-old-page-/)).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
    expectBrowsingUnchanged()
  } finally {
    platform.restore()
    now.mockRestore()
    jest.useRealTimers()
  }
})

it('cancels unfinished assistant text filtering when the query changes', async () => {
  const answer = `Retired draft <think>${'hidden context '.repeat(375_000)}</think>`
  const readAnswer = jest.fn(() => answer)
  const readLaterTitle = jest.fn(() => 'Retired draft later result')
  const assistantMessage = message('answer', '')
  Object.defineProperty(assistantMessage, 'responseText', { get: readAnswer })
  const long = { ...record('long-assistant', 'Archived notes'), messages: [assistantMessage] }
  const later = record('later', '')
  Object.defineProperty(later, 'title', { get: readLaterTitle })
  const replacement = record('replacement', 'Revised checklist')
  const firstPage = deferredPage()
  mockLoadHistorySearchPage.mockReturnValueOnce(firstPage.promise).mockResolvedValueOnce(searchPage([replacement]))

  jest.useFakeTimers()
  try {
    const screen = await render(<ConversationsScreenContent />)
    const input = screen.getByLabelText(searchLabel)
    await fireEvent.changeText(input, 'Retired draft')
    const signal = mockLoadHistorySearchPage.mock.calls[0][0]?.signal
    expect(signal?.aborted).toBe(false)
    expect(readAnswer).not.toHaveBeenCalled()

    await act(async () => firstPage.resolve(searchPage([long, later])))
    // Stop the fake scheduler as soon as the assistant body has entered the scanner.
    await waitFor(() => expect(readAnswer).toHaveBeenCalled(), { interval: 1 })
    expect(readLaterTitle).not.toHaveBeenCalled()
    expect(screen.getByText('conversation.searchPending')).toBeVisible()

    await fireEvent(input, 'submitEditing')
    await fireEvent.changeText(input, 'Revised')
    expect(signal?.aborted).toBe(true)
    await act(async () => { await jest.advanceTimersByTimeAsync(100) })

    expect(screen.getByRole('button', { name: replacement.title })).toBeEnabled()
    expect(readLaterTitle).not.toHaveBeenCalled()
    expect(screen.queryByTestId('search-preview-long-assistant')).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
    expect(searchCursors()).toEqual([undefined, undefined])
    expectBrowsingUnchanged()
  } finally {
    jest.useRealTimers()
  }
})

function renderRealHistoryRows() {
  const rows = jest.requireMock<typeof import('@/components/conversations/ConversationRow')>('@/components/conversations/ConversationRow')
  const { ConversationRow } = jest.requireActual<typeof rows>('@/components/conversations/ConversationRow')
  return jest.spyOn(rows, 'ConversationRow').mockImplementation(props => <ConversationRow {...props} />)
}

it.each(['unsaved', 'failed'] as const)('recovers the %s title after dismissing the standalone history route and returning', async status => {
  const realRow = renderRealHistoryRows()
  const draft = '  New project name  '
  const navigation = jest.requireActual<typeof import('expo-router')>('expo-router').router
  const rename = jest.fn().mockResolvedValue(true)
  persistence.renameRecord = rename
  try {
    await withHistoryRouter(async view => {
      await fireEvent.press(await view.findByLabelText(`messageBubble.actions: ${recent.title}`))
      await fireEvent.press(view.getByLabelText('conversation.rename'))
      await fireEvent.changeText(view.getByLabelText('conversation.renameAccessibilityLabel'), draft)
      if (status === 'failed') {
        rename.mockRejectedValueOnce(new Error('Storage unavailable'))
        await fireEvent.press(view.getByLabelText('common.save'))
        await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'conversation.renameFailed' })))
      }
      const { onChangeText: oldChange, onSubmitEditing: oldSubmit } = view.getByDisplayValue(draft).props
      await act(() => navigation.dismissTo('/'))
      expect(await view.findByTestId('history-home')).toBeVisible()
      expect(view.queryByDisplayValue(draft, { includeHiddenElements: true })).toBeNull()
      await act(() => router.push('/conversations'))
      const input = await view.findByDisplayValue(draft)
      expect(input).toBeEnabled()
      expect(input.props.autoFocus).toBe(false)
      await act(() => oldSubmit())
      expect(rename).toHaveBeenCalledTimes(status === 'failed' ? 1 : 0)
      await fireEvent.changeText(input, '  Final name  ')
      await act(() => oldChange('Late input from dismissed history'))
      await fireEvent.press(view.getByLabelText('common.save'))
      expect(rename).toHaveBeenLastCalledWith(recent.id, 'Final name', expect.any(Number))
      expect(await view.findByLabelText('Final name')).toBeEnabled()
    })
  } finally {
    realRow.mockRestore()
  }
})

it.each(['delete', 'clear', 'restore'] as const)('forgets the hidden title draft on %s even if the conversation ID is reused', async action => {
  const realRow = renderRealHistoryRows()
  const page = (visible: boolean) => <ConversationRenameDrafts>{visible ? <ConversationsScreenContent /> : null}</ConversationRenameDrafts>
  try {
    const view = await render(page(true))
    await fireEvent.press(await view.findByLabelText(`messageBubble.actions: ${recent.title}`))
    await fireEvent.press(view.getByLabelText('conversation.rename'))
    await fireEvent.changeText(view.getByLabelText('conversation.renameAccessibilityLabel'), 'Previous title draft')
    await view.rerender(page(false))
    await act(async () => {
      if (action === 'delete') await deleteConversationRecord(recent.id)
      else if (action === 'clear') await replaceConversationRecords([])
      else notifyConversationEditorInvalidation(new Set([recent.id]))
      useChatStore.setState({ conversations: [{ ...recent, title: 'Replacement' }] })
    })
    await view.rerender(page(true))
    expect(view.getByLabelText('Replacement')).toBeEnabled()
    expect(view.queryByDisplayValue('Previous title draft')).toBeNull()
  } finally {
    realRow.mockRestore()
  }
})

it('keeps the title draft when deleting another result refreshes the same search', async () => {
  const realRow = renderRealHistoryRows()
  const refreshed = deferredPage()
  const draft = '  Archived project plan  '
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([target, partial])).mockReturnValueOnce(refreshed.promise)
    .mockResolvedValueOnce(searchPage([{ ...target, title: draft.trim() }]))
  jest.mocked(persistence.deleteRecord).mockResolvedValueOnce(undefined)
  persistence.renameRecord = jest.fn().mockResolvedValue(true)
  try {
    const screen = await render(<ConversationRenameDrafts><ConversationsScreenContent /></ConversationRenameDrafts>)
    await fireEvent.changeText(screen.getByLabelText(searchLabel), 'Archived')
    await fireEvent.press(await screen.findByLabelText(`messageBubble.actions: ${target.title}`))
    await fireEvent.press(screen.getByLabelText('conversation.rename'))
    const input = screen.getByLabelText('conversation.renameAccessibilityLabel')
    await fireEvent.changeText(input, draft)
    await fireEvent(input, 'blur')
    await act(async () => { await deleteConversationRecord(partial.id) })
    await waitFor(() => expect(mockLoadHistorySearchPage).toHaveBeenCalledTimes(2))
    expect(screen.queryByDisplayValue(draft)).toBeNull()
    expect(screen.queryByLabelText(partial.title)).toBeNull()

    await act(async () => { refreshed.resolve(searchPage([target])) })
    expect(await screen.findByDisplayValue(draft)).toBeEnabled()
    expect(screen.queryByLabelText(partial.title)).toBeNull()
    expect(persistence.renameRecord).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByLabelText('common.save'))
    expect(persistence.renameRecord).toHaveBeenCalledTimes(1)
    expect(persistence.renameRecord).toHaveBeenCalledWith(target.id, draft.trim(), expect.any(Number))
    expect(await screen.findByLabelText(draft.trim())).toBeEnabled()
    expect(screen.queryByDisplayValue(draft)).toBeNull()
  } finally {
    realRow.mockRestore()
  }
})

it('discards a queued Enter and late matches when a committed deletion refreshes the same query', async () => {
  const stalePage = deferredPage()
  const refreshedPage = deferredPage()
  const lateMatch = record('late', 'Archived stale draft')
  jest.mocked(persistence.deleteRecord).mockResolvedValueOnce(undefined)
  mockLoadHistorySearchPage.mockResolvedValueOnce(searchPage([partial], searchNextCursor))
    .mockReturnValueOnce(stalePage.promise).mockReturnValueOnce(refreshedPage.promise)
  const screen = await render(<ConversationsScreenContent />)
  const input = screen.getByLabelText(searchLabel)

  await fireEvent.changeText(input, 'Archived')
  expect(await screen.findByRole('button', { name: partial.title })).toBeDisabled()
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor]))
  const staleSignal = mockLoadHistorySearchPage.mock.calls[1][0]?.signal
  expect(staleSignal?.aborted).toBe(false)
  await fireEvent(input, 'submitEditing')

  await act(async () => { await deleteConversationRecord(partial.id) })
  await waitFor(() => expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined]))
  expect(persistence.deleteRecord).toHaveBeenCalledWith(partial.id)
  expect(screen.getByLabelText(searchLabel)).toHaveDisplayValue('Archived')
  expect(staleSignal?.aborted).toBe(true)
  expect(screen.queryByRole('button', { name: partial.title })).toBeNull()

  await act(async () => { stalePage.resolve(searchPage([lateMatch], 'stale-page-cursor', 1)) })
  expect(screen.queryByRole('button', { name: lateMatch.title })).toBeNull()
  await act(async () => { refreshedPage.resolve(searchPage([target])) })
  expect(await screen.findByRole('button', { name: target.title })).toBeEnabled()
  expect(screen.queryByRole('button', { name: lateMatch.title })).toBeNull()
  expect(screen.queryByText('conversation.searchRecordsSkipped')).toBeNull()
  expect(searchCursors()).toEqual([undefined, searchNextCursor, undefined])
  expect(router.push).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()

  await fireEvent(screen.getByLabelText(searchLabel), 'submitEditing')
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: target.id, returnTo: 'history' } })
  expectBrowsingUnchanged()
})

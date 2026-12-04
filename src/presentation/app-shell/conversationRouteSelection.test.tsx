import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import { bindConversationStorePersistence, releaseConversationStorePersistence } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { Conversation } from '@/types/chatContracts'
import ConversationDeepLinkScreen from '../../../app/chat/[id]'

const mockRoute: { id: string; focused: boolean; messageId?: string | string[]; returnTo?: string } = { id: 'source', focused: true }
const mockSelect = jest.fn()
const mockEnsureLoaded = jest.fn()
const mockSetParams = jest.fn()
const mockWorkspace = jest.fn((_props: unknown) => null)
const mockNavigation = { setParams: mockSetParams }
let mockConversations: Conversation[] = []
let mockUseRealStore = false

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: mockRoute.id, messageId: mockRoute.messageId, returnTo: mockRoute.returnTo }),
  useNavigation: () => mockNavigation,
  useNavigationContainerRef: () => ({ getRootState: () => undefined }),
  useFocusEffect: (effect: () => void | (() => void)) => {
    const focused = mockRoute.focused
    require('react').useEffect(() => focused ? effect() : undefined, [focused, effect])
  },
  router: { canGoBack: () => true, back: jest.fn(), replace: jest.fn(), push: jest.fn() },
}))
jest.mock('expo-router/react-navigation', () => ({ useIsFocused: () => mockRoute.focused }))
jest.mock('@/store/chatStore', () => ({
  useChatStore: (selector: (state: unknown) => unknown) => mockUseRealStore
    ? jest.requireActual<typeof import('@/store/chatStore')>('@/store/chatStore').useChatStore(selector)
    : selector({ conversations: mockConversations, select: mockSelect, ensureLoaded: mockEnsureLoaded }),
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: { ui: { family: 'minimal' } } }) }))
jest.mock('@/components/chat/ChatWorkspace', () => ({ ChatWorkspace: (props: unknown) => mockWorkspace(props) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => ({ IsleEmptyState: ({ title, actionLabel, onAction }: any) => {
  const { Pressable, Text } = require('react-native')
  return <><Text>{title}</Text><Pressable accessibilityRole="button" accessibilityLabel={actionLabel} onPress={onAction}><Text>{actionLabel}</Text></Pressable></>
}, IsleButton: ({ label, onPress }: any) => {
  const { Pressable, Text } = require('react-native')
  return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}><Text>{label}</Text></Pressable>
} }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: any) => children }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: () => () => null }))

function source(): Conversation {
  return {
    id: 'source', title: 'Original', providerId: 'provider', model: 'model',
    systemPrompt: '', temperature: 0.3, maxTokens: 512,
    messages: [], createdAt: 1, updatedAt: 1,
  }
}

const { useChatStore: realChatStore } = jest.requireActual<typeof import('@/store/chatStore')>('@/store/chatStore')

beforeEach(() => {
  mockRoute.focused = true
  mockRoute.id = 'source'
  delete mockRoute.messageId
  delete mockRoute.returnTo
  mockUseRealStore = false
  mockConversations = [source()]
  mockSelect.mockClear()
  mockWorkspace.mockClear()
  mockSetParams.mockClear()
  mockEnsureLoaded.mockReset().mockResolvedValue(false)
})

it('passes a precise link as view state and only removes the parameter on an explicit dismissal', async () => {
  mockRoute.messageId = ['old-answer', 'ignored']
  const view = await render(<ConversationDeepLinkScreen />)
  const props = mockWorkspace.mock.lastCall?.[0] as { focusMessageId?: string; active: boolean; onDismissMessageFocus: () => void }
  expect(props.focusMessageId).toBe('old-answer')
  expect(props.active).toBe(true)
  expect(mockSetParams).not.toHaveBeenCalled()
  await act(props.onDismissMessageFocus)
  expect(mockSetParams).toHaveBeenCalledWith({ messageId: undefined })
  mockRoute.focused = false
  await view.rerender(<ConversationDeepLinkScreen />)
  expect(mockWorkspace.mock.lastCall?.[0]).toMatchObject({ active: false })
})

it('does not reselect a hidden source on updates, but reselects it when Back returns focus', async () => {
  const view = await render(<ConversationDeepLinkScreen />)
  expect(mockSelect.mock.calls).toEqual([['source']])

  mockRoute.focused = false
  await view.rerender(<ConversationDeepLinkScreen />)
  mockConversations = [{ ...mockConversations[0], title: 'Background update' }]
  await view.rerender(<ConversationDeepLinkScreen />)
  expect(mockSelect.mock.calls).toEqual([['source']])

  mockRoute.focused = true
  await view.rerender(<ConversationDeepLinkScreen />)
  expect(mockSelect.mock.calls).toEqual([['source'], ['source']])
})

it('selects a record loaded while focused without rewriting selection for every message update', async () => {
  mockConversations = []
  const view = await render(<ConversationDeepLinkScreen />)
  expect(mockSelect).not.toHaveBeenCalled()
  mockConversations = [source()]
  await view.rerender(<ConversationDeepLinkScreen />)
  expect(mockSelect.mock.calls).toEqual([['source']])
  mockConversations = [{ ...mockConversations[0], messages: [
    { id: 'answer', role: 'assistant', content: 'A new delta', status: 'streaming', timestamp: 2 },
  ] }]
  await view.rerender(<ConversationDeepLinkScreen />)
  expect(mockSelect.mock.calls).toEqual([['source']])
})

it('opens a search-only result by reading only its ID, without advancing the browse page', async () => {
  const previous = realChatStore.getState()
  const browsed = source()
  const hit = { ...source(), id: 'search-only', title: 'Archived result' }
  const browsePage = { historyCursor: 'browse-next', historyHasMore: true, historyLoadingMore: false, historyPageFailed: false }
  let complete!: (conversation: Conversation) => void
  const pending = new Promise<Conversation>(resolve => { complete = resolve })
  const persistence = {
    loadRecord: jest.fn((_id: string, _signal?: AbortSignal) => pending),
    loadHistoryPage: jest.fn(async () => ({ rows: [], hasMore: false })), loadSearchPage: jest.fn(),
    saveRecord: jest.fn(), deleteRecord: jest.fn(), replaceRecords: jest.fn(), readActiveSelection: jest.fn(),
    writeActiveSelection: jest.fn(async () => undefined),
  } satisfies ConversationStorePersistencePort & { loadSearchPage: jest.Mock }
  bindConversationStorePersistence(persistence)
  mockUseRealStore = true
  mockRoute.id = hit.id
  mockRoute.returnTo = 'history'
  realChatStore.setState({ ...browsePage, conversations: [browsed], currentId: browsed.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ConversationDeepLinkScreen />)
    expect(view.getByText('common.loading')).toBeVisible()
    await waitFor(() => expect(persistence.loadRecord.mock.calls).toEqual([[hit.id, expect.any(AbortSignal)]]))
    expect(persistence.loadRecord.mock.calls[0][1]?.aborted).toBe(false)
    expect(realChatStore.getState().currentId).toBe(browsed.id)

    await act(async () => { complete(hit) })
    expect(mockWorkspace.mock.lastCall?.[0]).toMatchObject({ conversation: { id: hit.id, title: hit.title }, active: true })
    expect(realChatStore.getState()).toMatchObject({ ...browsePage, currentId: hit.id })
    expect(realChatStore.getState().conversations.map(({ id }) => id)).toEqual([browsed.id, hit.id])
    expect(realChatStore.getState().conversations[0]).toBe(browsed)
    expect(persistence.loadRecord).toHaveBeenCalledTimes(1)
    expect(persistence.loadHistoryPage).not.toHaveBeenCalled()
    expect(persistence.loadSearchPage).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    mockUseRealStore = false
    realChatStore.setState(previous, true)
    releaseConversationStorePersistence(persistence)
  }
})

it('reads the exact missing local ID, distinguishes failure from absence, and permits retry', async () => {
  mockConversations = []
  mockEnsureLoaded.mockRejectedValueOnce(new Error('storage unavailable'))
  const view = await render(<ConversationDeepLinkScreen />)
  expect(mockEnsureLoaded).toHaveBeenCalledWith('source', expect.any(AbortSignal))
  expect(view.getByText('conversation.loadFailed')).toBeTruthy()
  expect(view.queryByText('conversation.notFound')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(mockEnsureLoaded).toHaveBeenCalledTimes(2)
  expect(view.getByText('conversation.notFound')).toBeTruthy()
  expect(mockSelect).not.toHaveBeenCalled()
})

it('cancels an addressed read when the route loses focus without selecting its late result', async () => {
  mockConversations = []
  let complete!: (value: boolean) => void
  mockEnsureLoaded.mockReturnValueOnce(new Promise<boolean>(resolve => { complete = resolve }))
  const view = await render(<ConversationDeepLinkScreen />)
  const signal = mockEnsureLoaded.mock.calls[0][1] as AbortSignal
  expect(view.getByText('common.loading')).toBeTruthy()
  mockRoute.focused = false
  await view.rerender(<ConversationDeepLinkScreen />)
  expect(signal.aborted).toBe(true)
  await act(() => complete(true))
  expect(mockSelect).not.toHaveBeenCalled()
})

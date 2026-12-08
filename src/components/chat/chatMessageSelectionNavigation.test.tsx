import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { Text } from 'react-native'
import { ExpoRoot, router, Stack } from 'expo-router'
import { getMockContext } from 'expo-router/testing-library'
import * as Clipboard from 'expo-clipboard'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import type { AssistantRun } from '@/modules/assistant-runtime'
import type { Conversation } from '@/types/chatContracts'
import * as messageActionCommand from '@/presentation/features/conversations/conversationMessageActionCommand'
import { getWorkflowPendingActionFromMessage } from '@/presentation/features/conversations/workflowMessageActionSelectors'
import {
  bindConversationStorePersistence,
  releaseConversationStorePersistence,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'
import {
  bindConversationMessageRuntime,
  releaseConversationMessageRuntime,
  type ConversationMessageRuntime,
} from '@/presentation/features/conversations/conversationMessageRuntimeBinding'
import { IsleDialogProvider, useIsleDialog } from '@/components/ui/isle/Dialog'
import ConversationDeepLinkScreen from '../../../app/chat/[id]'

let mockDeleting: Promise<number> | undefined
let mockExporting: Promise<boolean> | undefined
let mockEditing: Promise<void> | undefined
let mockMotion: 'none' | 'full' = 'none'
let mockSingleMessageActions = false
const mockApplyStarter = jest.fn()
let mockDialog: ReturnType<typeof useIsleDialog>

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000001' }))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file://synthetic-export/', documentDirectory: null, EncodingType: { UTF8: 'utf8' },
  makeDirectoryAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(),
}))
jest.mock('@/store/settingsStore', () => {
  const state = { settings: { hapticsEnabled: false }, providers: [] }
  return { useSettingsStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) }
})
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isDark: false }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => mockMotion }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: any) => children }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: () => () => null }))
jest.mock('@/bootstrap/contentReporting', () => ({ contentReporting: { configuration: null } }))
jest.mock('@/services/speech', () => ({ speakText: jest.fn() }))
jest.mock('./MessageBubble', () => ({ MessageBubble: ({ message, onDelete }: {
  message: Conversation['messages'][number]; onDelete: (message: Conversation['messages'][number]) => void
}) => {
  const { Pressable, Text } = require('react-native')
  return <Pressable accessibilityRole="button" accessibilityLabel={'Delete message ' + message.id}
    onPress={() => onDelete(message)}><Text>{message.content}</Text></Pressable>
} }))
jest.mock('@shopify/flash-list', () => ({ FlashList: ({ data, renderItem, keyExtractor }: {
  data: Conversation['messages']; renderItem: (info: { item: Conversation['messages'][number]; index: number }) => unknown
  keyExtractor: (message: Conversation['messages'][number]) => string
}) => {
  const React = require('react')
  return data.map((item, index) => <React.Fragment key={keyExtractor(item)}>{renderItem({ item, index })}</React.Fragment>)
} }))
jest.mock('./ChatReplyFallbackNotice', () => ({ ChatReplyFallbackNotice: () => null }))
jest.mock('./chatActiveWorkspaceLayoutState', () => ({ useChatActiveWorkspaceLayoutState: () => ({}) }))
jest.mock('./chatMessageListScrollState', () => ({ useChatMessageListScrollController: () => ({}) }))
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({ useWorkspaceViewport: () => ({ width: 400, height: 800, fontScale: 1 }) }))
jest.mock('@/components/chat/ChatWorkspace', () => {
  const { useChatActiveWorkspaceControllers } = require('./chatActiveWorkspaceControllers')
  const { ChatActiveMessageFeed } = require('./ChatActiveMessageFeed')
  const { buildChatActiveMessageListProps } = require('./chatActiveWorkspaceMessageListProps')
  const { useIsleDialog } = require('@/components/ui/isle/Dialog')
  const { useChatStore } = require('@/store/chatStore')
  const { Pressable, Text } = require('react-native')
  return { ChatWorkspace: ({ active, conversation }: { active: boolean; conversation: Conversation }) => {
    const controllers = useChatActiveWorkspaceControllers({
      active, conversation, dialog: useIsleDialog(), onApplyStarter: mockApplyStarter,
      updateConversation: useChatStore.getState().updateConversation, removeMessage: useChatStore.getState().removeMessage, modelAccessSettings: {},
    })
    const selection = controllers.messageSelectionController
    const feed = buildChatActiveMessageListProps({
      active, conversation, provider: undefined, multimodalPolicy: {}, memoryStatus: {},
      modeEmptyTitle: '', modeEmptyDescription: '', activityLabel: '', isStreaming: false, motion: mockMotion,
      conversationTasks: [], viewportHeight: 800, messageListBottomPadding: 0,
      visualTopInset: 0, listRef: { current: null },
      dialog: useIsleDialog(), onApplyStarter: mockApplyStarter, refreshSkills: async () => {},
      openAgentWorkflowSettings: () => {},
      goProviders: () => {}, goMemoryReview: () => {}, setComposerPanel: () => {},
      activeActionMessageId: null, setActiveActionMessageId: () => {},
      messageSelectionController: selection, messageListController: controllers.messageListController,
      activeActions: controllers.activeActions, layoutState: {
        closeOptionsFromBackground: () => {}, conversationHeaderTopPadding: 0, emptyConversationTopPadding: 0,
        messageListLayout: { readingColumnMaxWidth: 400, horizontalPadding: 12 }, messageListTopInset: 0, messageListClipTop: 0,
      },
    })
    return <>
      <Text testID="selection-route-active">{String(active)}</Text>
      {mockSingleMessageActions ? <ChatActiveMessageFeed {...feed} /> : null}
      <Text testID="selected-message-count">{selection.selectedMessages.length}</Text>
      <Text testID="rewinding-message-count">{selection.rewindingMessageIds.size}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Select first message"
        onPress={() => selection.startMessageMultiSelect(conversation.messages[0])}><Text>Select</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Delete selected messages"
        onPress={() => { mockDeleting = selection.deleteSelectedMessages() }}><Text>Delete selected</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Export selected messages"
        onPress={() => { mockExporting = selection.exportSelectedMessages() }}><Text>Export selected</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Edit first message"
        onPress={() => { mockEditing = selection.editUserMessage(conversation.messages[0]) }}><Text>Edit first</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Review pending action"
        onPress={() => controllers.activeActions.confirmActionFromMessage(conversation.messages.find(message => message.role === 'assistant')!)}><Text>Review</Text></Pressable>
    </>
  } }
})

function Layout() {
  return <IsleDialogProvider><CaptureDialog /><Stack screenOptions={{ animation: 'none', headerShown: false }} /></IsleDialogProvider>
}
function CaptureDialog() { mockDialog = useIsleDialog(); return null }

const routes = {
  _layout: Layout,
  index: () => <Text>History origin</Text>,
  settings: () => <Text>Settings destination</Text>,
  'chat/[id]': ConversationDeepLinkScreen,
}

function conversation(id: string): Conversation {
  return {
    id, title: `Synthetic ${id}`, providerId: 'synthetic', model: 'synthetic', systemPrompt: '',
    temperature: 0.7, maxTokens: 512, generationParameterOverrides: {}, createdAt: 1, updatedAt: 2,
    messages: [{ id: `${id}-message`, role: 'user', content: `Retained ${id} text`, timestamp: 1, status: 'done' }],
  }
}

function pendingReviewFixture() {
  const source = conversation('source'), next = conversation('next')
  source.messages.push({ id: 'source-pending', role: 'assistant', content: 'Pending synthetic review', timestamp: 2, status: 'done',
    reasoning: [{ id: 'pending-review', type: 'system', title: 'Agent workflow', content: '', status: 'pending', startedAt: 2,
      metadata: { pendingModelOperationRunId: 'synthetic-run', pendingAction: {
        id: 'synthetic-call', reason: 'permission_required', title: 'Confirm operation', summary: 'Review synthetic operation',
        toolName: 'synthetic-review', toolId: 'synthetic-review', source: 'builtin', permission: 'destructive', confirmable: true,
        resumeToolRequest: { toolId: 'synthetic-review', name: 'synthetic-review', source: 'builtin', arguments: {} }, createdAt: Date.now(),
      } } }] })
  expect(getWorkflowPendingActionFromMessage(source.messages[1])).toEqual(expect.objectContaining({
    confirmable: true, resumeToolRequest: expect.objectContaining({ toolId: 'synthetic-review' }),
  }))
  const run = { id: 'synthetic-run', conversationId: source.id, responseMessageId: 'source-pending', status: 'awaiting-confirmation',
    pendingModelOperation: { operationId: 'synthetic-review', requestedAt: Date.now(),
      continuationToken: 'synthetic-token', continuationDigest: 'synthetic-digest',
      continuationState: { call: { operationId: 'synthetic-review', arguments: {} } } },
  } as unknown as AssistantRun
  return { source, next, run }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockMotion = 'none'
  mockSingleMessageActions = false
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
  jest.mocked(Sharing.shareAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.makeDirectoryAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.writeAsStringAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})

it.each(['back', 'covered', 'changed conversation'] as const)(
  'retires a single-message deletion when its actual conversation route is %s', async navigation => {
    mockSingleMessageActions = true
    const previous = useChatStore.getState()
    const source = conversation('source'), next = conversation('next')
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      await fireEvent.press(view.getByRole('button', { name: 'Delete message source-message' }))
      expect(view.getByText('messageBubble.deleteConfirmTitle')).toBeVisible()
      const activateOldConfirmation = view.getByRole('button', { name: 'common.delete' }).props.onClick

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(view.getByText('History origin')).toBeVisible()
      if (navigation === 'covered') expect(view.getByText('Settings destination')).toBeVisible()
      if (navigation === 'changed conversation') expect(useChatStore.getState().currentId).toBe(next.id)
      const staleDialogVisible = Boolean(view.queryByText('messageBubble.deleteConfirmTitle'))
      let unrelated!: Promise<boolean>
      await act(async () => {
        unrelated = mockDialog.confirm({ title: 'Unrelated message approval', confirmLabel: 'Approve unrelated message' })
        activateOldConfirmation({ nativeEvent: {} })
        await Promise.resolve()
      })
      expect({ staleDialogVisible, state: JSON.stringify(useChatStore.getState().conversations),
        persisted: JSON.stringify([...records.values()]), writes: saveRecord.mock.calls.length })
        .toEqual({ staleDialogVisible: false, state: original, persisted: original, writes: 0 })
      expect(view.getByText('Unrelated message approval')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'Approve unrelated message' }))
      expect(await unrelated).toBe(true)

      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      await fireEvent.press(view.getByRole('button', { name: 'Delete message source-message' }))
      await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
      await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(1))
      expect(useChatStore.getState().conversations.find(record => record.id === source.id)?.messages).toEqual([])
      expect(records.get(source.id)?.messages).toEqual([])
      expect(records.get(next.id)).toEqual(next)
    } finally {
      await view?.unmount()
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

it.each(['back', 'covered', 'changed conversation'] as const)(
  'retires a deletion confirmation when its actual conversation route is %s', async navigation => {
    const previous = useChatStore.getState()
    const source = conversation('source'), next = conversation('next')
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    mockDeleting = undefined
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
      await fireEvent.press(view.getByRole('button', { name: 'Delete selected messages' }))
      expect(view.getByText('messageBubble.multiSelectDeleteTitle')).toBeVisible()
      const activateOldConfirmation = view.getByRole('button', { name: 'common.delete' }).props.onClick
      const deleting = mockDeleting!
      expect(saveRecord).not.toHaveBeenCalled()

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(await view.findByText('History origin')).toBeVisible()
      if (navigation === 'covered') {
        expect(await view.findByText('Settings destination')).toBeVisible()
        expect(view.getByTestId('selection-route-active', { includeHiddenElements: true })).toHaveTextContent(/^false$/)
      }
      if (navigation === 'changed conversation') await waitFor(() => expect(useChatStore.getState().currentId).toBe(next.id))
      const staleDialogVisible = Boolean(view.queryByText('messageBubble.multiSelectDeleteTitle'))
      // A previously queued activation must not mutate the departed conversation or consume the next dialog.
      let unrelated!: Promise<boolean>
      await act(() => {
        unrelated = mockDialog.confirm({ title: 'Unrelated approval', confirmLabel: 'Approve unrelated' })
        activateOldConfirmation({ nativeEvent: {} })
      })
      const deleted = await deleting
      const state = JSON.stringify(useChatStore.getState().conversations)
      const persisted = JSON.stringify([...records.values()])
      expect({ staleDialogVisible, deleted, state, persisted, writes: saveRecord.mock.calls.length })
        .toEqual({ staleDialogVisible: false, deleted: 0, state: original, persisted: original, writes: 0 })
      expect(view.queryByText('messageBubble.multiSelectDeleted')).toBeNull()
      expect(view.getByText('Unrelated approval')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'Approve unrelated' }))
      expect(await unrelated).toBe(true)

      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
      await fireEvent.press(view.getByRole('button', { name: 'Delete selected messages' }))
      const currentDeletion = mockDeleting!
      await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
      expect(await currentDeletion).toBe(1)
      expect(useChatStore.getState().conversations.find(record => record.id === source.id)?.messages).toEqual([])
      expect(records.get(source.id)?.messages).toEqual([])
      expect(records.get(next.id)).toEqual(next)
      expect(saveRecord).toHaveBeenCalledTimes(1)
    } finally {
      await view?.unmount()
      await mockDeleting
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

it.each((['back', 'covered', 'changed conversation'] as const).flatMap(navigation =>
  (['shown', 'waiting for lookup'] as const).map(phase => ({ navigation, phase })),
))(
  'retires a pending-message operation confirmation $phase when its actual conversation route is $navigation', async ({ navigation, phase }) => {
    const previous = useChatStore.getState()
    const { source, next, run } = pendingReviewFixture()
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    let finishLookup!: () => void
    const lookup = new Promise<AssistantRun>(resolve => { finishLookup = () => resolve(run) })
    const getLatestResponseRun = jest.fn(async () => run)
    if (phase === 'waiting for lookup') getLatestResponseRun.mockReturnValueOnce(lookup)
    const runtime: ConversationMessageRuntime = {
      getLatestResponseRun, resumePendingModelOperation: jest.fn(async () => true),
      dispatchAfterUserProjection: jest.fn(), startAfterHistoryProjection: jest.fn(),
      startConfirmedWorkflowReply: jest.fn(), cancelResponseRun: jest.fn(), listConversationToolManifests: jest.fn(),
      resolveConversationTool: jest.fn(), saveApprovedWorkflowSkillSuggestion: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    bindConversationMessageRuntime(runtime)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    const confirming = jest.spyOn(messageActionCommand, 'confirmConversationAction')
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Review pending action' }))
      expect(runtime.getLatestResponseRun).toHaveBeenCalledWith(source.id, 'source-pending')
      let activateOldConfirmation: ((event: unknown) => void) | undefined
      if (phase === 'shown') {
        expect(await view.findByText('agentTasks.confirmation')).toBeVisible()
        activateOldConfirmation = view.getByRole('button', { name: 'agentTasks.approve' }).props.onClick
      } else expect(view.queryByText('agentTasks.confirmation')).toBeNull()
      const pending = confirming.mock.results[0].value

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(view.getByText('History origin')).toBeVisible()
      if (navigation === 'covered') {
        expect(view.getByText('Settings destination')).toBeVisible()
        expect(view.getByTestId('selection-route-active', { includeHiddenElements: true })).toHaveTextContent(/^false$/)
      }
      if (navigation === 'changed conversation') expect(useChatStore.getState().currentId).toBe(next.id)
      await act(async () => { finishLookup(); await Promise.resolve() })
      const staleDialogVisible = Boolean(view.queryByText('agentTasks.confirmation'))
      if (staleDialogVisible && !activateOldConfirmation) {
        activateOldConfirmation = view.getByRole('button', { name: 'agentTasks.approve' }).props.onClick
      }
      let unrelated!: Promise<boolean>
      await act(async () => {
        unrelated = mockDialog.confirm({ title: 'Unrelated review', confirmLabel: 'Approve unrelated' })
        activateOldConfirmation?.({ nativeEvent: {} })
        await pending
      })
      expect({ staleDialogVisible, resumed: jest.mocked(runtime.resumePendingModelOperation!).mock.calls.length })
        .toEqual({ staleDialogVisible: false, resumed: 0 })
      expect(view.queryByText('messageBubble.confirmAgentActionQueued')).toBeNull()
      expect(view.queryByText('messageBubble.confirmAgentActionUnavailable')).toBeNull()
      expect(view.getByText('Unrelated review')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'Approve unrelated' }))
      expect(await unrelated).toBe(true)

      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      expect(view.getByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Review pending action' }))
      expect(await view.findByText('agentTasks.confirmation')).toBeVisible()
      const currentReview = confirming.mock.results[1].value
      await fireEvent.press(view.getByRole('button', { name: 'agentTasks.approve' }))
      expect(await currentReview).toBe(true)
      expect(runtime.resumePendingModelOperation).toHaveBeenCalledTimes(1)
      expect(runtime.resumePendingModelOperation).toHaveBeenCalledWith(source.id, 'source-pending', run.id, true,
        { continuationToken: 'synthetic-token', continuationDigest: 'synthetic-digest' }, expect.any(AbortSignal))
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(JSON.stringify([...records.values()])).toBe(original)
      expect(saveRecord).not.toHaveBeenCalled()
      expect(mockApplyStarter).not.toHaveBeenCalled()
      expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
      expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
      expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
      expect(runtime.startConfirmedWorkflowReply).not.toHaveBeenCalled()
    } finally {
      finishLookup()
      await view?.unmount()
      await Promise.all(confirming.mock.results.filter(result => result.type === 'return').map(result => result.value))
      confirming.mockRestore()
      releaseConversationMessageRuntime(runtime)
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

it.each(['back', 'covered', 'changed conversation'] as const)(
  'allows a fresh review after its actual route is %s and returned before the old lookup settles', async navigation => {
    const previous = useChatStore.getState()
    const { source, next, run } = pendingReviewFixture()
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    let finishOldLookup!: () => void, finishNewLookup!: () => void
    const oldLookup = new Promise<AssistantRun>(resolve => { finishOldLookup = () => resolve(run) })
    const newLookup = new Promise<AssistantRun>(resolve => { finishNewLookup = () => resolve(run) })
    const getLatestResponseRun = jest.fn(async () => run).mockReturnValueOnce(oldLookup).mockReturnValueOnce(newLookup)
    const runtime: ConversationMessageRuntime = {
      getLatestResponseRun, resumePendingModelOperation: jest.fn(async () => true),
      dispatchAfterUserProjection: jest.fn(), startAfterHistoryProjection: jest.fn(),
      startConfirmedWorkflowReply: jest.fn(), cancelResponseRun: jest.fn(), listConversationToolManifests: jest.fn(),
      resolveConversationTool: jest.fn(), saveApprovedWorkflowSkillSuggestion: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    bindConversationMessageRuntime(runtime)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    const confirming = jest.spyOn(messageActionCommand, 'confirmConversationAction')
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Review pending action' }))
      const oldReview = confirming.mock.results[0].value
      expect(getLatestResponseRun).toHaveBeenCalledTimes(1)
      expect(view.queryByText('agentTasks.confirmation')).toBeNull()

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(view.getByText('History origin')).toBeVisible()
      if (navigation === 'covered') expect(view.getByText('Settings destination')).toBeVisible()
      if (navigation === 'changed conversation') expect(useChatStore.getState().currentId).toBe(next.id)
      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      expect(view.getByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Review pending action' }))
      expect(getLatestResponseRun).toHaveBeenCalledTimes(2)
      const newReview = confirming.mock.results[1].value

      await act(async () => { finishOldLookup(); expect(await oldReview).toBe(false) })
      expect(view.queryByText('agentTasks.confirmation')).toBeNull()
      expect(view.queryByText('messageBubble.confirmAgentActionUnavailable')).toBeNull()
      await fireEvent.press(view.getByRole('button', { name: 'Review pending action' }))
      expect(getLatestResponseRun).toHaveBeenCalledTimes(2)
      expect(confirming).toHaveBeenCalledTimes(2)
      await act(async () => { finishNewLookup(); await Promise.resolve() })
      expect(await view.findByText('agentTasks.confirmation')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'agentTasks.approve' }))
      expect(await newReview).toBe(true)
      expect(runtime.resumePendingModelOperation).toHaveBeenCalledTimes(1)
      expect(runtime.resumePendingModelOperation).toHaveBeenCalledWith(source.id, 'source-pending', run.id, true,
        { continuationToken: 'synthetic-token', continuationDigest: 'synthetic-digest' }, expect.any(AbortSignal))
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(JSON.stringify([...records.values()])).toBe(original)
      expect(saveRecord).not.toHaveBeenCalled()
      expect(mockApplyStarter).not.toHaveBeenCalled()
      expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
      expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
      expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
      expect(runtime.startConfirmedWorkflowReply).not.toHaveBeenCalled()
    } finally {
      finishOldLookup()
      finishNewLookup()
      await view?.unmount()
      await Promise.all(confirming.mock.results.filter(result => result.type === 'return').map(result => result.value))
      confirming.mockRestore()
      releaseConversationMessageRuntime(runtime)
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

it.each((['back', 'covered', 'changed conversation'] as const).flatMap(navigation =>
  (['rewinding', 'waiting for stop'] as const).map(phase => ({ navigation, phase })),
))(
  'abandons an edit $phase when its actual conversation route is $navigation', async ({ navigation, phase }) => {
    const previous = useChatStore.getState()
    const source = conversation('source'), next = conversation('next')
    source.messages.push({ id: 'source-reply', role: 'assistant', content: 'Preserved answer', timestamp: 2, status: 'done' })
    if (phase === 'waiting for stop') source.messages[1].status = 'streaming'
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    let releaseStop!: () => void
    const stopping = new Promise<undefined>(resolve => { releaseStop = () => resolve(undefined) })
    const getLatestResponseRun = jest.fn(async () => undefined)
    if (phase === 'waiting for stop') getLatestResponseRun.mockReturnValueOnce(stopping)
    const runtime: ConversationMessageRuntime = {
      getLatestResponseRun, dispatchAfterUserProjection: jest.fn(), startAfterHistoryProjection: jest.fn(),
      startConfirmedWorkflowReply: jest.fn(), cancelResponseRun: jest.fn(), listConversationToolManifests: jest.fn(),
      resolveConversationTool: jest.fn(), saveApprovedWorkflowSkillSuggestion: jest.fn(),
    }
    bindConversationMessageRuntime(runtime)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    mockEditing = undefined
    mockMotion = 'full'
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      jest.useFakeTimers()
      await fireEvent.press(view.getByRole('button', { name: 'Edit first message' }))
      if (phase === 'rewinding') {
        await mockEditing
        expect(view.getByTestId('rewinding-message-count')).toHaveTextContent(/^2$/)
      } else {
        expect(getLatestResponseRun).toHaveBeenCalledWith(source.id, source.messages[1].id)
        expect(view.getByTestId('rewinding-message-count')).toHaveTextContent(/^0$/)
      }
      expect(saveRecord).not.toHaveBeenCalled()
      expect(mockApplyStarter).not.toHaveBeenCalled()

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(view.getByText('History origin')).toBeVisible()
      if (navigation === 'covered') {
        expect(view.getByText('Settings destination')).toBeVisible()
        expect(view.getByTestId('selection-route-active', { includeHiddenElements: true })).toHaveTextContent(/^false$/)
      }
      if (navigation === 'changed conversation') expect(useChatStore.getState().currentId).toBe(next.id)
      await act(async () => { releaseStop(); await mockEditing })
      await act(() => jest.advanceTimersByTime(180))
      if (phase === 'rewinding') {
        expect({ stateUnchanged: JSON.stringify(useChatStore.getState().conversations) === original,
          persistedUnchanged: JSON.stringify([...records.values()]) === original,
          writes: saveRecord.mock.calls.length, drafts: mockApplyStarter.mock.calls.length })
          .toEqual({ stateUnchanged: true, persistedUnchanged: true, writes: 0, drafts: 0 })
      } else {
        const rows = (record?: Conversation) => record?.messages.map(({ id, content, status }) => ({ id, content, status }))
        const expectedRows = [source.messages[0], { ...source.messages[1], status: 'cancelled' }]
          .map(({ id, content, status }) => ({ id, content, status }))
        expect({ messages: rows(useChatStore.getState().conversations.find(record => record.id === source.id)),
          persisted: rows(records.get(source.id)), drafts: mockApplyStarter.mock.calls.length,
          trimmedWrites: saveRecord.mock.calls.filter(([record]) => record.messages.length < 2).length })
          .toEqual({ messages: expectedRows, persisted: expectedRows, drafts: 0, trimmedWrites: 0 })
        expect(JSON.stringify(records.get(source.id))).toBe(JSON.stringify(useChatStore.getState().conversations.find(record => record.id === source.id)))
        expect(getLatestResponseRun).toHaveBeenCalledTimes(2)
      }
      expect(records.get(next.id)).toEqual(next)
      expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
      expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
      expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
      expect(runtime.startConfirmedWorkflowReply).not.toHaveBeenCalled()
      expect(view.queryByText('messageBubble.editInserted')).toBeNull()
      saveRecord.mockClear()

      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      expect(view.getByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      expect(view.getByTestId('rewinding-message-count')).toHaveTextContent(/^0$/)
      await fireEvent.press(view.getByRole('button', { name: 'Edit first message' }))
      await mockEditing
      await act(() => jest.advanceTimersByTime(180))
      expect(mockApplyStarter).toHaveBeenCalledTimes(1)
      expect(mockApplyStarter).toHaveBeenCalledWith(source.messages[0].content, undefined, false)
      expect(useChatStore.getState().conversations.find(record => record.id === source.id)?.messages).toEqual([])
      expect(records.get(source.id)?.messages).toEqual([])
      expect(records.get(next.id)).toEqual(next)
      expect(saveRecord).toHaveBeenCalledTimes(1)
    } finally {
      releaseStop()
      await mockEditing
      await view?.unmount()
      jest.useRealTimers()
      releaseConversationMessageRuntime(runtime)
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

it.each(['back', 'covered', 'changed conversation'] as const)(
  'retires source-disclosure consent when its actual conversation route is %s', async navigation => {
    const previous = useChatStore.getState()
    const source = conversation('source'), next = conversation('next')
    source.messages[0] = {
      ...source.messages[0], role: 'assistant',
      citations: [{ id: 'synthetic-source', type: 'knowledge', title: 'Synthetic reference', excerpt: 'Retained source excerpt' }],
    }
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    mockExporting = undefined
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
      await fireEvent.press(view.getByRole('button', { name: 'Export selected messages' }))
      expect(view.getByText('messageBubble.exportSourcesConfirmTitle')).toBeVisible()
      const activateOldConfirmation = view.getByRole('button', { name: 'messageBubble.export' }).props.onClick
      const exporting = mockExporting!
      expect(Clipboard.setStringAsync).not.toHaveBeenCalled()

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(await view.findByText('History origin')).toBeVisible()
      if (navigation === 'covered') {
        expect(await view.findByText('Settings destination')).toBeVisible()
        expect(view.getByTestId('selection-route-active', { includeHiddenElements: true })).toHaveTextContent(/^false$/)
      }
      if (navigation === 'changed conversation') await waitFor(() => expect(useChatStore.getState().currentId).toBe(next.id))
      const staleDialogVisible = Boolean(view.queryByText('messageBubble.exportSourcesConfirmTitle'))
      let unrelated!: Promise<boolean>
      await act(() => {
        unrelated = mockDialog.confirm({ title: 'Unrelated export approval', confirmLabel: 'Approve unrelated export' })
        activateOldConfirmation({ nativeEvent: {} })
      })
      const exported = await exporting
      expect({ staleDialogVisible, exported, copies: jest.mocked(Clipboard.setStringAsync).mock.calls.length,
        directories: jest.mocked(FileSystem.makeDirectoryAsync).mock.calls.length,
        files: jest.mocked(FileSystem.writeAsStringAsync).mock.calls.length,
        shares: jest.mocked(Sharing.shareAsync).mock.calls.length })
        .toEqual({ staleDialogVisible: false, exported: false, copies: 0, directories: 0, files: 0, shares: 0 })
      expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
      expect(view.queryByText('messageBubble.multiSelectShareClosed')).toBeNull()
      expect(view.getByText('Unrelated export approval')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'Approve unrelated export' }))
      expect(await unrelated).toBe(true)
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(JSON.stringify([...records.values()])).toBe(original)
      expect(saveRecord).not.toHaveBeenCalled()

      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
      await fireEvent.press(view.getByRole('button', { name: 'Export selected messages' }))
      const currentExport = mockExporting!
      await fireEvent.press(view.getByRole('button', { name: 'messageBubble.export' }))
      expect(await currentExport).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      const [[text]] = jest.mocked(Clipboard.setStringAsync).mock.calls
      expect(text).toContain(source.messages[0].content)
      expect(text).toContain('Synthetic reference')
      expect(text).not.toContain('Retained source excerpt')
      expect(text).not.toContain(next.messages[0].content)
      const uri = 'file://synthetic-export/message-export-00000000-0000-4000-8000-000000000001/Synthetic-source-messages.md'
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, text, { encoding: 'utf8' })
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
      expect(Sharing.shareAsync).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: 'text/markdown' }))
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(JSON.stringify([...records.values()])).toBe(original)
      expect(saveRecord).not.toHaveBeenCalled()
    } finally {
      await view?.unmount()
      await mockExporting
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

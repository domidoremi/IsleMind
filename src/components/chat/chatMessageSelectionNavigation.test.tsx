import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { Text } from 'react-native'
import { ExpoRoot, router, Stack } from 'expo-router'
import { getMockContext } from 'expo-router/testing-library'
import * as Clipboard from 'expo-clipboard'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { createInstance } from 'i18next'
import en from '@/i18n/resources/en.json'
import ja from '@/i18n/resources/ja.json'
import zhCN from '@/i18n/resources/zh-CN.json'
import { createResponseLifecycle, type ConversationStorePersistencePort } from '@/modules/conversations'
import { SAVED_DOCUMENT_SCHEMA, type SavedDocument } from '@/modules/documents'
import { documentLibrary } from '@/bootstrap/documentLibrary'
import { useDocumentEditorController } from '@/presentation/features/documents/useDocumentEditorController'
import type { AssistantRun } from '@/modules/assistant-runtime'
import type { Conversation, Message } from '@/types/chatContracts'
import * as messageActionCommand from '@/presentation/features/conversations/conversationMessageActionCommand'
import { getWorkflowPendingActionFromMessage } from '@/presentation/features/conversations/workflowMessageActionSelectors'
import { getWorkflowSkillSuggestionFromMessage } from '@/presentation/features/conversations/workflowSkillSuggestionSelector'
import { workflowDefinitionPolicy } from '@/bootstrap/workflowDefinitions'
import { createWorkflowSkillSuggestion } from '@/bootstrap/workflowSkills'
import { getPausedConversationResponseAction } from '@/presentation/features/conversations/pausedConversationResponseAction'
import { st } from '@/i18n/service'
import {
  bindConversationStorePersistence,
  releaseConversationStorePersistence,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { clearActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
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
let mockCopying: Promise<unknown> | undefined
let mockEditing: Promise<void> | undefined
let mockMotion: 'none' | 'full' = 'none'
let mockSingleMessageActions = false
let mockActualMessageBubble = false
let mockSelectionToolbar = false
const mockMessageContentRenders = new Map<string, number>()
const mockTranslate = (key: string) => key
let mockTranslationInstance: ReturnType<typeof createInstance> | undefined
const mockApplyStarter = jest.fn()
const mockJumpToReply = jest.fn()
let mockDialog: ReturnType<typeof useIsleDialog>

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('@/bootstrap/documentLibrary', () => ({ documentLibrary: { create: jest.fn(), get: jest.fn() } }))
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
jest.mock('react-i18next', () => ({ useTranslation: () => mockTranslationInstance
  ? jest.requireActual('react-i18next').useTranslation(undefined, { i18n: mockTranslationInstance })
  : { t: mockTranslate, i18n: { language: 'en' } } }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('react-native-gesture-handler', () => {
  const gesture = () => { const chain: any = {}; for (const key of ['runOnJS', 'enabled', 'maxDuration', 'minDuration', 'maxDistance', 'onEnd']) chain[key] = () => chain; return chain }
  return { Gesture: { Tap: gesture, LongPress: gesture, Exclusive: jest.fn() }, GestureDetector: ({ children }: any) => children }
})
jest.mock('./MessageContent', () => {
  const { Text } = require('react-native')
  return { MessageContent: ({ content }: { content: string }) => {
    if (mockActualMessageBubble) mockMessageContentRenders.set(content, (mockMessageContentRenders.get(content) ?? 0) + 1)
    return <Text>{content}</Text>
  } }
})
jest.mock('./theme-surfaces/ChatThemeSurfaces', () => ({ MessageBubbleThemeSurface: ({ children }: any) => children }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: any) => children }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: () => () => null }))
jest.mock('@/bootstrap/contentReporting', () => ({ contentReporting: { configuration: null } }))
jest.mock('@/services/speech', () => ({ speakText: jest.fn() }))
jest.mock('./MessageBubble', () => ({ MessageBubble: (props: {
  message: Conversation['messages'][number]; onDelete: (message: Conversation['messages'][number]) => void
  onRegenerate: () => void; onBranch?: (message: Conversation['messages'][number]) => void
  onRetry?: (message: Conversation['messages'][number]) => void; isLastAssistant?: boolean
  onSaveWorkflowSkill?: (message: Conversation['messages'][number]) => void
  onResumePaused?: (message: Conversation['messages'][number]) => Promise<void>
}) => {
  if (mockActualMessageBubble) {
    const { MessageBubble } = jest.requireActual('./MessageBubble')
    return <MessageBubble {...props} />
  }
  const { message, onDelete, onRegenerate, onBranch, onRetry, onSaveWorkflowSkill, onResumePaused, isLastAssistant } = props
  const { Pressable, Text } = require('react-native')
  const suggestion = require('@/presentation/features/conversations/workflowSkillSuggestionSelector').getWorkflowSkillSuggestionFromMessage(message)
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={'Delete message ' + message.id}
      onPress={() => onDelete(message)}><Text>{message.content}</Text></Pressable>
    {message.role === 'assistant' && isLastAssistant && message.status !== 'streaming' ? <Pressable accessibilityRole="button"
      accessibilityLabel={'Regenerate message ' + message.id} onPress={onRegenerate}><Text>Regenerate</Text></Pressable> : null}
    {onBranch ? <Pressable accessibilityRole="button" accessibilityLabel={'Branch message ' + message.id}
      onPress={() => onBranch(message)}><Text>Branch</Text></Pressable> : null}
    {message.role === 'assistant' && (message.status === 'error' || message.status === 'cancelled') && onRetry ?
      <Pressable accessibilityRole="button" accessibilityLabel={'Retry message ' + message.id}
        onPress={() => onRetry(message)}><Text>Retry</Text></Pressable> : null}
    {message.role === 'assistant' && message.status === 'done' && suggestion?.ok && suggestion.skill && onSaveWorkflowSkill ?
      <Pressable accessibilityRole="button" accessibilityLabel={'Save skill message ' + message.id}
        onPress={() => onSaveWorkflowSkill(message)}><Text>Save skill</Text></Pressable> : null}
    {onResumePaused && require('@/presentation/features/conversations/pausedConversationResponseAction').getPausedConversationResponseAction(message) ?
      <Pressable accessibilityRole="button" accessibilityLabel={'Resume message ' + message.id}
        onPress={() => void onResumePaused(message)}><Text>Resume</Text></Pressable> : null}
  </>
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
jest.mock('./chatMessageListScrollState', () => ({ useChatMessageListScrollController: ({ messages }: Pick<Conversation, 'messages'>) => ({
  assistantNavigationItems: require('./messageListNavigation').buildAssistantNavigationItems(messages),
  scrollToAssistantNavigationItem: mockJumpToReply,
}) }))
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({ useWorkspaceViewport: () => ({ width: 400, height: 800, fontScale: 1 }) }))
jest.mock('@/components/chat/ChatWorkspace', () => {
  const { useChatActiveWorkspaceControllers } = require('./chatActiveWorkspaceControllers')
  const { ChatActiveControlsLayer } = require('./ChatActiveControlsLayer')
  const { projectConversationDisplay } = jest.requireActual<typeof import('@/modules/conversations')>('@/modules/conversations')
  const { ChatActiveMessageFeed } = require('./ChatActiveMessageFeed')
  const { buildChatActiveMessageListProps } = require('./chatActiveWorkspaceMessageListProps')
  const { useIsleDialog } = require('@/components/ui/isle/Dialog')
  const { useChatStore } = require('@/store/chatStore')
  const { Pressable, Text } = require('react-native')
  const noop = () => {}
  const refreshSkills = async () => {}
  return { ChatWorkspace: ({ active, conversation }: { active: boolean; conversation: Conversation }) => {
    const display = projectConversationDisplay(conversation)
    const lastAnswer = display.latestGroup?.selected
    const controllers = useChatActiveWorkspaceControllers({
      active, conversation, display, dialog: useIsleDialog(), onApplyStarter: mockApplyStarter,
      updateConversation: useChatStore.getState().updateConversation, removeMessage: useChatStore.getState().removeMessage, modelAccessSettings: {},
    })
    const selection = controllers.messageSelectionController
    const feed = buildChatActiveMessageListProps({
      active, conversation, display, provider: undefined, multimodalPolicy: {}, memoryStatus: {},
      modeEmptyTitle: '', modeEmptyDescription: '', activityLabel: '', isStreaming: false, motion: mockMotion,
      regenerableAssistantId: lastAnswer?.role === 'assistant' ? lastAnswer.id : undefined,
      conversationTasks: [], viewportHeight: 800, messageListBottomPadding: 0,
      visualTopInset: 0, listRef: { current: null },
      dialog: useIsleDialog(), onApplyStarter: mockApplyStarter, refreshSkills,
      openAgentWorkflowSettings: noop,
      goProviders: noop, goMemoryReview: noop, setComposerPanel: noop,
      activeActionMessageId: null, setActiveActionMessageId: noop,
      messageSelectionController: selection, messageListController: controllers.messageListController,
      activeActions: controllers.activeActions, layoutState: {
        closeOptionsFromBackground: () => {}, conversationHeaderTopPadding: 0, emptyConversationTopPadding: 0,
        messageListLayout: { readingColumnMaxWidth: 400, horizontalPadding: 12 }, messageListTopInset: 0, messageListClipTop: 0,
      },
    })
    return <>
      <Text testID="selection-route-active">{String(active)}</Text>
      {mockSingleMessageActions ? <ChatActiveMessageFeed {...feed} /> : null}
      {mockSelectionToolbar ? <ChatActiveControlsLayer messageSelectionController={selection} composerBottomInset={0} keyboardLift={0} /> : null}
      <Text testID="selected-message-count">{selection.selectedMessages.length}</Text>
      <Text testID="multi-select-active">{String(selection.multiSelectActive)}</Text>
      <Text testID="rewinding-message-count">{selection.rewindingMessageIds.size}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Select first message"
        onPress={() => selection.startMessageMultiSelect(conversation.messages[0])}><Text>Select</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Delete selected messages"
        onPress={() => { mockDeleting = selection.deleteSelectedMessages() }}><Text>Delete selected</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Export selected messages"
        onPress={() => { mockExporting = selection.exportSelectedMessages() }}><Text>Export selected</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Copy selected messages"
        onPress={() => { mockCopying = selection.copySelectedMessages() }}><Text>Copy selected</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Copy conversation link"
        onPress={() => { mockCopying = selection.copyConversationLink() }}><Text>Copy link</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Edit first message"
        onPress={() => { mockEditing = selection.editUserMessage(conversation.messages[0]) }}><Text>Edit first</Text></Pressable>
      {conversation.messages[2]?.role === 'user' ? <Pressable accessibilityRole="button" accessibilityLabel="Edit follow-up"
        onPress={() => { mockEditing = selection.editUserMessage(conversation.messages[2]) }}><Text>Edit follow-up</Text></Pressable> : null}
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
  mockCopying = undefined
  mockTranslationInstance = undefined
  mockMotion = 'none'
  mockSingleMessageActions = false
  mockActualMessageBubble = false
  mockSelectionToolbar = false
  mockMessageContentRenders.clear()
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
  jest.mocked(Sharing.shareAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.makeDirectoryAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.writeAsStringAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})

it.each([
  ...(['copy messages', 'copy link', 'export'] as const).flatMap(action =>
    (['back', 'covered', 'changed conversation'] as const).map(navigation => ({ action, phase: 'clipboard' as const, navigation }))),
  ...(['availability', 'directory', 'write', 'share'] as const).map(phase =>
    ({ action: 'export' as const, phase, navigation: 'covered' as const })),
])('stops departed $action after $phase when the actual route is $navigation', async ({ action, phase, navigation }) => {
  const previous = useChatStore.getState()
  const source = conversation('source'), next = conversation('next')
  const original = JSON.stringify([source, next])
  const records = new Map([source, next].map(record => [record.id, record]))
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async id => records.get(id), saveRecord: jest.fn(async record => { records.set(record.id, record) }),
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  if (action === 'export' && phase === 'clipboard') jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
  if (phase === 'clipboard') jest.mocked(Clipboard.setStringAsync).mockImplementationOnce(async () => { await waiting; return true })
  if (phase === 'availability') jest.mocked(Sharing.isAvailableAsync).mockImplementationOnce(async () => { await waiting; return true })
  if (phase === 'directory') jest.mocked(FileSystem.makeDirectoryAsync).mockImplementationOnce(() => waiting)
  if (phase === 'write') jest.mocked(FileSystem.writeAsStringAsync).mockImplementationOnce(() => waiting)
  if (phase === 'share') jest.mocked(Sharing.shareAsync).mockImplementationOnce(() => waiting)
  const entry = action === 'copy messages' ? 'Copy selected messages' : action === 'copy link' ? 'Copy conversation link' : 'Export selected messages'
  const checkpoint = phase === 'clipboard' ? Clipboard.setStringAsync : phase === 'availability' ? Sharing.isAvailableAsync
    : phase === 'directory' ? FileSystem.makeDirectoryAsync : phase === 'write' ? FileSystem.writeAsStringAsync : Sharing.shareAsync
  const directory = 'file://synthetic-export/message-export-00000000-0000-4000-8000-000000000001/'
  let view: Awaited<ReturnType<typeof render>> | undefined
  let pending: Promise<unknown> | undefined
  let toast: jest.SpyInstance | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    toast = jest.spyOn(mockDialog, 'toast')
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    await fireEvent.press(view.getByRole('button', { name: entry }))
    pending = action === 'export' ? mockExporting : mockCopying
    expect(pending).toBeDefined()
    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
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
    await act(async () => { finish(); await pending })
    expect({ feedback: toast.mock.calls.length, copies: jest.mocked(Clipboard.setStringAsync).mock.calls.length,
      availability: jest.mocked(Sharing.isAvailableAsync).mock.calls.length,
      directories: jest.mocked(FileSystem.makeDirectoryAsync).mock.calls.length,
      files: jest.mocked(FileSystem.writeAsStringAsync).mock.calls.length, shares: jest.mocked(Sharing.shareAsync).mock.calls.length })
      .toEqual({ feedback: 0, copies: phase === 'clipboard' ? 1 : 0, availability: action === 'export' ? 1 : 0,
        directories: ['directory', 'write', 'share'].includes(phase) ? 1 : 0,
        files: ['write', 'share'].includes(phase) ? 1 : 0, shares: phase === 'share' ? 1 : 0 })
    const abandonedBeforeSharing = phase === 'directory' || phase === 'write'
    expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual(abandonedBeforeSharing ? [[directory, { idempotent: true }]] : [])
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(JSON.stringify([...records.values()])).toBe(original)
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()

    if (navigation === 'back') await act(() => router.push('/chat/source'))
    if (navigation === 'covered') await act(() => router.back())
    if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
    expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    await fireEvent.press(view.getByRole('button', { name: entry }))
    await act(async () => { await (action === 'export' ? mockExporting : mockCopying) })
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(action === 'export' ? phase === 'clipboard' ? 1 : 0 : 2)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: action === 'copy link' ? 'chat.linkCopied' : action === 'export' ? 'messageBubble.export' : 'common.copied', tone: 'mint' }))
    if (action === 'export') {
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(phase === 'share' ? 2 : 1)
      expect(Sharing.shareAsync).toHaveBeenLastCalledWith(`${directory}Synthetic-source-messages.md`, expect.objectContaining({ mimeType: 'text/markdown' }))
    }
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(JSON.stringify([...records.values()])).toBe(original)
    expect(persistence.saveRecord).not.toHaveBeenCalled()
  } finally {
    finish()
    await pending
    toast?.mockRestore()
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

it.each([
  { name: 'above the date range', timestamp: 8_640_000_000_000_001, valid: false },
  { name: 'below the date range', timestamp: -8_640_000_000_000_001, valid: false },
  { name: 'the epoch', timestamp: 0, valid: true },
  { name: 'the maximum valid date', timestamp: 8_640_000_000_000_000, valid: true },
  { name: 'the minimum valid date', timestamp: -8_640_000_000_000_000, valid: true },
])('shows and exports a retained message date safely for $name', async ({ timestamp, valid }) => {
  mockSingleMessageActions = true
  mockActualMessageBubble = true
  const previous = useChatStore.getState()
  const source = conversation('source')
  source.messages[0].timestamp = timestamp
  const original = JSON.stringify(source)
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async () => source, saveRecord: jest.fn(), loadHistoryPage: async () => ({ rows: [], hasMore: false }),
    deleteRecord: jest.fn(), replaceRecords: jest.fn(), readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    expect(view.getByText(source.messages[0].content)).toBeVisible()
    const time = valid ? new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp)) : '—'
    expect(view.getByLabelText(time)).toHaveTextContent(time)
    expect(view.queryByText('NaN:NaN')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    const date = valid ? new Date(timestamp).toLocaleString('en') : '—'
    const expected = `## 1. messageBubble.roleUser · ${date}\n\n${source.messages[0].content}`
    await fireEvent.press(view.getByRole('button', { name: 'Copy selected messages' }))
    await act(async () => { await mockCopying })
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(expected)
    await fireEvent.press(view.getByRole('button', { name: 'Export selected messages' }))
    await act(async () => { await mockExporting })
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(expected)
    const uri = 'file://synthetic-export/message-export-00000000-0000-4000-8000-000000000001/Synthetic-source-messages.md'
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, expected, { encoding: 'utf8' })
    expect(Sharing.shareAsync).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: 'text/markdown' }))
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(`[${original}]`)
    expect(JSON.stringify(source)).toBe(original)
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

it.each((['copy', 'export'] as const).flatMap(action =>
  (['en', 'ja', 'zh-CN'] as const).map(language => ({ action, language })),
))('uses the application date language for $action starting with $language and after a language change', async ({ action, language }) => {
  mockTranslationInstance = createInstance()
  await mockTranslationInstance.init({ lng: language, fallbackLng: 'en', resources: {
    en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN },
  } })
  const previous = useChatStore.getState()
  const source = conversation('source')
  source.messages[0].timestamp = new Date('2026-09-08T16:21:40Z').getTime()
  const original = JSON.stringify(source)
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async () => source, saveRecord: jest.fn(), loadHistoryPage: async () => ({ rows: [], hasMore: false }),
    deleteRecord: jest.fn(), replaceRecords: jest.fn(), readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    const languages = ['en', 'ja', 'zh-CN']
    const nextLanguage = languages[(languages.indexOf(language) + 1) % languages.length]
    for (const currentLanguage of [language, nextLanguage]) {
      await act(async () => { await mockTranslationInstance!.changeLanguage(currentLanguage) })
      expect(view.getByTestId('selected-message-count').props.children).toBe(1)
      await fireEvent.press(view.getByRole('button', { name: action === 'copy' ? 'Copy selected messages' : 'Export selected messages' }))
      await act(async () => { await (action === 'copy' ? mockCopying : mockExporting) })
      const timestamp = new Date(source.messages[0].timestamp).toLocaleString(currentLanguage)
      const expected = `## 1. ${mockTranslationInstance.t('messageBubble.roleUser')} · ${timestamp}\n\n${source.messages[0].content}`
      if (action === 'copy') expect(jest.mocked(Clipboard.setStringAsync).mock.calls.at(-1)?.[0]).toBe(expected)
      if (action === 'export') {
        expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
        expect(FileSystem.writeAsStringAsync).toHaveBeenLastCalledWith(expect.stringMatching(/\/Synthetic-source-messages\.md$/), expected, { encoding: 'utf8' })
        expect(Sharing.shareAsync).toHaveBeenCalledTimes(jest.mocked(FileSystem.writeAsStringAsync).mock.calls.length)
      }
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(`[${original}]`)
      expect(JSON.stringify(source)).toBe(original)
      expect(persistence.saveRecord).not.toHaveBeenCalled()
      expect(persistence.deleteRecord).not.toHaveBeenCalled()
      expect(persistence.replaceRecords).not.toHaveBeenCalled()
      expect(mockApplyStarter).not.toHaveBeenCalled()
    }
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(action === 'copy' ? 2 : 0)
  } finally {
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
    mockTranslationInstance = undefined
  }
}, 15000)

it('opens only the confirmed local copy in the editor, preserving the adopted answer and chat', async () => {
  mockSingleMessageActions = mockActualMessageBubble = mockSelectionToolbar = true
  const previous = useChatStore.getState()
  const source = conversation('source')
  source.messages.push(
    { id: 'old-answer', role: 'assistant', content: 'Earlier attempt', timestamp: 2, status: 'cancelled',
      citations: [{ id: 'ref', type: 'knowledge', title: 'Private source name' }] },
    { id: 'selected-answer', role: 'assistant', content: 'Adopted answer', timestamp: 3, status: 'done', answerVersionOf: 'old-answer' },
  )
  const original = JSON.stringify(source)
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async () => source, saveRecord: jest.fn(), loadHistoryPage: async () => ({ rows: [], hasMore: false }),
    deleteRecord: jest.fn(), replaceRecords: jest.fn(), readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  let saved: SavedDocument | undefined
  jest.mocked(documentLibrary.create).mockImplementationOnce(async draft => {
    saved = { ...draft, schema: SAVED_DOCUMENT_SCHEMA, id: 'excerpt%2Fone', revision: 'r1', createdAt: 4, updatedAt: 4 }
    return saved
  })
  jest.mocked(documentLibrary.get).mockImplementation(async id => saved?.id === id ? saved : undefined)
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const context = getMockContext({ ...routes, 'documents/edit': () => {
      const { draft } = useDocumentEditorController(documentLibrary)
      return draft ? <Text testID="saved-excerpt">{draft.body}</Text> : null
    } })
    view = await render(<ExpoRoot context={context} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByText('answerVersions.attempts'))
    await fireEvent.press(view.getByText(/^answerVersions.attempt ·/))
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    await fireEvent.press(within(view.getByTestId('chat-message-old-answer')).getByRole('checkbox'))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.saveSelectionDocumentLabel' }))
    expect(view.getByText('messageBubble.saveSelectionConfirmMessage')).toBeVisible()
    expect(documentLibrary.create).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
    const excerpt = await view.findByTestId('saved-excerpt')
    expect(excerpt).toHaveTextContent(/Retained source text.*Earlier attempt$/)
    expect(excerpt).not.toHaveTextContent(/Adopted answer|Private source name/)
    expect(documentLibrary.create).toHaveBeenCalledTimes(1)
    expect(Object.keys(jest.mocked(documentLibrary.create).mock.calls[0][0]).sort()).toEqual(['body', 'title'])
    expect(jest.mocked(documentLibrary.get).mock.calls[0][0]).toBe('excerpt%2Fone')
    await act(() => router.back())
    expect(view.getByTestId('multi-select-active')).toHaveTextContent(/^false$/)
    expect(JSON.stringify(useChatStore.getState().conversations[0])).toBe(original)
    for (const operation of [persistence.saveRecord, mockApplyStarter, Clipboard.setStringAsync, Sharing.shareAsync, FileSystem.writeAsStringAsync]) {
      expect(operation).not.toHaveBeenCalled()
    }
  } finally {
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

it.each(['selected answer', 'interrupted preview'] as const)('rerenders only changed message content when actual multi-selection is toggled from %s', async mode => {
  mockSingleMessageActions = true
  mockActualMessageBubble = true
  const previous = useChatStore.getState()
  const source = conversation('source')
  source.messages.push(
    { id: 'old-answer', role: 'assistant', content: 'Earlier retained answer', timestamp: 2, status: 'cancelled' },
    { id: 'selected-answer', role: 'assistant', content: 'Selected retained answer', timestamp: 3, status: 'done', answerVersionOf: 'old-answer' },
    { id: 'follow-up', role: 'user', content: 'Retained follow-up', timestamp: 4, status: 'done' },
    { id: 'last-answer', role: 'assistant', content: 'Last retained answer', timestamp: 5, status: 'done' },
  )
  const original = JSON.stringify([source])
  const persistence: ConversationStorePersistencePort = {
    loadRecord: jest.fn(async () => source), saveRecord: jest.fn(),
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    if (mode === 'interrupted preview') {
      await fireEvent.press(view.getByText('answerVersions.attempts'))
      await fireEvent.press(view.getByText(/^answerVersions.attempt ·/))
    }
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    expect(view.getByTestId('selected-message-count').props.children).toBe(1)
    const answer = source.messages[mode === 'interrupted preview' ? 1 : 2]
    const hidden = source.messages[mode === 'interrupted preview' ? 2 : 1]
    expect(view.queryByText(hidden.content)).toBeNull()
    expect(view.getByText(answer.content)).toBeVisible()
    const unchanged = [source.messages[0], answer, source.messages[3]]
    const renders = new Map(mockMessageContentRenders)
    const last = source.messages[4]
    let lastRenders = renders.get(last.content)!
    expect(lastRenders).toBeGreaterThan(0)
    for (const selected of [true, false, true, false]) {
      const toggle = within(view.getByTestId('chat-message-' + last.id)).getByRole('checkbox')
      await fireEvent.press(toggle)
      expect(toggle.props.accessibilityState.checked).toBe(selected)
      expect(view.getByTestId('selected-message-count').props.children).toBe(selected ? 2 : 1)
      expect(mockMessageContentRenders.get(last.content)).toBe(++lastRenders)
      expect(unchanged.map(item => [item.id, mockMessageContentRenders.get(item.content)]))
        .toEqual(unchanged.map(item => [item.id, renders.get(item.content)]))
      expect(within(view.getByTestId('chat-message-source-message')).getByRole('checkbox').props.accessibilityState.checked).toBe(true)
      expect(within(view.getByTestId('chat-message-' + answer.id)).getByRole('checkbox').props.accessibilityState.checked).toBe(false)
    }
    let answerRenders = renders.get(answer.content)!
    for (const selected of [true, false]) {
      const toggle = within(view.getByTestId('chat-message-' + answer.id)).getByRole('checkbox')
      await fireEvent.press(toggle)
      expect(toggle.props.accessibilityState.checked).toBe(selected)
      expect(view.getByTestId('selected-message-count').props.children).toBe(selected ? 2 : 1)
      expect(mockMessageContentRenders.get(answer.content)).toBe(++answerRenders)
      for (const item of [source.messages[0], source.messages[3]]) {
        expect(mockMessageContentRenders.get(item.content)).toBe(renders.get(item.content))
      }
      expect(mockMessageContentRenders.get(last.content)).toBe(lastRenders)
      expect(view.queryByText(hidden.content)).toBeNull()
    }
    await fireEvent.press(within(view.getByTestId('chat-message-source-message')).getByRole('checkbox'))
    expect(view.getByTestId('selected-message-count').props.children).toBe(0)
    expect(view.queryAllByRole('checkbox')).toHaveLength(0)
    expect(view.getByText(answer.content)).toBeVisible()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(JSON.stringify([source])).toBe(original)
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

it('keeps historical message content unchanged when the latest answer projection updates', async () => {
  mockSingleMessageActions = true
  mockActualMessageBubble = true
  const previous = useChatStore.getState()
  const source = conversation('source')
  source.messages.push(
    { id: 'old-answer', role: 'assistant', content: 'Earlier retained answer', timestamp: 2, status: 'done' },
    { id: 'selected-answer', role: 'assistant', content: 'Selected retained answer', timestamp: 3, status: 'done', answerVersionOf: 'old-answer' },
    { id: 'follow-up', role: 'user', content: 'Retained follow-up', timestamp: 4, status: 'done' },
    { id: 'last-answer', role: 'assistant', content: 'Latest retained answer', timestamp: 5, status: 'done' },
  )
  source.messages = source.messages.map(message => message.role === 'assistant'
    ? { ...message, responseLifecycle: createResponseLifecycle(message.timestamp, 'completed') } : message)
  const original = JSON.stringify(source)
  let stored = original
  const saveRecord = jest.fn(async (record: Conversation) => { stored = JSON.stringify(record) })
  const persistence: ConversationStorePersistencePort = {
    loadRecord: jest.fn(async () => source), saveRecord,
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    const unchanged = [source.messages[0], source.messages[2], source.messages[3]]
    const renders = new Map(mockMessageContentRenders)
    let saves = 0
    for (const content of ['Latest updated answer', 'Latest complete answer']) {
      await act(() => useChatStore.getState().updateMessage(source.id, 'last-answer', { content }))
      saves += 1
      await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(saves))
      expect(view.getByText(content)).toBeVisible()
      expect(mockMessageContentRenders.get(content)).toBe(1)
      expect(unchanged.map(item => [item.id, mockMessageContentRenders.get(item.content)]))
        .toEqual(unchanged.map(item => [item.id, renders.get(item.content)]))
      const current = useChatStore.getState().conversations.find(item => item.id === source.id)!
      expect(stored).toBe(JSON.stringify(current))
      expect(current.messages.slice(0, -1)).toEqual(source.messages.slice(0, -1))
      expect(current.messages.at(-1)).toEqual({ ...source.messages.at(-1), content })
      expect(view.queryByText('Earlier retained answer')).toBeNull()
    }
    await fireEvent.press(view.getByRole('button', { name: 'answerVersions.previous' }))
    expect(view.getByText('Earlier retained answer')).toBeVisible()
    expect(view.queryByText('Selected retained answer')).toBeNull()
    expect(saveRecord).toHaveBeenCalledTimes(3)
    const selectedContent = 'Updated retained answer version'
    await act(() => useChatStore.getState().updateMessage(source.id, 'selected-answer', { content: selectedContent }))
    await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(4))
    expect(view.getByText('Earlier retained answer')).toBeVisible()
    expect(view.queryByText(selectedContent)).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'answerVersions.next' }))
    expect(view.getByText(selectedContent)).toBeVisible()
    expect(view.queryByText('Earlier retained answer')).toBeNull()
    expect(saveRecord).toHaveBeenCalledTimes(5)
    expect(stored).toBe(JSON.stringify(useChatStore.getState().conversations.find(item => item.id === source.id)))
    for (const item of [source.messages[0], source.messages[3]]) {
      expect(mockMessageContentRenders.get(item.content)).toBe(renders.get(item.content))
    }
    expect(mockMessageContentRenders.get('Latest complete answer')).toBe(1)
    expect(JSON.stringify(source)).toBe(original)
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

it.each(['unavailable', 'failure'] as const)('retains the actual continuation lock across route coverage and releases after late %s', async outcome => {
  mockSingleMessageActions = true
  mockActualMessageBubble = true
  const previous = useChatStore.getState()
  const source = conversation('source')
  source.messages.push({ id: 'source-paused', role: 'assistant', content: 'Retained paused answer', timestamp: 2, status: 'streaming',
    responseLifecycle: { stage: 'paused', startedAt: 2, stageStartedAt: 3,
      history: [{ stage: 'paused', startedAt: 3, traceId: 'harness-pause-v1:synthetic-run:9' }] } })
  const original = JSON.stringify([source])
  let finish!: (value: boolean) => void, reject!: (error: Error) => void
  const pending = new Promise<boolean>((resolve, fail) => { finish = resolve; reject = fail })
  const persistence: ConversationStorePersistencePort = {
    loadRecord: jest.fn(async () => source), saveRecord: jest.fn(),
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  const runtime: ConversationMessageRuntime = {
    getLatestResponseRun: jest.fn(), cancelResponseRun: jest.fn(), resumePausedResponse: jest.fn(async () => false),
    startAfterHistoryProjection: jest.fn(), dispatchAfterUserProjection: jest.fn(), startConfirmedWorkflowReply: jest.fn(),
    listConversationToolManifests: jest.fn(), resolveConversationTool: jest.fn(), saveApprovedWorkflowSkillSuggestion: jest.fn(),
  }
  jest.mocked(runtime.resumePausedResponse!).mockImplementationOnce(() => pending)
  bindConversationStorePersistence(persistence)
  bindConversationMessageRuntime(runtime)
  useChatStore.setState({ conversations: [source], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(1)
    expect(view.getByRole('button', { name: 'messageBubble.resumePending' })).toBeDisabled()
    await act(() => router.push('/settings'))
    expect(view.getByText('Settings destination')).toBeVisible()
    await act(() => router.back())
    const checking = view.getByRole('button', { name: 'messageBubble.resumePending' })
    expect(checking.props.accessibilityState).toEqual({ disabled: true, busy: true })
    await fireEvent.press(checking)
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(1)
    await act(async () => {
      if (outcome === 'unavailable') finish(false)
      else reject(new Error('Synthetic late continuation failure'))
    })
    expect(view.queryByText('messageBubble.resumeUnavailable')).toBeNull()
    expect(view.queryByText('messageBubble.resumeFailed')).toBeNull()
    expect(view.getByRole('button', { name: 'messageBubble.resumePaused' })).toBeEnabled()
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(2)
    expect(runtime.resumePausedResponse).toHaveBeenLastCalledWith(source.id, 'source-paused', { runId: 'synthetic-run', journalSequence: 9 }, undefined)
    expect(view.getByText('messageBubble.resumeUnavailable')).toBeVisible()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(JSON.stringify([source])).toBe(original)
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
    expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
    expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
    expect(runtime.startConfirmedWorkflowReply).not.toHaveBeenCalled()
    expect(runtime.resolveConversationTool).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
  } finally {
    finish(false)
    await view?.unmount()
    releaseConversationMessageRuntime(runtime)
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

function delayedControlFixture(stopping: boolean, withInterruptedAttempt = false) {
  mockSingleMessageActions = true
  const previous = useChatStore.getState()
  const source = conversation('source'), next = conversation('next')
  source.messages.push({ id: 'source-answer', role: 'assistant', content: 'Retained completed answer', timestamp: 2, status: 'done' },
    { id: 'source-attempt', role: 'assistant', content: 'Retained unfinished answer', timestamp: 3, status: 'streaming',
      answerVersionOf: 'source-answer', ...(!stopping ? { responseLifecycle: {
        stage: 'paused' as const, startedAt: 2, stageStartedAt: 3,
        history: [{ stage: 'paused' as const, startedAt: 3, traceId: 'harness-pause-v1:synthetic-run:9' }],
      } } : {}) })
  if (!stopping) expect(getPausedConversationResponseAction(source.messages[2])).toEqual({ runId: 'synthetic-run', journalSequence: 9 })
  if (withInterruptedAttempt) source.messages.splice(2, 0, { id: 'source-stopped', role: 'assistant', content: 'Interrupted attempt',
    timestamp: 3, status: 'cancelled', answerVersionOf: 'source-answer' })
  const original = JSON.stringify([source, next])
  const records = new Map([source, next].map(record => [record.id, record]))
  let finish!: (value: boolean) => void, reject!: (error: Error) => void
  const pending = new Promise<boolean>((resolve, fail) => { finish = resolve; reject = fail })
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async id => records.get(id), saveRecord: jest.fn(),
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  const runtime: ConversationMessageRuntime = {
    getLatestResponseRun: stopping ? jest.fn(async () => { throw new Error('Synthetic current stop failure') }) : jest.fn(),
    cancelResponseRun: jest.fn(), resumePausedResponse: jest.fn(async () => true),
    startAfterHistoryProjection: jest.fn(), dispatchAfterUserProjection: jest.fn(), startConfirmedWorkflowReply: jest.fn(),
    listConversationToolManifests: jest.fn(), resolveConversationTool: jest.fn(), saveApprovedWorkflowSkillSuggestion: jest.fn(),
  }
  if (stopping) jest.mocked(runtime.getLatestResponseRun).mockImplementationOnce(async () => { await pending; return undefined })
  else jest.mocked(runtime.resumePausedResponse!).mockImplementationOnce(() => pending)
  bindConversationStorePersistence(persistence)
  bindConversationMessageRuntime(runtime)
  useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
  function release() {
    releaseConversationMessageRuntime(runtime)
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
  return { source, next, previous, original, records, persistence, runtime, finish, reject, release }
}

it.each(['unchanged', 'advanced', 'failed after advance'] as const)('reports resume feedback only for the current paused checkpoint (%s)', async outcome => {
  const { source, next, finish, reject, release, runtime } = delayedControlFixture(false)
  mockActualMessageBubble = true
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    const sequence = outcome === 'unchanged' ? '9' : '10'
    const replacement: Message = { ...source.messages[2], responseLifecycle: { stage: 'paused', startedAt: 2, stageStartedAt: 3,
      history: [{ stage: 'paused', startedAt: 3, traceId: 'harness-pause-v1:synthetic-run:' + sequence }] } }
    await act(() => useChatStore.setState({ conversations: [{ ...source, messages: [...source.messages.slice(0, 2), replacement] }, next] }))
    if (outcome === 'unchanged') expect(view.getByRole('button', { name: 'messageBubble.resumePending' })).toBeDisabled()
    else expect(view.getByRole('button', { name: 'messageBubble.resumePaused' })).toBeEnabled()
    await act(async () => {
      if (outcome === 'failed after advance') reject(new Error('Superseded check failed'))
      else finish(false)
    })
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(1)
    expect(view.queryByText('messageBubble.resumeFailed')).toBeNull()
    expect(!!view.queryByText('messageBubble.resumeUnavailable')).toBe(outcome === 'unchanged')
  } finally {
    finish(false)
    await view?.unmount()
    release()
  }
}, 15000)

it('releases the old continuation lock on restore and never unlocks its replacement on late failure', async () => {
  const { runtime, finish, reject, release, original } = delayedControlFixture(false)
  mockActualMessageBubble = true
  let admit!: (value: boolean) => void
  const current = new Promise<boolean>(resolve => { admit = resolve })
  jest.mocked(runtime.resumePausedResponse!).mockImplementationOnce(() => current)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    expect(view.getByRole('button', { name: 'messageBubble.resumePending' })).toBeDisabled()
    await act(() => withConversationStoreRestore(async () => undefined))
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(2)
    await act(async () => reject(new Error('Prior check failed')))
    expect(view.getByRole('button', { name: 'messageBubble.resumePending' })).toBeDisabled()
    expect(view.queryByText('messageBubble.resumeFailed')).toBeNull()
    await act(async () => admit(true))
    expect(view.getByRole('button', { name: 'messageBubble.resumePaused' })).toBeEnabled()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
  } finally {
    await act(async () => { finish(false); admit(false) })
    await view?.unmount()
    release()
  }
}, 15000)

it.each(['none', 'full'] as const)('locates a paused retry from history without duplicating its resume control (motion: %s)', async motion => {
  const { source, original, runtime, finish, release } = delayedControlFixture(false, true)
  mockMotion = motion
  mockActualMessageBubble = true
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByText('answerVersions.attempts'))
    await fireEvent.press(view.getByText(/^answerVersions.attempt · answerVersions.stopped/))
    expect(view.getByText('Interrupted attempt')).toBeVisible()
    expect(mockJumpToReply).not.toHaveBeenCalled()
    const historyEntry = view.getByText(/^answerVersions.attempt · agentTasks.status.paused/)
    await fireEvent.press(historyEntry)
    expect(view.getAllByTestId('chat-message-source-attempt')).toHaveLength(1)
    expect(view.getByText('Retained completed answer')).toBeVisible()
    expect(mockJumpToReply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'source-attempt', messageIndex: 2 }),
      { animated: motion === 'full', settle: true })
    expect(runtime.resumePausedResponse).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    await fireEvent.press(historyEntry)
    expect(view.getByRole('button', { name: 'messageBubble.resumePending' })).toBeDisabled()
    expect(view.queryByRole('button', { name: 'messageBubble.resumePaused' })).toBeNull()
    expect(runtime.resumePausedResponse).toHaveBeenCalledTimes(1)
    expect(runtime.resumePausedResponse).toHaveBeenCalledWith(source.id, 'source-attempt', { runId: 'synthetic-run', journalSequence: 9 }, undefined)
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
  } finally {
    await act(async () => finish(true))
    await view?.unmount()
    release()
  }
}, 15000)

it.each(['resolve', 'reject'] as const)('ignores a late Stop lookup (%s) after stopping a newer live reply on the same route', async outcome => {
  const { source, next, runtime, finish, reject, release } = delayedControlFixture(true)
  const live = { controller: new AbortController(), messageId: 'live-attempt' }
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'chat.stopGenerating' }))
    expect(runtime.getLatestResponseRun).toHaveBeenCalledWith(source.id, 'source-attempt')
    await act(() => {
      const reply = { ...source.messages[2], id: live.messageId, timestamp: 4 }
      useChatStore.setState({ conversations: [{ ...source, messages: [...source.messages, reply] }, next] })
      setActiveStream(source.id, live)
    })
    await fireEvent.press(view.getByRole('button', { name: 'chat.stopGenerating' }))
    expect(live.controller.signal.aborted).toBe(true)
    expect(useChatStore.getState().conversations[0].messages.at(-1)).toMatchObject({ id: live.messageId, status: 'cancelled' })
    await act(async () => {
      useChatStore.getState().setError('New conversation error')
      if (outcome === 'resolve') finish(false)
      else reject(new Error('Delayed lookup failure'))
    })
    expect(runtime.getLatestResponseRun).toHaveBeenCalledTimes(1)
    expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
    expect({ error: useChatStore.getState().error, toast: Boolean(view.queryByText('chat.stopFailedMessage')) })
      .toEqual({ error: 'New conversation error', toast: false })
  } finally {
    finish(false)
    clearActiveStream(source.id)
    await view?.unmount()
    release()
  }
}, 15000)

it.each([
  ...(['back', 'covered', 'changed conversation'] as const).flatMap(navigation =>
    (['resume unavailable', 'resume failure', 'stop failure'] as const).map(action => ({ navigation, action })),
  ),
  { navigation: 'still on another conversation', action: 'stop failure' } as const,
  { navigation: 'restored with the same id', action: 'stop failure' } as const,
])('retires $action feedback when its actual route is $navigation', async ({ navigation, action }) => {
  const stopping = action === 'stop failure'
  const { source, next, previous, original, records, persistence, runtime, finish, reject, release } = delayedControlFixture(stopping)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    const trigger = stopping ? 'chat.stopGenerating' : 'Resume message source-attempt'
    await fireEvent.press(view.getByRole('button', { name: trigger }))
    await waitFor(() => expect(stopping ? runtime.getLatestResponseRun : runtime.resumePausedResponse).toHaveBeenCalledTimes(1))
    if (stopping) expect(runtime.getLatestResponseRun).toHaveBeenCalledWith(source.id, 'source-attempt')
    else expect(runtime.resumePausedResponse).toHaveBeenCalledWith(source.id, 'source-attempt', { runId: 'synthetic-run', journalSequence: 9 }, undefined)
    const away = navigation === 'still on another conversation'
    const restored = navigation === 'restored with the same id'
    await act(() => {
      if (navigation === 'back') router.back()
      if (navigation === 'covered') router.push('/settings')
      if (navigation === 'changed conversation' || away) router.setParams({ id: next.id })
    })
    if (navigation === 'back') expect(view.getByText('History origin')).toBeVisible()
    if (navigation === 'covered') expect(view.getByText('Settings destination')).toBeVisible()
    if (navigation === 'changed conversation' || away) expect(useChatStore.getState().currentId).toBe(next.id)
    if (restored) await act(() => withConversationStoreRestore(async () => undefined))
    if (away || restored) await act(() => useChatStore.getState().setError('New conversation error'))
    if (navigation === 'back') await act(() => router.push('/chat/source'))
    if (navigation === 'covered') await act(() => router.back())
    if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
    await act(async () => {
      if (action === 'resume unavailable') finish(false)
      else reject(new Error('Synthetic delayed control failure'))
    })
    const feedback = stopping ? 'chat.stopFailedMessage' : action === 'resume unavailable' ? 'messageBubble.resumeUnavailable' : 'messageBubble.resumeFailed'
    const staleFeedbackVisible = Boolean(view.queryByText(feedback))
    if (away || restored) expect(useChatStore.getState().error).toBe('New conversation error')
    else expect(useChatStore.getState().error).toBe(stopping ? st('chat.stopFailedMessage') : previous.error)
    if (stopping && !away && !restored) expect(useChatStore.getState().errorOwner).toMatchObject({ conversationId: source.id })
    if (away) await act(() => router.setParams({ id: source.id }))
    await fireEvent.press(view.getByRole('button', { name: trigger }))
    await waitFor(() => expect(stopping ? runtime.getLatestResponseRun : runtime.resumePausedResponse).toHaveBeenCalledTimes(2))
    if (stopping) expect(view.getByText('chat.stopFailedMessage')).toBeVisible()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(JSON.stringify([...records.values()])).toBe(original)
    expect(useChatStore.getState().currentId).toBe(source.id)
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
    expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
    expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
    expect(runtime.startConfirmedWorkflowReply).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
    expect(staleFeedbackVisible).toBe(false)
  } finally {
    finish(false)
    await view?.unmount()
    release()
  }
}, 15000)

it.each([
  ...(['back', 'covered', 'changed conversation'] as const).flatMap(navigation =>
    (['resolve', 'reject'] as const).map(outcome => ({ navigation, outcome })),
  ),
  { navigation: 'same chat', outcome: 'resolve' } as const,
])('protects current feedback and newer previews when selection settles ($navigation, $outcome)', async ({ navigation, outcome }) => {
  mockSingleMessageActions = true
  const previous = useChatStore.getState()
  const source = conversation('source'), next = conversation('next')
  source.messages.push(
    { id: 'source-answer', role: 'assistant', content: 'First retained answer', timestamp: 2, status: 'done' },
    { id: 'source-version', role: 'assistant', content: 'Second retained answer', timestamp: 3, status: 'done', answerVersionOf: 'source-answer' },
    { id: 'source-attempt', role: 'assistant', content: 'Retained interrupted preview', timestamp: 4, status: 'cancelled',
      answerVersionOf: 'source-answer', model: 'Synthetic interrupted preview model' },
  )
  const original = JSON.stringify([source, next])
  const records = new Map([source, next].map(record => [record.id, record]))
  let finish!: () => void, reject!: (error: Error) => void
  const pending = new Promise<void>((resolve, fail) => { finish = resolve; reject = fail })
  const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    .mockImplementationOnce(async record => { await pending; records.set(record.id, record) })
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async id => records.get(id), saveRecord,
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    expect(view.getByText('Second retained answer')).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'answerVersions.previous' }))
    await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(1))
    expect(view.getByText('First retained answer')).toBeVisible()
    expect(JSON.stringify([...records.values()])).toBe(original)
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
    expect(view.getByText('First retained answer')).toBeVisible()
    if (outcome === 'resolve') {
      await fireEvent.press(view.getByText('answerVersions.attempts'))
      await fireEvent.press(view.getByText('Synthetic interrupted preview model'))
      expect(view.getByText('Retained interrupted preview')).toBeVisible()
    }
    await act(async () => {
      if (outcome === 'resolve') finish()
      else reject(new Error('Synthetic delayed answer selection failure'))
    })
    const staleFailureVisible = Boolean(view.queryByText('answerVersions.saveFailed'))
    const stalePreviewCleared = outcome === 'resolve' && !view.queryByText('Retained interrupted preview')
    expect(useChatStore.getState().currentId).toBe(source.id)
    if (outcome === 'reject') {
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(JSON.stringify([...records.values()])).toBe(original)
      expect(view.getByText('Second retained answer')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'answerVersions.previous' }))
      await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(2))
    }
    if (outcome === 'resolve' && !stalePreviewCleared) {
      await fireEvent.press(view.getByText('answerVersions.returnToAnswer'))
    }
    await waitFor(() => expect(records.get(source.id)?.answerVersionSelections).toEqual({ 'source-answer': 'source-answer' }))
    expect(view.getByText('First retained answer')).toBeVisible()
    expect(useChatStore.getState().conversations.find(record => record.id === source.id)?.answerVersionSelections)
      .toEqual({ 'source-answer': 'source-answer' })
    expect(records.get(source.id)?.messages).toMatchObject(source.messages)
    expect(useChatStore.getState().conversations.find(record => record.id === next.id)).toBe(next)
    expect(records.get(next.id)).toBe(next)
    expect(persistence.deleteRecord).not.toHaveBeenCalled()
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
    expect({ staleFailureVisible, stalePreviewCleared }).toEqual({ staleFailureVisible: false, stalePreviewCleared: false })
  } finally {
    finish()
    await view?.unmount()
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
}, 15000)

function setWorkflowSuggestion(message: Conversation['messages'][number], id: string, name: string, step = 'Review retained text') {
  const workflow = workflowDefinitionPolicy.create({ id, name, enabled: false,
    permissionCeiling: 'read-only', steps: [{ id: 'review', title: step }], now: 1 })
  message.reasoning = [{ id: 'suggestion', type: 'system', title: 'Agent workflow skill', content: '',
    status: 'done', startedAt: 2, metadata: { workflowSkillSuggestion: createWorkflowSkillSuggestion({ workflow, manifests: [], now: 1 }) } }]
  expect(getWorkflowSkillSuggestionFromMessage(message)).toEqual(expect.objectContaining({ ok: true, skill: expect.any(Object) }))
}

function singleMessageConfirmationFixture(action: 'regenerate' | 'branch' | 'branch retry' | 'save skill' | 'delete' | 'switch answer' | 'edit follow-up') {
  mockSingleMessageActions = true
  const previous = useChatStore.getState()
  const source = conversation('source'), next = conversation('next')
  source.messages.push({ id: 'source-answer', role: 'assistant', content: 'Retained synthetic answer', timestamp: 2,
    status: action === 'branch retry' ? 'cancelled' : 'done' })
  if (action === 'switch answer') source.messages.push({ ...source.messages[1], id: 'source-version',
    content: 'Second answer', answerVersionOf: 'source-answer', timestamp: 3 })
  if (action === 'branch retry' || action === 'edit follow-up') source.messages.push(
    { id: 'source-follow-up', role: 'user', content: 'Retained follow-up', status: 'done', timestamp: 3 },
    { id: 'source-latest-answer', role: 'assistant', content: 'Latest retained answer', status: 'done', timestamp: 4 },
  )
  if (action === 'save skill') setWorkflowSuggestion(source.messages[1], 'synthetic-save', 'Synthetic review')
  const original = JSON.stringify([source, next])
  const records = new Map([source, next].map(record => [record.id, record]))
  const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
  const persistence: ConversationStorePersistencePort = {
    loadRecord: async id => records.get(id), saveRecord,
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
  }
  const runtime: ConversationMessageRuntime = {
    getLatestResponseRun: jest.fn(async () => undefined), cancelResponseRun: jest.fn(),
    startAfterHistoryProjection: jest.fn(async () => {}), dispatchAfterUserProjection: jest.fn(),
    startConfirmedWorkflowReply: jest.fn(), listConversationToolManifests: jest.fn(), resolveConversationTool: jest.fn(),
    saveApprovedWorkflowSkillSuggestion: jest.fn(async input => ({ ok: true, status: 'saved' as const, requiresUserApproval: true as const,
      skill: input.suggestion.skill, approvalSummary: input.suggestion.approvalSummary })),
  }
  bindConversationStorePersistence(persistence)
  bindConversationMessageRuntime(runtime)
  useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
  function release() {
    releaseConversationMessageRuntime(runtime)
    releaseConversationStorePersistence(persistence)
    useChatStore.setState(previous, true)
  }
  return { source, next, original, records, saveRecord, runtime, release }
}

it.each([
  ['zh-CN', '2 条消息', '未完成的回复也会停止', '取消'],
  ['en', '2 messages', 'unfinished reply will also stop', 'Cancel'],
  ['ja', 'メッセージ2件', '未完了の返信も停止', 'キャンセル'],
])('can cancel an edit without interrupting the active reply or deleting any answer version (%s)', async (lng, count, stop, cancel) => {
  mockTranslationInstance = createInstance()
  await mockTranslationInstance.init({ lng, fallbackLng: false, resources: {
    en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN },
  } })
  const { original, records, persistence, runtime, finish, release } = delayedControlFixture(true)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'Edit first message' }))
    expect(runtime.getLatestResponseRun).not.toHaveBeenCalled()
    expect(view.getByText(new RegExp(count))).toBeVisible()
    expect(view.getByText(new RegExp(stop))).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: cancel }))
    await mockEditing
    expect(runtime.getLatestResponseRun).not.toHaveBeenCalled()
    expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
    expect(persistence.saveRecord).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(JSON.stringify([...records.values()])).toBe(original)
  } finally {
    finish(false)
    await view?.unmount()
    await mockEditing
    release()
    mockTranslationInstance = undefined
  }
}, 15000)

it.each(['new reply', 'changed reply', 'restore', 'leave', 'different question'] as const)(
  'retires old edit approval before it can interrupt or erase a later turn (%s)', async change => {
    const { source, next, records, saveRecord, runtime, release } = singleMessageConfirmationFixture('edit follow-up')
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      await fireEvent.press(view.getByRole('button', { name: 'Edit first message' }))
      const first = mockEditing
      const acceptOld = view.getByRole('button', { name: 'messageBubble.editConfirm' }).props.onClick
      if (change === 'different question') {
        await fireEvent.press(view.getByRole('button', { name: 'Edit follow-up' }))
      } else if (change === 'leave') {
        await act(() => router.push('/settings'))
        await act(() => router.back())
      } else if (change === 'restore') {
        await act(() => withConversationStoreRestore(async () => undefined))
      } else {
        const before = change === 'changed reply' ? source.messages.slice(0, -1) : source.messages
        const reply = { ...source.messages[3], id: change === 'changed reply' ? source.messages[3].id : 'new-reply',
          content: 'A later reply', status: 'streaming' as const }
        const latest = { ...source, messages: [...before, reply] }
        records.set(source.id, latest)
        await act(() => useChatStore.setState({ conversations: [latest, next] }))
      }
      const oldPrompt = view.queryByRole('button', { name: 'messageBubble.editConfirm' })
      await act(() => acceptOld({ nativeEvent: {} }))
      if (change === 'different question') {
        expect(view.getByText('messageBubble.editConfirmTitle')).toBeVisible()
        await fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
      } else expect(oldPrompt).toBeNull()
      await Promise.all([first, mockEditing])
      expect(runtime.getLatestResponseRun).not.toHaveBeenCalled()
      expect(saveRecord).not.toHaveBeenCalled()
      expect(mockApplyStarter).not.toHaveBeenCalled()
      expect(useChatStore.getState().conversations).toEqual([...records.values()])
    } finally {
      await view?.unmount()
      release()
    }
  }, 15000,
)

it('does not redirect a regeneration prompt to an earlier question after an edit removes its answer', async () => {
  const { source, records, runtime, release } = singleMessageConfirmationFixture('edit follow-up')
  mockMotion = 'full'
  mockEditing = undefined
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    jest.useFakeTimers()
    await fireEvent.press(view.getByRole('button', { name: 'Edit follow-up' }))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.editConfirm' }))
    await act(async () => { await mockEditing })
    expect(view.getByTestId('rewinding-message-count')).toHaveTextContent(/^2$/)
    await fireEvent.press(view.getByRole('button', { name: 'Regenerate message source-latest-answer' }))
    const acceptOld = view.getByRole('button', { name: 'chat.regenerateConfirm' }).props.onClick
    await act(() => jest.advanceTimersByTime(180))
    expect(records.get(source.id)?.messages).toMatchObject(source.messages.slice(0, 2))
    const stillVisible = Boolean(view.queryByText('chat.regenerateConfirmTitle'))
    await act(() => acceptOld({ nativeEvent: {} }))
    expect({ stillVisible, starts: jest.mocked(runtime.startAfterHistoryProjection).mock.calls })
      .toEqual({ stillVisible: false, starts: [] })
    await fireEvent.press(view.getByRole('button', { name: 'Regenerate message source-answer' }))
    await fireEvent.press(view.getByRole('button', { name: 'chat.regenerateConfirm' }))
    expect(jest.mocked(runtime.startAfterHistoryProjection).mock.calls).toEqual([[source.id, 'source-answer']])
  } finally {
    await view?.unmount()
    jest.useRealTimers()
    release()
  }
}, 15000)

it.each(['saved', 'rolled back'] as const)('keeps regeneration tied to the selected answer when a version change is %s', async outcome => {
  const { source, records, saveRecord, runtime, release } = singleMessageConfirmationFixture('switch answer')
  const pending = Promise.withResolvers<void>()
  saveRecord.mockImplementationOnce(async record => { await pending.promise; records.set(record.id, record) })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'answerVersions.previous' }))
    await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(1))
    await fireEvent.press(view.getByRole('button', { name: 'Regenerate message source-answer' }))
    const accept = view.getByRole('button', { name: 'chat.regenerateConfirm' }).props.onClick
    await act(async () => {
      if (outcome === 'saved') pending.resolve()
      else pending.reject(new Error('Synthetic selection write failure'))
    })
    const stillVisible = Boolean(view.queryByText('chat.regenerateConfirmTitle'))
    await act(() => accept({ nativeEvent: {} }))
    const starts = jest.mocked(runtime.startAfterHistoryProjection).mock.calls
    if (outcome === 'saved') {
      expect(stillVisible).toBe(true)
      expect(starts).toEqual([[source.id, 'source-answer']])
    } else {
      expect(view.getByText('Second answer')).toBeVisible()
      expect({ stillVisible, starts }).toEqual({ stillVisible: false, starts: [] })
      await fireEvent.press(view.getByRole('button', { name: 'Regenerate message source-version' }))
      await fireEvent.press(view.getByRole('button', { name: 'chat.regenerateConfirm' }))
      expect(starts).toEqual([[source.id, 'source-version']])
    }
  } finally {
    pending.resolve()
    await view?.unmount()
    release()
  }
}, 15000)

it.each([
  ['zh-CN', '权限：只读', '资料与证据', '所需工具'],
  ['en', 'Permission: Read only', 'Sources and evidence', 'Required tools'],
  ['ja', '権限: 読み取り専用', '資料と証拠', '必要なツール'],
])('shows every skill requirement before saving and leaves cancellation side-effect free (%s)', async (lng, permission, output, tools) => {
  mockTranslationInstance = createInstance()
  await mockTranslationInstance.init({ lng, fallbackLng: false, resources: {
    en: { translation: en }, ja: { translation: ja }, 'zh-CN': { translation: zhCN },
  } })
  const { source, runtime, saveRecord, release } = singleMessageConfirmationFixture('save skill')
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const manifests = ['rag:context_pack', 'builtin:collect', 'builtin:compare', 'builtin:review'].map((id, index) => ({
      id, name: id.replace(':', '.'), source: index ? 'builtin' as const : 'rag' as const,
      description: 'Synthetic review', permission: 'read-only' as const, enabled: true,
    }))
    const acceptanceChecks = ['Check sources', 'Check dates', 'Check conclusions', 'Check ' + 'each citation and its supporting source. '.repeat(5).trim()]
    const workflow = workflowDefinitionPolicy.create({
      id: 'review', name: 'Review all sources and their publication dates. '.repeat(4) + 'Keep only signed reports.',
      description: 'Compare the selected local notes before preparing a report.',
      enabled: true, permissionCeiling: 'read-only', expectedOutput: 'rag-evidence', acceptanceChecks, now: 1,
      steps: [...manifests, manifests[0]].map(({ id, name, source }, index) => ({
        id: 'step-' + index, title: 'Review sources', acceptance: ['Verify the retained result for step ' + (index + 1)], toolRequest: { toolId: id, name, source, arguments: {
          query: 'Internal query not part of the preview',
          ...(source === 'rag' ? { profile: index ? 'offline' : 'fast', profileReason: index ? 'Reuse local sources' : 'Initial scan' } : {}),
        } },
      })),
    })
    const suggestion = createWorkflowSkillSuggestion({ workflow, manifests, now: 1 })
    expect(suggestion.ok).toBe(true)
    source.messages[1].reasoning = [{ id: 'suggestion', type: 'system', title: 'Agent workflow skill', content: '',
      status: 'done', startedAt: 2, metadata: { workflowSkillSuggestion: suggestion } }]
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: 'Save skill message source-answer' }))
    expect(view.getByText('builtin:review')).toBeVisible()
    expect(view.getAllByText(/^(rag:|builtin:)/).map(item => item.props.children)).toEqual(manifests.map(tool => tool.id))
    expect(view.getByRole('header', { name: tools })).toBeVisible()
    expect(view.getByText(permission)).toBeVisible()
    expect(view.getByText(output)).toBeVisible()
    expect(view.getByRole('header', { name: mockTranslationInstance.t('messageBubble.saveAgentWorkflowStepCount', { count: 5 }) })).toBeVisible()
    const toolLines = [...manifests, manifests[0]].map(({ id }, index) => {
      const tool = mockTranslationInstance!.t('trace.meta.workflowRequiredTools', { value: id })
      if (id !== 'rag:context_pack') return tool
      const value = mockTranslationInstance!.t(index ? 'contextPanel.ragProfiles.offline' : 'contextPanel.ragProfiles.fast')
      const reason = mockTranslationInstance!.t('trace.meta.ragProfileReason', { value: index ? 'Reuse local sources' : 'Initial scan' })
      return tool + ' · ' + mockTranslationInstance!.t('trace.meta.ragProfile', { value }) + ' · ' + reason
    })
    expect(view.getAllByText(/^\d+\. /).map(item => item.props.children)).toEqual(workflow.steps.map((step, index) =>
      `${index + 1}. ${step.title}\n${toolLines[index]}\n• Verify the retained result for step ${index + 1}`))
    for (const line of view.getAllByText(/^\d+\. /)) {
      expect(line.props.numberOfLines).toBeUndefined()
      expect(line.props.selectable).toBe(true)
    }
    for (const value of [workflow.name, workflow.description!, 'RAG profile: fast', 'RAG profile reason: Initial scan',
      'RAG profile: offline', 'RAG profile reason: Reuse local sources', ...acceptanceChecks]) {
      const line = view.getByText(value)
      expect(line).toBeVisible()
      expect(line.props.numberOfLines).toBeUndefined()
      expect(line.props.selectable).toBe(true)
    }
    expect(view.queryByText(/Internal query/)).toBeNull()
    expect(runtime.saveApprovedWorkflowSkillSuggestion).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: mockTranslationInstance.t('common.cancel') }))
    expect(view.queryByText('builtin:review')).toBeNull()
    expect(runtime.saveApprovedWorkflowSkillSuggestion).not.toHaveBeenCalled()
    expect(saveRecord).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    release()
    mockTranslationInstance = undefined
  }
}, 15000)

it('requires a new review when a skill suggestion changes under the same message, workflow ID and name', async () => {
  const { source, next, runtime, saveRecord, release } = singleMessageConfirmationFixture('save skill')
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    const open = () => fireEvent.press(view!.getByRole('button', { name: 'Save skill message source-answer' }))
    const confirm = () => fireEvent.press(view!.getByRole('button', { name: 'messageBubble.saveAgentWorkflow' }))
    await open()
    expect(view.getByText('Synthetic review')).toBeVisible()
    const replacement = { ...source.messages[1] }
    setWorkflowSuggestion(replacement, 'synthetic-save', 'Synthetic review', 'Compare the revised notes')
    const updated = { ...source, messages: [source.messages[0], replacement] }
    await act(() => useChatStore.setState({ conversations: [updated, next] }))
    await confirm()
    expect(runtime.saveApprovedWorkflowSkillSuggestion).not.toHaveBeenCalled()
    expect(view.getByText('messageBubble.saveAgentWorkflowUnavailable')).toBeVisible()
    await open()
    expect(view.getByText(/Compare the revised notes/)).toBeVisible()
    expect(view.queryByText(/Review retained text/)).toBeNull()
    await confirm()
    await waitFor(() => expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledTimes(1))
    expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledWith(expect.objectContaining({
      suggestion: getWorkflowSkillSuggestionFromMessage(replacement),
    }))
    expect(runtime.startConfirmedWorkflowReply).not.toHaveBeenCalled()
    expect(saveRecord).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    release()
  }
}, 15000)

it.each(['delete', 'save skill'] as const)('requires fresh %s confirmation after restoring the same message on the active route', async action => {
  const { source, next, records, saveRecord, runtime, release } = singleMessageConfirmationFixture(action)
  const trigger = action === 'delete' ? 'Delete message source-answer' : 'Save skill message source-answer'
  const label = action === 'delete' ? 'common.delete' : 'messageBubble.saveAgentWorkflow'
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: trigger }))
    const acceptOld = view.getByRole('button', { name: label }).props.onClick
    if (action === 'save skill') {
      expect(view.getByText('messageBubble.saveAgentWorkflowNoTools')).toBeVisible()
      expect(view.queryByText('messageBubble.saveAgentWorkflowMetricRagProfile')).toBeNull()
      expect(view.queryByText('messageBubble.saveAgentWorkflowMetricAcceptance')).toBeNull()
    }
    const user = { ...source.messages[0], content: 'Restored question' }
    const answer = { ...source.messages[1], content: 'Restored synthetic answer' }
    if (action === 'save skill') setWorkflowSuggestion(answer, 'restored-save', 'Restored review')
    const restored = { ...source, messages: [user, answer] }
    const snapshot = JSON.stringify([restored, next])
    await act(() => withConversationStoreRestore(async () => {
      records.set(source.id, restored)
      useChatStore.setState({ conversations: [restored, next] })
    }))
    expect(view.queryByRole('button', { name: label })).toBeNull()
    await act(async () => { acceptOld({ nativeEvent: {} }) })
    expect(view.getByTestId('selection-route-active')).toHaveTextContent(/^true$/)
    expect(view.getByText(answer.content)).toBeVisible()
    expect(useChatStore.getState().currentId).toBe(source.id)
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(snapshot)
    expect(JSON.stringify([...records.values()])).toBe(snapshot)
    expect(saveRecord).not.toHaveBeenCalled()
    expect(runtime.saveApprovedWorkflowSkillSuggestion).not.toHaveBeenCalled()
    expect(view.queryByText('messageBubble.saveAgentWorkflowSaved')).toBeNull()

    await fireEvent.press(view.getByRole('button', { name: trigger }))
    await fireEvent.press(view.getByRole('button', { name: label }))
    if (action === 'delete') {
      await waitFor(() => expect(saveRecord).toHaveBeenCalledTimes(1))
      expect(useChatStore.getState().conversations.find(item => item.id === source.id)?.messages).toEqual([user])
      expect(records.get(source.id)?.messages).toEqual([user])
      expect(records.get(next.id)).toEqual(next)
      expect(runtime.saveApprovedWorkflowSkillSuggestion).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledTimes(1))
      expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledWith(expect.objectContaining({
        suggestion: expect.objectContaining({ workflow: expect.objectContaining({ id: 'restored-save' }) }),
        approval: expect.objectContaining({ approved: true, approvedBy: 'chat-message' }),
      }))
      expect(saveRecord).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(snapshot)
      expect(JSON.stringify([...records.values()])).toBe(snapshot)
    }
    expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
    expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
    expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    release()
  }
}, 15000)

it.each((['back', 'covered', 'changed conversation', 'restored'] as const).flatMap(navigation =>
  (['regenerate', 'branch', 'branch retry', 'save skill'] as const).map(action => ({ navigation, action })),
))('retires $action confirmation when its actual conversation route is $navigation', async ({ navigation, action }) => {
  const { source, next, original, records, saveRecord, runtime, release } = singleMessageConfirmationFixture(action)
  const branch = jest.spyOn(messageActionCommand, 'branchConversationFromMessage')
  const label = action === 'regenerate' ? 'chat.regenerateConfirm' : action === 'branch' ? 'messageBubble.branchChat'
    : action === 'branch retry' ? 'answerVersions.branchRetry' : 'messageBubble.saveAgentWorkflow'
  const trigger = (action === 'regenerate' ? 'Regenerate' : action === 'branch' ? 'Branch' : action === 'branch retry' ? 'Retry' : 'Save skill') + ' message source-answer'
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    await fireEvent.press(view.getByRole('button', { name: trigger }))
    expect(view.getByRole('button', { name: label })).toBeVisible()
    const acceptOld = view.getByRole('button', { name: label }).props.onClick
    if (navigation === 'restored') await act(() => withConversationStoreRestore(async () => undefined))
    else await act(() => {
      if (navigation === 'back') router.back()
      if (navigation === 'covered') router.push('/settings')
      if (navigation === 'changed conversation') router.setParams({ id: next.id })
    })
    if (navigation === 'back') expect(view.getByText('History origin')).toBeVisible()
    if (navigation === 'covered') expect(view.getByText('Settings destination')).toBeVisible()
    if (navigation === 'changed conversation') expect(useChatStore.getState().currentId).toBe(next.id)
    const staleDialogVisible = Boolean(view.queryByRole('button', { name: label }))
    let unrelated!: Promise<boolean>
    await act(async () => {
      unrelated = mockDialog.confirm({ title: 'Unrelated restart approval', confirmLabel: 'Approve unrelated restart' })
      acceptOld({ nativeEvent: {} })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect({ staleDialogVisible, restarts: jest.mocked(runtime.startAfterHistoryProjection).mock.calls.length,
      branches: branch.mock.calls.length, skills: jest.mocked(runtime.saveApprovedWorkflowSkillSuggestion).mock.calls.length,
      stateUnchanged: JSON.stringify(useChatStore.getState().conversations) === original,
      persistedUnchanged: JSON.stringify([...records.values()]) === original, writes: saveRecord.mock.calls.length })
      .toEqual({ staleDialogVisible: false, restarts: 0, branches: 0, skills: 0, stateUnchanged: true, persistedUnchanged: true, writes: 0 })
    expect(view.getByText('Unrelated restart approval')).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'Approve unrelated restart' }))
    expect(await unrelated).toBe(true)
    if (navigation === 'back') await act(() => router.push('/chat/source'))
    if (navigation === 'covered') await act(() => router.back())
    if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
    await fireEvent.press(view.getByRole('button', { name: trigger }))
    await fireEvent.press(view.getByRole('button', { name: label }))
    if (action === 'save skill') {
      await waitFor(() => expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledTimes(1))
      expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledWith(expect.objectContaining({
        suggestion: expect.objectContaining({ ok: true, workflow: expect.objectContaining({ id: 'synthetic-save' }) }),
        approval: expect.objectContaining({ approved: true, approvedBy: 'chat-message' }),
      }))
      expect(branch).not.toHaveBeenCalled()
      expect(useChatStore.getState().currentId).toBe(source.id)
    } else if (action === 'regenerate') {
      await waitFor(() => expect(runtime.startAfterHistoryProjection).toHaveBeenCalledWith(source.id, 'source-answer'))
      expect(branch).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    } else {
      await waitFor(() => expect(branch).toHaveBeenCalledTimes(1))
      const id = branch.mock.results[0].value
      expect(id).toEqual(expect.any(String))
      expect(useChatStore.getState().currentId).toBe(id)
      expect(useChatStore.getState().draftConversationIds.has(id!)).toBe(true)
      const draft = useChatStore.getState().conversations.find(record => record.id === id)!
      expect(draft.messages.map(message => message.content)).toEqual(source.messages.slice(0, 2).map(message => message.content))
      if (action === 'branch retry') {
        await waitFor(() => expect(runtime.startAfterHistoryProjection).toHaveBeenCalledWith(id, draft.messages[1].id))
      } else expect(runtime.startAfterHistoryProjection).not.toHaveBeenCalled()
    }
    expect(runtime.startAfterHistoryProjection).toHaveBeenCalledTimes(action === 'branch' || action === 'save skill' ? 0 : 1)
    expect(runtime.saveApprovedWorkflowSkillSuggestion).toHaveBeenCalledTimes(action === 'save skill' ? 1 : 0)
    expect(JSON.stringify(useChatStore.getState().conversations.filter(record => record.id === source.id || record.id === next.id))).toBe(original)
    expect(JSON.stringify([...records.values()])).toBe(original)
    expect(saveRecord).not.toHaveBeenCalled()
    expect(mockApplyStarter).not.toHaveBeenCalled()
    expect(runtime.dispatchAfterUserProjection).not.toHaveBeenCalled()
    expect(runtime.cancelResponseRun).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    branch.mockRestore()
    release()
  }
}, 15000)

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

it('keeps earlier messages when an edit clears the selection behind a deletion prompt', async () => {
  const { source, next, records, persistence, runtime, finish, release } = delayedControlFixture(true)
  mockSingleMessageActions = false
  mockDeleting = undefined
  mockMotion = 'full'
  const retained = source.messages.slice(0, 2)
  const conversation = { ...source, messages: [...retained,
    { ...source.messages[0], id: 'follow-up', content: 'Edit this question', timestamp: 3 },
    { ...source.messages[2], answerVersionOf: undefined, timestamp: 4 }] }
  records.set(source.id, conversation)
  jest.mocked(persistence.saveRecord).mockImplementation(async record => { records.set(record.id, record) })
  jest.mocked(runtime.getLatestResponseRun).mockResolvedValue(undefined)
  useChatStore.setState({ conversations: [conversation, next] })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
    await act(() => router.push('/chat/source'))
    jest.useFakeTimers()
    await fireEvent.press(view.getByRole('button', { name: 'Edit follow-up' }))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.editConfirm' }))
    expect(runtime.getLatestResponseRun).toHaveBeenCalledWith(source.id, 'source-attempt')
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    await fireEvent.press(view.getByRole('button', { name: 'Delete selected messages' }))
    const acceptOld = view.getByRole('button', { name: 'common.delete' }).props.onClick
    await act(async () => { finish(true); await mockEditing })
    await act(() => jest.advanceTimersByTime(180))
    expect(view.getByTestId('selected-message-count')).toHaveTextContent(/^0$/)
    const afterEdit = records.get(source.id)?.messages
    expect(afterEdit).toMatchObject(retained)
    const writes = jest.mocked(persistence.saveRecord).mock.calls.length
    const stillVisible = Boolean(view.queryByText('messageBubble.multiSelectDeleteTitle'))
    await act(async () => { acceptOld({ nativeEvent: {} }); await mockDeleting })
    expect({ stillVisible, removed: await mockDeleting }).toEqual({ stillVisible: false, removed: 0 })
    expect(persistence.saveRecord).toHaveBeenCalledTimes(writes)
    expect(records.get(source.id)?.messages).toEqual(afterEdit)
    expect(useChatStore.getState().conversations.find(record => record.id === source.id)?.messages).toMatchObject(retained)
    await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
    await fireEvent.press(view.getByRole('button', { name: 'Delete selected messages' }))
    await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
    expect(await mockDeleting).toBe(1)
    expect(records.get(source.id)?.messages).toMatchObject(retained.slice(1))
    expect(view.getByTestId('selected-message-count')).toHaveTextContent(/^0$/)
    expect(view.getByTestId('multi-select-active')).toHaveTextContent(/^false$/)
  } finally {
    finish(false)
    await mockEditing
    await view?.unmount()
    await mockDeleting
    jest.useRealTimers()
    release()
  }
}, 15000)

it.each(['back', 'covered', 'changed conversation', 'restored'] as const)(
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

      if (navigation === 'restored') {
        await act(() => withConversationStoreRestore(async () => undefined))
        expect(view.getByTestId('selected-message-count')).toHaveTextContent(/^0$/)
      } else await act(() => {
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

it.each((['back', 'covered', 'changed conversation', 'restored with the same content'] as const).flatMap(navigation =>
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

      if (navigation === 'restored with the same content') {
        await act(() => withConversationStoreRestore(async () => {
          const copy: Conversation = JSON.parse(JSON.stringify(source))
          records.set(source.id, copy)
          useChatStore.setState({ conversations: [copy, next] })
        }))
        expect(useChatStore.getState().currentId).toBe(source.id)
        expect(view.getByTestId('selection-route-active')).toHaveTextContent(/^true$/)
        expect(view.queryByText('agentTasks.confirmation')).toBeNull()
      } else await act(() => {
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
        expect(await pending).toBe(false)
      })
      expect({ staleDialogVisible, resumed: jest.mocked(runtime.resumePendingModelOperation!).mock.calls.length })
        .toEqual({ staleDialogVisible: false, resumed: 0 })
      expect(view.queryByText('messageBubble.confirmAgentActionQueued')).toBeNull()
      expect(view.queryByText('messageBubble.confirmAgentActionUnavailable')).toBeNull()
      expect(view.queryByText('messageBubble.confirmAgentActionFailed')).toBeNull()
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
      await fireEvent.press(view.getByRole('button', { name: 'messageBubble.editConfirm' }))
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
      await fireEvent.press(view.getByRole('button', { name: 'messageBubble.editConfirm' }))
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

it.each(['back', 'covered', 'changed conversation', 'restored'] as const)(
  'retires source-disclosure consent when its actual conversation route is %s', async navigation => {
    const previous = useChatStore.getState()
    const source = conversation('source'), next = conversation('next')
    source.messages[0] = {
      ...source.messages[0], role: 'assistant',
      citations: [{ id: 'synthetic-source', type: 'knowledge', title: 'Synthetic reference', excerpt: 'Retained source excerpt' }],
    }
    const current = navigation === 'restored'
      ? { ...source, messages: [{ ...source.messages[0], content: 'Restored response with the same ID' }] }
      : source
    const expected = JSON.stringify([current, next])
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

      if (navigation === 'restored') {
        await act(() => withConversationStoreRestore(async () => {
          records.set(source.id, current)
          useChatStore.setState({ conversations: [current, next] })
        }))
        expect(useChatStore.getState().currentId).toBe(source.id)
      } else await act(() => {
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
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(expected)
      expect(JSON.stringify([...records.values()])).toBe(expected)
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
      expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      const [[, text]] = jest.mocked(FileSystem.writeAsStringAsync).mock.calls
      expect(text).toContain(current.messages[0].content)
      if (navigation === 'restored') expect(text).not.toContain(source.messages[0].content)
      expect(text).toContain('Synthetic reference')
      expect(text).not.toContain('Retained source excerpt')
      expect(text).not.toContain(next.messages[0].content)
      const uri = 'file://synthetic-export/message-export-00000000-0000-4000-8000-000000000001/Synthetic-source-messages.md'
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, text, { encoding: 'utf8' })
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
      expect(Sharing.shareAsync).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: 'text/markdown' }))
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(expected)
      expect(JSON.stringify([...records.values()])).toBe(expected)
      expect(saveRecord).not.toHaveBeenCalled()
    } finally {
      await view?.unmount()
      await mockExporting
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)

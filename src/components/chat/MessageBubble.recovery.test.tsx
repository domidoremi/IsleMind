import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import { router, Stack, useLocalSearchParams } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { useState } from 'react'
import { Platform, Text, TextInput, type ModalProps } from 'react-native'
import { createResponseLifecycle, transitionResponseLifecycle, type ContentReporting } from '@/modules/conversations'
import type { UsageDetailReference, UsageExecutionDetail, UsageRecord, UsageRecordPageRequest, UsageStatisticsSnapshot } from '@/modules/diagnostics'
import { projectUsageRequests } from '@/modules/diagnostics/application/usageRequests'
import { summarizeUsageRecords } from '@/modules/diagnostics/application/usageSummary'
import type { DocumentRepository, SavedDocument } from '@/modules/documents'
import { getWorkflowContinuationActionFromMessage } from '@/presentation/features/conversations/workflowMessageActionSelectors'
import { useDocumentEditorController } from '@/presentation/features/documents/useDocumentEditorController'
import { speakText, stopSpeaking } from '@/services/speech'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import { writeClipboardText } from '@/platform/native/clipboard'
import type { Attachment, Conversation, Message } from '@/types/chatContracts'
import { ChatActiveMessageItem, type ChatActiveMessageItemProps } from './ChatActiveMessageItem'
import { ContextCapacitySheet } from './ContextCapacitySheet'
import { MessageBubble } from './MessageBubble'
import { collectVisibleProcessTraces } from './tracePresentation'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import ReportRoute from '../../../app/report'
import RequestDetailRoute from '../../../app/request/[id]'
import ContextSettingsRoute from '../../../app/settings/context'
import ProviderSettingsRoute from '../../../app/settings/providers'
import UsageStatisticsRoute from '../../../app/settings/usage'
import { ProviderLocalUsage } from '@/components/providers/ProviderLocalUsage'

let mockFamily: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
const mockUnrenderableReply = 'Synthetic reply with a rendering error.'
const mockChatState = { draftConversationIds: new Set(), conversations: [] as Pick<Conversation, 'id' | 'title' | 'messages'>[] }
let mockReportConfiguration: ContentReporting['configuration'] = null
const mockReporting: ContentReporting = {
  get configuration() { return mockReportConfiguration },
  prepare: jest.fn(() => { throw new Error('Unexpected report preparation') }),
  submit: jest.fn(async () => { throw new Error('Unexpected report submission') }),
}
const mockUsageDetail = jest.fn<Promise<UsageExecutionDetail | undefined>, [UsageDetailReference]>()
const mockUsageStatistics = jest.fn<Promise<UsageStatisticsSnapshot>, [UsageRecordPageRequest]>()

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { reason?: string; name?: string; number?: number }) => {
    if (key === 'messageBubble.pausedResponseReason') return `Paused: ${values?.reason}`
    if (key === 'chat.savedDocuments.readSnapshot') return `Read document · ${values?.name}`
    if (key === 'documents.sameTimeNumber') return `Document ${values?.number}`
    return key
  },
  i18n: { language: 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors(mockMode, mockFamily), canonicalThemeId: mockFamily }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ settings: { hapticsEnabled: false }, providers: [] }) }))
jest.mock('@/store/chatStore', () => ({ useChatStore: Object.assign(
  (select: (state: typeof mockChatState) => unknown) => select(mockChatState),
  { getState: () => mockChatState },
) }))
jest.mock('@/store/chatStreamingStore', () => ({
  useChatStreamingStore: require('zustand').create(() => ({ streamingText: new Map(), streamingTraces: new Map() })),
  mergeMessageWithStreamingTraceSnapshot: (message: Message) => message,
}))
jest.mock('react-native-gesture-handler', () => {
  const gesture = () => { const chain: any = {}; for (const key of ['runOnJS', 'enabled', 'maxDuration', 'minDuration', 'maxDistance', 'onEnd']) chain[key] = () => chain; return chain }
  return { Gesture: { Tap: gesture, LongPress: gesture, Exclusive: jest.fn() }, GestureDetector: ({ children }: any) => children }
})
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/components/ui/AppModal', () => {
  const { Platform, View } = require('react-native')
  const { Modal } = jest.requireActual('@/components/ui/AppModal')
  return { Modal: (props: ModalProps) => Platform.OS === 'web'
    ? <View accessible role="dialog" accessibilityLabel={props.accessibilityLabel} onRequestClose={props.onRequestClose}>{props.children}</View>
    : <Modal {...props} /> }
})
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
jest.mock('./MessageContent', () => {
  const { Text } = require('react-native')
  return { MessageContent: ({ content }: { content: string }) => {
    if (content === mockUnrenderableReply) throw new Error('Synthetic message rendering failure')
    return <Text>{content}</Text>
  } }
})
jest.mock('./MessageSources', () => ({ MessageSources: () => null }))
jest.mock('./theme-surfaces/ChatThemeSurfaces', () => ({ MessageBubbleThemeSurface: ({ children }: any) => children }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ ProviderBrandIcon: () => null, resolveProviderBrand: () => undefined }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({
  ThemeDetailFrame: ({ children, onBack, backLabel }: { children: React.ReactNode; onBack: () => void; backLabel: string }) => {
    const { Pressable } = require('react-native')
    return <><Pressable accessibilityRole="button" accessibilityLabel={backLabel} onPress={onBack} />{children}</>
  },
}))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, TextInput, View } = require('react-native')
  return {
    IslePressable: Pressable,
    IsleInput: TextInput,
    IslePanel: ({ children }: any) => <View>{children}</View>,
    IsleButton: ({ label, onPress, testID, disabled, accessibilityState }: any) =>
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={accessibilityState} onPress={onPress} testID={testID} disabled={disabled} />,
    useIsleDialog: () => ({ confirm: async () => false }),
    ISLE_MIN_TOUCH_TARGET: 44,
  }
})
jest.mock('@/services/runtimeHealthLog', () => ({ logRenderError: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/presentation/features/conversations/workflowMessageActionSelectors', () => ({
  getWorkflowPendingActionFromMessage: jest.fn(), getWorkflowEvidenceRepairActionFromMessage: jest.fn(),
  getWorkflowRecoveryActionFromMessage: jest.fn(), getWorkflowContinuationActionFromMessage: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/workflowSkillSuggestionSelector', () => ({ getWorkflowSkillSuggestionFromMessage: jest.fn() }))
jest.mock('@/modules/conversations', () => ({
  ...jest.requireActual('@/modules/conversations/application/responseLifecycle'),
  ...jest.requireActual('@/modules/conversations/application/messageUsageExecution'),
  ...jest.requireActual('@/modules/conversations/application/contentReport'),
  safeResponseLifecycleTraceSummary: () => undefined,
}))
jest.mock('./tracePresentation', () => ({
  ...jest.requireActual('./tracePresentation'),
  collectVisibleProcessTraces: jest.fn(() => []),
}))
jest.mock('@/services/speech', () => ({ speakText: jest.fn(async () => {}), stopSpeaking: jest.fn() }))
jest.mock('@/bootstrap/contentReporting', () => ({ get contentReporting() { return mockReporting } }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {
  loadRecord: jest.fn(async () => { throw new Error('Unexpected report storage read') }),
} }))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({
  loadUsageExecutionDetail: (reference: UsageDetailReference) => mockUsageDetail(reference),
  loadUsageStatistics: (request: UsageRecordPageRequest) => mockUsageStatistics(request),
  listUsagePricingEntries: jest.fn(async () => []),
  loadUsageConversationTitles: jest.fn(async () => new Map()),
}))
jest.mock('@/bootstrap/contextCapacityRuntime', () => ({ loadContextCapacity: jest.fn(async () => ({ kind: 'missing' })) }))
jest.mock('@/bootstrap/contextCapacityDraftRuntime', () => ({}))
jest.mock('@/presentation/features/settings/ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/settings/SettingsPageShell', () => ({ SettingsPageShell: ({ children }: { children: React.ReactNode }) => children }))
jest.mock('@/components/settings/ConversationContextWorkspace', () => ({
  ConversationContextWorkspace: ({ conversationId }: { conversationId: string }) => {
    const { Text } = require('react-native')
    return <Text testID="conversation-context-identity">{conversationId}</Text>
  },
}))
jest.mock('@/components/providers/ProviderSettingsContent', () => ({
  ProviderSettingsContent: ({ autoOpenProviderId, autoOpenProviderTab }: { autoOpenProviderId?: string; autoOpenProviderTab?: string }) => {
    const { Text } = require('react-native')
    return <Text testID="provider-open-intent">{JSON.stringify({ id: autoOpenProviderId, tab: autoOpenProviderTab })}</Text>
  },
}))
jest.mock('@shopify/flash-list', () => ({ FlashList: ({ data, renderItem, keyExtractor }: {
  data: unknown[]; renderItem: (info: { item: unknown; index: number }) => React.ReactNode; keyExtractor: (item: unknown) => string
}) => {
  const { View } = require('react-native')
  return <View>{data.map((item, index) => <View key={keyExtractor(item)}>{renderItem({ item, index })}</View>)}</View>
} }))
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({}))
jest.mock('@/presentation/features/conversations/conversationMessageActionCommand', () => ({}))
jest.mock('./chatMessageBubbleActions', () => ({}))

const message: Message = { id: 'cancelled-answer', role: 'assistant', status: 'cancelled', content: '', timestamp: 1 }
const props = { conversationId: 'chat', message, index: 0, motion: 'none' as const, viewportHeight: 800 }
function copyPressHandler(view: Awaited<ReturnType<typeof render>>, label: string, role: 'button' | 'menuitem' = 'button'): () => void {
  let fiber = view.getByRole(role, { name: label }).unstable_fiber
  while (fiber) {
    const onPress = fiber.memoizedProps?.onPress
    if (typeof onPress === 'function') return onPress
    fiber = fiber.return
  }
  throw new Error(`Missing copy handler: ${label}`)
}
beforeEach(() => {
  mockFamily = 'minimal'; mockMode = 'light'; mockChatState.conversations = []
  mockReportConfiguration = null
  jest.mocked(mockReporting.prepare).mockClear()
  jest.mocked(mockReporting.submit).mockClear()
  mockUsageDetail.mockReset()
  mockUsageStatistics.mockReset()
  jest.mocked(collectVisibleProcessTraces).mockReturnValue([])
})

it.each(['ios', 'android'] as const)('keeps the native %s message selection press contract', async os => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  try {
    const onToggleSelected = jest.fn()
    const user: Message = { ...message, role: 'user', status: 'done', content: 'Synthetic message' }
    const view = await render(<MessageBubble {...props} message={user} multiSelectActive onToggleSelected={onToggleSelected} />)
    try {
      const checkbox = view.getByRole('checkbox', { name: 'messageBubble.toggleMessageSelection' })
      expect(checkbox.props.onKeyDown).toBeUndefined()
      expect(checkbox).toHaveProp('accessibilityState', { checked: false })
      await fireEvent.press(checkbox)
      expect(onToggleSelected).toHaveBeenCalledTimes(1)
      expect(onToggleSelected.mock.calls[0][0]).toBe(user)
      await view.rerender(<MessageBubble {...props} message={user} multiSelectActive selected onToggleSelected={onToggleSelected} />)
      expect(view.getByRole('checkbox', { name: 'messageBubble.toggleMessageSelection' })).toHaveProp('accessibilityState', { checked: true })
    } finally {
      view.unmount()
    }
  } finally {
    platform.restore()
  }
})

it('does not copy hidden assistant text after a rendering error', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  jest.mocked(Clipboard.setStringAsync).mockClear().mockResolvedValue(true)
  try {
    const answer: Message = { ...message, status: 'streaming', content: mockUnrenderableReply }
    const view = await render(<MessageBubble {...props} message={answer} />)
    await fireEvent.press(view.getByTestId('render-guard-copy'))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(mockUnrenderableReply)

    const hidden = '<think>Private fixture.</think>'
    await view.rerender(<MessageBubble {...props} message={{ ...answer, content: hidden }} />)
    expect(view.getByRole('button', { name: 'renderGuard.retryRender' })).toBeTruthy()
    expect(view.queryByTestId('render-guard-copy')).toBeNull()
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  } finally {
    error.mockRestore()
    warn.mockRestore()
  }
})

it.each([0, 8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER])('renders a retained document snapshot date boundary %s without changing its source', async updatedAt => {
  const { readSavedDocumentAttachment } = jest.requireActual<typeof import('@/modules/documents/documentAttachment')>('@/modules/documents/documentAttachment')
  const { parseDocumentTextSnapshot } = jest.requireActual<typeof import('@/modules/conversations/domain/conversationTextAttachments')>('@/modules/conversations/domain/conversationTextAttachments')
  const saved: SavedDocument = { schema: 'islemind.saved-document.v2', id: 'retained-doc', revision: 'retained-revision',
    title: 'Captured title', body: 'Captured 日本語 😀\nOriginal document text.', createdAt: 0, updatedAt }
  const get = jest.fn(async () => saved)
  const textSnapshot = parseDocumentTextSnapshot(await readSavedDocumentAttachment({ get }, saved.id))
  const user: Message = { ...message, role: 'user', status: 'done', content: 'Retained user question', attachments: [
    { id: 'retained-attachment', type: 'text', uri: '', name: textSnapshot.title, mimeType: 'text/plain', size: 53, textSnapshot },
  ] }
  const original = JSON.stringify({ saved, user })
  const view = await render(<MessageBubble {...props} message={user} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Read document · Captured title' }))
    expect(view.getByTestId('message-document-text').props.children).toBe(textSnapshot.text)
    expect(view.getByText(textSnapshot.title)).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'source.savedSourceDetails' }))
    expect(view.getByText(textSnapshot.revision)).toBeVisible()
    const date = updatedAt > 8_640_000_000_000_000 ? '—' : new Date(updatedAt).toLocaleString('en')
    expect(view.getByText(`${date} · ${textSnapshot.documentId}`)).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
    expect(view.queryByTestId('message-document-reader')).toBeNull()
    expect(view.getByText(user.content)).toBeVisible()
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith(saved.id, {})
    expect(JSON.stringify({ saved, user })).toBe(original)
  } finally { await view.unmount() }
})

function retainedDocument(documentId: string, title: string, text: string): Attachment {
  return { id: `saved-document:${documentId}`, type: 'text', uri: '', name: title, mimeType: 'text/plain', size: text.length,
    textSnapshot: { schema: 'islemind.document-attachment.v1', documentId, revision: `rev-${text}`, title, text, updatedAt: 100 } }
}

it('distinguishes equivalent snapshot titles in attachment order and keeps the full heading scrollable', async () => {
  const title = 'Café ' + '資料'.repeat(110)
  const secondTitle = title.normalize('NFD')
  const user: Message = { ...message, role: 'user', status: 'done', content: 'Compare', attachments: [
    retainedDocument('z', title, 'first'), retainedDocument('other', 'Notes', 'notes'), retainedDocument('a', secondTitle, 'second'),
  ] }
  const view = await render(<MessageBubble {...props} message={user} />)
  try {
    expect(view.getByRole('button', { name: 'Read document · Notes' })).toBeEnabled()
    await fireEvent.press(view.getByRole('button', { name: `Document 2 · Read document · ${secondTitle}` }))
    const content = within(view.getByTestId('message-document-scroll'))
    expect(content.getByRole('header', { name: secondTitle })).toBeVisible()
    expect(content.getByText('second')).toBeVisible()
    expect(content.queryByRole('button', { name: 'common.close' })).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'source.savedSourceDetails', expanded: false }))
    expect(view.getByRole('button', { name: 'source.savedSourceDetails', expanded: true })).toBeVisible()
    expect(view.getByText('rev-second')).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
    await fireEvent.press(view.getByRole('button', { name: `Document 1 · Read document · ${title}` }))
    expect(view.getByTestId('message-document-text').props.children).toBe('first')
    expect(view.queryByText('rev-first')).toBeNull()
  } finally { await view.unmount() }
})

it('closes the snapshot reader when a recycled bubble shows the same document in another message', async () => {
  const user: Message = { ...message, id: 'before', role: 'user', status: 'done', content: 'Read', attachments: [retainedDocument('a', 'Notes', 'before')] }
  const view = await render(<MessageBubble {...props} message={user} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Read document · Notes' }))
    expect(view.getByTestId('message-document-text').props.children).toBe('before')
    const next = { ...user, id: 'after', attachments: [retainedDocument('a', 'Notes', 'after')] }
    await view.rerender(<MessageBubble {...props} message={next} />)
    expect(view.queryByTestId('message-document-reader')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'Read document · Notes' }))
    expect(view.getByTestId('message-document-text').props.children).toBe('after')
  } finally { await view.unmount() }
})

it('drains a streaming burst without requiring another provider event or a terminal message', async () => {
  jest.useFakeTimers()
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const answer: Message = { ...message, status: 'streaming' }
    const key = props.conversationId + ':' + answer.id
    const text = 'A single provider burst. '.repeat(8) + 'End.'
    view = await render(<MessageBubble {...props} message={answer} />)
    await act(() => { useChatStreamingStore.setState({ streamingText: new Map([[key, text]]) }) })
    expect(view.queryByText(text)).toBeNull()
    // Timers may fire in the same batch before React commits the first frame.
    await act(() => { jest.advanceTimersByTime(64) })
    for (let frame = 0; frame < 10; frame++) await act(() => { jest.advanceTimersByTime(16) })
    expect(view.getByText(text)).toBeVisible()
  } finally {
    await view?.unmount()
    useChatStreamingStore.setState({ streamingText: new Map() })
    jest.useRealTimers()
  }
})

it('does not split a supplementary character at a streaming frame boundary', async () => {
  jest.useFakeTimers()
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const answer: Message = { ...message, status: 'streaming' }
    const key = props.conversationId + ':' + answer.id
    const prefix = '文'.repeat(31) + '🚀'
    view = await render(<MessageBubble {...props} message={answer} />)
    await act(() => { useChatStreamingStore.setState({ streamingText: new Map([[key, prefix + '下一帧']]) }) })
    await act(() => { jest.advanceTimersByTime(16) })
    expect(view.getByText(prefix)).toBeVisible()
    await act(() => { jest.advanceTimersByTime(16) })
    expect(view.getByText(prefix + '下一帧')).toBeVisible()
  } finally {
    await view?.unmount()
    useChatStreamingStore.setState({ streamingText: new Map() })
    jest.useRealTimers()
  }
})

it('keeps the first streaming deadline across appends and discards pending frames on replacement or completion', async () => {
  jest.useFakeTimers()
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const bubble = (content: string, status: Message['status'] = 'streaming') =>
      <MessageBubble {...props} message={{ ...message, status, content }} />
    view = await render(bubble(''))
    await view.rerender(bubble('First'))
    await act(() => { jest.advanceTimersByTime(8) })
    const prefix = 'First' + 'a'.repeat(27)
    await view.rerender(bubble(prefix + 'will be replaced'))
    await act(() => { jest.advanceTimersByTime(8) })
    expect(view.getByText(prefix)).toBeVisible()
    await view.rerender(bubble('Replacement'))
    expect(view.getByText('Replacement')).toBeVisible()
    await view.rerender(bubble('Replacement' + 'b'.repeat(80)))
    await view.rerender(bubble('Final answer', 'done'))
    expect(view.getByText('Final answer')).toBeVisible()
    await act(() => { jest.advanceTimersByTime(128) })
    expect(view.getByText('Final answer')).toBeVisible()
  } finally {
    await view?.unmount()
    jest.useRealTimers()
  }
})

it('keeps recorded activity open but drops the generation row when live text becomes visible', async () => {
  jest.useFakeTimers()
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    jest.setSystemTime(10)
    const sending = createResponseLifecycle(1, 'sending')
    const waiting = transitionResponseLifecycle(sending, 'waiting', 2)
    const answer: Message = { ...message, status: 'streaming', responseLifecycle: transitionResponseLifecycle(waiting, 'generating', 3) }
    const key = `${props.conversationId}:${answer.id}`
    const hidden = '<think>Private fixture.</think>'
    const visible = 'Visible synthetic reply.'
    useChatStreamingStore.setState({ streamingText: new Map([[key, hidden]]) })
    view = await render(<MessageBubble {...props} message={answer} />)
    const activityToggle = 'message-activity-toggle'
    const generationRow = 'message-activity-row-lifecycle:generating:3:'
    await fireEvent.press(view.getByTestId(activityToggle))
    expect(view.getByTestId(generationRow)).toBeTruthy()
    expect(view.queryByText('Private fixture.')).toBeNull()

    await act(() => { useChatStreamingStore.setState({ streamingText: new Map([[key, hidden + visible]]) }) })
    expect(view.queryByText(visible)).toBeNull()
    expect(view.getByTestId(generationRow)).toBeTruthy()
    await act(() => { jest.advanceTimersByTime(20) })

    expect(view.getByText(visible)).toBeTruthy()
    expect(view.queryByTestId(generationRow)).toBeNull()
    expect(view.getByTestId(activityToggle).props.accessibilityState.expanded).toBe(true)
    expect(view.getByTestId('message-activity-row-lifecycle:waiting:2:')).toBeTruthy()
    expect(view.queryByTestId('message-activity-row-request')).toBeNull()
  } finally {
    await view?.unmount()
    useChatStreamingStore.setState({ streamingText: new Map() })
    jest.useRealTimers()
  }
})

function ActiveMessageFixture({ answer, conversationId = props.conversationId, navigation, owner }: {
  answer: Message
  conversationId?: string
  owner?: AbortSignal
  navigation?: Partial<Pick<ChatActiveMessageItemProps, 'answerGroup' | 'linkedMessage' | 'onDismissLink' | 'multiSelectActive' | 'selectedMessageIds' | 'answerBusy'>>
}) {
  const [activeActionMessageId, setActiveActionMessageId] = useState<string | null>(null)
  const [signal] = useState(() => new AbortController().signal)
  const noop = () => undefined
  return <ChatActiveMessageItem {...props} conversationId={conversationId} message={answer} provider={undefined} modelId="synthetic"
    activeActionMessageId={activeActionMessageId} onActionMessageChange={setActiveActionMessageId}
    multiSelectActive={false} selectedMessageIds={new Set()} onToggleSelected={noop} onLayoutChangeRequest={noop}
    dialog={{ confirm: async () => false, notice: noop, toast: noop, banner: () => '', dismissBanner: noop,
      hasPendingDialogs: () => false, subscribeDialogs: () => noop }}
    onApplyStarter={noop} refreshSkills={async () => {}} deleteMessage={noop} openAgentWorkflowSettings={noop}
    getMessageActionSignal={() => owner ?? signal}
    repairAgentEvidenceFromMessage={noop} confirmActionFromMessage={noop} quoteMessage={noop} editUserMessage={noop}
    startMessageMultiSelect={noop} {...navigation} />
}

it('retains expanded history within a turn and resets it when a recycled row changes turns', async () => {
  function row(rootId: string, version: number, multiSelectActive = false) {
    const first: Message = { id: rootId, role: 'assistant', status: 'done', content: rootId + ' first', timestamp: 1 }
    const second: Message = { ...first, id: rootId + '-second', answerVersionOf: rootId, content: rootId + ' second' }
    const stopped: Message = { ...second, id: rootId + '-stopped', status: 'cancelled', model: rootId + ' model', content: rootId + ' partial' }
    const selected = version === 1 ? first : second
    return <ActiveMessageFixture answer={selected} navigation={{ multiSelectActive,
      answerGroup: { rootId, messages: [first, second, stopped], selected } }} />
  }
  const view = await render(row('A', 1))
  try {
    await fireEvent.press(view.getByText('answerVersions.attempts'))
    await view.rerender(row('A', 2))
    await fireEvent.press(view.getByText('A model'))
    expect(view.getByText('A partial')).toBeVisible()
    await view.rerender(row('B', 1, true))
    expect(view.getByText('B first')).toBeVisible()
    expect(view.queryByText('B model')).toBeNull()
    await view.rerender(row('A', 2, true))
    expect(view.getByText('A second')).toBeVisible()
    expect(view.queryByText('A partial')).toBeNull()
  } finally { await view.unmount() }
})

it.each(['selected preview', 'selected current', 'busy preview'] as const)('keeps linked preview selection visible before returning (%s)', async mode => {
  const preview: Message = { ...message, id: 'old-answer', status: 'done', content: 'Earlier synthetic answer.' }
  const answer: Message = { ...preview, id: 'current-answer', answerVersionOf: preview.id, content: 'Current synthetic answer.', timestamp: 2 }
  const original = JSON.stringify([preview, answer])
  const onDismissLink = jest.fn()
  const multiSelectActive = mode !== 'busy preview'
  const linkedMessage = mode === 'selected current' ? answer : preview
  const navigation = { answerGroup: { rootId: preview.id, messages: [preview, answer], selected: answer }, linkedMessage,
    onDismissLink, multiSelectActive, selectedMessageIds: new Set(multiSelectActive ? [linkedMessage.id] : []), answerBusy: mode === 'busy preview' }
  const label = mode === 'selected current' ? 'messageFocus.dismiss' : 'messageFocus.returnToSelected'
  const view = await render(<ActiveMessageFixture answer={answer} navigation={navigation} />)
  try {
    expect(view.getByText(linkedMessage.content)).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: label }))
    expect(onDismissLink).toHaveBeenCalledTimes(mode === 'selected preview' ? 0 : 1)
    if (multiSelectActive) expect(view.getByRole('checkbox', { name: 'messageBubble.toggleMessageSelection' })).toHaveProp('accessibilityState', { checked: true })
    if (mode === 'selected preview') {
      expect(view.getByRole('button', { name: label })).toBeDisabled()
      await view.rerender(<ActiveMessageFixture answer={answer} navigation={{ ...navigation, multiSelectActive: false, selectedMessageIds: new Set() }} />)
      expect(view.getByRole('button', { name: label })).toBeEnabled()
      await fireEvent.press(view.getByRole('button', { name: label }))
      expect(onDismissLink).toHaveBeenCalledTimes(1)
    }
    expect(JSON.stringify([preview, answer])).toBe(original)
  } finally { await view.unmount() }
})

it.each([[false, true, true], [true, true, true], [true, false, true], [true, true, false], [true, false, false]] as const)('keeps a selected answer visible (multi-select: %s, completed: %s, preview: %s)', async (multiSelectActive, completed, previewing) => {
  const { conversationAnswerGroups } = jest.requireActual<typeof import('@/modules/conversations/domain/conversationAnswerVersions')>('@/modules/conversations/domain/conversationAnswerVersions')
  const { appendConversationAnswerAttempt } = jest.requireActual<typeof import('@/modules/conversations/application/conversationAnswerVersions')>('@/modules/conversations/application/conversationAnswerVersions')
  const question: Message = { ...message, id: 'question', role: 'user', content: 'Synthetic question.', status: 'done' }
  const answer: Message = { ...message, id: 'first-answer', content: 'First synthetic answer.', status: 'done' }
  const preview: Message = { ...message, answerVersionOf: answer.id, model: 'Interrupted model', content: 'Selected interrupted answer.' }
  const running: Message = { ...answer, id: 'running-answer', content: 'Completed synthetic answer.', status: 'streaming', timestamp: 3 }
  let conversation = { id: 'preview-chat', messages: [question, answer, preview] } as Conversation
  const original = JSON.stringify(conversation)
  conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, running, preview.id) }
  let group = conversationAnswerGroups(conversation).at(-1)!
  const navigation = { answerGroup: group, multiSelectActive: false, answerBusy: true, selectedMessageIds: new Set<string>() }
  const view = await render(<ActiveMessageFixture answer={group.selected} navigation={navigation} />)
  try {
    if (previewing) {
      await fireEvent.press(view.getByText('answerVersions.attempts'))
      await fireEvent.press(view.getByText(preview.model!))
    }
    const displayed = previewing ? preview : answer
    expect(view.getByText(displayed.content)).toBeTruthy()
    const selectedMessageIds = new Set(multiSelectActive ? [displayed.id] : [])
    await view.rerender(<ActiveMessageFixture answer={group.selected} navigation={{ ...navigation, multiSelectActive, selectedMessageIds }} />)
    if (completed) conversation = { ...conversation, messages: conversation.messages.map(value => value.id === running.id ? { ...value, status: 'done' as const } : value) }
    group = conversationAnswerGroups(conversation).at(-1)!
    expect(group.selected.id).toBe(completed ? running.id : answer.id)
    await view.rerender(<ActiveMessageFixture answer={group.selected} navigation={{ ...navigation, answerGroup: group, answerBusy: !completed, multiSelectActive, selectedMessageIds }} />)
    expect(view.getByText(multiSelectActive ? displayed.content : running.content)).toBeTruthy()
    if (multiSelectActive) {
      expect(view.getByRole('checkbox', { name: 'messageBubble.toggleMessageSelection' })).toHaveProp('accessibilityState', { checked: true })
      if (!previewing) {
        await view.rerender(<ActiveMessageFixture answer={group.selected} navigation={{ ...navigation, answerGroup: group, answerBusy: !completed, multiSelectActive, selectedMessageIds: new Set() }} />)
        expect(view.getByText(group.selected.content)).toBeTruthy()
        expect(view.getByRole('checkbox', { name: 'messageBubble.toggleMessageSelection' })).toHaveProp('accessibilityState', { checked: false })
      }
      await view.rerender(<ActiveMessageFixture answer={group.selected} navigation={{ ...navigation, answerGroup: group, answerBusy: !completed }} />)
      expect(view.getByText(completed ? running.content : displayed.content)).toBeTruthy()
    }
    expect(JSON.stringify({ id: 'preview-chat', messages: [question, answer, preview] })).toBe(original)
  } finally { await view.unmount() }
})

it.each(['quick action', 'menu action'] as const)('reads only the displayed reply from the %s', async action => {
  jest.mocked(speakText).mockClear()
  const visible = 'Visible synthetic reply.'
  const hidden = 'synthetic-private-reasoning'
  const answer: Message = { ...message, status: 'done', content: 'Stored fallback.', responseText: `<think>${hidden}</think>${visible}` }
  const view = await render(<ActiveMessageFixture answer={answer} />)
  expect(view.getByText(visible)).toBeTruthy()
  expect(view.queryByText(hidden, { exact: false })).toBeNull()
  expect(speakText).not.toHaveBeenCalled()
  if (action === 'menu action') {
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    if (!view.queryByRole('menuitem', { name: 'messageBubble.speak' })) {
      await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
    }
  }
  await fireEvent.press(view.getByRole(action === 'menu action' ? 'menuitem' : 'button', { name: 'messageBubble.speak' }))
  expect(speakText).toHaveBeenCalledTimes(1)
  expect(jest.mocked(speakText).mock.calls[0]?.[0]).toBe(visible)
  await act(() => { jest.mocked(speakText).mock.calls[0][4]?.() })
})

it.each(['quick action', 'menu action'] as const)('stops the pending reading from the %s and lets the user retry', async action => {
  const speech = jest.mocked(speakText).mockClear()
  jest.mocked(stopSpeaking).mockClear()
  let started!: () => void
  speech.mockReturnValueOnce(new Promise(resolve => { started = resolve }))
  const answer: Message = { ...message, status: 'done', content: 'Read this message.' }
  const view = await render(<ActiveMessageFixture answer={answer} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.speak' }))
  expect(view.queryByRole('button', { name: 'messageBubble.speak' })).toBeNull()
  const stop = view.getByRole('button', { name: 'messageBubble.stopSpeaking' })
  if (action === 'menu action') {
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.stopSpeaking' }))
  } else await fireEvent.press(stop)
  expect(stopSpeaking).toHaveBeenCalledTimes(1)
  expect(speech).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.speak' }))
  await act(() => { started(); speech.mock.calls[0][4]?.() })
  expect(speech).toHaveBeenCalledTimes(2)
  expect(view.getByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeTruthy()
  await act(() => { speech.mock.calls[1][4]?.() })
  expect(view.getByRole('button', { name: 'messageBubble.speak' })).toBeTruthy()
})

it('restores the active reading after row recycling and ignores its old stop when another message takes over', async () => {
  const speech = jest.mocked(speakText).mockClear()
  jest.mocked(stopSpeaking).mockClear()
  const owner = new AbortController().signal
  const first: Message = { ...message, status: 'done', content: 'First answer' }
  const next: Message = { ...first, id: 'next', content: 'Second answer' }
  const row = (answer: Message) => <ActiveMessageFixture key={answer.id} answer={answer} owner={owner} />
  const view = await render(row(first))
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.speak' }))
  const oldStop = copyPressHandler(view, 'messageBubble.stopSpeaking')
  await view.rerender(row(next))
  expect(view.queryByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeNull()
  await view.rerender(row(first))
  expect(view.getByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeTruthy()
  expect(stopSpeaking).not.toHaveBeenCalled()
  await view.rerender(row(next))
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.speak' }))
  expect(stopSpeaking).toHaveBeenCalledTimes(1)
  expect(speech.mock.calls.map(call => call[0])).toEqual([first.content, next.content])
  await act(() => { oldStop(); speech.mock.calls[0][4]?.() })
  expect(stopSpeaking).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.stopSpeaking' }))
  expect(stopSpeaking).toHaveBeenCalledTimes(2)
  expect(owner.aborted).toBe(false)
})

it('exposes quick stop for a partial reply read from the menu', async () => {
  const speech = jest.mocked(speakText).mockClear()
  const view = await render(<ActiveMessageFixture answer={{ ...message, content: 'Partial reply.' }} />)
  expect(view.queryByRole('button', { name: 'messageBubble.speak' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  if (!view.queryByRole('menuitem', { name: 'messageBubble.speak' })) {
    await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
  }
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.speak' }))
  expect(view.getByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeTruthy()
  await act(() => { speech.mock.calls[0][4]?.() })
  expect(view.queryByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeNull()
})

it.each(['apply', 'undo', 'missing', 'oversized', 'removed manifest', 'removed handler'] as const)(
  'offers Android undo only when the history message can supply a complete reverse move: %s', async kind => {
    const onPrepareAndroidUndo = jest.fn()
    const root = 'content://documents/tree/reports'
    const move = { id: 'undo-move', action: 'move', requiresUserConfirmation: true,
      sourceUri: root + '/document/' + (kind === 'oversized' ? 'x'.repeat(2450) : 'file'),
      sourceParentUri: root, targetParentUri: root + '/document/archive', targetName: 'file.txt' }
    const answer: Message = { ...message, status: 'done', content: 'File operation complete.',
      reasoning: [{ id: 'old-workflow', type: 'system', title: 'Agent workflow', status: 'done', metadata: {
        androidUndoOperationCount: 1, androidUndoToolName: 'android.files.undo_operations', androidUndoRequiresVisibleConfirmation: true,
      } }],
      toolCalls: [{ id: 'result', type: 'tool', title: 'Files', status: 'done', metadata: {
        source: 'android', toolId: kind === 'undo' ? 'android:files.undo_operations' : 'android:files.apply_operations',
        undoOperations: kind === 'missing' ? [] : [move],
      } }],
    }
    const traces = jest.requireActual<typeof import('./tracePresentation')>('./tracePresentation')
    jest.mocked(collectVisibleProcessTraces).mockImplementation(traces.collectVisibleProcessTraces)
    const bubble = (item: Message, enabled = true) => <MessageBubble {...props} message={item} onQuote={jest.fn()}
      onPrepareAndroidUndo={enabled ? onPrepareAndroidUndo : undefined} />
    const view = await render(bubble(answer))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    const undo = () => view.queryByRole('menuitem', { name: 'messageBubble.prepareAndroidUndo' })
    if (kind === 'apply') {
      await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.prepareAndroidUndo' }))
      expect(onPrepareAndroidUndo).toHaveBeenCalledWith(answer)
      return
    }
    if (kind === 'removed manifest' || kind === 'removed handler') {
      expect(undo()).not.toBeNull()
      const toolCalls = answer.toolCalls?.map(trace => ({ ...trace, metadata: { ...trace.metadata, undoOperations: [] } }))
      await view.rerender(kind === 'removed manifest' ? bubble({ ...answer, toolCalls }) : bubble(answer, false))
      expect(view.getByRole('menuitem', { name: 'messageBubble.quote' })).toBeTruthy()
    }
    expect(undo()).toBeNull()
    expect(onPrepareAndroidUndo).not.toHaveBeenCalled()
  },
)

it('does not offer read-aloud for a reply with no visible text', async () => {
  jest.mocked(speakText).mockClear()
  const answer: Message = { ...message, status: 'done', content: '<think>hidden-only</think> \n ' }
  const view = await render(<ActiveMessageFixture answer={answer} />)
  expect(view.queryByRole('button', { name: 'messageBubble.speak' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  expect(view.queryByRole('menuitem', { name: 'messageBubble.speak' })).toBeNull()
  const more = view.queryByRole('menuitem', { name: 'messageBubble.moreActions' })
  if (more) {
    await fireEvent.press(more)
    expect(view.queryByRole('menuitem', { name: 'messageBubble.speak' })).toBeNull()
  }
  expect(speakText).not.toHaveBeenCalled()
})

it('opens the recorded response details from message actions without showing usage in the answer', async () => {
  const push = jest.spyOn(router, 'push').mockImplementation(() => undefined)
  try {
    const answer: Message = { ...message, content: 'The saved answer.', status: 'done', usageExecution: {
      schema: 'islemind.message-usage-reference.v1', responseExecutionId: 'response-exact', requestIds: ['request-exact'],
    } }
    const view = await render(<MessageBubble {...props} message={answer} />)
    expect(view.queryByText('usage.receiptDetails')).toBeNull()
    expect(push).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    await fireEvent.press(view.getByRole('menuitem', { name: 'usage.receiptDetails' }))
    expect(push).toHaveBeenCalledWith({ pathname: '/request/[id]', params: {
      id: 'response-exact', kind: 'response', conversationId: 'chat', messageId: answer.id, returnTo: 'chat',
    } })
    await view.rerender(<MessageBubble {...props} message={{ ...answer, usageExecution: { ...answer.usageExecution!, requestIds: ['same', 'same'] } }} />)
    expect(view.queryByRole('button', { name: 'messageBubble.actions' })).toBeNull()
    expect(push).toHaveBeenCalledTimes(1)
  } finally { push.mockRestore() }
})

it.each(['message menu', 'direct link', 'original message'] as const)('preserves response and message IDs with literal escapes via %s', async entry => {
  const conversationId = 'chat%2Fpart', messageId = 'answer%2Fpart', receipt = 'receipt%2Fpart'
  const answer: Message = { ...message, id: messageId, status: 'done', content: 'The recorded answer.', usageExecution: {
    schema: 'islemind.message-usage-reference.v1', responseExecutionId: receipt, requestIds: ['requested'],
  } }
  mockUsageDetail.mockImplementation(async reference => {
    if (reference.kind !== 'response' || ![receipt, 'receipt/part'].includes(reference.id)) return undefined
    const selected = reference.id === receipt
    const attempts: UsageRecord[] = [{
      schema: 'islemind.usage-record.v1', id: 'attempt-1', attemptIdentity: 'attempt-1', occurredAt: 100, completedAt: 200,
      providerId: 'synthetic-connection', providerName: 'Synthetic connection', upstreamModel: 'Synthetic upstream',
      requestedModel: selected ? 'Selected receipt model' : 'Other receipt model',
      operationSource: 'chat', dataSource: 'live-provider', measurementSource: 'unavailable', status: 'success',
      durationMs: 100, attempt: 0, attemptReason: 'initial', tokens: {}, costProvenance: 'unavailable',
      conversationId: selected ? conversationId : 'chat/part', execution: { schema: 'islemind.request-execution.v1',
        logicalRequestId: 'requested', responseExecutionId: reference.id, requestStartedAt: 100, messageId: selected ? messageId : 'answer/part' },
    }]
    return { reference, attempts, requests: projectUsageRequests(attempts), summary: summarizeUsageRecords(attempts), truncated: false }
  })
  const fromMenu = entry === 'message menu'
  const resolveSegment = (id: string) => encodeURIComponent(encodeURIComponent(id))
  const query = new URLSearchParams({ kind: 'response', conversationId: encodeURIComponent(conversationId), messageId: encodeURIComponent(messageId), returnTo: 'chat' })
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'chat/[id]': () => {
      const { id, messageId } = useLocalSearchParams<{ id: string; messageId: string }>()
      return <>
        <Text testID="usage-return-chat">{JSON.stringify({ id, messageId })}</Text>
        {fromMenu ? <ActiveMessageFixture answer={answer} conversationId={id} /> : null}
      </>
    },
    'request/[id]': RequestDetailRoute,
  }, { initialUrl: fromMenu ? `/chat/${resolveSegment(conversationId)}?messageId=${resolveSegment(messageId)}` : `/request/${resolveSegment(receipt)}?${query}` })
  if (fromMenu) {
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    if (!view.queryByRole('menuitem', { name: 'usage.receiptDetails' })) {
      await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
    }
    await fireEvent.press(view.getByRole('menuitem', { name: 'usage.receiptDetails' }))
  } else {
    expect(router.canGoBack()).toBe(false)
  }
  const details = await view.findByTestId('usage-execution-detail')
  expect(details).toHaveTextContent(/Selected receipt model/)
  expect(mockUsageDetail.mock.calls).toEqual([[{ kind: 'response', id: receipt }]])
  const action = entry === 'original message' ? 'usage.openOriginalMessage' : 'common.back'
  await fireEvent.press(view.getByRole('button', { name: action }))
  expect(await view.findByTestId('usage-return-chat')).toHaveTextContent(JSON.stringify({ id: conversationId, messageId }))
})

it.each([
  'usage list', 'connection recent usage', 'detail direct link', 'detail to conversation usage', 'detail to context settings',
  'detail to connection', 'detail to connection usage', 'detail direct link back to connection usage',
] as const)('preserves migrated receipt and filter identities via %s', async entry => {
  const providerId = 'connection%2Fpart', modelId = 'model%2Fpart', conversationId = 'chat%2Fpart'
  const oldId = `legacy-message:${conversationId}:answer`
  const legacyRow: UsageRecord = {
    schema: 'islemind.usage-record.v1', id: oldId, occurredAt: 100, completedAt: 200,
    providerId, providerName: 'Synthetic legacy connection', requestedModel: modelId, upstreamModel: modelId,
    operationSource: 'chat', dataSource: 'legacy-message', measurementSource: 'unavailable', status: 'success',
    durationMs: 100, attempt: 0, attemptReason: 'initial', tokens: {}, costProvenance: 'unavailable', conversationId,
  }
  const wrongId = 'legacy-message:chat/part:answer'
  const wrongRow: UsageRecord = { ...legacyRow, id: wrongId, providerId: 'connection/part', requestedModel: 'Other record model', conversationId: 'chat/part' }
  mockUsageDetail.mockImplementation(async reference => {
    const row = [legacyRow, wrongRow].find(value => reference.kind === 'attempt' && value.id === reference.id)
    if (!row) return undefined
    return { reference, attempts: [row], requests: projectUsageRequests([row]), summary: summarizeUsageRecords([row]), truncated: false }
  })
  const rows = [legacyRow, wrongRow]
  mockUsageStatistics.mockResolvedValue({ summary: summarizeUsageRecords(rows), trends: [], providers: [], models: [], conversations: [],
    records: { records: rows, hasMore: false, total: 101 }, requests: { requests: projectUsageRequests(rows), hasMore: false, total: 101 } })
  const filters = new URLSearchParams({ providerId: encodeURIComponent(providerId), modelId: encodeURIComponent(modelId),
    conversationId: encodeURIComponent(conversationId), range: 'all', endAt: '2000', offset: '100', view: 'requests' })
  const recent = entry === 'connection recent usage'
  const directLink = entry !== 'usage list' && !recent
  const returnTo = entry === 'detail direct link back to connection usage' ? 'provider' : 'usage'
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'settings/context': ContextSettingsRoute,
    'settings/usage': UsageStatisticsRoute,
    'settings/providers': recent ? () => <ProviderLocalUsage providerId={providerId} active /> : ProviderSettingsRoute,
    'request/[id]': RequestDetailRoute,
  }, { initialUrl: directLink ? `/request/${encodeURIComponent(encodeURIComponent(oldId))}?kind=attempt&returnTo=${returnTo}&${filters}`
    : recent ? '/settings/providers' : `/settings/usage?${filters}` })
  if (!directLink) {
    const row = await view.findByTestId(recent ? `provider-recent-request-${oldId}` : `usage-request-attempt:${oldId}`)
    await fireEvent.press(row)
  }
  const page = await view.findByTestId('usage-execution-detail')
  expect(page).toHaveTextContent(/model%2Fpart/)
  expect(page).not.toHaveTextContent(/Other record model/)
  expect(mockUsageDetail.mock.calls).toEqual([[{ kind: 'attempt', id: oldId }]])
  if (recent) return
  const action = entry === 'detail to conversation usage' ? 'usage.conversationUsage' : entry === 'detail to context settings' ? 'usage.contextSettings'
    : entry === 'detail to connection' ? 'usage.openConnection' : entry === 'detail to connection usage' ? 'usage.connectionUsage' : undefined
  if (action) {
    await fireEvent.press(view.getByTestId(`usage-request-details-attempt-${oldId}`))
    await fireEvent.press(view.getByRole('button', { name: action }))
    if (entry === 'detail to context settings') {
      expect(await view.findByTestId('conversation-context-identity')).toHaveTextContent(/^chat%2Fpart$/)
    } else if (entry === 'detail to connection') {
      expect(await view.findByTestId('provider-open-intent')).toHaveTextContent(JSON.stringify({ id: providerId, tab: 'connection' }))
    } else {
      await view.findByTestId(`usage-request-attempt:${oldId}`)
      expect(mockUsageStatistics).toHaveBeenLastCalledWith(expect.objectContaining({
        filter: expect.objectContaining(entry === 'detail to conversation usage' ? { conversationIds: [conversationId] } : { providerIds: [providerId] }),
      }))
    }
    return
  }
  await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
  if (returnTo === 'provider') {
    expect(await view.findByTestId('provider-open-intent')).toHaveTextContent(JSON.stringify({ id: providerId, tab: 'usage' }))
    return
  }
  await view.findByTestId(`usage-request-attempt:${oldId}`)
  expect(mockUsageStatistics).toHaveBeenLastCalledWith({
    filter: { providerIds: [providerId], models: [modelId], conversationIds: [conversationId], endAt: 2000, includeEstimated: false }, limit: 100, offset: 100,
  })
})

function localUsageSnapshot(providerId: string, requestId?: string): UsageStatisticsSnapshot {
  const records: UsageRecord[] = requestId ? [{
    schema: 'islemind.usage-record.v1', id: requestId, occurredAt: 100, completedAt: 200,
    providerId, providerName: 'Synthetic local connection', requestedModel: requestId, upstreamModel: requestId,
    operationSource: 'chat', dataSource: 'legacy-message', measurementSource: 'unavailable', status: 'success',
    durationMs: 100, attempt: 0, attemptReason: 'initial', tokens: {}, costProvenance: 'unavailable',
  }] : []
  const requests = projectUsageRequests(records)
  return { summary: summarizeUsageRecords(records), trends: [], providers: [], models: [], conversations: [],
    records: { records, hasMore: false, total: records.length }, requests: { requests, hasMore: false, total: requests.length } }
}

it('explains a failed local usage read and retries the same connection until saved usage is available', async () => {
  const providerId = 'connection%2Fpart'
  const rawError = 'synthetic local usage read failure'
  const emptySnapshot = { summary: summarizeUsageRecords([]), trends: [], providers: [], models: [], conversations: [],
    records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 } }
  mockUsageStatistics.mockRejectedValueOnce(new Error(rawError)).mockRejectedValueOnce(new Error(rawError))
    .mockResolvedValueOnce(emptySnapshot)
  const view = await renderRouter({ index: () => <ProviderLocalUsage providerId={providerId} active /> })
  for (let attempt = 1; attempt <= 2; attempt++) {
    const retry = await view.findByRole('button', { name: 'common.retry' })
    await waitFor(() => expect(mockUsageStatistics).toHaveBeenCalledTimes(attempt))
    expect(view.getByRole('alert')).toHaveTextContent('usage.loadFailed')
    expect(view.queryByText(rawError)).toBeNull()
    expect(view.queryByText('usage.emptyTitle')).toBeNull()
    expect(mockUsageStatistics).toHaveBeenLastCalledWith(expect.objectContaining({
      filter: expect.objectContaining({ providerIds: [providerId], includeEstimated: true }), limit: 5,
    }))
    await fireEvent.press(retry)
  }
  await view.findByText('usage.emptyTitle')
  expect(mockUsageStatistics).toHaveBeenCalledTimes(3)
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
  expect(view.getByRole('button', { name: 'usage.viewConnectionUsage' })).toBeTruthy()
})

it('preserves the connection ID when opening full usage from the local usage panel', async () => {
  const providerId = 'connection%2Fpart'
  mockUsageStatistics.mockResolvedValue({ summary: summarizeUsageRecords([]), trends: [], providers: [], models: [], conversations: [],
    records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 } })
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'settings/providers': () => <ProviderLocalUsage providerId={providerId} active />,
    'settings/usage': UsageStatisticsRoute,
  }, { initialUrl: '/settings/providers' })
  await view.findByText('usage.emptyTitle')
  await fireEvent.press(view.getByRole('button', { name: 'usage.viewConnectionUsage' }))
  await view.findByTestId('usage-filters-toggle')
  expect(mockUsageStatistics).toHaveBeenLastCalledWith(expect.objectContaining({
    filter: expect.objectContaining({ providerIds: [providerId] }), limit: 100, offset: 0,
  }))
})

it('reloads local connection usage after returning from full usage', async () => {
  const providerId = 'connection%2Fpart'
  mockUsageStatistics.mockResolvedValueOnce(localUsageSnapshot(providerId, 'previous-local-request'))
    .mockResolvedValue(localUsageSnapshot(providerId))
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'settings/providers': () => <ProviderLocalUsage providerId={providerId} active />,
    'settings/usage': UsageStatisticsRoute,
  }, { initialUrl: '/settings/providers' })
  await view.findByTestId('provider-recent-request-previous-local-request')
  await fireEvent.press(view.getByRole('button', { name: 'usage.viewConnectionUsage' }))
  await view.findByTestId('usage-filters-toggle')
  await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
  await view.findByTestId('provider-local-usage')
  expect(await view.findByText('usage.emptyTitle')).toBeTruthy()
  expect(view.queryByTestId('provider-recent-request-previous-local-request')).toBeNull()
  expect(mockUsageStatistics.mock.calls.filter(([request]) => request.limit === 5)).toHaveLength(2)
  expect(mockUsageStatistics).toHaveBeenLastCalledWith(expect.objectContaining({
    filter: expect.objectContaining({ providerIds: [providerId], includeEstimated: true }), limit: 5,
  }))
})

it.each(['success', 'failure'] as const)('ignores the previous local usage read ending in %s after returning', async outcome => {
  const providerId = 'connection%2Fpart'
  let resolvePrevious!: (snapshot: UsageStatisticsSnapshot) => void
  let rejectPrevious!: (error: Error) => void
  let resolveCurrent!: (snapshot: UsageStatisticsSnapshot) => void
  const previous = new Promise<UsageStatisticsSnapshot>((resolve, reject) => { resolvePrevious = resolve; rejectPrevious = reject })
  const current = new Promise<UsageStatisticsSnapshot>(resolve => { resolveCurrent = resolve })
  let localReads = 0
  mockUsageStatistics.mockImplementation(request => request.limit === 5
    ? (++localReads === 1 ? previous : current) : Promise.resolve(localUsageSnapshot(providerId)))
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'settings/providers': () => <ProviderLocalUsage providerId={providerId} active />,
    'settings/usage': UsageStatisticsRoute,
  }, { initialUrl: '/settings/providers' })
  await waitFor(() => expect(localReads).toBe(1))
  await fireEvent.press(view.getByRole('button', { name: 'usage.viewConnectionUsage' }))
  await view.findByTestId('usage-filters-toggle')
  await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
  await waitFor(() => expect(localReads).toBe(2))
  await act(() => resolveCurrent(localUsageSnapshot(providerId, 'current-local-request')))
  await view.findByTestId('provider-recent-request-current-local-request')
  await act(() => outcome === 'success'
    ? resolvePrevious(localUsageSnapshot(providerId, 'previous-local-request')) : rejectPrevious(new Error('Synthetic previous local read failure')))
  expect(view.getByTestId('provider-recent-request-current-local-request')).toBeTruthy()
  expect(view.queryByTestId('provider-recent-request-previous-local-request')).toBeNull()
  expect(view.queryByRole('alert')).toBeNull()
})

it.each(['success', 'failure'] as const)('ignores a local usage read ending in %s after switching connections', async outcome => {
  const providerId = 'connection%2Fpart', nextProviderId = 'connection/part'
  let resolvePrevious!: (snapshot: UsageStatisticsSnapshot) => void
  let rejectPrevious!: (error: Error) => void
  mockUsageStatistics.mockReturnValueOnce(new Promise<UsageStatisticsSnapshot>((resolve, reject) => { resolvePrevious = resolve; rejectPrevious = reject }))
    .mockResolvedValueOnce(localUsageSnapshot(nextProviderId, 'current-local-request'))
  const view = await renderRouter({ index: function ConnectionUsage() {
    const [selectedId, selectId] = useState(providerId)
    return <>
      <Text accessibilityRole="button" onPress={() => selectId(nextProviderId)}>Switch connection</Text>
      <ProviderLocalUsage providerId={selectedId} active />
    </>
  } })
  await waitFor(() => expect(mockUsageStatistics).toHaveBeenCalledTimes(1))
  await fireEvent.press(view.getByRole('button', { name: 'Switch connection' }))
  await view.findByTestId('provider-recent-request-current-local-request')
  await act(() => outcome === 'success'
    ? resolvePrevious(localUsageSnapshot(providerId, 'previous-local-request')) : rejectPrevious(new Error('Synthetic previous connection read failure')))
  expect(view.getByTestId('provider-recent-request-current-local-request')).toBeTruthy()
  expect(view.queryByTestId('provider-recent-request-previous-local-request')).toBeNull()
  expect(view.queryByRole('alert')).toBeNull()
  expect(mockUsageStatistics).toHaveBeenCalledTimes(2)
  expect(mockUsageStatistics).toHaveBeenLastCalledWith(expect.objectContaining({
    filter: expect.objectContaining({ providerIds: [nextProviderId], includeEstimated: true }), limit: 5,
  }))
})

it.each(['scoped usage', 'chat context capacity'] as const)('passes the original conversation ID to context settings from %s', async entry => {
  const conversationId = 'chat%2Fpart'
  const fromUsage = entry === 'scoped usage'
  const onClose = jest.fn()
  mockUsageStatistics.mockResolvedValue({ summary: summarizeUsageRecords([]), trends: [], providers: [], models: [], conversations: [],
    records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 } })
  const query = new URLSearchParams({ conversationId: encodeURIComponent(conversationId), view: 'requests' })
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'chat/[id]': () => <ContextCapacitySheet visible conversationId={conversationId} onClose={onClose} />,
    'settings/context': ContextSettingsRoute,
    'settings/usage': UsageStatisticsRoute,
  }, { initialUrl: fromUsage ? `/settings/usage?${query}` : '/chat/fixture' })
  await fireEvent.press(await view.findByRole('button', { name: 'usage.contextSettings' }))
  expect(await view.findByTestId('conversation-context-identity')).toHaveTextContent(/^chat%2Fpart$/)
  expect(onClose).toHaveBeenCalledTimes(fromUsage ? 0 : 1)
})

it('creates the draft from the exact chat answer when both source IDs contain literal percent escapes', async () => {
  const conversationId = 'chat%2Fpart'
  const answer: Message = { ...message, id: 'answer%2Fpart', status: 'done', content: 'The selected answer.' }
  mockChatState.conversations = [
    { id: conversationId, title: 'Selected conversation', messages: [answer] },
    { id: 'chat/part', title: 'Other conversation', messages: [{ ...answer, id: 'answer/part', content: 'A different answer.' }] },
  ]
  const repository: DocumentRepository = {
    get: async () => { throw new Error('Unexpected document lookup') },
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
    remove: async () => { throw new Error('Unexpected delete') },
    list: async () => [], loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
  }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'chat/[id]': () => <ActiveMessageFixture answer={answer} conversationId={conversationId} />,
    'documents/edit': () => {
      const { draft } = useDocumentEditorController(repository)
      return draft ? <>
        <TextInput testID="imported-answer-body" value={draft.body} />
        <Text testID="imported-answer-origin">{draft.origin?.conversationId}:{draft.origin?.messageId}</Text>
      </> : null
    },
  }, { initialUrl: '/chat/fixture' })
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  if (!view.queryByRole('menuitem', { name: 'documents.createFromAnswer' })) {
    await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
  }
  await fireEvent.press(view.getByRole('menuitem', { name: 'documents.createFromAnswer' }))
  expect(await view.findByTestId('imported-answer-body')).toHaveProp('value', answer.content)
  expect(view.getByTestId('imported-answer-origin')).toHaveTextContent(`${conversationId}:${answer.id}`)
})

it.each(['message menu', 'direct link'] as const)('keeps the exact answer when opening a report from the %s and closing it', async entry => {
  mockReportConfiguration = { endpoint: 'https://fixture.invalid/report', operator: 'Synthetic recipient', privacyPolicyUrl: 'https://fixture.invalid/privacy' }
  const conversationId = 'chat%2Fpart'
  const answer: Message = { ...message, id: 'answer%2Fpart', status: 'done', content: 'Fallback answer',
    responseText: '<think>Hidden synthetic text</think>The selected report excerpt.' }
  mockChatState.conversations = [
    { id: conversationId, title: 'Selected conversation', messages: [answer] },
    { id: 'chat/part', title: 'Other conversation', messages: [{ ...answer, id: 'answer/part', responseText: 'A different report excerpt.' }] },
  ]
  const fromMenu = entry === 'message menu'
  const query = new URLSearchParams(Object.entries({ conversationId, messageId: answer.id }).map(([name, value]) => [name, encodeURIComponent(value)]))
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'chat/[id]': () => {
      const { id, messageId } = useLocalSearchParams<{ id: string; messageId: string }>()
      return <>
        <Text testID="report-return-chat">{JSON.stringify({ id, messageId })}</Text>
        {fromMenu ? <ActiveMessageFixture answer={answer} conversationId={id} /> : null}
      </>
    },
    report: ReportRoute,
  }, { initialUrl: fromMenu ? `/chat/${encodeURIComponent(encodeURIComponent(conversationId))}` : `/report?${query}` })
  if (fromMenu) {
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    if (!view.queryByRole('menuitem', { name: 'contentReport.title' })) {
      await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
    }
    await fireEvent.press(view.getByRole('menuitem', { name: 'contentReport.title' }))
  } else {
    expect(router.canGoBack()).toBe(false)
  }
  expect(await view.findByLabelText('contentReport.excerpt')).toHaveProp('value', 'The selected report excerpt.')
  await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
  expect(await view.findByTestId('report-return-chat')).toHaveTextContent(JSON.stringify({ id: conversationId, messageId: fromMenu ? undefined : answer.id }))
  expect(mockReporting.prepare).not.toHaveBeenCalled()
  expect(mockReporting.submit).not.toHaveBeenCalled()
})

it('locks a pending copy and retains its eventual receipt through every appearance', async () => {
  let complete!: (value: boolean) => void
  const onCopy = jest.fn(() => new Promise<boolean>(resolve => { complete = resolve }))
  const answer = { ...message, status: 'done' as const, content: 'A completed answer.' }
  const tree = () => <MessageBubble {...props} message={answer} onCopy={onCopy} />
  const view = await render(tree())
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  for (const family of CANONICAL_THEME_IDS) for (const mode of ['dark', 'light'] as const) {
    mockFamily = family; mockMode = mode
    await view.rerender(tree())
    expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
  }
  expect(onCopy).toHaveBeenCalledTimes(1)
  await act(() => complete(true))
  expect(view.getByRole('button', { name: 'common.copied' })).toBeEnabled()
  expect(view.queryByText('common.copied')).toBeNull()
})

it('disables every message copy entry while another Web entry owns the clipboard', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  let finish!: (value: boolean) => void
  jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const onCopy = jest.fn().mockResolvedValue(true)
  const onCopyProcessTrace = jest.fn().mockResolvedValue(true)
  const onCopyWorkArtifact = jest.fn().mockResolvedValue(true)
  const answer: Message = { ...message, status: 'done', content: '## Summary\n- Ready.\n## Action items\n- Owner: Alex; Next: Review the draft.' }
  jest.mocked(collectVisibleProcessTraces).mockReturnValue([{ id: 'source', type: 'retrieval', title: 'Sources', content: 'A saved source.', status: 'done', startedAt: 1 }])
  let first: Promise<boolean> = Promise.resolve(false)
  try {
    const view = await render(<MessageBubble {...props} message={answer} onCopy={onCopy}
      onCopyProcessTrace={onCopyProcessTrace} onCopyWorkArtifact={onCopyWorkArtifact} />)
    // Capture callbacks before busy state so Pressable cannot hide a missing handler guard.
    const copy = copyPressHandler(view, 'common.copy')
    const copyArtifact = copyPressHandler(view, 'messageBubble.copyWorkArtifact')
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.moreActions' }))
    const copyTrace = copyPressHandler(view, 'messageBubble.copyProcessTrace')
    await act(() => { first = writeClipboardText('Another clipboard entry') })
    for (const name of ['common.copy', 'messageBubble.copyProcessTrace', 'messageBubble.copyWorkArtifact']) {
      for (const button of view.getAllByRole('button', { name })) expect(button).toBeDisabled()
    }
    await act(() => { copy(); copyArtifact(); copyTrace() })
    expect(onCopy).not.toHaveBeenCalled()
    expect(onCopyProcessTrace).not.toHaveBeenCalled()
    expect(onCopyWorkArtifact).not.toHaveBeenCalled()
    expect(view.queryByText('chat.clipboardUnavailable')).toBeNull()
    await act(async () => { finish(true); await first })
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(onCopy).toHaveBeenCalledWith(answer)
    expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  } finally {
    finish(true)
    await act(() => first)
    platform.restore()
  }
})

it.each(['content', 'message', 'unmount'] as const)('keeps a Web write occupied across %s changes until settlement', async change => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  let finish!: (value: boolean) => void
  jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue(true)
  const onCopy = jest.fn((item: Message) => writeClipboardText(item.content))
  const answer: Message = { ...message, status: 'done', content: 'Before the change.' }
  const next = { ...answer, id: change === 'message' ? 'next-answer' : answer.id, content: 'After the change.' }
  let view = await render(<MessageBubble {...props} message={answer} onCopy={onCopy} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    if (change === 'unmount') {
      await view.unmount()
      view = await render(<MessageBubble {...props} message={next} onCopy={onCopy} />)
    } else await view.rerender(<MessageBubble {...props} message={next} onCopy={onCopy} />)
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(onCopy).toHaveBeenCalledTimes(1)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    await act(() => finish(true))
    expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
    expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
    expect(view.queryByText('chat.clipboardUnavailable')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('After the change.')
    expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  } finally {
    await act(() => finish(true))
    platform.restore()
  }
})

it.each([
  ['assistant', 'done'], ['assistant', 'error'], ['assistant', 'cancelled'], ['user', 'done'],
] as const)('opens message actions from an accessible button for %s / %s', async (role, status) => {
  const onQuote = jest.fn()
  const answer = { ...message, role, status, content: 'Synthetic answer for actions' }
  const view = await render(<MessageBubble {...props} message={answer} onQuote={onQuote} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  expect(view.getByTestId('message-action-sheet').props.accessibilityRole).toBe('menu')
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.quote' }))
  expect(onQuote).toHaveBeenCalledWith(answer)
  expect(view.queryByTestId('message-action-sheet')).toBeNull()
})

it('exposes web message actions as buttons in a named modal', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const onQuote = jest.fn()
    const onDelete = jest.fn()
    const answer = { ...message, status: 'done' as const, content: 'Saved synthetic reply.' }
    const view = await render(<MessageBubble {...props} message={answer} onQuote={onQuote} onDelete={onDelete} />)
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
    const dialog = view.getByRole('dialog', { name: 'messageBubble.actions' })
    expect(view.queryByRole('menu')).toBeNull()
    expect(view.getByRole('button', { name: 'messageBubble.quote' })).toBeTruthy()

    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.moreActions' }))
    expect(view.getByRole('button', { name: 'common.delete' })).toBeTruthy()
    await fireEvent(dialog, 'requestClose')
    expect(view.queryByRole('dialog')).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()
    expect(onDelete).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})

it('does not expose message action buttons during streaming or multi-selection', async () => {
  const answer = { ...message, status: 'streaming' as const, content: 'Partial answer' }
  const view = await render(<MessageBubble {...props} message={answer} onQuote={jest.fn()} />)
  expect(view.queryByRole('button', { name: 'messageBubble.actions' })).toBeNull()
  await view.rerender(<MessageBubble {...props} message={{ ...answer, status: 'done' }} multiSelectActive onQuote={jest.fn()} />)
  expect(view.queryByRole('button', { name: 'messageBubble.actions' })).toBeNull()
})

it('renders complete partial output and separate authentication guidance after an HTTP failure', async () => {
  const content = 'A partial provider answer'.repeat(40)
  const view = await render(<MessageBubble {...props} message={{ ...message, status: 'error', content,
    errorCode: 'bad_auth', errorHasPartialResponse: true }} />)
  expect(view.getByText(content)).toBeTruthy()
})

it('labels unconfigured reporting before opening the unavailable page', async () => {
  const onReport = jest.fn()
  const answer = { ...message, status: 'done' as const, content: 'Synthetic answer' }
  const view = await render(<MessageBubble {...props} message={answer} onReport={onReport} reportingAvailable={false} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  const more = view.queryByTestId('message-action-menu-item-minimal-more')
  if (more) await fireEvent.press(more)
  await fireEvent.press(view.getByRole('menuitem', { name: 'contentReport.unavailableAction' }))
  expect(onReport).toHaveBeenCalledWith(answer)
})

it.each(['false', 'reject'] as const)('shows a local copy failure for %s and keeps the answer available for retry', async outcome => {
  const onCopy = outcome === 'false' ? jest.fn().mockResolvedValueOnce(false) : jest.fn().mockRejectedValueOnce(new Error('Clipboard unavailable'))
  onCopy.mockResolvedValueOnce(true)
  const answer = { ...message, status: 'done' as const, content: 'Keep this answer.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={onCopy} />)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(view.getByText('chat.clipboardUnavailable')).toBeTruthy()
  expect(view.getByText(answer.content)).toBeTruthy()
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  expect(view.queryByText('chat.clipboardUnavailable')).toBeNull()
})

it('cannot mark a changed answer copied when an older clipboard operation finishes', async () => {
  let complete!: (value: boolean) => void
  const onCopy = jest.fn(() => new Promise<boolean>(resolve => { complete = resolve }))
  const answer = { ...message, status: 'done' as const, content: 'First version.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={onCopy} />)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  await view.rerender(<MessageBubble {...props} message={{ ...answer, content: 'Updated version.' }} onCopy={onCopy} />)
  await act(() => complete(true))
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(view.getByText('Updated version.')).toBeTruthy()
  expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
})

it.each(['content', 'responseText', 'message', 'conversation'] as const)('rejects a retained copy handler after the %s changes', async change => {
  const onCopy = jest.fn().mockResolvedValue(true)
  const answer: Message = { ...message, status: 'done', content: 'First version.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={onCopy} />)
  const copy = copyPressHandler(view, 'common.copy')
  const next: Message = {
    ...answer,
    ...(change === 'content' ? { content: 'Updated version.' } : {}),
    ...(change === 'responseText' ? { responseText: 'Updated response.' } : {}),
    ...(change === 'message' ? { id: 'another-answer' } : {}),
  }
  await view.rerender(<MessageBubble {...props} conversationId={change === 'conversation' ? 'another-chat' : props.conversationId}
    message={next} onCopy={onCopy} />)

  await act(() => { copy() })
  expect(onCopy).not.toHaveBeenCalled()
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(view.queryByText('chat.clipboardUnavailable')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(onCopy).toHaveBeenCalledTimes(1)
  expect(onCopy).toHaveBeenCalledWith(next)
  expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy()
})

it('rejects a retained process-trace copy handler after the trace changes', async () => {
  const onCopyProcessTrace = jest.fn().mockResolvedValue(true)
  const trace = { id: 'source', type: 'retrieval' as const, title: 'Sources', content: 'A saved source.', status: 'done' as const, startedAt: 1 }
  jest.mocked(collectVisibleProcessTraces).mockImplementation(item => item.retrievalTrace ?? [])
  const answer: Message = { ...message, status: 'done', content: 'Answer.', retrievalTrace: [trace] }
  const view = await render(<MessageBubble {...props} message={answer} onCopyProcessTrace={onCopyProcessTrace} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  const copy = copyPressHandler(view, 'messageBubble.copyProcessTrace', 'menuitem')
  const next: Message = { ...answer, retrievalTrace: [{ ...trace, content: 'Updated saved source.' }] }
  await view.rerender(<MessageBubble {...props} message={next} onCopyProcessTrace={onCopyProcessTrace} />)

  await act(() => { copy() })
  expect(onCopyProcessTrace).not.toHaveBeenCalled()
  expect(view.queryByRole('menuitem', { name: 'common.copied' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.copyProcessTrace' }))
  expect(onCopyProcessTrace).toHaveBeenCalledTimes(1)
  expect(onCopyProcessTrace).toHaveBeenCalledWith(next)
})

it('rejects a retained work-artifact copy handler after its content changes', async () => {
  const onCopyWorkArtifact = jest.fn().mockResolvedValue(true)
  const answer: Message = { ...message, status: 'done', content: '## Summary\n- Ready.\n## Action items\n- Owner: Alex; Next: Review the draft.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopyWorkArtifact={onCopyWorkArtifact} />)
  const copy = copyPressHandler(view, 'messageBubble.copyWorkArtifact')
  const next = { ...answer, content: answer.content.replace('Review the draft.', 'Review the updated draft.') }
  await view.rerender(<MessageBubble {...props} message={next} onCopyWorkArtifact={onCopyWorkArtifact} />)

  await act(() => { copy() })
  expect(onCopyWorkArtifact).not.toHaveBeenCalled()
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.copyWorkArtifact' }))
  expect(onCopyWorkArtifact).toHaveBeenCalledTimes(1)
  expect(onCopyWorkArtifact).toHaveBeenCalledWith(next)
})

it('keeps a retained copy handler usable through an appearance change', async () => {
  const onCopy = jest.fn().mockResolvedValue(true)
  const answer: Message = { ...message, status: 'done', content: 'Same answer.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={onCopy} />)
  const copy = copyPressHandler(view, 'common.copy')
  mockFamily = 'material'; mockMode = 'dark'
  await view.rerender(<MessageBubble {...props} index={1} message={answer} onCopy={onCopy} />)

  await act(() => { copy() })
  expect(onCopy).toHaveBeenCalledTimes(1)
  expect(onCopy).toHaveBeenCalledWith(answer)
  expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy()
})

it('rejects a retained copy handler after unmount', async () => {
  const onCopy = jest.fn().mockResolvedValue(true)
  const view = await render(<MessageBubble {...props} message={{ ...message, status: 'done', content: 'Answer.' }} onCopy={onCopy} />)
  const copy = copyPressHandler(view, 'common.copy')
  await view.unmount()
  await act(() => { copy() })
  expect(onCopy).not.toHaveBeenCalled()
})

it('does not fabricate success or failure for a legacy void copy handler', async () => {
  const onCopy = jest.fn()
  const view = await render(<MessageBubble {...props} message={{ ...message, status: 'done', content: 'Answer.' }} onCopy={onCopy} />)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(onCopy).toHaveBeenCalledTimes(1)
  expect(view.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(view.queryByText('chat.clipboardUnavailable')).toBeNull()
})

it('updates the work-artifact copy control only after its verified result', async () => {
  const onCopyWorkArtifact = jest.fn().mockResolvedValue(true)
  const answer = { ...message, status: 'done' as const, content: '## Summary\n- Ready.\n## Action items\n- Owner: Alex; Next: Review the draft.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopyWorkArtifact={onCopyWorkArtifact} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.copyWorkArtifact' }))
  expect(onCopyWorkArtifact).toHaveBeenCalledWith(answer)
  expect(view.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  expect(view.queryByText('messageBubble.copyWorkArtifactCopied')).toBeNull()
})

it('omits work-artifact commands from the ordinary reply menu', async () => {
  const answer: Message = { ...message, status: 'done', content: 'A plain reply.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={jest.fn()}
    onCopyWorkArtifact={jest.fn()} onContinueWorkArtifact={jest.fn()} />)

  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))

  expect(view.getByRole('menuitem', { name: 'common.copy' })).toBeTruthy()
  expect(view.queryByRole('menuitem', { name: 'messageBubble.copyWorkArtifact' })).toBeNull()
  expect(view.queryByRole('menuitem', { name: 'messageBubble.continueWorkArtifact' })).toBeNull()
  const more = view.queryByRole('menuitem', { name: 'messageBubble.moreActions' })
  if (more) await fireEvent.press(more)
  expect(view.queryByRole('menuitem', { name: 'messageBubble.copyWorkArtifact' })).toBeNull()
  expect(view.queryByRole('menuitem', { name: 'messageBubble.continueWorkArtifact' })).toBeNull()
})

it('keeps copy available for an incomplete artifact without promising continuation', async () => {
  const answer: Message = { ...message, status: 'done', content: '## Summary\n- Ready.\n## Action items\n- Owner: Alex; Next: Review the draft.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={jest.fn()}
    onCopyWorkArtifact={jest.fn()} onContinueWorkArtifact={jest.fn()} />)

  expect(view.getByRole('button', { name: 'messageBubble.copyWorkArtifact' })).toBeTruthy()
  expect(view.queryByRole('button', { name: 'messageBubble.continueWorkArtifact' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  expect(view.queryByRole('menuitem', { name: 'messageBubble.continueWorkArtifact' })).toBeNull()
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
  expect(view.getByRole('menuitem', { name: 'messageBubble.copyWorkArtifact' })).toBeTruthy()
  expect(view.queryByRole('menuitem', { name: 'messageBubble.continueWorkArtifact' })).toBeNull()
})

it('opens the draft for a complete artifact from its quick action', async () => {
  const onContinueWorkArtifact = jest.fn()
  const answer: Message = { ...message, status: 'done', content: [
    '## Summary\n- Review draft.', '## Action items\n- Owner: Alex; Next: Review the draft.',
    '## Decisions\n- Keep the pilot private.', '## Risks\n- Schedule could slip.',
    '## Open questions\n- Confirm the date.', '## Evidence\n- Saved review notes.',
  ].join('\n') }
  const view = await render(<MessageBubble {...props} message={answer} onContinueWorkArtifact={onContinueWorkArtifact} />)

  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.continueWorkArtifact' }))

  expect(onContinueWorkArtifact).toHaveBeenCalledTimes(1)
  expect(onContinueWorkArtifact).toHaveBeenCalledWith(answer)
})

it('keeps the workflow continuation for a completed artifact receipt without a visible artifact', async () => {
  jest.mocked(getWorkflowContinuationActionFromMessage).mockReturnValueOnce({ reason: 'work-artifact-follow-up' })
  const onContinueAgentWorkflow = jest.fn()
  const answer: Message = { ...message, status: 'done', content: 'A plain reply.' }
  const view = await render(<MessageBubble {...props} message={answer} onCopy={jest.fn()}
    onCopyWorkArtifact={jest.fn()} onContinueAgentWorkflow={onContinueAgentWorkflow} />)

  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.continueAgentWorkflow' }))

  expect(onContinueAgentWorkflow).toHaveBeenCalledWith(answer)
})

it.each(['', 'Partial reply'])('offers an explicit retry after cancellation with content %j', async content => {
  const onRetry = jest.fn()
  const cancelled = { ...message, content }
  const view = await render(<MessageBubble {...props} message={cancelled} onRetry={onRetry} />)
  expect(view.getByText('messageBubble.activity.cancelled.idle')).toBeTruthy()
  expect(onRetry).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.retry' }))
  expect(onRetry).toHaveBeenCalledTimes(1)
  expect(onRetry).toHaveBeenCalledWith(cancelled)
})

it.each(['error', 'cancelled'] as const)('replaces %s retry actions with a file review while preserving copy and undo drafts', async status => {
  const toolId = 'android:files.apply_operations'
  const operation = { id: 'files', title: 'Files', type: 'tool' as const, status, metadata: {
    source: 'android', toolId, replaySafe: false,
    undoOperations: [{ id: 'undo-move', action: 'move', requiresUserConfirmation: true,
      sourceUri: 'content://documents/tree/reports/document/file',
      sourceParentUri: 'content://documents/tree/reports',
      targetParentUri: 'content://documents/tree/reports/document/archive', targetName: 'file.txt' }],
    androidOperationAudit: { source: 'android', toolId, operationKind: 'file-apply', status: 'skipped', ok: false, appliedCount: 1 },
  } }
  const envelope = { id: 'finish', title: 'Agent workflow', type: 'system' as const, status, metadata: {
    failureCode: 'permission_required', androidUndoOperationCount: 1, androidUndoToolName: 'android.files.undo_operations',
    androidUndoRequiresVisibleConfirmation: true,
  } }
  jest.mocked(collectVisibleProcessTraces).mockImplementation(item => item.toolCalls ?? [])
  const handlers = { onCopyProcessTrace: jest.fn(), onPrepareAndroidUndo: jest.fn(), onRegenerate: jest.fn(), onRetry: jest.fn() }
  const reply: Message = { ...message, status, toolCalls: [operation, envelope] }
  const view = await render(<MessageBubble {...props} {...handlers} message={reply} isLastAssistant />)
  expect(view.getByTestId('message-activity-row-trace:files')).toBeTruthy()
  expect(view.queryByText('messageBubble.emptyResponse')).toBeNull()
  expect(view.queryByText('messageBubble.agentPermissionRequired')).toBeNull()
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.actions' }))
  expect(view.queryByRole('menuitem', { name: 'messageBubble.retry' })).toBeNull()
  expect(view.queryByRole('menuitem', { name: 'messageBubble.regenerate' })).toBeNull()
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.moreActions' }))
  expect(view.getByRole('menuitem', { name: 'messageBubble.copyProcessTrace' })).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
  await fireEvent.press(view.getByRole('menuitem', { name: 'messageBubble.prepareAndroidUndo' }))
  expect(handlers.onPrepareAndroidUndo).toHaveBeenCalledWith(reply)
  expect(handlers.onRetry).not.toHaveBeenCalled()
  expect(handlers.onRegenerate).not.toHaveBeenCalled()
})

it('does not resend an applied batch when the reply fails later, but keeps retry for an unchanged batch', async () => {
  jest.mocked(collectVisibleProcessTraces).mockImplementation(item => item.toolCalls ?? [])
  const toolId = 'android:files.apply_operations'
  const reply = (applied: number): Message => ({ ...message, status: 'error', toolCalls: [{
    id: 'files', title: 'Files', type: 'tool', status: 'done', metadata: {
      source: 'android', toolId, replaySafe: applied === 0,
      androidOperationAudit: { source: 'android', toolId, operationKind: 'file-apply', status: 'done', ok: true,
        operationCount: 1, appliedCount: applied, skippedCount: 1 - applied },
    },
  }] })
  const onRetry = jest.fn()
  const view = await render(<MessageBubble {...props} message={reply(1)} onRetry={onRetry} />)
  expect(view.getByTestId('message-activity-row-trace:files')).toBeTruthy()
  expect(view.queryByText('messageBubble.emptyResponse')).toBeNull()
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
  const unchanged = reply(0)
  await view.rerender(<MessageBubble {...props} message={unchanged} onRetry={onRetry} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.retry' }))
  expect(onRetry).toHaveBeenCalledWith(unchanged)
})

it('shows a calendar handoff instead of an empty reply only when the editor opened', async () => {
  jest.mocked(collectVisibleProcessTraces).mockImplementation(item => item.toolCalls ?? [])
  const toolId = 'android:calendar.open_create_event'
  const reply: Message = { ...message, status: 'done', toolCalls: [{
    id: 'event', title: 'Calendar', type: 'tool', status: 'done', metadata: {
      source: 'android', toolId, opened: true,
      androidOperationAudit: { source: 'android', toolId, operationKind: 'calendar-event-intent', status: 'done', ok: true,
        confirmationState: 'system-confirmation-opened', externalConfirmationRequired: true },
    },
  }] }
  const view = await render(<MessageBubble {...props} message={reply} />)
  expect(view.getByText('messageBubble.activity.androidHandoff.calendarEvent')).toBeTruthy()
  expect(view.queryByText('messageBubble.emptyResponse')).toBeNull()
  await view.rerender(<MessageBubble {...props} message={{ ...reply, toolCalls: [] }} />)
  expect(view.getByText('messageBubble.emptyResponse')).toBeTruthy()
})

it('updates retry eligibility from receipt metadata alone and retains a warning without the tool trace', async () => {
  jest.mocked(collectVisibleProcessTraces).mockImplementation(item => item.reasoning ?? [])
  const receipt = { id: 'finish', title: 'Agent synthesis', type: 'reasoning' as const, status: 'done' as const }
  const onRetry = jest.fn()
  const view = await render(<MessageBubble {...props} message={{ ...message, reasoning: [receipt] }} onRetry={onRetry} />)
  expect(view.getByRole('button', { name: 'messageBubble.retry' })).toBeTruthy()
  await view.rerender(<MessageBubble {...props} onRetry={onRetry} message={{ ...message,
    reasoning: [{ ...receipt, metadata: { androidFileReviewRequired: true } }],
  }} />)
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
  expect(view.getByText('messageBubble.activity.fileReview.uncertain')).toBeTruthy()
})

it.each(['sending', 'streaming', 'done'] as const)('does not offer failed/cancelled retry for a %s reply', async status => {
  const view = await render(<MessageBubble {...props} message={{ ...message, status }} onRetry={jest.fn()} />)
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
})

it('keeps the error retry and hides it during multi-selection or without a handler', async () => {
  const view = await render(<MessageBubble {...props} message={{ ...message, status: 'error' }} onRetry={jest.fn()} />)
  expect(view.getByRole('button', { name: 'messageBubble.retry' })).toBeTruthy()
  await view.rerender(<MessageBubble {...props} multiSelectActive onRetry={jest.fn()} />)
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
  await view.rerender(<MessageBubble {...props} />)
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
})

it('keeps a durable pause visible without active-generation wording or a failed-response retry', async () => {
  const onRetry = jest.fn()
  const paused: Message = {
    ...message,
    status: 'streaming',
    responseLifecycle: {
      stage: 'paused', startedAt: 1, stageStartedAt: 2,
      history: [{ stage: 'waiting', startedAt: 1, completedAt: 2 }, { stage: 'paused', startedAt: 2 }],
    },
  }
  const view = await render(<MessageBubble {...props} message={paused} onRetry={onRetry} />)
  expect(view.getAllByText('agentTasks.status.paused').length).toBeGreaterThan(0)
  expect(view.getByTestId('message-activity-toggle').props.accessibilityState.busy).toBe(false)
  expect(view.queryByText('messageBubble.activity.generating.active')).toBeNull()
  expect(view.queryByText('messageBubble.activity.working.active')).toBeNull()
  expect(view.queryByRole('button', { name: 'messageBubble.retry' })).toBeNull()
  expect(onRetry).not.toHaveBeenCalled()
  expect(view.getByText('messageBubble.pausedResponse')).toBeTruthy()
  expect(view.queryByText('messageBubble.emptyResponse')).toBeNull()
})

function resumableMessage(traceId = 'harness-pause-v1:run:9'): Message {
  return {
    ...message, status: 'streaming',
    responseLifecycle: {
      stage: 'paused', startedAt: 1, stageStartedAt: 2,
      history: [{ stage: 'paused', startedAt: 2, traceId }],
    },
  }
}

it.each(['', 'Partial reply'])('shows the pause reason beside unfinished content %j without automatically resuming', async content => {
  const paused = resumableMessage()
  paused.content = content
  paused.responseLifecycle!.history[0].summary = 'The token budget cannot admit this request.'
  const onResumePaused = jest.fn()
  const view = await render(<MessageBubble {...props} message={paused} onResumePaused={onResumePaused} />)
  expect(view.getByTestId('message-paused-reason')).toHaveTextContent('Paused: The token budget cannot admit this request.')
  if (content) expect(view.getByText(content)).toBeTruthy()
  expect(view.queryByText('messageBubble.emptyResponse')).toBeNull()
  expect(onResumePaused).not.toHaveBeenCalled()
  expect(paused.status).toBe('streaming')
})

it('offers explicit safe continuation without invoking it on render or calling failed-response retry', async () => {
  const paused = resumableMessage(), onResumePaused = jest.fn(async () => undefined), onRetry = jest.fn()
  const view = await render(<MessageBubble {...props} message={paused} onResumePaused={onResumePaused} onRetry={onRetry} />)
  expect(onResumePaused).not.toHaveBeenCalled()
  expect(view.getAllByLabelText('agentTasks.status.paused').some(node => node.props.accessibilityState?.busy === false)).toBe(true)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
  expect(onResumePaused).toHaveBeenCalledTimes(1)
  expect(onResumePaused).toHaveBeenCalledWith(paused)
  expect(onRetry).not.toHaveBeenCalled()
  expect(view.queryByText('messageBubble.emptyResponse')).toBeNull()
})

it('locks only the continuation control while awaiting admission and blocks duplicate presses', async () => {
  let finish!: () => void
  const onResumePaused = jest.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const view = await render(<MessageBubble {...props} message={resumableMessage()} onResumePaused={onResumePaused} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
  const checking = view.getByRole('button', { name: 'messageBubble.resumePending' })
  expect(checking.props.accessibilityState).toEqual({ disabled: true, busy: true })
  expect(view.getAllByLabelText('agentTasks.status.paused').some(node => node.props.accessibilityState?.busy === false)).toBe(true)
  await fireEvent.press(checking)
  expect(onResumePaused).toHaveBeenCalledTimes(1)
  await act(async () => finish())
  expect(view.getByRole('button', { name: 'messageBubble.resumePaused' }).props.accessibilityState.disabled).toBe(false)
})

it('preserves the same pending pause across multiselect, recycling and a new copy of the message', async () => {
  const paused = resumableMessage()
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const resume = jest.fn(() => pending)
  const bubble = (multiSelectActive = false) => <MessageBubble {...props} message={{ ...paused }}
    multiSelectActive={multiSelectActive} onResumePaused={resume} />
  const view = await render(bubble())
  try {
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    await view.rerender(bubble(true))
    expect(view.queryByRole('button', { name: 'messageBubble.resumePending' })).toBeNull()
    await view.rerender(bubble())
    const checking = view.getByRole('button', { name: 'messageBubble.resumePending' })
    expect(checking).toBeDisabled()
    await fireEvent.press(checking)
    expect(resume).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    expect(view.getByRole('button', { name: 'messageBubble.resumePaused' })).toBeEnabled()
  } finally {
    await act(async () => finish())
    await view.unmount()
  }
})

it.each(['conversation', 'message', 'run', 'checkpoint'] as const)('isolates pending and late failure when a row changes %s', async target => {
  const paused = resumableMessage()
  const next = resumableMessage(target === 'run' ? 'harness-pause-v1:next:9' : target === 'checkpoint' ? 'harness-pause-v1:run:10' : undefined)
  if (target === 'message') next.id = 'another-answer'
  let fail!: (cause: Error) => void
  const pending = new Promise<void>((_, reject) => { fail = reject })
  const resume = jest.fn(async () => undefined)
  const view = await render(<MessageBubble {...props} message={paused} onResumePaused={() => pending} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    await view.rerender(<MessageBubble {...props} conversationId={target === 'conversation' ? 'other' : props.conversationId}
      message={next} onResumePaused={resume} />)
    const available = !!view.queryByRole('button', { name: 'messageBubble.resumePaused' })
    await act(async () => fail(new Error('Old pause was not admitted')))
    expect({ available, failed: !!view.queryByText('messageBubble.resumeFailed') }).toEqual({ available: true, failed: false })
    await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
    expect(resume).toHaveBeenCalledWith(next)
  } finally { await view.unmount() }
})

it('does not show continuation during multiselection, without its handler or for an unsafe legacy pause', async () => {
  const paused = resumableMessage(), onResumePaused = jest.fn(async () => undefined)
  const view = await render(<MessageBubble {...props} message={paused} multiSelectActive onResumePaused={onResumePaused} />)
  expect(view.queryByRole('button', { name: 'messageBubble.resumePaused' })).toBeNull()
  await view.rerender(<MessageBubble {...props} message={paused} />)
  expect(view.queryByRole('button', { name: 'messageBubble.resumePaused' })).toBeNull()
  paused.responseLifecycle!.history[0].traceId = 'harness-pause:run'
  await view.rerender(<MessageBubble {...props} message={paused} onResumePaused={onResumePaused} />)
  expect(view.queryByRole('button', { name: 'messageBubble.resumePaused' })).toBeNull()
  expect(view.getByText('messageBubble.pausedResponse')).toBeTruthy()
})

it('updates the continuation callback through memoization and keeps errors nonterminal', async () => {
  const paused = resumableMessage(), old = jest.fn(async () => undefined)
  const next = jest.fn(async () => { throw new Error('synthetic failure') })
  const view = await render(<MessageBubble {...props} message={paused} onResumePaused={old} />)
  await view.rerender(<MessageBubble {...props} message={paused} onResumePaused={next} />)
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.resumePaused' }))
  expect(next).toHaveBeenCalledTimes(1)
  expect(old).not.toHaveBeenCalled()
  expect(view.getByText('messageBubble.resumeFailed')).toBeTruthy()
  expect(paused.status).toBe('streaming')
  expect(paused.completedAt).toBeUndefined()
})

import { act, fireEvent, render } from '@testing-library/react-native'
import { router } from 'expo-router'
import { regenerateLastConversationAssistant, retryConversationMessage, resumePausedConversationMessage, stopConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { branchConversationFromMessage } from '@/presentation/features/conversations/conversationMessageActionCommand'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { speakText, stopSpeaking } from '@/services/speech'
import type { Attachment, Conversation } from '@/types/chatContracts'
import { ChatActiveMessageItem, type ChatActiveMessageItemProps } from './ChatActiveMessageItem'
import { continueChatAgentWorkflow, continueChatMessageWorkArtifact, prepareAndroidUndoDraft } from './chatMessageBubbleActions'

const mockChatState = { currentId: 'source', conversations: [] as Conversation[], draftConversationIds: new Set<string>(),
  selectAnswerVersion: jest.fn(async (_conversationId: string, _messageId: string) => {}) }
const mockUnsubscribe = jest.fn()
let mockBubbleActions: Record<'regenerate' | 'branch' | 'branch retry', () => void>
let mockSelectAnswer: () => void
let mockControlActions: Record<'resume' | 'stop', () => void | Promise<void>>
let mockSpeakAnswer: () => void
let mockDraftActions: Record<'artifact' | 'workflow' | 'undo', () => void>
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/store/chatStore', () => ({ useChatStore: Object.assign(
  (select: (state: typeof mockChatState) => unknown) => select(mockChatState),
  { getState: () => mockChatState, subscribe: () => mockUnsubscribe },
) }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: object) => unknown) => select({ providers: [] }) }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ resolveProviderBrand: () => undefined }))
jest.mock('@/bootstrap/contentReporting', () => ({ contentReporting: { configuration: null } }))
jest.mock('@/services/speech', () => ({ speakText: jest.fn(async () => {}), stopSpeaking: jest.fn() }))
jest.mock('@/modules/conversations', () => ({
  ...jest.requireActual('@/modules/conversations/domain/conversationAnswerVersions'),
  ...jest.requireActual('@/modules/conversations/application/conversationAttachmentPolicy'),
  ...jest.requireActual('@/modules/conversations/application/responseLifecycle'),
}))
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({
  regenerateLastConversationAssistant: jest.fn(async () => {}), retryConversationMessage: jest.fn(async () => {}),
  resumePausedConversationMessage: jest.fn(), stopConversationMessage: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/conversationMessageActionCommand', () => ({ branchConversationFromMessage: jest.fn(() => 'draft') }))
jest.mock('./chatMessageBubbleActions', () => ({
  continueChatAgentWorkflow: jest.fn(), continueChatMessageWorkArtifact: jest.fn(), prepareAndroidUndoDraft: jest.fn(),
}))
jest.mock('./AnswerVersionNavigator', () => ({ AnswerVersionNavigator: ({ group, onSelect, onStop, onPreviewAttempt }: {
  group: { messages: Conversation['messages'] }; onSelect: (message: Conversation['messages'][number]) => void; onStop: () => void
  onPreviewAttempt: (message?: Conversation['messages'][number]) => void
}) => {
  const { Pressable } = require('react-native')
  mockSelectAnswer = () => onSelect(group.messages[0])
  mockControlActions.stop = onStop
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel="Select saved answer" onPress={mockSelectAnswer} />
    <Pressable accessibilityRole="button" accessibilityLabel="Preview attempt" onPress={() => onPreviewAttempt(group.messages.at(-1))} />
    <Pressable accessibilityRole="button" accessibilityLabel="Return to answer" onPress={() => onPreviewAttempt()} />
    <Pressable accessibilityRole="button" accessibilityLabel="Stop answer" onPress={onStop} />
  </>
} }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: require('react-native').Pressable }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('./MessageBubble', () => ({ MessageBubble: ({ message, multiSelectActive, selected, onToggleSelected, onRegenerate, onBranch, onRetry, onResumePaused, onSpeak,
  onContinueWorkArtifact, onContinueAgentWorkflow, onPrepareAndroidUndo }: {
  message: Conversation['messages'][number]; onRegenerate: () => void
  multiSelectActive: boolean; selected: boolean; onToggleSelected: ChatActiveMessageItemProps['onToggleSelected']
  onBranch: (message: Conversation['messages'][number]) => void; onRetry: (message: Conversation['messages'][number]) => void
  onResumePaused: (message: Conversation['messages'][number]) => Promise<void>
  onSpeak: (text: string) => void
  onContinueWorkArtifact: (message: Conversation['messages'][number]) => void
  onContinueAgentWorkflow: (message: Conversation['messages'][number]) => void
  onPrepareAndroidUndo: (message: Conversation['messages'][number]) => void
}) => {
  const { Pressable } = require('react-native')
  mockBubbleActions = { regenerate: onRegenerate, branch: () => onBranch(message), 'branch retry': () => onRetry(message) }
  mockControlActions.resume = () => onResumePaused(message)
  mockSpeakAnswer = () => onSpeak(message.content)
  mockDraftActions = { artifact: () => onContinueWorkArtifact(message), workflow: () => onContinueAgentWorkflow(message),
    undo: () => onPrepareAndroidUndo(message) }
  return <>
    {multiSelectActive ? <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected }}
      onPress={() => onToggleSelected(message)} /> : null}
    <Pressable accessibilityRole="button" accessibilityLabel="regenerate" onPress={onRegenerate} />
    <Pressable accessibilityRole="button" accessibilityLabel="branch" onPress={() => onBranch(message)} />
    <Pressable accessibilityRole="button" accessibilityLabel="branch retry" onPress={() => onRetry(message)} />
    <Pressable accessibilityRole="button" accessibilityLabel="Resume paused answer" onPress={() => { void onResumePaused(message) }} />
    <Pressable accessibilityRole="button" accessibilityLabel="Speak answer" onPress={mockSpeakAnswer} />
  </>
} }))

const actions = ['regenerate', 'branch', 'branch retry'] as const
function fixture(action: typeof actions[number] | 'latest retry') {
  const source: Conversation = {
    id: 'source', title: 'Synthetic source', providerId: 'synthetic', model: 'synthetic', systemPrompt: '',
    temperature: 0, maxTokens: 128, generationParameterOverrides: {}, createdAt: 1, updatedAt: 2,
    messages: [{ id: 'question', role: 'user', content: 'Retained question', timestamp: 1, status: 'done' },
      { id: 'answer', role: 'assistant', content: 'Retained answer', timestamp: 2, status: 'cancelled' }],
  }
  if (action === 'branch retry') source.messages.push(
    { id: 'follow-up', role: 'user', content: 'Retained follow-up', timestamp: 3, status: 'done' },
    { id: 'latest-answer', role: 'assistant', content: 'Retained latest answer', timestamp: 4, status: 'done' },
  )
  mockChatState.conversations = [source]
  const controller = new AbortController()
  const props: ChatActiveMessageItemProps = {
    conversationId: source.id, message: source.messages[1], index: 1, motion: 'none', viewportHeight: 800,
    provider: undefined, modelId: source.model ?? '', regenerableAssistantId: 'answer', activeActionMessageId: null,
    onActionMessageChange: jest.fn(), multiSelectActive: false, selectedMessageIds: new Set(), onToggleSelected: jest.fn(),
    onLayoutChangeRequest: jest.fn(), onDismissLink: jest.fn(), onApplyStarter: jest.fn(), refreshSkills: jest.fn(),
    deleteMessage: jest.fn(), getMessageActionSignal: () => controller.signal, openAgentWorkflowSettings: jest.fn(),
    repairAgentEvidenceFromMessage: jest.fn(), confirmActionFromMessage: jest.fn(), quoteMessage: jest.fn(),
    editUserMessage: jest.fn(), startMessageMultiSelect: jest.fn(),
    dialog: { confirm: jest.fn(async () => false), notice: jest.fn(), toast: jest.fn(), banner: jest.fn(),
      dismissBanner: jest.fn(), hasPendingDialogs: () => false, subscribeDialogs: () => () => {} },
  }
  return { props, controller, original: JSON.stringify(mockChatState) }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockChatState.currentId = 'source'
  mockControlActions = {} as typeof mockControlActions
  jest.mocked(retryConversationMessage).mockResolvedValue(undefined)
  jest.mocked(resumePausedConversationMessage).mockResolvedValue(true)
  jest.mocked(stopConversationMessage).mockImplementation(() => undefined)
  mockChatState.selectAnswerVersion.mockResolvedValue(undefined)
})

function answerSelectionFixture() {
  const input = fixture('regenerate')
  const source = mockChatState.conversations[0]
  source.messages[1].status = 'done'
  const selected = { ...source.messages[1], id: 'version', answerVersionOf: 'answer', content: 'Second retained answer' }
  source.messages.push(selected)
  input.props.message = selected
  input.props.answerGroup = { rootId: 'answer', messages: source.messages.slice(1), selected }
  return input
}

it('distinguishes a search excerpt from a deep link without changing the selected reply or the composer', async () => {
  const { props } = answerSelectionFixture()
  const initial = props.answerGroup!.messages[0]
  const match = { messageId: initial.id, field: 'message' as const, preview: 'Retained answer' }
  const view = await render(<ChatActiveMessageItem {...props} linkedMessage={initial} searchMatch={match} />)
  expect(view.getByTestId('chat-message-answer')).toBeVisible()
  expect(view.getByText('conversation.searchMatchMessage · Retained answer')).toBeVisible()
  expect(view.getByText('chat.findInChat.otherVersion')).toBeVisible()
  expect(view.queryByText('messageFocus.useVersion')).toBeNull()
  await view.rerender(<ChatActiveMessageItem {...props} linkedMessage={initial} />)
  expect(view.queryByText('chat.findInChat.otherVersion')).toBeNull()
  expect(view.getByText('messageFocus.preview')).toBeVisible()
  expect(view.getByText('messageFocus.useVersion')).toBeVisible()
  await view.rerender(<ChatActiveMessageItem {...props} />)
  expect(view.getByTestId('chat-message-version')).toBeVisible()
  expect(view.queryByTestId('chat-linked-message')).toBeNull()
  expect(mockChatState.selectAnswerVersion).not.toHaveBeenCalled()
  expect(props.onApplyStarter).not.toHaveBeenCalled()
})

it('keeps the checked reply visible and hides a conflicting search excerpt until it is unchecked', async () => {
  const { props } = answerSelectionFixture()
  const initial = props.answerGroup!.messages[0]
  const focus = (message: ChatActiveMessageItemProps['message']) => ({
    linkedMessage: message, searchMatch: { messageId: message.id, field: 'message' as const, preview: message.content },
  })
  const checked = { ...props, multiSelectActive: true, selectedMessageIds: new Set([initial.id, 'question']) }
  const view = await render(<ChatActiveMessageItem {...props} {...focus(initial)} />)
  await view.rerender(<ChatActiveMessageItem {...checked} {...focus(initial)} />)
  expect(view.getByText('conversation.searchMatchMessage · Retained answer')).toBeVisible()
  expect(view.getByRole('checkbox')).toBeChecked()

  const next = focus(props.message)
  await view.rerender(<ChatActiveMessageItem {...checked} {...next} />)
  expect(view.getByTestId('chat-message-answer')).toBeVisible()
  expect(view.queryByTestId('chat-linked-message')).toBeNull()
  expect(view.getByRole('checkbox')).toBeChecked()
  await fireEvent.press(view.getByRole('checkbox'))
  expect(props.onToggleSelected).toHaveBeenCalledWith(initial)

  await view.rerender(<ChatActiveMessageItem {...checked} selectedMessageIds={new Set(['question'])} {...next} />)
  expect(view.getByTestId('chat-message-version')).toBeVisible()
  expect(view.getByText('conversation.searchMatchMessage · Second retained answer')).toBeVisible()
  expect(view.getByRole('checkbox')).not.toBeChecked()
  expect(mockChatState.selectAnswerVersion).not.toHaveBeenCalled()
  expect(props.onDismissLink).not.toHaveBeenCalled()
})

it('keeps a checked search hit above an earlier interrupted preview and restores the preview after multi-select', async () => {
  const { props } = answerSelectionFixture()
  const partial = { ...props.message, id: 'partial', status: 'cancelled' as const, model: 'Interrupted model' }
  props.answerGroup!.messages.push(partial)
  const navigator = jest.requireMock<typeof import('./AnswerVersionNavigator')>('./AnswerVersionNavigator')
  const actual = jest.requireActual<typeof navigator>('./AnswerVersionNavigator')
  const renderNavigator = jest.spyOn(navigator, 'AnswerVersionNavigator').mockImplementation(actual.AnswerVersionNavigator)
  try {
    const view = await render(<ChatActiveMessageItem {...props} />)
    await fireEvent.press(view.getByText('answerVersions.attempts'))
    await fireEvent.press(view.getByText('Interrupted model'))
    expect(view.getByTestId('chat-message-partial')).toBeVisible()

    const hit = { messageId: props.message.id, field: 'message' as const, preview: props.message.content }
    const checked = { ...props, multiSelectActive: true, selectedMessageIds: new Set([props.message.id]) }
    await view.rerender(<ChatActiveMessageItem {...checked} linkedMessage={props.message} searchMatch={hit} />)
    expect(view.getByText('conversation.searchMatchMessage · Second retained answer')).toBeVisible()
    await view.rerender(<ChatActiveMessageItem {...checked} />)
    expect(view.getByTestId('chat-message-version')).toBeVisible()
    expect(view.getByRole('checkbox')).toBeChecked()

    await view.rerender(<ChatActiveMessageItem {...props} />)
    expect(view.getByTestId('chat-message-partial')).toBeVisible()
    await fireEvent.press(view.getByText('answerVersions.returnToAnswer'))
    expect(view.getByTestId('chat-message-version')).toBeVisible()
    expect(mockChatState.selectAnswerVersion).not.toHaveBeenCalled()
  } finally { renderNavigator.mockRestore() }
})

it.each([
  ['artifact', continueChatMessageWorkArtifact], ['workflow', continueChatAgentWorkflow], ['undo', prepareAndroidUndoDraft],
] as const)('only prepares the %s draft for the current conversation and workspace', async (action, prepare) => {
  const { props, controller } = fixture('regenerate')
  const view = await render(<ChatActiveMessageItem {...props} />)
  const previous = mockDraftActions[action]
  mockChatState.currentId = 'other'
  previous()
  expect(prepare).not.toHaveBeenCalled()
  controller.abort()
  mockChatState.currentId = props.conversationId
  const current = new AbortController()
  await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
  previous()
  expect(prepare).not.toHaveBeenCalled()
  mockDraftActions[action]()
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ message: props.message, onApplyStarter: props.onApplyStarter }))
})

it('binds speech to the workspace lifetime and ignores its retired callback after returning', async () => {
  const { props, controller } = fixture('regenerate')
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const oldSpeak = mockSpeakAnswer
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    expect(speakText).toHaveBeenCalledWith(props.message.content, props.provider, controller.signal, expect.any(Function), expect.any(Function))

    controller.abort()
    const current = new AbortController()
    await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
    await act(() => oldSpeak())
    expect(speakText).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    expect(speakText).toHaveBeenCalledTimes(2)
    expect(speakText).toHaveBeenLastCalledWith(props.message.content, props.provider, current.signal, expect.any(Function), expect.any(Function))
  } finally { await view.unmount() }
})

it('stops reading when the row switches to a stopped attempt or back to the selected answer', async () => {
  const { props, controller } = answerSelectionFixture()
  const attempt = { ...props.message, id: 'partial', status: 'cancelled' as const, content: 'Partial reply' }
  props.answerGroup!.messages.push(attempt)
  const view = await render(<ChatActiveMessageItem {...props} />)
  const press = (name: string) => fireEvent.press(view.getByRole('button', { name }))
  try {
    await press('Speak answer')
    jest.mocked(stopSpeaking).mockClear()
    await press('Preview attempt')
    expect(stopSpeaking).toHaveBeenCalledTimes(1)
    await act(() => jest.mocked(speakText).mock.calls[0][3]?.(new Error('Late synthesis failure')))
    expect(props.dialog.toast).not.toHaveBeenCalled()
    await press('Speak answer')
    expect(jest.mocked(speakText).mock.calls.map(call => call[0])).toEqual([props.message.content, attempt.content])
    await press('Return to answer')
    expect(stopSpeaking).toHaveBeenCalledTimes(2)
    expect(controller.signal.aborted).toBe(false)
  } finally { await view.unmount() }
})

it('does not let a retired preview button replace a newer reading in the same workspace', async () => {
  const { props } = answerSelectionFixture()
  const view = await render(<ChatActiveMessageItem {...props} linkedMessage={props.answerGroup!.messages[0]} />)
  const speakPreview = mockSpeakAnswer
  await view.rerender(<ChatActiveMessageItem {...props} />)
  await act(() => mockSpeakAnswer())
  const speakSelected = mockSpeakAnswer
  await act(() => speakPreview())
  expect(speakText).toHaveBeenCalledTimes(1)
  await view.unmount()
  await act(() => jest.mocked(speakText).mock.calls[0][4]?.())
  await act(() => speakSelected())
  expect(speakText).toHaveBeenCalledTimes(1)
})

it('shows a current speech failure and allows another reading attempt', async () => {
  const { props, controller } = fixture('regenerate')
  let reject!: (error: Error) => void
  const reading = new Promise<void>((_, fail) => { reject = fail })
  void reading.catch(() => undefined)
  jest.mocked(speakText).mockReturnValueOnce(reading)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    await act(() => reject(new Error('Synthetic current speech failure')))

    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith({
      title: 'speech.readAloudFailed', message: 'speech.readAloudFailedMessage',
      tone: 'danger', dedupeKey: 'chat-read-aloud-failed',
    })
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    expect(speakText).toHaveBeenCalledTimes(2)
    expect(speakText).toHaveBeenLastCalledWith(props.message.content, props.provider, controller.signal, expect.any(Function), expect.any(Function))
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('ignores an old speech failure after returning and permits the new owner to read', async () => {
  const { props, controller } = fixture('regenerate')
  let reject!: (error: Error) => void
  const reading = new Promise<void>((_, fail) => { reject = fail })
  void reading.catch(() => undefined)
  jest.mocked(speakText).mockReturnValueOnce(reading)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const oldSpeak = mockSpeakAnswer
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    controller.abort()
    const current = new AbortController()
    await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
    await act(() => reject(new Error('Synthetic retired speech failure')))

    expect(props.dialog.toast).not.toHaveBeenCalled()
    await act(() => oldSpeak())
    expect(speakText).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    expect(speakText).toHaveBeenCalledTimes(2)
    expect(speakText).toHaveBeenLastCalledWith(props.message.content, props.provider, current.signal, expect.any(Function), expect.any(Function))
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each([false, true])('handles an asynchronous playback failure after start with a retired owner: %s', async retired => {
  const { props, controller } = fixture('regenerate')
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    const onPlaybackError = jest.mocked(speakText).mock.calls[0][3]
    expect(onPlaybackError).toEqual(expect.any(Function))
    if (retired) {
      controller.abort()
      await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => new AbortController().signal} />)
    }
    await act(() => { onPlaybackError?.(new Error('Synthetic asynchronous speech failure')) })

    if (retired) expect(props.dialog.toast).not.toHaveBeenCalled()
    else {
      expect(props.dialog.toast).toHaveBeenCalledTimes(1)
      expect(props.dialog.toast).toHaveBeenCalledWith({
        title: 'speech.readAloudFailed', message: 'speech.readAloudFailedMessage',
        tone: 'danger', dedupeKey: 'chat-read-aloud-failed',
      })
    }
    await fireEvent.press(view.getByRole('button', { name: 'Speak answer' }))
    expect(speakText).toHaveBeenCalledTimes(2)
  } finally { await view.unmount() }
})

it.each(['resume unavailable', 'resume failure', 'stop failure'] as const)('retires late %s control feedback and old callbacks after returning', async action => {
  const { props, controller } = answerSelectionFixture()
  let finish!: (value: boolean) => void, reject!: (error: Error) => void
  const pending = new Promise<boolean>((resolve, fail) => { finish = resolve; reject = fail })
  const stopping = action === 'stop failure'
  if (stopping) jest.mocked(stopConversationMessage).mockReturnValueOnce(pending.then(() => undefined))
  else jest.mocked(resumePausedConversationMessage).mockReturnValueOnce(pending)
  const command = stopping ? stopConversationMessage : resumePausedConversationMessage
  const label = stopping ? 'Stop answer' : 'Resume paused answer'
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const oldPress = mockControlActions[stopping ? 'stop' : 'resume']
    await fireEvent.press(view.getByRole('button', { name: label }))
    expect(command).toHaveBeenCalledTimes(1)
    controller.abort()
    const current = new AbortController()
    await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
    await act(async () => {
      if (action === 'resume unavailable') finish(false)
      else reject(new Error('Synthetic late control failure'))
    })
    expect(props.dialog.toast).not.toHaveBeenCalled()
    await act(() => oldPress())
    expect(command).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByRole('button', { name: label }))
    expect(command).toHaveBeenCalledTimes(2)
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { finish(false); await view.unmount() }
})

it.each(['unavailable', 'failure'] as const)('ignores late resume %s feedback after restoring the same paused answer', async outcome => {
  const { props } = fixture('regenerate')
  props.message.status = 'streaming'
  props.message.responseLifecycle = { stage: 'paused', startedAt: 2, stageStartedAt: 3,
    history: [{ stage: 'paused', startedAt: 3, traceId: 'harness-pause-v1:synthetic-run:9' }] }
  const copy: Conversation = JSON.parse(JSON.stringify(mockChatState.conversations[0]))
  let finish!: (value: boolean) => void, reject!: (error: Error) => void
  const pending = new Promise<boolean>((resolve, fail) => { finish = resolve; reject = fail })
  jest.mocked(resumePausedConversationMessage).mockReturnValueOnce(pending)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Resume paused answer' }))
    expect(resumePausedConversationMessage).toHaveBeenCalledTimes(1)
    await withConversationStoreRestore(async () => { mockChatState.conversations = [copy] })
    await view.rerender(<ChatActiveMessageItem {...props} message={copy.messages[1]} />)
    await act(async () => {
      if (outcome === 'unavailable') finish(false)
      else reject(new Error('Synthetic old resume failure'))
    })
    expect(props.dialog.toast).not.toHaveBeenCalled()

    jest.mocked(resumePausedConversationMessage).mockResolvedValueOnce(false)
    await fireEvent.press(view.getByRole('button', { name: 'Resume paused answer' }))
    expect(resumePausedConversationMessage).toHaveBeenCalledTimes(2)
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'messageBubble.resumeUnavailable' }))
  } finally { finish(false); await view.unmount() }
})

it.each(['resume', 'stop'] as const)('does not start %s from an expired page', async action => {
  const { props, controller } = answerSelectionFixture()
  controller.abort()
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: action === 'stop' ? 'Stop answer' : 'Resume paused answer' }))
    expect(stopConversationMessage).not.toHaveBeenCalled()
    expect(resumePausedConversationMessage).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['resume unavailable', 'resume failure', 'resume success', 'stop failure', 'stop success', 'synchronous stop failure'] as const)('preserves current control feedback: %s', async outcome => {
  const { props } = answerSelectionFixture()
  if (outcome === 'resume unavailable') jest.mocked(resumePausedConversationMessage).mockResolvedValueOnce(false)
  if (outcome === 'resume failure') jest.mocked(resumePausedConversationMessage).mockRejectedValueOnce(new Error('Synthetic current resume failure'))
  if (outcome === 'stop failure') jest.mocked(stopConversationMessage).mockRejectedValueOnce(new Error('Synthetic current stop failure'))
  if (outcome === 'synchronous stop failure') jest.mocked(stopConversationMessage).mockImplementationOnce(() => { throw new Error('Stop failed') })
  const stopping = outcome.includes('stop')
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: stopping ? 'Stop answer' : 'Resume paused answer' }))
    expect(stopping ? stopConversationMessage : resumePausedConversationMessage).toHaveBeenCalledTimes(1)
    expect(stopping ? resumePausedConversationMessage : stopConversationMessage).not.toHaveBeenCalled()
    expect(props.dialog.toast).toHaveBeenCalledTimes(outcome.endsWith('success') ? 0 : 1)
    if (!outcome.endsWith('success')) expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining(stopping
      ? { title: 'chat.stopFailedMessage', tone: 'danger' }
      : { title: 'agentTasks.status.paused', message: outcome === 'resume unavailable' ? 'messageBubble.resumeUnavailable' : 'messageBubble.resumeFailed' }))
  } finally { await view.unmount() }
})

it.each(['resolve', 'reject'] as const)('retires a late answer-selection %s and old callbacks when its page returns', async outcome => {
  const { props, controller } = answerSelectionFixture()
  let finish!: () => void, reject!: (error: Error) => void
  mockChatState.selectAnswerVersion.mockImplementationOnce(() => new Promise<void>((resolve, fail) => { finish = resolve; reject = fail }))
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const oldSelect = mockSelectAnswer
    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(mockChatState.selectAnswerVersion).toHaveBeenCalledWith('source', 'answer')
    controller.abort()
    const current = new AbortController()
    await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
    await act(async () => {
      if (outcome === 'resolve') finish()
      else reject(new Error('Synthetic late answer selection failure'))
    })
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
    await act(() => oldSelect())
    expect(mockChatState.selectAnswerVersion).toHaveBeenCalledTimes(1)
    expect(props.onActionMessageChange).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(mockChatState.selectAnswerVersion.mock.calls).toEqual([['source', 'answer'], ['source', 'answer']])
    expect(props.onDismissLink).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['expired page', 'store restore'] as const)('does not start answer selection during %s', async state => {
  const { props, controller } = answerSelectionFixture()
  if (state === 'expired page') controller.abort()
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const select = async () => { await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' })) }
    if (state === 'store restore') await withConversationStoreRestore(select)
    else await select()
    expect(mockChatState.selectAnswerVersion).not.toHaveBeenCalled()
    expect(props.onActionMessageChange).not.toHaveBeenCalled()
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['resolve', 'reject'] as const)('ignores a late answer-selection %s after restoring identical answers', async outcome => {
  const { props } = answerSelectionFixture()
  const copy: Conversation = JSON.parse(JSON.stringify(mockChatState.conversations[0]))
  const pending = Promise.withResolvers<void>()
  mockChatState.selectAnswerVersion.mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(mockChatState.selectAnswerVersion).toHaveBeenCalledWith('source', 'answer')
    await withConversationStoreRestore(async () => { mockChatState.conversations = [copy] })
    const selected = copy.messages[2]
    await view.rerender(<ChatActiveMessageItem {...props} message={selected}
      answerGroup={{ rootId: 'answer', messages: copy.messages.slice(1), selected }} />)
    await act(async () => {
      if (outcome === 'resolve') pending.resolve()
      else pending.reject(new Error('Synthetic pre-restore answer selection failure'))
    })
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()

    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(mockChatState.selectAnswerVersion.mock.calls).toEqual([['source', 'answer'], ['source', 'answer']])
    expect(props.onDismissLink).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { pending.resolve(); await view.unmount() }
})

it('keeps the current answer-selection failure visible and allows an explicit retry', async () => {
  const { props } = answerSelectionFixture()
  mockChatState.selectAnswerVersion.mockRejectedValueOnce(new Error('Synthetic current answer selection failure'))
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith({ title: 'answerVersions.saveFailed', tone: 'danger' })
    expect(props.onDismissLink).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(mockChatState.selectAnswerVersion.mock.calls).toEqual([['source', 'answer'], ['source', 'answer']])
    expect(props.onDismissLink).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('rejects regeneration for a replaced answer before the refreshed row renders', async () => {
  const { props, controller } = fixture('regenerate')
  const pending = Promise.withResolvers<boolean>()
  jest.mocked(props.dialog.confirm).mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const oldPress = mockBubbleActions.regenerate
    await fireEvent.press(view.getByRole('button', { name: 'regenerate' }))
    const source = mockChatState.conversations[0]
    mockChatState.conversations = [{ ...source, messages: [...source.messages,
      { ...props.message, id: 'new-answer', status: 'done', answerVersionOf: props.message.id }] }]
    await act(async () => { pending.resolve(true) })
    await act(() => oldPress())
    expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
    expect(controller.signal.aborted).toBe(false)
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1)
  } finally { pending.resolve(false); await view.unmount() }
})

it.each(['branch', 'branch retry'] as const)('ignores %s if an earlier answer selection rolls back during confirmation', async action => {
  const { props } = fixture(action)
  const source = mockChatState.conversations[0]
  source.messages.unshift(
    { ...source.messages[0], id: 'first-question' },
    { ...props.message, id: 'first', status: 'done' },
    { ...props.message, id: 'second', status: 'done', answerVersionOf: 'first' },
  )
  source.answerVersionSelections = { first: 'first' }
  const pending = Promise.withResolvers<boolean>()
  jest.mocked(props.dialog.confirm).mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: action }))
    expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
    mockChatState.conversations = [{ ...source, answerVersionSelections: { first: 'second' } }]
    await act(async () => { pending.resolve(true) })
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { pending.resolve(false); await view.unmount() }
})

it('still opens the chosen branch when only later messages change during confirmation', async () => {
  const { props } = fixture('branch retry')
  const pending = Promise.withResolvers<boolean>()
  jest.mocked(props.dialog.confirm).mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'branch' }))
    const source = mockChatState.conversations[0]
    mockChatState.conversations = [{ ...source, messages: source.messages.slice(0, 2) }]
    await act(async () => { pending.resolve(true) })
    expect(branchConversationFromMessage).toHaveBeenCalledWith('source', 'answer')
    expect(router.push).toHaveBeenCalledTimes(1)
  } finally { pending.resolve(false); await view.unmount() }
})

it.each(['branch', 'branch retry', 'latest retry'] as const)('ignores a stale %s press after a same-ID message edit', async action => {
  const { props } = fixture(action)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const source = mockChatState.conversations[0]
    source.messages[1] = { ...props.message, content: 'Updated answer' }
    await fireEvent.press(view.getByRole('button', { name: action === 'latest retry' ? 'branch retry' : action }))
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(retryConversationMessage).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

const confirmations = actions.flatMap(action => (['accept', 'reject'] as const).map(outcome => ({ action, outcome })))
it.each(confirmations.flatMap(input => (['page change', 'restore'] as const).map(change => ({ ...input, change }))))(
  'ignores a delayed $outcome for $action after a $change', async ({ action, outcome, change }) => {
    const { props, controller, original } = fixture(action)
    const pending = Promise.withResolvers<boolean>()
    jest.mocked(props.dialog.confirm).mockReturnValueOnce(pending.promise)
    const view = await render(<ChatActiveMessageItem {...props} />)
    try {
      const oldPress = mockBubbleActions[action]
      await fireEvent.press(view.getByRole('button', { name: action }))
      const promptSignal = jest.mocked(props.dialog.confirm).mock.calls[0][0].signal
      expect(promptSignal?.aborted).toBe(false)
      if (action !== 'regenerate') expect(promptSignal).toBe(controller.signal)
      let current = controller
      if (change === 'restore') {
        await withConversationStoreRestore(async () => undefined)
        expect(controller.signal.aborted).toBe(false)
      } else {
        controller.abort()
        expect(promptSignal?.aborted).toBe(true)
        current = new AbortController()
        await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
      }
      await act(async () => {
        if (outcome === 'accept') pending.resolve(true)
        else pending.reject(new Error('Synthetic delayed confirmation failure'))
      })
      if (change === 'page change') await act(() => oldPress())
      expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
      expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
      expect(retryConversationMessage).not.toHaveBeenCalled()
      expect(branchConversationFromMessage).not.toHaveBeenCalled()
      expect(router.push).not.toHaveBeenCalled()
      expect(props.onDismissLink).not.toHaveBeenCalled()
      expect(props.dialog.toast).not.toHaveBeenCalled()
      expect(JSON.stringify(mockChatState)).toBe(original)
      if (action === 'regenerate') expect(mockUnsubscribe).toHaveBeenCalledTimes(1)
      await fireEvent.press(view.getByRole('button', { name: action }))
      expect(props.dialog.confirm).toHaveBeenCalledTimes(2)
      if (action === 'regenerate') expect(mockUnsubscribe).toHaveBeenCalledTimes(2)
      else expect(props.dialog.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ signal: current.signal }))
    } finally { await view.unmount() }
  },
)

const missingPdf: Attachment = { id: 'pdf', type: 'pdf', name: 'Notes.pdf', mimeType: 'application/pdf', uri: '', size: 4 }
const image: Attachment = { id: 'image', type: 'image', name: 'Photo.png', mimeType: 'image/png', uri: 'file:///photo.png', size: 3, base64: 'AQID' }

it.each(['latest retry', 'branch retry', 'regenerate'] as const)('explains a missing attachment before %s without sending a partial request', async action => {
  const { props } = fixture(action)
  mockChatState.conversations[0].messages[0].attachments = [image, missingPdf]
  const original = JSON.stringify(mockChatState)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: action === 'regenerate' ? action : 'branch retry' }))
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'chat.attachmentUnavailable', message: 'chat.composerTemporaryAttachments', tone: 'amber',
    }))
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(retryConversationMessage).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
    expect(JSON.stringify(mockChatState)).toBe(original)
  } finally { await view.unmount() }
})

it('keeps the current answer open when the file becomes unavailable during confirmation', async () => {
  const { props } = fixture('regenerate')
  const source = mockChatState.conversations[0]
  source.messages[0].attachments = [image]
  jest.mocked(props.dialog.confirm).mockImplementationOnce(async () => {
    source.messages[0] = { ...source.messages[0], attachments: [{ ...image, base64: undefined, uri: '' }] }
    return true
  })
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'regenerate' }))
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.attachmentUnavailable' }))
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('allows retry with live files and saved text even if an earlier turn lost its temporary file', async () => {
  const { props } = fixture('latest retry')
  const { messages } = mockChatState.conversations[0]
  messages[0].attachments = [image, {
    id: 'text', type: 'text', name: 'Notes', mimeType: 'text/plain', uri: '', size: 5,
    textSnapshot: { schema: 'islemind.document-attachment.v1', documentId: 'doc', revision: 'r1', title: 'Notes', text: 'Saved', updatedAt: 1 },
  }]
  messages.unshift({ ...messages[0], id: 'earlier', attachments: [missingPdf] }, { ...props.message, id: 'previous-answer' })
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'branch retry' }))
    expect(retryConversationMessage).toHaveBeenCalledWith('source', 'answer')
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(actions)('runs a current %s confirmation against the intended conversation', async action => {
  const { props } = fixture(action)
  // Branching alone sends nothing. Retrying a branch must ignore missing files after its endpoint.
  if (action === 'branch') mockChatState.conversations[0].messages[0].attachments = [missingPdf]
  if (action === 'branch retry') mockChatState.conversations[0].messages[2].attachments = [missingPdf]
  jest.mocked(props.dialog.confirm).mockResolvedValueOnce(true)
  if (action !== 'regenerate') jest.mocked(branchConversationFromMessage).mockImplementationOnce(() => {
    mockChatState.currentId = 'draft'
    return 'draft'
  })
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: action }))
    if (action === 'regenerate') {
      expect(props.onDismissLink).toHaveBeenCalledTimes(1)
      expect(regenerateLastConversationAssistant).toHaveBeenCalledWith('source')
      expect(branchConversationFromMessage).not.toHaveBeenCalled()
      expect(router.push).not.toHaveBeenCalled()
    } else {
      expect(branchConversationFromMessage).toHaveBeenCalledWith('source', 'answer')
      expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'draft', returnTo: 'chat' } })
      if (action === 'branch retry') expect(regenerateLastConversationAssistant).toHaveBeenCalledWith('draft')
      else expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    }
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['current', 'restored', 'switched'] as const)('reports a branch retry failure only in the selected draft (%s)', async state => {
  const { props } = fixture('branch retry')
  const pending = Promise.withResolvers<void>()
  jest.mocked(props.dialog.confirm).mockResolvedValueOnce(true)
  jest.mocked(branchConversationFromMessage).mockImplementationOnce(() => {
    mockChatState.currentId = 'draft'
    return 'draft'
  })
  jest.mocked(regenerateLastConversationAssistant).mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'branch retry' }))
    expect(regenerateLastConversationAssistant).toHaveBeenCalledWith('draft')
    if (state === 'restored') await withConversationStoreRestore(async () => undefined)
    if (state === 'switched') mockChatState.currentId = 'source'
    await act(() => pending.reject(new Error('Synthetic branch retry failure')))
    expect(props.dialog.toast).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
  } finally { await view.unmount() }
})

it('does not open a confirmation or retry the latest answer during restore', async () => {
  const { props } = fixture('latest retry')
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await withConversationStoreRestore(async () => {
      for (const action of actions) await fireEvent.press(view.getByRole('button', { name: action }))
    })
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(retryConversationMessage).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(actions)('does not start %s from a retired page callback', async action => {
  const { props, controller, original } = fixture(action)
  controller.abort()
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: action }))
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(retryConversationMessage).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
    expect(JSON.stringify(mockChatState)).toBe(original)
  } finally { await view.unmount() }
})

it.each(actions)('keeps the current %s confirmation failure visible', async action => {
  const { props } = fixture(action)
  jest.mocked(props.dialog.confirm).mockRejectedValueOnce(new Error('Synthetic current confirmation failure'))
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: action }))
    const title = action === 'regenerate' ? 'chat.regenerateFailed' : action === 'branch' ? 'messageBubble.branchChatFailed' : 'chat.retryFailed'
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title, tone: 'danger' }))
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('retries the latest interrupted answer once without opening a branch confirmation', async () => {
  const { props, original } = fixture('latest retry')
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'branch retry' }))
    expect(retryConversationMessage).toHaveBeenCalledTimes(1)
    expect(retryConversationMessage).toHaveBeenCalledWith('source', 'answer')
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
    expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
    expect(JSON.stringify(mockChatState)).toBe(original)
  } finally { await view.unmount() }
})

it.each(['latest retry', 'regenerate'] as const)('keeps a failed save from a stopped %s out of the next attempt', async action => {
  const { props } = fixture(action)
  const source = mockChatState.conversations[0]
  if (action === 'regenerate') props.message.status = 'done'
  jest.mocked(props.dialog.confirm).mockResolvedValue(true)
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>()
  const start = jest.mocked(action === 'regenerate' ? regenerateLastConversationAssistant : retryConversationMessage)
  start.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const failure = new Error('Synthetic delayed save failure')
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    const button = view.getByRole('button', { name: action === 'regenerate' ? action : 'branch retry' })
    await fireEvent.press(button)
    source.messages.push({ ...props.message, id: 'stopped', answerVersionOf: 'answer', status: 'cancelled' })
    await fireEvent.press(button)
    expect(start).toHaveBeenCalledTimes(2)
    source.messages.push({ ...props.message, id: 'current', answerVersionOf: 'answer', status: 'error' })
    await act(() => first.reject(failure))
    expect(props.dialog.toast).not.toHaveBeenCalled()
    await act(() => second.reject(failure))
    expect(props.dialog.toast).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({
      title: action === 'regenerate' ? 'chat.regenerateFailed' : 'chat.retryFailed', tone: 'danger',
    }))
  } finally { first.resolve(); second.resolve(); await view.unmount() }
})

it.each(['current', 'retired', 'restored'] as const)('shows a latest-answer retry failure only in the original chat (%s)', async state => {
  const { props, controller } = fixture('latest retry')
  const pending = Promise.withResolvers<void>()
  jest.mocked(retryConversationMessage).mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'branch retry' }))
    if (state === 'retired') controller.abort()
    if (state === 'restored') await withConversationStoreRestore(async () => undefined)
    await act(() => pending.reject(new Error('Synthetic delayed retry failure')))
    expect(retryConversationMessage).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledTimes(state === 'current' ? 1 : 0)
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

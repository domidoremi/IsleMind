import { act, fireEvent, render } from '@testing-library/react-native'
import { router } from 'expo-router'
import { regenerateLastConversationAssistant, retryConversationMessage } from '@/presentation/features/conversations/conversationControlCommand'
import { branchConversationFromMessage } from '@/presentation/features/conversations/conversationMessageActionCommand'
import type { Conversation } from '@/types/chatContracts'
import { ChatActiveMessageItem, type ChatActiveMessageItemProps } from './ChatActiveMessageItem'

const mockChatState = { conversations: [] as Conversation[], draftConversationIds: new Set<string>(),
  selectAnswerVersion: jest.fn(async (_conversationId: string, _messageId: string) => {}) }
let mockBubbleActions: Record<'regenerate' | 'branch' | 'branch retry', () => void>
let mockSelectAnswer: () => void
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/store/chatStore', () => ({ useChatStore: Object.assign(
  (select: (state: typeof mockChatState) => unknown) => select(mockChatState), { getState: () => mockChatState },
) }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: object) => unknown) => select({ providers: [] }) }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ resolveProviderBrand: () => undefined }))
jest.mock('@/bootstrap/contentReporting', () => ({ contentReporting: { configuration: null } }))
jest.mock('@/services/speech', () => ({ speakText: jest.fn() }))
jest.mock('@/modules/conversations', () => jest.requireActual('@/modules/conversations/domain/conversationAnswerVersions'))
jest.mock('@/presentation/features/conversations/conversationControlCommand', () => ({
  regenerateLastConversationAssistant: jest.fn(async () => {}), retryConversationMessage: jest.fn(async () => {}),
  resumePausedConversationMessage: jest.fn(), stopConversationMessage: jest.fn(),
}))
jest.mock('@/presentation/features/conversations/conversationMessageActionCommand', () => ({ branchConversationFromMessage: jest.fn(() => 'draft') }))
jest.mock('./chatMessageBubbleActions', () => ({}))
jest.mock('./AnswerVersionNavigator', () => ({ AnswerVersionNavigator: ({ group, onSelect }: {
  group: { messages: Conversation['messages'] }; onSelect: (message: Conversation['messages'][number]) => void
}) => {
  const { Pressable } = require('react-native')
  mockSelectAnswer = () => onSelect(group.messages[0])
  return <Pressable accessibilityRole="button" accessibilityLabel="Select saved answer" onPress={mockSelectAnswer} />
} }))
jest.mock('./ChatMessageFocusNotice', () => ({ ChatMessageFocusNotice: () => null }))
jest.mock('./MessageBubble', () => ({ MessageBubble: ({ message, onRegenerate, onBranch, onRetry }: {
  message: Conversation['messages'][number]; onRegenerate: () => void
  onBranch: (message: Conversation['messages'][number]) => void; onRetry: (message: Conversation['messages'][number]) => void
}) => {
  const { Pressable } = require('react-native')
  mockBubbleActions = { regenerate: onRegenerate, branch: () => onBranch(message), 'branch retry': () => onRetry(message) }
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel="regenerate" onPress={onRegenerate} />
    <Pressable accessibilityRole="button" accessibilityLabel="branch" onPress={() => onBranch(message)} />
    <Pressable accessibilityRole="button" accessibilityLabel="branch retry" onPress={() => onRetry(message)} />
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
  jest.mocked(retryConversationMessage).mockResolvedValue(undefined)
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

it('does not start answer selection from an expired page', async () => {
  const { props, controller } = answerSelectionFixture()
  controller.abort()
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'Select saved answer' }))
    expect(mockChatState.selectAnswerVersion).not.toHaveBeenCalled()
    expect(props.onActionMessageChange).not.toHaveBeenCalled()
    expect(props.onDismissLink).not.toHaveBeenCalled()
    expect(props.dialog.toast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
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

it.each(actions.flatMap(action => (['accept', 'reject'] as const).map(outcome => ({ action, outcome }))))(
  'ignores a delayed $outcome for $action after its page lifetime ends and returns', async ({ action, outcome }) => {
    const { props, controller, original } = fixture(action)
    let accept!: (value: boolean) => void, reject!: (error: Error) => void
    jest.mocked(props.dialog.confirm).mockImplementationOnce(() => new Promise((resolve, fail) => { accept = resolve; reject = fail }))
    const view = await render(<ChatActiveMessageItem {...props} />)
    try {
      const oldPress = mockBubbleActions[action]
      await fireEvent.press(view.getByRole('button', { name: action }))
      expect(props.dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
      controller.abort()
      const current = new AbortController()
      await view.rerender(<ChatActiveMessageItem {...props} getMessageActionSignal={() => current.signal} />)
      await act(async () => {
        if (outcome === 'accept') accept(true)
        else reject(new Error('Synthetic delayed confirmation failure'))
      })
      await act(() => oldPress())
      expect(props.dialog.confirm).toHaveBeenCalledTimes(1)
      expect(regenerateLastConversationAssistant).not.toHaveBeenCalled()
      expect(retryConversationMessage).not.toHaveBeenCalled()
      expect(branchConversationFromMessage).not.toHaveBeenCalled()
      expect(router.push).not.toHaveBeenCalled()
      expect(props.onDismissLink).not.toHaveBeenCalled()
      expect(props.dialog.toast).not.toHaveBeenCalled()
      expect(JSON.stringify(mockChatState)).toBe(original)
      await fireEvent.press(view.getByRole('button', { name: action }))
      expect(props.dialog.confirm).toHaveBeenCalledTimes(2)
      expect(props.dialog.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ signal: current.signal }))
    } finally { await view.unmount() }
  },
)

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

it.each([false, true])('shows a latest-answer retry failure only while its page remains active (retired: %s)', async retired => {
  const { props, controller } = fixture('latest retry')
  let reject!: (error: Error) => void
  jest.mocked(retryConversationMessage).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  const view = await render(<ChatActiveMessageItem {...props} />)
  try {
    await fireEvent.press(view.getByRole('button', { name: 'branch retry' }))
    if (retired) controller.abort()
    await act(() => reject(new Error('Synthetic delayed retry failure')))
    expect(retryConversationMessage).toHaveBeenCalledTimes(1)
    expect(props.dialog.toast).toHaveBeenCalledTimes(retired ? 0 : 1)
    expect(props.dialog.confirm).not.toHaveBeenCalled()
    expect(branchConversationFromMessage).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

import { act, fireEvent, render } from '@testing-library/react-native'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'
import type { Conversation, Message } from '@/types/chatContracts'
import { ChatActiveStatusLayer, type ChatActiveStatusLayerProps } from './ChatActiveStatusLayer'
import { pushChatSettingsRoute } from './chatSettingsRoutes'
import { cancelConversationTask, type ConversationTaskCancellationOutcome } from './conversationTaskState'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isLiquidGlass: false }
} }))
jest.mock('@/components/navigation/AnimatedNavigationIcon', () => ({ AnimatedNavigationIcon: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: jest.fn() }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: require('react-native').Pressable }))
jest.mock('./chatSettingsRoutes', () => ({ pushChatSettingsRoute: jest.fn() }))
jest.mock('@/store/chatStore', () => ({
  useChatStore: require('zustand').create((set: (patch: object) => void) => ({
    error: null,
    setError: jest.fn((error: string | null) => set({ error })),
  })),
}))
jest.mock('./ProgramErrorBanner', () => {
  const { Pressable: MockPressable, Text, View } = require('react-native')
  return { ProgramErrorBanner: ({ message, onDismiss }: { message: string; onDismiss: () => void }) => (
    <View accessibilityRole="alert"><Text>{message}</Text><MockPressable accessibilityRole="button" accessibilityLabel="Dismiss" onPress={onDismiss} /></View>
  ) }
})
jest.mock('./ConversationTaskStatusCard', () => {
  const { Pressable: MockPressable } = require('react-native')
  return { ConversationTaskStatusCard: ({ onCancel, cancelling }: { onCancel: () => void; cancelling: boolean }) => (
    <MockPressable accessibilityRole="button" accessibilityLabel="Cancel task" disabled={cancelling} onPress={() => { onCancel() }} />
  ) }
})
jest.mock('./conversationTaskState', () => ({ cancelConversationTask: jest.fn() }))

const failure = 'Local fixture returned HTTP 503'
const message: Message = { id: 'answer', role: 'assistant', content: failure, status: 'error', timestamp: 1 }
const conversation = { id: 'chat', messages: [message] } as Conversation
const task = { id: 'task', conversationId: conversation.id } as NonNullable<ChatActiveStatusLayerProps['primaryConversationTask']>
const props: ChatActiveStatusLayerProps = {
  conversation, providerHealth: null, latestCompression: null, compactViewport: true,
  visualTopInset: 0, topChromeInset: 0, chromeHeight: 0, providerHealthTopOffset: 0,
  onProviderHealthHeight: jest.fn(),
  activeConversationTaskCount: 0, primaryConversationTask: undefined, primaryConversationTaskMessage: undefined,
  goSettings: jest.fn(), markChromeActive: jest.fn(), setShowOptions: jest.fn(), setComposerPanel: jest.fn(),
  confirmActionFromMessage: jest.fn(), repairAgentEvidenceFromMessage: jest.fn(), safeStopMessage: jest.fn(),
}

beforeEach(() => {
  useChatStore.setState({ currentId: conversation.id, error: null })
  jest.mocked(cancelConversationTask).mockReset()
  jest.clearAllMocks()
})

const warning = { title: 'Connection issue', description: 'Check your connection', inheritedExpired: false }

it('names the recovery action and opens the affected connection, preserving its exact identity', async () => {
  const health = { ...warning, code: 'missing_key' as const, providerId: 'member%2Fname' }
  const view = await render(<ChatActiveStatusLayer {...props} conversation={{ ...conversation, providerId: 'other' }} providerHealth={health} />)
  const action = view.getByRole('button', { name: /Connection issue.*chat.configure/ })
  expect(action.props.accessibilityHint).toBe(warning.description)
  await fireEvent.press(action)
  expect(pushChatSettingsRoute).toHaveBeenCalledWith('/settings/providers', { providerId: 'member%252Fname', tab: 'connection' })
  expect(props.goSettings).not.toHaveBeenCalled()
})

it('keeps settings reachable when the affected connection cannot be linked', async () => {
  const view = await render(<ChatActiveStatusLayer {...props} providerHealth={{ ...warning, code: 'missing_key' }} />)
  await fireEvent.press(view.getByText('chat.configure'))
  expect(props.goSettings).toHaveBeenCalledTimes(1)
  expect(pushChatSettingsRoute).not.toHaveBeenCalled()
})

it.each(['provider_missing', 'model_unavailable'] as const)('keeps model selection in the chat for %s', async code => {
  const view = await render(<ChatActiveStatusLayer {...props} providerHealth={{ ...warning, code, providerId: 'other' }} />)
  await fireEvent.press(view.getByRole('button', { name: /Connection issue.*chat.switchModel/ }))
  expect(props.setShowOptions).toHaveBeenCalledWith(true)
  expect(props.goSettings).not.toHaveBeenCalled()
  expect(pushChatSettingsRoute).not.toHaveBeenCalled()
})

it('reports the actual connection warning height and releases the reserved space when hidden', async () => {
  const health = { ...warning, code: 'provider_missing' as const }
  const view = await render(<ChatActiveStatusLayer {...props} providerHealth={health} />)
  await fireEvent(view.getByTestId('chat-provider-health-banner'), 'layout', { nativeEvent: { layout: { height: 83.5 } } })
  expect(props.onProviderHealthHeight).toHaveBeenLastCalledWith(84)
  await view.rerender(<ChatActiveStatusLayer {...props} providerHealth={null} />)
  expect(props.onProviderHealthHeight).toHaveBeenLastCalledWith(0)
})

it.each(['error', 'cancelled'] as const)('does not resurrect a projected %s when retry removes its message', async status => {
  useChatStore.setState({ error: failure })
  const failedConversation = { ...conversation, messages: [{ ...message, status, content: ` ${failure} ` }] }
  const view = await render(<ChatActiveStatusLayer {...props} conversation={failedConversation} />)
  expect(view.queryByRole('alert')).toBeNull()
  expect(useChatStore.getState().error).toBeNull()
  await view.rerender(<ChatActiveStatusLayer {...props} conversation={{ ...conversation, messages: [] }} />)
  await view.rerender(<ChatActiveStatusLayer {...props} conversation={{ ...conversation, messages: [{ ...message, status: 'done', content: 'Recovered' }] }} />)
  expect(view.queryByRole('alert')).toBeNull()
  expect(failedConversation.messages[0].status).toBe(status)
})

it('removes only the same provisional banner when the message projection arrives later', async () => {
  useChatStore.setState({ error: failure })
  const view = await render(<ChatActiveStatusLayer {...props} conversation={{ ...conversation, messages: [] }} />)
  expect(view.getByText(failure)).toBeTruthy()
  await view.rerender(<ChatActiveStatusLayer {...props} />)
  expect(view.queryByRole('alert')).toBeNull()
  expect(useChatStore.getState().error).toBeNull()
})

it('keeps unrelated application errors latched through recovery until explicit dismissal', async () => {
  const storageError = 'Local storage write failed'
  useChatStore.setState({ error: storageError })
  const view = await render(<ChatActiveStatusLayer {...props} />)
  await act(() => useChatStore.getState().setError(null))
  await view.rerender(<ChatActiveStatusLayer {...props} conversation={{ ...conversation, messages: [{ ...message, status: 'done', content: 'Recovered' }] }} />)
  expect(view.getByText(storageError)).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
  expect(view.queryByRole('alert')).toBeNull()
})

it('does not mistake an ordinary answer or a partial text match for an error projection', async () => {
  useChatStore.setState({ error: failure })
  const view = await render(<ChatActiveStatusLayer {...props} conversation={{ ...conversation, messages: [
    { ...message, status: 'done' }, { ...message, id: 'user', role: 'user' },
    { ...message, id: 'other-failure', content: `${failure}: unrelated detail` },
  ] }} />)
  expect(view.getByText(failure)).toBeTruthy()
  expect(useChatStore.getState().error).toBe(failure)
})

it('keeps a failed cancellation visible and dismissible', async () => {
  jest.mocked(cancelConversationTask).mockResolvedValue('failed')
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  await fireEvent.press(view.getByRole('button', { name: 'Cancel task' }))
  expect(view.getByText('chat.stopFailedMessage')).toBeTruthy()
  await act(() => useChatStore.getState().setError(null))
  expect(view.getByText('chat.stopFailedMessage')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
  expect(view.queryByRole('alert')).toBeNull()
})

it('does not report a superseded activity cancellation as a failure', async () => {
  jest.mocked(cancelConversationTask).mockResolvedValue('superseded')
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  await fireEvent.press(view.getByRole('button', { name: 'Cancel task' }))
  expect(view.queryByRole('alert')).toBeNull()
  expect(useChatStore.getState().setError).not.toHaveBeenCalled()
  expect(view.getByRole('button', { name: 'Cancel task' })).toBeEnabled()
})

it('releases a superseded stop without showing a second error on the same task', async () => {
  const safeStopMessage: ChatActiveStatusLayerProps['safeStopMessage'] = async (_, onSuperseded) => {
    onSuperseded?.()
    return false
  }
  jest.mocked(cancelConversationTask).mockImplementationOnce(async ({ stopStreaming }) => {
    await stopStreaming(conversation.id)
    return 'failed'
  })
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} safeStopMessage={safeStopMessage} />)
  await fireEvent.press(view.getByRole('button', { name: 'Cancel task' }))
  expect(view.queryByRole('alert')).toBeNull()
  expect(useChatStore.getState().setError).not.toHaveBeenCalled()
  expect(view.getByRole('button', { name: 'Cancel task' })).toBeEnabled()
})

it.each(['task', 'conversation', 'restore'] as const)('allows a new cancellation immediately after a change of %s', async change => {
  const first = Promise.withResolvers<ConversationTaskCancellationOutcome>()
  const second = Promise.withResolvers<ConversationTaskCancellationOutcome>()
  jest.mocked(cancelConversationTask).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  const cancel = () => view.getByRole('button', { name: 'Cancel task' })
  await fireEvent.press(cancel())
  expect(cancel()).toBeDisabled()
  await fireEvent.press(cancel())
  expect(cancelConversationTask).toHaveBeenCalledTimes(1)

  const next = change === 'conversation' ? { ...conversation, id: 'other' } : conversation
  const nextTask = { ...task, id: change === 'task' ? 'other-task' : task.id, conversationId: next.id }
  if (change === 'restore') await withConversationStoreRestore(async () => undefined)
  useChatStore.setState({ currentId: next.id })
  await view.rerender(<ChatActiveStatusLayer {...props} conversation={next} primaryConversationTask={nextTask} />)
  expect(cancel()).toBeEnabled()
  await fireEvent.press(cancel())
  expect(cancelConversationTask).toHaveBeenCalledTimes(2)
  expect(cancelConversationTask).toHaveBeenLastCalledWith(expect.objectContaining({ conversation: next, task: nextTask }))
  await act(() => first.resolve('failed'))
  expect(useChatStore.getState().setError).not.toHaveBeenCalled()
  expect(view.queryByRole('alert')).toBeNull()
  expect(cancel()).toBeDisabled()
  await act(() => second.reject(new Error('Current cancellation failed')))
  expect(view.getByText('chat.stopFailedMessage')).toBeTruthy()
  expect(useChatStore.getState().setError).toHaveBeenCalledTimes(1)
  await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
  expect(cancel()).toBeEnabled()
})

it.each(['removed', 'unmounted', 'switched', 'restored', 'covered'] as const)('ignores late task cancellation errors when %s', async change => {
  const pending = Promise.withResolvers<ConversationTaskCancellationOutcome>()
  jest.mocked(cancelConversationTask).mockReturnValueOnce(pending.promise)
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  await fireEvent.press(view.getByRole('button', { name: 'Cancel task' }))
  if (change === 'unmounted') await view.unmount()
  if (change === 'removed') await view.rerender(<ChatActiveStatusLayer {...props} />)
  if (change === 'covered') await view.rerender(<ChatActiveStatusLayer {...props} active={false} primaryConversationTask={task} />)
  if (change === 'switched') useChatStore.setState({ currentId: 'other' })
  if (change === 'restored') await withConversationStoreRestore(async () => undefined)
  await act(() => pending.reject(new Error('Previous cancellation failed')))
  expect(useChatStore.getState().setError).not.toHaveBeenCalled()
  if (change !== 'unmounted') expect(view.queryByRole('alert')).toBeNull()
})

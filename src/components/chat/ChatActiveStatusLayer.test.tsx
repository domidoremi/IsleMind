import { act, fireEvent, render, within } from '@testing-library/react-native'
import { View } from 'react-native'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore, type ChatErrorOwner } from '@/store/chatStore'
import type { Conversation, Message } from '@/types/chatContracts'
import { ChatActiveStatusLayer, type ChatActiveStatusLayerProps } from './ChatActiveStatusLayer'
import { pushChatSettingsRoute } from './chatSettingsRoutes'
import { CompressionBanner } from './ChatStatusBanners'
import { ConversationTaskStatusCard } from './ConversationTaskStatusCard'
import { ProgramErrorBanner } from './ProgramErrorBanner'
import { cancelConversationTask, type ConversationTaskCancellationOutcome } from './conversationTaskState'

let mockTheme = 'minimal'
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => {
  if (key === 'chat.taskCardCancel') return 'Cancel task'
  if (key === 'chat.programErrorDismissAccessibilityLabel') return 'Dismiss'
  return key
} }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', mockTheme)
  return { colors, design: colors.design, canonicalThemeId: mockTheme, isLiquidGlass: mockTheme === 'liquid-glass' }
} }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable } = require('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: ({ onPress, ...props }: { onPress: () => void }) => (
    <Pressable {...props} onPress={() => { onPress() }} />
  ) }
})
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/AppLoadingIndicator', () => ({ AppLoadingIndicator: () => null }))
jest.mock('./chatSettingsRoutes', () => ({ pushChatSettingsRoute: jest.fn() }))
jest.mock('@/store/chatStore', () => ({
  useChatStore: require('zustand').create((set: (patch: object) => void) => ({
    error: null,
    setError: jest.fn((error: string | null, errorOwner?: ChatErrorOwner) => set({ error, errorOwner })),
  })),
}))
jest.mock('@/components/navigation/AnimatedNavigationIcon', () => ({ AnimatedNavigationIcon: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: jest.fn() }))
jest.mock('./ChatStatusBanners', () => ({
  CompressionBanner: jest.fn(jest.requireActual('./ChatStatusBanners').CompressionBanner),
  ConversationHealthBanner: jest.fn(jest.requireActual('./ChatStatusBanners').ConversationHealthBanner),
}))
jest.mock('./ProgramErrorBanner', () => ({ ProgramErrorBanner: jest.fn(jest.requireActual('./ProgramErrorBanner').ProgramErrorBanner) }))
jest.mock('./ConversationTaskStatusCard', () => ({
  ConversationTaskStatusCard: jest.fn(jest.requireActual('./ConversationTaskStatusCard').ConversationTaskStatusCard),
}))
jest.mock('./conversationTaskState', () => ({ cancelConversationTask: jest.fn() }))

const failure = 'Local fixture returned HTTP 503'
const message: Message = { id: 'answer', role: 'assistant', content: failure, status: 'error', timestamp: 1 }
const conversation = { id: 'chat', messages: [message] } as Conversation
const task = { id: 'task', conversationId: conversation.id } as NonNullable<ChatActiveStatusLayerProps['primaryConversationTask']>
const compression: NonNullable<ChatActiveStatusLayerProps['latestCompression']> = {
  messageId: 'first', mode: 'local', titleKey: 'chat.compressionBannerLocalTitle', messageKey: 'chat.compressionReasonLocalSummary',
  metadata: { sourceTokens: 900, compressedTokens: 100 }, savedTokens: 800,
}
const dialog = { notice: jest.fn(), hasPendingDialogs: jest.fn(() => false) }
const props: ChatActiveStatusLayerProps = {
  conversation, dialog, providerHealth: null, latestCompression: null, compactViewport: true,
  chromeAwareTopOffset: 8, providerHealthTopOffset: 0, taskCardTopOffset: 8,
  onProviderHealthHeight: jest.fn(), onTaskCardHeight: jest.fn(), onNoticeHeight: jest.fn(),
  activeConversationTaskCount: 0, primaryConversationTask: undefined, primaryConversationTaskMessage: undefined,
  goSettings: jest.fn(), markChromeActive: jest.fn(), setShowOptions: jest.fn(), setComposerPanel: jest.fn(),
  confirmActionFromMessage: jest.fn(), repairAgentEvidenceFromMessage: jest.fn(), safeStopMessage: jest.fn(),
}

beforeEach(() => {
  mockTheme = 'minimal'
  useChatStore.setState({ currentId: conversation.id, error: null, errorOwner: undefined })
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

it('keeps the workflow controls below a connection warning and returns them to the chrome when it clears', async () => {
  const health = { code: 'provider_missing' } as NonNullable<ChatActiveStatusLayerProps['providerHealth']>
  const running = { ...props, primaryConversationTask: task, chromeAwareTopOffset: 106, taskCardTopOffset: 106, providerHealthTopOffset: 86 }
  const view = await render(<ChatActiveStatusLayer {...running} providerHealth={health} taskCardTopOffset={86 + 84 + 8} />)
  const cancel = () => view.getByRole('button', { name: 'Cancel task' })
  expect(view.getByTestId('chat-provider-health-banner')).toHaveStyle({ top: 86 })
  expect(view.getByTestId('chat-task-status-card')).toHaveStyle({ top: 178 })
  jest.mocked(cancelConversationTask).mockResolvedValue('superseded')
  await fireEvent.press(cancel())
  expect(cancelConversationTask).toHaveBeenCalledWith(expect.objectContaining({ task }))
  await view.rerender(<ChatActiveStatusLayer {...running} />)
  expect(view.getByTestId('chat-task-status-card')).toHaveStyle({ top: 106 })
})

it.each([
  ['minimal', true], ['monet', true], ['material', true], ['liquid-glass', true],
  ['animal-island-ui', true], ['minimal', false],
] as const)('measures and releases the %s workflow card (compact: %s)', async (theme, compactViewport) => {
  mockTheme = theme
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} compactViewport={compactViewport} />)
  expect(view.getByRole('button', { name: 'Cancel task' })).toHaveStyle({ width: 44, height: 44 })
  await fireEvent(view.getByTestId('chat-task-status-card'), 'layout', { nativeEvent: { layout: { height: 61.2 } } })
  expect(props.onTaskCardHeight).toHaveBeenLastCalledWith(62)
  await view.rerender(<ChatActiveStatusLayer {...props} />)
  expect(props.onTaskCardHeight).toHaveBeenLastCalledWith(0)
})

it('releases the task space while a program error replaces the card and measures again on dismissal', async () => {
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  await fireEvent(view.getByTestId('chat-task-status-card'), 'layout', { nativeEvent: { layout: { height: 81 } } })
  await act(() => useChatStore.getState().setError('Network unavailable'))
  expect(view.queryByTestId('chat-task-status-card')).toBeNull()
  expect(props.onTaskCardHeight).toHaveBeenLastCalledWith(0)
  expect(view.getByRole('alert', { name: 'chat.programErrorTitle. Network unavailable' })).toBeTruthy()
  await fireEvent(view.getByTestId('theme-error-state-minimal'), 'layout', { nativeEvent: { layout: { height: 72.5 } } })
  expect(props.onNoticeHeight).toHaveBeenLastCalledWith(73)
  await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
  expect(props.onNoticeHeight).toHaveBeenLastCalledWith(0)
  await fireEvent(view.getByTestId('chat-task-status-card'), 'layout', { nativeEvent: { layout: { height: 94 } } })
  expect(props.onTaskCardHeight).toHaveBeenLastCalledWith(94)
})

it('uses the visible notice height as a compression summary gives way to an error or connection warning', async () => {
  const latestCompression = compression
  const screen = await render(<ChatActiveStatusLayer {...props} latestCompression={latestCompression} />)
  const measureSummary = (height: number) => fireEvent(screen.getByTestId('chat-compression-banner'), 'layout', { nativeEvent: { layout: { height } } })
  await measureSummary(47.4)
  expect(props.onNoticeHeight).toHaveBeenLastCalledWith(48)
  await act(() => useChatStore.getState().setError('Storage offline'))
  expect(screen.queryByTestId('chat-compression-banner')).toBeNull()
  await fireEvent(screen.getByTestId('theme-error-state-minimal'), 'layout', { nativeEvent: { layout: { height: 82 } } })
  expect(props.onNoticeHeight).toHaveBeenLastCalledWith(82)
  await fireEvent.press(screen.getByRole('button', { name: 'Dismiss' }))
  await measureSummary(60)
  expect(props.onNoticeHeight).toHaveBeenLastCalledWith(60)
  const health = { code: 'provider_missing' } as NonNullable<ChatActiveStatusLayerProps['providerHealth']>
  await screen.rerender(<ChatActiveStatusLayer {...props} latestCompression={latestCompression} providerHealth={health} />)
  expect(screen.queryByTestId('chat-compression-banner')).toBeNull()
  expect(props.onNoticeHeight).toHaveBeenLastCalledWith(0)
  expect(screen.getByTestId('chat-provider-health-banner')).toBeTruthy()
})

it('opens only the displayed answer details and ignores another press while a dialog is open', async () => {
  const view = await render(<ChatActiveStatusLayer {...props} latestCompression={compression} />)
  const button = () => view.getByRole('button', { name: compression.titleKey })
  await fireEvent.press(button())
  expect(dialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: compression.titleKey,
    message: expect.stringContaining('chat.contextCapacity.estimatedOnly'), signal: expect.anything() }))
  const first = dialog.notice.mock.calls[0][0]
  await view.rerender(<ChatActiveStatusLayer {...props} latestCompression={{ ...compression, metadata: { ...compression.metadata } }} />)
  expect(first.signal.aborted).toBe(false)
  dialog.hasPendingDialogs.mockReturnValueOnce(true)
  await fireEvent.press(button())
  expect(dialog.notice).toHaveBeenCalledTimes(1)
  await view.rerender(<ChatActiveStatusLayer {...props} latestCompression={{ messageId: 'next', mode: 'remote', metadata: {},
    titleKey: 'chat.compressionBannerRemoteTitle', messageKey: 'chatRunner.trace.compactRemoteEligible' }} />)
  expect(first.signal.aborted).toBe(true)
  await fireEvent.press(view.getByRole('button', { name: 'chat.compressionBannerRemoteTitle' }))
  expect(dialog.notice).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'chatRunner.trace.compactRemoteEligible' }))
})

it.each(['version', 'updated', 'task', 'covered', 'switched', 'restored', 'unmounted'] as const)(
  'retires compression details and drops a delayed press when %s', async change => {
    const current = { ...props, latestCompression: compression }
    const view = await render(<ChatActiveStatusLayer {...current} />)
    const open = jest.mocked(CompressionBanner).mock.calls[0][0].onOpenDetails
    await act(() => open())
    expect(dialog.notice).toHaveBeenCalledTimes(1)
    const { signal } = dialog.notice.mock.calls[0][0]
    if (change === 'version') await view.rerender(<ChatActiveStatusLayer {...current} latestCompression={{ ...compression, messageId: 'other' }} />)
    if (change === 'updated') await view.rerender(<ChatActiveStatusLayer {...current} latestCompression={{ ...compression, messageKey: 'chat.compressionReasonApplicationSummaryFallback' }} />)
    if (change === 'task') await view.rerender(<ChatActiveStatusLayer {...current} primaryConversationTask={task} />)
    if (change === 'covered') {
      await view.rerender(<ChatActiveStatusLayer {...current} active={false} />)
      await view.rerender(<ChatActiveStatusLayer {...current} active />)
    }
    if (change === 'switched') await act(() => useChatStore.setState({ currentId: 'other' }))
    if (change === 'restored') await act(async () => { await withConversationStoreRestore(async () => undefined) })
    if (change === 'unmounted') await view.unmount()
    expect(signal.aborted).toBe(true)
    await act(() => open())
    expect(dialog.notice).toHaveBeenCalledTimes(1)
  },
)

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

it('does not latch a dismissed foreground stop error over the returning task', async () => {
  const running = { ...props, primaryConversationTask: task }
  const other = { ...conversation, id: 'foreground' }
  useChatStore.setState({ currentId: other.id })
  jest.mocked(cancelConversationTask).mockResolvedValue('failed')
  const view = await render(<>
    <ChatActiveStatusLayer {...running} active={false} />
    <View testID="foreground">
      <ChatActiveStatusLayer {...running} conversation={other} primaryConversationTask={{ ...task, conversationId: other.id }} />
    </View>
  </>)
  const foreground = within(view.getByTestId('foreground'))
  await fireEvent.press(foreground.getByRole('button', { name: 'Cancel task' }))
  expect(foreground.getByText('chat.stopFailedMessage')).toBeTruthy()
  await fireEvent.press(foreground.getByRole('button', { name: 'Dismiss' }))
  expect(useChatStore.getState().error).toBeNull()
  useChatStore.setState({ currentId: conversation.id })
  await view.rerender(<><ChatActiveStatusLayer {...running} active /></>)
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.getByRole('button', { name: 'Cancel task' })).toBeEnabled()
})

it('leaves a matching foreground error alone until its own message is visible', async () => {
  useChatStore.setState({ error: failure })
  const view = await render(<ChatActiveStatusLayer {...props} active={false} />)
  expect(useChatStore.getState().error).toBe(failure)
  expect(useChatStore.getState().setError).not.toHaveBeenCalled()
  await view.rerender(<ChatActiveStatusLayer {...props} active />)
  expect(useChatStore.getState().error).toBeNull()
  expect(view.queryByRole('alert')).toBeNull()
})

it('preserves its own undismissed error while covered and reads a current error on return', async () => {
  useChatStore.setState({ error: 'Local write failed' })
  const view = await render(<ChatActiveStatusLayer {...props} />)
  await view.rerender(<ChatActiveStatusLayer {...props} active={false} />)
  await act(() => useChatStore.getState().setError('Other page'))
  await act(() => useChatStore.getState().setError(null))
  await view.rerender(<ChatActiveStatusLayer {...props} active />)
  expect(view.getByText('Local write failed')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
  await view.rerender(<ChatActiveStatusLayer {...props} active={false} />)
  await act(() => useChatStore.getState().setError('Storage offline'))
  expect(view.queryByRole('alert')).toBeNull()
  await view.rerender(<ChatActiveStatusLayer {...props} active />)
  expect(view.getByText('Storage offline')).toBeTruthy()
})

it('does not let an earlier dismiss action close a replacement error', async () => {
  useChatStore.setState({ error: 'First error' })
  const view = await render(<ChatActiveStatusLayer {...props} />)
  const dismissFirst = jest.mocked(ProgramErrorBanner).mock.calls[0][0].onDismiss
  await act(() => useChatStore.getState().setError('Second error'))
  await act(() => dismissFirst())
  expect(view.getByText('Second error')).toBeTruthy()
  expect(useChatStore.getState().error).toBe('Second error')
})

it.each(['covered', 'refocused', 'unmounted'] as const)('ignores an old press on a same-text notice after the page is %s', async change => {
  useChatStore.setState({ error: 'Storage offline' })
  const view = await render(<ChatActiveStatusLayer {...props} />)
  const dismiss = jest.mocked(ProgramErrorBanner).mock.calls[0][0].onDismiss
  if (change === 'unmounted') await view.unmount()
  else await view.rerender(<ChatActiveStatusLayer {...props} active={false} />)
  if (change === 'refocused') await view.rerender(<ChatActiveStatusLayer {...props} active />)
  await act(() => dismiss())
  expect(useChatStore.getState().error).toBe('Storage offline')
  if (change === 'refocused') {
    await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
    expect(useChatStore.getState().error).toBeNull()
  }
})

it('keeps a new store error written just before the previous warning is dismissed', async () => {
  useChatStore.setState({ error: 'First error' })
  const view = await render(<ChatActiveStatusLayer {...props} />)
  const dismiss = jest.mocked(ProgramErrorBanner).mock.calls[0][0].onDismiss
  await act(() => {
    useChatStore.getState().setError('Second error')
    dismiss()
  })
  expect(view.getByText('Second error')).toBeTruthy()
  expect(useChatStore.getState().error).toBe('Second error')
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

it.each(['switch', 'remount', 'local notice', 'restore'] as const)(
  'keeps an undismissed stop failure off the next conversation task after %s', async change => {
    jest.mocked(cancelConversationTask).mockResolvedValueOnce('failed').mockResolvedValueOnce('superseded')
    const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
    const cancel = () => view.getByRole('button', { name: 'Cancel task' })
    await fireEvent.press(cancel())
    expect(view.getByText('chat.stopFailedMessage')).toBeTruthy()

    if (change === 'local notice') await act(() => useChatStore.getState().setError(null))
    if (change === 'restore') await act(() => withConversationStoreRestore(async () => undefined))
    const next = change === 'restore' ? conversation : { ...conversation, id: 'other' }
    const nextTask = { ...task, conversationId: next.id }
    useChatStore.setState({ currentId: next.id })
    await view.rerender(<ChatActiveStatusLayer {...props} key={change === 'remount' ? 'next' : undefined}
      conversation={next} primaryConversationTask={nextTask} />)

    expect(view.queryByText('chat.stopFailedMessage')).toBeNull()
    expect(cancel()).toBeEnabled()
    await fireEvent.press(cancel())
    expect(cancelConversationTask).toHaveBeenCalledTimes(2)
    expect(cancelConversationTask).toHaveBeenLastCalledWith(expect.objectContaining({ conversation: next, task: nextTask }))
  },
)

it('does not clear a same-text application error with the previous stop notice', async () => {
  jest.mocked(cancelConversationTask).mockResolvedValueOnce('failed')
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  await fireEvent.press(view.getByRole('button', { name: 'Cancel task' }))
  const dismiss = jest.mocked(ProgramErrorBanner).mock.calls[0][0].onDismiss
  await act(() => {
    useChatStore.getState().setError('chat.stopFailedMessage')
    dismiss()
  })
  expect(useChatStore.getState().error).toBe('chat.stopFailedMessage')
  expect(view.getByText('chat.stopFailedMessage')).toBeTruthy()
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

it.each(['replacement', 'restore', 'refocus', 'notice', 'unmount'] as const)(
  'drops a queued cancel from an earlier task card after %s', async change => {
    const running = { ...task, messageId: message.id }
    const safeStopMessage = jest.fn(async () => true)
    const current = { ...props, safeStopMessage, primaryConversationTask: running,
      conversation: { ...conversation, messages: [{ ...message, status: 'streaming' as const }] } }
    jest.mocked(cancelConversationTask).mockImplementation(
      jest.requireActual<typeof import('./conversationTaskState')>('./conversationTaskState').cancelConversationTask,
    )
    const view = await render(<ChatActiveStatusLayer {...current} />)
    const earlier = jest.mocked(ConversationTaskStatusCard).mock.calls[0][0].onCancel
    const next = change === 'replacement' ? { ...running, id: 'next-task' } : running
    if (change === 'unmount') await view.unmount()
    else {
      if (change === 'restore') await act(() => withConversationStoreRestore(async () => undefined))
      if (change === 'refocus') await view.rerender(<ChatActiveStatusLayer {...current} active={false} />)
      if (change === 'notice') {
        await act(() => useChatStore.getState().setError('Storage offline'))
        await fireEvent.press(view.getByRole('button', { name: 'Dismiss' }))
      }
      await view.rerender(<ChatActiveStatusLayer {...current} primaryConversationTask={next} />)
    }
    await act(() => earlier())
    expect(safeStopMessage).not.toHaveBeenCalled()
    expect(cancelConversationTask).not.toHaveBeenCalled()
    if (change === 'unmount') return
    await fireEvent.press(view.getByRole('button', { name: 'Cancel task' }))
    expect(cancelConversationTask).toHaveBeenCalledWith(expect.objectContaining({ task: next }))
    expect(safeStopMessage).toHaveBeenCalledTimes(1)
  },
)

it('keeps a queued cancel through a progress update and uses the latest message status', async () => {
  const running = { ...task, messageId: message.id }
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={running}
    conversation={{ ...conversation, messages: [{ ...message, status: 'streaming' }] }} />)
  const earlier = jest.mocked(ConversationTaskStatusCard).mock.calls[0][0].onCancel
  const progress = { ...running, progress: 0.9 }
  await view.rerender(<ChatActiveStatusLayer {...props} primaryConversationTask={progress} />)
  jest.mocked(cancelConversationTask).mockResolvedValue('superseded')
  await act(() => earlier())
  expect(cancelConversationTask).toHaveBeenCalledTimes(1)
  expect(cancelConversationTask).toHaveBeenCalledWith(expect.objectContaining({ conversation, task: progress }))
})

it.each(['task', 'conversation', 'restore'] as const)('allows a new cancellation immediately after a change of %s', async change => {
  const first = Promise.withResolvers<ConversationTaskCancellationOutcome>()
  const second = Promise.withResolvers<ConversationTaskCancellationOutcome>()
  jest.mocked(cancelConversationTask).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const view = await render(<ChatActiveStatusLayer {...props} primaryConversationTask={task} />)
  const cancel = () => view.getByRole('button', { name: 'Cancel task' })
  await fireEvent.press(cancel())
  expect(cancel()).toBeDisabled()
  expect(cancel()).toHaveProp('accessibilityState', expect.objectContaining({ busy: true, disabled: true }))
  await fireEvent.press(cancel())
  expect(cancelConversationTask).toHaveBeenCalledTimes(1)

  const next = change === 'conversation' ? { ...conversation, id: 'other' } : conversation
  const nextTask = { ...task, id: change === 'task' ? 'other-task' : task.id, conversationId: next.id }
  if (change === 'restore') await act(() => withConversationStoreRestore(async () => undefined))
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
  if (change === 'restored') await act(() => withConversationStoreRestore(async () => undefined))
  await act(() => pending.reject(new Error('Previous cancellation failed')))
  expect(useChatStore.getState().setError).not.toHaveBeenCalled()
  if (change !== 'unmounted') expect(view.queryByRole('alert')).toBeNull()
})

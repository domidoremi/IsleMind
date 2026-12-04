import { act, fireEvent, render } from '@testing-library/react-native'
import { ChatConversationEmptyState, ChatSetupEmptyState } from './ChatEmptyState'
import type { ChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import { ChatContextDraftProvider, usePublishChatContextDraft, type ChatContextDraft } from './chatContextDraft'

let mockBoundary: unknown
let mockStarterPress: () => void
let mockFontScale = 1
beforeEach(() => { mockFontScale = 1 })
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({ useWorkspaceViewport: () => ({ width: 390, height: 844, scale: 3, fontScale: mockFontScale }) }))
function DraftPublisher({ draft }: { draft: ChatContextDraft }) { usePublishChatContextDraft(draft); return null }
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('@/components/navigation/AnimatedNavigationIcon', () => ({ AnimatedNavigationIcon: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ useNavigationTrigger: (trigger: unknown) => ({ trigger }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1, strong: 2 } }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: (props: any) => {
  const MockPressable = require('react-native').Pressable
  if (props.accessibilityLabel === 'chatPresentation.starters.ask.title') mockStarterPress = props.onPress
  return <MockPressable {...props} />
}, useIsleDialog: () => ({}) }))
jest.mock('./theme-experiences/ChatEmptyStateExperience', () => ({ ChatEmptyStateExperience: (props: any) => {
  mockBoundary = props.boundary
  return <>{props.intro}{props.boundary}{props.starter}{props.action}</>
} }))

it('keeps an empty conversation focused on the prompt, without mounting dormant capability scores', async () => {
  const policy = { entries: {}, unavailableCount: 0, generationUnavailableCount: 4, generationGateReadinessSummary: { ready: 0, total: 6 }, generationGateIds: [] } as unknown as ChatMultimodalPolicy
  const screen = await render(<ChatConversationEmptyState multimodalPolicy={policy} memoryStatus={{ active: 0, pending: 0 }}
    title="Ready" description="Ask a question" minHeight={200} onProviders={jest.fn()} onOpenMemory={jest.fn()} onOpenTools={jest.fn()} onApplyStarter={jest.fn()} />)
  expect(screen.getByText('Ready')).toBeTruthy()
  expect(mockBoundary).toBeNull()
  expect(screen.queryByTestId('chat-boundary-status-action')).toBeNull()
})

it.each([false, true])('keeps new-conversation setup free of dormant scores (configured=%s) while retaining setup actions', async configured => {
  const policy = {
    entries: Object.fromEntries(['image', 'camera', 'file', 'voice'].map(entry => [entry, { entry, available: configured, source: configured ? 'provider-capability-manifest' : 'provider-missing' }])),
    unavailableCount: configured ? 0 : 4, generationUnavailableCount: 4,
    generationGateReadinessSummary: { ready: 0, total: 6 }, generationGateIds: [],
  } as unknown as ChatMultimodalPolicy
  const onAction = jest.fn()
  const screen = await render(<ChatSetupEmptyState title="New conversation" multimodalPolicy={policy} memoryStatus={{ active: 0, pending: 0 }}
    {...(!configured ? { actionLabel: 'Connect a provider', glyph: 'provider-key' as const, onAction } : {})} />)
  expect(screen.getByText('New conversation')).toBeTruthy()
  expect(mockBoundary).toBeNull()
  expect(screen.queryByTestId('chat-boundary-status-action')).toBeNull()
  expect(onAction).not.toHaveBeenCalled()
  if (!configured) {
    await fireEvent.press(screen.getByRole('button', { name: 'Connect a provider' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  }
})

it('prepares one starter per empty draft and preserves text, attachments and hydration', async () => {
  const policy = { entries: {}, unavailableCount: 0, generationUnavailableCount: 4, generationGateReadinessSummary: { ready: 0, total: 6 }, generationGateIds: [] } as unknown as ChatMultimodalPolicy
  const apply = jest.fn()
  const tree = (draft: ChatContextDraft) => <ChatContextDraftProvider scopeKey="starter-chat">
    <DraftPublisher draft={draft} />
    <ChatConversationEmptyState multimodalPolicy={policy} memoryStatus={{ active: 0, pending: 0 }}
      title="Ready" description="Ask" minHeight={200} onProviders={jest.fn()} onOpenMemory={jest.fn()} onOpenTools={jest.fn()} onApplyStarter={apply} />
  </ChatContextDraftProvider>
  const screen = await render(tree({ ready: false, text: '', attachmentCount: 0 }))
  const button = () => screen.getByRole('button', { name: 'chatPresentation.starters.ask.title' })
  expect(button()).toBeDisabled()
  await screen.rerender(tree({ ready: true, text: 'My unsent draft', attachmentCount: 0 }))
  expect(button()).toBeDisabled()
  await screen.rerender(tree({ ready: true, text: '', attachmentCount: 1 }))
  expect(button()).toBeDisabled()
  await fireEvent.press(button())
  expect(apply).not.toHaveBeenCalled()
  await screen.rerender(tree({ ready: true, text: '', attachmentCount: 0 }))
  expect(button()).toBeEnabled()
  const press = mockStarterPress
  await act(() => { press(); press() })
  expect(apply).toHaveBeenCalledTimes(1)
  expect(apply).toHaveBeenLastCalledWith('chatPresentation.starters.ask.prompt', [], true)
  await screen.rerender(tree({ ready: true, text: 'Prepared starter', attachmentCount: 0 }))
  expect(button()).toBeDisabled()
  await act(() => press())
  expect(apply).toHaveBeenCalledTimes(1)
  await screen.rerender(tree({ ready: true, text: '', attachmentCount: 0 }))
  expect(button()).toBeEnabled()
  await fireEvent.press(button())
  expect(apply).toHaveBeenCalledTimes(2)
})

it.each([[99, 1, true], [24, 1, false], [200, 1.6, true]] as const)('keeps complete empty-state controls within a %s dp reading slot at font scale %s', async (height, fontScale, starterVisible) => {
  mockFontScale = fontScale
  const policy = { entries: {}, unavailableCount: 0, generationUnavailableCount: 4, generationGateReadinessSummary: { ready: 0, total: 6 }, generationGateIds: [] } as unknown as ChatMultimodalPolicy
  const apply = jest.fn()
  const tree = (minHeight: number) => <ChatContextDraftProvider scopeKey="short-reading-slot">
    <DraftPublisher draft={{ ready: true, text: 'Retained draft', attachmentCount: 0 }} />
    <ChatConversationEmptyState multimodalPolicy={policy} memoryStatus={{ active: 0, pending: 0 }}
      title="Ready" description="Ask" minHeight={minHeight} onProviders={jest.fn()} onOpenMemory={jest.fn()} onOpenTools={jest.fn()} onApplyStarter={apply} />
  </ChatContextDraftProvider>
  const screen = await render(tree(height))
  expect(screen.queryByText('Ready')).toBeNull()
  const starter = screen.queryByRole('button', { name: 'chatPresentation.starters.ask.title' })
  if (starterVisible) expect(starter).toBeDisabled()
  else expect(starter).toBeNull()
  await screen.rerender(tree(400))
  expect(screen.getByText('Ready')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'chatPresentation.starters.ask.title' })).toBeDisabled()
  expect(apply).not.toHaveBeenCalled()
})

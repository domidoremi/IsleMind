import { fireEvent, render } from '@testing-library/react-native'
import { ChatActiveWorkspace } from './ChatActiveWorkspace'
import type { ChatActiveWorkspaceProps } from './chatActiveWorkspaceTypes'
import { ChatActiveMessageFeed } from './ChatActiveMessageFeed'
import { ChatActiveNavigationRail } from './ChatActiveNavigationRail'
import { useChatMessageListScrollController } from './chatMessageListScrollState'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal',
}) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44, IslePressable: require('react-native').Pressable }))
jest.mock('@/components/ui/RetainedWebContent', () => ({ RetainedWebContent: ({ children }: { children: unknown }) => children }))
jest.mock('./chatScreenFrame', () => ({ ChatScreenFrame: ({ children }: { children: unknown }) => children }))
jest.mock('./ChatActiveChromeLayer', () => ({ ChatActiveChromeLayer: () => null }))
jest.mock('./ChatActiveComposerDock', () => ({ ChatActiveComposerDock: () => null }))
jest.mock('./ChatActiveStatusLayer', () => ({ ChatActiveStatusLayer: () => null }))
jest.mock('./chatMessageFocus', () => ({ useChatMessageFocus: () => ({}) }))
jest.mock('./conversationTaskState', () => ({ useConversationTaskStatus: () => ({ activeConversationTasks: [] }) }))
jest.mock('./chatActiveWorkspaceActions', () => ({ useChatActiveWorkspaceActions: () => ({}) }))
jest.mock('./useChatMessageSpeech', () => ({ useChatSpeechStop: () => null }))
jest.mock('./FloatingChrome', () => ({ FLOATING_CHROME_SAFE_AREA_GAP: 0 }))
jest.mock('./chatMessageSelectionState', () => ({ useChatMessageSelectionController: () => mockSelection }))
jest.mock('./chatMessageListScrollState', () => ({ useChatMessageListScrollController: jest.fn(() => ({})) }))
jest.mock('./ChatActiveNavigationRail', () => ({ ChatActiveNavigationRail: jest.fn(() => null) }))
jest.mock('./ChatActiveMessageFeed', () => ({ ChatActiveMessageFeed: jest.fn(() =>
  require('react').createElement(require('react-native').View, { testID: 'retained-reader' })) }))

const mockSelection = {
  multiSelectActive: false, selectedMessages: [{}], saveDocumentPending: false, saveSelectedMessagesDocument: jest.fn(),
}

function workspace(keyboardLift = 40) {
  const props = {
    conversation: { id: 'chat', messages: [{}] }, display: { messages: [{}] }, topChromeInset: 0, visualTopInset: 0,
    composerBottomInset: 148, keyboardLift, messageListBottomPadding: 160 + keyboardLift,
  } as unknown as ChatActiveWorkspaceProps
  return <ChatActiveWorkspace {...props} />
}

it('keeps the reader, navigation and scroll controller above the measured selection bar without lifting the bar itself', async () => {
  const view = await render(workspace())
  const reader = view.getByTestId('retained-reader')
  function expectClearance(bottom: number) {
    expect(view.getByTestId('retained-reader')).toBe(reader)
    expect(view.getByTestId('chat-reading-clip')).toHaveStyle({ marginBottom: bottom })
    expect(view.getByTestId('chat-reading-frame')).toHaveStyle({ marginBottom: -bottom })
    expect(jest.mocked(ChatActiveMessageFeed).mock.lastCall?.[0].messageListBottomPadding).toBe(bottom)
    expect(jest.mocked(ChatActiveNavigationRail).mock.lastCall?.[0].messageListBottomPadding).toBe(bottom)
    expect(jest.mocked(useChatMessageListScrollController).mock.lastCall?.[0].messageListBottomPadding).toBe(bottom)
  }
  expectClearance(200)
  mockSelection.multiSelectActive = true
  await view.rerender(workspace())
  const bar = view.getByLabelText('messageBubble.multiSelectToolbar')
  expectClearance(266)
  for (const [height, bottom] of [[81.5, 286], [132, 336], [62, 266]]) {
    await fireEvent(bar, 'layout', { nativeEvent: { layout: { height } } })
    expect(bar.parent).toHaveStyle({ bottom: 196 })
    expectClearance(bottom)
  }
  await fireEvent.press(view.getByRole('button', { name: 'messageBubble.saveSelectionDocumentLabel' }))
  expect(mockSelection.saveSelectedMessagesDocument).toHaveBeenCalledTimes(1)
  mockSelection.saveDocumentPending = true
  await view.rerender(workspace(0))
  expect(view.getByRole('button', { name: 'messageBubble.saveSelectionDocumentLabel' })).toBeDisabled()
  expect(bar.parent).toHaveStyle({ bottom: 156 })
  expectClearance(226)
  mockSelection.multiSelectActive = false
  await view.rerender(workspace(0))
  expect(view.queryByLabelText('messageBubble.multiSelectToolbar')).toBeNull()
  expectClearance(160)
})

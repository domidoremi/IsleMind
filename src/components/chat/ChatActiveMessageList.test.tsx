import { fireEvent, render } from '@testing-library/react-native'
import { ChatActiveMessageList, type ChatActiveMessageListProps } from './ChatActiveMessageList'

jest.mock('./ChatActiveMessageFeed', () => ({ ChatActiveMessageFeed: () => {
  const React = require('react'), { TextInput } = require('react-native')
  return React.createElement(TextInput, { testID: 'retained-message', defaultValue: 'Reader state' })
} }))
jest.mock('./ChatActiveNavigationRail', () => ({ ChatActiveNavigationRail: ({ onNavigationHeight }: { onNavigationHeight: (height: number) => void }) => {
  const React = require('react'), { View } = require('react-native')
  return React.createElement(View, { testID: 'navigation-rail', onLayout: (event: { nativeEvent: { layout: { height: number } } }) => onNavigationHeight(event.nativeEvent.layout.height) })
} }))
jest.mock('@/components/ui/RetainedWebContent', () => ({ RetainedWebContent: ({ children }: { children: unknown }) => children }))

it('clips the chrome area while retaining the full list frame and mounted reader state', async () => {
  const props = { messageListBottomPadding: 200, messageListTopInset: 126, visualTopInset: 24,
    messageListClipTop: 118, closeOptionsFromBackground: jest.fn(),
    messageListLayout: { conversationNavigationDockClearance: 0 },
    messageListController: { assistantNavigationVisible: false, assistantNavigationFloatingVisible: false,
      requestMessageLayoutScroll: jest.fn() },
  } as unknown as ChatActiveMessageListProps
  const screen = await render(<ChatActiveMessageList {...props} />)
  const reader = screen.getByTestId('retained-message')
  for (const [inset, bottom] of [[118, 200], [24, 240], [168, 430], [0, 200], [118, 200]]) {
    await screen.rerender(<ChatActiveMessageList {...props} messageListClipTop={inset} messageListBottomPadding={bottom} />)
    expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginTop: inset, marginBottom: bottom, overflow: 'hidden', flex: 1 })
    expect(screen.getByTestId('chat-reading-frame')).toHaveStyle({ marginTop: -inset, marginBottom: -bottom, flex: 1 })
    expect(screen.getByTestId('retained-message')).toBe(reader)
    expect(screen.getByTestId('navigation-rail').parent).not.toBe(screen.getByTestId('chat-reading-clip'))
  }
  expect(props.messageListController.requestMessageLayoutScroll).not.toHaveBeenCalled()
})

it('keeps a measured compact dock outside the reader without replacing its content', async () => {
  const props = { messageListBottomPadding: 200, messageListTopInset: 126, visualTopInset: 24,
    messageListClipTop: 118, closeOptionsFromBackground: jest.fn(),
    messageListLayout: { conversationNavigationDockClearance: 64 },
    messageListController: { assistantNavigationVisible: true, assistantNavigationFloatingVisible: true,
      requestMessageLayoutScroll: jest.fn() },
  } as unknown as ChatActiveMessageListProps
  const screen = await render(<ChatActiveMessageList {...props} />)
  const reader = screen.getByTestId('retained-message')
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginBottom: 264 })
  jest.mocked(props.messageListController.requestMessageLayoutScroll).mockClear()
  await fireEvent(screen.getByTestId('navigation-rail'), 'layout', { nativeEvent: { layout: { height: 90 } } })
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginBottom: 316 })
  expect(screen.getByTestId('chat-reading-frame')).toHaveStyle({ marginBottom: -316 })
  expect(props.messageListController.requestMessageLayoutScroll).not.toHaveBeenCalled()
  await screen.rerender(<ChatActiveMessageList {...props} messageListController={{ ...props.messageListController, assistantNavigationFloatingVisible: false }} />)
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginBottom: 200 })
  expect(screen.getByTestId('retained-message')).toBe(reader)
})

import { act, fireEvent, render } from '@testing-library/react-native'
import { Pressable, Text } from 'react-native'
import { ChatActiveMessageList, type ChatActiveMessageListProps } from './ChatActiveMessageList'
import { useChatMessageSpeech } from './useChatMessageSpeech'
import { speakText, stopSpeaking } from '@/services/speech'

let mockStopReading = () => {}

jest.mock('@/services/speech', () => ({ speakText: jest.fn(async () => {}), stopSpeaking: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44, IsleButton: ({ label, onPress }: { label: string; onPress: () => void }) => {
  mockStopReading = onPress
  const React = require('react'), { Pressable, Text } = require('react-native')
  return React.createElement(Pressable, { accessibilityRole: 'button', accessibilityLabel: label, onPress },
    React.createElement(Text, null, label))
} }))

function speechScope(owner = new AbortController()) {
  return { conversation: { id: 'chat' }, getMessageActionSignal: () => owner.signal,
    messageSelectionController: { multiSelectActive: false } }
}

beforeEach(() => jest.clearAllMocks())
afterEach(async () => {
  await act(() => { for (const call of jest.mocked(speakText).mock.calls) call[4]?.() })
})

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
  const props = { ...speechScope(), messageListBottomPadding: 200, messageListTopInset: 126, visualTopInset: 24,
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
  const props = { ...speechScope(), messageListBottomPadding: 200, messageListTopInset: 126, visualTopInset: 24,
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

function readingFixture(owner = new AbortController()): ChatActiveMessageListProps {
  return { ...speechScope(owner), messageListBottomPadding: 200, messageListTopInset: 126, visualTopInset: 24,
    messageListClipTop: 118, closeOptionsFromBackground: jest.fn(),
    messageListLayout: { conversationNavigationDockClearance: 0 },
    messageListController: { assistantNavigationVisible: false, assistantNavigationFloatingVisible: false,
      requestMessageLayoutScroll: jest.fn() },
  } as unknown as ChatActiveMessageListProps
}

function SpeechRow({ scope, id, onFailure }: { scope: ChatActiveMessageListProps; id: string; onFailure: () => void }) {
  const speech = useChatMessageSpeech(scope.conversation.id, id, scope.getMessageActionSignal, undefined, onFailure)
  return <Pressable testID="speech-row-start" onPress={() => speech.onSpeak(id)}><Text>Read answer</Text></Pressable>
}

function readingTree(props: ChatActiveMessageListProps, rowId: string | null = 'answer', onFailure = jest.fn()) {
  return <><ChatActiveMessageList {...props} />
    {rowId ? <SpeechRow scope={props} id={rowId} onFailure={onFailure} /> : null}</>
}

it('keeps Stop reading available after the spoken row is recycled without cancelling other message actions', async () => {
  const owner = new AbortController()
  const props = readingFixture(owner)
  const screen = await render(readingTree(props))
  const reader = screen.getByTestId('retained-message')
  expect(screen.queryByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeNull()
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  await screen.rerender(readingTree(props, null))

  const stop = screen.getByRole('button', { name: 'messageBubble.stopSpeaking' })
  expect(speakText).toHaveBeenCalledTimes(1)
  await fireEvent.press(stop)
  expect(stopSpeaking).toHaveBeenCalledTimes(1)
  expect(owner.signal.aborted).toBe(false)
  expect(screen.queryByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeNull()
  expect(screen.getByTestId('retained-message')).toBe(reader)
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginTop: 118 })
})

it('reserves measured reading space for the control while retaining list geometry and reader state', async () => {
  const props = readingFixture()
  const screen = await render(readingTree(props))
  const reader = screen.getByTestId('retained-message')
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  await fireEvent(screen.getByTestId('chat-speech-control'), 'layout', { nativeEvent: { layout: { height: 79.3 } } })
  expect(screen.getByTestId('chat-speech-control')).toHaveStyle({ top: 118 })
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginTop: 206 })
  expect(screen.getByTestId('chat-reading-frame')).toHaveStyle({ marginTop: -206 })
  expect(screen.getByTestId('retained-message')).toBe(reader)
  expect(props.messageListController.requestMessageLayoutScroll).not.toHaveBeenCalled()
  await act(() => jest.mocked(speakText).mock.calls[0][4]?.())
  expect(screen.queryByTestId('chat-speech-control')).toBeNull()
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginTop: 118 })
  expect(screen.getByTestId('chat-reading-frame')).toHaveStyle({ marginTop: -118 })
})

it.each(['conversation', 'owner', 'covered', 'selection'] as const)('does not expose another or hidden reading when %s changes', async change => {
  const props = readingFixture()
  const screen = await render(readingTree(props))
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  expect(screen.getByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeTruthy()
  const next = { ...props }
  if (change === 'conversation') next.conversation = { ...props.conversation, id: 'other' }
  if (change === 'owner') { const owner = new AbortController(); next.getMessageActionSignal = () => owner.signal }
  if (change === 'covered') next.active = false
  if (change === 'selection') next.messageSelectionController = { ...props.messageSelectionController, multiSelectActive: true }
  await screen.rerender(readingTree(next))
  expect(screen.queryByRole('button', { name: 'messageBubble.stopSpeaking' })).toBeNull()
  expect(screen.getByTestId('chat-reading-clip')).toHaveStyle({ marginTop: 118 })
  expect(stopSpeaking).not.toHaveBeenCalled()
})

it('does not let an old Stop reading event stop a new reading in the same workspace', async () => {
  const props = readingFixture()
  const screen = await render(readingTree(props, 'first'))
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  const oldStop = mockStopReading
  await screen.rerender(readingTree(props, 'second'))
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  jest.mocked(stopSpeaking).mockClear()
  await act(() => oldStop())
  expect(stopSpeaking).not.toHaveBeenCalled()
  await act(() => jest.mocked(speakText).mock.calls[0][4]?.())
  await fireEvent.press(screen.getByRole('button', { name: 'messageBubble.stopSpeaking' }))
  expect(stopSpeaking).toHaveBeenCalledTimes(1)
})

it('releases a failed reading and provides a fresh stop control for an explicit retry', async () => {
  const props = readingFixture()
  const failure = jest.fn()
  const screen = await render(readingTree(props, 'answer', failure))
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  await act(() => jest.mocked(speakText).mock.calls[0][3]?.(new Error('Synthetic speech failure')))
  expect(screen.queryByTestId('chat-speech-control')).toBeNull()
  expect(failure).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByTestId('speech-row-start'))
  await fireEvent.press(screen.getByRole('button', { name: 'messageBubble.stopSpeaking' }))
  expect(stopSpeaking).toHaveBeenCalledTimes(1)
})

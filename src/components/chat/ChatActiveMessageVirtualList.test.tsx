import { render } from '@testing-library/react-native'
import type { Conversation, Message } from '@/types/chatContracts'
import { ChatActiveMessageVirtualList, type ChatActiveMessageVirtualListProps } from './ChatActiveMessageVirtualList'
import { resolveChatMessageFocus } from './chatMessageFocus'

const mockRowRenders = new Map<string, number>()

jest.mock('@/modules/conversations', () => jest.requireActual('@/modules/conversations/domain/conversationAnswerVersions'))
jest.mock('@shopify/flash-list', () => ({
  FlashList: ({ data, renderItem, keyExtractor, initialScrollIndex }: {
    data: Message[]; renderItem: (info: { item: Message; index: number }) => unknown
    keyExtractor: (item: Message) => string
    initialScrollIndex?: number
  }) => {
    const React = require('react'), { View } = require('react-native')
    return React.createElement(View, { testID: 'virtual-list', initialScrollIndex }, data.map((item, index) =>
      React.createElement(React.Fragment, { key: keyExtractor(item) }, renderItem({ item, index }))))
  },
}))
jest.mock('./ChatActiveMessageItem', () => {
  const React = require('react'), { Text, View } = require('react-native')
  return { ChatActiveMessageItem: React.memo(({ message, activeActionMessageId }: {
    message: Message; activeActionMessageId: string | null
  }) => {
    mockRowRenders.set(message.id, (mockRowRenders.get(message.id) ?? 0) + 1)
    return React.createElement(View, { testID: 'row-' + message.id },
      React.createElement(Text, { testID: 'menu-' + message.id }, activeActionMessageId ?? 'closed'))
  }) }
})
jest.mock('./ChatActiveMessageEmptyState', () => ({ ChatActiveMessageEmptyState: () => null }))
jest.mock('./ChatReplyFallbackNotice', () => ({ ChatReplyFallbackNotice: () => null }))
jest.mock('./ChatMessageFocusNotice', () => ({ ChatMessageFocusNotice: () => null }))
jest.mock('./chatScreenFrame', () => ({ renderConversationHeaderSpacer: () => null }))
jest.mock('./messageListNavigation', () => ({ getMessageItemType: () => 'message' }))

const message = (id: string, extra: Partial<Message> = {}): Message =>
  ({ id, role: 'assistant', status: 'done', content: id, timestamp: 1, ...extra })

function fixture(): ChatActiveMessageVirtualListProps {
  const conversation: Conversation = {
    id: 'chat', title: '', providerId: 'provider', model: 'model', temperature: 0,
    maxTokens: 10, systemPrompt: '', createdAt: 1, updatedAt: 1,
    messages: [message('question', { role: 'user' }), message('first-answer'),
      message('selected-answer', { answerVersionOf: 'first-answer' }),
      message('stopped-answer', { answerVersionOf: 'first-answer', status: 'cancelled' }),
      message('follow-up', { role: 'user' }), message('last-answer')],
    answerVersionSelections: { 'first-answer': 'selected-answer' },
  }
  const noop = jest.fn()
  return {
    conversation, provider: undefined, multimodalPolicy: {}, memoryStatus: {},
    modeEmptyTitle: '', modeEmptyDescription: '', viewportHeight: 600,
    messageListBottomPadding: 100, emptyConversationTopPadding: 80, conversationHeaderTopPadding: 40,
    messageListLayout: { readingColumnMaxWidth: 600, horizontalPadding: 12 },
    listRef: { current: null }, dialog: {}, onApplyStarter: noop, refreshSkills: noop,
    removeMessage: noop, openAgentWorkflowSettings: noop, goProviders: noop, goMemoryReview: noop,
    setComposerPanel: noop, activeActionMessageId: null, setActiveActionMessageId: noop,
    repairAgentEvidenceFromMessage: noop, confirmActionFromMessage: noop,
    feedState: {
      messageListAccessibility: { value: '', state: {} }, messageListExtraData: {},
      messageListMotion: 'none', multiSelectActive: false, selectedMessageIds: new Set(),
      rewindingMessageIds: new Set(),
    },
  } as unknown as ChatActiveMessageVirtualListProps
}

beforeEach(() => mockRowRenders.clear())

it('seeds at the displayed tail and keeps that seed when the same conversation grows', async () => {
  const props = fixture()
  const { conversation } = props
  const screen = await render(<ChatActiveMessageVirtualList {...props} />)
  expect(screen.getByTestId('row-last-answer')).toBeVisible()
  expect(screen.queryByTestId('row-stopped-answer')).toBeNull()
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBe(3)

  await screen.rerender(<ChatActiveMessageVirtualList {...props} conversation={{
    ...conversation, messages: [...conversation.messages, message('new-answer')],
  }} />)
  expect(screen.getByTestId('row-new-answer')).toBeVisible()
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBe(3)

  await screen.rerender(<ChatActiveMessageVirtualList {...props} conversation={{
    ...conversation, messages: conversation.messages.slice(0, 4),
  }} />)
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBeUndefined()
})

it('seeds at the displayed row for a precise link to a folded answer version', async () => {
  const props = fixture()
  const target = resolveChatMessageFocus(props.conversation, 'stopped-answer')
  expect(target?.rowId).toBe('selected-answer')
  const screen = await render(<ChatActiveMessageVirtualList {...props} messageFocus={{
    target, scrollTarget: target, missing: false, dismiss: jest.fn(),
  }} />)
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBe(1)
})

it('does not seed at the tail when a missing link needs the notice at the top', async () => {
  const screen = await render(<ChatActiveMessageVirtualList {...fixture()} messageFocus={{
    target: undefined, scrollTarget: { key: 'missing', index: null }, missing: true, dismiss: jest.fn(),
  }} />)
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBeUndefined()
})

it('changes only the owner row when an answer menu opens, changes or closes', async () => {
  const props = fixture()
  const screen = await render(<ChatActiveMessageVirtualList {...props} />)
  const unchanged = ['question', 'follow-up', 'last-answer']
  for (const id of ['first-answer', 'selected-answer', 'stopped-answer', null]) {
    await screen.rerender(<ChatActiveMessageVirtualList {...props} activeActionMessageId={id} />)
    expect(screen.getByTestId('menu-selected-answer').props.children).toBe(id ?? 'closed')
    for (const row of unchanged) {
      expect(screen.getByTestId('menu-' + row).props.children).toBe('closed')
      expect(mockRowRenders.get(row)).toBe(1)
    }
  }
})

it('moves the menu to another answer without rerendering unrelated question rows', async () => {
  const props = fixture()
  const screen = await render(<ChatActiveMessageVirtualList {...props} activeActionMessageId="stopped-answer" />)
  await screen.rerender(<ChatActiveMessageVirtualList {...props} activeActionMessageId="last-answer" />)
  expect(screen.getByTestId('menu-selected-answer').props.children).toBe('closed')
  expect(screen.getByTestId('menu-last-answer').props.children).toBe('last-answer')
  expect(mockRowRenders.get('question')).toBe(1)
  expect(mockRowRenders.get('follow-up')).toBe(1)
  await screen.rerender(<ChatActiveMessageVirtualList {...props} activeActionMessageId="deleted-answer" />)
  expect(screen.getByTestId('menu-selected-answer').props.children).toBe('closed')
  expect(screen.getByTestId('menu-last-answer').props.children).toBe('closed')
})

import { act, render, renderHook } from '@testing-library/react-native'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@/i18n/resources/en.json'
import type { Conversation, Message } from '@/types/chatContracts'
import { appendConversationAnswerAttempt, projectConversationDisplay, retainConversationMessages, selectConversationAnswerVersion, selectConversationDisplayMessages } from '@/modules/conversations'
import { ChatActiveMessageVirtualList, type ChatActiveMessageVirtualListProps } from './ChatActiveMessageVirtualList'
import { resolveChatMessageFocus } from './chatMessageFocus'
import { useChatActiveMessageFeedState } from './chatActiveMessageFeedState'
import { LONG_MESSAGE_LIST_ANIMATION_THRESHOLD } from './chatWorkspaceConstants'
import { speakText, stopSpeaking } from '@/services/speech'
import { useChatMessageSpeech } from './useChatMessageSpeech'

const mockRowRenders = new Map<string, number>()

jest.mock('@/services/speech', () => ({ speakText: jest.fn(async () => {}), stopSpeaking: jest.fn() }))
jest.mock('@/modules/conversations', () => ({
  ...jest.requireActual('@/modules/conversations/domain/conversationAnswerVersions'),
  ...jest.requireActual('@/modules/conversations/application/conversationAnswerVersions'),
}))
jest.mock('@shopify/flash-list', () => ({
  FlashList: ({ data, renderItem, keyExtractor, initialScrollIndex, accessibilityRole, accessibilityLabel, accessibilityValue, accessibilityState }: {
    data: Message[]; renderItem: (info: { item: Message; index: number }) => unknown
    keyExtractor: (item: Message) => string
    initialScrollIndex?: number
    accessibilityRole?: string; accessibilityLabel?: string; accessibilityValue?: object; accessibilityState?: object
  }) => {
    const React = require('react'), { View } = require('react-native')
    return React.createElement(View, { testID: 'virtual-list', initialScrollIndex, accessibilityRole, accessibilityLabel, accessibilityValue, accessibilityState }, data.map((item, index) =>
      React.createElement(React.Fragment, { key: keyExtractor(item) }, renderItem({ item, index }))))
  },
}))
jest.mock('./ChatActiveMessageItem', () => {
  const React = require('react'), { Text, View } = require('react-native')
  return { ChatActiveMessageItem: React.memo(({ message, activeActionMessageId, motion, linkedMessage, searchMatch }: {
    message: Message; activeActionMessageId: string | null; motion: string; linkedMessage?: Message; searchMatch?: { preview: string }
  }) => {
    mockRowRenders.set(message.id, (mockRowRenders.get(message.id) ?? 0) + 1)
    return React.createElement(View, { testID: 'row-' + message.id },
      searchMatch ? React.createElement(Text, { testID: 'excerpt-' + message.id }, linkedMessage?.id + ': ' + searchMatch.preview) : null,
      React.createElement(Text, { testID: 'motion-' + message.id }, motion),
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
  const owner = new AbortController().signal
  return {
    conversation, display: projectConversationDisplay(conversation), provider: undefined, multimodalPolicy: {}, memoryStatus: {},
    modeEmptyTitle: '', modeEmptyDescription: '', viewportHeight: 600,
    messageListBottomPadding: 100, emptyConversationTopPadding: 80, conversationHeaderTopPadding: 40,
    messageListLayout: { readingColumnMaxWidth: 600, horizontalPadding: 12 },
    listRef: { current: null }, dialog: {}, onApplyStarter: noop, refreshSkills: noop,
    deleteMessage: noop, openAgentWorkflowSettings: noop, goProviders: noop, goMemoryReview: noop,
    getMessageActionSignal: () => owner,
    setComposerPanel: noop, activeActionMessageId: null, setActiveActionMessageId: noop,
    repairAgentEvidenceFromMessage: noop, confirmActionFromMessage: noop,
    feedState: {
      messageListAccessibility: { value: '', state: {} }, messageListExtraData: {},
      messageListMotion: 'none', multiSelectActive: false, selectedMessageIds: new Set(),
      rewindingMessageIds: new Set(),
    },
  } as unknown as ChatActiveMessageVirtualListProps
}

beforeEach(() => {
  mockRowRenders.clear()
  jest.clearAllMocks()
})

it.each([
  ['delete', 'last-answer'], ['trim', 'last-answer'], ['switch version', 'selected-answer'],
  ['fold retry', 'running'], ['select messages', 'last-answer'],
  ['delete preview', 'stopped-answer', 'selected-answer'], ['select preview then switch back', 'first-answer', 'selected-answer'],
] as const)(
  'stops only the owning workspace reading when its controls disappear after recycling: %s', async (change, id, rowId: string = id) => {
    const props = fixture()
    const owner = props.getMessageActionSignal()
    let conversation = props.conversation
    if (change === 'fold retry') {
      const retry = message(id, { status: 'streaming' })
      conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, retry, 'last-answer') }
    }
    const tree = () => <ChatActiveMessageVirtualList {...props} conversation={conversation} display={projectConversationDisplay(conversation)} />
    const view = await render(tree())
    const fail = jest.fn()
    const reader = await renderHook(() => useChatMessageSpeech(conversation.id, id, props.getMessageActionSignal, undefined, fail, rowId))
    await act(() => reader.result.current.onSpeak(id))
    await reader.unmount()
    try {
      const other = await render(<ChatActiveMessageVirtualList {...fixture()} feedState={{ ...props.feedState, multiSelectActive: true }} />)
      await other.unmount()
      conversation = { ...conversation, messages: [...conversation.messages, message('unrelated')] }
      await view.rerender(tree())
      expect(stopSpeaking).not.toHaveBeenCalled()
      if (change === 'switch version') conversation = selectConversationAnswerVersion(conversation, 'first-answer')
      else if (change === 'select preview then switch back') {
        conversation = selectConversationAnswerVersion(conversation, id)
        await view.rerender(tree())
        expect(stopSpeaking).not.toHaveBeenCalled()
        conversation = selectConversationAnswerVersion(conversation, 'selected-answer')
      } else if (change === 'fold retry') {
        conversation = { ...conversation, messages: conversation.messages.map(item => item.id === id ? { ...item, status: 'cancelled' as const } : item) }
      } else if (change === 'select messages') props.feedState = { ...props.feedState, multiSelectActive: true }
      else {
        const retained = change === 'trim' ? conversation.messages.slice(0, 4) : conversation.messages.filter(item => item.id !== id)
        conversation = { ...conversation, ...retainConversationMessages(conversation, retained) }
      }
      await view.rerender(tree())
      await view.rerender(tree())
      expect(stopSpeaking).toHaveBeenCalledTimes(1)
      await act(() => jest.mocked(speakText).mock.calls[0][3]?.(new Error('Late playback error')))
      expect(fail).not.toHaveBeenCalled()
      expect(owner.aborted).toBe(false)
    } finally {
      await act(() => jest.mocked(speakText).mock.calls[0][4]?.())
      await view.unmount()
    }
  },
)

it('seeds at the displayed tail and keeps that seed when the same conversation grows', async () => {
  const props = fixture()
  const { conversation } = props
  const screen = await render(<ChatActiveMessageVirtualList {...props} />)
  expect(screen.getByTestId('row-last-answer')).toBeVisible()
  expect(screen.queryByTestId('row-stopped-answer')).toBeNull()
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBe(3)

  const longer = { ...conversation, messages: [...conversation.messages, message('new-answer')] }
  await screen.rerender(<ChatActiveMessageVirtualList {...props} conversation={longer} display={projectConversationDisplay(longer)} />)
  expect(screen.getByTestId('row-new-answer')).toBeVisible()
  expect(screen.getByTestId('virtual-list').props.initialScrollIndex).toBe(3)

  const shorter = { ...conversation, messages: conversation.messages.slice(0, 4) }
  await screen.rerender(<ChatActiveMessageVirtualList {...props} conversation={shorter} display={projectConversationDisplay(shorter)} />)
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

it('moves a single excerpt between rows, including a retained reply in the same visible row', async () => {
  const props = fixture()
  const focused = (id: string) => {
    const target = { ...resolveChatMessageFocus(props.conversation, id)!,
      match: { messageId: id, field: 'message' as const, preview: 'text' } }
    return <ChatActiveMessageVirtualList {...props} messageFocus={{ target, scrollTarget: target, missing: false, dismiss: jest.fn() }} />
  }
  const view = await render(focused('first-answer'))
  expect(view.getByTestId('excerpt-selected-answer')).toHaveTextContent('first-answer: text')
  await view.rerender(focused('stopped-answer'))
  expect(view.getByTestId('excerpt-selected-answer')).toHaveTextContent('stopped-answer: text')
  await view.rerender(focused('last-answer'))
  expect(view.queryByTestId('excerpt-selected-answer')).toBeNull()
  expect(view.getByTestId('excerpt-last-answer')).toHaveTextContent('last-answer: text')
  expect(mockRowRenders.get('question')).toBe(1)
  expect(mockRowRenders.get('follow-up')).toBe(1)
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

it.each([false, true])('uses displayed rows for announcements and motion across answer versions (generating: %s)', async generating => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } })
  const props = fixture()
  let conversation = props.conversation
  const original = JSON.stringify(conversation)
  const activityLabel = 'Synthetic generation'
  const noop = jest.fn()
  function Owner() {
    const display = projectConversationDisplay(conversation)
    const feedState = useChatActiveMessageFeedState({
      displayedMessageCount: display.messages.length, activityLabel, isStreaming: generating, activeActionMessageId: null,
      conversationTasks: [], motion: 'full', viewportHeight: 600,
      messageListController: {} as Parameters<typeof useChatActiveMessageFeedState>[0]['messageListController'],
      messageSelectionController: { selectedMessageIds: new Set(), rewindingMessageIds: new Set(), selectedMessageSignature: '',
        multiSelectActive: false, editUserMessage: noop, quoteMessage: noop, startMessageMultiSelect: noop, toggleSelectedMessage: noop,
        clearMessageSelection: noop, copyConversationLink: noop, copySelectedMessages: noop,
        deleteSelectedMessages: noop, exportSelectedMessages: noop, exportPending: false, selectedMessages: [],
        saveSelectedMessagesDocument: noop, saveDocumentPending: false,
      } as Parameters<typeof useChatActiveMessageFeedState>[0]['messageSelectionController'],
    })
    return <ChatActiveMessageVirtualList {...props} conversation={conversation} display={display} feedState={feedState} />
  }
  const tree = () => <I18nextProvider i18n={i18n}><Owner /></I18nextProvider>
  const view = await render(tree())
  try {
    const list = view.getByTestId('virtual-list'), question = view.getByTestId('row-question')
    function expectCount(count: number) {
      const countText = i18n.t(count === 1 ? 'conversation.messageCountOne' : 'conversation.messageCountOther', { count })
      expect(list).toHaveProp('accessibilityValue', { text: i18n.t(generating ? 'chat.messageListGeneratingAccessibilityValue' : 'chat.messageListAccessibilityValue', { messageCount: countText, activity: activityLabel }) })
      expect(list).toHaveProp('accessibilityState', { busy: generating })
      expect(view.getByTestId('virtual-list')).toBe(list)
      expect(view.getByTestId('row-question')).toBe(question)
      expect(selectConversationDisplayMessages(conversation)).toHaveLength(count)
    }
    expectCount(4)
    expect(view.queryByTestId('row-first-answer')).toBeNull()
    expect(view.queryByTestId('row-stopped-answer')).toBeNull()
    conversation = selectConversationAnswerVersion(conversation, 'first-answer')
    await view.rerender(tree())
    expectCount(4)
    expect(view.getByTestId('row-first-answer')).toBeVisible()
    const running = message('running-answer', { status: 'streaming' })
    conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, running, 'last-answer') }
    await view.rerender(tree())
    expectCount(5)
    expect(view.getByTestId('row-running-answer')).toBeVisible()
    conversation = { ...conversation, messages: conversation.messages.map(value => value.id === running.id ? { ...value, status: 'done' as const } : value) }
    await view.rerender(tree())
    expectCount(4)
    const limit = LONG_MESSAGE_LIST_ANIMATION_THRESHOLD
    const stopped = Array.from({ length: limit }, (_, i) => message('retry-' + i, { status: 'cancelled', answerVersionOf: 'last-answer' }))
    conversation = { ...conversation, messages: [...conversation.messages, ...stopped] }
    await view.rerender(tree())
    expectCount(4)
    expect(view.getByTestId('motion-question')).toHaveTextContent('full')
    const more = Array.from({ length: limit - 4 }, (_, i) => message('legacy-' + i))
    conversation = { ...conversation, messages: [...conversation.messages, ...more] }
    await view.rerender(tree())
    expectCount(limit)
    expect(view.getByTestId('motion-question')).toHaveTextContent('reduced')
    conversation = { ...conversation, ...retainConversationMessages(conversation, conversation.messages.slice(0, 1)) }
    await view.rerender(tree())
    expectCount(1)
    expect(noop).not.toHaveBeenCalled()
    expect(JSON.stringify(props.conversation)).toBe(original)
  } finally { await view.unmount() }
})

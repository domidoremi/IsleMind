import { act, renderHook, waitFor } from '@testing-library/react-native'
import { st } from '@/i18n/service'
import { selectConversationRequestMessages } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'
import { buildChatActiveChromeLayerProps } from './chatActiveWorkspaceChromeLayerProps'
import type { ChatActiveWorkspaceViewProps } from './chatActiveWorkspaceLayerPropTypes'
import { useChatMessageFocus } from './chatMessageFocus'
import { useChatMessageSearch } from './useChatMessageSearch'

const entry = (id: string, content: string, extra: Partial<Message> = {}): Message =>
  ({ id, role: 'assistant', status: 'done', timestamp: 1, content, ...extra })
const chat: Conversation = {
  id: 'c', model: null, providerId: null, title: 'Harbor view', systemPrompt: 'not in the transcript',
  createdAt: 1, updatedAt: 1, maxTokens: 200, temperature: 0, answerVersionSelections: { first: 'second' },
  messages: [
    entry('q', 'Map of the Harbor', { role: 'user' }),
    entry('first', 'Harbor\n   view'),
    entry('second', 'Revised route', { answerVersionOf: 'first' }),
    entry('latest', 'Harbor map, harbor map'),
  ],
}

async function workspace(conversation = chat, link?: string) {
  const initialProps = { conversation, link, active: true }
  const onDismiss = jest.fn(), setComposerPanel = jest.fn(), markChromeActive = jest.fn()
  const screen = await renderHook(({ conversation, link, active }: typeof initialProps) => {
    const messageSearch = useChatMessageSearch(conversation, active, st, link)
    const messageFocus = useChatMessageFocus(conversation, link, onDismiss, undefined, messageSearch)
    const chrome = buildChatActiveChromeLayerProps({
      conversation, messageFocus, messageSearch, setComposerPanel, markChromeActive,
      activeActions: {}, messageSelectionController: {}, layoutState: {},
    } as unknown as ChatActiveWorkspaceViewProps)
    return { search: chrome.messageSearch, focus: messageFocus }
  }, { initialProps })
  const bar = () => screen.result.current.search!.bar!
  const target = () => screen.result.current.focus.target
  const open = () => act(screen.result.current.search!.open)
  const type = async (text: string) => {
    await act(() => bar().onChangeText(text))
    await waitFor(() => expect(bar().pending).toBe(false))
  }
  return { ...screen, initialProps, onDismiss, setComposerPanel, markChromeActive, bar, target, open, type }
}

it('starts at the newest matching message, wraps in both directions and previews retained replies without selecting them', async () => {
  const before = structuredClone(chat)
  const { bar, target, open, type, result, onDismiss, setComposerPanel } = await workspace(chat, 'second')
  expect(target()?.message.id).toBe('second')
  await open()
  expect(onDismiss).toHaveBeenCalledTimes(1)
  expect(setComposerPanel).toHaveBeenCalledWith(null)
  expect(target()).toBeUndefined()
  await type(' HARBOR ')
  expect(bar()).toMatchObject({ current: 3, total: 3 })
  expect(target()?.message.id).toBe('latest')
  await act(bar().onNext)
  expect(target()?.message.id).toBe('q')
  await act(bar().onPrevious)
  expect(target()?.message.id).toBe('latest')
  await act(bar().onPrevious)
  expect(target()).toMatchObject({ rowId: 'second', index: 1, match: { messageId: 'first', preview: 'Harbor view' } })
  expect(selectConversationRequestMessages(chat).map(message => message.id)).toEqual(['q', 'second', 'latest'])
  expect(chat).toEqual(before)
  await act(bar().onClose)
  expect(result.current.search?.bar).toBeUndefined()
  expect(result.current.focus.scrollTarget).toBeUndefined()
  expect(onDismiss).toHaveBeenCalledTimes(1)
})

it('allows re-locating the same result and drops the old notice on a blank, missing or more specific query', async () => {
  const { bar, target, open, type, result } = await workspace()
  await open()
  await type('harbor   VIEW')
  const old = result.current.focus
  expect(bar()).toMatchObject({ current: 1, total: 1 })
  await act(bar().onNext)
  expect(target()?.message.id).toBe('first')
  expect(target()?.key).not.toBe(old.scrollTarget?.key)
  await act(old.dismiss)
  expect(target()).toBeDefined()
  await type('not in the transcript')
  expect(bar()).toMatchObject({ current: 0, total: 0 })
  expect(result.current.focus).toMatchObject({ target: undefined, missing: false, scrollTarget: undefined })
  await type('   ')
  expect(bar().total).toBe(0)
  expect(target()).toBeUndefined()
})

it('ignores a live partial response, includes it on completion, and keeps the selected match across edits until it is removed', async () => {
  const { bar, target, open, type, initialProps, rerender } = await workspace()
  await open()
  await type('harbor')
  await act(bar().onPrevious)
  const selected = target()!.key
  const update = (messages: Message[]) => rerender({ ...initialProps, conversation: { ...chat, messages } })
  for (const partial of ['Harbor', 'Harbor response']) {
    await update([...chat.messages, entry('reply', partial, { status: 'streaming' })])
    expect(target()?.key).toBe(selected)
    expect(bar()).toMatchObject({ total: 3, current: 2, pending: false })
  }
  const messages = [...chat.messages, entry('reply', 'Harbor response')]
  await update(messages)
  await waitFor(() => expect(bar()).toMatchObject({ total: 4, current: 2 }))
  expect(target()?.message.id).toBe('first')
  await update([messages[0], ...messages.slice(3)])
  await waitFor(() => expect(bar().total).toBe(3))
  expect(target()?.message.id).toBe('reply')
})

it('replaces an unfinished scan when typing changes and cancels it on navigation', async () => {
  jest.useFakeTimers()
  try {
    const rows = Array.from({ length: 1500 }, (_, i) => entry(String(i), 'older answer'))
    const { bar, open, result, initialProps, rerender, target } = await workspace({ ...chat, messages: rows.concat(chat.messages) })
    await open()
    await act(() => bar().onChangeText('older'))
    expect(bar().pending).toBe(true)
    await act(() => bar().onChangeText('revised'))
    await act(async () => jest.runAllTimersAsync())
    expect(bar()).toMatchObject({ query: 'revised', current: 1, total: 1 })
    expect(target()?.message.id).toBe('second')
    await act(() => bar().onChangeText('older'))
    expect(target()).toBeUndefined()
    await rerender({ ...initialProps, conversation: { ...chat, id: 'different' } })
    await act(async () => jest.runAllTimersAsync())
    expect(result.current.search?.bar).toBeUndefined()
    expect(result.current.focus.scrollTarget).toBeUndefined()
    await rerender(initialProps)
    expect(result.current.search?.bar).toBeUndefined()
    await open()
    await rerender({ ...initialProps, active: false })
    expect(result.current.search).toBeUndefined()
  } finally { jest.useRealTimers() }
})

it('does not reclaim scrolling when a long chat grows, or show an old excerpt while its message changes', async () => {
  const { bar, target, open, type, initialProps, rerender } = await workspace()
  await open()
  await type('harbor')
  await act(bar().onPrevious)
  const key = target()!.key
  const older = Array.from({ length: 1000 }, (_, i) => entry('older-' + i, 'older text'))
  const messages = [...older, ...chat.messages, entry('new', 'Harbor plan')]
  const update = (rows: Message[]) => rerender({ ...initialProps, conversation: { ...chat, messages: rows } })
  jest.useFakeTimers()
  try {
    await update(messages)
    expect(bar().pending).toBe(true)
    expect(target()?.key).toBe(key)
    await act(async () => jest.runAllTimersAsync())
    expect(bar()).toMatchObject({ current: 2, total: 4 })
    expect(target()?.key).toBe(key)
    await update(messages.map(item => item.id === 'first' ? { ...item, content: 'edited' } : item))
    expect(bar().pending).toBe(true)
    expect(target()).toBeUndefined()
    await act(async () => jest.runAllTimersAsync())
    expect(target()?.message.id).toBe('new')
    expect(bar().total).toBe(3)
  } finally { jest.useRealTimers() }
})

it('closes on a new route target, but not when clearing the preceding link, and stays closed after a late input event', async () => {
  const { bar, open, initialProps, rerender, result, target } = await workspace(chat, 'first')
  await open()
  const old = bar()
  await rerender({ ...initialProps, link: undefined })
  expect(bar().query).toBe('')
  await act(bar().onClose)
  await act(() => old.onChangeText('stale'))
  expect(result.current.search?.bar).toBeUndefined()
  await open()
  await act(() => old.onChangeText('stale'))
  await act(old.onClose)
  expect(bar().query).toBe('')
  await rerender({ ...initialProps, link: 'first' })
  expect(result.current.search?.bar).toBeUndefined()
  expect(target()?.message.id).toBe('first')
  await rerender({ ...initialProps, conversation: { ...chat, messages: [] } })
  expect(result.current.search).toBeUndefined()
})

it('offers retry when the transcript cannot be read without retaining partial matches', async () => {
  let fail = true
  const unstable = entry('retry', 'Harbor')
  Object.defineProperty(unstable, 'content', { get() {
    if (fail) throw new Error('Synthetic read failure')
    return 'Harbor'
  } })
  const { bar, open, type, target } = await workspace({ ...chat, messages: [...chat.messages, unstable] })
  await open()
  await type('harbor')
  expect(bar()).toMatchObject({ failed: true, total: 0, pending: false })
  expect(target()).toBeUndefined()
  fail = false
  await act(bar().onRetry)
  await waitFor(() => expect(bar()).toMatchObject({ failed: false, total: 4, current: 4 }))
  expect(target()?.message.id).toBe('retry')
})

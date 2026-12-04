import { act, renderHook } from '@testing-library/react-native'
import type { Conversation, Message } from '@/types/chatContracts'
import { selectConversationRequestMessages } from '@/modules/conversations'
import { resolveChatMessageFocus, useChatMessageFocus } from './chatMessageFocus'

const message = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: 'assistant', status: 'done', content: id, timestamp: 1, ...extra })
const conversation: Conversation = { id: 'chat', title: '', providerId: 'p', model: 'm', temperature: 0, maxTokens: 10, systemPrompt: '', createdAt: 1, updatedAt: 1,
  messages: [message('question', { role: 'user' }), message('a'), message('b', { answerVersionOf: 'a' }), message('stopped', { answerVersionOf: 'a', status: 'cancelled' }),
    message('follow-up', { role: 'user' }), message('next')], answerVersionSelections: { a: 'b' } }

it.each(['a', 'b', 'stopped'])('reveals exact retained %s in its visible group without changing context or captured objects', id => {
  const before = JSON.stringify(conversation)
  const target = resolveChatMessageFocus(conversation, id)!
  expect(target.message).toBe(conversation.messages.find(item => item.id === id))
  expect(target).toMatchObject({ rowId: 'b', index: 1 })
  expect(selectConversationRequestMessages(conversation).map(item => item.id)).toEqual(['question', 'b', 'follow-up', 'next'])
  expect(JSON.stringify(conversation)).toBe(before)
})

it('uses the running row itself and resolves user/legacy rows and absent IDs without fallback to another message', () => {
  const live = { ...conversation, messages: conversation.messages.slice(0, 3).concat(message('live', { answerVersionOf: 'a', status: 'streaming' })) }
  expect(resolveChatMessageFocus(live, 'live')).toMatchObject({ rowId: 'live', index: 2 })
  expect(resolveChatMessageFocus(conversation, 'question')).toMatchObject({ rowId: 'question', index: 0 })
  expect(resolveChatMessageFocus(conversation, 'next')).toMatchObject({ rowId: 'next', index: 3 })
  expect(resolveChatMessageFocus(conversation, 'deleted')).toBeUndefined()
})

it('retains a dismissed link across data changes but rejects an old dismissal after a new route target arrives', async () => {
  const onDismiss = jest.fn()
  const { result, rerender } = await renderHook(({ data, id }: { data: Conversation; id: string }) => useChatMessageFocus(data, id, onDismiss), { initialProps: { data: conversation, id: 'a' } })
  const staleDismiss = result.current.dismiss
  await rerender({ data: conversation, id: 'stopped' })
  await act(staleDismiss)
  expect(result.current.target?.message.id).toBe('stopped')
  expect(onDismiss).not.toHaveBeenCalled()
  await act(result.current.dismiss)
  expect(onDismiss).toHaveBeenCalledTimes(1)
  await rerender({ data: { ...conversation, updatedAt: 2 }, id: 'stopped' })
  expect(result.current.target).toBeUndefined()
  expect(result.current.missing).toBe(false)
  await rerender({ data: conversation, id: '' })
  await rerender({ data: conversation, id: 'stopped' })
  expect(result.current.target?.message.id).toBe('stopped')
  await rerender({ data: conversation, id: 'deleted' })
  expect(result.current.missing).toBe(true)
})

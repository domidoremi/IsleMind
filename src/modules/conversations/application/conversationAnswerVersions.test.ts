import type { Conversation, Message } from '@/types/chatContracts'
import { createConversationBranchDraft } from './conversationBranch'
import { parseConversationSnapshot } from '../domain/conversationSnapshot'
import { appendConversationAnswerAttempt, retainConversationMessages, selectConversationAnswerVersion } from './conversationAnswerVersions'
import {
  conversationAnswerGroups, hasValidConversationAnswerVersions, projectConversationDisplay, selectConversationDisplayMessages, selectConversationRequestMessages,
} from '../domain/conversationAnswerVersions'

function message(id: string, status: Message['status'] = 'done', answerVersionOf?: string): Message {
  return { id, role: 'assistant', status, content: id, timestamp: 1, ...(answerVersionOf ? { answerVersionOf } : {}),
    providerId: `provider-${id}`, model: `model-${id}`, citations: [{ id: `source-${id}`, type: 'web', title: id, url: `https://example.test/${id}` }],
    usageExecution: { schema: 'islemind.message-usage-reference.v1', responseExecutionId: `execution-${id}`, requestIds: [`request-${id}`] } }
}
function fixture(): Conversation {
  return { id: 'conversation', title: 'Versions', providerId: 'p', model: 'm', temperature: 0, maxTokens: 10, systemPrompt: '', createdAt: 1, updatedAt: 1,
    messages: [{ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 }, message('a'), message('b', 'done', 'a')] }
}
const ids = (messages: readonly Message[]) => messages.map(message => message.id)

it('indexes only the displayed owner of alternatives, retaining a running retry and the selected answer together', () => {
  const chosen = selectConversationAnswerVersion(fixture(), 'a')
  const streaming = message('c', 'streaming', 'a')
  const chat = { ...chosen, messages: [...chosen.messages, streaming] }
  const display = projectConversationDisplay(chat)
  expect(ids(display.messages)).toEqual(['question', 'a', 'c'])
  expect([...display.groupsBySelectedId.keys()]).toEqual(['a'])
  expect(display.groupsBySelectedId.get('a')).toBe(display.latestGroup)
  expect(display.latestGroup?.selected).toBe(chosen.messages[1])
  expect(display.messages.at(-1)).toBe(streaming)
  const completed = { ...chat, messages: [...chosen.messages, message('c', 'done', 'a')] }
  const updated = projectConversationDisplay(selectConversationAnswerVersion(completed, 'c'))
  expect([...updated.groupsBySelectedId.keys()]).toEqual(['c'])
  expect(ids(updated.messages)).toEqual(['question', 'c'])
  expect(ids(display.messages)).toEqual(['question', 'a', 'c'])
})

it('keeps legacy rows independent and the displayed array separate from retained history', () => {
  const messages = [message('legacy'), message('next', 'streaming')]
  const display = projectConversationDisplay({ messages })
  expect(display.messages).toEqual(messages)
  expect(display.messages).not.toBe(messages)
  expect(display.groupsBySelectedId.size).toBe(0)
  expect(display.latestGroup?.selected).toBe(messages[1])
  expect(projectConversationDisplay({ messages: [] }).latestGroup).toBeUndefined()
})

it('keeps immutable message/source/request identities and selects a single completed answer for provider context', () => {
  const conversation = fixture()
  const raw = JSON.stringify(conversation)
  expect(ids(selectConversationDisplayMessages(conversation))).toEqual(['question', 'b'])
  const chosen = selectConversationAnswerVersion(conversation, 'a')
  expect(ids(selectConversationRequestMessages(chosen))).toEqual(['question', 'a'])
  expect(selectConversationDisplayMessages(chosen)[1]).toBe(conversation.messages[1])
  expect(JSON.stringify(conversation)).toBe(raw)
  expect(chosen.messages).toBe(conversation.messages)
  expect(parseConversationSnapshot(chosen)?.messages.map(message => message.id)).toEqual(['question', 'a'])
})

it.each(['text', 'document'] as const)('rechecks missing temporary %s files before appending a new answer attempt', type => {
  const conversation = selectConversationAnswerVersion(fixture(), 'a')
  conversation.messages[0].attachments = [{ id: 'file', type, name: 'Notes', mimeType: 'text/plain', uri: '', size: 4, base64: '' }]
  const before = JSON.stringify(conversation)
  const attempt = message('c', 'streaming')
  expect(() => appendConversationAnswerAttempt(conversation, attempt, 'a')).toThrow('conversation_attachment_unavailable')
  expect(JSON.stringify(conversation)).toBe(before)
  expect(appendConversationAnswerAttempt(conversation, attempt).messages.at(-1)).toBe(attempt)
})

it('keeps the previous complete answer during generation, cancellation and restart recovery', () => {
  const conversation = fixture()
  const old = JSON.stringify(conversation.messages)
  Object.assign(conversation, appendConversationAnswerAttempt(conversation, message('c', 'streaming'), 'a'))
  expect(ids(selectConversationDisplayMessages(conversation))).toEqual(['question', 'b', 'c'])
  expect(ids(selectConversationRequestMessages(conversation))).toEqual(['question'])
  expect(ids(selectConversationRequestMessages(conversation, 'c'))).toEqual(['question'])
  expect(selectConversationAnswerVersion(conversation, 'a')).toBe(conversation)
  expect(parseConversationSnapshot(conversation)?.messages.map(message => message.id)).toEqual(['question'])
  conversation.messages.at(-1)!.status = 'cancelled'
  const recovered = JSON.parse(JSON.stringify(conversation)) as Conversation
  expect(hasValidConversationAnswerVersions(recovered)).toBe(true)
  expect(ids(selectConversationDisplayMessages(recovered))).toEqual(['question', 'b'])
  expect(ids(selectConversationRequestMessages(recovered))).toEqual(['question', 'b'])
  expect(JSON.stringify(conversation.messages.slice(0, -1))).toBe(old)
})

it('adopts only successful completion, leaving failed and stopped attempts available without counting them as versions', () => {
  const conversation = selectConversationAnswerVersion(fixture(), 'a')
  Object.assign(conversation, appendConversationAnswerAttempt(conversation, message('c', 'streaming'), 'b'))
  expect(conversation.answerVersionSelections).toEqual({ a: 'a' })
  conversation.messages.at(-1)!.status = 'error'
  expect(conversationAnswerGroups(conversation).at(-1)?.selected.id).toBe('a')
  Object.assign(conversation, appendConversationAnswerAttempt(conversation, message('d', 'streaming'), 'c'))
  conversation.messages.at(-1)!.status = 'done'
  Object.assign(conversation, selectConversationAnswerVersion(conversation, 'd'))
  expect(conversationAnswerGroups(conversation).at(-1)?.selected.id).toBe('d')
  expect(ids(selectConversationDisplayMessages(conversation))).toEqual(['question', 'd'])
  expect(conversationAnswerGroups(conversation).at(-1)?.messages.map(message => message.id)).toEqual(['a', 'b', 'c', 'd'])
  expect(selectConversationAnswerVersion(conversation, 'c')).toBe(conversation)
})

it('does not send later messages or older alternatives when estimating the exact response input', () => {
  const conversation = fixture()
  conversation.messages.push({ id: 'followup', role: 'user', content: 'Next', status: 'done', timestamp: 4 }, message('next'))
  expect(ids(selectConversationRequestMessages(conversation, 'b'))).toEqual(['question'])
  expect(ids(selectConversationRequestMessages(conversation, 'next'))).toEqual(['question', 'b', 'followup'])
  expect(() => appendConversationAnswerAttempt(conversation, message('retry', 'streaming'), 'b')).toThrow('conversation_answer_target_changed')
})

it.each(['cross-turn', 'chain', 'dangling', 'user-version', 'noncompleted-selection', 'unknown-selection', 'duplicate'])('rejects %s metadata instead of sending multiple alternatives', kind => {
  const value = fixture()
  if (kind === 'cross-turn') value.messages.splice(2, 0, { id: 'next', role: 'user', content: '', status: 'done', timestamp: 1 })
  if (kind === 'chain') value.messages.push(message('c', 'done', 'b'))
  if (kind === 'dangling') value.messages[2].answerVersionOf = 'missing'
  if (kind === 'user-version') value.messages[2].role = 'user'
  if (kind === 'noncompleted-selection') { value.messages[2].status = 'cancelled'; value.answerVersionSelections = { a: 'b' } }
  if (kind === 'unknown-selection') value.answerVersionSelections = { a: 'missing' }
  if (kind === 'duplicate') value.messages[2].id = 'a'
  expect(hasValidConversationAnswerVersions(value)).toBe(false)
  expect(parseConversationSnapshot(value)).toBeUndefined()
})

it('reanchors surviving versions after an explicit deletion and prunes removed selections', () => {
  const value = selectConversationAnswerVersion(fixture(), 'a')
  value.messages.push(message('c', 'cancelled', 'a'))
  const after = { ...value, ...retainConversationMessages(value, value.messages.filter(message => message.id !== 'a')) }
  expect(hasValidConversationAnswerVersions(after)).toBe(true)
  expect(after.messages[1].answerVersionOf).toBeUndefined()
  expect(after.messages[2].answerVersionOf).toBe('b')
  expect(after.answerVersionSelections).toEqual({})
  expect(ids(selectConversationRequestMessages(after))).toEqual(['question', 'b'])
})

it('branches through the exact chosen version, removes execution authority and preserves the original conversation', () => {
  const value = fixture()
  const before = JSON.stringify(value)
  const branch = createConversationBranchDraft(value, 'a', { id: 'branch', title: 'Branch', now: 8 })!
  expect(branch.messages.map(message => message.content)).toEqual(['Question', 'a'])
  expect(branch.messages.at(-1)?.citations).toEqual(value.messages[1].citations)
  expect(branch.messages.at(-1)?.usageExecution).toBeUndefined()
  expect(branch.answerVersionSelections).toBeUndefined()
  expect(hasValidConversationAnswerVersions(branch)).toBe(true)
  expect(JSON.stringify(value)).toBe(before)
})

it('keeps unrelated legacy assistant rows separate', () => {
  const value = fixture()
  delete value.messages[2].answerVersionOf
  expect(ids(selectConversationDisplayMessages(value))).toEqual(['question', 'a', 'b'])
  expect(ids(selectConversationRequestMessages(value))).toEqual(['question', 'a', 'b'])
})

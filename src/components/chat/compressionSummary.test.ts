import { conversationAnswerGroups } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'
import { findLatestCompressionSummary } from './compressionSummary'

function message(id: string, fields: Partial<Message> = {}): Message {
  return { id, role: 'assistant', content: '', timestamp: 1, status: 'done', ...fields }
}

function compressed(id: string, strategy = 'application-model-summary', fields: Partial<Message> = {}): Message {
  return message(id, { reasoning: [{ id: `${id}:compression`, type: 'system', title: 'Context', status: 'done',
    startedAt: 1, metadata: { compressionTriggered: true, compressionStrategy: strategy, summaryKeptMessageCount: 6 } }], ...fields })
}

function summary(messages: Message[], answerVersionSelections?: Conversation['answerVersionSelections']) {
  return findLatestCompressionSummary(conversationAnswerGroups({ messages, answerVersionSelections }).at(-1))
}

it('uses only the selected completed answer, even after producing a different compressed version', () => {
  const messages = [message('question', { role: 'user' }), message('answer'), compressed('alternate', undefined, { answerVersionOf: 'answer' })]
  expect(summary(messages, { answer: 'answer' })).toBeNull()
  expect(summary(messages, { answer: 'alternate' })).toMatchObject({ messageId: 'alternate', mode: 'application', messageParams: { kept: 6 } })
})

it("does not borrow the previous turn's compression while waiting for or reading a newer reply", () => {
  const messages = [compressed('earlier'), message('question', { role: 'user' })]
  expect(summary(messages)).toBeNull()
  expect(summary([...messages, message('latest')])).toBeNull()
  expect(summary([...messages, compressed('latest', undefined, { status: 'error' })])).toBeNull()
})

it("shows the currently regenerating version's own compression and restores the selected answer after cancellation", () => {
  const original = compressed('answer')
  const candidate = compressed('alternate', 'structured-v2', { answerVersionOf: 'answer', status: 'streaming' })
  expect(summary([original, { ...candidate, reasoning: undefined }])).toBeNull()
  expect(summary([original, candidate])).toMatchObject({ messageId: 'alternate', mode: 'local' })
  expect(summary([original, { ...candidate, status: 'cancelled' }])).toMatchObject({ messageId: 'answer', mode: 'application' })
})

it('does not announce an application summary while the compression trace is still running', () => {
  const response = message('answer', { status: 'streaming', reasoning: [{ id: 'pending-summary', type: 'system', title: 'Context',
    status: 'running', startedAt: 1, metadata: { compactMode: 'application', strategy: 'application-model-summary' } }] })
  expect(summary([response])).toBeNull()
})

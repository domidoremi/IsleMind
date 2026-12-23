import { conversationAnswerGroups } from '@/modules/conversations'
import { createInstance, type TFunction } from 'i18next'
import en from '@/i18n/resources/en.json'
import type { Conversation, Message } from '@/types/chatContracts'
import { findLatestCompressionSummary, renderCompressionDetails, renderCompressionMessage } from './compressionSummary'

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

function fromTraces(...records: Record<string, unknown>[]) {
  const result = summary([message('answer', { reasoning: records.map((metadata, index) => ({
    id: String(index), type: 'system', title: 'Context', status: 'done', startedAt: index, metadata,
  })) })])
  if (!result) throw new Error('Expected a completed compression trace')
  return result
}

let t: TFunction
beforeAll(async () => { t = await createInstance().init({ lng: 'en', resources: { en: { translation: en } } }) })

it('reports remote eligibility without converting budget pressure into a compression result', () => {
  const result = fromTraces({ compactMode: 'remote', remoteCompactMode: 'required', nativeServerCompact: true,
    reason: 'native_openai_responses', pressureRatio: 1.2, inputTokens: 12000, estimatedSavedTokens: 300,
    localSourceTokens: 450, localCompressedTokens: 150, localCompressionRatio: 0.333 })
  expect(renderCompressionMessage(result, t)).toBe(en.chatRunner.trace.compactRemoteEligible)
  expect(result.ratio).toBeUndefined()
  expect(result.savedTokens).toBeUndefined()
  expect(result.metadata?.strategy).toBeUndefined()
  expect(result.metadata?.triggerReason).toBeUndefined()
  expect(result.metadata?.estimatedSavedTokens).toBeUndefined()
  expect(result.metadata?.sourceTokens).toBeUndefined()
})

it('preserves an explicit remote measurement without assuming a missing policy mode', () => {
  const remote = { compactMode: 'remote', remoteCompactRatio: 0.3 }
  expect(fromTraces(remote).ratio).toBe(0.3)
  expect(renderCompressionMessage(fromTraces(remote), t)).not.toContain(en.chat.compressionModeAuto)
  expect(renderCompressionMessage(fromTraces({ ...remote, remoteCompactMode: 'required' }), t)).toContain('30%')
})

it('ignores unknown strategies, incomplete role counts and invalid summary sections', () => {
  const section = { id: 'constraints', title: 'Constraints', itemCount: 1 }
  const result = fromTraces({ compressionTriggered: true, compressionStrategy: 'unknown', summarySourceRoleCounts: { user: 1 },
    summaryKeptRoleCounts: { user: 0, assistant: 2 }, summarySections: [null, section, { ...section, id: 'unknown' }, { ...section, itemCount: -1 }] })
  expect(result.metadata?.strategy).toBeUndefined()
  expect(result.metadata?.sourceRoleCounts).toBeUndefined()
  expect(result.metadata?.keptRoleCounts).toEqual({ user: 0, assistant: 2 })
  expect(result.metadata?.summarySections).toEqual([section])
})

it.each([
  { compressionTriggered: true, compressionStrategy: 'application-model-summary', summarySourceMessageCount: 4, summaryKeptMessageCount: 6 },
  { compactMode: 'application', olderMessageCount: 4, recentMessageCount: 6 },
  { compressionTriggered: true, compressionStrategy: 'structured-v2', summarySourceMessageCount: 4, summaryKeptMessageCount: 6 },
])('counts kept messages once for %j', metadata => {
  expect(renderCompressionMessage(fromTraces(metadata), t)).toContain('6/10')
})

it('uses the matching model-summary split for a legacy pack that counted the entire transcript', () => {
  const split = { compactMode: 'application', olderMessageCount: 4, recentMessageCount: 6 }
  const pack = { compressionTriggered: true, compressionStrategy: 'application-model-summary', summarySourceMessageCount: 10, summaryKeptMessageCount: 6 }
  expect(renderCompressionMessage(fromTraces(split, pack), t)).toContain('6/10')
  expect(renderCompressionMessage(fromTraces(pack), t)).toContain('6/16')
})

it('does not reuse earlier local savings for a later remote decision in the same reply', () => {
  const result = fromTraces({ compressionTriggered: true, compressionEstimatedSavedTokens: 300 },
    { compactMode: 'remote', pressureRatio: 1.2 })
  expect(result.mode).toBe('remote')
  expect(result.savedTokens).toBeUndefined()
})

it('distinguishes missing measurements from a measured zero and derives savings only from both token counts', () => {
  const partial = { compressionTriggered: true, compressionStrategy: 'single-message-truncation', compressionSourceTokens: 1000 }
  expect(fromTraces(partial).savedTokens).toBeUndefined()
  const unknown = fromTraces({ ...partial, compressionRatio: NaN, compressionEstimatedSavedTokens: -1 })
  expect(unknown.savedTokens).toBeUndefined()
  expect(unknown.ratio).toBeUndefined()
  expect(renderCompressionMessage(unknown, t)).toBe(en.chat.compressionReasonSingleMessage)
  expect(fromTraces({ ...partial, compressionCompressedTokens: 250 })).toMatchObject({ ratio: 0.25, savedTokens: 750 })
  expect(fromTraces({ ...partial, compressionCompressedTokens: 1000 })).toMatchObject({ ratio: 1, savedTokens: 0 })
  expect(fromTraces({ compactMode: 'local', localCompressionRatio: 0.3, localEstimatedSavedTokens: 140 }))
    .toMatchObject({ ratio: 0.3, savedTokens: 140 })
})

it('keeps the model-summary fallback explanation with the local packing measurements', () => {
  const result = fromTraces(
    { compactMode: 'local', applicationSummaryFailed: true, fallbackLocal: true },
    { compressionTriggered: true, compressionStrategy: 'structured-v2', summarySourceMessageCount: 4, summaryKeptMessageCount: 6 },
  )
  expect(renderCompressionMessage(result, t)).toContain(en.chat.compressionReasonApplicationSummaryFallback)
  expect(renderCompressionMessage(result, t)).toContain('6/10')
})

it('details use the stored measurements for this answer without echoing private trace content', () => {
  const result = fromTraces({ compressionTriggered: true, compressionStrategy: 'application-model-summary',
    summarySourceMessageCount: 3, summaryKeptMessageCount: 6, compressionSourceTokens: 1000, compressionCompressedTokens: 250,
    summarySections: [{ id: 'constraints', title: 'private title', itemCount: 1 }], summary: 'private summary' })
  const details = renderCompressionDetails(result, t)
  expect(details).toContain('6/9')
  expect(details).toContain('1000 tokens → 250 tokens')
  expect(details).toContain('25%')
  expect(details).toContain('saved 750 tokens')
  expect(details).toContain(en.chat.contextCapacity.estimatedOnly)
  expect(details).not.toMatch(/private|undefined|NaN/)
})

it('shows known details without inferring counts, remote usage, or an automatic mode', () => {
  const remote = { compactMode: 'remote', pressureRatio: 1.25 }
  expect(renderCompressionDetails(fromTraces(remote), t)).toBe(en.chatRunner.trace.compactRemoteEligible)
  const required = renderCompressionDetails(fromTraces({ ...remote, remoteCompactMode: 'required' }), t)
  expect(required).toContain(en.chat.compressionModeRequired)
  expect(required).not.toMatch(/%|token|saved/i)
  const partial = renderCompressionDetails(fromTraces({ compressionTriggered: true, summaryKeptMessageCount: 1,
    compressionSourceTokens: 400, compressionEstimatedSavedTokens: 0 }), t)
  expect(partial).toContain('1 message kept')
  expect(partial).toContain('saved 0 tokens')
  expect(partial).not.toMatch(/→|%|1\//)
})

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

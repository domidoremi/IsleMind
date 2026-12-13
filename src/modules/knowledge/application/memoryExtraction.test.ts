import { createMemoryExtractionUseCase } from './memoryExtraction'
import { createMemoryCandidatePersistenceUseCase } from './memoryCandidatePersistence'
import type { MemoryCandidateMessage } from '../domain/memoryCandidatePolicy'
import type { PendingMemoryCandidate } from '../contracts'

function fixture() {
  const writes: PendingMemoryCandidate[] = []
  const generate = jest.fn(async (_transcript: string) => '["用户偏好：使用项目清单"]')
  const extraction = createMemoryExtractionUseCase(createMemoryCandidatePersistenceUseCase({
    async listAll() { return [] },
    async addPending(candidate) { writes.push(candidate); return { content: candidate.content } },
  }))
  const extract = (messages: MemoryCandidateMessage[]) => extraction.extract({
    conversationId: 'conversation', messages, memoryEnabled: true, modelExtraction: { generate },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  })
  return { writes, generate, extract }
}

it('limits model memory provenance to its transcript while retaining the separate deterministic sources', async () => {
  const f = fixture()
  const recentMessages: MemoryCandidateMessage[] = Array.from({ length: 3 }, (_, index) => [
    { id: `user-${index}`, role: 'user', status: 'done', content: `Describe landscape ${index}.` },
    { id: `assistant-${index}`, role: 'assistant', status: 'done', content: `Landscape ${index} has open meadows.` },
  ]).flat()
  await f.extract([
    { id: 'older-user', role: 'user', status: 'done', content: '我喜欢逐项解释。' },
    ...recentMessages,
    { id: 'empty-user', role: 'user', status: 'done', content: '   ' },
    { id: 'incomplete-user', role: 'user', status: 'error', content: 'Unfinished request.' },
  ])
  expect(f.generate).toHaveBeenCalledWith(recentMessages.map(message => `${message.role}: ${message.content}`).join('\n'), undefined)
  expect(f.writes.find(candidate => candidate.sourceKind === 'model')).toMatchObject({
    scope: { kind: 'user', id: 'local-user' }, sourceMessageIds: ['user-0', 'user-1', 'user-2'],
  })
  expect(f.writes.find(candidate => candidate.sourceKind === 'deterministic')).toMatchObject({
    content: '用户偏好：逐项解释', sourceMessageIds: ['older-user'],
  })
})

it('keeps both kinds of candidates in the admitted conversation across model generation', async () => {
  const persist = jest.fn(async () => [])
  const extraction = createMemoryExtractionUseCase({ persist })
  const input = {
    conversationId: 'test-chat', conversationMemoryOnly: true, memoryEnabled: true,
    messages: [{ id: 'test-message', role: 'user', status: 'done', content: '我喜欢逐项解释。' }],
    modelExtraction: { generate: async () => '["用户偏好：使用项目清单"]' },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  }
  const pending = extraction.extract(input)
  input.conversationId = 'changed-chat'
  input.conversationMemoryOnly = false
  await pending
  expect(persist).toHaveBeenCalledWith(expect.objectContaining({
    conversationId: 'test-chat', scope: { kind: 'conversation', id: 'test-chat' },
    candidates: [
      expect.objectContaining({ sourceKind: 'deterministic', sourceMessageIds: ['test-message'] }),
      expect.objectContaining({ sourceKind: 'model', sourceMessageIds: ['test-message'] }),
    ],
  }))
})

it('does not attach older user sources when only assistant turns remain in the model transcript', async () => {
  const f = fixture()
  await f.extract([
    { id: 'older-user', role: 'user', status: 'done', content: 'Describe a landscape.' },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `assistant-${index}`, role: 'assistant', status: 'done', content: `Landscape detail ${index}.`,
    })),
  ])
  expect(f.generate.mock.calls[0][0]).not.toContain('user:')
  expect(f.writes).toHaveLength(1)
  expect(f.writes[0]).toMatchObject({ sourceKind: 'model', sourceMessageIds: [] })
})

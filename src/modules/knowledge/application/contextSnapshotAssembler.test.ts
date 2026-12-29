import { createContextSnapshotAssembler } from './contextSnapshotAssembler'
import type { ContextSnapshotAssemblerDependencies } from '../contracts'

function fixture(options: Pick<ContextSnapshotAssemblerDependencies, 'retriever' | 'maxProviderContextChars'> = {}) {
  const repository = { save: jest.fn(async () => {}), get: jest.fn(async () => undefined) }
  const assembler = createContextSnapshotAssembler({ repository, clock: { now: () => 1 }, ids: { next: () => 'snapshot' }, ...options })
  return { repository, assembler }
}

it('persists a fresh Agent task snapshot without inventing conversation history', async () => {
  const { assembler, repository } = fixture()
  const result = await assembler.assemble({ conversationId: 'chat', conversationMessageIds: [], requestText: 'Do this new task' })
  expect(result.ok).toBe(true)
  expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'chat',
    snapshot: expect.objectContaining({ conversationMessageIds: [] }), providerContext: '', sources: [], citations: [] }), { signal: undefined })
})

it('keeps the reviewed attachment ahead of retrieved sources without creating citations or duplicating its text', async () => {
  const { assembler, repository } = fixture({ retriever: { retrieve: async () => ({ providerContext: '',
    sources: Array.from({ length: 64 }, (_, i) => ({ kind: 'tool' as const, id: String(i) })) }) } })
  const input = { conversationId: 'chat', conversationMessageIds: [], requestText: 'Only the task',
    capturedAttachments: [{ id: 'd:r1', title: 'Notes', text: 'never indexed' }] }
  const result = await assembler.assemble(input)
  expect(result).toMatchObject({ ok: true, value: { snapshot: { attachmentIds: ['d:r1'] }, providerContext: '', citations: [] } })
  expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ sources: expect.arrayContaining([
    { kind: 'attachment', id: 'd:r1', title: 'Notes' },
  ]) }), { signal: undefined })
  expect(JSON.stringify(repository.save.mock.calls)).not.toContain('never indexed')
})

it.each([
  { conversationId: 'chat', conversationMessageIds: [], requestText: 'task', capturedAttachments: [{ id: '  ' }] },
  { conversationId: 'chat', conversationMessageIds: [], requestText: 'task', capturedAttachments: [{ id: 'a'.repeat(257) }] },
  { conversationId: 'chat', conversationMessageIds: [], requestText: '  ' },
  { conversationId: '  ', conversationMessageIds: [], requestText: 'Do this new task' },
])('rejects an empty task or missing conversation without saving', async (input) => {
  const { assembler, repository } = fixture()
  const result = await assembler.assemble(input)
  expect(result).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  expect(repository.save).not.toHaveBeenCalled()
})

it.each([
  { context: 'abc😀tail', limit: 4, expected: 'abc' },
  { context: 'abc𠮷tail', limit: 4, expected: 'abc' },
  { context: 'ab😀tail', limit: 4, expected: 'ab😀' },
  { context: 'ab𠮷tail', limit: 4, expected: 'ab𠮷' },
  { context: '😀', limit: 1, expected: '' },
  { context: 'abc😀', limit: 5, expected: 'abc😀' },
  { context: '普通文本五', limit: 4, expected: '普通文本' },
  { context: 'abc', limit: 4, expected: 'abc' },
])('returns and persists complete characters within a $limit-unit context budget: $context', async ({ context, limit, expected }) => {
  const { assembler, repository } = fixture({
    maxProviderContextChars: limit,
    retriever: { retrieve: async () => ({ providerContext: context, sources: [] }) },
  })

  const result = await assembler.assemble({ conversationId: 'chat', conversationMessageIds: [], requestText: 'Find context' })

  expect(result).toMatchObject({ ok: true, value: { providerContext: expected } })
  expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ providerContext: expected }), { signal: undefined })
})

it('keeps the default context limit without persisting half of an emoji', async () => {
  const expected = 'a'.repeat(23_999)
  const { assembler, repository } = fixture({
    retriever: { retrieve: async () => ({ providerContext: `${expected}😀tail`, sources: [] }) },
  })

  const result = await assembler.assemble({ conversationId: 'chat', conversationMessageIds: [], requestText: 'Find context' })

  expect(result).toMatchObject({ ok: true, value: { providerContext: expected } })
  expect(repository.save).toHaveBeenCalledWith(expect.objectContaining({ providerContext: expected }), { signal: undefined })
})

it.each([
  { character: '😀', remaining: 1, suffix: '' },
  { character: '𠮷', remaining: 1, suffix: '' },
  { character: '😀', remaining: 2, suffix: '😀' },
  { character: '𠮷', remaining: 2, suffix: '𠮷' },
])('returns and persists complete source and citation metadata with $remaining units left for $character', async ({ character, remaining, suffix }) => {
  const text = (limit: number) => `${'a'.repeat(limit - remaining)}${character}tail`
  const expectedText = (limit: number) => `${'a'.repeat(limit - remaining)}${suffix}`
  const { assembler, repository } = fixture({
    retriever: { retrieve: async () => ({
      providerContext: 'context',
      sources: [{ id: 'source', kind: 'knowledge', title: text(512), sourceUri: text(2_048) }],
      citations: [{ id: 'citation', type: 'knowledge', title: text(512), excerpt: text(1_200),
        url: text(2_048), documentId: text(512), chunkId: text(512) }],
    }) },
  })

  const result = await assembler.assemble({ conversationId: 'chat', conversationMessageIds: [], requestText: 'Find context' })
  const expected = {
    providerContext: 'context',
    sources: [{ id: 'source', kind: 'knowledge', title: expectedText(512), sourceUri: expectedText(2_048) }],
    citations: [{ id: 'citation', type: 'knowledge', title: expectedText(512), excerpt: expectedText(1_200),
      url: expectedText(2_048), documentId: expectedText(512), chunkId: expectedText(512) }],
  }

  expect(result).toMatchObject({ ok: true, value: expected })
  expect(repository.save).toHaveBeenCalledWith(expect.objectContaining(expected), { signal: undefined })
})

it('derives citations from complete source titles and locations', async () => {
  const title = 'a'.repeat(511)
  const sourceUri = 'a'.repeat(2_047)
  const { assembler, repository } = fixture({
    retriever: { retrieve: async () => ({
      providerContext: 'context',
      sources: [{ id: 'source', kind: 'knowledge', title: `${title}😀tail`, sourceUri: `${sourceUri}𠮷tail` }],
    }) },
  })

  const result = await assembler.assemble({ conversationId: 'chat', conversationMessageIds: [], requestText: 'Find context' })
  const expected = {
    sources: [{ id: 'source', kind: 'knowledge', title, sourceUri }],
    citations: [{ id: 'source', type: 'knowledge', title, url: sourceUri }],
  }

  expect(result).toMatchObject({ ok: true, value: expected })
  expect(repository.save).toHaveBeenCalledWith(expect.objectContaining(expected), { signal: undefined })
})

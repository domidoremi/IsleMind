import { CONVERSATION_COMPOSER_DRAFT_SCHEMA, createConversationComposerDraftPersistence } from './conversationComposerDraft'

const document = { id: 'selection-one', documentId: 'saved-one', name: '同名文档' }
function fixture(initial: unknown = null) {
  let stored = initial
  let fail = false
  const storage = { read: async () => stored,
    write: async (value: unknown) => { if (fail) throw Error('storage'); stored = structuredClone(value) },
    remove: async () => { if (fail) throw Error('storage'); stored = null } }
  const create = () => createConversationComposerDraftPersistence({ storage, now: () => 100 })
  return { create, stored: () => stored, fail: () => { fail = true } }
}

it('restores document-only selections after a cold start and preserves their exact identities during source append', async () => {
  const store = fixture()
  const first = store.create()
  await first.save('chat', '', 100, [document, { ...document, id: 'selection-two', documentId: 'saved-two' }])
  const cold = store.create()
  expect((await cold.load('chat'))?.documents).toEqual([document, { ...document, id: 'selection-two', documentId: 'saved-two' }])
  await cold.append!('chat', '> Source')
  const restored = await store.create().load('chat')
  expect(restored?.content).toBe('> Source')
  expect(restored?.documents).toHaveLength(2)
  restored!.documents![0].name = 'Mutated consumer'
  expect((await cold.load('chat'))?.documents?.[0].name).toBe('同名文档')
  await cold.save('chat', '> Source', 100, [])
  expect((await store.create().load('chat'))?.documents).toBeUndefined()
  await cold.save('chat', '')
  expect(await store.create().load('chat')).toBeNull()
})

it.each(['chat ', ' chat'])('keeps documents separate when an imported conversation ID is %j', async otherId => {
  const store = fixture()
  await store.create().save('chat', '', 100, [document])

  const other = store.create()
  await expect(other.load(otherId)).resolves.toBeNull()
  await other.save(otherId, 'Another question')
  const reopened = store.create()
  await expect(reopened.load(otherId)).resolves.toEqual({ key: otherId, content: 'Another question', updatedAt: 100 })
  await reopened.remove(otherId)
  await expect(store.create().load('chat')).resolves.toMatchObject({ content: '', documents: [document] })
})

it('keeps the committed document selection when a replacement write fails', async () => {
  const store = fixture()
  const owner = store.create()
  await owner.save('chat', 'Question', 100, [document])
  const committed = store.stored()
  store.fail()
  await expect(owner.save('chat', 'Question', 100, [{ ...document, documentId: 'replacement' }])).rejects.toThrow('storage')
  expect((await owner.load('chat'))?.documents).toEqual([document])
  expect(store.stored()).toEqual(committed)
})

it('whitelists reference metadata, ignores invalid stored handles and reads legacy text drafts', async () => {
  const owner = fixture({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [
    { key: 'legacy', content: 'Old text', updatedAt: 100 },
    { key: 'documents', content: '', updatedAt: 100, documents: [
      { ...document, base64: 'never restore payload', uri: 'file:///private', textSnapshot: { text: 'not a saved selection' } },
      { id: 'invalid', documentId: '', name: 'Wrong' },
      { ...document, id: 'duplicate' },
    ] },
  ] }).create()
  expect(await owner.load('legacy')).toEqual({ key: 'legacy', content: 'Old text', updatedAt: 100 })
  expect((await owner.load('documents'))?.documents).toEqual([document])
})

it('rejects oversized or duplicate selections without silently storing a smaller draft', async () => {
  const store = fixture()
  const owner = store.create()
  await owner.save('chat', 'Question', 100, [document])
  for (const documents of [
    Array.from({ length: 7 }, (_, i) => ({ ...document, id: 'a' + i, documentId: 'doc' + i })),
    [document, { ...document, id: 'same-document' }],
    [{ ...document, documentId: 'x'.repeat(513), id: `saved-document:${'x'.repeat(513)}` }],
    [{ ...document, documentId: 'x'.repeat(512), id: `saved-document:${'y'.repeat(512)}` }],
    [{ ...document, id: 'x'.repeat(301) }],
  ]) await expect(owner.save('chat', 'Replacement', 100, documents)).rejects.toThrow('invalid_draft_documents')
  expect((await store.create().load('chat'))?.content).toBe('Question')
  expect((await owner.load('chat'))?.documents).toEqual([document])
})

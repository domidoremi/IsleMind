import { formatConversationSourceExcerpt } from './conversationSourceExcerpt'
import { appendConversationDraftText, CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH, createConversationComposerDraftPersistence } from './conversationComposerDraft'

const source = { title: 'Source [A]', conversationId: 'chat', messageId: 'answer-v2', citationId: 'citation',
  documentId: 'doc', chunkId: 'section-2', updatedAt: 4, scope: 'saved' as const, availableText: 'First paragraph.\n\nSelected original passage.\n\nPrivate remainder.' }
it('includes only an explicitly chosen contiguous passage with exact source identity', () => {
  const text = formatConversationSourceExcerpt({ ...source, selectedText: 'Selected original passage.' })
  expect(text).toContain('> Selected original passage.')
  expect(text).toContain('messageId=answer-v2')
  expect(text).toContain('chunkId=section-2')
  expect(text).toContain('excerptScope=saved')
  expect(text).not.toContain('First paragraph')
  expect(text).not.toContain('Private remainder')
  expect(() => formatConversationSourceExcerpt({ ...source, selectedText: 'Fabricated' })).toThrow()
  expect(() => formatConversationSourceExcerpt({ ...source, selectedText: '' })).toThrow()
  expect(() => formatConversationSourceExcerpt({ ...source, selectedText: 'x'.repeat(4001), availableText: 'x'.repeat(4001) })).toThrow()
  expect(() => formatConversationSourceExcerpt({ ...source, selectedText: 'First', chunkId: '' })).toThrow()
  expect(() => formatConversationSourceExcerpt({ ...source, selectedText: 'First', updatedAt: NaN })).toThrow()
})
it('appends within the existing draft limit without truncating or replacing current text', () => {
  expect(appendConversationDraftText('Keep existing', 'Quote')).toBe('Keep existing\n\nQuote')
  expect(() => appendConversationDraftText('x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH - 1), 'Quote')).toThrow('too_large')
})
it('serializes cold draft additions and rolls back its cache after failed persistence', async () => {
  let stored: unknown = null
  let fail = false
  const persistence = createConversationComposerDraftPersistence({ now: () => 10,
    storage: { read: async () => stored, write: async value => { if (fail) throw Error('storage'); stored = value }, remove: async () => { stored = null } } })
  await persistence.save('chat', 'Original')
  await Promise.all([persistence.append!('chat', 'First'), persistence.append!('chat', 'Second')])
  expect((await persistence.load('chat'))?.content).toBe('Original\n\nFirst\n\nSecond')
  fail = true
  await expect(persistence.append!('chat', 'Lost')).rejects.toThrow('storage')
  expect((await persistence.load('chat'))?.content).toBe('Original\n\nFirst\n\nSecond')
  await expect(persistence.append!('chat', 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH))).rejects.toThrow('too_large')
  expect((await persistence.load('chat'))?.content).not.toContain('Lost')
})

it('hydrates a newly mounted composer after a pending cold append commits', async () => {
  let release!: () => void
  const committing = new Promise<void>(resolve => { release = resolve })
  const persistence = createConversationComposerDraftPersistence({ now: () => 10,
    storage: { read: async () => null, write: async () => committing, remove: async () => undefined } })
  const append = persistence.append!('chat', 'Chosen passage')
  const loaded = jest.fn()
  const read = persistence.load('chat').then(loaded)
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  expect(loaded).not.toHaveBeenCalled()
  release()
  await Promise.all([append, read])
  expect(loaded).toHaveBeenCalledWith({ key: 'chat', content: 'Chosen passage', updatedAt: 10 })
})

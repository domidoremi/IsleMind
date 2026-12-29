import {
  CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS,
  CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH,
  CONVERSATION_COMPOSER_DRAFT_MAX_KEY_LENGTH,
  CONVERSATION_COMPOSER_DRAFT_SCHEMA,
  CONVERSATION_COMPOSER_DRAFT_TTL_MS,
  ConversationComposerDraftWriteGuard,
  composerDraftKeyForConversation,
  createConversationComposerDraftPersistence,
  normalizeConversationComposerDraftEnvelope,
  type ConversationComposerDraftEnvelope,
} from './conversationComposerDraft'

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function sharedDraftStorage(initial: unknown = null) {
  let stored: unknown = initial
  let tail = Promise.resolve()
  let notifyNextLockRequest: (() => void) | undefined
  const storage = {
    read: async () => stored,
    write: jest.fn(async (value: ConversationComposerDraftEnvelope) => { stored = value }),
    remove: jest.fn(async () => { stored = null }),
    runExclusive<T>(work: () => Promise<T>): Promise<T> {
      const result = tail.then(work)
      tail = result.then(() => undefined, () => undefined)
      notifyNextLockRequest?.()
      notifyNextLockRequest = undefined
      return result
    },
  }
  const create = (hasAcceptedSubmission?: (key: string, id: string) => Promise<boolean>) =>
    createConversationComposerDraftPersistence({ storage, now: () => 100, hasAcceptedSubmission })
  function pauseNextWrite(fail = false) {
    const writing = signal()
    const queued = signal()
    const release = signal()
    storage.write.mockImplementationOnce(async value => {
      notifyNextLockRequest = queued.resolve
      writing.resolve()
      await release.promise
      if (fail) throw new Error('storage')
      stored = value
    })
    return { writing: writing.promise, queued: queued.promise, release: release.resolve }
  }
  return { create, storage, pauseNextWrite }
}

describe('conversation composer draft persistence', () => {
  it('keeps an unsent branch out of shared storage even when all saved slots are in use', async () => {
    const drafts = Array.from({ length: CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS }, (_, index) =>
      ({ key: `chat-${index}`, content: 'Keep', updatedAt: 90 }))
    const { create, storage } = sharedDraftStorage({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts })
    const editor = create()
    editor.openTemporary('branch')
    const documents = [{ id: 'saved-document:note', documentId: 'note', name: 'Note' }]
    await editor.save('branch', 'Only here', 100, documents)
    await editor.append!('branch', 'Excerpt')
    await expect(editor.load('branch')).resolves.toMatchObject({ content: 'Only here\n\nExcerpt', documents })
    await expect(create().load('branch')).resolves.toBeNull()
    await expect(editor.defer!('branch', 'queued', 'Not in history', [])).rejects.toThrow('draft_owner_changed')
    await editor.finishTemporary('branch', false)
    await expect(editor.load('branch')).resolves.toBeNull()
    expect(storage.write).not.toHaveBeenCalled()
    expect(storage.remove).not.toHaveBeenCalled()
    expect(await storage.read()).toMatchObject({ drafts })
  })

  it('transfers only the last queued edit and retries a failed transfer on the next read', async () => {
    const { create, storage } = sharedDraftStorage()
    const documents = [{ id: 'saved-document:note', documentId: 'note', name: 'Note' }]
    const editor = create(async (_key, id) => id === 'sent')
    editor.openTemporary('branch')
    await editor.save('branch', 'Sent', 95, documents, 'sent')
    const saving = editor.save('branch', 'Next question')
    storage.write.mockRejectedValueOnce(new Error('storage'))
    const promotion = editor.finishTemporary('branch', true)
    await saving
    await expect(promotion).rejects.toThrow('storage')
    await expect(create().load('branch')).resolves.toBeNull()
    const next = { key: 'branch', content: 'Next question', updatedAt: 100 }
    await expect(editor.load('branch')).resolves.toEqual(next)
    await expect(create().load('branch')).resolves.toEqual(next)
    expect(storage.write.mock.calls.map(([envelope]) => envelope.drafts)).toEqual([[next], [next]])
  })

  it('clears temporary editors without trapping subsequent edits to a committed chat in memory', async () => {
    const { create, storage } = sharedDraftStorage()
    const editor = create()
    for (const key of ['branch', 'scene']) {
      editor.openTemporary(key)
      await editor.save(key, 'Before reset')
    }
    storage.write.mockRejectedValueOnce(new Error('storage'))
    await expect(editor.finishTemporary('branch', true)).rejects.toThrow('storage')
    await editor.clear()
    for (const key of ['branch', 'scene']) {
      await expect(editor.load(key)).resolves.toBeNull()
      await editor.save(key, 'After reset')
    }
    await expect(create().load('branch')).resolves.toMatchObject({ content: 'After reset' })
    await expect(create().load('scene')).resolves.toBeNull()
    await expect(editor.load('scene')).resolves.toMatchObject({ content: 'After reset' })
  })

  it('respects a receipt, another tab and a new owner when the first message commits', async () => {
    const { storage, create } = sharedDraftStorage()
    let generation = '0'
    const editor = createConversationComposerDraftPersistence({ storage, now: () => 100,
      readDraftOwner: async () => ({ generation, acceptsUnversionedPrimary: true }),
      hasAcceptedSubmission: async (_key, id) => id === 'sent' })
    for (const key of ['unchanged', 'another-tab', 'deleted']) {
      editor.openTemporary(key)
      await editor.save(key, 'Local', 95, [], key === 'unchanged' ? 'sent' : undefined)
    }
    await create().save('another-tab', 'New owner')
    await editor.finishTemporary('unchanged', true)
    await editor.finishTemporary('another-tab', true)
    generation = '1'
    await editor.finishTemporary('deleted', true)
    expect(storage.write).toHaveBeenCalledTimes(1)
    await expect(editor.load('unchanged')).resolves.toBeNull()
    await expect(editor.load('another-tab')).resolves.toMatchObject({ content: 'New owner' })
    await expect(editor.load('deleted')).resolves.toBeNull()
  })

  it('saves a later edit when its submitted base gains a receipt before the departing editor hears about it', async () => {
    const { create } = sharedDraftStorage()
    const key = 'receipt-during-departure'
    const id = 'composer-accepted'
    const writer = create()
    await writer.save(key, 'Submitted text', 100, [{ id: 'attachment:one', documentId: 'one', name: 'Notes' }], id)
    const guard = new ConversationComposerDraftWriteGuard(await writer.load(key))
    const departing = create(async (chat, submission) => chat === key && submission === id)
    await departing.save(key, 'Next question', 100, undefined, undefined, undefined, guard)
    await departing.remove(key, id)
    expect(await create().load(key)).toEqual({ key, content: 'Next question', updatedAt: 100 })
  })

  it.each(['different content', 'different owner', 'removed'] as const)(
    'does not let a receipt authorize a departing edit over a changed base (%s)', async change => {
      const { create, storage } = sharedDraftStorage()
      const id = 'composer-accepted'
      const writer = create()
      await writer.save('chat', 'Submitted text', 100, [], id)
      const guard = new ConversationComposerDraftWriteGuard(await writer.load('chat'))
      if (change === 'different content') await writer.save('chat', 'New content', 100, [], id)
      if (change === 'removed') await writer.remove('chat')
      const before = await writer.load('chat')
      const departing = createConversationComposerDraftPersistence({
        storage, now: () => 100, hasAcceptedSubmission: async () => true,
        readDraftOwner: async () => ({ generation: '1', acceptsUnversionedPrimary: change !== 'different owner' }),
      })
      await expect(departing.save('chat', 'Next question', 100, [], undefined, undefined, guard)).rejects.toThrow('draft_base_changed')
      expect(await create().load('chat')).toEqual(before)
    },
  )

  it('restores a full sendable draft after a cold load and never commits a truncated rejected save', async () => {
    let stored: unknown = null
    let fail = false
    const storage = { read: async () => stored, write: async (value: unknown) => { if (fail) throw Error('storage'); stored = value }, remove: async () => { if (fail) throw Error('storage'); stored = null } }
    const persistence = createConversationComposerDraftPersistence({ storage, now: () => 100 })
    const content = '中文 😀 '.repeat(8_000) + '结'.repeat(2_000)
    expect(content.length).toBe(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH)
    await persistence.save('long', content)
    const cold = createConversationComposerDraftPersistence({ storage, now: () => 100 })
    expect((await cold.load('long'))?.content).toBe(content)
    const committed = JSON.stringify(stored)
    await expect(persistence.save('long', content + 'extra')).rejects.toThrow('draft_content_too_large')
    expect((await persistence.load('long'))?.content).toBe(content)
    expect(JSON.stringify(stored)).toBe(committed)
    fail = true
    await expect(persistence.save('long', 'failed replacement')).rejects.toThrow('storage')
    expect((await persistence.load('long'))?.content).toBe(content)
    expect(JSON.stringify(stored)).toBe(committed)
    await expect(persistence.remove('long')).rejects.toThrow('storage')
    expect((await persistence.load('long'))?.content).toBe(content)
    expect(JSON.stringify(stored)).toBe(committed)
  })

  it('normalizes untrusted records, removes stale entries, and keeps the newest bounded set', () => {
    const now = CONVERSATION_COMPOSER_DRAFT_TTL_MS + 10_000
    const drafts = normalizeConversationComposerDraftEnvelope({
      schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA,
      drafts: [
        { key: 'keep', content: 'latest', updatedAt: now },
        { key: 'keep', content: 'older', updatedAt: now - 1 },
        { key: 'stale', content: 'old', updatedAt: now - CONVERSATION_COMPOSER_DRAFT_TTL_MS - 1 },
        { key: 'blank', content: '   ', updatedAt: now },
        null,
      ],
    }, now)

    expect(drafts).toEqual([{ key: 'keep', content: 'latest', updatedAt: now }])
  })

  it('reopens legacy setup and prefixed drafts separately from a real conversation named __setup__', async () => {
    const setup = '__setup__'
    const named = composerDraftKeyForConversation(setup)
    const prefixed = composerDraftKeyForConversation(named)
    const documents = [{ id: 'saved-document:note', documentId: 'note', name: 'Notes' }]
    const { create, storage } = sharedDraftStorage({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [
      { key: setup, content: '', documents, updatedAt: 90 },
      { key: named, content: 'Legacy prefixed ID', updatedAt: 91 },
    ] })
    const writer = create()
    await expect(writer.load(named)).resolves.toBeNull()
    await writer.save(named, 'Imported conversation')
    expect(await storage.read()).not.toMatchObject({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA })
    await writer.defer!(named, 'queued', 'Waiting', documents)
    const fresh = create()
    await expect(fresh.load(setup)).resolves.toMatchObject({ content: '', documents })
    await expect(fresh.load(named)).resolves.toEqual({ key: named, content: 'Imported conversation', updatedAt: 100 })
    await expect(fresh.load(prefixed)).resolves.toMatchObject({ content: 'Legacy prefixed ID' })
    await expect(fresh.loadDeferred!(setup)).resolves.toBeNull()
    await expect(fresh.loadDeferred!(named)).resolves.toMatchObject({ content: 'Waiting', documents })
    await fresh.remove(named)
    await expect(create().load(setup)).resolves.toMatchObject({ documents })
    await expect(create().load(prefixed)).resolves.toMatchObject({ content: 'Legacy prefixed ID' })
    await fresh.remove(prefixed)
    await expect(create().loadDeferred!(named)).resolves.toMatchObject({ content: 'Waiting', documents })
    await fresh.removeDeferred!(named)
    expect(await storage.read()).toMatchObject({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [{ key: setup, documents }] })
  })

  it('applies the length limit to the ID rather than the internal editor key', async () => {
    const id = composerDraftKeyForConversation('__setup__').padEnd(CONVERSATION_COMPOSER_DRAFT_MAX_KEY_LENGTH, 'x')
    const { create } = sharedDraftStorage()
    const key = composerDraftKeyForConversation(id)
    await create().save(key, 'At the limit')
    await expect(create().load(key)).resolves.toMatchObject({ content: 'At the limit' })
    await expect(create().append!(composerDraftKeyForConversation(id + ' '), 'Too long')).rejects.toThrow('invalid_draft_key')
  })

  it('applies the key length limit to the exact ID and rejects whitespace-only IDs', () => {
    const key = 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_KEY_LENGTH - 1) + ' '
    const draft = { key, content: 'At the limit', updatedAt: 100 }
    expect(normalizeConversationComposerDraftEnvelope({
      schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA,
      drafts: [draft, { ...draft, key: key + ' ', updatedAt: 101 }, { ...draft, key: '   ' }],
    }, 101)).toEqual([draft])
  })

  describe.each([
    { label: 'a future schema', raw: { schema: 'islemind.composer-drafts.v2', drafts: [{ key: 'chat', content: 'Future draft', updatedAt: 100, extra: { version: 2 } }] } },
    { label: 'a malformed envelope', raw: { schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: { chat: { content: 'Unrecognized draft', updatedAt: 100 } } } },
  ])('draft storage containing $label', ({ raw }) => {
    it.each(['load', 'save', 'append', 'remove'] as const)('rejects %s without changing the raw record', async method => {
      const { create, storage } = sharedDraftStorage(structuredClone(raw))
      const persistence = create()
      const operations = {
        load: () => persistence.load('chat'),
        save: () => persistence.save('chat', 'New draft'),
        append: () => persistence.append!('chat', 'New passage'),
        remove: () => persistence.remove('chat'),
      }

      const [result] = await Promise.allSettled([operations[method]()])

      expect({ result: result.status, stored: await storage.read() }).toEqual({ result: 'rejected', stored: raw })
      expect(storage.write).not.toHaveBeenCalled()
      expect(storage.remove).not.toHaveBeenCalled()
    })

    it('allows an explicit clear and makes the empty store usable again', async () => {
      const { create, storage } = sharedDraftStorage(structuredClone(raw))
      const persistence = create()

      await persistence.clear()
      expect(storage.remove).toHaveBeenCalledTimes(1)
      expect(await storage.read()).toBeNull()
      await expect(persistence.load('chat')).resolves.toBeNull()
      await persistence.save('chat', 'New draft')
      await expect(create().load('chat')).resolves.toMatchObject({ content: 'New draft' })
    })
  })

  it('coalesces concurrent reads and serializes saves/removals', async () => {
    let reads = 0
    const writes: unknown[] = []
    let stored: unknown = null
    const persistence = createConversationComposerDraftPersistence({
      now: () => 100,
      storage: {
        read: async () => {
          reads += 1
          return stored
        },
        write: async (envelope) => {
          writes.push(envelope)
          stored = envelope
        },
        remove: async () => {
          stored = null
        },
      },
    })

    await Promise.all([
      persistence.save('conversation-1', 'first', 1),
      persistence.save('conversation-2', 'second', 2),
    ])
    expect(reads).toBe(1)
    expect(writes).toHaveLength(2)
    await expect(persistence.load('conversation-2')).resolves.toMatchObject({ content: 'second' })
    await persistence.remove('conversation-1')
    await expect(persistence.load('conversation-1')).resolves.toBeNull()
  })

  it.each(['ordinary save', 'cold append'] as const)('keeps a newer %s ahead of a delayed submission confirmation', async (edit) => {
    const { create, storage, pauseNextWrite } = sharedDraftStorage()
    const composer = create()
    const cold = create()
    const documents = [{ id: 'selection', documentId: 'saved-document', name: 'Local notes' }]
    const content = 'Retained passage'
    const base = { key: 'chat', content, updatedAt: 100, documents }
    await composer.save('chat', edit === 'cold append' ? '' : content, 100, documents, 'submitted')
    await expect(composer.load('chat')).resolves.toEqual({ ...base, content: edit === 'cold append' ? '' : content, submissionId: 'submitted' })

    const write = pauseNextWrite()
    const editing = edit === 'ordinary save' ? cold.save('chat', content, 100, documents) : cold.append!('chat', content)
    await write.writing
    const confirmation = composer.remove('chat', 'submitted')
    await write.queued
    write.release()
    await Promise.all([editing, confirmation])

    await expect(composer.load('chat')).resolves.toEqual(base)
    expect(storage.remove).not.toHaveBeenCalled()

    await cold.save('chat', content, 100, documents, 'submitted-again')
    await composer.remove('chat', 'submitted-again')
    await expect(cold.load('chat')).resolves.toBeNull()
    expect(storage.remove).toHaveBeenCalledTimes(1)
  })

  describe.each(['text-only save', 'cold append'] as const)('%s after submission acceptance', (edit) => {
    const acceptedId = 'accepted-submission'
    const ignoredIds: ReadonlySet<string> = new Set([acceptedId])
    const documents = [{ id: 'selection', documentId: 'saved-document', name: 'Local notes' }]
    const writeDraft = (draft: ReturnType<typeof createConversationComposerDraftPersistence>) => edit === 'cold append'
      ? draft.append!('chat', 'Unsent edit', ignoredIds)
      : draft.save('chat', 'Unsent edit', undefined, undefined, undefined, ignoredIds)

    it('does not take content or document selections from the accepted snapshot', async () => {
      const { create } = sharedDraftStorage()
      await create().save('chat', 'Already sent', 100, documents, acceptedId)

      const lookup = jest.fn(async () => { throw new Error('message receipt unavailable') })
      await writeDraft(create(lookup))

      await expect(create().load('chat')).resolves.toEqual({ key: 'chat', content: 'Unsent edit', updatedAt: 100 })
      expect(lookup).not.toHaveBeenCalled()
    })

    it.each([undefined, `${acceptedId}-other`])('uses a new record with ID %s written while waiting for the shared lock', async (submissionId) => {
      const { create, pauseNextWrite } = sharedDraftStorage()
      const first = create()
      const second = create()
      await first.save('chat', 'Already sent', 100, documents, acceptedId)
      const newDocuments = [{ id: 'new-selection', documentId: 'new-saved-document', name: 'New local notes' }]
      const write = pauseNextWrite()
      const replacing = first.save('chat', 'New draft', 100, newDocuments, submissionId)
      await write.writing
      const editing = writeDraft(second)
      await write.queued
      write.release()
      await Promise.all([replacing, editing])

      await expect(create().load('chat')).resolves.toEqual({
        key: 'chat', content: edit === 'cold append' ? 'New draft\n\nUnsent edit' : 'Unsent edit', updatedAt: 100, documents: newDocuments,
      })
    })
  })

  describe('drafts with an unreadable submission receipt', () => {
    const documents = [{ id: 'selection', documentId: 'saved-document', name: 'Local notes' }]
    const previous = { key: 'chat', content: 'Earlier draft', updatedAt: 100, documents, submissionId: 'submitted' }
    const initial = { schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [previous] }
    const lookupError = new Error('message receipt unavailable')

    it.each(['append', 'save'] as const)('rejects restore and a merging %s without changing storage until the receipt can be checked', async method => {
      const { create, storage } = sharedDraftStorage(initial)
      let unreadable = true
      const cold = create(async () => {
        if (unreadable) throw lookupError
        return method === 'append'
      })

      await expect(cold.load('chat')).rejects.toBe(lookupError)
      await expect(cold[method]!('chat', 'New text')).rejects.toBe(lookupError)
      expect(storage.write).not.toHaveBeenCalled()
      expect(storage.remove).not.toHaveBeenCalled()
      expect(await storage.read()).toEqual(initial)

      unreadable = false
      await cold[method]!('chat', 'New text')
      // A confirmed receipt drops the old text and documents; a missing receipt preserves the documents.
      await expect(create().load('chat')).resolves.toEqual({ key: 'chat', content: 'New text', updatedAt: 100,
        ...(method === 'save' ? { documents } : {}) })
    })

    it('allows a save that explicitly replaces the document selections without checking the old receipt', async () => {
      const { create } = sharedDraftStorage(initial)
      const lookup = jest.fn(async () => { throw lookupError })

      await create(lookup).save('chat', 'Replacement', 100, [])

      await expect(create().load('chat')).resolves.toEqual({ key: 'chat', content: 'Replacement', updatedAt: 100 })
      expect(lookup).not.toHaveBeenCalled()
    })

    it('allows a text-only replacement when the old draft has no document selections to inherit', async () => {
      const { create } = sharedDraftStorage()
      await create().save('chat', 'Earlier draft', 100, [], 'submitted')
      const lookup = jest.fn(async () => { throw lookupError })

      await create(lookup).save('chat', 'Replacement')

      await expect(create().load('chat')).resolves.toEqual({ key: 'chat', content: 'Replacement', updatedAt: 100 })
      expect(lookup).not.toHaveBeenCalled()
    })
  })

  it('returns the newer draft from the same load when another owner replaces a confirmed submission', async () => {
    const { create, storage } = sharedDraftStorage()
    const writer = create()
    await writer.save('chat', 'Already sent', 100, [], 'submitted')
    const checking = signal()
    const release = signal()
    const reader = create(async () => {
      checking.resolve()
      await release.promise
      return true
    })

    const loading = reader.load('chat')
    await checking.promise
    await writer.save('chat', 'New draft', 100, [])
    release.resolve()

    await expect(loading).resolves.toEqual({ key: 'chat', content: 'New draft', updatedAt: 100 })
    expect(storage.remove).not.toHaveBeenCalled()
  })

  it('does not clear the prior record when persistence of the submitted marker fails', async () => {
    const { create, storage, pauseNextWrite } = sharedDraftStorage()
    const composer = create()
    const cold = create()
    const documents = [{ id: 'selection', documentId: 'saved-document', name: 'Local notes' }]
    const content = 'Retained passage'
    await cold.save('chat', content, 100, documents, 'prior-submission')

    const write = pauseNextWrite(true)
    const saving = composer.save('chat', content, 100, documents, 'failed-submission')
    const failed = saving.catch((error: unknown) => error)
    await write.writing
    const confirmation = cold.remove('chat', 'failed-submission')
    await write.queued
    write.release()
    const [failure] = await Promise.all([failed, confirmation])
    expect(failure).toEqual(new Error('storage'))

    await expect(cold.load('chat')).resolves.toEqual({ key: 'chat', content, updatedAt: 100, documents, submissionId: 'prior-submission' })
    expect(storage.remove).not.toHaveBeenCalled()
  })

  it('does not resurrect cached records when reset races the first read', async () => {
    let resolveRead!: (value: unknown) => void
    let stored: unknown = {
      schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA,
      drafts: [{ key: 'conversation-1', content: 'stale', updatedAt: 1 }],
    }
    const readPromise = new Promise<unknown>((resolve) => {
      resolveRead = resolve
    })
    const persistence = createConversationComposerDraftPersistence({
      now: () => 100,
      storage: {
        read: async () => readPromise,
        write: async (envelope) => { stored = envelope },
        remove: async () => { stored = null },
      },
    })

    const loading = persistence.load('conversation-1')
    const clearing = persistence.clear()
    resolveRead(stored)
    await Promise.all([loading, clearing])

    await expect(persistence.load('conversation-1')).resolves.toBeNull()
    expect(stored).toBeNull()
  })

  it('keeps the existing drafts when a failed clear is followed by a new save without Web Locks', async () => {
    let stored: ConversationComposerDraftEnvelope | null = null
    const remove = jest.fn(async () => { stored = null })
    const storage = { read: async () => stored, write: async (value: ConversationComposerDraftEnvelope) => { stored = value }, remove }
    const dependencies = { storage, now: () => 100 }
    const writer = createConversationComposerDraftPersistence(dependencies)
    await writer.save('original', 'Existing draft')
    remove.mockRejectedValueOnce(new Error('storage'))

    await expect(writer.clear()).rejects.toThrow('storage')
    await writer.save('new', 'New draft')

    const reader = createConversationComposerDraftPersistence(dependencies)
    await expect(reader.load('original')).resolves.toMatchObject({ content: 'Existing draft' })
    await expect(reader.load('new')).resolves.toMatchObject({ content: 'New draft' })
  })

  it('bounds the persisted record count', async () => {
    let stored: any = null
    const persistence = createConversationComposerDraftPersistence({
      now: () => 1_000,
      storage: {
        read: async () => stored,
        write: async (envelope) => { stored = envelope },
        remove: async () => { stored = null },
      },
    })

    for (let index = 0; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS + 3; index += 1) {
      await persistence.save(`draft-${index}`, `value-${index}`, index + 1)
    }
    expect(stored.drafts).toHaveLength(CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS)
    expect(stored.drafts[0].key).toBe(`draft-${CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS + 2}`)
  })

  it('leaves full storage intact on an owner lookup failure and reclaims only retired drafts on retry', async () => {
    const { storage } = sharedDraftStorage()
    const live = { generation: '7', acceptsUnversionedPrimary: false }
    const readDraftOwners = jest.fn(async () => new Map([['retired', null], ['restored', live]]))
    const writer = createConversationComposerDraftPersistence({ storage, now: () => 100, readDraftOwners,
      readDraftOwner: async () => live,
    })
    await writer.save('restored', 'New note after restore', 1)
    for (let index = 2; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
      await writer.save('other-' + index, 'Other content', index)
    }
    await writer.save('retired', 'Retired note')
    await writer.save('other-2', 'Edited at capacity')
    expect(readDraftOwners).not.toHaveBeenCalled()
    const full = await storage.read()
    readDraftOwners.mockRejectedValueOnce(new Error('lookup failed'))
    await expect(writer.save('new', 'New note')).rejects.toThrow('lookup failed')
    expect(await storage.read()).toEqual(full)
    await writer.save('new', 'New note')
    await expect(writer.load('restored')).resolves.toMatchObject({ content: 'New note after restore' })
    await expect(writer.load('new')).resolves.toMatchObject({ content: 'New note' })
    await expect(writer.load('retired')).resolves.toBeNull()
  })

  it('checks receipts only on overflow and keeps every draft if a receipt cannot be read', async () => {
    const { storage, create } = sharedDraftStorage()
    const lookup = jest.fn(async (key: string, _id: string) => key === 'sent')
    const writer = create(lookup)
    await writer.save('oldest', 'Unsent note', 1, [], 'composer-shared')
    for (let index = 2; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
      await writer.save('other-' + index, 'Other draft', index)
    }
    await writer.save('sent', 'Submitted note', 90, [], 'composer-shared')
    await writer.save('other-2', 'Edited at capacity')
    expect(lookup).not.toHaveBeenCalled()
    const full = await storage.read()
    lookup.mockRejectedValueOnce(new Error('receipt unavailable'))
    await expect(writer.save('next', 'New note', 100, [], 'composer-next')).rejects.toThrow('receipt unavailable')
    expect(await storage.read()).toEqual(full)
    await writer.save('next', 'New note', 100, [], 'composer-next')
    expect(lookup).not.toHaveBeenCalledWith('next', 'composer-next')
    const reopened = create()
    await expect(reopened.load('oldest')).resolves.toMatchObject({ content: 'Unsent note' })
    await expect(reopened.load('sent')).resolves.toBeNull()
    await expect(reopened.load('next')).resolves.toMatchObject({ content: 'New note' })
  })

  it.each(['save', 'append', 'promote'] as const)('does not evict another draft if the target changes during a full-store %s', async action => {
    const drafts = Array.from({ length: CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS }, (_, index) => ({
      key: 'other-' + index, content: 'Keep this note', updatedAt: index,
    }))
    const { storage } = sharedDraftStorage({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts })
    let generation = '0'
    const writer = createConversationComposerDraftPersistence({ storage, now: () => 100,
      readDraftOwner: async key => {
        if (key === 'other-0') generation = '1' // Target deleted and restored during eviction checks.
        return { generation: key === 'new' ? generation : '0', acceptsUnversionedPrimary: true }
      },
    })
    if (action === 'promote') await writer.defer!('new', 'composer-queued', 'Queued note', [])
    const full = await storage.read()
    if (action === 'promote') await expect(writer.promoteDeferred!('new', 'composer-queued')).resolves.toBeNull()
    else await expect(writer[action]!('new', 'Obsolete note')).rejects.toThrow('draft_owner_changed')
    expect(await storage.read()).toEqual(full)
  })

  it.each(['save', 'append'] as const)('retains a confirmed %s at capacity when timestamps match', async method => {
    let stored: unknown = null
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    const dependencies = { storage, now: () => 100 }
    const writer = createConversationComposerDraftPersistence(dependencies)
    for (let index = 0; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index += 1) {
      await writer.save(`existing-${index}`, `draft ${index}`)
    }

    await writer[method]!('new-draft', 'New content')

    const freshReader = createConversationComposerDraftPersistence(dependencies)
    await expect(writer.load('new-draft')).resolves.toMatchObject({ content: 'New content' })
    await expect(freshReader.load('new-draft')).resolves.toMatchObject({ content: 'New content' })
    expect(stored).toMatchObject({ drafts: expect.arrayContaining([expect.objectContaining({ key: 'new-draft' })]) })
  })

  it('does not repersist a draft evicted by an append when another draft is removed', async () => {
    let stored: unknown = null
    let time = 100
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    const dependencies = { storage, now: () => ++time }
    const writer = createConversationComposerDraftPersistence(dependencies)
    await writer.save('oldest', 'Old content')
    for (let index = 1; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index += 1) {
      await writer.save(`existing-${index}`, `draft ${index}`)
    }
    await writer.append!('new-draft', 'Source passage')
    const beforeRemoval = createConversationComposerDraftPersistence(dependencies)
    await expect(beforeRemoval.load('oldest')).resolves.toBeNull()

    await writer.remove('new-draft')

    await expect(writer.load('oldest')).resolves.toBeNull()
    const freshReader = createConversationComposerDraftPersistence(dependencies)
    await expect(freshReader.load('oldest')).resolves.toBeNull()
    await expect(freshReader.load('existing-1')).resolves.toMatchObject({ content: 'draft 1' })
  })
})

describe('failed queue recovery storage', () => {
  const documents = [{ id: 'selection', documentId: 'saved-document', name: 'Local notes' }]

  it('restores parked content separately after a cold open and moves the exact FIFO record once', async () => {
    const { create, storage } = sharedDraftStorage()
    const first = create()
    await first.save('chat', 'Existing draft')
    const legacy = await storage.read() as ConversationComposerDraftEnvelope
    expect(legacy).not.toHaveProperty('deferredDrafts')
    await first.defer!('chat', 'composer-first', '', documents)
    await first.defer!('chat', 'composer-second', 'Second recovery', [])
    await first.defer!('chat', 'composer-first', 'Duplicate ignored', [])
    expect((await storage.read() as ConversationComposerDraftEnvelope).drafts).toEqual(legacy.drafts)

    const cold = create()
    const head = { key: 'chat', submissionId: 'composer-first', content: '', updatedAt: 100, documents }
    await expect(cold.load('chat')).resolves.toMatchObject({ content: 'Existing draft' })
    await expect(cold.loadDeferred!('chat')).resolves.toEqual(head)
    await expect(cold.promoteDeferred!('chat', head.submissionId)).resolves.toBeNull()
    await cold.remove('chat')
    await expect(cold.load('chat')).resolves.toBeNull()
    await expect(cold.promoteDeferred!('chat', 'composer-second')).resolves.toBeNull()
    await expect(cold.promoteDeferred!('chat', head.submissionId)).resolves.toEqual(head)
    await expect(cold.promoteDeferred!('chat', head.submissionId)).resolves.toBeNull()

    const reopened = create()
    await expect(reopened.load('chat')).resolves.toEqual(head)
    await expect(reopened.loadDeferred!('chat')).resolves.toMatchObject({ submissionId: 'composer-second' })
    await expect(reopened.promoteDeferred!('chat', 'composer-second')).resolves.toBeNull()
  })

  it('retires a matching queued primary and protects its adopted recovery from late queue cleanup', async () => {
    const { create, storage, pauseNextWrite } = sharedDraftStorage()
    const queuedId = 'composer-queued'
    const adoptionId = 'composer-recovery'
    const lookup = jest.fn(async (_key: string, _id: string) => false)
    const writer = create(lookup)
    await writer.save('chat', 'Queued content', 100, documents, queuedId)
    const queued = await storage.read()
    storage.write.mockRejectedValueOnce(new Error('storage'))
    await expect(writer.defer!('chat', queuedId, 'Queued content', documents)).rejects.toThrow('storage')
    expect(await storage.read()).toEqual(queued)

    const original = { key: 'chat', submissionId: queuedId, content: 'Queued content', updatedAt: 100, documents }
    await writer.defer!('chat', queuedId, original.content, documents)
    expect(await storage.read()).toEqual({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [], deferredDrafts: [original] })
    await create().remove('chat', queuedId)
    await expect(create().loadDeferred!('chat')).resolves.toEqual(original)

    const write = pauseNextWrite()
    const promotion = writer.promoteDeferred!('chat', queuedId, new Set([queuedId]), adoptionId)
    await write.writing
    const lateCleanup = create().remove('chat', queuedId)
    await write.queued
    write.release()

    const adopted = { ...original, submissionId: adoptionId }
    await expect(promotion).resolves.toEqual(adopted)
    await lateCleanup
    expect(lookup).toHaveBeenCalledWith('chat', queuedId)
    expect(await storage.read()).toEqual({ schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [adopted] })
    await expect(create().load('chat')).resolves.toEqual(adopted)
  })

  it('does not replace a new draft committed ahead of a waiting promotion under the shared lock', async () => {
    const { create, pauseNextWrite } = sharedDraftStorage()
    const editor = create()
    const recovery = create()
    await recovery.defer!('chat', 'composer-failed', 'Parked content', documents)
    const write = pauseNextWrite()
    const saving = editor.save('chat', 'Newer edit')
    await write.writing
    const promotion = recovery.promoteDeferred!('chat', 'composer-failed')
    await write.queued
    write.release()
    await saving
    await expect(promotion).resolves.toBeNull()
    await expect(create().load('chat')).resolves.toMatchObject({ content: 'Newer edit' })
    await expect(create().loadDeferred!('chat')).resolves.toMatchObject({ content: 'Parked content', documents })
  })

  it.each(['save', 'append'] as const)('does not let a queued %s overwrite work saved after the conversation is restored', async method => {
    const { storage, pauseNextWrite } = sharedDraftStorage()
    let generation = '0'
    const open = () => createConversationComposerDraftPersistence({ storage, now: () => 100,
      readDraftOwner: async key => ({ generation: key === 'chat' ? generation : '0', acceptsUnversionedPrimary: true }),
    })
    const original = open()
    const blocking = pauseNextWrite()
    const otherSave = original.save('unrelated', 'An unrelated draft owns the storage lock.')
    await blocking.writing
    const stale = expect(original[method]!('chat', 'Stale edit from the deleted chat.')).rejects.toThrow('draft_owner_changed')

    generation = '7' // The deletion committed and the same ID returned from backup.
    const fresh = open().save('chat', 'New work after restore.')
    await blocking.queued
    blocking.release()
    await Promise.all([otherSave, fresh, stale])

    await expect(open().load('chat')).resolves.toMatchObject({ content: 'New work after restore.' })
  })

  it.each(['save', 'append'] as const)('hides a primary %s whose storage write finishes after deletion and restore', async method => {
    const { storage, pauseNextWrite } = sharedDraftStorage()
    let generation = '5'
    const open = () => createConversationComposerDraftPersistence({ storage, now: () => 100,
      readDraftOwner: async () => ({ generation, acceptsUnversionedPrimary: false }),
    })
    const blocking = pauseNextWrite()
    const saving = open()[method]!('chat', 'Old work in flight.')
    await blocking.writing
    generation = '7'
    blocking.release()
    await saving

    await expect(open().load('chat')).resolves.toBeNull()
    await open().save('chat', 'Fresh draft.')
    await expect(open().load('chat')).resolves.toMatchObject({ content: 'Fresh draft.' })
  })

  it.each(['receipt check', 'draft write'] as const)('does not publish a promotion overtaken by deletion during the %s', async blockedAt => {
    const { storage, pauseNextWrite } = sharedDraftStorage()
    const receipt = signal(), finishReceipt = signal()
    let generation = '0'
    const open = () => createConversationComposerDraftPersistence({
      storage, now: () => 100, readDraftOwner: async () => ({ generation, acceptsUnversionedPrimary: generation === '0' }),
      hasAcceptedSubmission: async (_key, id) => {
        if (blockedAt === 'receipt check' && id === 'composer-old') {
          receipt.resolve()
          await finishReceipt.promise
        }
        return false
      },
    })
    const owner = open()
    await owner.defer!('chat', 'composer-old', 'Parked before deletion', documents)
    const write = blockedAt === 'draft write' ? pauseNextWrite() : undefined
    const promotion = owner.promoteDeferred!('chat', 'composer-old', undefined, 'composer-old-adoption')
    await (write?.writing ?? receipt.promise)
    generation = '7' // Deletion committed, then the same ID returned from backup.
    write?.release()
    finishReceipt.resolve()
    await expect(promotion).resolves.toBeNull()
    const restored = open()
    await expect(restored.load('chat')).resolves.toBeNull()
    await expect(restored.loadDeferred!('chat')).resolves.toBeNull()
    await restored.defer!('chat', 'composer-new', 'Parked after restore', [])
    await expect(restored.promoteDeferred!('chat', 'composer-new')).resolves.toMatchObject({ content: 'Parked after restore' })
  })

  it('checks durable receipts before exposing or promoting parked drafts and replaces only accepted primaries', async () => {
    const { create, storage } = sharedDraftStorage()
    const writer = create()
    await writer.save('chat', 'Accepted primary', 100, [], 'composer-local-accepted')
    await writer.defer!('chat', 'composer-accepted', 'Accepted recovery', [])
    await writer.defer!('chat', 'composer-failed', 'Still unsent', documents)
    const initial = await storage.read()
    const unreadable = create(async () => { throw new Error('receipt unavailable') })
    await expect(unreadable.loadDeferred!('chat')).rejects.toThrow('receipt unavailable')
    await expect(unreadable.promoteDeferred!('chat', 'composer-accepted')).rejects.toThrow('receipt unavailable')
    expect(await storage.read()).toEqual(initial)

    const lookup = jest.fn(async (_key: string, id: string) => id === 'composer-accepted')
    const reader = create(lookup)
    await expect(reader.loadDeferred!('chat')).resolves.toMatchObject({ submissionId: 'composer-failed' })
    await expect(reader.promoteDeferred!('chat', 'composer-failed', new Set(['composer-local-accepted'])))
      .resolves.toMatchObject({ content: 'Still unsent', documents, submissionId: 'composer-failed' })
    expect(lookup).not.toHaveBeenCalledWith('chat', 'composer-local-accepted')
    expect(await storage.read()).not.toHaveProperty('deferredDrafts')
    await reader.remove('chat', 'composer-local-accepted')
    await expect(reader.load('chat')).resolves.toMatchObject({ submissionId: 'composer-failed' })
  })

  it('keeps both lanes intact when the single promotion write fails and can retry after a cold open', async () => {
    const { create, storage } = sharedDraftStorage()
    const writer = create()
    await writer.save('unrelated', 'Keep this primary')
    await writer.save('chat', 'Previously accepted', 100, [], 'composer-previous')
    await writer.defer!('chat', 'composer-failed', 'Parked content', documents)
    const initial = await storage.read()
    const lookup = async (_key: string, id: string) => id === 'composer-previous'
    storage.write.mockRejectedValueOnce(new Error('storage'))
    await expect(create(lookup).promoteDeferred!('chat', 'composer-failed')).rejects.toThrow('storage')
    expect(await storage.read()).toEqual(initial)

    await expect(create(lookup).promoteDeferred!('chat', 'composer-failed')).resolves.toMatchObject({ content: 'Parked content', documents })
    await expect(create().loadDeferred!('chat')).resolves.toBeNull()
    await expect(create().load('unrelated')).resolves.toMatchObject({ content: 'Keep this primary' })
  })

  it('reclaims a confirmed turn from a full queue without reordering other recoveries or deleting the new primary on failure', async () => {
    const { create, storage } = sharedDraftStorage()
    const writer = create()
    await writer.save('next', 'New work', 100, documents, 'composer-new')
    await writer.defer!('chat', 'composer-first', 'First', documents)
    await writer.defer!('sent', 'composer-shared', 'Delivered', [])
    await writer.defer!('chat', 'composer-shared', 'Still pending', [])
    for (let index = 3; index < 24; index++) await writer.defer!('chat', 'composer-' + index, 'Pending', [])
    const full = await storage.read()
    const lookup = jest.fn(async (key: string, id: string) => key === 'sent' && id === 'composer-shared')
    const reopened = create(lookup)
    const park = () => reopened.defer!('next', 'composer-new', 'New work', documents)
    lookup.mockRejectedValueOnce(new Error('receipt unavailable'))
    await expect(park()).rejects.toThrow('receipt unavailable')
    expect(await storage.read()).toEqual(full)
    storage.write.mockRejectedValueOnce(new Error('write failed'))
    await expect(park()).rejects.toThrow('write failed')
    expect(await storage.read()).toEqual(full)
    await park()
    const result = await storage.read() as ConversationComposerDraftEnvelope
    expect(result.drafts).toEqual([])
    expect(result.deferredDrafts).toHaveLength(24)
    expect(result.deferredDrafts?.slice(0, 2)).toMatchObject([
      { key: 'chat', content: 'First', documents }, { key: 'chat', content: 'Still pending' },
    ])
    expect(result.deferredDrafts?.at(-1)).toMatchObject({ key: 'next', content: 'New work', documents })
  })

  it.each(['primary', 'deferred'])('rechecks the %s target after looking up a receipt at capacity', async lane => {
    const { create, storage } = sharedDraftStorage()
    const writer = create()
    for (let index = 0; index < 24; index++) {
      const id = 'composer-' + index
      if (lane === 'primary') await writer.save('other-' + index, 'Pending', 100, [], id)
      else await writer.defer!('other-' + index, id, 'Pending', [])
    }
    const full = await storage.read()
    let generation = '0'
    const reopened = createConversationComposerDraftPersistence({ storage, now: () => 100,
      readDraftOwner: async key => ({ generation: key === 'new' ? generation : '0', acceptsUnversionedPrimary: true }),
      hasAcceptedSubmission: async () => { generation = '1'; return true },
    })
    const attempt = lane === 'primary' ? reopened.save('new', 'Obsolete') : reopened.defer!('new', 'composer-new', 'Obsolete', [])
    await expect(attempt).rejects.toThrow('draft_owner_changed')
    expect(await storage.read()).toEqual(full)
  })

  it('keeps a separate cap without evicting recovery and frees expired capacity without a reload', async () => {
    let stored: ConversationComposerDraftEnvelope | null = null
    let time = 100
    const storage = { read: async () => stored, write: async (value: ConversationComposerDraftEnvelope) => { stored = value }, remove: async () => { stored = null } }
    const owner = createConversationComposerDraftPersistence({ storage, now: () => time })
    for (let index = 0; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
      await owner.save(`primary-${index}`, `Primary ${index}`)
    }
    for (let index = 0; index < 24; index++) {
      await owner.defer!('chat', `composer-${index}`, `Recovery ${index}`, [])
    }
    const initial = await storage.read()
    expect(initial?.drafts).toHaveLength(CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS)
    expect(initial?.deferredDrafts).toHaveLength(24)
    await expect(owner.defer!('chat', 'composer-overflow', 'No slot yet', [])).rejects.toThrow('deferred_draft_limit_reached')
    expect(await storage.read()).toEqual(initial)

    time += CONVERSATION_COMPOSER_DRAFT_TTL_MS + 1
    await expect(owner.loadDeferred!('chat')).resolves.toBeNull()
    await owner.defer!('chat', 'composer-after-expiry', 'Now available', [])
    expect((await storage.read())?.deferredDrafts).toMatchObject([{ submissionId: 'composer-after-expiry' }])
  })

  it('cleans only the named recovery on conversation deletion and removes both lanes on reset', async () => {
    const { create, storage } = sharedDraftStorage()
    const writer = create()
    await writer.save('chat', 'Independent primary')
    await writer.defer!('chat', 'composer-first', 'First recovery', [])
    await writer.defer!('chat', 'composer-next', 'Next recovery', [])
    await writer.defer!('other', 'composer-other', 'Other recovery', [])
    await writer.removeDeferred!('chat')
    await expect(create().loadDeferred!('chat')).resolves.toBeNull()
    await expect(create().load('chat')).resolves.toMatchObject({ content: 'Independent primary' })
    await expect(create().loadDeferred!('other')).resolves.toMatchObject({ content: 'Other recovery' })

    await writer.clear()
    expect(await storage.read()).toBeNull()
    await expect(create().load('chat')).resolves.toBeNull()
    await expect(create().loadDeferred!('other')).resolves.toBeNull()
  })
})

import { composerDraftKeyForConversation, CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS } from '@/modules/conversations'

const mockStoredRecords = new Map<string, string>()
const mockRemoveItem = jest.fn(async (key: string) => { mockStoredRecords.delete(key) })
const mockHasReceipt = jest.fn(async (_submission: string, id?: string) => id === undefined)
const mockReadDraftOwner = jest.fn(async (_id: string) => ({ generation: '0', acceptsUnversionedPrimary: true }))
const mockReadDraftOwners = jest.fn(async (keys: readonly string[]) => new Map(keys.map(key => [key,
  key === 'retired' ? null : { generation: '0', acceptsUnversionedPrimary: true },
])))
const draftStorageKey = '@islemind/composer-drafts'

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: async (key: string) => mockStoredRecords.get(key) ?? null,
  setItem: async (key: string, value: string) => { mockStoredRecords.set(key, value) },
  removeItem: (key: string) => mockRemoveItem(key),
}))
jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: jest.fn() }))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  hasAcceptedComposerSubmission: mockHasReceipt,
  readComposerDraftOwner: mockReadDraftOwner,
  readComposerDraftOwners: mockReadDraftOwners,
} }))

function loadBootstrap(observeReset?: (commands: typeof import('@/presentation/features/conversations/conversationComposerDraftCommand')) => void): typeof import('./conversationComposerDrafts') {
  let bootstrap!: typeof import('./conversationComposerDrafts')
  jest.isolateModules(() => {
    bootstrap = require('./conversationComposerDrafts')
    observeReset?.(require('@/presentation/features/conversations/conversationComposerDraftCommand'))
  })
  return bootstrap
}

async function withWebLocks(test: () => Promise<void>): Promise<void> {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const tails = new Map<string, Promise<void>>()
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request<Result>(name: string, options: { mode: string }, work: () => Promise<Result>) {
      expect(options.mode).toBe('exclusive')
      const next = (tails.get(name) ?? Promise.resolve()).then(work)
      tails.set(name, next.then(() => undefined, () => undefined))
      return next
    } } },
  })
  try { await test() } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
}

describe('conversationComposerDrafts reset orchestration', () => {
  beforeEach(() => {
    mockStoredRecords.clear()
    mockRemoveItem.mockClear()
    mockHasReceipt.mockClear()
    mockReadDraftOwner.mockClear()
    mockReadDraftOwners.mockClear()
  })

  it('blocks draft work during reset and announces committed deletion only after removal', async () => {
    const status: boolean[] = []
    const committed = jest.fn()
    const { clearConversationComposerDraftPersistence } = loadBootstrap(commands => {
      commands.subscribeConversationComposerDraftReset(committed)
      commands.subscribeConversationComposerDraftResetStatus(() => { status.push(commands.getConversationComposerDraftResetStatus().pending) })
    })
    let releaseRemoval!: () => void
    const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve })
    let confirmRemovalStarted!: () => void
    const removalStarted = new Promise<void>((resolve) => { confirmRemovalStarted = resolve })
    mockRemoveItem.mockImplementationOnce(async (key) => {
      confirmRemovalStarted()
      await removalGate
      mockStoredRecords.delete(key)
    })

    const reset = clearConversationComposerDraftPersistence()
    await removalStarted

    expect(status).toEqual([true])
    expect(committed).not.toHaveBeenCalled()
    expect(mockRemoveItem).toHaveBeenCalledWith(draftStorageKey)

    releaseRemoval()
    await reset
    expect(status).toEqual([true, false])
    expect(committed).toHaveBeenCalledTimes(1)
  })

  it('reports failure to delete the last draft and leaves nothing for a fresh reader after retry', async () => {
    const { conversationComposerDraftPersistence: writer } = loadBootstrap()
    await writer.save('synthetic-chat', 'Draft that must not return after deletion.')
    mockRemoveItem.mockRejectedValueOnce(new Error('Synthetic storage failure'))

    await expect(writer.remove('synthetic-chat')).rejects.toMatchObject({
      name: 'ApplicationDataRecordPersistenceError', operation: 'remove', storageKey: 'COMPOSER_DRAFTS',
    })
    const { conversationComposerDraftPersistence: reader } = loadBootstrap()
    await expect(reader.load('synthetic-chat')).resolves.toMatchObject({ content: 'Draft that must not return after deletion.' })

    await writer.remove('synthetic-chat')
    const { conversationComposerDraftPersistence: freshReader } = loadBootstrap()
    await expect(freshReader.load('synthetic-chat')).resolves.toBeNull()
    expect(mockStoredRecords.has(draftStorageKey)).toBe(false)
  })

  it.each([
    ['JSON null', 'null'],
    ['a future envelope', JSON.stringify({ schema: 'islemind.composer-drafts.v2', entries: { chat: 'Retained text' } })],
    ['invalid JSON', '{'],
  ])('preserves %s until an explicit reset', async (_label, raw) => {
    mockStoredRecords.set(draftStorageKey, raw)
    const { conversationComposerDraftPersistence: persistence, clearConversationComposerDraftPersistence: clear } = loadBootstrap()

    const [read, write] = await Promise.allSettled([persistence.load('chat'), persistence.save('chat', 'Replacement')])
    expect({ read: read.status, write: write.status, stored: mockStoredRecords.get(draftStorageKey) }).toEqual({
      read: 'rejected', write: 'rejected', stored: raw,
    })

    await clear()
    expect(mockStoredRecords.has(draftStorageKey)).toBe(false)
    await expect(persistence.load('chat')).resolves.toBeNull()
  })

  it('preserves saves to different drafts and does not rewrite a draft another tab removed', async () => {
    await withWebLocks(async () => {
      const { conversationComposerDraftPersistence: first } = loadBootstrap()
      const { conversationComposerDraftPersistence: second } = loadBootstrap()
      await first.save('old-chat', 'Draft to remove')
      await second.load('old-chat')

      await Promise.all([first.save('first-chat', 'First draft'), second.save('second-chat', 'Second draft')])
      const { conversationComposerDraftPersistence: reader } = loadBootstrap()
      await expect(reader.load('first-chat')).resolves.toMatchObject({ content: 'First draft' })
      await expect(reader.load('second-chat')).resolves.toMatchObject({ content: 'Second draft' })

      await second.remove('old-chat')
      await first.append!('first-chat', 'Added passage')
      const { conversationComposerDraftPersistence: freshReader } = loadBootstrap()
      await expect(freshReader.load('old-chat')).resolves.toBeNull()
      await expect(freshReader.load('first-chat')).resolves.toMatchObject({ content: 'First draft\n\nAdded passage' })
      await expect(freshReader.load('second-chat')).resolves.toMatchObject({ content: 'Second draft' })
    })
  })

  it('scopes receipts and deletion generations to the real ID, even for a setup namesake', async () => {
    const setup = '__setup__', imported = composerDraftKeyForConversation(setup)
    const first = loadBootstrap().conversationComposerDraftPersistence
    await first.save(setup, 'First turn', undefined, [], 'composer-first')
    expect(mockReadDraftOwner).not.toHaveBeenCalled()
    await first.save(imported, 'Existing chat', undefined, [], 'composer-existing')
    expect(mockReadDraftOwner).toHaveBeenCalledWith(setup)
    const reader = loadBootstrap().conversationComposerDraftPersistence
    await expect(reader.load(setup)).resolves.toBeNull()
    await expect(reader.load(imported)).resolves.toMatchObject({ content: 'Existing chat' })
    expect(mockHasReceipt.mock.calls).toEqual([['composer-first', undefined], ['composer-existing', setup]])
    mockReadDraftOwner.mockResolvedValueOnce({ generation: '1', acceptsUnversionedPrimary: false })
    await expect(reader.load(imported)).resolves.toBeNull()
  })

  it('discards a deleted namesake during a batch check without evicting the older first turn', async () => {
    const writer = loadBootstrap().conversationComposerDraftPersistence
    const imported = composerDraftKeyForConversation('__setup__')
    await writer.save('__setup__', 'First turn', Date.now() - 10_000)
    await writer.save(imported, 'Deleted chat')
    for (let index = 2; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
      await writer.save('chat-' + index, 'Draft')
    }
    mockReadDraftOwners.mockImplementationOnce(async ids => new Map(ids.map(id => [id,
      id === '__setup__' ? null : { generation: '0', acceptsUnversionedPrimary: true },
    ])))
    await writer.save('new', 'Another draft')
    expect(mockReadDraftOwners.mock.calls[0][0]).toContain('__setup__')
    const reader = loadBootstrap().conversationComposerDraftPersistence
    await expect(reader.load('__setup__')).resolves.toMatchObject({ content: 'First turn' })
    await expect(reader.load(imported)).resolves.toBeNull()
  })

  it('checks saved chats in one batch without losing the unsent setup draft in another tab', async () => {
    await withWebLocks(async () => {
      const { conversationComposerDraftPersistence: first } = loadBootstrap()
      const { conversationComposerDraftPersistence: second } = loadBootstrap()
      await first.save('__setup__', 'First question', Date.now() - 10_000)
      for (let index = 2; index < CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS; index++) {
        await first.save('chat-' + index, 'Draft')
      }
      await first.save('retired', 'Deleted chat')
      expect(mockReadDraftOwners).not.toHaveBeenCalled()
      await second.append!('new', 'New source')
      expect(mockReadDraftOwners).toHaveBeenCalledTimes(1)
      const [keys] = mockReadDraftOwners.mock.calls[0]
      expect(keys).toHaveLength(CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS - 1)
      expect(keys).not.toContain('__setup__')
      await expect(first.load('__setup__')).resolves.toMatchObject({ content: 'First question' })
      await expect(first.load('retired')).resolves.toBeNull()
      await expect(first.load('new')).resolves.toMatchObject({ content: 'New source' })
    })
  })

  it('applies both concurrent additions to the same stored Web draft', async () => {
    await withWebLocks(async () => {
      const { conversationComposerDraftPersistence: first } = loadBootstrap()
      const { conversationComposerDraftPersistence: second } = loadBootstrap()
      await first.save('shared', 'Draft')
      await second.load('shared')

      await Promise.all([first.append!('shared', 'First passage'), second.append!('shared', 'Second passage')])

      await expect(first.load('shared')).resolves.toMatchObject({ content: 'Draft\n\nFirst passage\n\nSecond passage' })
    })
  })
})

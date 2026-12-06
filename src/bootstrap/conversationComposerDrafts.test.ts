const mockStoredRecords = new Map<string, string>()
const mockRemoveItem = jest.fn(async (key: string) => { mockStoredRecords.delete(key) })
const draftStorageKey = '@islemind/composer-drafts'

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: async (key: string) => mockStoredRecords.get(key) ?? null,
  setItem: async (key: string, value: string) => { mockStoredRecords.set(key, value) },
  removeItem: (key: string) => mockRemoveItem(key),
}))
jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: jest.fn() }))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  readComposerDraftOwner: async () => ({ generation: '0', acceptsUnversionedPrimary: true }),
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

import {
  createKeyValueTavernWorkspaceRepository,
  TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY,
} from './keyValueTavernWorkspaceRepository'
import {
  cloneCanonicalTavernSnapshot,
  createEmptyTavernSnapshot,
  normalizeTavernSnapshot,
  tavernSnapshotCodec,
  upsertTavernCharacter,
  upsertTavernPendingWriteback,
  upsertTavernRelationshipMemory,
} from '../domain/tavernSnapshotPolicy'
import { createTavernWorkspaceApplication } from '../application/tavernWorkspaceApplication'
import { createTavernWorkspacePersistence } from '../application/tavernWorkspacePersistence'

const now = () => 100

async function seedWorkspaceExport() {
  const empty = createEmptyTavernSnapshot(now())
  const visible = upsertTavernCharacter(empty, { id: 'character', name: 'Visible character' }, now())
  const privateMemory = upsertTavernRelationshipMemory(empty, {
    id: 'private-memory',
    characterId: 'character',
    content: 'Private relationship note',
    userVisible: false,
  }, now())
  const pending = upsertTavernPendingWriteback(empty, {
    id: 'pending-writeback',
    sceneChangeProposal: {
      sceneId: 'scene',
      narrativeGoal: 'Proposed scene change',
      reason: 'Requires review',
      requiresUserConfirmation: true,
    },
  }, now())
  const stored = new Map<string, string>()
  const storage = {
    get: jest.fn(async (key: string) => stored.get(key) ?? null),
    set: jest.fn(async (key: string, value: string) => { stored.set(key, value) }),
    remove: jest.fn(async (key: string) => { stored.delete(key) }),
  }
  const repository = createKeyValueTavernWorkspaceRepository({ storage, codec: tavernSnapshotCodec, now })
  const persistence = createTavernWorkspacePersistence({
    repository, createEmptySnapshot: createEmptyTavernSnapshot, cloneSnapshot: cloneCanonicalTavernSnapshot, now,
  })
  const application = createTavernWorkspaceApplication({ persistence, now })
  expect(await repository.replaceAll({
    expectedRepositoryRevision: 0,
    scopes: [
      { scopeId: 'z-visible', snapshot: visible },
      { scopeId: 'unlinked-empty', snapshot: empty },
      { scopeId: 'a-private', snapshot: privateMemory },
      { scopeId: 'linked-empty', snapshot: empty },
      { scopeId: 'pending', snapshot: pending },
      { scopeId: 'foreign-empty', snapshot: empty },
    ],
    activeScopeLinks: {
      conversation: 'linked-empty',
      'conversation-with-memory': 'a-private',
      'unknown-conversation': 'foreign-empty',
    },
  })).toMatchObject({ ok: true })
  storage.get.mockClear()
  storage.set.mockClear()
  storage.remove.mockClear()

  return { application, empty, visible, privateMemory, pending, storage, stored, repository, persistence }
}

describe('Tavern workspace mutation lock failures', () => {
  it.each([
    { label: 'throws synchronously', failLock: () => { throw new Error('Lock unavailable') } },
    { label: 'rejects asynchronously', failLock: () => Promise.reject(new Error('Lock unavailable')) },
  ])('returns a retryable failure and recovers when the lock $label', async ({ failLock }) => {
    const { empty, storage, stored } = await seedWorkspaceExport()
    const original = stored.get(TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY)
    let lockAttempts = 0
    const repository = createKeyValueTavernWorkspaceRepository({
      storage: {
        ...storage,
        runExclusive<Value>(_key: string, work: () => Promise<Value>): Promise<Value> {
          lockAttempts += 1
          return lockAttempts === 1 ? failLock() : work()
        },
      },
      codec: tavernSnapshotCodec,
      now,
    })
    const input = { scopeId: 'lock-retry', snapshot: empty, updatedAt: now() }

    await expect(repository.createScope(input)).resolves.toMatchObject({
      ok: false,
      error: { code: 'persistence_failed', retryable: true },
    })
    expect(lockAttempts).toBe(1)
    expect(storage.get).not.toHaveBeenCalled()
    expect(storage.set).not.toHaveBeenCalled()
    expect(storage.remove).not.toHaveBeenCalled()
    expect(stored.get(TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY)).toBe(original)

    await expect(repository.createScope(input)).resolves.toMatchObject({
      ok: true,
      value: { scopeId: input.scopeId, snapshot: empty, revision: 1 },
    })
    expect(lockAttempts).toBe(2)
    expect(storage.get).toHaveBeenCalledTimes(1)
    expect(storage.set).toHaveBeenCalledTimes(1)
    expect(storage.remove).not.toHaveBeenCalled()
    await expect(repository.getScope(input.scopeId)).resolves.toMatchObject({
      ok: true,
      value: { snapshot: empty, revision: 1 },
    })
  })

  it('returns cancelled without accessing storage when the signal aborts before a waiting lock rejects', async () => {
    const { empty, storage, stored } = await seedWorkspaceExport()
    const original = stored.get(TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY)
    let markLockRequested!: () => void
    let rejectLock!: (error: Error) => void
    const lockRequested = new Promise<void>((resolve) => { markLockRequested = resolve })
    const waitingLock = new Promise<never>((_resolve, reject) => { rejectLock = reject })
    const repository = createKeyValueTavernWorkspaceRepository({
      storage: {
        ...storage,
        runExclusive<Value>(): Promise<Value> {
          markLockRequested()
          return waitingLock
        },
      },
      codec: tavernSnapshotCodec,
      now,
    })
    const controller = new AbortController()
    const creating = repository.createScope({
      scopeId: 'cancelled-lock', snapshot: empty, updatedAt: now(),
    }, { signal: controller.signal })
    const result = expect(creating).resolves.toMatchObject({
      ok: false,
      error: { code: 'cancelled', retryable: false },
    })

    await lockRequested
    controller.abort()
    rejectLock(new Error('Lock unavailable'))

    await result
    expect(storage.get).not.toHaveBeenCalled()
    expect(storage.set).not.toHaveBeenCalled()
    expect(storage.remove).not.toHaveBeenCalled()
    expect(stored.get(TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY)).toBe(original)
  })
})

describe('Tavern workspace snapshot reads', () => {
  it('rejects a single export when storage fails instead of returning an empty snapshot', async () => {
    const { application, storage } = await seedWorkspaceExport()
    storage.get.mockRejectedValueOnce(new Error('Read unavailable'))

    await expect(application.exportTavernSnapshot({}, 'z-visible')).rejects.toMatchObject({ code: 'persistence_failed' })
    expect(storage.set).not.toHaveBeenCalled()
  })

  it('keeps empty exports for missing scopes and the normal load fallback for unavailable storage', async () => {
    const { application, empty, storage } = await seedWorkspaceExport()
    await expect(application.exportTavernSnapshot({}, 'missing')).resolves.toEqual(empty)

    storage.get.mockRejectedValueOnce(new Error('Read unavailable'))
    await expect(application.loadTavernSnapshot('z-visible')).resolves.toEqual(empty)
    expect(storage.set).not.toHaveBeenCalled()
  })
})

describe('Tavern workspace batch export', () => {
  it.each([
    { includeHiddenMemory: false, includePendingWritebacks: false },
    { includeHiddenMemory: true, includePendingWritebacks: false },
    { includeHiddenMemory: false, includePendingWritebacks: true },
    { includeHiddenMemory: true, includePendingWritebacks: true },
  ])('audits the original snapshot with hidden=$includeHiddenMemory and pending=$includePendingWritebacks', async (options) => {
    const { application, privateMemory } = await seedWorkspaceExport()
    const mixed = normalizeTavernSnapshot({
      ...privateMemory,
      pendingWritebacks: [
        {
          id: 'mixed',
          relationshipMemoryCandidates: [
            { id: 'private', content: 'Private note', suggestedUserVisible: false },
            { id: 'public', content: 'Public note', suggestedUserVisible: true },
          ],
          evidence: ['memory:private-memory', 'memory-candidate:private', 'memory-candidate:public'],
        },
        {
          id: 'private-only',
          relationshipMemoryCandidates: [{ id: 'other', content: 'Other private note', suggestedUserVisible: false }],
          evidence: ['memory:private-memory', 'memory-candidate:other'],
        },
      ],
    }, now())
    await application.saveTavernSnapshot(mixed, 'mixed')

    const entries = await application.exportTavernSnapshots(options)
    const entry = entries.find(({ scopeId }) => scopeId === 'mixed')
    const { includeHiddenMemory, includePendingWritebacks } = options
    expect(entry?.exportAudit).toMatchObject({
      ...options,
      hiddenRelationshipMemoryOmitted: includeHiddenMemory ? 0 : 1,
      pendingWritebackOmitted: includePendingWritebacks ? 0 : 2,
      pendingRelationshipMemoryCandidateOmitted: includePendingWritebacks ? 0 : 3,
      hiddenPendingRelationshipMemoryCandidateOmitted: includePendingWritebacks && !includeHiddenMemory ? 2 : 0,
    })
    expect(entry?.snapshot.relationshipMemories).toEqual(includeHiddenMemory ? mixed.relationshipMemories : [])
    if (!includePendingWritebacks) {
      expect(entry?.snapshot.pendingWritebacks).toEqual([])
    } else if (includeHiddenMemory) {
      expect(entry?.snapshot.pendingWritebacks).toEqual(mixed.pendingWritebacks)
    } else {
      expect(entry?.snapshot.pendingWritebacks).toMatchObject([{
        id: 'mixed',
        relationshipMemoryCandidates: [{ id: 'public' }],
        evidence: ['memory-candidate:public'],
      }])
    }
  })

  it('keeps hidden memories out of a single export when options change during the read', async () => {
    const { application, empty } = await seedWorkspaceExport()
    const options = { includeHiddenMemory: false }
    const exporting = application.exportTavernSnapshot(options, 'a-private')
    options.includeHiddenMemory = true

    await expect(exporting).resolves.toEqual(empty)
  })

  it('uses the initial conversation and scope filters for a links-only export', async () => {
    const { application, storage } = await seedWorkspaceExport()
    const conversationIds = ['conversation', 'unknown-conversation']
    const scopeIds = ['linked-empty', 'a-private']
    const exporting = application.exportTavernActiveScopeLinks({ conversationIds, scopeIds })
    conversationIds.push('conversation-with-memory')
    scopeIds.push('foreign-empty')

    await expect(exporting).resolves.toEqual({ conversation: 'linked-empty' })
    expect(storage.get).toHaveBeenCalledTimes(1)
  })

  it('reads once and preserves order, privacy audits and the requested linked empty scope', async () => {
    const { application, empty, visible, storage } = await seedWorkspaceExport()

    const options = { includeHiddenMemory: false, includePendingWritebacks: false, includeEmptyScopeIds: ['linked-empty'] }
    const exporting = application.exportTavernSnapshots(options)
    options.includeHiddenMemory = true
    options.includePendingWritebacks = true
    options.includeEmptyScopeIds[0] = 'foreign-empty'
    const entries = await exporting

    expect(entries).toMatchObject([
      { scopeId: 'z-visible', snapshot: visible },
      { scopeId: 'a-private', snapshot: empty, exportAudit: { hiddenRelationshipMemoryOmitted: 1 } },
      { scopeId: 'linked-empty', snapshot: empty },
      {
        scopeId: 'pending',
        snapshot: empty,
        exportAudit: { pendingWritebackOmitted: 1, pendingSceneChangeOmitted: 1 },
      },
    ])
    expect(storage.get).toHaveBeenCalledTimes(1)
    expect(storage.set).not.toHaveBeenCalled()
    expect(storage.remove).not.toHaveBeenCalled()
  })

  it('uses one snapshot for entries and links, preserving empty scopes only for known conversations', async () => {
    const { application, empty, visible, privateMemory, pending, storage } = await seedWorkspaceExport()

    const conversationIds = ['conversation', 'conversation-with-memory']
    const options = { includeHiddenMemory: true, includePendingWritebacks: true }
    const exporting = application.exportTavernWorkspaceState(conversationIds, options)
    conversationIds[0] = 'unknown-conversation'
    options.includeHiddenMemory = false
    options.includePendingWritebacks = false
    const { entries, activeScopeLinks } = await exporting

    expect(entries).toMatchObject([
      { scopeId: 'z-visible', snapshot: visible },
      { scopeId: 'a-private', snapshot: privateMemory },
      { scopeId: 'linked-empty', snapshot: empty },
      { scopeId: 'pending', snapshot: pending },
    ])
    expect(activeScopeLinks).toEqual({ conversation: 'linked-empty', 'conversation-with-memory': 'a-private' })
    expect(storage.get).toHaveBeenCalledTimes(1)
  })

  it('rejects the whole export when a stored scope is corrupt', async () => {
    const { application, stored } = await seedWorkspaceExport()
    const envelope = JSON.parse(stored.get(TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY)!)
    // This scope would be omitted if healthy, but must still be validated.
    envelope.scopes.find((scope: { scopeId: string }) => scope.scopeId === 'unlinked-empty').snapshot = {}
    stored.set(TAVERN_WORKSPACE_KEY_VALUE_STORAGE_KEY, JSON.stringify(envelope))

    await expect(application.exportTavernSnapshots()).rejects.toMatchObject({ code: 'corrupt_record' })
  })
})

describe('Tavern workspace duplication', () => {
  it('does not create an empty copy when reading the source fails', async () => {
    const { application, storage } = await seedWorkspaceExport()
    storage.get.mockRejectedValueOnce(new Error('Read unavailable'))

    await expect(application.duplicateTavernScope('z-visible', 'copy')).rejects.toMatchObject({ code: 'persistence_failed' })
    expect(storage.set).not.toHaveBeenCalled()
    expect(storage.remove).not.toHaveBeenCalled()
  })

  it('keeps pending writebacks out of the copy if the option changes during the read', async () => {
    const { application, empty, repository } = await seedWorkspaceExport()
    const options = { includePendingWritebacks: false }
    const copying = application.duplicateTavernScope('pending', 'copy', options)
    options.includePendingWritebacks = true

    await expect(copying).resolves.toMatchObject({
      scopeId: 'copy',
      snapshot: empty,
      duplicateAudit: { includePendingWritebacks: false, pendingWritebackOmitted: 1 },
    })
    expect(await repository.getScope('copy')).toMatchObject({ ok: true, value: { snapshot: empty } })
  })

  it('lists workspaces only once when choosing an automatic copy name', async () => {
    const { application, persistence, visible } = await seedWorkspaceExport()
    const listScopes = jest.spyOn(persistence, 'listScopes')

    const copy = await application.duplicateTavernScope('z-visible')

    expect(copy.scopeId).not.toBe('z-visible')
    expect(copy.snapshot).toEqual(visible)
    expect(listScopes).toHaveBeenCalledTimes(1)
  })

  it('keeps the numeric suffix when a generated name already uses the entire scope ID limit', async () => {
    const { persistence, repository, visible, privateMemory } = await seedWorkspaceExport()
    const longId = 'x'.repeat(160)
    const application = createTavernWorkspaceApplication({ now, persistence, generateDuplicateScopeId: () => longId })

    const first = await application.duplicateTavernScope('z-visible')
    const second = await application.duplicateTavernScope('a-private')

    expect(first.scopeId).toBe(longId)
    expect(second.scopeId).toBe(`${'x'.repeat(158)}-2`)
    expect(await repository.getScope(first.scopeId)).toMatchObject({ ok: true, value: { snapshot: visible } })
    expect(await repository.getScope(second.scopeId)).toMatchObject({ ok: true, value: { snapshot: privateMemory } })
  })

  it('creates distinct copies when concurrent requests choose the same target scope', async () => {
    const { persistence, visible, privateMemory, repository } = await seedWorkspaceExport()
    let initialListCalls = 0
    let releaseInitialLists!: () => void
    const initialListsReleased = new Promise<void>((resolve) => { releaseInitialLists = resolve })
    const concurrentApplication = createTavernWorkspaceApplication({
      now,
      persistence: {
        ...persistence,
        async listScopes(options) {
          const result = await persistence.listScopes(options)
          initialListCalls += 1
          if (initialListCalls <= 2) {
            if (initialListCalls === 2) releaseInitialLists()
            await initialListsReleased
          }
          return result
        },
      },
    })

    const [visibleCopy, privateCopy] = await Promise.all([
      concurrentApplication.duplicateTavernScope('z-visible', 'shared-target'),
      concurrentApplication.duplicateTavernScope('a-private', 'shared-target'),
    ])

    expect(visibleCopy.scopeId).not.toBe(privateCopy.scopeId)
    expect([visibleCopy.scopeId, privateCopy.scopeId]).toContain('shared-target')
    expect(visibleCopy.snapshot.characters).toEqual(visible.characters)
    expect(privateCopy.snapshot.relationshipMemories).toEqual(privateMemory.relationshipMemories)
    expect(await repository.getScope(visibleCopy.scopeId)).toMatchObject({ ok: true, value: { snapshot: visible } })
    expect(await repository.getScope(privateCopy.scopeId)).toMatchObject({ ok: true, value: { snapshot: privateMemory } })
  })
})

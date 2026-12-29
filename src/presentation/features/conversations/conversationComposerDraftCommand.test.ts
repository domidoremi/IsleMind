import { composerDraftKeyForConversation, createConversationComposerDraftPersistence,
  type ConversationStorePersistencePort } from '@/modules/conversations'
import type { Conversation } from '@/types/chatContracts'
import { Platform } from 'react-native'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import {
  appendToConversationComposerDraft, bindConversationComposerDraftPersistence, deferConversationComposerDraft, holdQueuedConversationComposerDraft,
  loadConversationComposerDraft, loadDeferredConversationComposerDraft, notifyConversationComposerDraftReset,
  prepareConversationDraftRetirement, promoteDeferredConversationComposerDraft, readConversationDraftRecovery, registerConversationDraftAppender,
  releaseConversationComposerDraftPersistence, removeConversationDraftRecovery, resetConversationComposerDrafts, retainConversationDraftRecovery, saveConversationComposerDraft,
  setTemporaryEditorInput, settleConversationDraftRecovery, subscribeDeferredConversationComposerDrafts,
} from './conversationComposerDraftCommand'
import { bindConversationStorePersistence, deleteConversationRecord, notifyConversationEditorInvalidation, releaseConversationStorePersistence,
  replaceConversationRecords } from './conversationStorePersistenceCommand'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('composer draft append ownership', () => {
  let owner: ReturnType<typeof createOwner>
  const releases: (() => void)[] = []
  let stored: unknown
  let write: jest.MockedFunction<(value: unknown) => Promise<void>>
  let remove: jest.MockedFunction<() => Promise<void>>
  const createOwner = () => ({ ...createConversationComposerDraftPersistence({
    storage: { read: async () => stored, write, remove }, onTemporaryInputChange: setTemporaryEditorInput,
  }) })
  beforeEach(() => {
    stored = null
    write = jest.fn(async value => { stored = value })
    remove = jest.fn(async () => { stored = null })
    owner = createOwner()
    bindConversationComposerDraftPersistence(owner)
  })
  afterEach(() => {
    releases.splice(0).forEach(release => release())
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(owner)
  })

  it('rechecks a newly mounted owner after waiting for the saved draft', async () => {
    const pending = deferred<Awaited<ReturnType<typeof owner.load>>>()
    const load = jest.spyOn(owner, 'load')
    load.mockReturnValueOnce(pending.promise)
    const append = jest.spyOn(owner, 'append')
    const applying = appendToConversationComposerDraft('chat', '> Source')
    const mounted = jest.fn()
    releases.push(registerConversationDraftAppender('chat', mounted))
    pending.resolve({ key: 'chat', content: 'Old stored draft', updatedAt: 1 })
    await applying
    expect(mounted).toHaveBeenCalledWith('> Source')
    expect(append).not.toHaveBeenCalled()
  })

  it('keeps excerpts and queued messages for an imported setup namesake out of the new-chat editor', async () => {
    const setup = jest.fn()
    releases.push(registerConversationDraftAppender('__setup__', setup))
    await owner.save('__setup__', 'First question')
    await appendToConversationComposerDraft('__setup__', '> Imported source')
    expect(setup).not.toHaveBeenCalled()
    await expect(deferConversationComposerDraft('__setup__', 'queued', 'Pending question', [], () => true)).resolves.toBe(true)
    await expect(loadDeferredConversationComposerDraft('__setup__')).resolves.toBeNull()
    const imported = composerDraftKeyForConversation('__setup__')
    await expect(loadDeferredConversationComposerDraft(imported)).resolves.toMatchObject({ content: 'Pending question' })
    await expect(createOwner().load(imported)).resolves.toMatchObject({ content: '> Imported source' })
    await expect(createOwner().load('__setup__')).resolves.toMatchObject({ content: 'First question' })
  })

  it('rejects ambiguous mounted owners instead of choosing one', async () => {
    const first = jest.fn(), second = jest.fn()
    releases.push(registerConversationDraftAppender('chat', first), registerConversationDraftAppender('chat', second))
    await expect(appendToConversationComposerDraft('chat', '> Source')).rejects.toThrow('draft_owner_ambiguous')
    expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled()
    expect(stored).toBeNull()
  })

  it('removes only a stale matching text fallback before appending and retains attachment identity', async () => {
    await owner.save('chat', 'Committed text', undefined, [{ id: 'doc', documentId: 'doc', name: 'Document' }])
    const attachment = { id: 'doc', type: 'text' as const, uri: '', name: 'Document', size: 0, mimeType: 'text/plain', savedDocumentId: 'doc' }
    retainConversationDraftRecovery('chat', { content: 'Committed text', attachments: [attachment] })
    await appendToConversationComposerDraft('chat', '> Source')
    expect((await owner.load('chat'))?.content).toBe('Committed text\n\n> Source')
    expect(readConversationDraftRecovery('chat')?.content).toBeUndefined()
    expect(readConversationDraftRecovery('chat')?.attachments[0]).toBe(attachment)
  })

  it.each([
    ['succeeds', 'during'],
    ['succeeds', 'after'],
    ['fails', 'during'],
    ['fails', 'after'],
  ] as const)('keeps only the current attachment owner when a cold append %s and acceptance arrives %s the write', async (outcome, timing) => {
    const key = 'chat'
    const submissionId = 'send-a'
    const photo = { id: 'photo', type: 'image' as const, uri: 'blob:temporary', name: 'Photo', size: 10, mimeType: 'image/png' }
    await owner.save(key, 'Submitted question', undefined, [], submissionId)
    retainConversationDraftRecovery(key, { content: 'Submitted question', attachments: [photo], submissionId })
    const retire = prepareConversationDraftRetirement(key, submissionId)

    const writing = deferred<void>()
    const finishWrite = deferred<void>()
    write.mockImplementationOnce(async value => {
      writing.resolve()
      await finishWrite.promise
      if (outcome === 'fails') throw new Error('append write failed')
      stored = value
    })
    const applying = appendToConversationComposerDraft(key, '> Source')
    const result = outcome === 'fails' ? expect(applying).rejects.toThrow('append write failed') : expect(applying).resolves.toBeUndefined()
    await writing.promise
    const retiring = timing === 'during' ? retire() : undefined
    finishWrite.resolve()
    await result
    if (timing === 'after' && outcome === 'fails') {
      expect(readConversationDraftRecovery(key)).toEqual({ attachments: [photo], submissionId })
    }
    await (retiring ?? retire())

    if (outcome === 'succeeds') {
      expect((await owner.load(key))?.content).toBe('Submitted question\n\n> Source')
      expect(readConversationDraftRecovery(key)).toEqual({ attachments: [photo] })
    } else {
      expect(await owner.load(key)).toBeNull()
      expect(readConversationDraftRecovery(key)).toBeUndefined()
    }
  })

  it('does not append to an accepted snapshot when every exact cleanup fails', async () => {
    const key = 'chat'
    const submissionId = 'accepted-send'
    const document = { id: 'document', documentId: 'saved-notes', name: 'Notes' }
    const photo = { id: 'photo', type: 'image' as const, uri: 'blob:temporary', name: 'Photo', size: 10, mimeType: 'image/png' }
    await owner.save(key, 'Submitted question', undefined, [document], submissionId)
    retainConversationDraftRecovery(key, { content: 'Submitted question', submissionId, attachments: [photo, {
      id: document.id, savedDocumentId: document.documentId, name: document.name, type: 'text', uri: '', mimeType: 'text/plain', size: 0,
    }] })
    remove.mockRejectedValue(new Error('delete failed'))
    const exactRemove = jest.spyOn(owner, 'remove')

    await prepareConversationDraftRetirement(key, submissionId)()

    expect(exactRemove).toHaveBeenCalledWith(key, submissionId)
    expect(remove).toHaveBeenCalledTimes(1)
    await expect(createOwner().load(key)).resolves.toMatchObject({ content: 'Submitted question', documents: [document], submissionId })

    await appendToConversationComposerDraft(key, '> New excerpt')

    expect(remove).toHaveBeenCalledTimes(2)
    await expect(createOwner().load(key)).resolves.toEqual({ key, content: '> New excerpt', updatedAt: expect.any(Number) })
    expect(readConversationDraftRecovery(key)).toBeUndefined()
  })

  it.each(['replacing the owner', 'successfully resetting drafts'] as const)('ignores late acceptance after %s', async (change) => {
    const key = 'chat'
    const submissionId = 'same-submission-id'
    await owner.save(key, 'Old snapshot', undefined, [], submissionId)
    const retire = prepareConversationDraftRetirement(key, submissionId)
    const oldRemove = jest.spyOn(owner, 'remove')

    if (change === 'replacing the owner') {
      releaseConversationComposerDraftPersistence(owner)
      owner = createOwner()
      bindConversationComposerDraftPersistence(owner)
    } else {
      await resetConversationComposerDrafts(() => owner.clear())
    }
    const currentRemove = jest.spyOn(owner, 'remove')
    // Reuse the ID so validating the ID alone would clear the wrong snapshot.
    await owner.save(key, 'New snapshot', undefined, [], submissionId)

    await retire()

    expect(oldRemove).not.toHaveBeenCalled()
    expect(currentRemove).not.toHaveBeenCalled()
    await expect(createOwner().load(key)).resolves.toMatchObject({ content: 'New snapshot', submissionId })
  })

  it('invalidates detached recovery and pending completion even when no editor is mounted', async () => {
    const stale = { content: 'Unsaved text', attachments: [] }
    retainConversationDraftRecovery('chat', stale)
    notifyConversationComposerDraftReset()
    settleConversationDraftRecovery('chat', stale)
    expect(readConversationDraftRecovery('chat')).toBeUndefined()
    await appendToConversationComposerDraft('chat', '> After reset')
    expect((await owner.load('chat'))?.content).toBe('> After reset')
  })

  it('rejects a cold append when only the detached document selection is newer than the stored draft', async () => {
    await owner.save('chat', 'Question', undefined, [{ id: 'selection', documentId: 'old', name: 'Title' }])
    retainConversationDraftRecovery('chat', { content: 'Question', attachments: [
      { id: 'selection', savedDocumentId: 'new', name: 'Title', type: 'text', uri: '', mimeType: 'text/plain', size: 0 },
    ] })
    await expect(appendToConversationComposerDraft('chat', '> Source')).rejects.toThrow('draft_owner_unavailable')
    expect((await owner.load('chat'))?.content).toBe('Question')
    expect((await owner.load('chat'))?.documents?.[0].documentId).toBe('old')
  })

  it('does not create a durable orphan if a temporary branch is discarded while reading an excerpt target', async () => {
    owner.openTemporary('branch')
    const pending = deferred<Awaited<ReturnType<typeof owner.load>>>()
    jest.spyOn(owner, 'load').mockReturnValueOnce(pending.promise)
    const applying = appendToConversationComposerDraft('branch', '> Excerpt')
    notifyConversationEditorInvalidation(new Set(['branch']), 'discard')
    await owner.finishTemporary('branch', false)
    pending.resolve(null)
    await expect(applying).rejects.toThrow('draft_owner_changed')
    expect(write).not.toHaveBeenCalled()
    expect(await createOwner().load('branch')).toBeNull()
  })

  it('does not append after a reset during the saved-draft read', async () => {
    const pending = deferred<Awaited<ReturnType<typeof owner.load>>>()
    jest.spyOn(owner, 'load').mockReturnValueOnce(pending.promise)
    const append = jest.spyOn(owner, 'append')
    const applying = appendToConversationComposerDraft('chat', '> Before reset')
    notifyConversationComposerDraftReset()
    pending.resolve(null)
    await expect(applying).rejects.toThrow('draft_owner_changed')
    expect(append).not.toHaveBeenCalled()
  })

  const document = { id: 'doc', savedDocumentId: 'doc', name: 'Notes', type: 'text' as const, uri: '', mimeType: 'text/plain', size: 0 }
  const photo = { id: 'photo', type: 'image' as const, uri: 'blob:temporary', name: 'Photo', size: 10, mimeType: 'image/png' }

  describe('Web unload with deferred files', () => {
    let browser: EventTarget
    function warns() { return !browser.dispatchEvent(new Event('beforeunload', { cancelable: true })) }

    beforeEach(() => {
      const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
      browser = new EventTarget()
      Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
      releases.push(() => {
        if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
        else Reflect.deleteProperty(globalThis, 'window')
      })
    })

    it('warns for unsent temporary text until the final editor is cleared, saved or discarded', async () => {
      owner.openTemporary('branch')
      owner.openTemporary('scene')
      expect(warns()).toBe(false)
      await owner.save('branch', 'New thought')
      expect(warns()).toBe(true)
      await owner.remove('branch')
      expect(warns()).toBe(false)
      await owner.save('branch', 'Continuation')
      await owner.save('scene', 'Question')
      await owner.finishTemporary('branch', true)
      expect(warns()).toBe(true)
      await owner.finishTemporary('scene', false)
      expect(warns()).toBe(false)
      expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    })

    it.each(['commit', 'acceptance', 'deletion', 'reset', 'unbind'] as const)(
      'stops warning after %s retires the last temporary file', async action => {
        await deferConversationComposerDraft('saved', 'doc-only', 'Durable', [document], () => true)
        expect(warns()).toBe(false)
        const release = await holdQueuedConversationComposerDraft('chat', 'queued', 'Queued', [photo], () => true)
        if (!release) throw new Error('Queue was not saved')
        await prepareConversationDraftRetirement('chat', 'queued')('queued')
        expect(warns()).toBe(true)
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        if (action === 'commit') release(true)
        else if (action === 'acceptance') await prepareConversationDraftRetirement('chat', 'queued')()
        else if (action === 'reset') notifyConversationComposerDraftReset()
        else if (action === 'unbind') releaseConversationComposerDraftPersistence(owner)
        else {
          const port = { deleteRecord: async () => {} } as unknown as ConversationStorePersistencePort
          bindConversationStorePersistence(port)
          releases.push(() => releaseConversationStorePersistence(port))
          await deleteConversationRecord('chat')
        }
        expect(warns()).toBe(false)
        expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
        release()
        expect(warns()).toBe(false)
      },
    )

    it('retains the APK update blocker after a failed Android image send until its receipt or cleanup', async () => {
      const platform = jest.replaceProperty(Platform, 'OS', 'android')
      try {
        const release = await holdQueuedConversationComposerDraft('chat', 'android-queued-photo', 'caption', [photo], () => true)
        if (!release) throw new Error('Android queue was not saved')
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        release()
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        await prepareConversationDraftRetirement('chat', 'android-queued-photo')('sent')
        expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      } finally {
        notifyConversationComposerDraftReset()
        platform.restore()
      }
    })

    it('blocks Android updates for temporary files in detached direct-send recovery', () => {
      const platform = jest.replaceProperty(Platform, 'OS', 'android')
      try {
        retainConversationDraftRecovery('chat', { attachments: [photo] })
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        removeConversationDraftRecovery('chat')
        expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      } finally {
        notifyConversationComposerDraftReset()
        platform.restore()
      }
    })

    it.each(['accepted', 'unsent', 'unavailable'] as const)('checks a photo-only receipt before a detached append: %s', async outcome => {
      const submissionId = 'composer-attachment-only'
      const lookup = jest.fn(async () => {
        if (outcome === 'unavailable') throw new Error('receipt unavailable')
        return outcome === 'accepted'
      })
      releaseConversationComposerDraftPersistence(owner)
      owner = createConversationComposerDraftPersistence({ storage: { read: async () => stored, write, remove }, hasAcceptedSubmission: lookup })
      bindConversationComposerDraftPersistence(owner)
      const recovery = { attachments: [photo], submissionId, warnOnWebUnload: true }
      retainConversationDraftRecovery('chat', recovery)
      expect(warns()).toBe(true)
      const adding = appendToConversationComposerDraft('chat', '> Quote')
      if (outcome === 'unavailable') {
        await expect(adding).rejects.toThrow('receipt unavailable')
        expect(write).not.toHaveBeenCalled()
        expect(readConversationDraftRecovery('chat')).toBe(recovery)
      } else {
        await adding
        await expect(owner.load('chat')).resolves.toMatchObject({ content: '> Quote' })
        expect(readConversationDraftRecovery('chat')).toEqual(outcome === 'accepted' ? undefined : { attachments: [photo], warnOnWebUnload: true })
      }
      expect(lookup).toHaveBeenCalledWith('chat', submissionId)
      expect(warns()).toBe(outcome !== 'accepted')
    })

    it.each(['succeeds', 'fails'] as const)('transfers the warning when a detached append %s during acceptance', async outcome => {
      await deferConversationComposerDraft('chat', 'queued', 'Question', [photo], () => true)
      await promoteDeferredConversationComposerDraft('chat', 'queued', 'adopted')
      const writing = deferred<void>(), finish = deferred<void>()
      write.mockImplementationOnce(async value => {
        writing.resolve()
        await finish.promise
        if (outcome === 'fails') throw new Error('append failed')
        stored = value
      })
      const append = appendToConversationComposerDraft('chat', '> Quote')
      const result = outcome === 'fails' ? expect(append).rejects.toThrow('append failed') : expect(append).resolves.toBeUndefined()
      await writing.promise
      const retired = prepareConversationDraftRetirement('chat', 'adopted')()
      finish.resolve()
      await result
      await retired
      expect(warns()).toBe(outcome === 'succeeds')
      removeConversationDraftRecovery('chat')
      expect(warns()).toBe(false)
    })

    it('keeps the other chat protected through promotion without a mounted editor', async () => {
      await deferConversationComposerDraft('chat', 'one', 'First', [photo], () => true)
      await deferConversationComposerDraft('other', 'two', 'Second', [photo], () => true)
      await prepareConversationDraftRetirement('chat', 'one')()
      expect(warns()).toBe(true)
      await expect(promoteDeferredConversationComposerDraft('other', 'two', 'adoption')).resolves.toMatchObject({ attachments: [photo] })
      expect(warns()).toBe(true)
      await prepareConversationDraftRetirement('other', 'adoption')()
      expect(warns()).toBe(false)
    })
  })

  it('parks only durable references and returns only the exact key and submission’s temporary files after promotion', async () => {
    const listener = jest.fn()
    releases.push(subscribeDeferredConversationComposerDrafts(listener))
    const key = 'chat'
    await owner.save(key, 'Newer draft')
    await expect(deferConversationComposerDraft(key, 'first', 'First question', [document, photo], () => true)).resolves.toBe(true)
    await expect(deferConversationComposerDraft('other', 'first', 'Different chat', [], () => true)).resolves.toBe(true)
    await expect(deferConversationComposerDraft(key, 'second', 'Second question', [], () => true)).resolves.toBe(true)
    await expect(createOwner().loadDeferred?.(key)).resolves.toMatchObject({ content: 'First question', documents: [{ id: 'doc', documentId: 'doc', name: 'Notes' }] })
    expect(JSON.stringify(stored)).not.toContain(photo.uri)
    await expect(promoteDeferredConversationComposerDraft(key, 'second', 'adopted-second')).resolves.toBeNull()
    await expect(promoteDeferredConversationComposerDraft(key, 'first', 'adopted-first')).resolves.toBeNull()
    await expect(owner.load(key)).resolves.toMatchObject({ content: 'Newer draft' })

    await owner.remove(key)
    await expect(promoteDeferredConversationComposerDraft(key, 'first', 'adopted-first')).resolves.toMatchObject({
      record: { content: 'First question', submissionId: 'adopted-first' }, attachments: [document, photo],
    })
    expect(readConversationDraftRecovery(key)).toEqual({ submissionId: 'adopted-first', attachments: [photo] })
    await expect(promoteDeferredConversationComposerDraft('other', 'first', 'adopted-other')).resolves.toMatchObject({ attachments: [] })
    await expect(loadDeferredConversationComposerDraft(key)).resolves.toMatchObject({ submissionId: 'second' })
    expect(listener.mock.calls).toEqual([[key], ['other'], [key], [key], ['other']])
  })

  it.each(['success', 'failure'] as const)('waits for an existing promotion before another owner handles its %s', async outcome => {
    const key = 'concurrent-promotion'
    await deferConversationComposerDraft(key, 'parked-id', 'Queued question', [], () => true)
    const writing = deferred<void>(), finish = deferred<void>()
    const failure = new Error('promotion write failed')
    write.mockClear()
    write.mockImplementationOnce(async value => {
      writing.resolve()
      await finish.promise
      if (outcome === 'failure') throw failure
      stored = value
    })
    const first = promoteDeferredConversationComposerDraft(key, 'parked-id', 'first-adoption')
    const firstResult = first.then(value => ({ value }), error => ({ error }))
    await writing.promise
    let repeatedSettled = false
    const repeated = promoteDeferredConversationComposerDraft(key, 'parked-id', 'second-adoption')
    const repeatedResult = repeated.then(
      value => { repeatedSettled = true; return { value } },
      error => { repeatedSettled = true; return { error } },
    )
    try {
      await Promise.resolve()
      expect(repeatedSettled).toBe(false)
      expect(write).toHaveBeenCalledTimes(1)
      finish.resolve()
      if (outcome === 'success') {
        await expect(firstResult).resolves.toMatchObject({ value: { record: { content: 'Queued question', submissionId: 'first-adoption' } } })
        await expect(repeatedResult).resolves.toEqual({ value: null })
        await expect(owner.load(key)).resolves.toMatchObject({ content: 'Queued question', submissionId: 'first-adoption' })
        expect(write).toHaveBeenCalledTimes(1)
      } else {
        await expect(firstResult).resolves.toEqual({ error: failure })
        await expect(repeatedResult).resolves.toEqual({ error: failure })
        await expect(loadDeferredConversationComposerDraft(key)).resolves.toMatchObject({ submissionId: 'parked-id' })
        await expect(promoteDeferredConversationComposerDraft(key, 'parked-id', 'retry-adoption')).resolves.toMatchObject({
          record: { content: 'Queued question', submissionId: 'retry-adoption' },
        })
        await expect(owner.load(key)).resolves.toMatchObject({ content: 'Queued question', submissionId: 'retry-adoption' })
        expect(write).toHaveBeenCalledTimes(2)
      }
    } finally {
      finish.resolve()
      await Promise.all([firstResult, repeatedResult])
    }
  })

  it('promotes over an accepted primary residue even when its exact deletion failed', async () => {
    const key = 'chat'
    await owner.save(key, 'Already sent', undefined, [], 'accepted-id')
    await deferConversationComposerDraft(key, 'failed-id', 'Not accepted', [document], () => true)
    write.mockRejectedValueOnce(new Error('delete write failed'))
    await prepareConversationDraftRetirement(key, 'accepted-id')()
    await expect(createOwner().load(key)).resolves.toMatchObject({ submissionId: 'accepted-id' })
    await expect(promoteDeferredConversationComposerDraft(key, 'failed-id', 'adopted-id')).resolves.toMatchObject({
      record: { content: 'Not accepted', submissionId: 'adopted-id' },
    })
    await expect(createOwner().load(key)).resolves.toMatchObject({ submissionId: 'adopted-id' })
  })

  it('recovers an uncommitted queued draft despite failed primary cleanup, and a late retry cannot erase the adoption', async () => {
    const key = 'chat', queuedId = 'composer-queued', adoptionId = 'composer-adopted'
    const documents = [{ id: 'doc', documentId: 'doc', name: 'Notes' }]
    const title = 'Queued question'
    await owner.save(key, title, undefined, documents, queuedId)
    const retire = prepareConversationDraftRetirement(key, queuedId)
    const exactRemove = jest.spyOn(owner, 'remove')
    remove.mockRejectedValueOnce(new Error('primary cleanup failed'))
    await retire('queued')
    await expect(createOwner().load(key)).resolves.toMatchObject({ submissionId: queuedId })

    await expect(deferConversationComposerDraft(key, queuedId, title, [document, photo], () => true)).resolves.toBe(true)
    await expect(loadDeferredConversationComposerDraft(key)).resolves.toMatchObject({ submissionId: queuedId })
    await expect(promoteDeferredConversationComposerDraft(key, queuedId, adoptionId)).resolves.toMatchObject({
      record: { content: title, submissionId: adoptionId, documents }, attachments: [document, photo],
    })
    await retire('queued')
    expect(exactRemove.mock.calls).toEqual([[key, queuedId], [key, queuedId]])
    await expect(createOwner().load(key)).resolves.toMatchObject({ content: title, submissionId: adoptionId, documents })
    await expect(loadDeferredConversationComposerDraft(key)).resolves.toBeNull()
    expect(readConversationDraftRecovery(key)).toEqual({ submissionId: adoptionId, attachments: [photo] })
  })

  it('does not publish failure, a missing owner, or an accepted submission racing a deferred write', async () => {
    const key = 'chat'
    const listener = jest.fn()
    releases.push(subscribeDeferredConversationComposerDrafts(listener))
    write.mockRejectedValueOnce(new Error('unavailable'))
    await expect(deferConversationComposerDraft(key, 'failure', 'Draft', [photo], () => true)).resolves.toBe(false)

    const started = deferred<void>(), finish = deferred<void>()
    write.mockImplementationOnce(async value => { started.resolve(); await finish.promise; stored = value })
    const parking = deferConversationComposerDraft(key, 'accepted-during-write', 'Draft', [photo], () => true)
    await started.promise
    const accepting = prepareConversationDraftRetirement(key, 'accepted-during-write')()
    finish.resolve()
    await expect(parking).resolves.toBe(false)
    await accepting

    releaseConversationComposerDraftPersistence(owner)
    await expect(deferConversationComposerDraft(key, 'detached', 'Draft', [photo], () => true)).resolves.toBe(false)
    expect(listener).not.toHaveBeenCalled()
    expect(readConversationDraftRecovery(key)).toBeUndefined()
  })

  it.each(['delete', 'replace', 'reset'] as const)('does not publish or resurrect a promotion overtaken by a committed %s', async action => {
    const key = 'chat'
    let exists = true
    const port = {
      loadRecord: async () => exists ? { id: key } : undefined,
      deleteRecord: async () => { exists = false },
      replaceRecords: async () => { exists = false },
    } as unknown as ConversationStorePersistencePort
    bindConversationStorePersistence(port)
    releases.push(() => releaseConversationStorePersistence(port))
    await deferConversationComposerDraft(key, 'parked-id', 'Deferred question', [document, photo], () => true)
    const writing = deferred<void>(), finish = deferred<void>()
    write.mockImplementationOnce(async value => { writing.resolve(); await finish.promise; stored = value })
    const promotion = promoteDeferredConversationComposerDraft(key, 'parked-id', 'adopted-id')
    await writing.promise
    const repeated = promoteDeferredConversationComposerDraft(key, 'parked-id', 'waiting-adopted-id')
    const retirement = action === 'reset' ? resetConversationComposerDrafts(() => owner.clear())
      : action === 'delete' ? deleteConversationRecord(key) : replaceConversationRecords([])
    if (action !== 'reset') await retirement
    finish.resolve()
    await retirement

    await expect(promotion).resolves.toBeNull()
    await expect(repeated).resolves.toBeNull()
    await expect(loadDeferredConversationComposerDraft(key)).resolves.toBeNull()
    await expect(loadConversationComposerDraft(key)).resolves.toBeNull()
    await expect(owner.load(key)).resolves.toBeNull()
    expect(readConversationDraftRecovery(key)).toBeUndefined()
  })

  it.each(['replacement event', 'direct SQLite replacement'] as const)(
    'loads a fresh draft after the deleted conversation reappears via %s', async restorePath => {
      const key = 'chat'
      const record: Conversation = { id: key, title: 'Restored chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
        temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
      let canonical: Conversation | undefined = record
      const port = {
        loadRecord: async () => canonical,
        deleteRecord: async () => { canonical = undefined },
        replaceRecords: async (items: readonly Conversation[]) => { canonical = items.find(item => item.id === key) },
      } as unknown as ConversationStorePersistencePort
      bindConversationStorePersistence(port)
      releases.push(() => releaseConversationStorePersistence(port))

      await deferConversationComposerDraft(key, 'old-id', 'Removed conversation recovery', [document, photo], () => true)
      await deleteConversationRecord(key)
      await expect(loadDeferredConversationComposerDraft(key)).resolves.toBeNull()

      if (restorePath === 'replacement event') await replaceConversationRecords([record])
      else canonical = record // The portable importer changes the canonical repository directly.

      await owner.save(key, 'New work after restore', undefined, [], 'new-id')
      await expect(loadConversationComposerDraft(key)).resolves.toMatchObject({ content: 'New work after restore', submissionId: 'new-id' })
      await expect(loadDeferredConversationComposerDraft(key)).resolves.toBeNull()
      expect(readConversationDraftRecovery(key)).toBeUndefined()

      await expect(deferConversationComposerDraft(key, 'new-queue', 'Fresh recovery', [document], () => true)).resolves.toBe(true)
      await expect(loadDeferredConversationComposerDraft(key)).resolves.toMatchObject({ submissionId: 'new-queue' })
    },
  )

  it('does not reopen a retired draft if the conversation is deleted again during confirmation', async () => {
    const key = 'chat'
    let canonical: { id: string } | undefined = { id: key }
    const checking = deferred<void>(), finishRead = deferred<void>()
    const port = {
      loadRecord: jest.fn(async () => canonical),
      deleteRecord: async () => { canonical = undefined },
    }
    const bound = port as unknown as ConversationStorePersistencePort
    bindConversationStorePersistence(bound)
    releases.push(() => releaseConversationStorePersistence(bound))
    await deleteConversationRecord(key)
    canonical = { id: key }
    await owner.save(key, 'New draft after restore')

    port.loadRecord.mockImplementationOnce(async () => {
      const snapshot = canonical
      checking.resolve()
      await finishRead.promise
      return snapshot
    })
    const reopening = loadConversationComposerDraft(key)
    await checking.promise
    await deleteConversationRecord(key)
    finishRead.resolve()

    await expect(reopening).resolves.toBeNull()
    await expect(deferConversationComposerDraft(key, 'late-queue', 'Late recovery', [document], () => true)).resolves.toBe(false)
  })

  it('reads a new primary after restore without exposing parked data that failed retirement cleanup', async () => {
    const key = 'chat'
    let canonical: { id: string } | undefined = { id: key }
    const port = {
      loadRecord: async () => canonical,
      deleteRecord: async () => { canonical = undefined },
    } as unknown as ConversationStorePersistencePort
    bindConversationStorePersistence(port)
    releases.push(() => releaseConversationStorePersistence(port))
    await deferConversationComposerDraft(key, 'old-id', 'Prior recovery with local file', [document, photo], () => true)
    remove.mockRejectedValueOnce(new Error('draft storage unavailable during retirement'))
    await deleteConversationRecord(key)
    await expect(createOwner().loadDeferred!(key)).resolves.toMatchObject({ submissionId: 'old-id' })

    canonical = { id: key }
    await owner.save(key, 'New primary after restore', undefined, [], 'new-id')
    await expect(loadConversationComposerDraft(key)).resolves.toMatchObject({ content: 'New primary after restore', submissionId: 'new-id' })
    await expect(loadDeferredConversationComposerDraft(key)).resolves.toBeNull()
    expect(readConversationDraftRecovery(key)).toBeUndefined()
  })

  it.each(['save', 'append'] as const)('does not merge a hidden pre-deletion draft into a fresh text-only %s', async operation => {
    const key = 'chat'
    let canonical: { id: string } | undefined = { id: key }
    const port = {
      loadRecord: async () => canonical,
      deleteRecord: async () => { canonical = undefined },
    } as unknown as ConversationStorePersistencePort
    bindConversationStorePersistence(port)
    releases.push(() => releaseConversationStorePersistence(port))
    await deferConversationComposerDraft(key, 'old-id', 'Prior recovery', [document], () => true)
    await promoteDeferredConversationComposerDraft(key, 'old-id', 'old-adoption')
    remove.mockRejectedValueOnce(new Error('draft storage unavailable during retirement'))
    await deleteConversationRecord(key)

    canonical = { id: key }
    await expect(loadConversationComposerDraft(key)).resolves.toBeNull()
    await expect(createOwner().load(key)).resolves.toMatchObject({ submissionId: 'old-adoption', documents: [
      { id: document.id, documentId: document.savedDocumentId, name: document.name },
    ] })

    if (operation === 'save') await saveConversationComposerDraft(key, 'Fresh text')
    else await appendToConversationComposerDraft(key, 'Fresh text')
    await expect(createOwner().load(key)).resolves.toEqual({ key, content: 'Fresh text', updatedAt: expect.any(Number) })
  })
})

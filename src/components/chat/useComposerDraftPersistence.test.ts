import { act, renderHook } from '@testing-library/react-native'
import { useState } from 'react'
import { AppState, Platform, type AppStateStatus } from 'react-native'

import type { ConversationComposerDraftPersistence, ConversationStorePersistencePort } from '@/modules/conversations'
import { composerDraftKeyForConversation, CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH, ConversationComposerDraftWriteGuard, createConversationComposerDraftPersistence } from '@/modules/conversations'
import type { Attachment, Conversation } from '@/types/chatContracts'
import {
  bindConversationComposerDraftPersistence,
  releaseConversationComposerDraftPersistence,
  appendToConversationComposerDraft,
  notifyConversationComposerDraftReset,
  resetConversationComposerDrafts,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import {
  bindConversationStorePersistence,
  deleteConversationRecord,
  notifyConversationEditorInvalidation,
  releaseConversationStorePersistence,
  replaceConversationRecords,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'

import {
  COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS,
  useComposerDraftPersistence,
} from './useComposerDraftPersistence'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe('useComposerDraftPersistence', () => {
  let persistence: ConversationComposerDraftPersistence
  let load: jest.MockedFunction<ConversationComposerDraftPersistence['load']>
  let save: jest.MockedFunction<ConversationComposerDraftPersistence['save']>
  let remove: jest.MockedFunction<ConversationComposerDraftPersistence['remove']>

  beforeEach(() => {
    jest.useFakeTimers()
    load = jest.fn<
      ReturnType<ConversationComposerDraftPersistence['load']>,
      Parameters<ConversationComposerDraftPersistence['load']>
    >(async () => null)
    save = jest.fn<
      ReturnType<ConversationComposerDraftPersistence['save']>,
      Parameters<ConversationComposerDraftPersistence['save']>
    >(async () => undefined)
    remove = jest.fn<
      ReturnType<ConversationComposerDraftPersistence['remove']>,
      Parameters<ConversationComposerDraftPersistence['remove']>
    >(async () => undefined)
    persistence = {
      load,
      save,
      remove,
      clear: jest.fn(async () => undefined),
    }
    bindConversationComposerDraftPersistence(persistence)
  })

  afterEach(() => {
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    jest.useRealTimers()
  })

  function useHarness(key?: string) {
    const [content, setContent] = useState('')
    const [attachments, setAttachments] = useState<Attachment[]>([])
    const [sending, setSending] = useState(false)
    const draft = useComposerDraftPersistence({
      persistenceKey: key,
      content,
      attachments,
      sending,
      setContent,
      setAttachments,
    })
    return {
      content,
      attachments,
      setAttachments(next: Attachment[], temporaryOnly = false) {
        draft.markAttachmentsChanged(temporaryOnly)
        setAttachments(next)
      },
      setSending,
      setDraft(nextContent: string) {
        draft.markChanged()
        setContent(nextContent)
      },
      beginOptimisticSend() {
        const submission = draft.beginSubmission(content, attachments)
        setSending(true)
        setContent('')
        setAttachments([])
        return submission!.retire
      },
      draft,
    }
  }

  function bindSharedDraftStorage(beforeWrite?: () => Promise<void>, beforeRemove?: () => Promise<void>) {
    let stored: unknown = null
    let lock = Promise.resolve()
    const storage = {
      read: async () => stored,
      write: async (value: unknown) => {
        if (beforeWrite) await beforeWrite()
        stored = value
      },
      remove: async () => { await beforeRemove?.(); stored = null },
      runExclusive<T>(work: () => Promise<T>): Promise<T> {
        const pending = lock.then(work)
        lock = pending.then(() => undefined, () => undefined)
        return pending
      },
    }
    const createOwner = () => createConversationComposerDraftPersistence({ storage })
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createOwner()
    bindConversationComposerDraftPersistence(persistence)
    return createOwner
  }

  it.each([
    { exit: 'reset', key: 'signal-owner' },
    { exit: 'switch', key: 'signal-owner' },
    { exit: 'unmount', key: 'signal-owner' },
    { exit: 'unmount', key: undefined },
    { exit: 'switch', key: undefined },
  ] as const)('cancels owner work on $exit with key $key and keeps the next owner usable', async ({ exit, key }) => {
    const screen = await renderHook(({ draftKey }: { draftKey?: string }) => useHarness(draftKey), { initialProps: { draftKey: key } })
    const signal = screen.result.current.draft.captureOwnerSignal()
    const ownsDraft = screen.result.current.draft.captureOwner()
    const observedOwnership: boolean[] = []
    signal.addEventListener('abort', () => { observedOwnership.push(ownsDraft()) })
    expect(signal.aborted).toBe(false)
    expect(screen.result.current.draft.captureOwnerSignal()).toBe(signal)
    await act(async () => screen.result.current.setDraft('An edit within this owner'))
    expect(signal.aborted).toBe(false)
    if (exit === 'reset') await act(async () => notifyConversationComposerDraftReset())
    else if (exit === 'switch') await screen.rerender({ draftKey: 'next-signal-owner' })
    else await screen.unmount()
    expect(signal.aborted).toBe(true)
    expect(ownsDraft()).toBe(false)
    expect(observedOwnership).toEqual([false])

    const next = exit === 'unmount' ? await renderHook(() => useHarness(key)) : screen
    const nextSignal = next.result.current.draft.captureOwnerSignal()
    expect(nextSignal).not.toBe(signal)
    expect(nextSignal.aborted).toBe(false)
    expect(next.result.current.draft.captureOwner()()).toBe(true)
    await next.unmount()
    expect(nextSignal.aborted).toBe(true)
  })

  it('keeps the new-chat editor active when its imported namesake is deleted', async () => {
    const conversations = { deleteRecord: async () => undefined } as unknown as ConversationStorePersistencePort
    bindConversationStorePersistence(conversations)
    try {
      const setup = await renderHook(() => useHarness('__setup__'))
      const signal = setup.result.current.draft.captureOwnerSignal()
      const imported = await renderHook(() => useHarness(composerDraftKeyForConversation('__setup__')))
      const previous = imported.result.current.draft.captureOwnerSignal()
      await act(async () => { await deleteConversationRecord('__setup__') })
      expect(signal.aborted).toBe(false)
      expect(previous.aborted).toBe(true)
    } finally {
      releaseConversationStorePersistence(conversations)
    }
  })

  it('cancels a matching invalidated editor while preserving another editor and a remounted owner', async () => {
    const original = await renderHook(() => useHarness('invalidated-owner'))
    const unrelated = await renderHook(() => useHarness('unrelated-owner'))
    const signal = original.result.current.draft.captureOwnerSignal()
    const unrelatedSignal = unrelated.result.current.draft.captureOwnerSignal()
    const ownsDraft = original.result.current.draft.captureOwner()
    const observedOwnership: boolean[] = []
    signal.addEventListener('abort', () => { observedOwnership.push(ownsDraft()) })
    await act(async () => notifyConversationEditorInvalidation(new Set(['invalidated-owner'])))
    expect(signal.aborted).toBe(true)
    expect(observedOwnership).toEqual([false])
    expect(original.result.current.draft.captureOwnerSignal().aborted).toBe(true)
    expect(unrelatedSignal.aborted).toBe(false)
    await original.unmount()
    const remounted = await renderHook(() => useHarness('invalidated-owner'))
    expect(remounted.result.current.draft.captureOwnerSignal().aborted).toBe(false)
    await remounted.unmount()
    await unrelated.unmount()
  })

  it.each(['delete', 'omitting replacement'] as const)(
    'does not let a dirty editor overwrite a restored draft after committed %s', async (removal) => {
      const key = 'restored-chat'
      const chat: Conversation = { id: key, title: 'Restored chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
        temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
      let canonical: Conversation | undefined = chat
      const conversations = {
        loadRecord: async () => canonical,
        deleteRecord: async () => { canonical = undefined },
        replaceRecords: async (records: readonly Conversation[]) => { canonical = records.find(record => record.id === key) },
      } as unknown as ConversationStorePersistencePort
      bindConversationStorePersistence(conversations)
      try {
        const sharedDrafts = bindSharedDraftStorage()()
        await sharedDrafts.save(key, 'Previous saved draft')
        await sharedDrafts.save('other-chat', 'Unrelated saved draft')
        const oldEditor = await renderHook(() => useHarness(key))
        const isOldEditorCurrent = oldEditor.result.current.draft.captureOwner()
        const oldSignal = oldEditor.result.current.draft.captureOwnerSignal()
        await act(async () => oldEditor.result.current.setDraft('Unsaved old edit'))
        await act(async () => {
          if (removal === 'delete') await deleteConversationRecord(key)
          else await replaceConversationRecords([])
          await replaceConversationRecords([chat])
        })
        expect(await sharedDrafts.load(key)).toMatchObject({ content: 'Previous saved draft' })
        expect(oldSignal.aborted).toBe(true)
        expect(oldEditor.result.current.draft.captureOwnerSignal().aborted).toBe(true)
        await sharedDrafts.save(key, 'New draft after restoration')

        await act(async () => oldEditor.result.current.draft.flush('Late old flush', []))
        expect(await sharedDrafts.load(key)).toMatchObject({ content: 'New draft after restoration' })
        await oldEditor.unmount()

        const freshEditor = await renderHook(() => useHarness(key))
        expect(freshEditor.result.current.draft.captureOwnerSignal().aborted).toBe(false)
        expect(freshEditor.result.current.content).toBe('New draft after restoration')
        expect(isOldEditorCurrent()).toBe(false)
        expect(await sharedDrafts.load('other-chat')).toMatchObject({ content: 'Unrelated saved draft' })
        await freshEditor.unmount()
      } finally {
        releaseConversationStorePersistence(conversations)
      }
    },
  )

  it.each([['ios', 'inactive'], ['android', 'background']] as const)(
    'saves the pending %s draft when the app becomes %s before the debounce', async (os, state) => {
      const platform = jest.replaceProperty(Platform, 'OS', os)
      const removeListener = jest.fn()
      const appState = jest.mocked(AppState.addEventListener)
      appState.mockClear().mockReturnValueOnce({ remove: removeListener })
      try {
        const pending = deferred<void>()
        const write = jest.fn(() => pending.promise)
        const independentOwner = bindSharedDraftStorage(write)()
        const attachment: Attachment = { id: 'selection', savedDocumentId: 'doc', name: 'Report', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
        const screen = await renderHook(() => useHarness('background-draft'))
        const emit = (status: AppStateStatus) => act(async () => {
          appState.mock.calls.forEach(([event, callback]) => { if (event === 'change') callback(status) })
        })
        await act(async () => {
          screen.result.current.setDraft('Unsent notes')
          screen.result.current.setAttachments([attachment])
        })

        await emit('active')
        expect(write).not.toHaveBeenCalled()
        await emit(state)
        expect(write).toHaveBeenCalledTimes(1)
        await emit('background')
        await emit('active')
        await act(async () => pending.resolve())
        expect(await independentOwner.load('background-draft')).toMatchObject({
          content: 'Unsent notes', documents: [{ id: 'selection', documentId: 'doc', name: 'Report' }],
        })
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
        await screen.unmount()
        await persistence.load('background-draft')
        expect(write).toHaveBeenCalledTimes(1)
        expect(removeListener).toHaveBeenCalledTimes(1)
      } finally {
        platform.restore()
      }
    },
  )

  it('saves the latest text and document when editing and backgrounding are batched together', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      const write = jest.fn(async () => undefined)
      const openDraftStore = bindSharedDraftStorage(write)
      const key = 'background-batched-edit'
      const screen = await renderHook(() => useHarness(key))
      const document: Attachment = { id: 'selection', savedDocumentId: 'doc', name: 'Report', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]

      await act(async () => {
        screen.result.current.setDraft('Latest unsent notes')
        screen.result.current.setAttachments([document])
        onAppStateChange('background')
      })

      expect(await openDraftStore().load(key)).toMatchObject({
        content: 'Latest unsent notes', documents: [{ id: 'selection', documentId: 'doc', name: 'Report' }],
      })
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await screen.unmount()
      expect(write).toHaveBeenCalledTimes(1)
    } finally {
      platform.restore()
    }
  })

  it.each([1, 2])('retries a write started by Android backgrounding once after %i storage failures', async (failures) => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      const write = jest.fn(async () => undefined)
      const openDraftStore = bindSharedDraftStorage(write)
      const key = 'background-initiated-write'
      const previous = { id: 'old-selection', documentId: 'old-doc', name: 'Old notes' }
      const latest = { id: 'new-selection', documentId: 'new-doc', name: 'New notes' }
      await openDraftStore().save(key, 'Previous draft', undefined, [previous])
      write.mockClear()
      for (let attempt = 0; attempt < failures; attempt += 1) {
        write.mockRejectedValueOnce(new Error('Storage temporarily unavailable'))
      }

      const screen = await renderHook(() => useHarness(key))
      await act(async () => {
        screen.result.current.setDraft('Latest draft')
        screen.result.current.setAttachments([{ id: latest.id, savedDocumentId: latest.documentId, name: latest.name,
          type: 'text', uri: '', mimeType: 'text/plain', size: 0 }])
      })
      expect(write).not.toHaveBeenCalled()
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
      await act(async () => onAppStateChange('background'))

      expect(await openDraftStore().load(key)).toMatchObject(failures === 1
        ? { content: 'Latest draft', documents: [latest] }
        : { content: 'Previous draft', documents: [previous] })
      expect(write).toHaveBeenCalledTimes(2)
      await act(async () => jest.runOnlyPendingTimers())
      expect(write).toHaveBeenCalledTimes(2)
    } finally {
      platform.restore()
    }
  })

  it('retries a failed automatic save of text and document references when Android backgrounds', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      const write = jest.fn(async () => undefined)
      const openDraftStore = bindSharedDraftStorage(write)
      const key = 'background-retries-autosave'
      await openDraftStore().save(key, 'Last stored draft')
      write.mockClear().mockRejectedValueOnce(new Error('Storage temporarily unavailable'))

      const screen = await renderHook(() => useHarness(key))
      const attachment: Attachment = { id: 'selection', savedDocumentId: 'doc', name: 'Report', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
      await act(async () => {
        screen.result.current.setDraft('Latest unsent notes')
        screen.result.current.setAttachments([attachment])
      })
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(write).toHaveBeenCalledTimes(1)
      expect(await openDraftStore().load(key)).toMatchObject({ content: 'Last stored draft' })

      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
      await act(async () => onAppStateChange('background'))

      expect(await openDraftStore().load(key)).toMatchObject({
        content: 'Latest unsent notes', documents: [{ id: 'selection', documentId: 'doc', name: 'Report' }],
      })
      await screen.unmount()
      expect(write).toHaveBeenCalledTimes(2)
    } finally {
      platform.restore()
    }
  })

  it.each(['before', 'after'])('retries a text edit when Android resumes %s the background write fails', async resume => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      const write = jest.fn(async () => undefined)
      const openDraftStore = bindSharedDraftStorage(write)
      const key = 'background-retry-on-resume'
      const document = { id: 'saved-document:doc', documentId: 'doc', name: 'Synthetic notes' }
      await openDraftStore().save(key, 'Last stored draft', undefined, [document])
      const backgroundRetry = deferred<void>()
      write.mockClear().mockRejectedValueOnce(new Error('Storage temporarily unavailable')).mockImplementationOnce(async () => {
        await backgroundRetry.promise
        throw new Error('Background retry also failed')
      })

      const screen = await renderHook(() => useHarness(key))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
      await act(async () => {
        screen.result.current.setDraft('Latest unsent draft')
        onAppStateChange('background')
      })
      expect(write).toHaveBeenCalledTimes(2)
      if (resume === 'before') await act(async () => onAppStateChange('active'))
      await act(async () => backgroundRetry.resolve())
      expect(await openDraftStore().load(key)).toMatchObject({ content: 'Last stored draft' })
      expect(screen.result.current.draft.draftSaveFailed).toBe(true)
      if (resume === 'after') await act(async () => onAppStateChange('active'))

      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(await openDraftStore().load(key)).toMatchObject({ content: 'Latest unsent draft', documents: [document] })
      expect(screen.result.current.draft.draftSaveFailed).toBe(false)
      await screen.unmount()
      expect(write).toHaveBeenCalledTimes(3)
    } finally {
      platform.restore()
    }
  })

  it.each(['unchanged', 'batched edit', 'later background edit', 'edit after resuming', 'conversation switch'])('handles a draft write failing after Android backgrounds: %s', async scenario => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      const pendingWrite = deferred<void>()
      const write = jest.fn(async () => undefined).mockImplementationOnce(async () => {
        await pendingWrite.promise
        throw new Error('Storage temporarily unavailable')
      })
      const openDraftStore = bindSharedDraftStorage(write)
      const key = 'background-during-autosave'
      const screen = await renderHook(({ draftKey }: { draftKey: string }) => useHarness(draftKey), { initialProps: { draftKey: key } })
      const attachment: Attachment = { id: 'selection', savedDocumentId: 'doc', name: 'Report', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
      await act(async () => {
        screen.result.current.setDraft('Unsent notes')
        screen.result.current.setAttachments([attachment])
      })
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(write).toHaveBeenCalledTimes(1)

      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
      await act(async () => {
        onAppStateChange('inactive')
        onAppStateChange('background')
        if (scenario === 'batched edit') screen.result.current.setDraft('Newer unsent notes')
      })
      if (scenario === 'edit after resuming') await act(async () => onAppStateChange('active'))
      if (scenario === 'later background edit' || scenario === 'edit after resuming') {
        await act(async () => screen.result.current.setDraft('Newer unsent notes'))
      }
      if (scenario === 'conversation switch') await screen.rerender({ draftKey: 'other-conversation' })
      await act(async () => pendingWrite.resolve())

      if (scenario === 'edit after resuming') {
        expect(await openDraftStore().load(key)).toBeNull()
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      }
      // A pending input event can arrive after the background flush was scheduled.
      // Its latest snapshot, including saved references, cannot rely on a timer firing while suspended.
      expect(await openDraftStore().load(key)).toMatchObject({
        content: scenario === 'batched edit' || scenario === 'later background edit' || scenario === 'edit after resuming'
          ? 'Newer unsent notes' : 'Unsent notes',
        documents: [{ id: 'selection', documentId: 'doc', name: 'Report' }],
      })
      if (scenario === 'conversation switch') {
        expect(await openDraftStore().load('other-conversation')).toBeNull()
        expect(screen.result.current.content).toBe('')
        expect(screen.result.current.attachments).toEqual([])
        expect(screen.result.current.draft.draftSaveFailed).toBe(false)
      }
      await screen.unmount()
      expect(write).toHaveBeenCalledTimes(2)
    } finally {
      platform.restore()
    }
  })

  it('saves input entered before draft hydration when Android backgrounds', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      let stored: unknown = null
      const storage = {
        read: async () => stored,
        write: async (value: unknown) => { stored = value },
        remove: async () => { stored = null },
      }
      const key = 'background-before-hydration'
      const document = { id: 'selection', documentId: 'saved-doc', name: 'Saved notes' }
      await createConversationComposerDraftPersistence({ storage }).save(key, 'Previous draft', undefined, [document])
      const previous = stored
      const pendingRead = deferred<unknown>()
      const read = jest.fn(storage.read).mockReturnValueOnce(pendingRead.promise)
      releaseConversationComposerDraftPersistence(persistence)
      persistence = createConversationComposerDraftPersistence({ storage: { ...storage, read } })
      bindConversationComposerDraftPersistence(persistence)

      const screen = await renderHook(() => useHarness(key))
      expect(read).toHaveBeenCalledTimes(1)
      expect(screen.result.current.draft.ready).toBe(false)
      await act(async () => screen.result.current.setDraft('New unsent notes'))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
      await act(async () => onAppStateChange('background'))
      await act(async () => pendingRead.resolve(previous))
      await act(async () => { await persistence.load(key) })

      const reopened = createConversationComposerDraftPersistence({ storage })
      expect(await reopened.load(key)).toMatchObject({ content: 'New unsent notes', documents: [document] })
    } finally {
      platform.restore()
    }
  })

  it.each([['before', false], ['after', false], ['before', true]] as const)('retries Android draft read failure %s backgrounding (persistent: %s)', async (failure, persistentFailure) => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
    try {
      let stored: unknown = null
      const storage = {
        read: async () => stored,
        write: async (value: unknown) => { stored = value },
        remove: async () => { stored = null },
      }
      const key = 'background-after-read-error'
      const document = { id: 'selection', documentId: 'saved-doc', name: 'Saved notes' }
      const independentOwner = () => createConversationComposerDraftPersistence({ storage })
      await independentOwner().save(key, 'Previous draft', undefined, [document])

      const pendingRead = deferred<unknown>()
      const read = jest.fn(storage.read).mockImplementationOnce(async () => {
        await pendingRead.promise
        throw Error('Transient draft read failure')
      })
      if (persistentFailure) read.mockRejectedValue(Error('Draft still unreadable'))
      const write = jest.fn(storage.write)
      releaseConversationComposerDraftPersistence(persistence)
      persistence = createConversationComposerDraftPersistence({ storage: { ...storage, read, write } })
      bindConversationComposerDraftPersistence(persistence)

      const screen = await renderHook(() => useHarness(key))
      if (failure === 'before') await act(() => pendingRead.resolve(null))
      await act(async () => screen.result.current.setDraft('New unsent notes'))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
      await act(async () => onAppStateChange('background'))
      if (failure === 'after') await act(() => pendingRead.resolve(null))
      await act(async () => onAppStateChange('background'))

      // No debounce, manual restore, or unmount can make this write for the original editor.
      expect(await independentOwner().load(key)).toMatchObject({
        content: persistentFailure ? 'Previous draft' : 'New unsent notes', documents: [document],
      })
      expect(screen.result.current.content).toBe('New unsent notes')
      expect(write).toHaveBeenCalledTimes(persistentFailure ? 0 : 1)
      expect(read).toHaveBeenCalledTimes(2)
      expect(screen.result.current.draft.ready).toBe(!persistentFailure)
      expect(screen.result.current.draft.restoreFailed).toBe(persistentFailure)
      await screen.unmount()
    } finally {
      platform.restore()
    }
  })

  it.each([['before', true], ['after', true], ['after', false]] as const)(
    'rechecks the draft when Android resumes %s the background read fails (storage recovered: %s)', async (resume, recovered) => {
      const platform = jest.replaceProperty(Platform, 'OS', 'android')
      const appState = jest.mocked(AppState.addEventListener)
      appState.mockClear().mockReturnValueOnce({ remove: jest.fn() })
      let stored: unknown = null
      const storage = {
        read: async () => stored,
        write: async (value: unknown) => { stored = value },
        remove: async () => { stored = null },
      }
      const key = 'resume-after-draft-read-error'
      const document = { id: 'saved-document:Report-A', documentId: 'Report-A', name: 'Saved report' }
      const independentOwner = () => createConversationComposerDraftPersistence({ storage })
      const pendingRetry = deferred<void>()
      const read = jest.fn(storage.read).mockRejectedValueOnce(new Error('Initial read failed'))
        .mockImplementationOnce(async () => { await pendingRetry.promise; throw new Error('Background read failed') })
      if (!recovered) read.mockRejectedValue(new Error('Foreground storage still unavailable'))
      const write = jest.fn(storage.write)
      try {
        await independentOwner().save(key, 'Previously saved text', undefined, [document])
        releaseConversationComposerDraftPersistence(persistence)
        persistence = createConversationComposerDraftPersistence({ storage: { ...storage, read, write } })
        bindConversationComposerDraftPersistence(persistence)

        const screen = await renderHook(() => useHarness(key))
        const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')![1]
        await act(() => screen.result.current.setDraft('New unsent notes'))
        await act(() => onAppStateChange('background'))
        expect(read).toHaveBeenCalledTimes(2)
        expect(write).not.toHaveBeenCalled()
        expect(await independentOwner().load(key)).toMatchObject({ content: 'Previously saved text', documents: [document] })

        if (resume === 'before') await act(() => onAppStateChange('active'))
        await act(() => pendingRetry.resolve())
        if (resume === 'after') await act(() => onAppStateChange('active'))

        expect(await independentOwner().load(key)).toMatchObject({
          content: recovered ? 'New unsent notes' : 'Previously saved text', documents: [document],
        })
        expect(screen.result.current.content).toBe('New unsent notes')
        expect(screen.result.current.draft.ready).toBe(recovered)
        expect(screen.result.current.draft.restoreFailed).toBe(!recovered)
        expect(read).toHaveBeenCalledTimes(3)
        expect(write).toHaveBeenCalledTimes(recovered ? 1 : 0)
        await act(() => onAppStateChange('active'))
        expect(read).toHaveBeenCalledTimes(3)
        await screen.unmount()
      } finally {
        pendingRetry.resolve()
        platform.restore()
      }
    },
  )

  it('appends a source passage to the live draft without replacing existing content and persists the result', async () => {
    load.mockResolvedValue({ key: 'chat', content: 'Original draft', updatedAt: 1 })
    const { result, unmount } = await renderHook(() => useHarness('chat'))
    await act(async () => undefined)
    await act(async () => { await appendToConversationComposerDraft('chat', '> Chosen source') })
    expect(result.current.content).toBe('Original draft\n\n> Chosen source')
    await act(async () => { jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS) })
    expect(save).toHaveBeenLastCalledWith('chat', 'Original draft\n\n> Chosen source')
    await expect(appendToConversationComposerDraft('chat', 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH))).rejects.toThrow('too_large')
    expect(result.current.content).toBe('Original draft\n\n> Chosen source')
    await unmount()
  })

  it('restores document-only drafts after process recovery is cleared, keeps IDs through a cold source append and persists removal', async () => {
    let stored: unknown = null
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(persistence)
    const attachment: Attachment = { id: 'selected-doc', savedDocumentId: 'doc', name: 'Same title', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
    const first = await renderHook(() => useHarness('doc-draft'))
    await act(async () => first.result.current.setAttachments([attachment]))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await first.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(persistence)
    await appendToConversationComposerDraft('doc-draft', '> Source')
    const returned = await renderHook(() => useHarness('doc-draft'))
    await act(async () => undefined)
    expect(returned.result.current.content).toBe('> Source')
    expect(returned.result.current.attachments).toEqual([attachment])
    await act(async () => returned.result.current.setAttachments([]))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect((await createConversationComposerDraftPersistence({ storage }).load('doc-draft'))?.documents).toBeUndefined()
    await returned.unmount()
  })

  it.each(['replace', 'remove', 'read failure'] as const)('recovers attachments without overwriting the stored draft after %s', async (change) => {
    let stored: unknown = null
    let failNextRead = false
    const storage = {
      read: async () => {
        if (failNextRead) {
          failNextRead = false
          throw new Error('storage unavailable')
        }
        return stored
      },
      write: async (value: unknown) => { stored = value },
      remove: async () => { stored = null },
      runExclusive: async <Result>(work: () => Promise<Result>) => work(),
    }
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(persistence)
    const previous: Attachment = { id: 'old-selection', savedDocumentId: 'old-doc', name: 'Old document', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
    const current: Attachment = { ...previous, id: 'new-selection', savedDocumentId: 'new-doc', name: 'New document' }
    const file: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const key = 'shared-draft'
    const first = await renderHook(() => useHarness(key))
    await act(async () => first.result.current.setDraft('Previous text'))
    await act(async () => first.result.current.setAttachments([previous, file]))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await first.unmount()

    const otherTab = createConversationComposerDraftPersistence({ storage })
    if (change === 'remove') {
      await otherTab.remove(key)
    } else {
      await otherTab.save(key, 'Updated in another tab', undefined, [{ id: current.id, documentId: 'new-doc', name: current.name }])
    }
    const accepted = await otherTab.load(key)
    failNextRead = change === 'read failure'

    const returned = await renderHook(() => useHarness(key))
    await act(async () => undefined)
    expect(returned.result.current.content).toBe(change === 'replace' ? 'Updated in another tab' : '')
    expect(returned.result.current.attachments).toEqual(change === 'remove' ? [file] : [change === 'replace' ? current : previous, file])
    expect(returned.result.current.draft.ready).toBe(change !== 'read failure')
    expect(returned.result.current.draft.restoreFailed).toBe(change === 'read failure')
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(await otherTab.load(key)).toEqual(accepted)
    if (change === 'read failure') {
      await act(async () => { returned.result.current.draft.retryRestore() })
      expect(returned.result.current.draft.ready).toBe(true)
      expect(returned.result.current.draft.restoreFailed).toBe(false)
      expect(returned.result.current.content).toBe('Updated in another tab')
      expect(returned.result.current.attachments).toEqual([current, file])
    }
    await returned.unmount()
    expect(await otherTab.load(key)).toEqual(accepted)
  })

  it.each([true, false])('blocks resend until a failed receipt check can be retried (accepted: %s)', async (accepted) => {
    const key = 'pending-receipt'
    const text = 'Notes with an unverified send receipt'
    const document = { id: 'selection', documentId: 'doc', name: 'Saved document' }
    let stored: unknown = null
    const storage = {
      read: async () => stored,
      write: jest.fn(async (value: unknown) => { stored = value }),
      remove: jest.fn(async () => { stored = null }),
    }
    await createConversationComposerDraftPersistence({ storage }).save(key, text, undefined, [document], 'composer-pending')
    const before = stored
    const hasAcceptedSubmission = jest.fn(async () => accepted).mockRejectedValueOnce(new Error('receipt temporarily unavailable'))
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage, hasAcceptedSubmission })
    bindConversationComposerDraftPersistence(persistence)

    const screen = await renderHook(() => useHarness(key))
    const { draft, content, attachments } = screen.result.current
    expect(draft.restoreFailed).toBe(true)
    expect(draft.ready).toBe(false)
    expect(draft.beginSubmission(content, attachments)).toBeUndefined()
    await expect(appendToConversationComposerDraft(key, '> Source')).rejects.toThrow('draft_owner_busy')
    expect(stored).toBe(before)
    expect(storage.write).toHaveBeenCalledTimes(1)
    expect(storage.remove).not.toHaveBeenCalled()

    await act(async () => draft.retryRestore())
    expect(hasAcceptedSubmission).toHaveBeenNthCalledWith(2, key, 'composer-pending')
    expect(screen.result.current.draft).toMatchObject({ ready: true, restoreFailed: false })
    if (accepted) {
      expect(screen.result.current.content).toBe('')
      expect(screen.result.current.attachments).toEqual([])
    } else {
      expect(screen.result.current.content).toBe(text)
      expect(screen.result.current.attachments).toEqual([expect.objectContaining({ savedDocumentId: document.documentId })])
      expect(stored).toBe(before)
    }
    await screen.unmount()
  })

  it.each(['debounce', 'unmount'] as const)('preserves a draft saved in another tab when a temporary file is added before %s', async (savePath) => {
    const createOwner = bindSharedDraftStorage()
    const key = 'local-file-remote-draft'
    const previous = { id: 'selection', documentId: 'old-doc', name: 'Old document' }
    const latest = { ...previous, documentId: 'new-doc', name: 'New document' }
    const file: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const otherTab = createOwner()
    await otherTab.save(key, 'Original text', undefined, [previous])

    const screen = await renderHook(() => useHarness(key))
    expect(screen.result.current.content).toBe('Original text')
    expect(screen.result.current.attachments).toEqual([expect.objectContaining({ savedDocumentId: previous.documentId })])
    await otherTab.save(key, 'Text saved in another tab', undefined, [latest])
    await act(async () => screen.result.current.setAttachments([...screen.result.current.attachments, file], true))
    if (savePath === 'debounce') await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await screen.unmount()

    // Wait for an unmount write, if any, before reading from an independent owner.
    await persistence.load(key)
    expect(await createOwner().load(key)).toMatchObject({ content: 'Text saved in another tab', documents: [latest] })
    const reopened = await renderHook(() => useHarness(key))
    expect(reopened.result.current.attachments).toEqual([expect.objectContaining({ savedDocumentId: latest.documentId }), file])
    await reopened.unmount()
  })

  it('preserves a document saved in another tab when immediately persisting a text-only workspace draft', async () => {
    const createOwner = bindSharedDraftStorage()
    const key = 'workspace-handoff'
    const document = { id: 'selection', documentId: 'remote-doc', name: 'Saved document' }
    const screen = await renderHook(() => useHarness(key))
    expect(screen.result.current.draft.ready).toBe(true)
    expect(screen.result.current.attachments).toEqual([])
    await createOwner().save(key, '', undefined, [document])

    const content = 'Workspace draft text'
    await act(async () => {
      screen.result.current.setDraft(content)
      await screen.result.current.draft.flush(content, screen.result.current.attachments)
    })
    expect(await createOwner().load(key)).toMatchObject({ content, documents: [document] })
    await screen.unmount()
  })

  it('does not restore text that finished saving after a temporary file was added', async () => {
    const mayFinishWrite = deferred<void>()
    const beforeWrite = jest.fn(async (): Promise<void> => undefined).mockImplementationOnce(() => mayFinishWrite.promise)
    const createOwner = bindSharedDraftStorage(beforeWrite)
    const key = 'temporary-file-during-save'
    const localText = 'Text saved in this tab'
    const remoteText = 'Text saved later in another tab'
    const document = { id: 'selection', documentId: 'remote-doc', name: 'Saved document' }
    const file: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const screen = await renderHook(() => useHarness(key))

    try {
      await act(async () => screen.result.current.setDraft(localText))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(beforeWrite).toHaveBeenCalledTimes(1)
      await act(async () => screen.result.current.setAttachments([file], true))
      expect(beforeWrite).toHaveBeenCalledTimes(1)
    } finally {
      mayFinishWrite.resolve()
    }
    await act(async () => { expect((await persistence.load(key))?.content).toBe(localText) })
    await createOwner().save(key, remoteText, undefined, [document])
    await screen.unmount()

    await persistence.load(key)
    expect(await createOwner().load(key)).toMatchObject({ content: remoteText, documents: [document] })
    const reopened = await renderHook(() => useHarness(key))
    expect(reopened.result.current.content).toBe(remoteText)
    expect(reopened.result.current.attachments).toEqual([expect.objectContaining({ savedDocumentId: document.documentId }), file])
    await reopened.unmount()
  })

  it('keeps browser reload protection for temporary files after text saves, until the file is removed', async () => {
    const originalPlatform = Platform.OS
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const browser = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
    Platform.OS = 'web'
    const screen = await renderHook(() => useHarness('temporary-files'))
    const unload = () => { const event = new Event('beforeunload', { cancelable: true }); browser.dispatchEvent(event); return event.defaultPrevented }
    try {
      await act(async () => screen.result.current.setDraft('Question'))
      await act(async () => screen.result.current.setAttachments([{ id: 'photo', type: 'image', uri: 'blob:temporary', base64: 'payload', name: 'Photo', mimeType: 'image/png', size: 10 }], true))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(save).toHaveBeenLastCalledWith('temporary-files', 'Question', undefined, undefined,
        undefined, undefined, undefined, expect.any(ConversationComposerDraftWriteGuard))
      expect(unload()).toBe(true)
      await act(async () => screen.result.current.setAttachments([{ id: 'saved', savedDocumentId: 'doc', type: 'text', uri: '', name: 'Saved', mimeType: 'text/plain', size: 0 }]))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(unload()).toBe(false)
    } finally {
      await screen.unmount()
      Platform.OS = originalPlatform
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })

  it.each(['save succeeds', 'save fails', 'send accepted'] as const)('protects the submitted draft while the editor is gone: %s', async (outcome) => {
    let stored: unknown = null
    const outcomeOfWrite = deferred<boolean>()
    const key = 'leaving-while-sending'
    const attachment: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    const seed = createConversationComposerDraftPersistence({ storage })
    await seed.save(key, 'Earlier saved text')
    const pendingWrite = jest.fn(storage.write).mockImplementationOnce(async value => {
      if (!await outcomeOfWrite.promise) throw new Error('storage unavailable')
      stored = value
    })
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage: { ...storage, write: pendingWrite } })
    bindConversationComposerDraftPersistence(persistence)

    const screen = await renderHook(() => useHarness(key))
    await act(async () => screen.result.current.setDraft('Text being sent'))
    await act(async () => screen.result.current.setAttachments([attachment], true))
    let retire!: () => Promise<void>
    await act(async () => { retire = screen.result.current.beginOptimisticSend() })
    expect(pendingWrite).toHaveBeenCalledTimes(1)
    expect(screen.result.current.content).toBe('')
    expect(screen.result.current.attachments).toEqual([])
    await screen.unmount()

    const retiring = outcome === 'send accepted' ? retire() : undefined
    outcomeOfWrite.resolve(outcome !== 'save fails')
    await retiring
    expect((await persistence.load(key))?.content).toBe(outcome === 'send accepted' ? undefined : outcome === 'save fails' ? 'Earlier saved text' : 'Text being sent')

    const returned = await renderHook(() => useHarness(key))
    await act(async () => undefined)
    expect(returned.result.current.content).toBe(outcome === 'send accepted' ? '' : 'Text being sent')
    expect(returned.result.current.attachments).toEqual(outcome === 'send accepted' ? [] : [attachment])
    await returned.unmount()
  })

  it.each(['removing the last draft', 'rewriting with another draft'] as const)('does not restore an accepted draft after cleanup fails while %s', async cleanup => {
    let stored: unknown = null
    const storage = {
      read: async () => stored,
      write: jest.fn(async (value: unknown) => { stored = value }),
      remove: jest.fn(async () => { stored = null }),
    }
    const createOwner = () => createConversationComposerDraftPersistence({ storage })
    const owner = createOwner()
    const removeAccepted = jest.fn(owner.remove)
    releaseConversationComposerDraftPersistence(persistence)
    persistence = { ...owner, remove: removeAccepted }
    bindConversationComposerDraftPersistence(persistence)
    const key = 'accepted-awaiting-cleanup'
    const content = 'Accepted text'
    const doc: Attachment = { id: 'selection', savedDocumentId: 'doc', type: 'text', uri: '', name: 'Saved notes', mimeType: 'text/plain', size: 0 }
    const file: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const otherKey = 'another-draft'
    const otherContent = 'Unrelated unsent text'
    const hasOtherDraft = cleanup === 'rewriting with another draft'
    if (hasOtherDraft) await owner.save(otherKey, otherContent)
    const original = await renderHook(() => useHarness(key))
    await act(async () => { original.result.current.setDraft(content); original.result.current.setAttachments([doc, file]) })
    let retire!: () => Promise<void>
    await act(async () => { retire = original.result.current.beginOptimisticSend() })
    await original.unmount()

    const submitted = await createOwner().load(key)
    expect(submitted).toMatchObject({ content, documents: [{ id: doc.id, documentId: doc.savedDocumentId, name: doc.name }], submissionId: expect.any(String) })
    const mutateStorage = hasOtherDraft ? storage.write : storage.remove
    mutateStorage.mockClear().mockRejectedValue(new Error('Cannot persist cleanup yet'))
    await retire()
    expect(mutateStorage).toHaveBeenCalledTimes(1)
    expect(await createOwner().load(key)).toEqual(submitted)

    const whileUnavailable = await renderHook(() => useHarness(key))
    try {
      expect({ content: whileUnavailable.result.current.content, attachments: whileUnavailable.result.current.attachments }).toEqual({ content: '', attachments: [] })
      expect(await createOwner().load(key)).toEqual(submitted)
    } finally {
      await whileUnavailable.unmount()
    }

    if (hasOtherDraft) storage.write.mockImplementation(async value => { stored = value })
    else storage.remove.mockImplementation(async () => { stored = null })
    removeAccepted.mockClear()
    const afterRecovery = await renderHook(() => useHarness(key))
    try {
      await persistence.load(key)
      expect(removeAccepted).toHaveBeenCalledWith(key, submitted?.submissionId)
      expect({ content: afterRecovery.result.current.content, attachments: afterRecovery.result.current.attachments }).toEqual({ content: '', attachments: [] })
      const fresh = createOwner()
      await expect(fresh.load(key)).resolves.toBeNull()
      if (hasOtherDraft) await expect(fresh.load(otherKey)).resolves.toMatchObject({ content: otherContent })
    } finally {
      await afterRecovery.unmount()
    }
  })

  it.each(['reopened chat', 'another tab', 'still-mounted other tab'] as const)('keeps an identical new draft saved by %s when the original send finishes', async (writer) => {
    let stored: unknown = null
    const storage = {
      read: async () => stored,
      write: async (value: unknown) => { stored = value },
      remove: async () => { stored = null },
      runExclusive: async <Result>(work: () => Promise<Result>) => work(),
    }
    const makeOwner = () => createConversationComposerDraftPersistence({ storage, now: () => 100 })
    releaseConversationComposerDraftPersistence(persistence)
    persistence = makeOwner()
    bindConversationComposerDraftPersistence(persistence)
    const key = 'reopened-during-send'
    const text = 'Identical question'
    const screen = await renderHook(() => useHarness(key))
    await act(async () => screen.result.current.setDraft(text))
    let retire!: () => Promise<void>
    await act(async () => { retire = screen.result.current.beginOptimisticSend() })
    if (writer !== 'still-mounted other tab') await screen.unmount()

    if (writer === 'reopened chat') {
      const returned = await renderHook(() => useHarness(key))
      await act(async () => returned.result.current.setDraft(text))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await returned.unmount()
    } else {
      await makeOwner().save(key, text)
    }

    await act(async () => {
      void retire()
      if (writer === 'still-mounted other tab') screen.result.current.setSending(false)
    })
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect((await makeOwner().load(key))?.content).toBe(text)
    if (writer === 'still-mounted other tab') await screen.unmount()
  })

  it.each(['sent', 'queued', 'newer save', 'other editor'] as const)(
    'preserves the correct Android draft when leaving before debounce after acceptance (%s)', async scenario => {
      const platform = jest.replaceProperty(Platform, 'OS', 'android')
      try {
        const open = bindSharedDraftStorage()
        const key = 'leaving-after-acceptance'
        const screen = await renderHook(() => useHarness(key))
        await act(async () => screen.result.current.setDraft('Sent question'))
        let retire!: (reason?: 'queued') => Promise<void>
        await act(async () => { retire = screen.result.current.beginOptimisticSend() })
        expect((await open().load(key))?.submissionId).toEqual(expect.any(String))
        if (scenario === 'newer save') {
          await act(async () => screen.result.current.setDraft('Already saved follow-up'))
          await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
          expect((await open().load(key))?.content).toBe('Already saved follow-up')
        }
        await act(async () => {
          await retire(scenario === 'queued' ? 'queued' : undefined)
          screen.result.current.setSending(false)
        })
        await act(async () => screen.result.current.setDraft('Next question'))
        if (scenario === 'other editor') await open().save(key, 'Independent edit')
        await screen.unmount()
        await persistence.load(key)
        const recovered = await open().load(key)
        expect(recovered?.content).toBe(scenario === 'other editor' ? 'Independent edit' : 'Next question')
        expect(recovered?.submissionId).toBeUndefined()
      } finally {
        platform.restore()
      }
    },
  )

  it.each(['waiting', 'retrying'])('keeps a departing Android edit when a receipt arrives while %s for storage', async timing => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const blocked = deferred<void>()
    try {
      const beforeWrite = jest.fn(async (): Promise<void> => undefined)
      const open = bindSharedDraftStorage(beforeWrite)
      const key = 'accept-during-detached-write'
      const screen = await renderHook(() => useHarness(key))
      await act(async () => screen.result.current.setDraft('Submitted question'))
      let retire!: (reason?: 'queued') => Promise<void>
      await act(async () => { retire = screen.result.current.beginOptimisticSend() })
      expect((await open().load(key))?.submissionId).toEqual(expect.any(String))
      const waiting = timing === 'waiting'
      beforeWrite.mockImplementationOnce(async () => {
        await blocked.promise
        if (!waiting) throw new Error('storage')
      })
      const otherWrite = waiting ? persistence.save('unrelated', 'Hold storage') : undefined
      await act(async () => screen.result.current.setDraft('Next question'))
      await screen.unmount()
      expect(beforeWrite).toHaveBeenCalledTimes(2)
      const retiring = retire(waiting ? 'queued' : undefined)
      await Promise.resolve()
      blocked.resolve()
      await otherWrite
      await retiring
      await persistence.load(key)
      expect((await open().load(key))?.content).toBe('Next question')
    } finally {
      blocked.resolve()
      platform.restore()
    }
  })

  it('keeps the next draft when the editor leaves before its debounce and the earlier send finishes', async () => {
    let stored: unknown = null
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(persistence)
    const key = 'next-draft-before-leaving'
    const screen = await renderHook(() => useHarness(key))
    await act(async () => screen.result.current.setDraft('Submitted question'))
    let retire!: () => Promise<void>
    await act(async () => { retire = screen.result.current.beginOptimisticSend() })
    await act(async () => screen.result.current.setDraft('Next question'))
    await screen.unmount()
    await retire()
    expect((await createConversationComposerDraftPersistence({ storage }).load(key))?.content).toBe('Next question')
  })

  it('does not turn an unchanged recovered submission into an ordinary save after a storage failure', async () => {
    let stored: unknown = null
    const storage = {
      read: async () => stored,
      write: jest.fn(async (value: unknown) => { stored = value }),
      remove: async () => { stored = null },
    }
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage })
    bindConversationComposerDraftPersistence(persistence)
    const key = 'failed-submission-write'
    await persistence.save(key, 'Earlier saved text')
    storage.write.mockRejectedValueOnce(new Error('storage unavailable'))
    const original = await renderHook(() => useHarness(key))
    await act(async () => original.result.current.setDraft('Submitted text'))
    let retire!: () => Promise<void>
    await act(async () => { retire = original.result.current.beginOptimisticSend() })
    await original.unmount()

    const reopened = await renderHook(() => useHarness(key))
    expect(reopened.result.current.content).toBe('Submitted text')
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await reopened.unmount()
    await retire()

    const restarted = createConversationComposerDraftPersistence({ storage })
    expect((await restarted.load(key))?.content).toBe('Earlier saved text')
    const returned = await renderHook(() => useHarness(key))
    expect(returned.result.current.content).toBe('Earlier saved text')
    await returned.unmount()
  })

  it('retires a temporary attachment even after the unchanged draft was reopened', async () => {
    const key = 'temporary-attachment-submission'
    const photo: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const original = await renderHook(() => useHarness(key))
    await act(async () => original.result.current.setAttachments([photo], true))
    let retire!: () => Promise<void>
    await act(async () => { retire = original.result.current.beginOptimisticSend() })
    await original.unmount()

    const reopened = await renderHook(() => useHarness(key))
    try {
      expect(reopened.result.current.attachments).toEqual([photo])
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(remove).not.toHaveBeenCalled()

      await act(retire)
      expect(remove).toHaveBeenCalledWith(key, expect.any(String))
      expect(reopened.result.current.attachments).toEqual([])
    } finally {
      await reopened.unmount()
    }
    const returned = await renderHook(() => useHarness(key))
    expect(returned.result.current.attachments).toEqual([])
    await returned.unmount()
  })

  it('retains a newer document selection when an earlier selection finishes saving', async () => {
    const screen = await renderHook(() => useHarness('changing-documents'))
    const first: Attachment = { id: 'selection', savedDocumentId: 'one', name: 'Same title', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
    const second = { ...first, savedDocumentId: 'two' }
    await act(async () => screen.result.current.setAttachments([first]))
    const pending = deferred<void>()
    save.mockReturnValueOnce(pending.promise)
    let saving!: Promise<void>
    await act(async () => { saving = screen.result.current.draft.flush('', [first]) })
    await act(async () => screen.result.current.setAttachments([second]))
    await act(async () => { pending.resolve(); await saving })
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(save).toHaveBeenLastCalledWith('changing-documents', '', undefined, [{ id: 'selection', documentId: 'two', name: 'Same title' }])
    expect(screen.result.current.attachments).toEqual([second])
    await screen.unmount()
  })

  it('persists a supplied document selection even when no text edit has marked the draft dirty', async () => {
    const attachment: Attachment = { id: 'initial-document', savedDocumentId: 'doc', name: 'Restored initial selection', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
    const screen = await renderHook(() => {
      const [content, setContent] = useState('')
      const [attachments, setAttachments] = useState<Attachment[]>([])
      useComposerDraftPersistence({ persistenceKey: 'initial', content, attachments,
        sending: false, setContent, setAttachments })
      return setAttachments
    })
    await act(async () => screen.result.current([attachment]))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(save).toHaveBeenLastCalledWith('initial', '', undefined, [{ id: attachment.id, documentId: 'doc', name: attachment.name }])
    await screen.unmount()
  })

  it.each(['retry', 'newer same-key draft', 'clear', 'failed clear'] as const)('settles a failed Android departure write: %s', async scenario => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const started = deferred<void>()
    const finish = deferred<void>()
    const clearStarted = deferred<void>()
    const finishClear = deferred<void>()
    const write = jest.fn(async () => undefined)
    const open = bindSharedDraftStorage(write, scenario === 'failed clear' ? async () => {
      clearStarted.resolve()
      await finishClear.promise
      throw new Error('could not clear the drafts')
    } : undefined)
    const key = 'departing-android-draft'
    const previous = { id: 'attachment:old', documentId: 'old', name: 'Old report' }
    const retained = { id: 'attachment:new', documentId: 'new', name: 'New report' }
    const latest = 'The last unsent edit.'
    const newer = 'A different editor saved a newer edit.'
    let screen: Awaited<ReturnType<typeof renderHook<ReturnType<typeof useHarness>, undefined>>> | undefined
    let superseding: Promise<void> | undefined
    try {
      await persistence.save(key, 'Earlier draft.', undefined, [previous, retained])
      screen = await renderHook(() => useHarness(key))
      const retainedAttachment = screen.result.current.attachments.find(item => item.savedDocumentId === retained.documentId)!
      await act(async () => {
        screen!.result.current.setDraft(latest)
        screen!.result.current.setAttachments([retainedAttachment])
      })
      write.mockClear().mockImplementationOnce(async () => {
        started.resolve()
        await finish.promise
        throw new Error('temporarily unavailable')
      })
      await screen.unmount()
      screen = undefined
      await started.promise
      if (scenario === 'newer same-key draft') superseding = open().save(key, newer, undefined, [previous])
      if (scenario === 'clear') superseding = resetConversationComposerDrafts(() => persistence.clear())
      if (scenario === 'failed clear') {
        const clearing = resetConversationComposerDrafts(() => persistence.clear())
        superseding = expect(clearing).rejects.toThrow('could not clear the drafts')
        finish.resolve()
        await clearStarted.promise
        await jest.advanceTimersByTimeAsync(0)
        finishClear.resolve()
      }
      await act(async () => { finish.resolve(); await superseding })
      await persistence.load(key)

      const stored = await open().load(key)
      if (scenario === 'clear') {
        expect(stored).toBeNull()
        expect(write).toHaveBeenCalledTimes(1)
      } else if (scenario === 'newer same-key draft') {
        expect(stored).toMatchObject({ content: newer, documents: [previous] })
        expect(write).toHaveBeenCalledTimes(2)
      } else {
        expect(stored).toMatchObject({ content: latest, documents: [retained] })
        expect(write).toHaveBeenCalledTimes(2)
      }
    } finally {
      finish.resolve()
      finishClear.resolve()
      await superseding?.catch(() => undefined)
      await screen?.unmount()
      platform.restore()
    }
  })

  it('does not mark a later externally supplied document as saved when an earlier save completes', async () => {
    const originalPlatform = Platform.OS
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const browser = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
    Platform.OS = 'web'
    const first: Attachment = { id: 'initial', savedDocumentId: 'first', name: 'Same title', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
    const pending = deferred<void>()
    save.mockReturnValueOnce(pending.promise)
    const setContent = jest.fn()
    const setAttachments = jest.fn()
    const screen = await renderHook(({ attachments }: { attachments: Attachment[] }) => useComposerDraftPersistence({
      persistenceKey: 'initial-race', content: '', attachments, sending: false,
      setContent, setAttachments,
    }), { initialProps: { attachments: [] } })
    const unload = () => { const event = new Event('beforeunload', { cancelable: true }); browser.dispatchEvent(event); return event.defaultPrevented }
    try {
      await screen.rerender({ attachments: [first] })
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await screen.rerender({ attachments: [{ ...first, savedDocumentId: 'second' }] })
      await act(async () => pending.resolve())
      expect(unload()).toBe(true)
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(unload()).toBe(false)
      expect(save).toHaveBeenLastCalledWith('initial-race', '', undefined, [{ id: 'initial', documentId: 'second', name: 'Same title' }],
        undefined, undefined, undefined, expect.any(ConversationComposerDraftWriteGuard))
    } finally {
      pending.resolve()
      await screen.unmount()
      Platform.OS = originalPlatform
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })

  it('retains rejected oversized text across conversation switches and persists the shortened text in the original owner', async () => {
    let stored: unknown = null
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage: { read: async () => stored,
      write: async value => { stored = value }, remove: async () => { stored = null } } })
    bindConversationComposerDraftPersistence(persistence)
    await persistence.save('oversized-chat', 'Previous saved text')
    const screen = await renderHook<ReturnType<typeof useHarness>, { draftKey: string }>(({ draftKey }) => useHarness(draftKey), { initialProps: { draftKey: 'oversized-chat' } })
    await act(async () => undefined)
    const rejected = 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH) + '😀 complete tail'
    await act(async () => screen.result.current.setDraft(rejected))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect((await persistence.load('oversized-chat'))?.content).toBe('Previous saved text')
    await screen.rerender({ draftKey: 'other-chat' })
    await act(async () => undefined)
    expect(screen.result.current.content).toBe('')
    await screen.rerender({ draftKey: 'oversized-chat' })
    await act(async () => undefined)
    expect(screen.result.current.content).toBe(rejected)
    const accepted = '中文 😀 '.repeat(4_000)
    await act(async () => screen.result.current.setDraft(accepted))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect((await persistence.load('oversized-chat'))?.content).toBe(accepted)
    await screen.unmount()
    const remounted = await renderHook(() => useHarness('oversized-chat'))
    await act(async () => undefined)
    expect(remounted.result.current.content).toBe(accepted)
    await remounted.unmount()
  })

  it('does not append a cold source into an older saved copy when detached text failed to save', async () => {
    let stored: unknown = null
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage: { read: async () => stored,
      write: async value => { stored = value }, remove: async () => { stored = null } } })
    bindConversationComposerDraftPersistence(persistence)
    await persistence.save('detached-draft', 'Previous saved copy')
    const screen = await renderHook(() => useHarness('detached-draft'))
    await act(async () => undefined)
    const currentText = 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH + 1)
    await act(async () => screen.result.current.setDraft(currentText))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await screen.unmount()
    await expect(appendToConversationComposerDraft('detached-draft', '> Chosen source')).rejects.toThrow('draft_owner_unavailable')
    expect((await persistence.load('detached-draft'))?.content).toBe('Previous saved copy')
    const returned = await renderHook(() => useHarness('detached-draft'))
    await act(async () => undefined)
    expect(returned.result.current.content).toBe(currentText)
    await returned.unmount()
  })

  it.each(['flush', 'retire', 'retire-after-edit'] as const)('keeps a newer edit protected when an older %s completes', async operation => {
    const originalPlatform = Platform.OS
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const browser = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
    Platform.OS = 'web'
    const screen = await renderHook(() => useHarness('interleaved-draft'))
    const pending = deferred<void>()
    let running!: Promise<void>
    const unload = () => { const event = new Event('beforeunload', { cancelable: true }); browser.dispatchEvent(event); return event.defaultPrevented }
    try {
      await act(async () => undefined)
      await act(async () => screen.result.current.setDraft('Earlier text'))
      let retire!: () => Promise<void>
      const edit = () => screen.result.current.setDraft('New text entered while saving')
      if (operation === 'flush') {
        save.mockReturnValueOnce(pending.promise)
      } else {
        await act(async () => { retire = screen.result.current.beginOptimisticSend() })
        if (operation === 'retire-after-edit') await act(async () => edit())
        remove.mockReturnValueOnce(pending.promise)
      }
      await act(async () => { running = operation === 'flush' ? screen.result.current.draft.flush('Earlier text', []) : retire() })
      if (operation !== 'retire-after-edit') await act(async () => edit())
      await act(async () => { pending.resolve(); await running })
      expect(screen.result.current.content).toBe('New text entered while saving')
      expect(unload()).toBe(true)
      if (operation !== 'flush') await act(async () => screen.result.current.setSending(false))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(save).toHaveBeenLastCalledWith('interleaved-draft', 'New text entered while saving', undefined, operation === 'flush' ? undefined : [],
        undefined, undefined, undefined, expect.any(ConversationComposerDraftWriteGuard))
      expect(unload()).toBe(false)
    } finally {
      pending.resolve(); await running
      await screen.unmount()
      Platform.OS = originalPlatform
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })

  it('saves the outgoing draft once when switching before the debounce and restores both owners', async () => {
    const texts = new Map([['second', '另一份草稿']])
    load.mockImplementation(async key => texts.has(key) ? { key, content: texts.get(key)!, updatedAt: 1 } : null)
    save.mockImplementation(async (key, content) => { texts.set(key, content) })
    const screen = await renderHook(({ draftKey }: { draftKey: string }) => useHarness(draftKey), { initialProps: { draftKey: 'first' } })
    await act(async () => screen.result.current.setDraft('你好，明天见'))
    expect(save).not.toHaveBeenCalled()
    await screen.rerender({ draftKey: 'second' })
    expect(screen.result.current.content).toBe('另一份草稿')
    await screen.rerender({ draftKey: 'first' })
    expect(screen.result.current.content).toBe('你好，明天见')
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await screen.unmount()
    expect(save.mock.calls.map(([key, content]) => [key, content])).toEqual([['first', '你好，明天见']])
    expect(remove).not.toHaveBeenCalled()
  })

  it('reopens a revisited editor before its previous deferred promotion settles', async () => {
    type DraftRecord = Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>
    const pending = deferred<DraftRecord>()
    let saved: DraftRecord = null
    load.mockImplementation(async key => key === 'revisited-promotion' ? saved : null)
    persistence.loadDeferred = jest.fn(async key => key === 'revisited-promotion'
      ? { key, content: 'Old queued question', updatedAt: 1, submissionId: 'composer-old' } : null)
    const promote = jest.fn<ReturnType<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>,
      Parameters<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>>(() => pending.promise)
    persistence.promoteDeferred = promote
    const screen = await renderHook(({ draftKey }: { draftKey: string }) => useHarness(draftKey),
      { initialProps: { draftKey: 'revisited-promotion' } })
    try {
      expect(promote).toHaveBeenCalledTimes(1)
      expect(screen.result.current.draft.ready).toBe(false)
      await screen.rerender({ draftKey: 'other-promotion' })
      expect(screen.result.current.draft.ready).toBe(true)
      saved = { key: 'revisited-promotion', content: 'Current saved question', updatedAt: 2 }
      await screen.rerender({ draftKey: 'revisited-promotion' })
      expect(screen.result.current.content).toBe('Current saved question')
      expect(screen.result.current.draft.pendingDeferredRestore()).toBeUndefined()
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(false)
      expect(screen.result.current.draft.ready).toBe(true)
      await act(async () => screen.result.current.setDraft('New question after returning'))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(save).toHaveBeenCalledTimes(1)
      expect(save.mock.calls[0].slice(0, 2)).toEqual(['revisited-promotion', 'New question after returning'])
      await act(async () => pending.resolve({ key: 'revisited-promotion', content: 'Old queued question', updatedAt: 3,
        submissionId: promote.mock.calls[0][3] }))
      expect(screen.result.current.content).toBe('New question after returning')
      expect(screen.result.current.draft.ready).toBe(true)
      expect(save).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => pending.resolve(null))
      await screen.unmount()
    }
  })

  it('waits for the revisited empty draft without confusing another conversation promotion', async () => {
    type DraftRecord = Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>
    const previous = deferred<DraftRecord>(), other = deferred<DraftRecord>()
    const saved = new Map<string, NonNullable<DraftRecord>>()
    const queued = new Map([
      ['revisited-empty', { key: 'revisited-empty', content: 'First queued question', updatedAt: 1, submissionId: 'composer-first' }],
      ['other-empty', { key: 'other-empty', content: 'Other queued question', updatedAt: 1, submissionId: 'composer-other' }],
    ])
    load.mockImplementation(async key => saved.get(key) ?? null)
    persistence.loadDeferred = jest.fn(async key => queued.get(key) ?? null)
    const promote = jest.fn<ReturnType<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>,
      Parameters<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>>(async key => {
      const record = await (key === 'revisited-empty' ? previous : other).promise
      if (record) { saved.set(key, record); queued.delete(key) }
      return record
    })
    persistence.promoteDeferred = promote
    const screen = await renderHook(({ draftKey }: { draftKey: string }) => useHarness(draftKey),
      { initialProps: { draftKey: 'revisited-empty' } })
    try {
      expect(promote).toHaveBeenCalledTimes(1)
      const originalRestore = screen.result.current.draft.pendingDeferredRestore()
      await screen.rerender({ draftKey: 'other-empty' })
      expect(promote).toHaveBeenCalledTimes(2)
      await screen.rerender({ draftKey: 'revisited-empty' })
      const currentRestore = screen.result.current.draft.pendingDeferredRestore()
      expect(currentRestore).toBeDefined()
      expect(currentRestore).not.toBe(originalRestore)
      expect(screen.result.current.draft.ready).toBe(false)
      await act(async () => other.resolve({ key: 'other-empty', content: 'Other queued question', updatedAt: 2,
        submissionId: promote.mock.calls[1][3] }))
      expect(screen.result.current.content).toBe('')
      expect(screen.result.current.draft.pendingDeferredRestore()).toBe(currentRestore)
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(true)
      expect(screen.result.current.draft.ready).toBe(false)
      expect(promote).toHaveBeenCalledTimes(2)
      await act(async () => previous.resolve({ key: 'revisited-empty', content: 'First queued question', updatedAt: 3,
        submissionId: promote.mock.calls[0][3] }))
      expect(screen.result.current.content).toBe('First queued question')
      expect(screen.result.current.draft.pendingDeferredRestore()).toBeUndefined()
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(false)
      expect(screen.result.current.draft.ready).toBe(true)
      expect(promote).toHaveBeenCalledTimes(2)
    } finally {
      queued.clear()
      await act(async () => { previous.resolve(null); other.resolve(null) })
      await screen.unmount()
    }
  })

  it('reopens the reset editor before an obsolete deferred promotion settles', async () => {
    type DraftRecord = Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>
    const pending = deferred<DraftRecord>()
    let recovered: DraftRecord = { key: 'reset-promotion', content: 'Old queued question', updatedAt: 1, submissionId: 'composer-old' }
    persistence.loadDeferred = jest.fn(async () => recovered)
    const promote = jest.fn<ReturnType<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>,
      Parameters<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>>(() => pending.promise)
    persistence.promoteDeferred = promote
    const screen = await renderHook(() => useHarness('reset-promotion'))
    try {
      expect(promote).toHaveBeenCalledTimes(1)
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(true)
      expect(screen.result.current.draft.ready).toBe(false)
      await act(async () => { recovered = null; notifyConversationComposerDraftReset() })
      expect(screen.result.current.draft.pendingDeferredRestore()).toBeUndefined()
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(false)
      expect(screen.result.current.draft.ready).toBe(true)
      await act(async () => screen.result.current.setDraft('New question after reset'))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(save).toHaveBeenCalledTimes(1)
      expect(save.mock.calls[0].slice(0, 2)).toEqual(['reset-promotion', 'New question after reset'])
      await act(async () => pending.resolve({ key: 'reset-promotion', content: 'Old queued question', updatedAt: 2,
        submissionId: promote.mock.calls[0][3] }))
      expect(screen.result.current.content).toBe('New question after reset')
      expect(screen.result.current.draft.ready).toBe(true)
      expect(save).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => pending.resolve(null))
      await screen.unmount()
    }
  })

  it('keeps a new deferred promotion pending when the reset owner finishes late', async () => {
    type DraftRecord = Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>
    const previous = deferred<DraftRecord>()
    const current = deferred<DraftRecord>()
    let recovered: DraftRecord = { key: 'reset-promotion-owner', content: 'Old queued question', updatedAt: 1, submissionId: 'composer-old' }
    persistence.loadDeferred = jest.fn(async () => recovered)
    const promote = jest.fn<ReturnType<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>,
      Parameters<NonNullable<ConversationComposerDraftPersistence['promoteDeferred']>>>()
      .mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
    persistence.promoteDeferred = promote
    const screen = await renderHook(() => useHarness('reset-promotion-owner'))
    try {
      expect(promote).toHaveBeenCalledTimes(1)
      await act(async () => {
        recovered = null
        notifyConversationComposerDraftReset()
      })
      expect(screen.result.current.draft.ready).toBe(true)
      await act(async () => {
        recovered = { key: 'reset-promotion-owner', content: 'New queued question', updatedAt: 2, submissionId: 'composer-new' }
        screen.result.current.draft.retryRestore()
      })
      expect(promote).toHaveBeenCalledTimes(2)
      const pendingRestore = screen.result.current.draft.pendingDeferredRestore()
      expect(pendingRestore).toBeDefined()
      await act(async () => previous.resolve({ key: 'reset-promotion-owner', content: 'Old queued question', updatedAt: 3,
        submissionId: promote.mock.calls[0][3] }))
      expect(screen.result.current.content).toBe('')
      expect(screen.result.current.draft.pendingDeferredRestore()).toBe(pendingRestore)
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(true)
      expect(screen.result.current.draft.ready).toBe(false)
      await act(async () => current.resolve({ key: 'reset-promotion-owner', content: 'New queued question', updatedAt: 4,
        submissionId: promote.mock.calls[1][3] }))
      expect(screen.result.current.content).toBe('New queued question')
      expect(screen.result.current.draft.restoringDeferredDraft).toBe(false)
      expect(screen.result.current.draft.ready).toBe(true)
    } finally {
      await act(async () => { previous.resolve(null); current.resolve(null) })
      await screen.unmount()
    }
  })

  it('hydrates an untouched composer', async () => {
    load.mockResolvedValue({ key: 'conversation-1', content: 'Recovered text', updatedAt: 1 })
    const { result, unmount } = await renderHook(() => useHarness('conversation-1'))

    await act(async () => undefined)

    expect(result.current.content).toBe('Recovered text')
    expect(save).not.toHaveBeenCalled()
    await unmount()
  })

  it('recovers session text even while both storage reads and writes remain unavailable', async () => {
    load.mockRejectedValue(Error('storage unavailable'))
    save.mockRejectedValue(Error('storage unavailable'))
    const screen = await renderHook(() => useHarness('storage-failed-chat'))
    await act(async () => undefined)
    await act(async () => screen.result.current.setDraft('Newest unsaved question'))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await screen.unmount()
    const returned = await renderHook(() => useHarness('storage-failed-chat'))
    await act(async () => undefined)
    expect(returned.result.current.content).toBe('Newest unsaved question')
    await returned.unmount()
  })

  it('does not overwrite text entered while hydration is pending', async () => {
    const pending = deferred<Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>>()
    load.mockReturnValue(pending.promise)
    const { result, unmount } = await renderHook(() => useHarness('conversation-1'))

    await act(async () => result.current.setDraft('Newer text'))
    expect(result.current.content).toBe('Newer text')
    await act(async () => pending.resolve({ key: 'conversation-1', content: 'Stale text', updatedAt: 1 }))

    expect(result.current.content).toBe('Newer text')
    await unmount()
  })

  it('restores saved text and document selections around a temporary file added while reading', async () => {
    const pending = deferred<Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>>()
    load.mockReturnValue(pending.promise)
    const file: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Photo', mimeType: 'image/png', size: 10 }
    const document = { id: 'stored-selection', documentId: 'stored-doc', name: 'Stored notes' }
    const screen = await renderHook(() => useHarness('with-temporary-file'))
    expect(screen.result.current.draft.ready).toBe(false)
    await act(async () => screen.result.current.setAttachments([file], true))
    await act(async () => pending.resolve({ key: 'with-temporary-file', content: 'Stored text', documents: [document], updatedAt: 1 }))
    expect(screen.result.current.content).toBe('Stored text')
    expect(screen.result.current.attachments).toEqual(expect.arrayContaining([
      file, expect.objectContaining({ id: document.id, savedDocumentId: document.documentId }),
    ]))
    expect(screen.result.current.attachments).toHaveLength(2)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await screen.unmount()
    expect(save).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it.each(['unmount', 'switch'] as const)('persists input when the composer must %s before hydration', async exit => {
    let stored: unknown = null
    let lock = Promise.resolve()
    const storage = {
      read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null },
      runExclusive<T>(write: () => Promise<T>): Promise<T> {
        const pending = lock.then(write)
        lock = pending.then(() => undefined, () => undefined)
        return pending
      },
    }
    const seed = createConversationComposerDraftPersistence({ storage })
    const previous = { id: 'selection', documentId: 'previous-doc', name: 'Previous notes' }
    const latest = { ...previous, documentId: 'new-doc', name: 'Latest notes' }
    await seed.save('slow-draft', 'Previous saved draft', undefined, [previous])
    await seed.save('other-draft', 'Another conversation')
    const snapshot = stored
    const pendingRead = deferred<unknown>()
    releaseConversationComposerDraftPersistence(persistence)
    const read = jest.fn(storage.read).mockReturnValueOnce(pendingRead.promise)
    persistence = createConversationComposerDraftPersistence({ storage: { ...storage, read } })
    bindConversationComposerDraftPersistence(persistence)

    const screen = await renderHook(({ draftKey }: { draftKey: string }) => useHarness(draftKey), { initialProps: { draftKey: 'slow-draft' } })
    expect(screen.result.current.draft.ready).toBe(false)
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => screen.result.current.setDraft('New input before leaving'))
    await seed.save('slow-draft', 'Previous saved draft', undefined, [latest])
    if (exit === 'unmount') await screen.unmount()
    else await screen.rerender({ draftKey: 'other-draft' })
    const returned = exit === 'unmount' ? await renderHook(() => useHarness('slow-draft')) : screen
    await act(async () => {
      pendingRead.resolve(snapshot)
      await persistence.load('slow-draft')
    })

    if (exit === 'switch') {
      expect(screen.result.current.content).toBe('Another conversation')
      await screen.rerender({ draftKey: 'slow-draft' })
    }
    expect(returned.result.current.content).toBe('New input before leaving')
    expect(returned.result.current.attachments).toEqual([expect.objectContaining({ id: latest.id, savedDocumentId: latest.documentId })])
    await returned.unmount()
    const restarted = createConversationComposerDraftPersistence({ storage })
    expect(await restarted.load('slow-draft')).toMatchObject({ content: 'New input before leaving', documents: [latest] })
    expect((await restarted.load('other-draft'))?.content).toBe('Another conversation')
  })

  it('does not restore any part of a draft from a read that finished after reset', async () => {
    const pending = deferred<Awaited<ReturnType<ConversationComposerDraftPersistence['load']>>>()
    load.mockReturnValueOnce(pending.promise)
    const screen = await renderHook(() => useHarness('reset-during-read'))
    await act(async () => notifyConversationComposerDraftReset())
    await act(async () => pending.resolve({ key: 'reset-during-read', content: 'Cleared text', updatedAt: 1,
      documents: [{ id: 'cleared-selection', documentId: 'cleared-doc', name: 'Cleared document' }] }))
    expect(screen.result.current.content).toBe('')
    expect(screen.result.current.attachments).toEqual([])
    await screen.unmount()
    expect(save).not.toHaveBeenCalled()
  })

  it('recovers text from a failed write without replacing newer stored documents', async () => {
    let stored: unknown = null
    const storage = { read: async () => stored, write: async (value: unknown) => { stored = value }, remove: async () => { stored = null } }
    const diskReader = createConversationComposerDraftPersistence({ storage })
    const original = { id: 'saved-selection', documentId: 'original-doc', name: 'Original document' }
    const updated = { ...original, documentId: 'updated-doc', name: 'Updated document' }
    const key = 'partial-recovery'
    await diskReader.save(key, 'Stored text', undefined, [original])
    const write = jest.fn(storage.write).mockRejectedValue(new Error('disk unavailable'))
    releaseConversationComposerDraftPersistence(persistence)
    persistence = createConversationComposerDraftPersistence({ storage: { ...storage, write, runExclusive: async work => work() } })
    bindConversationComposerDraftPersistence(persistence)

    const screen = await renderHook(() => useHarness(key))
    await act(async () => screen.result.current.setDraft('Retained unsaved text'))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(write).toHaveBeenCalled()
    await screen.unmount()
    expect(await diskReader.load(key)).toMatchObject({ content: 'Stored text', documents: [original] })
    await diskReader.save(key, 'Stored text', undefined, [updated])

    write.mockImplementation(storage.write)
    const returned = await renderHook(() => useHarness(key))
    expect(returned.result.current.content).toBe('Retained unsaved text')
    expect(returned.result.current.attachments).toEqual([expect.objectContaining({ id: updated.id, savedDocumentId: updated.documentId })])
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await returned.unmount()
    const restarted = createConversationComposerDraftPersistence({ storage })
    expect(await restarted.load(key)).toMatchObject({ content: 'Retained unsaved text', documents: [updated] })
  })

  it('debounces writes and clears only after the delay', async () => {
    const { result, unmount } = await renderHook(() => useHarness('conversation-1'))
    await act(async () => undefined)

    await act(async () => result.current.setDraft('First'))
    await act(async () => result.current.setDraft('Latest'))
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS - 1))
    expect(save).not.toHaveBeenCalled()

    await act(async () => jest.advanceTimersByTime(1))
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('conversation-1', 'Latest')

    await act(async () => result.current.setDraft(''))
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith('conversation-1', '')
    expect(remove).not.toHaveBeenCalled()
    await unmount()
  })

  describe('Web reload protection', () => {
    let browser: EventTarget
    let originalWindow: PropertyDescriptor | undefined
    let platform: jest.ReplaceProperty<typeof Platform.OS>

    beforeEach(() => {
      platform = jest.replaceProperty(Platform, 'OS', 'web')
      originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
      browser = new EventTarget()
      Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
    })

    afterEach(() => {
      notifyConversationComposerDraftReset()
      platform.restore()
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    })

    function unload() {
      const event = new Event('beforeunload', { cancelable: true })
      browser.dispatchEvent(event)
      return event.defaultPrevented
    }

    const photo: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', base64: 'payload', name: 'Photo', mimeType: 'image/png', size: 10 }

    it.each(['saving locally', 'changed in another tab', 'cleared in another tab'] as const)(
      'clears only discarded local text when submitting just an image with the previous draft %s', async situation => {
        const key = 'web-submit-image-only'
        const finish = deferred<void>()
        const write = jest.fn(async () => {})
        const open = bindSharedDraftStorage(write)
        const other = open()
        await other.save(key, 'First draft')
        const screen = await renderHook(() => useHarness(key))
        try {
          expect(screen.result.current.content).toBe('First draft')
          if (situation === 'saving locally') {
            write.mockImplementationOnce(() => finish.promise)
            await act(async () => screen.result.current.setDraft('Newer text from this editor'))
            await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
            expect(write).toHaveBeenCalledTimes(2)
          } else if (situation === 'changed in another tab') {
            await other.save(key, 'Another tab', undefined, [{ id: 'file', documentId: 'report', name: 'Report' }])
          } else await other.remove(key)
          await act(async () => {
            screen.result.current.setDraft('')
            screen.result.current.setAttachments([photo], true)
          })
          await act(async () => {
            const submission = screen.result.current.draft.beginSubmission('', [photo])
            if (!submission) throw new Error('Expected a submission for the image')
            finish.resolve()
            await expect(submission.saved).resolves.toBe(true)
            await submission.retire()
          })
          if (situation === 'changed in another tab') {
            await expect(open().load(key)).resolves.toMatchObject({ content: 'Another tab', documents: [{ documentId: 'report' }] })
          } else await expect(open().load(key)).resolves.toBeNull()
        } finally {
          finish.resolve()
          await screen.unmount()
        }
      },
    )

    it.each(['before submitting', 'before cancelling', 'during a text-only save', 'before removing the photo'] as const)(
      'keeps a document added in another tab %s when an image-only submission is cancelled', async timing => {
        const open = bindSharedDraftStorage()
        const key = 'cancel-queued-image'
        const doc = { id: 'other', documentId: 'other-doc', name: 'Notes' }
        const other = open()
        const replace = () => other.save(key, 'Another tab', undefined, [doc])
        await other.save(key, 'Previous draft')
        const screen = await renderHook(() => useHarness(key))
        try {
          if (timing === 'before submitting' || timing === 'during a text-only save') await replace()
          if (timing === 'during a text-only save') {
            await act(async () => screen.result.current.setDraft('Local edit'))
            await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
            await expect(open().load(key)).resolves.toMatchObject({ content: 'Local edit', documents: [doc] })
          }
          await act(async () => {
            screen.result.current.setDraft('')
            screen.result.current.setAttachments([photo], true)
          })
          await act(async () => screen.result.current.setSending(true))
          await act(async () => {
            const submission = screen.result.current.draft.beginSubmission('', [photo], true)
            if (!submission) throw new Error('Expected an image submission')
            await expect(submission.saved).resolves.toBe(true)
            if (timing === 'before cancelling') await replace()
            // The streaming intent sheet returns false. Composer retains the editor and marks it changed.
            screen.result.current.draft.markChanged()
            submission.release()
            screen.result.current.setSending(false)
          })
          expect(screen.result.current.attachments).toEqual([photo])
          if (timing === 'before removing the photo') {
            await replace()
            await act(async () => screen.result.current.setAttachments([], true))
            expect(screen.result.current.attachments).toEqual([])
          }
          await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
          const stored = await open().load(key)
          expect(stored).toMatchObject({ content: timing === 'during a text-only save' ? '' : 'Another tab', documents: [doc] })
          expect(stored?.submissionId).toBeUndefined()
        } finally {
          await screen.unmount()
        }
      },
    )

    it.each([false, true])('flushes on tab hide without a duplicate write (save already started: %s)', async alreadySaving => {
      const appState = jest.mocked(AppState.addEventListener)
      const removeListener = jest.fn()
      appState.mockClear().mockReturnValue({ remove: removeListener })
      const key = 'web-background-draft'
      const finish = deferred<void>()
      const write = jest.fn(() => finish.promise)
      const open = bindSharedDraftStorage(write)
      const screen = await renderHook(() => useHarness(key))
      const attachment: Attachment = { id: 'selection', savedDocumentId: 'doc', name: 'Report', type: 'text', uri: '', mimeType: 'text/plain', size: 0 }
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')?.[1]
      try {
        try {
          await act(async () => {
            screen.result.current.setDraft('Latest unsent notes')
            screen.result.current.setAttachments([attachment])
          })
          if (alreadySaving) await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
          expect(write).toHaveBeenCalledTimes(alreadySaving ? 1 : 0)
          expect(unload()).toBe(true)

          await act(async () => onAppStateChange?.('background'))
          expect(write).toHaveBeenCalledTimes(1)
          expect(unload()).toBe(true)
          await act(async () => {
            onAppStateChange?.('active')
            onAppStateChange?.('background')
          })
        } finally {
          await act(async () => finish.resolve())
        }

        expect(await open().load(key)).toMatchObject({
          content: 'Latest unsent notes', documents: [{ id: 'selection', documentId: 'doc', name: 'Report' }],
        })
        expect(unload()).toBe(false)
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      } finally {
        await screen.unmount()
        appState.mockRestore()
      }
      expect(write).toHaveBeenCalledTimes(1)
      expect(removeListener).toHaveBeenCalledTimes(1)
    })

    it.each([false, true])('retries a Web background save only if storage is unchanged (other tab saved: %s)', async competingEdit => {
      const appState = jest.mocked(AppState.addEventListener)
      appState.mockClear().mockReturnValue({ remove: jest.fn() })
      const key = 'web-background-retry'
      const finish = deferred<void>()
      const write = jest.fn(async () => undefined).mockImplementationOnce(async () => {
        await finish.promise
        throw new Error('storage unavailable')
      })
      const other = bindSharedDraftStorage(write)()
      const screen = await renderHook(() => useHarness(key))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')?.[1]
      try {
        await act(async () => screen.result.current.setDraft('Local unsent text'))
        await act(async () => onAppStateChange?.('background'))
        expect(write).toHaveBeenCalledTimes(1)
        const newer = competingEdit ? other.save(key, 'Newer text from another tab') : undefined
        await act(async () => { finish.resolve(); await newer })

        const content = competingEdit ? 'Newer text from another tab' : 'Local unsent text'
        expect(await other.load(key)).toMatchObject({ content })
        expect(screen.result.current.content).toBe('Local unsent text')
        expect(screen.result.current.draft.webDraftConflict).toBe(competingEdit)
        expect(unload()).toBe(competingEdit)

        await act(async () => onAppStateChange?.('background'))
        await screen.unmount()
        expect(await other.load(key)).toMatchObject({ content })
        expect(write).toHaveBeenCalledTimes(2)
      } finally {
        finish.resolve()
        await screen.unmount()
        appState.mockRestore()
      }
    })

    it.each(['hide', 'close', 'new edit'] as const)('preserves another tab\'s clear after a rejected Web retry: %s', async nextAction => {
      const appState = jest.mocked(AppState.addEventListener)
      appState.mockClear().mockReturnValue({ remove: jest.fn() })
      const key = 'web-background-rejected-retry'
      const finish = deferred<void>()
      const write = jest.fn(async () => undefined).mockImplementationOnce(async () => {
        await finish.promise
        throw new Error('storage unavailable')
      })
      const other = bindSharedDraftStorage(write)()
      const screen = await renderHook(() => useHarness(key))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')?.[1]
      try {
        const local = 'Local unsent text'
        await act(async () => screen.result.current.setDraft(local))
        await act(async () => onAppStateChange?.('background'))
        expect(write).toHaveBeenCalledTimes(1)
        const newer = other.save(key, 'Newer text from another tab')
        await act(async () => { finish.resolve(); await newer })
        expect(await other.load(key)).toMatchObject({ content: 'Newer text from another tab' })
        expect(screen.result.current.content).toBe(local)
        expect(screen.result.current.draft.webDraftConflict).toBe(true)
        expect(unload()).toBe(true)
        await other.remove(key)

        await act(async () => screen.result.current.setAttachments([photo], true))
        if (nextAction === 'hide') {
          await act(async () => onAppStateChange?.('active'))
          await act(async () => onAppStateChange?.('background'))
          expect(await other.load(key)).toBeNull()
          expect(screen.result.current.content).toBe(local)
          expect(screen.result.current.draft.webDraftConflict).toBe(true)
          expect(unload()).toBe(true)
        } else if (nextAction === 'new edit') {
          await act(async () => screen.result.current.setDraft('An edit made after the conflict'))
          expect(screen.result.current.draft.webDraftConflict).toBe(true)
          await act(async () => onAppStateChange?.('background'))
          expect(await other.load(key)).toMatchObject({ content: 'An edit made after the conflict' })
          expect(screen.result.current.draft.webDraftConflict).toBe(false)
        }
        await screen.unmount()

        const reopened = await renderHook(() => useHarness(key))
        try {
          if (nextAction === 'new edit') {
            expect(await other.load(key)).toMatchObject({ content: 'An edit made after the conflict' })
            expect(reopened.result.current.content).toBe('An edit made after the conflict')
            expect(write).toHaveBeenCalledTimes(3)
          } else {
            expect(await other.load(key)).toBeNull()
            expect(reopened.result.current.content).toBe('')
            expect(write).toHaveBeenCalledTimes(2)
          }
          expect(reopened.result.current.draft.webDraftConflict).toBe(false)
          expect(reopened.result.current.attachments).toEqual([photo])
          expect(unload()).toBe(true)
        } finally {
          await reopened.unmount()
        }
      } finally {
        finish.resolve()
        await screen.unmount()
        appState.mockRestore()
      }
    })

    it.each(['same draft', 'new edit', 'transient failure'] as const)('settles a pending Web background save when the editor closes: %s', async scenario => {
      const appState = jest.mocked(AppState.addEventListener)
      appState.mockClear().mockReturnValue({ remove: jest.fn() })
      const key = 'web-background-departure'
      const finish = deferred<void>()
      const write = jest.fn(async () => undefined).mockImplementationOnce(async () => {
        await finish.promise
        if (scenario === 'transient failure') throw new Error('storage unavailable')
      })
      const other = bindSharedDraftStorage(write)()
      const screen = await renderHook(() => useHarness(key))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')?.[1]
      try {
        await act(async () => screen.result.current.setDraft('Pending local text'))
        await act(async () => onAppStateChange?.('background'))
        expect(write).toHaveBeenCalledTimes(1)
        const newer = scenario === 'same draft' ? other.save(key, 'Newer text from another tab') : undefined
        if (scenario === 'new edit') await act(async () => screen.result.current.setDraft('New edit before close'))
        await screen.unmount()
        expect(unload()).toBe(true)
        await act(async () => { finish.resolve(); await newer })

        const content = { 'same draft': 'Newer text from another tab', 'new edit': 'New edit before close', 'transient failure': 'Pending local text' }[scenario]
        expect(await other.load(key)).toMatchObject({ content })
        expect(write).toHaveBeenCalledTimes(2)
        expect(unload()).toBe(false)
      } finally {
        finish.resolve()
        await screen.unmount()
        appState.mockRestore()
      }
    })

    it('protects browser reload until the Web debounce save succeeds on one guarded retry', async () => {
      const key = 'conversation-1'
      const finishRetry = deferred<void>()
      const { result, unmount } = await renderHook(() => useHarness(key))
      try {
        expect(unload()).toBe(false)
        await act(async () => result.current.setDraft('Latest unsaved text'))
        expect(unload()).toBe(true)
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
        expect(unload()).toBe(false)
        save.mockClear().mockRejectedValueOnce(new Error('storage unavailable')).mockImplementationOnce(() => finishRetry.promise)
        await act(async () => result.current.setDraft('Not saved yet'))
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
        expect(save).toHaveBeenCalledTimes(2)
        expect(save.mock.calls[1]?.slice(0, 2)).toEqual([key, 'Not saved yet'])
        expect(unload()).toBe(true)

        await act(async () => finishRetry.resolve())
        expect(result.current.content).toBe('Not saved yet')
        expect(result.current.draft.webDraftConflict).toBe(false)
        expect(result.current.draft.draftSaveFailed).toBe(false)
        expect(unload()).toBe(false)
        await unmount()
        expect(save).toHaveBeenCalledTimes(2)
      } finally {
        finishRetry.resolve()
        await unmount()
      }
    })

    it('preserves another tab’s saved draft when a Web debounce save retries', async () => {
      const key = 'web-debounce-retry-conflict'
      const local = 'Unsaved text from this tab'
      const newer = 'Newer text from another tab'
      const finishWrite = deferred<void>()
      const write = jest.fn(async () => undefined).mockImplementationOnce(async () => {
        await finishWrite.promise
        throw new Error('storage unavailable')
      })
      const other = bindSharedDraftStorage(write)()
      const screen = await renderHook(() => useHarness(key))
      try {
        await act(async () => screen.result.current.setDraft(local))
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
        expect(write).toHaveBeenCalledTimes(1)
        const peerSaved = other.save(key, newer)
        await act(async () => { finishWrite.resolve(); await peerSaved })

        expect(await other.load(key)).toMatchObject({ content: newer })
        expect(write).toHaveBeenCalledTimes(2)
        expect(screen.result.current.content).toBe(local)
        expect(screen.result.current.draft.webDraftConflict).toBe(true)
        expect(screen.result.current.draft.draftSaveFailed).toBe(false)
        expect(unload()).toBe(true)
      } finally {
        finishWrite.resolve()
        await screen.unmount()
      }
    })

    it.each(['unchanged', 'another tab saved'] as const)('reports a Web debounce save failure after two attempts and checks storage on hide (%s)', async peer => {
      const appState = jest.mocked(AppState.addEventListener)
      appState.mockClear().mockReturnValue({ remove: jest.fn() })
      const key = 'web-debounce-retry-exhausted'
      const local = 'Still unsaved after the retry'
      const newer = 'Newer text from another tab'
      const write = jest.fn(async () => undefined)
        .mockRejectedValueOnce(new Error('storage unavailable'))
        .mockRejectedValueOnce(new Error('storage still unavailable'))
      const other = bindSharedDraftStorage(write)()
      const screen = await renderHook(() => useHarness(key))
      const onAppStateChange = appState.mock.calls.find(([event]) => event === 'change')?.[1]
      try {
        await act(async () => screen.result.current.setDraft(local))
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
        await act(async () => jest.advanceTimersByTime(3 * COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))

        expect(write).toHaveBeenCalledTimes(2)
        expect(await other.load(key)).toBeNull()
        expect(screen.result.current.content).toBe(local)
        expect(screen.result.current.draft.webDraftConflict).toBe(false)
        expect(screen.result.current.draft.draftSaveFailed).toBe(true)
        expect(unload()).toBe(true)

        const competingEdit = peer === 'another tab saved'
        if (competingEdit) await other.save(key, newer)
        await act(async () => onAppStateChange?.('background'))
        expect(await other.load(key)).toMatchObject({ content: competingEdit ? newer : local })
        expect(write).toHaveBeenCalledTimes(3)
        expect(screen.result.current.content).toBe(local)
        expect(screen.result.current.draft.webDraftConflict).toBe(competingEdit)
        expect(screen.result.current.draft.draftSaveFailed).toBe(false)
        expect(unload()).toBe(competingEdit)
      } finally {
        await screen.unmount()
        appState.mockRestore()
      }
    })

    it.each(['during unmount', 'before unmount'] as const)('prevents reload while a save started %s is pending', async saveStart => {
      const key = 'web-departing-draft'
      const finish = deferred<void>()
      const write = jest.fn(() => finish.promise)
      const open = bindSharedDraftStorage(write)
      const screen = await renderHook(() => useHarness(key))
      const content = 'Last unsent edit'
      try {
        await act(async () => screen.result.current.setDraft(content))
        if (saveStart === 'before unmount') {
          await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
          expect(write).toHaveBeenCalledTimes(1)
        } else {
          expect(write).not.toHaveBeenCalled()
        }
        expect(unload()).toBe(true)
        await screen.unmount()
        expect(write).toHaveBeenCalled()
        expect(unload()).toBe(true)
      } finally {
        await act(async () => finish.resolve())
      }
      expect(await open().load(key)).toMatchObject({ content })
      expect(unload()).toBe(false)
    })

    it('protects a detached temporary image until it is removed from its reopened draft', async () => {
      const key = 'web-durable-draft-with-image'
      const content = 'Already saved text'
      const write = jest.fn(async () => undefined)
      const open = bindSharedDraftStorage(write)
      await persistence.save(key, content)
      write.mockClear()

      const screen = await renderHook(() => useHarness(key))
      expect(screen.result.current.content).toBe(content)
      await act(async () => screen.result.current.setAttachments([photo], true))
      expect(unload()).toBe(true)
      await screen.unmount()
      expect(await open().load(key)).toMatchObject({ content })
      expect(write).not.toHaveBeenCalled()
      expect(unload()).toBe(true)

      const reopened = await renderHook(() => useHarness(key))
      expect(reopened.result.current.content).toBe(content)
      expect(reopened.result.current.attachments).toEqual([photo])
      expect(unload()).toBe(true)
      await act(async () => reopened.result.current.setAttachments([], true))
      expect(unload()).toBe(false)
      await reopened.unmount()
      expect(unload()).toBe(false)
    })

    it.each(['draft reset', 'conversation deletion'] as const)('protects a detached temporary image after its text commits until %s', async discard => {
      const key = 'web-departing-draft-with-image'
      const content = 'Text edited with a temporary image'
      const finish = deferred<void>()
      const write = jest.fn(() => finish.promise)
      const open = bindSharedDraftStorage(write)
      const screen = await renderHook(() => useHarness(key))
      try {
        await act(async () => {
          screen.result.current.setDraft(content)
          screen.result.current.setAttachments([photo], true)
        })
        expect(write).not.toHaveBeenCalled()
        await screen.unmount()
        expect(write).toHaveBeenCalled()
        expect(unload()).toBe(true)
      } finally {
        await act(async () => finish.resolve())
      }
      expect(await open().load(key)).toMatchObject({ content })
      expect(unload()).toBe(true)

      if (discard === 'draft reset') {
        await act(async () => resetConversationComposerDrafts(() => persistence.clear()))
      } else {
        const conversations = {
          deleteRecord: jest.fn(async () => undefined),
        } as unknown as ConversationStorePersistencePort
        bindConversationStorePersistence(conversations)
        try {
          await act(async () => deleteConversationRecord(key))
        } finally {
          releaseConversationStorePersistence(conversations)
        }
      }
      expect(unload()).toBe(false)
    })

    it.each(['draft reset', 'conversation deletion'] as const)('keeps a failed detached draft protected until %s', async discard => {
      const key = 'web-failed-detached-draft'
      const finish = deferred<void>()
      const content = 'Unsaved after storage failure'
      const screen = await renderHook(() => useHarness(key))
      save.mockImplementation(async () => {
        await finish.promise
        throw new Error('storage unavailable')
      })
      try {
        await act(async () => screen.result.current.setDraft(content))
        await screen.unmount()
        expect(save.mock.calls[0]?.slice(0, 2)).toEqual([key, content])
      } finally {
        await act(async () => finish.resolve())
      }
      expect(unload()).toBe(true)

      if (discard === 'draft reset') {
        await act(async () => resetConversationComposerDrafts(() => persistence.clear()))
      } else {
        const conversations = {
          deleteRecord: jest.fn(async () => undefined),
        } as unknown as ConversationStorePersistencePort
        bindConversationStorePersistence(conversations)
        try {
          await act(async () => deleteConversationRecord('unrelated-chat'))
          expect(unload()).toBe(true)
          await act(async () => deleteConversationRecord(key))
        } finally {
          releaseConversationStorePersistence(conversations)
        }
      }
      expect(unload()).toBe(false)
    })

    it.each(['saved', 'failed'] as const)('protects detached text until its submission snapshot is safe: %s', async outcome => {
      const key = 'web-detached-text-submission'
      const finish = deferred<void>()
      save.mockImplementationOnce(async () => {
        await finish.promise
        if (outcome === 'failed') throw new Error('Storage unavailable')
      })
      const screen = await renderHook(() => useHarness(key))
      await act(async () => screen.result.current.setDraft('First question'))
      let saved: Promise<boolean> | undefined
      await act(async () => { saved = screen.result.current.draft.beginSubmission('First question', [])?.saved })
      await screen.unmount()
      const protectedDuringWrite = unload()
      finish.resolve()
      await expect(saved).resolves.toBe(outcome === 'saved')
      expect(unload()).toBe(outcome === 'failed')
      expect(protectedDuringWrite).toBe(true)
      if (outcome === 'failed') {
        const reopened = await renderHook(() => useHarness(key))
        expect(reopened.result.current.content).toBe('First question')
        await act(async () => reopened.result.current.setDraft('Edited question'))
        await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
        expect(unload()).toBe(false)
        await reopened.unmount()
      }
    })

    it('does not keep warning about a sent draft while its cleanup is pending', async () => {
      const key = 'web-sent-draft'
      const pending = deferred<void>()
      const screen = await renderHook(() => useHarness(key))
      await act(async () => screen.result.current.setDraft('Sent message'))
      expect(unload()).toBe(true)
      let retire!: () => Promise<void>
      await act(async () => { retire = screen.result.current.beginOptimisticSend() })
      await screen.unmount()

      remove.mockReturnValueOnce(pending.promise)
      let retiring!: Promise<void>
      try {
        await act(async () => { retiring = retire() })
        expect(remove).toHaveBeenCalledWith(key, expect.any(String))
        expect(unload()).toBe(false)
      } finally {
        await act(async () => { pending.resolve(); await retiring })
      }
    })
  })

})

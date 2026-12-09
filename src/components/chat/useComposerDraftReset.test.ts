import AsyncStorage from '@react-native-async-storage/async-storage'
import { act, renderHook } from '@testing-library/react-native'
import { useState } from 'react'

import {
  clearConversationComposerDraftPersistence,
  conversationComposerDraftPersistence,
} from '@/bootstrap/conversationComposerDrafts'
import type { ConversationComposerDraftPersistence } from '@/modules/conversations'
import type { Attachment } from '@/types/chatContracts'
import {
  appendToConversationComposerDraft,
  bindConversationComposerDraftPersistence,
  notifyConversationComposerDraftReset,
  releaseConversationComposerDraftPersistence,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'

import {
  COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS,
  useComposerDraftPersistence,
} from './useComposerDraftPersistence'

jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: jest.fn() }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {
  readComposerDraftOwner: async () => ({ generation: '0', acceptsUnversionedPrimary: true }),
  hasAcceptedComposerSubmission: async () => false,
} }))

const draftKey = 'conversation-1'
const storageKey = '@islemind/composer-drafts'

function useDraftEditor() {
  const [content, setContent] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const draft = useComposerDraftPersistence({ persistenceKey: draftKey, content, attachments, sending: false, setContent, setAttachments })
  return {
    content,
    attachments,
    ready: draft.ready,
    setDraft(nextContent: string) {
      draft.markChanged()
      setContent(nextContent)
    },
    addTemporaryFile(file: Attachment) {
      draft.markAttachmentsChanged(true)
      setAttachments(items => [...items, file])
    },
  }
}

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('useComposerDraftPersistence reset integration', () => {
  let persistence: ConversationComposerDraftPersistence
  let save: jest.MockedFunction<ConversationComposerDraftPersistence['save']>

  beforeEach(() => {
    jest.useFakeTimers()
    save = jest.fn<
      ReturnType<ConversationComposerDraftPersistence['save']>,
      Parameters<ConversationComposerDraftPersistence['save']>
    >(async () => undefined)
    persistence = {
      load: jest.fn(async () => null),
      save,
      remove: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    }
    bindConversationComposerDraftPersistence(persistence)
  })

  afterEach(() => {
    releaseConversationComposerDraftPersistence(persistence)
    jest.useRealTimers()
  })

  it('clears mounted input and cancels a pending write', async () => {
    const { result, unmount } = await renderHook(useDraftEditor)

    await act(async () => {
      result.current.setDraft('Discarded by reset')
    })
    await act(async () => {
      notifyConversationComposerDraftReset()
    })

    expect(result.current.content).toBe('')
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(save).not.toHaveBeenCalled()
    await unmount()
  })
})

describe('durable reset with a mounted draft', () => {
  const persistence = conversationComposerDraftPersistence
  const getItem = jest.mocked(AsyncStorage.getItem)
  const setItem = jest.mocked(AsyncStorage.setItem)
  const removeItem = jest.mocked(AsyncStorage.removeItem)
  let stored: string | null

  beforeEach(async () => {
    jest.useFakeTimers()
    stored = null
    getItem.mockImplementation(async () => stored)
    setItem.mockImplementation(async (_key, value) => { stored = value })
    removeItem.mockImplementation(async () => { stored = null })
    await persistence.clear()
    bindConversationComposerDraftPersistence(persistence)
    await persistence.save(draftKey, 'Saved draft')
    setItem.mockClear()
    removeItem.mockClear()
  })

  afterEach(() => {
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    jest.useRealTimers()
    getItem.mockReset()
    setItem.mockReset()
    removeItem.mockReset()
  })

  it.each(['staying mounted', 'leaving and returning'] as const)('preserves unsaved text and temporary files after a failed reset when %s', async scenario => {
    const removalStarted = signal()
    const finishRemoval = signal()
    removeItem.mockImplementationOnce(async () => {
      removalStarted.resolve()
      await finishRemoval.promise
      throw new Error('Storage unavailable during draft removal')
    })
    let editor = await renderHook(useDraftEditor)
    const file: Attachment = { id: 'notes', type: 'text', name: 'Notes.txt', uri: 'file:///notes.txt', mimeType: 'text/plain', size: 4, base64: 'dGVzdA==' }
    expect(editor.result.current.ready).toBe(true)
    expect(editor.result.current.content).toBe('Saved draft')
    await act(async () => { editor.result.current.setDraft('Unsaved draft'); editor.result.current.addTemporaryFile(file) })

    let reset!: Promise<unknown>
    try {
      await act(async () => {
        reset = clearConversationComposerDraftPersistence().catch((error: unknown) => error)
        await removalStarted.promise
        jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS)
      })
      if (scenario === 'leaving and returning') {
        await editor.unmount()
        editor = await renderHook(useDraftEditor)
        expect(editor.result.current.ready).toBe(false)
      }
      expect(setItem).not.toHaveBeenCalled()
      await act(async () => { finishRemoval.resolve(); await reset })
      expect(await reset).toMatchObject({ operation: 'remove', storageKey: 'COMPOSER_DRAFTS' })
      const { result } = editor
      expect(result.current).toMatchObject({ ready: true, content: 'Unsaved draft', attachments: [file] })

      await act(async () => result.current.setDraft(`${result.current.content} continued`))
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(JSON.parse(stored!)).toMatchObject({ drafts: [{ key: draftKey, content: 'Unsaved draft continued' }] })
      expect(result.current.attachments).toEqual([file])
    } finally {
      finishRemoval.resolve()
      await reset
      await editor.unmount()
    }
  })

  it.each(['delete fails', 'delete succeeds'] as const)('reports whether an in-flight cold append survived when %s', async outcome => {
    const writeStarted = signal()
    const finishWrite = signal()
    setItem.mockImplementationOnce(async (_key, value) => {
      writeStarted.resolve()
      await finishWrite.promise
      stored = value
    })
    if (outcome === 'delete fails') removeItem.mockRejectedValueOnce(new Error('Storage unavailable during draft removal'))
    const adding = appendToConversationComposerDraft(draftKey, '> Selected passage')
      .then(() => 'added', (error: Error) => error.message)
    await writeStarted.promise
    const reset = clearConversationComposerDraftPersistence()
      .then(() => 'cleared', (error: { operation?: string }) => error.operation)
    finishWrite.resolve()

    const record = await persistence.load(draftKey)
    expect({ reset: await reset, content: record?.content, append: await adding }).toEqual(outcome === 'delete fails'
      ? { reset: 'remove', content: 'Saved draft\n\n> Selected passage', append: 'added' }
      : { reset: 'cleared', content: undefined, append: 'draft_owner_changed' })
  })

  it('leaves no old draft when an earlier write finishes during a successful reset', async () => {
    const writeStarted = signal()
    const finishWrite = signal()
    setItem.mockImplementationOnce(async (_key, value) => {
      writeStarted.resolve()
      await finishWrite.promise
      stored = value
    })
    const { result, unmount } = await renderHook(useDraftEditor)
    let reset: Promise<void> | undefined
    try {
      await act(async () => result.current.setDraft('Writing when reset begins'))
      await act(async () => { jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS); await writeStarted.promise })
      await act(async () => result.current.setDraft('Newer write still waiting for debounce'))
      await act(async () => {
        reset = clearConversationComposerDraftPersistence()
        jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS)
      })
      await act(async () => { finishWrite.resolve(); await reset })
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))

      expect(result.current.content).toBe('')
      expect(setItem).toHaveBeenCalledTimes(1)
      expect(removeItem).toHaveBeenCalledWith(storageKey)
      expect(stored).toBeNull()
      await expect(persistence.load(draftKey)).resolves.toBeNull()
    } finally {
      finishWrite.resolve()
      await reset
      await unmount()
    }
  })
})

import { composerDraftConversationId, composerDraftKeyForConversation, createConversationComposerDraftPersistence } from '@/modules/conversations'
import type { useChatStore } from '@/store/chatStore'
import { notifyConversationEditorInvalidation } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  bindConversationComposerDraftPersistence,
  releaseConversationComposerDraftPersistence,
  resetConversationComposerDrafts,
  setTemporaryEditorInput,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import {
  deleteApplicationDataRecord,
  readApplicationDataRecord,
  writeApplicationDataRecord,
} from './applicationDataRecords'
import { conversationPersistence } from './conversationPersistence'

const webLocks = globalThis.navigator?.locks

export const conversationComposerDraftPersistence = createConversationComposerDraftPersistence({
  onTemporaryInputChange: setTemporaryEditorInput,
  // A setup draft can become the first turn of a newly created conversation.
  hasAcceptedSubmission: (key, id) => conversationPersistence.hasAcceptedComposerSubmission(id, composerDraftConversationId(key)),
  readDraftOwner: key => {
    const id = composerDraftConversationId(key)
    return id === undefined ? Promise.resolve({ generation: '0', acceptsUnversionedPrimary: true })
      : conversationPersistence.readComposerDraftOwner(id)
  },
  readDraftOwners: async keys => {
    const ids = keys.map(composerDraftConversationId).filter(id => id !== undefined)
    const owners = await conversationPersistence.readComposerDraftOwners(ids)
    return new Map([...owners].map(([id, owner]) => [composerDraftKeyForConversation(id), owner]))
  },
  storage: {
    read: () => readApplicationDataRecord('COMPOSER_DRAFTS', (value) => {
      // Only an absent storage key, not JSON null, represents an empty store.
      if (value === null) throw new TypeError('invalid_draft_envelope')
      return value
    }),
    write: (envelope) => writeApplicationDataRecord('COMPOSER_DRAFTS', envelope),
    remove: () => deleteApplicationDataRecord('COMPOSER_DRAFTS'),
    ...(webLocks ? {
      runExclusive: <Result,>(work: () => Promise<Result>) => webLocks.request('islemind:composer-drafts', { mode: 'exclusive' }, work),
    } : {}),
  },
})

let unsubscribe: (() => void) | undefined

export function initializeConversationComposerDraftPersistence(store: typeof useChatStore): void {
  if (unsubscribe) return
  bindConversationComposerDraftPersistence(conversationComposerDraftPersistence)
  const open = (id: string) => conversationComposerDraftPersistence.openTemporary(composerDraftKeyForConversation(id))
  const finish = (id: string, saved: boolean) => {
    if (!saved) notifyConversationEditorInvalidation(new Set([id]), 'discard')
    // A failed transfer stays in memory and the next read or edit retries it.
    void conversationComposerDraftPersistence.finishTemporary(composerDraftKeyForConversation(id), saved).catch(() => undefined)
  }
  const initial = store.getState()
  for (const id of initial.draftConversationIds) if (id !== initial.setupDraftId) open(id)
  unsubscribe = store.subscribe((state, before) => {
    if (state.draftConversationIds === before.draftConversationIds) return
    for (const id of state.draftConversationIds) {
      if (id !== state.setupDraftId && !before.draftConversationIds.has(id)) open(id)
    }
    for (const id of before.draftConversationIds) {
      if (id === before.setupDraftId || state.draftConversationIds.has(id)) continue
      const saved = state.conversations.some(item => item.id === id)
      const removal = !saved && state.getPendingHistoryRemoval(id)
      // Clear hides the list optimistically. Rollback can restore this very editor.
      if (removal) void removal.then(() => {
        if (!store.getState().draftConversationIds.has(id)) finish(id, false)
      })
      else finish(id, saved)
    }
  })
}

export function clearConversationComposerDraftPersistence(): Promise<void> {
  return resetConversationComposerDrafts(() => conversationComposerDraftPersistence.clear())
}

type MetroHotModule = {
  hot?: {
    dispose(callback: () => void): void
  }
}

const metroHotModule = typeof module === 'undefined'
  ? undefined
  : module as unknown as MetroHotModule

if (__DEV__) {
  metroHotModule?.hot?.dispose(() => {
    releaseConversationComposerDraftPersistence(conversationComposerDraftPersistence)
    unsubscribe?.()
    unsubscribe = undefined
  })
}

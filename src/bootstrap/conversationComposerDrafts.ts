import { composerDraftConversationId, composerDraftKeyForConversation, createConversationComposerDraftPersistence } from '@/modules/conversations'
import {
  bindConversationComposerDraftPersistence,
  releaseConversationComposerDraftPersistence,
  resetConversationComposerDrafts,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import {
  deleteApplicationDataRecord,
  readApplicationDataRecord,
  writeApplicationDataRecord,
} from './applicationDataRecords'
import { conversationPersistence } from './conversationPersistence'

const webLocks = globalThis.navigator?.locks

export const conversationComposerDraftPersistence = createConversationComposerDraftPersistence({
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

let initialized = false

export function initializeConversationComposerDraftPersistence(): void {
  if (initialized) return
  bindConversationComposerDraftPersistence(conversationComposerDraftPersistence)
  initialized = true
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
    initialized = false
  })
}

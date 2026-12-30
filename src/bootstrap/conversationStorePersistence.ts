import type {
  ConversationStorePersistencePort,
} from '@/modules/conversations'
import {
  bindConversationStorePersistence,
  releaseConversationStorePersistence,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  bindDeleteAllConversations,
  releaseDeleteAllConversations,
} from '@/presentation/features/conversations/conversationHistoryMaintenanceCommand'
import { useChatStore } from '@/store/chatStore'
import {
  deleteApplicationDataRecord,
  readApplicationDataRecord,
  writeApplicationDataRecord,
} from './applicationDataRecords'
import { conversationPersistence } from './conversationPersistence'
import { withSettledPortableImport } from './portableImportRecovery'

export const conversationStorePersistence: ConversationStorePersistencePort =
  Object.freeze<ConversationStorePersistencePort>({
    loadHistoryPage: (input) => conversationPersistence.loadHistoryPage(input),
    loadPinnedHistoryRows: (signal) => conversationPersistence.loadPinnedHistoryRows(signal),
    setHistoryPin: (id, pinned) => conversationPersistence.setHistoryPin(id, pinned),
    loadSearchPage: (input) => conversationPersistence.loadSearchPage(input),
    loadRecord: (conversationId, signal) => conversationPersistence.loadRecord(conversationId, signal),
    saveRecord: (conversation) => conversationPersistence.save(conversation),
    renameRecord: (conversationId, title, updatedAt) => conversationPersistence.renameRecord(conversationId, title, updatedAt),
    renameRecordWithHistoryRow: (conversationId, title, updatedAt) =>
      conversationPersistence.renameRecordWithHistoryRow(conversationId, title, updatedAt),
    persistRecoveredWorkspaceWritebackTrace: (conversationId, assistantMessageId, trace, signal) =>
      conversationPersistence.persistRecoveredWorkspaceWritebackTrace(conversationId, assistantMessageId, trace, signal),
    deleteRecord: (conversationId) => conversationPersistence.remove(conversationId),
    replaceRecords: (conversations) => conversationPersistence.replaceAll(conversations),
    resetRecords: () => conversationPersistence.clear(),
    readActiveSelection: () =>
      readApplicationDataRecord<string | null>('ACTIVE_CONVERSATION'),
    writeActiveSelection: (conversationId) => conversationId === null
      ? deleteApplicationDataRecord('ACTIVE_CONVERSATION')
      : writeApplicationDataRecord('ACTIVE_CONVERSATION', conversationId),
  })

let initialized = false

function deleteConversationHistory(signal: AbortSignal): Promise<void> {
  return withSettledPortableImport(() => {
    if (signal.aborted) return Promise.resolve()
    return useChatStore.getState().clearAll()
  })
}

export function initializeConversationStorePersistence(): void {
  if (initialized) return
  bindConversationStorePersistence(conversationStorePersistence)
  bindDeleteAllConversations(deleteConversationHistory)
  initialized = true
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
    releaseDeleteAllConversations(deleteConversationHistory)
    releaseConversationStorePersistence(conversationStorePersistence)
    initialized = false
  })
}

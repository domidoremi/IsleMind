import type { Conversation } from '@/types/chatContracts'
import type { ConversationHistoryPage, ConversationHistoryPageInput, ConversationHistoryPins, ConversationRecordTitleWriter, ConversationRecoveredWorkspaceWritebackTraceWriter, ConversationRepository, ConversationSearchPageReader } from '../contracts'

export interface ConversationStorePersistencePort {
  /** Browse rows ordered by updatedAt descending, then ID in SQLite binary order. */
  loadHistoryPage(input?: ConversationHistoryPageInput): Promise<ConversationHistoryPage>
  loadPinnedHistoryRows?: ConversationHistoryPins['loadPinnedHistoryRows']
  setHistoryPin?: ConversationHistoryPins['setHistoryPin']
  loadSearchPage?: ConversationSearchPageReader['loadSearchPage']
  loadRecord: ConversationRepository['loadRecord']
  saveRecord(conversation: Conversation): Promise<void>
  renameRecord?: ConversationRecordTitleWriter['renameRecord']
  renameRecordWithHistoryRow?: ConversationRecordTitleWriter['renameRecordWithHistoryRow']
  persistRecoveredWorkspaceWritebackTrace?: ConversationRecoveredWorkspaceWritebackTraceWriter['persistRecoveredWorkspaceWritebackTrace']
  deleteRecord(conversationId: string): Promise<void>
  replaceRecords(conversations: readonly Conversation[]): Promise<void>
  resetRecords?(): Promise<void>
  readActiveSelection(): Promise<string | null>
  writeActiveSelection(conversationId: string | null): Promise<void>
}

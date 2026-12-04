import type { Conversation } from '@/types/chatContracts'
import type { ConversationHistoryPage, ConversationHistoryPageInput, ConversationRecordTitleWriter, ConversationRecoveredWorkspaceWritebackTraceWriter, ConversationRepository, ConversationSearchPageReader } from '../contracts'

export interface ConversationStorePersistencePort {
  loadHistoryPage(input?: ConversationHistoryPageInput): Promise<ConversationHistoryPage>
  loadSearchPage?: ConversationSearchPageReader['loadSearchPage']
  loadRecord: ConversationRepository['loadRecord']
  saveRecord(conversation: Conversation): Promise<void>
  renameRecord?: ConversationRecordTitleWriter['renameRecord']
  persistRecoveredWorkspaceWritebackTrace?: ConversationRecoveredWorkspaceWritebackTraceWriter['persistRecoveredWorkspaceWritebackTrace']
  deleteRecord(conversationId: string): Promise<void>
  replaceRecords(conversations: readonly Conversation[]): Promise<void>
  resetRecords?(): Promise<void>
  readActiveSelection(): Promise<string | null>
  writeActiveSelection(conversationId: string | null): Promise<void>
}

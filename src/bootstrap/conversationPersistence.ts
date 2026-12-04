import { createSqliteConversationRepository } from '@/modules/conversations'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'

export const conversationPersistence = createSqliteConversationRepository(createExpoSqliteDatabaseProvider())

export function loadProviderConversationRecency(providerIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
  return conversationPersistence.loadProviderConversationRecency(providerIds)
}

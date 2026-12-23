import { LOCAL_USER_MEMORY_SCOPE_ID, type KnowledgeMemoryScope } from '../contracts'

/** A new draft has no conversation scope until it has a durable identity. */
export function conversationMemoryScopes(conversationId?: string, conversationOnly = false): KnowledgeMemoryScope[] {
  const scopes: KnowledgeMemoryScope[] = []
  if (!conversationOnly) scopes.push({ kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID })
  if (conversationId) scopes.push({ kind: 'conversation', id: conversationId })
  return scopes
}

/** Shared caches must filter by ownership, not the chat that produced a memory. */
export function filterConversationMemories<T extends { scope: KnowledgeMemoryScope }>(memories: readonly T[], conversationId?: string): T[] {
  const scopes = conversationMemoryScopes(conversationId)
  return memories.filter(({ scope }) => scopes.some(item => item.kind === scope.kind && item.id === scope.id))
}

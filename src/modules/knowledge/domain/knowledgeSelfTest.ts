import type { KnowledgeMemoryWrite } from '../contracts'

export function selfTestMemoryIdentity(canary: string) {
  return {
    conversationId: `self-test-${canary}`,
    autoMemoryMessageId: `self-test-user-${canary}`,
    memoryContent: `User preference: ${canary} preferred answer = mint-echo`,
  }
}

/** Only unreviewed records created in the diagnostic conversation are temporary. */
export function isTemporarySelfTestMemory(memory: KnowledgeMemoryWrite): boolean {
  if (memory.lastConfirmedAt !== undefined || memory.scope?.kind !== 'conversation'
    || memory.scope.id !== memory.conversationId) return false
  const match = /^self-test-(islemind_canary_[a-z0-9]+_[1-9]\d*)$/.exec(memory.conversationId)
  if (!match) return false
  const { memoryContent, autoMemoryMessageId } = selfTestMemoryIdentity(match[1])
  if (memory.sourceKind === 'manual') {
    return memory.status === 'active' && memory.content === memoryContent && !memory.sourceMessageIds?.length
  }
  // A model may paraphrase the text. Only the diagnostic message supplied this extraction.
  return memory.status === 'pending' && (memory.sourceKind === 'deterministic' || memory.sourceKind === 'model')
    && memory.sourceMessageIds?.length === 1 && memory.sourceMessageIds[0] === autoMemoryMessageId
}

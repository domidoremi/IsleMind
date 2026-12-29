import * as Crypto from 'expo-crypto'
import { throwIfAborted } from '@/core'
import { LOCAL_USER_MEMORY_SCOPE_ID } from '@/modules/knowledge'
import { knowledgeRepository } from './knowledgeRepository'

export interface ManualMemoryDraft {
  readonly id: string
  readonly content: string
  readonly createdAt: number
}

export function createManualMemoryDraft(content: string): ManualMemoryDraft {
  return { id: `manual-memory-${Crypto.randomUUID()}`, content, createdAt: Date.now() }
}

/** Retries share an ID and never overwrite a saved memory, even if it was since reviewed. */
export async function saveManualMemory(draft: ManualMemoryDraft, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  try {
    await knowledgeRepository.saveMemory({
      ...draft, status: 'pending', sourceKind: 'manual', sensitivity: 'normal',
      scope: { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID },
    }, { signal, createOnly: true })
  } catch (error) {
    throwIfAborted(signal)
    // A write can have committed before its receipt was lost. Read, never replay,
    // an existing intent; preserve any later review, disable, or content change.
    const records = await knowledgeRepository.listMemories({ signal })
    if (!records.some(record => record.id === draft.id)) throw error
  }
}

import { createAgentDefinition, decodeAgentDefinition, encodeAgentDefinition, parseAgentDefinition, type AgentDefinition } from '../agentDefinition'
import { AgentDefinitionConflictError, type AgentDefinitionRepository } from '../agentDefinitionRepository'

export interface AgentDefinitionFilePort {
  selectJsonFile(options?: { signal?: AbortSignal }): Promise<{ ok: true; json: string } | { ok: false; reason: string }>
  exportJsonFile(json: string, options?: { signal?: AbortSignal }): Promise<{ uri: string }>
}

export interface AgentDefinitionManagement extends AgentDefinitionRepository {
  newDraft(input: { name: string; providerId: string; modelId: string }): AgentDefinition
  /** Preview only, with a fresh local identity. Nothing is saved or enabled by importing. */
  importDraft(signal?: AbortSignal): Promise<AgentDefinition | undefined>
  exportSaved(reviewed: AgentDefinition, signal?: AbortSignal): Promise<void>
}

export function createAgentDefinitionManagement({ repository, files, newId }: {
  repository: AgentDefinitionRepository; files: AgentDefinitionFilePort; newId(): string
}): AgentDefinitionManagement {
  return {
    ...repository,
    newDraft: (input) => createAgentDefinition({ ...input, id: newId() }),
    async importDraft(signal) {
      const result = await files.selectJsonFile({ signal })
      if (signal?.aborted) return undefined
      if (!result.ok) {
        if (result.reason === 'selection_cancelled' || result.reason === 'operation_cancelled') return undefined
        throw new Error('Agent definition file could not be read')
      }
      const imported = decodeAgentDefinition(result.json)
      return parseAgentDefinition({ ...imported, id: newId(), revision: 1 })
    },
    async exportSaved(reviewed, signal) {
      if (signal?.aborted) return
      const json = encodeAgentDefinition(reviewed)
      const saved = await repository.get(reviewed.id)
      if (signal?.aborted) return
      // A restore can reuse both the ID and revision for different instructions.
      if (!saved || encodeAgentDefinition(saved) !== json) throw new AgentDefinitionConflictError()
      await files.exportJsonFile(json, { signal })
    },
  }
}

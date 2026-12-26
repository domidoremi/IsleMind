import type { AgentDefinition } from './agentDefinition'

export class AgentDefinitionConflictError extends Error {
  constructor() { super('Agent definition changed or already exists'); this.name = 'AgentDefinitionConflictError' }
}

export interface AgentDefinitionRepository {
  /** Lists definitions in ID order, strictly after afterId. Allows 51 rows for a 50-row page with lookahead. */
  list(options?: { afterId?: string; limit?: number }): Promise<AgentDefinition[]>
  get(id: string): Promise<AgentDefinition | undefined>
  /** Insert only without a source. Updates must still match the complete definition opened for editing. */
  save(definition: AgentDefinition, source?: AgentDefinition, signal?: AbortSignal): Promise<AgentDefinition>
  /** Delete only the confirmed definition. A committed deletion stays successful after cancellation. */
  remove(reviewed: AgentDefinition, signal?: AbortSignal): Promise<void>
  /** Used only by the application's explicitly confirmed full-data reset. */
  clear(): Promise<void>
}

/** Portable recovery owns these compare-and-replace operations, not the editor. */
export interface AgentDefinitionSnapshotRepository {
  loadSnapshot(): Promise<AgentDefinition[]>
  replaceSnapshot(definitions: readonly AgentDefinition[], expected: readonly (readonly AgentDefinition[])[], signal?: AbortSignal): Promise<void>
}

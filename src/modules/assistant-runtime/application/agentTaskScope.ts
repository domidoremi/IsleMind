import type { SavedDocumentTextSnapshot } from '@/core'
import { getAgentDefinitionToolIds, type AgentDefinition, type FrozenAgentDefinition } from '../agentDefinition'

/** A draft can name one reviewed revision. It never supplies a body or a tool grant. */
export type AgentTaskDocument = Readonly<Pick<SavedDocumentTextSnapshot, 'documentId' | 'revision' | 'title'>>
export interface AgentTaskLaunch {
  conversationId: string
  agentId: string
  agentRevision: number
  text: string
  background?: boolean
  taskKind?: 'chat' | 'research' | 'artifact'
  analysisOnly?: boolean
  document?: AgentTaskDocument
}

export function agentTaskDelegateCount(definition: FrozenAgentDefinition): number {
  return definition.modelBinding.actionCapability !== 'text_only' && definition.children.maxConcurrent
    ? definition.delegateAgentIds.length : 0
}

/** The preview and dispatch share one policy. Narrow the durable definition, not
 * just the first provider request: recovery and steering inherit the same limits. */
export function resolveAgentTaskScope(agent: AgentDefinition, input: Pick<AgentTaskLaunch, 'analysisOnly' | 'document'>) {
  const isolated = !!input.document || !!input.analysisOnly
  // A configured reviewer must not be silently bypassed or receive a private attachment.
  if (isolated && agent.reviewerPolicy.mode !== 'off') return { blocked: 'requiresReview' } as const
  const definition: AgentDefinition = isolated ? {
    ...agent,
    modelBinding: { ...agent.modelBinding, actionCapability: 'text_only' },
    allowedToolIds: [], knowledgeIds: [], delegateAgentIds: [],
    children: { maxConcurrent: 0, maxTotal: 0, maxDepth: 0 },
  } : agent
  return {
    blocked: undefined, isolated, definition,
    tools: getAgentDefinitionToolIds(definition).length,
    delegates: agentTaskDelegateCount(definition),
  }
}

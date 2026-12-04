import type { AssistantRunSummary } from '@/modules/assistant-runtime'

export const AGENT_TASK_FILTERS = ['all', 'attention', 'active', 'completed', 'cancelled'] as const
export type AgentTaskFilter = typeof AGENT_TASK_FILTERS[number]

/** A view of this bounded history page, never a claim about all persisted runs. */
export function filterAgentTaskPage(runs: readonly AssistantRunSummary[], filter: AgentTaskFilter, query: string) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return runs.filter(run => {
    const matches = filter === 'all'
      || filter === 'attention' && ['awaiting-confirmation', 'paused', 'failed'].includes(run.status)
      || filter === 'active' && ['queued', 'running'].includes(run.status)
      || filter === 'completed' && run.status === 'succeeded'
      || filter === 'cancelled' && run.status === 'cancelled'
    const text = `${run.agentName ?? ''} ${run.model} ${run.providerId} ${run.id} ${run.conversationId}`.toLocaleLowerCase()
    return matches && terms.every(term => text.includes(term))
  })
}

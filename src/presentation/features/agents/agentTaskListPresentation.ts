import type { AssistantRunSummary } from '@/modules/assistant-runtime'

export const AGENT_TASK_FILTERS = ['all', 'attention', 'approval', 'paused', 'active', 'completed', 'cancelled'] as const
export type AgentTaskFilter = typeof AGENT_TASK_FILTERS[number]

export const taskStatuses: Record<AgentTaskFilter, readonly AssistantRunSummary['status'][] | undefined> = {
  // Attention also includes locally unconfirmed queued/running executions.
  // Keep that view bounded to the full history page rather than hide those rows in SQL.
  all: undefined, attention: undefined, approval: ['awaiting-confirmation'],
  paused: ['paused'], active: ['queued', 'running'], completed: ['succeeded'], cancelled: ['cancelled'],
}

/** A view of this bounded history page, never a claim about all persisted runs. */
export function filterAgentTaskPage(runs: readonly AssistantRunSummary[], filter: AgentTaskFilter, query: string, unconfirmed: ReadonlySet<string>) {
  const terms = query.trim().normalize('NFC').toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return runs.filter(run => {
    const matches = filter === 'all'
      || filter === 'attention' && (unconfirmed.has(run.id) || ['awaiting-confirmation', 'paused', 'failed'].includes(run.status))
      || filter === 'approval' && run.status === 'awaiting-confirmation'
      || filter === 'paused' && run.status === 'paused'
      || filter === 'active' && !unconfirmed.has(run.id) && ['queued', 'running'].includes(run.status)
      || filter === 'completed' && run.status === 'succeeded'
      || filter === 'cancelled' && run.status === 'cancelled'
    if (!matches || !terms.length) return matches
    const text = `${run.agentName ?? ''} ${run.model} ${run.providerId} ${run.id} ${run.conversationId}`
      .normalize('NFC').toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  })
}

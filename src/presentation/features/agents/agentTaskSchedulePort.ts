import type { AgentTaskExecutionPlan, AgentTaskExecutionPlanInput, AgentTaskExecutionPlansPort,
  AgentTaskScheduleReadPort, AgentTaskScheduleRepeat } from '@/modules/tasks'

export interface AgentTaskScheduleTiming {
  readonly firstDueAt: number
  readonly repeat: AgentTaskScheduleRepeat
  readonly timeZone: string
  readonly analysisOnly: boolean
}

/** Explicit plan commands and disposable result views, not an executor.
 * Keep a generated ID with the captured intent until creation is acknowledged. */
export interface AgentTaskSchedulePort {
  newPlanId(): string
  create(input: Omit<AgentTaskExecutionPlanInput, 'enabled'>): Promise<AgentTaskExecutionPlan>
  list: AgentTaskExecutionPlansPort['list']
  setEnabled(id: string, revision: number, enabled: boolean): Promise<AgentTaskExecutionPlan>
  listLatestOccurrences: AgentTaskScheduleReadPort['listLatestOccurrences']
  /** Only a live application owner offers recovery of a failed observation. */
  readonly observationRecovery?: { needed(): boolean; retry(): Promise<void> }
  subscribe(listener: () => void | Promise<void>): () => void
}

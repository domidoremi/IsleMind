import type { AgentTaskExecutionPlan, AgentTaskExecutionPlanInput, AgentTaskExecutionPlansPort,
  AgentTaskScheduleOccurrenceSnapshot, AgentTaskScheduleReadPort, AgentTaskScheduleRepeat, AgentTaskSchedulerClaim } from '@/modules/tasks'

export interface AgentTaskScheduleTiming {
  readonly firstDueAt: number
  readonly repeat: AgentTaskScheduleRepeat
  readonly timeZone: string
  readonly analysisOnly: boolean
}

/** Explicit plan commands and disposable result views, not an executor.
 * Keep a generated ID with the captured intent until creation is acknowledged. */
export interface AgentTaskSchedulePort {
  /** Build capability only. Saving future intent and inspecting existing runs stay available. */
  readonly newRunsEnabled: boolean
  newPlanId(): string
  create(input: Omit<AgentTaskExecutionPlanInput, 'enabled'>): Promise<AgentTaskExecutionPlan>
  /** Read only: null means this ID was not saved; a changed intent is a conflict. */
  findCreated(input: Omit<AgentTaskExecutionPlanInput, 'enabled'>): Promise<AgentTaskExecutionPlan | null>
  list: AgentTaskExecutionPlansPort['list']
  listAll: AgentTaskExecutionPlansPort['listAll']
  setEnabled(id: string, revision: number, enabled: boolean): Promise<AgentTaskExecutionPlan>
  /** Removes future intent only after all its occurrences have settled.
   * Existing run history and the retired creation identity remain durable. */
  remove(id: string, revision: number): Promise<void>
  withdrawClaimedOnce(expected: AgentTaskSchedulerClaim): Promise<AgentTaskScheduleOccurrenceSnapshot>
  listLatestOccurrences: AgentTaskScheduleReadPort['listLatestOccurrences']
  /** Explicit refresh only. The application owner revalidates visible uncertain
   * claims before requesting a new observation from its foreground driver. */
  readonly observationRecovery?: {
    needed(): boolean
    retry(review?: readonly AgentTaskSchedulerClaim[], signal?: AbortSignal): Promise<void>
  }
  /** Returning to foreground invalidates cached open results before the next
   * durable update. The early signal alone does not request a storage read. */
  subscribe(listener: () => void | Promise<void>, onRecoveryStart?: () => void): () => void
}

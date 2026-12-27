import type { AgentTaskScheduleRepeat } from './agentTaskScheduleCalendar'

export const MAX_AGENT_TASK_EXECUTION_PLANS = 100

/** Explicit execution intent, separate from text-only legacy reminders.
 * Agent revisions are pinned; this record grants neither background admission
 * nor approval, document access, or permission to resume an interrupted run.
 */
export interface AgentTaskExecutionPlanInput {
  readonly id: string
  readonly agentId: string
  readonly agentRevision: number
  readonly conversationId: string
  readonly text: string
  readonly firstDueAt: number
  readonly repeat: AgentTaskScheduleRepeat
  readonly timeZone: string
  readonly analysisOnly: boolean
  readonly enabled: boolean
}

export interface AgentTaskExecutionPlan extends AgentTaskExecutionPlanInput {
  readonly revision: number
  readonly nextDueAt: number | null
}

export interface AgentTaskExecutionPlanWriteOptions {
  readonly now: number
  readonly signal?: AbortSignal
}

export interface AgentTaskExecutionPlansPort {
  get(id: string, signal?: AbortSignal): Promise<AgentTaskExecutionPlan | null>
  list(options: {
    readonly conversationId: string
    readonly afterId?: string
    readonly limit?: number
    readonly signal?: AbortSignal
  }): Promise<readonly AgentTaskExecutionPlan[]>
  /** An edit resets the schedule to a future first occurrence and increments
   * revision. Undefined expectedRevision creates, never overwrites, a plan. */
  save(
    input: AgentTaskExecutionPlanInput,
    expectedRevision: number | undefined,
    options: AgentTaskExecutionPlanWriteOptions,
  ): Promise<AgentTaskExecutionPlan>
  /** Re-enabling preserves the cursor; a consumed once plan cannot run again.
   * A list toggle requires a pending occurrence because claims advance the
   * cursor without changing the plan revision. */
  setEnabled(
    id: string,
    expectedRevision: number,
    enabled: boolean,
    options: AgentTaskExecutionPlanWriteOptions & { readonly requireNextDueAt?: true },
  ): Promise<AgentTaskExecutionPlan>
}

export class AgentTaskExecutionPlanConflictError extends Error {
  constructor() { super('The scheduled task plan has changed.'); this.name = 'AgentTaskExecutionPlanConflictError' }
}

export class AgentTaskExecutionPlansFullError extends Error {
  constructor() { super('The scheduled task plan limit has been reached.'); this.name = 'AgentTaskExecutionPlansFullError' }
}

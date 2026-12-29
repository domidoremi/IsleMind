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
  /** SHA-256 of the selected definition. Older plans only recorded the revision. */
  readonly agentDefinitionDigest?: string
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
  /** Explicit cross-source management, including plans whose source was removed.
   * This does not admit execution or restore a source conversation. */
  listAll(options: {
    readonly afterId?: string
    readonly limit?: number
    readonly signal?: AbortSignal
  }): Promise<readonly AgentTaskExecutionPlan[]>
  /** An edit resets the schedule to a future first occurrence and increments
   * revision. Undefined expectedRevision creates, never overwrites, a plan.
   * Revoked reservations settle atomically; dispatched runs are not cancelled. */
  save(
    input: AgentTaskExecutionPlanInput,
    expectedRevision: number | undefined,
    options: AgentTaskExecutionPlanWriteOptions,
  ): Promise<AgentTaskExecutionPlan>
  /** Re-enabling preserves the cursor; a consumed once plan cannot run again.
   * A revision change settles undispatched reservations, never launched runs.
   * A list toggle requires a pending occurrence because claims advance the
   * cursor without changing the plan revision. */
  setEnabled(
    id: string,
    expectedRevision: number,
    enabled: boolean,
    options: AgentTaskExecutionPlanWriteOptions & { readonly requireNextDueAt?: true },
  ): Promise<AgentTaskExecutionPlan>
  /** Remove future intent only when every occurrence has settled. Run and
   * claim history remain; the retired ID cannot create another plan. */
  remove(id: string, expectedRevision: number, options: AgentTaskExecutionPlanWriteOptions): Promise<void>
}

export class AgentTaskExecutionPlanConflictError extends Error {
  constructor() { super('The scheduled task plan has changed.'); this.name = 'AgentTaskExecutionPlanConflictError' }
}

/** A durable removal receipt, never inferred from a missing or edited plan. */
export class AgentTaskExecutionPlanRetiredError extends AgentTaskExecutionPlanConflictError {
  constructor() { super(); this.message = 'The scheduled task plan was removed.'; this.name = 'AgentTaskExecutionPlanRetiredError' }
}

export class AgentTaskExecutionPlansFullError extends Error {
  constructor() { super('The scheduled task plan limit has been reached.'); this.name = 'AgentTaskExecutionPlansFullError' }
}

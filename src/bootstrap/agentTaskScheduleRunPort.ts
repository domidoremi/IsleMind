import { asAssistantRunId, throwIfAborted, type Clock } from '@/core'
import { agentDefinitionDigest, readSqliteAgentDefinition } from '@/modules/assistant-runtime'
import { conversationResourceScopeRevision, readSqliteConversationResourceSummary } from '@/modules/conversations'
import type { AgentTaskBindingFailure, AgentTaskDispatchBinding, AgentTaskExecutionPlansPort, AgentTaskPreparationFailure, AgentTaskSchedulerClaim, AgentTaskSchedulerRunsPort,
  SqliteAgentTaskScheduleStore } from '@/modules/tasks'
import type { SqliteExecutor } from '@/platform/storage'
import type { AgentTaskRuntime } from './agentTaskRuntime'

interface AgentTaskScheduleRunPortDependencies {
  readonly clock: Clock
  readonly plans: Pick<AgentTaskExecutionPlansPort, 'get'>
  readonly claims: Pick<SqliteAgentTaskScheduleStore, 'readOccurrence'>
  readonly tasks: Pick<AgentTaskRuntime, 'get' | 'start'>
  readonly isActive: () => boolean
  readonly isForeground: () => boolean
}

type LaunchIdentity = Pick<AgentTaskSchedulerClaim, 'id' | 'planId' | 'occurrenceId' | 'runId'>

class ScheduledOccurrenceNotDueError extends Error {}
class ScheduledPlanUnavailableError extends Error {}

/** Both repositories were opened by preparation. Never queue another database
 * operation from inside the dispatch transaction on this same file. */
export async function checkAgentTaskDispatchBinding(transaction: SqliteExecutor, binding: AgentTaskDispatchBinding,
  signal?: AbortSignal): Promise<AgentTaskBindingFailure | undefined> {
  const definition = await readSqliteAgentDefinition(transaction, binding.agentId)
  throwIfAborted(signal)
  if (!definition || agentDefinitionDigest(definition) !== binding.agentDefinitionDigest) return 'agent-unavailable'
  const source = await readSqliteConversationResourceSummary(transaction, binding.conversationId, signal)
  if (!source) return 'conversation-unavailable'
  if (conversationResourceScopeRevision(source) !== binding.resourceRevision) return 'conversation-scope-changed'
}

/** Connects durable claims to the application's existing task preparation and
 * Harness. It owns no run state, cancellation, resume or approval authority. */
export function createAgentTaskScheduleRunPort(dependencies: AgentTaskScheduleRunPortDependencies): AgentTaskSchedulerRunsPort {
  function assertForeground(signal?: AbortSignal) {
    throwIfAborted(signal)
    if (!dependencies.isActive() || !dependencies.isForeground()) throw new Error('Scheduled task preparation requires foreground ownership')
  }

  async function readBinding(input: LaunchIdentity, state: 'claimed' | 'dispatching', signal?: AbortSignal) {
    assertForeground(signal)
    const recorded = await dependencies.claims.readOccurrence(input.id)
    assertForeground(signal)
    if (!recorded || recorded.claim.id !== input.id || recorded.claim.planId !== input.planId
      || recorded.claim.occurrenceId !== input.occurrenceId || recorded.claim.runId !== input.runId
      || recorded.claim.state !== state) {
      throw new Error('The scheduled dispatch identity is no longer current')
    }
    const plan = await dependencies.plans.get(input.planId, signal)
    assertForeground(signal)
    if (!plan || !plan.enabled || plan.revision !== recorded.occurrence.planRevision) {
      throw new ScheduledPlanUnavailableError('The scheduled execution plan is no longer enabled or current')
    }
    // Both binding reads finish after asynchronous work. The plan cursor has
    // already advanced, so use the original occurrence for the final time fence.
    if (dependencies.clock.now() < recorded.occurrence.dueAt) throw new ScheduledOccurrenceNotDueError()
    return { recorded, plan }
  }

  return {
    async read(runId, { signal }) {
      throwIfAborted(signal)
      // get is the public Harness lookup backed by its owning persistence. Only
      // a successful absent-row read is absence; errors are never suppressed.
      const run = await dependencies.tasks.get(runId)
      throwIfAborted(signal)
      return run ? { runId: run.id, status: run.status } : null
    },
    dispatchAfterPreparation: true,
    async launch(input, { signal, beginDispatch }) {
      let admissionStarted = false
      let rejection: AgentTaskPreparationFailure | undefined
      const state = beginDispatch ? 'claimed' : 'dispatching'
      try {
        const captured = await readBinding(input, state, signal)
        const run = await dependencies.tasks.start({ conversationId: captured.plan.conversationId,
          agentId: captured.plan.agentId, text: captured.plan.text }, {
          runId: asAssistantRunId(input.runId), agentRevision: captured.plan.agentRevision,
          agentDefinitionDigest: captured.plan.agentDefinitionDigest,
          analysisOnly: captured.plan.analysisOnly, signal,
          checksDispatchBinding: beginDispatch ? true : undefined,
          onAdmissionStarted() { admissionStarted = true },
          onPreparationRejected(reason) { rejection = reason ?? 'preparation-failed' },
          async assertCurrent(binding) {
            const current = await readBinding(input, state, signal)
            if (current.recorded.claim.revision !== captured.recorded.claim.revision
              || current.plan.revision !== captured.plan.revision) {
              throw new Error('The scheduled preparation binding has changed')
            }
            // A suspended or killed preparation is still safe to reclaim. Only
            // cross the durable barrier at the final pre-Harness check.
            if (beginDispatch && !await beginDispatch(binding)) throw new ScheduledOccurrenceNotDueError()
            assertForeground(signal)
            if (dependencies.clock.now() < current.recorded.occurrence.dueAt) throw new ScheduledOccurrenceNotDueError()
          },
        })
        // Public start returns durable admission, not final success. Preserve the
        // returned identity so the coordinator can detect a mismatched run.
        return { runId: run.id }
      } catch (error) {
        // A successful lookup proved the saved binding unusable. Preserve this
        // receipt even if the app backgrounded before the rejection reached us.
        if (!admissionStarted && rejection && rejection !== 'preparation-failed') {
          return { runId: input.runId, kind: 'preparation-failed', reason: rejection }
        }
        // Only this invocation's observed boundary can prove preparation was
        // interrupted before Harness. A lost reply after it remains uncertain.
        // Yield a revoked, still-claimed occurrence for the store to retire
        // against the current plan. A failed binding read proves no revocation.
        if (!admissionStarted && (error instanceof ScheduledOccurrenceNotDueError
          || (beginDispatch && error instanceof ScheduledPlanUnavailableError)
          || signal?.aborted || !dependencies.isActive() || !dependencies.isForeground())) {
          return { runId: input.runId, kind: 'not-started' }
        }
        // After invocation only an explicit rejection before creation proves
        // non-admission. Never turn it into a requeue, even on backgrounding.
        if (!admissionStarted || rejection === 'preparation-failed') return { runId: input.runId, kind: 'preparation-failed' }
        throw error
      }
    },
  }
}

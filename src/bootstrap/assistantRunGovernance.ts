import { createSqliteRunBudgetStore, createRunBudgetDeadlines, projectRunSnapshot, RunBudgetAdmissionError,
  type AssistantRun, type AssistantRunGovernance, type RunAttemptTokenBound } from '@/modules/assistant-runtime'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'
import { assertExecutionResourcesAvailable, executionResources, executionSqliteMaintenance, SqliteMaintenanceAdmissionError } from './executionResources'
import { assistantExecutionHost } from './assistantExecutionHostRuntime'
import { JsonTextBudgetError, type AssistantRunId } from '@/core'
import { ExecutionResourceError } from '@/modules/tasks'
import { ProviderContextCapacityError, ProviderExecutionTargetObserverError, ProviderResponseLimitError, type ProviderExecutionTarget } from '@/modules/providers'

let pauseBudgetRun: ((id: AssistantRunId) => Promise<unknown>) | undefined
export function bindBudgetDeadlinePause(handler: NonNullable<typeof pauseBudgetRun>) { pauseBudgetRun = handler }
const deadlines = createRunBudgetDeadlines({ now: Date.now, exhausted: (id) => pauseBudgetRun?.(id as AssistantRunId) })

export const assistantRunBudgetStore = createSqliteRunBudgetStore(createExpoSqliteDatabaseProvider())

function providerAttemptReservation(run: AssistantRun, target: ProviderExecutionTarget) {
  assertExecutionResourcesAvailable()
  assistantExecutionHost.assertAdmission(run.rootRunId ?? run.id)
  if (!target.tokenEstimate) throw new RunBudgetAdmissionError('estimate_unavailable')
  return { attemptId: target.attemptId, runId: run.id,
    inputEstimate: target.tokenEstimate.inputTokens, outputReservation: target.tokenEstimate.outputTokens }
}

export async function reserveContextSummaryAttempt(run: AssistantRun, target: ProviderExecutionTarget, main: RunAttemptTokenBound): Promise<boolean> {
  try {
    await assistantRunBudgetStore.reserveWithMainHold(run.id, providerAttemptReservation(run, target), main, Date.now())
    return true
  } catch (error) {
    if (error instanceof RunBudgetAdmissionError) return false
    throw error
  }
}

export const assistantRunGovernance: AssistantRunGovernance = {
  executionStarted: (scope) => assistantExecutionHost.executionStarted(scope),
  reserveText: (bytes) => executionResources.reserveText(bytes),
  reserveStopText: (bytes) => executionResources.reserveStopText(bytes),
  async recoverInterrupted(isActiveRoot) {
    const recovered = await assistantRunBudgetStore.recoverActiveTime(isActiveRoot)
    for (const rootRunId of recovered) if (!isActiveRoot(rootRunId)) deadlines.clear(rootRunId)
  },
  assertCreationAdmission: assertExecutionResourcesAvailable,
  async created(run) {
    if (run.parentRunId) await assistantRunBudgetStore.attach(run.rootRunId!, run.id)
    else await assistantRunBudgetStore.create(run.rootRunId ?? run.id, run.agentDefinition?.budget)
  },
  async lifecycle(run) {
    if (!run.parentRunId) await assistantExecutionHost.persisted(projectRunSnapshot(run))
    const rootRunId = run.rootRunId ?? run.id
    const stopped = run.status !== 'running' && run.status !== 'queued'
    try {
      // Historical runs have no new-format budget and cannot acquire new dispatch rights.
      if (!await assistantRunBudgetStore.get(rootRunId)) return
      await assistantRunBudgetStore.setActive(rootRunId, run.status === 'running', Date.now(), run.id)
      const budget = await assistantRunBudgetStore.get(rootRunId)
      if (budget) deadlines.update(budget, budget.activeSince !== undefined)
    } catch (error) {
      // The journal committed, but Harness won't project this wait/terminal
      // transition and releasing a stopped scope no longer signals a gap.
      if (stopped && !run.parentRunId && run.agentDefinition) assistantExecutionHost.requestAgentStatusCheck(run.id, 'projection-missed')
      throw error
    }
    if (stopped) {
      // The durable wait/terminal barrier never waits for WAL disk maintenance.
      void executionSqliteMaintenance.request()
    }
  },
  async beforeAttempt(run, target, contextSummaryAttemptId) {
    const attempt = providerAttemptReservation(run, target)
    if (contextSummaryAttemptId !== undefined) {
      await assistantRunBudgetStore.redeemMainHold(run.id, contextSummaryAttemptId, attempt, Date.now())
    } else {
      await assistantRunBudgetStore.reserve(run.rootRunId ?? run.id, attempt, Date.now())
    }
  },
  admissionPauseReason(error) {
    for (let depth = 0; depth < 4 && error instanceof ProviderExecutionTargetObserverError; depth++) error = error.cause
    if (error instanceof RunBudgetAdmissionError) return error.reason === 'price_unknown' ? 'price_unknown' : 'budget_exhausted'
    if (error instanceof ExecutionResourceError) return 'memory_pressure'
    if (error instanceof JsonTextBudgetError) return 'memory_pressure'
    if (error instanceof ProviderResponseLimitError) return 'memory_pressure'
    if (error instanceof ProviderContextCapacityError) return 'context_capacity'
    if (error instanceof SqliteMaintenanceAdmissionError) return 'storage_pressure'
    return undefined
  },
}

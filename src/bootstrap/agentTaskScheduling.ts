import * as Crypto from 'expo-crypto'
import { systemClock, type Clock, type ExecutionTimer, type IdGenerator } from '@/core'
import type { AssistantRunProjectionEvent, RunJournalEventType } from '@/modules/assistant-runtime'
import {
  createAgentTaskScheduleDriver, createAgentTaskScheduler,
  createSqliteAgentTaskExecutionPlanRepository, createSqliteAgentTaskScheduleDataReset,
  createSqliteAgentTaskScheduleStore,
  type AgentTaskExecutionPlansPort,
} from '@/modules/tasks'
import { createExpoSqliteDatabaseProvider, type SqliteDatabaseProvider } from '@/platform/storage'
import { agentTaskRuntime, type AgentTaskRuntime } from './agentTaskRuntime'
import { createAgentTaskScheduleLifecycle } from './agentTaskScheduleLifecycle'
import { createAgentTaskScheduleRunPort } from './agentTaskScheduleRunPort'
import { reportAgentTaskScheduleFailure } from './agentTaskScheduleFeedback'

interface AgentTaskSchedulingDependencies {
  readonly provider: SqliteDatabaseProvider
  readonly tasks: Pick<AgentTaskRuntime, 'get' | 'start' | 'subscribe'>
  readonly clock: Clock
  readonly ids: IdGenerator
  readonly onError: (error: unknown) => void
  readonly leaseMs?: number
  readonly setTimer?: (callback: () => void, delayMs: number) => ExecutionTimer
}

const lifecycleEvents = new Set<RunJournalEventType>([
  'run.created', 'run.started', 'run.paused', 'run.resumed',
  'run.awaiting-confirmation', 'run.confirmation-resolved', 'run.cancellation-requested',
  'run.succeeded', 'run.failed', 'run.cancelled',
])

/** One application owner connects explicit plans to the public task launcher.
 * It creates neither another Harness nor native/background execution authority. */
export function createAgentTaskScheduling(dependencies: AgentTaskSchedulingDependencies) {
  const repository = createSqliteAgentTaskExecutionPlanRepository(dependencies.provider)
  const reset = createSqliteAgentTaskScheduleDataReset(dependencies.provider)
  const lifecycle = createAgentTaskScheduleLifecycle({
    onError: dependencies.onError,
    async createDriver(state) {
      const claims = createSqliteAgentTaskScheduleStore(dependencies.provider, await repository.schedulePlans(), {
        ownerId: dependencies.ids.next('schedule-owner'),
        leaseMs: dependencies.leaseMs ?? 60_000, ids: dependencies.ids,
      })
      const runs = createAgentTaskScheduleRunPort({ plans: repository, claims, tasks: dependencies.tasks, ...state })
      const scheduler = createAgentTaskScheduler({ clock: dependencies.clock, claims, runs, ...state })
      return createAgentTaskScheduleDriver({ clock: dependencies.clock, scheduler, wakeups: claims,
        onError: dependencies.onError, setTimer: dependencies.setTimer })
    },
  })
  let unsubscribe: (() => void) | undefined

  function refreshAfterCommit() {
    // A committed edit must not appear to fail merely because its subsequent
    // scheduling observation failed. Report that separate failure locally.
    void lifecycle.refresh().catch(dependencies.onError)
  }
  const plans: AgentTaskExecutionPlansPort = {
    get: repository.get,
    list: repository.list,
    save: (...args) => lifecycle.trackMutation(async () => {
      const saved = await repository.save(...args)
      refreshAfterCommit()
      return saved
    }),
    setEnabled: (...args) => lifecycle.trackMutation(async () => {
      const saved = await repository.setEnabled(...args)
      refreshAfterCommit()
      return saved
    }),
  }

  function observeRun({ run, journalEntry }: AssistantRunProjectionEvent) {
    if (!run.agentDefinition || run.parentRunId || !lifecycleEvents.has(journalEntry.type)
      || !lifecycle.isActive() || !lifecycle.isForeground()) return
    void lifecycle.refresh().catch(dependencies.onError)
  }

  return {
    plans,
    start(foreground: boolean) {
      unsubscribe ??= dependencies.tasks.subscribe(observeRun)
      return lifecycle.start(foreground)
    },
    setForeground: lifecycle.setForeground,
    refresh: lifecycle.refresh,
    stop() {
      lifecycle.stop()
      unsubscribe?.()
      unsubscribe = undefined
    },
    withSuspended: lifecycle.withSuspended,
    /** Only call inside withSuspended covering every destructive participant.
     * This clears scheduling records, not admitted Harness invocations. */
    clearData: reset.clear,
  }
}

export type AgentTaskScheduling = ReturnType<typeof createAgentTaskScheduling>

export const agentTaskScheduling = createAgentTaskScheduling({
  provider: createExpoSqliteDatabaseProvider(), tasks: agentTaskRuntime,
  clock: systemClock, ids: { next: prefix => `${prefix}-${Crypto.randomUUID()}` },
  onError: reportAgentTaskScheduleFailure,
})

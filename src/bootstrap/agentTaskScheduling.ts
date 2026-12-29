import * as Crypto from 'expo-crypto'
import { systemClock, type Clock, type ExecutionTimer, type IdGenerator } from '@/core'
import type { AssistantRunProjectionEvent, RunJournalEventType } from '@/modules/assistant-runtime'
import {
  createAgentTaskScheduleDriver, createAgentTaskScheduler,
  createSqliteAgentTaskExecutionPlanRepository, createSqliteAgentTaskScheduleDataReset,
  createSqliteAgentTaskScheduleStore, isTerminalScheduleClaim,
  type AgentTaskExecutionPlanInput, type AgentTaskExecutionPlansPort,
  type AgentTaskScheduleReadPort, type AgentTaskSchedulerClaim, type SqliteAgentTaskScheduleStore,
} from '@/modules/tasks'
import { createExpoSqliteDatabaseProvider, type SqliteDatabaseProvider } from '@/platform/storage'
import { agentHarnessNewRunsEnabled } from '@/platform/native/agentHarnessAdmission'
import { agentTaskRuntime, type AgentTaskRuntime } from './agentTaskRuntime'
import { createAgentTaskScheduleLifecycle } from './agentTaskScheduleLifecycle'
import { checkAgentTaskDispatchBinding, createAgentTaskScheduleRunPort } from './agentTaskScheduleRunPort'
import { reportAgentTaskScheduleFailure } from './agentTaskScheduleFeedback'
import { getAgentTaskScheduleImportRetry } from './agentTaskScheduleImportRecovery'
import { assistantExecutionHost } from './assistantExecutionHostRuntime'

interface AgentTaskSchedulingDependencies {
  readonly provider: SqliteDatabaseProvider
  readonly tasks: Pick<AgentTaskRuntime, 'get' | 'start' | 'subscribe' | 'listRunControlStates'>
  readonly executionHost?: Pick<typeof assistantExecutionHost, 'hasUnconfirmedExecution' | 'subscribeAgentStatus'>
  readonly prepareManualStart?: () => void
  readonly getImportRetry?: typeof getAgentTaskScheduleImportRetry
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
  const newRunsEnabled = agentHarnessNewRunsEnabled()
  const repository = createSqliteAgentTaskExecutionPlanRepository(dependencies.provider, refreshPlans)
  const reset = createSqliteAgentTaskScheduleDataReset(dependencies.provider)
  type Listener = () => void | Promise<void>
  const listeners = new Map<Listener, Listener | undefined>()
  let claimsPromise: Promise<SqliteAgentTaskScheduleStore> | undefined
  function claims() {
    return claimsPromise ??= repository.schedulePlans().then(schedulePlans =>
      createSqliteAgentTaskScheduleStore(dependencies.provider, schedulePlans, {
        ownerId: dependencies.ids.next('schedule-owner'), leaseMs: dependencies.leaseMs,
        clock: dependencies.clock, ids: dependencies.ids, newRunsEnabled, checkDispatchBinding: checkAgentTaskDispatchBinding,
      }),
    ).catch(error => { claimsPromise = undefined; throw error })
  }
  function notify(callbacks: Iterable<Listener | undefined>) {
    for (const listener of callbacks) if (listener) void Promise.resolve().then(listener).catch(dependencies.onError)
  }
  function publish() { notify(listeners.keys()) }
  function report(error: unknown) {
    dependencies.onError(error)
    publish()
  }
  const lifecycle = createAgentTaskScheduleLifecycle({
    onError: report,
    async createDriver(state) {
      const store = await claims()
      const runs = createAgentTaskScheduleRunPort({ clock: dependencies.clock, plans: repository, claims: store, tasks: dependencies.tasks, ...state })
      const scheduler = createAgentTaskScheduler({ clock: dependencies.clock, claims: store, runs, ...state,
        onReconciledBeforeDispatch: publish })
      return createAgentTaskScheduleDriver({ clock: dependencies.clock, scheduler, wakeups: store,
        onError: report, onTick: publish, setTimer: dependencies.setTimer })
    },
  })
  let unsubscribe: (() => void) | undefined
  let retryStart: (() => Promise<void>) | undefined

  function refreshPlans() {
    // The driver checks durable state independently of the command's receipt.
    publish()
    lifecycle.notifyChange()
  }
  const plans: AgentTaskExecutionPlansPort = {
    get: repository.get,
    // The first UI read can initialize the schema. Reset must drain that
    // physical work before clearing records, just like a plan command.
    list: input => lifecycle.trackMutation(() => repository.list(input)),
    listAll: input => lifecycle.trackMutation(() => repository.listAll(input)),
    save: (...args) => lifecycle.trackMutation(() => repository.save(...args)),
    setEnabled: (...args) => lifecycle.trackMutation(() => repository.setEnabled(...args)),
    remove: (...args) => lifecycle.trackMutation(() => repository.remove(...args)),
  }

  function observeRun({ run, journalEntry }: AssistantRunProjectionEvent) {
    if (!run.agentDefinition || run.parentRunId || !lifecycleEvents.has(journalEntry.type)) return
    lifecycle.notifyChange()
  }

  const listLatestOccurrences: AgentTaskScheduleReadPort['listLatestOccurrences'] = input =>
    input.planIds.length === 0 ? Promise.resolve([]) : lifecycle.trackMutation(async () => {
      // A first read may initialize the schema; reset must wait for that physical
      // work too. Inspection never starts the driver or acquires a dispatch lease.
      const rows = await (await claims()).listLatestOccurrences(input)
      const admittedIds = rows.flatMap(({ claim }) =>
        claim.state === 'accepted' || claim.state === 'running' || claim.state === 'paused' || claim.state === 'awaiting-confirmation'
          ? [claim.runId] : [])
      const controls = admittedIds.length ? await dependencies.tasks.listRunControlStates(admittedIds, input.signal) : []
      const byRun = new Map<string, typeof controls[number]>(controls.map(run => [run.id, run]))
      return rows.map(row => {
        const { id, state, runId } = row.claim
        if (isTerminalScheduleClaim(state)) return row
        const observed = !row.observationPending && lifecycle.isRecoveryPending(id)
          ? { ...row, observationPending: true as const } : row
        const run = byRun.get(runId)
        if (run && run.status !== 'queued' && isTerminalScheduleClaim(run.status)) return observed
        if (run?.cancellationRequestedAt !== undefined) return { ...observed, cancellationPending: true as const }
        // An admission reply alone does not prove a queued run. If the first
        // write lost its reply, the host may have no snapshot to consult.
        const status = run?.status ?? (state === 'running' && !observed.observationPending ? state : undefined)
        return (state === 'running' || state === 'accepted') && dependencies.executionHost?.hasUnconfirmedExecution(runId, status)
          ? { ...observed, executionUnconfirmed: true as const } : observed
      })
    })

  return {
    plans,
    newRunsEnabled,
    newPlanId: () => dependencies.ids.next('plan'),
    /** Manual task preparation shares the reset admission barrier. This waits
     * only for the public launch reply, never an accepted Harness's completion. */
    startTask(input: Parameters<AgentTaskRuntime['start']>[0]) {
      return lifecycle.trackMutation(() => {
        // Only an explicit foreground action can retry after memory pressure.
        // The background preference does not describe the Activity's visibility.
        dependencies.prepareManualStart?.()
        return dependencies.tasks.start(input)
      })
    },
    create(input: Omit<AgentTaskExecutionPlanInput, 'enabled'>) {
      return lifecycle.trackMutation(() => repository.createOnce({ ...input, enabled: true }, { now: dependencies.clock.now() }))
    },
    findCreated(input: Omit<AgentTaskExecutionPlanInput, 'enabled'>) {
      return lifecycle.trackMutation(() => repository.findCreated({ ...input, enabled: true }))
    },
    setEnabled(id: string, revision: number, enabled: boolean) {
      return plans.setEnabled(id, revision, enabled, { now: dependencies.clock.now(), requireNextDueAt: true })
    },
    remove(id: string, revision: number) {
      return plans.remove(id, revision, { now: dependencies.clock.now() })
    },
    withdrawClaimedOnce(expected: AgentTaskSchedulerClaim) {
      return lifecycle.trackMutation(async () => {
        const store = await claims()
        try { return await store.withdrawClaimedOnce(expected, { now: dependencies.clock.now() }) }
        // A lost receipt needs a fresh read, not another withdrawal or launch.
        finally { publish() }
      })
    },
    list: plans.list,
    listAll: plans.listAll,
    observationRecovery: {
      // Rows remain readable after a partial reset, but the fenced driver
      // cannot reconcile them. A page refresh must not lift that fence.
      needed: () => lifecycle.hasFailedReset() || lifecycle.shouldRetryStart() || lifecycle.hasFailedObservation()
        || !!dependencies.getImportRetry?.(),
      async retry(review: readonly AgentTaskSchedulerClaim[] = [], signal?: AbortSignal) {
        // Only an explicit refresh asks the root to retry. Reads, edits and
        // owners without a mounted root cannot arm the driver.
        if (signal?.aborted) return
        const retryImport = dependencies.getImportRetry?.()
        if (retryImport) return retryImport()
        if (lifecycle.shouldRetryStart()) return retryStart?.()
        if (!lifecycle.hasFailedObservation()) {
          // Missing runs have no polling deadline. Recheck only a still-uncertain
          // visible occurrence; a stale page must not wake an unrelated driver.
          if (!review.length || !lifecycle.getSettledForegroundPhase()) return
          const visible = new Map(review.map(claim => [claim.planId, claim]))
          const rows = await listLatestOccurrences({ planIds: [...visible.keys()], order: 'plan-revision', signal })
          if (signal?.aborted || !lifecycle.getSettledForegroundPhase()) return
          const stillUncertain = rows.some(({ claim, observationPending, executionUnconfirmed }) => {
            const expected = visible.get(claim.planId)
            return expected?.id === claim.id && expected.runId === claim.runId && !observationPending
              && (claim.state === 'needs-review' || executionUnconfirmed)
          })
          if (!stillUncertain) return
        }
        try { await lifecycle.refresh() }
        catch (error) { report(error); throw error }
      },
    },
    listLatestOccurrences,
    subscribe(listener: Listener, onRecoveryStart?: Listener) {
      listeners.set(listener, onRecoveryStart)
      return () => { listeners.delete(listener) }
    },
    async start(foreground: boolean, onRetryStart?: () => Promise<void>) {
      retryStart = onRetryStart
      // The application host sees both committed statuses and unconfirmed
      // stops. Use one signal per owner; only a durable read can settle a run.
      // A missed Harness projection follows a durable host notification.
      // Only the UI needs to catch up; do not wake the driver twice.
      unsubscribe ??= dependencies.executionHost?.subscribeAgentStatus((_id, reason) => {
        if (reason !== 'projection-missed') lifecycle.notifyChange()
      })
        ?? dependencies.tasks.subscribe(observeRun)
      try { await lifecycle.start(foreground) }
      catch (error) {
        if (lifecycle.shouldRetryStart()) publish()
        throw error // The root reports the startup failure once.
      }
    },
    shouldRetryStart: lifecycle.shouldRetryStart,
    hasFailedReset: lifecycle.hasFailedReset,
    getSettledForegroundPhase: lifecycle.getSettledForegroundPhase,
    async setForeground(value: boolean) {
      // A focused page may still show a pre-background observation. Invalidate
      // its cache without asking ordinary subscribers to read ahead of SQLite.
      if (value && lifecycle.isActive() && !lifecycle.isForeground()) notify(listeners.values())
      try { await lifecycle.setForeground(value) }
      catch (error) {
        // The root reports the error. A still-focused list also needs to know
        // that returning to foreground failed to refresh its observations.
        if (lifecycle.hasFailedObservation()) publish()
        throw error
      }
    },
    refresh: lifecycle.refresh,
    stop() {
      retryStart = undefined
      lifecycle.stop()
      unsubscribe?.()
      unsubscribe = undefined
    },
    async withSuspended<Value>(work: () => Promise<Value>): Promise<Value> {
      const alreadyFenced = lifecycle.hasFailedReset()
      let entered = false
      try {
        return await lifecycle.withSuspended(() => {
          entered = true
          return work()
        })
      } finally {
        // A failed drain can fence observations before work starts. A rejected
        // nested scope must not publish while the outer scope still blocks reads.
        if (entered || (!alreadyFenced && lifecycle.hasFailedReset())) publish()
      }
    },
    /** Only call inside withSuspended covering every destructive participant.
     * This clears scheduling records, not admitted Harness invocations. */
    clearData: reset.clear,
  }
}

export type AgentTaskScheduling = ReturnType<typeof createAgentTaskScheduling>

export const agentTaskScheduling = createAgentTaskScheduling({
  provider: createExpoSqliteDatabaseProvider(), tasks: agentTaskRuntime, executionHost: assistantExecutionHost,
  prepareManualStart: () => assistantExecutionHost.prepareUserResume(),
  getImportRetry: getAgentTaskScheduleImportRetry,
  clock: systemClock, ids: { next: prefix => `${prefix}-${Crypto.randomUUID()}` },
  onError: reportAgentTaskScheduleFailure,
})

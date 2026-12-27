import { setExecutionTimeout, type Clock, type ExecutionTimer } from '@/core'
import { MAX_AGENT_TASK_EXECUTION_PLANS } from './agentTaskExecutionPlans'
import type { AgentTaskScheduler, AgentTaskSchedulerOperationOptions, AgentTaskSchedulerTickResult } from './agentTaskScheduler'

export interface AgentTaskScheduleWakeupPort {
  /** A bounded cohort includes leased claims: a peer may release them later. */
  readRecoveryClaimIds(options: AgentTaskSchedulerOperationOptions): Promise<readonly string[]>
  /** Observation only: admitted plan due times and leases needing reconciliation.
   * Unowned paused, approval-waiting and unknown runs have no polling deadline. */
  readNextWakeAt(options: AgentTaskScheduleWakeupOptions): Promise<number | null>
}

export interface AgentTaskScheduleWakeupOptions extends AgentTaskSchedulerOperationOptions {
  /** Only this as-yet unobserved cohort may request one-off recovery of an
   * unowned paused/unknown claim. Already observed claims never cause polling. */
  readonly recoveryClaimIds?: readonly string[]
}

export interface AgentTaskScheduleDriverDependencies {
  readonly clock: Clock
  readonly scheduler: AgentTaskScheduler
  readonly wakeups: AgentTaskScheduleWakeupPort
  /** Failures from timers and durable change events reach the existing feedback. */
  readonly onError: (error: unknown) => void
  /** Disposable feedback after a current, durable coordinator observation. */
  readonly onTick?: (result: AgentTaskSchedulerTickResult) => void
  readonly setTimer?: (callback: () => void, delayMs: number) => ExecutionTimer
}

export interface AgentTaskScheduleDriverSnapshot {
  readonly phase: 'inactive' | 'background' | 'ticking' | 'scheduled' | 'idle' | 'failed'
  readonly nextWakeAt: number | null
  readonly lastTick?: AgentTaskSchedulerTickResult
  readonly error?: unknown
}

export interface AgentTaskScheduleDriver {
  start(foreground: boolean): Promise<void>
  setForeground(foreground: boolean): Promise<void>
  /** Explicit callers wait for the shared worker and observe rejection. */
  refresh(): Promise<void>
  /** A committed edit or durable run event requests reconciliation without
   * taking over error reporting from an existing worker. */
  notifyChange(): void
  stop(): void
  /** Stop admission and wait for the current physical worker before clearing
   * owned scheduling data. Callers serialize a replacement start with reset;
   * this does not cancel any admitted Harness run. */
  stopAndWait(): Promise<void>
  /** Read-only hint for unsettled claims, including those beyond this tick's batch. */
  isRecoveryPending(claimId: string): boolean
  getSnapshot(): AgentTaskScheduleDriverSnapshot
}

// Deadlines use wall time but JS and native timers wait for a relative delay.
// Recheck distant deadlines at the plan editor's minute granularity while active.
const clockCheckIntervalMs = 60_000
interface DriverWorkerContext { readonly generation: number; failureGeneration?: number }
interface DriverWorker { readonly context: DriverWorkerContext; readonly promise: Promise<void> }

/** One foreground deadline and one coordinator tick. Returning to foreground
 * reconciles persisted state first; no native wakeup or background authority is
 * inferred. The existing coordinator and Harness remain the only run owners. */
export function createAgentTaskScheduleDriver(dependencies: AgentTaskScheduleDriverDependencies): AgentTaskScheduleDriver {
  const setTimer = dependencies.setTimer ?? setExecutionTimeout
  let started = false
  let foreground = false
  let generation = 0
  let requested = false
  let recoveryRequested = false
  let readingRecovery = false
  let recoveryClaims = new Set<string>()
  let pending: DriverWorker | undefined
  let inFlight: AbortController | undefined
  let lastTick: AgentTaskSchedulerTickResult | undefined
  let failure: { readonly error: unknown; readonly generation: number } | undefined
  let scheduled: { readonly dueAt: number; handle?: ExecutionTimer } | undefined

  function now(): number {
    const value = dependencies.clock.now()
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid scheduled task clock.')
    return value
  }
  function clearDeadline() {
    const previous = scheduled
    scheduled = undefined
    previous?.handle?.cancel()
  }
  function current(epoch: number, controller: AbortController) {
    return currentLifecycle(epoch) && !controller.signal.aborted
  }
  function currentLifecycle(epoch: number) {
    return started && foreground && epoch === generation
  }
  function reportError(epoch: number, error: unknown) {
    if (currentLifecycle(epoch)) dependencies.onError(error)
  }
  function arm(dueAt: number | null, epoch: number, readAt = 0): void {
    clearDeadline()
    if (dueAt === null) return
    if (!Number.isSafeInteger(dueAt) || dueAt < 0) throw new TypeError('Invalid scheduled task wakeup.')
    const request: NonNullable<typeof scheduled> = { dueAt }
    // A rollback during the read must not stretch a short lease into a long
    // clock-only wait. The coordinator still checks the real due time on wake.
    const remaining = Math.max(0, dueAt - Math.max(now(), readAt))
    const clockCheck = remaining > clockCheckIntervalMs
    const wake = () => {
      if (scheduled !== request || !currentLifecycle(epoch)) return
      clearDeadline()
      if (clockCheck) {
        // Re-arm the same logical deadline without querying SQLite, reading
        // paused runs or publishing a tick until the deadline is reached.
        try {
          if (now() < dueAt) return arm(dueAt, epoch)
        } catch (error) {
          failure = { error, generation: epoch }
          reportError(epoch, error)
          return
        }
      }
      requestWork('timer')
    }
    scheduled = request
    try {
      // A mirror can fire during registration. Never re-arm recursively on its stack.
      const handle = clockCheck ? setTimer(() => queueMicrotask(wake), clockCheckIntervalMs) : setTimer(wake, remaining)
      if (scheduled === request) request.handle = handle
      else handle.cancel() // A platform mirror may have fired during registration.
    } catch (error) {
      if (scheduled === request) scheduled = undefined
      throw error
    }
  }

  async function process(context: DriverWorkerContext) {
    while (started && foreground && requested) {
      requested = false
      const epoch = generation
      const controller = new AbortController()
      inFlight = controller
      try {
        if (recoveryRequested) {
          recoveryRequested = false
          // A change during the read must still queue a fresh cohort. Until
          // this one arrives, no unsettled result is known to be current.
          readingRecovery = true
          const ids = await dependencies.wakeups.readRecoveryClaimIds({ now: now(), signal: controller.signal })
          if (!current(epoch, controller)) continue
          if (!Array.isArray(ids) || ids.length > MAX_AGENT_TASK_EXECUTION_PLANS
            || ids.some(id => typeof id !== 'string' || !id.length || id.length > 512)) {
            throw new TypeError('Invalid scheduled task recovery cohort.')
          }
          recoveryClaims = new Set(ids)
          readingRecovery = false
        }
        const result = await dependencies.scheduler.tick({ signal: controller.signal })
        if (!current(epoch, controller)) continue
        lastTick = result
        failure = undefined
        for (const id of result.reconciledClaimIds) recoveryClaims.delete(id)
        if (result.kind === 'processed') dependencies.onTick?.(result)
        if (!current(epoch, controller)) continue
        if (requested || result.kind !== 'processed') continue
        const readAt = now()
        const dueAt = await dependencies.wakeups.readNextWakeAt({ now: readAt, signal: controller.signal,
          recoveryClaimIds: [...recoveryClaims] })
        if (!current(epoch, controller) || requested) continue
        if (dueAt === null) recoveryClaims.clear() // Remaining identities are now terminal or absent.
        arm(dueAt, epoch, readAt)
      } catch (error) {
        if (!current(epoch, controller)) continue
        context.failureGeneration = epoch
        failure = { error, generation: epoch }
        throw error
      } finally {
        readingRecovery = false
        if (inFlight === controller) inFlight = undefined
      }
    }
  }

  function beginWork(feedback: 'caller' | 'driver'): void {
    const context: DriverWorkerContext = { generation }
    const promise = Promise.resolve().then(() => process(context)).finally(() => {
      if (pending?.context === context) pending = undefined
      // An event at the promise-settlement boundary belongs to the current
      // lifecycle, not the completed worker. Never lose that coalesced request.
      if (!pending && requested && started && foreground) beginWork('driver')
    })
    pending = { context, promise }
    // One automatic reporter per worker, not per event. Explicit starts and
    // foreground returns already have a caller responsible for their failure.
    if (feedback === 'driver') void promise.catch(error => reportError(context.generation, error))
  }

  function awaitLifecycle(worker: DriverWorker, epoch: number): Promise<void> {
    return worker.promise.catch(error => {
      // A replacement may wait on the old physical worker without inheriting
      // its rejected result. A failure actually observed in this epoch remains
      // an error, even if the worker originally started in an older lifecycle.
      if (currentLifecycle(epoch) && worker.context.failureGeneration === epoch) throw error
    }).then(() => {
      if (!currentLifecycle(epoch)) return
      if (pending && pending !== worker) return awaitLifecycle(pending, epoch)
      if (failure?.generation === epoch) throw failure.error
    })
  }

  function currentWork(): Promise<void> {
    if (!pending || !started || !foreground) return Promise.resolve()
    return pending.context.generation === generation ? pending.promise : awaitLifecycle(pending, generation)
  }

  function requestWork(source: 'timer' | 'change' | 'explicit'): void {
    clearDeadline()
    if (!started || !foreground) return
    requested = true
    if (source !== 'timer') recoveryRequested = true
    if (!pending) beginWork(source === 'explicit' ? 'caller' : 'driver')
  }

  function refresh(): Promise<void> {
    requestWork('explicit')
    return currentWork()
  }

  function setForeground(value: boolean): Promise<void> {
    if (value === foreground) return currentWork()
    foreground = value
    generation += 1
    clearDeadline()
    inFlight?.abort()
    requested = started && foreground
    if (!requested) return Promise.resolve()
    failure = undefined
    return refresh()
  }

  function stop() {
    started = false
    generation += 1
    requested = false
    recoveryRequested = false
    recoveryClaims.clear()
    clearDeadline()
    inFlight?.abort()
  }

  return {
    start(value) {
      if (started) return value === foreground ? currentWork() : setForeground(value)
      started = true
      foreground = value
      generation += 1
      failure = undefined
      lastTick = undefined
      return refresh()
    },
    setForeground,
    refresh,
    notifyChange: () => requestWork('change'),
    stop,
    stopAndWait() {
      const worker = pending
      stop()
      return worker?.promise ?? Promise.resolve()
    },
    isRecoveryPending(claimId) {
      return started && foreground && (recoveryRequested || readingRecovery || recoveryClaims.has(claimId))
    },
    getSnapshot() {
      return { phase: !started ? 'inactive' : !foreground ? 'background'
        : pending ? 'ticking' : failure ? 'failed' : scheduled ? 'scheduled' : 'idle',
      nextWakeAt: scheduled?.dueAt ?? null, lastTick, error: failure?.error }
    },
  }
}

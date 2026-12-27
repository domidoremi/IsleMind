import type { AgentTaskScheduleDriver } from '@/modules/tasks'

export interface AgentTaskScheduleLifecycleState {
  isActive(): boolean
  isForeground(): boolean
}

export interface AgentTaskScheduleLifecycleDependencies {
  createDriver(state: AgentTaskScheduleLifecycleState): Promise<AgentTaskScheduleDriver>
  onError(error: unknown): void
}

export interface AgentTaskScheduleLifecycle extends AgentTaskScheduleLifecycleState {
  /** The mounted root may retry a failed arm, never a stopped owner or failed reset. */
  shouldRetryStart(): boolean
  /** A late module load must not restore admission after a partial clear. */
  hasFailedReset(): boolean
  /** A foreground worker failed after startup. Inspection must not arm an owner. */
  hasFailedObservation(): boolean
  isRecoveryPending(claimId: string): boolean
  /** No observation until the current foreground tick and its wakeup read have settled. */
  getSettledForegroundPhase(): 'idle' | 'scheduled' | undefined
  start(foreground: boolean): Promise<void>
  setForeground(foreground: boolean): Promise<void>
  refresh(): Promise<void>
  notifyChange(): void
  stop(): void
  /** Overlapping/nested suspended work is rejected, not queued behind itself.
   * Call outside tracked mutation work: the scope must drain those promises. */
  withSuspended<Value>(work: () => Promise<Value>): Promise<Value>
  /** The returned promise must cover the mutation's physical settlement. */
  trackMutation<Value>(work: () => Promise<Value>): Promise<Value>
}

/** Owns application admission only. The existing driver and Harness retain
 * scheduling and accepted-run ownership; this gate adds neither timers nor run controls. */
export function createAgentTaskScheduleLifecycle(
  dependencies: AgentTaskScheduleLifecycleDependencies,
): AgentTaskScheduleLifecycle {
  let driver: AgentTaskScheduleDriver | undefined
  let initialization: Promise<AgentTaskScheduleDriver> | undefined
  let status: 'inactive' | 'active' | 'start-failed' = 'inactive'
  // Failed clears fence admission without discarding the mounted root's intent.
  // Only a successful retry or an explicit owner change can lift the fence.
  let resetFailed = false
  let foreground = false
  let generation = 0
  let visibilityGeneration = 0
  let suspended = false
  const mutations = new Set<Promise<unknown>>()

  const state: AgentTaskScheduleLifecycleState = {
    isActive: () => status === 'active' && !suspended && !resetFailed,
    isForeground: () => state.isActive() && foreground,
  }

  function current(owner: number): boolean {
    return owner === generation && state.isActive()
  }

  function getDriver(): Promise<AgentTaskScheduleDriver> {
    if (driver) return Promise.resolve(driver)
    if (initialization) return initialization
    let resolve!: (value: AgentTaskScheduleDriver) => void
    let reject!: (error: unknown) => void
    const pending = new Promise<AgentTaskScheduleDriver>((yes, no) => { resolve = yes; reject = no })
    // Register before calling the factory: even synchronous preparation belongs
    // to the physical initialization that a reset must drain.
    initialization = pending
    void pending.then(value => {
      driver = value
      if (initialization === pending) initialization = undefined
    }, () => {
      if (initialization === pending) initialization = undefined
    })
    try { void dependencies.createDriver(state).then(resolve, reject) }
    catch (error) { reject(error) }
    return pending
  }

  // The driver can reuse a physical worker across background/return. Only the
  // newest visibility request of this owner should report that worker's failure.
  async function observeVisibility(owner: number, work: () => Promise<void>): Promise<void> {
    const visibility = visibilityGeneration
    try { await work() }
    catch (error) {
      if (owner === generation && visibility !== visibilityGeneration) return
      throw error
    }
  }

  async function arm(owner: number): Promise<void> {
    if (!current(owner)) return
    try {
      const ready = await getDriver()
      if (!current(owner)) return
      await observeVisibility(owner, () => ready.start(foreground))
    } catch (error) {
      if (owner === generation) {
        status = 'start-failed'
        generation += 1
        driver?.stop()
      }
      throw error
    }
  }

  function report(error: unknown): void {
    try { dependencies.onError(error) }
    catch { /* Diagnostics cannot replace a completed reset's result. */ }
  }

  async function start(value: boolean): Promise<void> {
    status = 'active'
    resetFailed = false
    foreground = value
    const owner = ++generation
    if (suspended) return
    driver?.stop()
    await arm(owner)
  }

  function setForeground(value: boolean): Promise<void> {
    // A real return would normally make the mounted root retry start(). Keep
    // that intent behind the reset fence; only successful release may arm it.
    if (value && !foreground && status === 'start-failed' && (suspended || resetFailed)) status = 'active'
    if (value !== foreground) visibilityGeneration += 1
    foreground = value
    const ready = driver
    if (!state.isActive() || !ready) return Promise.resolve()
    return observeVisibility(generation, () => ready.setForeground(value))
  }

  function refresh(): Promise<void> {
    const ready = driver
    if (!state.isActive() || !ready) return Promise.resolve()
    return observeVisibility(generation, () => ready.refresh())
  }

  function notifyChange(): void {
    if (state.isForeground()) driver?.notifyChange()
  }

  function stop(): void {
    status = 'inactive'
    resetFailed = false
    generation += 1
    if (!suspended) driver?.stop()
  }

  function trackMutation<Value>(work: () => Promise<Value>): Promise<Value> {
    if (suspended) return Promise.reject(new Error('agent_task_schedule_mutation_suspended'))
    const pending = Promise.resolve().then(work)
    mutations.add(pending)
    void pending.then(() => { mutations.delete(pending) }, () => { mutations.delete(pending) })
    return pending
  }

  async function withSuspended<Value>(work: () => Promise<Value>): Promise<Value> {
    if (suspended) throw new Error('agent_task_schedule_suspension_in_progress')
    suspended = true
    const pendingInitialization = initialization
    const pendingMutations = [...mutations]
    const previouslyFailed = resetFailed
    let canResume = false
    try {
      const drainDriver = async () => {
        const ready = pendingInitialization ? await pendingInitialization : driver
        await ready?.stopAndWait()
      }
      // A failed initialization/tick still cannot release this scope ahead of
      // an admitted physical write. Mutation errors remain with their callers.
      const [drain] = await Promise.allSettled([
        drainDriver(),
        Promise.allSettled(pendingMutations),
      ])
      if (drain.status === 'rejected') throw drain.reason
      try {
        const value = await work()
        canResume = true
        return value
      } catch (error) {
        // A rejected preflight leaves existing schedules intact, but cannot
        // repair an earlier partial reset. Drain failures always stay fenced.
        const { PortableDataResetPreparationError } = require('@/modules/data-management') as typeof import('@/modules/data-management')
        canResume = !previouslyFailed && error instanceof PortableDataResetPreparationError
        throw error
      }
    } finally {
      suspended = false
      resetFailed = !canResume
      if (resetFailed) {
        generation += 1
      } else if (status === 'active') {
        try { await arm(generation) }
        catch (error) { report(error) }
      }
    }
  }

  return { ...state, shouldRetryStart: () => status === 'start-failed' && !suspended && !resetFailed,
    hasFailedReset: () => resetFailed,
    hasFailedObservation: () => state.isForeground() && driver?.getSnapshot().phase === 'failed',
    isRecoveryPending: claimId => state.isForeground() && (driver?.isRecoveryPending(claimId) ?? true),
    getSettledForegroundPhase() {
      if (!state.isForeground()) return
      const snapshot = driver?.getSnapshot()
      if (snapshot?.lastTick?.kind !== 'processed') return
      if (snapshot.phase === 'idle' || snapshot.phase === 'scheduled') return snapshot.phase
    },
    start, setForeground, refresh, notifyChange, stop, withSuspended, trackMutation }
}

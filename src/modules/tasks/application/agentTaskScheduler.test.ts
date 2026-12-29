import {
  createAgentTaskScheduler,
  type AgentTaskSchedulerBatchOptions,
  type AgentTaskSchedulerClaim,
  type AgentTaskSchedulerClaimsPort,
  type AgentTaskSchedulerClaimState,
  type AgentTaskSchedulerClaimUpdate,
  type AgentTaskSchedulerOperationOptions,
  type AgentTaskSchedulerRunSnapshot,
  type AgentTaskSchedulerRunsPort,
} from './agentTaskScheduler'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

interface StoredClaim extends AgentTaskSchedulerClaim {
  leaseUntil: number
  reason?: AgentTaskSchedulerClaimUpdate['reason']
}

interface PlannedOccurrence extends Pick<AgentTaskSchedulerClaim, 'id' | 'planId' | 'occurrenceId' | 'runId'> {
  dueAt: number
  enabled: boolean
  kind: 'execute' | 'reminder'
}

const occurrence: PlannedOccurrence = {
  id: 'claim-one', planId: 'plan-one', occurrenceId: 'occurrence-one', runId: 'fixed-run-one',
  dueAt: 500, enabled: true, kind: 'execute',
}
const terminal = new Set<AgentTaskSchedulerClaimState>(['succeeded', 'failed', 'cancelled'])

/** A synthetic atomic store; no application, device or real storage is touched. */
class MemoryClaims implements AgentTaskSchedulerClaimsPort {
  readonly records = new Map<string, StoredClaim>()
  readonly planned: PlannedOccurrence[] = [{ ...occurrence }]

  seed(state: AgentTaskSchedulerClaimState, input: Partial<StoredClaim> = {}) {
    const record: StoredClaim = { ...occurrence, state, revision: 1, leaseUntil: 0, ...input }
    this.records.set(record.id, record)
    return record
  }

  current(id = occurrence.id) { return this.records.get(id)! }

  claimUnsettled = jest.fn(async (options: AgentTaskSchedulerBatchOptions): Promise<readonly AgentTaskSchedulerClaim[]> => {
    const available = [...this.records.values()]
      .filter(record => !terminal.has(record.state) && record.leaseUntil <= options.now)
      .slice(0, options.limit)
    return available.map(record => {
      const next = { ...record, revision: record.revision + 1, leaseUntil: options.now + 1000 }
      this.records.set(record.id, next)
      return { ...next }
    })
  })

  claimDue = jest.fn(async (options: AgentTaskSchedulerBatchOptions): Promise<readonly AgentTaskSchedulerClaim[]> => {
    const claims: AgentTaskSchedulerClaim[] = []
    for (const plan of this.planned) {
      if (claims.length >= options.limit) break
      if (!plan.enabled || plan.kind !== 'execute' || plan.dueAt > options.now || this.records.has(plan.id)) continue
      if ([...this.records.values()].some(record => record.planId === plan.planId && !terminal.has(record.state))) continue
      const claim: StoredClaim = { ...plan, state: 'claimed', revision: 1, leaseUntil: options.now + 1000 }
      this.records.set(claim.id, claim)
      claims.push({ ...claim })
    }
    return claims
  })

  compareAndSet = jest.fn(async (
    expected: AgentTaskSchedulerClaim,
    update: AgentTaskSchedulerClaimUpdate,
    options: AgentTaskSchedulerOperationOptions,
  ): Promise<AgentTaskSchedulerClaim | undefined> => {
    options.signal?.throwIfAborted()
    const current = this.records.get(expected.id)
    if (!current || current.revision !== expected.revision || current.state !== expected.state
      || current.runId !== expected.runId || current.planId !== expected.planId
      || current.occurrenceId !== expected.occurrenceId || current.leaseUntil <= options.now) return undefined
    if (update.state === 'dispatching' && (current.state !== 'claimed'
      || !this.planned.some(plan => plan.planId === current.planId && plan.enabled && plan.kind === 'execute'))) return undefined
    const next: StoredClaim = { ...current, ...update, revision: current.revision + 1,
      leaseUntil: update.state === 'dispatching' ? current.leaseUntil : 0 }
    this.records.set(next.id, next)
    return { ...next }
  })
}

function harness(batchSize?: number) {
  const environment = { active: true, foreground: true, now: 1000 }
  const claims = new MemoryClaims()
  const snapshots = new Map<string, AgentTaskSchedulerRunSnapshot>()
  const read = jest.fn(async (runId: string): Promise<AgentTaskSchedulerRunSnapshot | null> => snapshots.get(runId) ?? null)
  const launch = jest.fn(async (input: Parameters<AgentTaskSchedulerRunsPort['launch']>[0]): ReturnType<AgentTaskSchedulerRunsPort['launch']> => {
    snapshots.set(input.runId, { runId: input.runId, status: 'queued' })
    return { runId: input.runId }
  })
  const onReconciledBeforeDispatch = jest.fn(() => {})
  const dependencies = {
    clock: { now: () => environment.now }, claims, runs: { read, launch }, onReconciledBeforeDispatch,
    isActive: () => environment.active, isForeground: () => environment.foreground, batchSize,
  }
  return { environment, claims, snapshots, read, launch, onReconciledBeforeDispatch, scheduler: createAgentTaskScheduler(dependencies),
    another: () => createAgentTaskScheduler(dependencies) }
}

describe('agent task scheduler admission', () => {
  it.each(['inactive', 'background', 'cancelled'] as const)('does not claim while %s', async kind => {
    const h = harness(), controller = new AbortController()
    if (kind === 'inactive') h.environment.active = false
    if (kind === 'background') h.environment.foreground = false
    if (kind === 'cancelled') controller.abort()
    expect((await h.scheduler.tick({ signal: controller.signal })).kind).toBe(kind)
    expect(h.claims.claimUnsettled).not.toHaveBeenCalled()
    expect(h.claims.claimDue).not.toHaveBeenCalled()
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('does not reenter one coordinator while an earlier tick awaits its claim', async () => {
    const h = harness(), pending = deferred<readonly AgentTaskSchedulerClaim[]>()
    h.claims.claimUnsettled.mockReturnValueOnce(pending.promise)
    const first = h.scheduler.tick()
    expect((await h.scheduler.tick()).kind).toBe('busy')
    expect(h.claims.claimDue).not.toHaveBeenCalled()
    pending.resolve([])
    expect((await first).accepted).toBe(1)
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('uses storage CAS across two coordinators racing the same occurrence', async () => {
    const h = harness()
    const results = await Promise.all([h.scheduler.tick(), h.another().tick()])
    expect(results.reduce((sum, result) => sum + result.dispatched, 0)).toBe(1)
    expect(h.launch).toHaveBeenCalledTimes(1)
    expect(h.launch.mock.calls[0][0].runId).toBe(occurrence.runId)
  })

  it('reconciles the fixed run across repeated ticks without launching it again', async () => {
    const h = harness()
    await h.scheduler.tick()
    await h.scheduler.tick()
    await h.scheduler.tick()
    expect(h.read.mock.calls.map(call => call[0])).toEqual([occurrence.runId, occurrence.runId])
    expect(h.launch).toHaveBeenCalledTimes(1)
    expect(h.claims.current().state).toBe('accepted')
  })

  it('does not turn a launch acknowledgement into terminal success', async () => {
    const h = harness()
    h.launch.mockImplementationOnce(async input => ({ runId: input.runId, status: 'succeeded' }))
    expect((await h.scheduler.tick()).accepted).toBe(1)
    expect(h.claims.current().state).toBe('accepted')
    expect(h.read).not.toHaveBeenCalled()
  })

  it('does not start legacy reminders or disabled execution plans', async () => {
    const h = harness()
    h.claims.planned[0].kind = 'reminder'
    h.claims.planned.push({ ...occurrence, id: 'disabled', enabled: false })
    expect((await h.scheduler.tick()).claimed).toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it.each([0, 33, 1.5, Number.NaN])('rejects an unbounded/invalid batch size %s', size => {
    expect(() => harness(size)).toThrow(RangeError)
  })

  it('bounds reconciliation and new admission independently', async () => {
    const h = harness(2)
    h.claims.planned.length = 0
    for (let index = 0; index < 5; index++) {
      h.claims.seed('accepted', { id: `old-${index}`, planId: `old-plan-${index}`, runId: `old-run-${index}` })
      h.snapshots.set(`old-run-${index}`, { runId: `old-run-${index}`, status: 'running' })
      h.claims.planned.push({ ...occurrence, id: `new-${index}`, planId: `new-plan-${index}`, runId: `new-run-${index}` })
    }
    const result = await h.scheduler.tick()
    expect(result.reconciled).toBe(2)
    expect(result.dispatched).toBe(2)
    expect(h.claims.claimUnsettled.mock.calls[0][0].limit).toBe(2)
    expect(h.claims.claimDue.mock.calls[0][0].limit).toBe(2)
  })
})

describe('agent task scheduler failure and recovery', () => {
  it.each(['unsettled', 'due'] as const)('surfaces a %s claim failure without launching', async stage => {
    const h = harness(), failure = new Error('synthetic claim failure')
    if (stage === 'unsettled') h.claims.claimUnsettled.mockRejectedValueOnce(failure)
    else h.claims.claimDue.mockRejectedValueOnce(failure)
    await expect(h.scheduler.tick()).rejects.toBe(failure)
    expect(h.launch).not.toHaveBeenCalled()
    expect((await h.scheduler.tick()).accepted).toBe(1)
  })

  it.each([false, true])('does not launch when dispatch persistence rejects (committed: %s)', async committed => {
    const h = harness(), failure = new Error('synthetic write failure')
    const compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(async (...args) => {
      if (committed) await compare(...args)
      throw failure
    })
    await expect(h.scheduler.tick()).rejects.toBe(failure)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.claims.current()).toMatchObject(committed
      ? { state: 'dispatching', leaseUntil: 2000 } : { state: 'claimed', leaseUntil: 0 })
    h.environment.now += 1001
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe(committed ? 'needs-review' : 'accepted')
    expect(h.launch).toHaveBeenCalledTimes(committed ? 0 : 1)
  })

  it('does not release another owner after a failed dispatch transaction', async () => {
    const h = harness(), failure = new Error('Synthetic interrupted dispatch')
    h.claims.compareAndSet.mockImplementationOnce(async claim => {
      h.claims.seed('claimed', { ...claim, revision: claim.revision + 1, leaseUntil: 3000 })
      throw failure
    })
    await expect(h.scheduler.tick()).rejects.toBe(failure)
    expect(h.claims.current()).toMatchObject({ state: 'claimed', revision: 2, leaseUntil: 3000 })
    expect(await h.another().tick()).toMatchObject({ dispatched: 0 })
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('preserves both dispatch and release errors and still releases the rest of the batch', async () => {
    const h = harness(), failure = new Error('Synthetic dispatch failure'), cleanup = new Error('Synthetic release failure')
    h.claims.planned.push({ ...occurrence, id: 'other', planId: 'other-plan', runId: 'other-run' })
    h.claims.compareAndSet.mockRejectedValueOnce(failure).mockRejectedValueOnce(cleanup)
    await expect(h.scheduler.tick()).rejects.toMatchObject({ name: 'AggregateError', errors: [failure, cleanup] })
    expect(h.claims.current()).toMatchObject({ state: 'claimed', leaseUntil: 2000 })
    expect(h.claims.current('other')).toMatchObject({ state: 'claimed', leaseUntil: 0 })
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('rejects an expired dispatch CAS without starting work', async () => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(async (claim, update, options) => {
      h.environment.now += 1001
      return compare(claim, update, { ...options, now: h.environment.now })
    })
    expect((await h.scheduler.tick()).conflicts).toBe(1)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('does not dispatch a claim replaced before its CAS', async () => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(async (claim, update, options) => {
      const current = h.claims.current()
      h.claims.records.set(current.id, { ...current, revision: current.revision + 1 })
      return compare(claim, update, options)
    })
    expect((await h.scheduler.tick()).conflicts).toBe(1)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it.each(['claimed', 'accepted'] as const)('reports a recovered %s identity only after its observation CAS succeeds', async state => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.seed(state)
    if (state === 'claimed') h.claims.compareAndSet.mockImplementationOnce(compare).mockResolvedValueOnce(undefined)
    else {
      h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status: 'succeeded' })
      h.claims.compareAndSet.mockResolvedValueOnce(undefined)
    }
    expect(await h.scheduler.tick()).toMatchObject({ conflicts: 1, reconciled: 0, reconciledClaimIds: [] })
    expect(h.claims.current().state).toBe(state === 'claimed' ? 'dispatching' : 'accepted')
    h.environment.now += 1001
    expect(await h.scheduler.tick()).toMatchObject({ conflicts: 0, reconciled: 1, reconciledClaimIds: [occurrence.id] })
    expect(h.claims.current().state).toBe(state === 'claimed' ? 'accepted' : 'succeeded')
    expect(h.launch).toHaveBeenCalledTimes(state === 'claimed' ? 1 : 0)
  })

  it('first-dispatches the same fixed run after a restart before the dispatch barrier', async () => {
    const h = harness()
    const old = h.claims.seed('claimed', { leaseUntil: h.environment.now + 1000 })
    expect((await h.scheduler.tick()).dispatched).toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
    h.environment.now += 1001
    h.launch.mockImplementationOnce(async input => {
      expect(h.claims.current().state).toBe('dispatching')
      expect(h.claims.current().revision).toBeGreaterThan(old.revision)
      h.snapshots.set(input.runId, { runId: input.runId, status: 'queued' })
      return { runId: input.runId }
    })
    const result = await h.another().tick()
    expect(result).toMatchObject({ reconciled: 1, dispatched: 1, accepted: 1 })
    expect(h.read).toHaveBeenCalledWith(occurrence.runId, { signal: undefined })
    expect(h.launch.mock.calls[0][0]).toEqual({
      id: occurrence.id, planId: occurrence.planId, occurrenceId: occurrence.occurrenceId, runId: occurrence.runId,
    })
    expect(h.claims.compareAndSet.mock.calls[0][0].revision).toBeGreaterThan(old.revision)
    await h.scheduler.tick()
    expect(h.launch).toHaveBeenCalledTimes(1)
    expect(h.claims.current().state).toBe('accepted')
  })

  it('atomically admits only one first dispatch when two coordinators recover claimed work', async () => {
    const h = harness()
    h.claims.seed('claimed')
    const results = await Promise.all([h.scheduler.tick(), h.another().tick()])
    expect(results.reduce((sum, result) => sum + result.dispatched, 0)).toBe(1)
    expect(h.launch).toHaveBeenCalledTimes(1)
    expect(h.claims.current().state).toBe('accepted')
  })

  it.each(['disabled', 'reminder'] as const)('rechecks %s plan admission before recovering claimed work', async kind => {
    const h = harness()
    h.claims.seed('claimed')
    if (kind === 'disabled') h.claims.planned[0].enabled = false
    else h.claims.planned[0].kind = 'reminder'
    expect((await h.scheduler.tick()).conflicts).toBe(1)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.claims.current().state).toBe('claimed')
  })

  it('does not first-dispatch recovered claimed work that already has a durable run', async () => {
    const h = harness()
    h.claims.seed('claimed')
    h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status: 'paused' })
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe('paused')
    expect(h.launch).not.toHaveBeenCalled()
  })

  it.each(['dispatching', 'accepted'] as const)('does not replay a recovered %s claim with no durable run', async state => {
    const h = harness()
    h.claims.seed(state)
    await h.scheduler.tick()
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.read.mock.calls.map(call => call[0])).toEqual([occurrence.runId, occurrence.runId])
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('recovers acceptance after a crash using only the same durable run ID', async () => {
    const h = harness()
    h.claims.seed('dispatching')
    h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status: 'queued' })
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe('accepted')
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('reconciles an ambiguous launch by fixed ID rather than retrying it', async () => {
    const h = harness()
    h.launch.mockImplementationOnce(async input => {
      h.snapshots.set(input.runId, { runId: input.runId, status: 'running' })
      throw new Error('accepted before the acknowledgement failed')
    })
    expect((await h.scheduler.tick()).needsReview).toBe(1)
    expect(h.claims.current().state).toBe('needs-review')
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe('running')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('recovers a failed acceptance write without starting a second run', async () => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(compare).mockRejectedValueOnce(new Error('acceptance write failed'))
    await expect(h.scheduler.tick()).rejects.toThrow('acceptance write failed')
    expect(h.claims.current().state).toBe('dispatching')
    h.environment.now += 1001
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe('accepted')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('keeps both errors if releasing the observation lease after a failed launch receipt also fails', async () => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    const failure = new Error('receipt'), cleanup = new Error('cleanup')
    const release = jest.fn(async (_claim: AgentTaskSchedulerClaim) => true).mockRejectedValueOnce(cleanup)
    Object.assign(h.claims, { releaseObservation: release })
    h.claims.compareAndSet.mockImplementationOnce(compare).mockRejectedValueOnce(failure)
    await expect(h.scheduler.tick()).rejects.toMatchObject({ name: 'AggregateError', errors: [failure, cleanup] })
    expect(release.mock.calls).toEqual([[h.claims.current()]])
    expect(h.claims.current().state).toBe('dispatching')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, 'agent-unavailable', 'conversation-unavailable', 'conversation-scope-changed'] as const)('settles a preparation failure (%s) without an accepted run or a retry', async reason => {
    const h = harness()
    h.launch.mockResolvedValueOnce({ kind: 'preparation-failed', runId: occurrence.runId, reason })
    expect(await h.scheduler.tick()).toMatchObject({ dispatched: 1, accepted: 0, needsReview: 0, conflicts: 0 })
    expect(h.claims.current()).toMatchObject({ state: 'failed', reason: reason ?? 'preparation-failed', runId: occurrence.runId })
    expect(h.snapshots.size).toBe(0)
    await h.another().tick()
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('finishes a recovered claimed preparation failure in the recovery cohort', async () => {
    const h = harness()
    h.claims.seed('claimed')
    h.launch.mockResolvedValueOnce({ kind: 'preparation-failed', runId: occurrence.runId })
    expect(await h.scheduler.tick()).toMatchObject({ dispatched: 1, accepted: 0, reconciled: 1,
      reconciledClaimIds: [occurrence.id] })
    expect(h.claims.current().state).toBe('failed')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('does not terminalize a preparation-failed receipt for another run', async () => {
    const h = harness()
    h.launch.mockResolvedValueOnce({ kind: 'preparation-failed', runId: 'another-run' })
    expect(await h.scheduler.tick()).toMatchObject({ accepted: 0, needsReview: 1 })
    expect(h.claims.current()).toMatchObject({ state: 'needs-review', reason: 'run-id-mismatch', runId: occurrence.runId })
  })

  it.each(['expired', 'replaced'] as const)('cannot terminalize preparation-failed work with an %s claim', async kind => {
    const h = harness(), starting = deferred<void>()
    const acknowledgement = deferred<Awaited<ReturnType<AgentTaskSchedulerRunsPort['launch']>>>()
    h.launch.mockImplementationOnce(async () => { starting.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick()
    await starting.promise
    if (kind === 'expired') h.environment.now += 1001
    else {
      const current = h.claims.current()
      h.claims.records.set(current.id, { ...current, revision: current.revision + 1, state: 'accepted' })
    }
    acknowledgement.resolve({ kind: 'preparation-failed', runId: occurrence.runId })
    expect(await tick).toMatchObject({ conflicts: 1, accepted: 0 })
    expect(h.claims.current().state).toBe(kind === 'expired' ? 'dispatching' : 'accepted')
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, 'agent-unavailable', 'conversation-unavailable', 'conversation-scope-changed'] as const)(
    'retries only the matching preparation receipt (%s) after a transient write failure', async reason => {
      const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
      h.launch.mockResolvedValueOnce({ kind: 'preparation-failed', runId: occurrence.runId, reason })
      h.claims.compareAndSet.mockImplementationOnce(compare).mockRejectedValueOnce(new Error('transient receipt failure'))
      expect(await h.scheduler.tick()).toMatchObject({ accepted: 0, needsReview: 0, conflicts: 0 })
      expect(h.claims.current()).toMatchObject({ state: 'failed', reason: reason ?? 'preparation-failed' })
      expect(h.claims.compareAndSet.mock.calls[2][0]).toEqual(h.claims.compareAndSet.mock.calls[1][0])
      await h.another().tick()
      expect(h.launch).toHaveBeenCalledTimes(1)
      expect(h.snapshots.size).toBe(0)
    },
  )

  it.each(['committed', 'taken-over'] as const)('a preparation receipt retry cannot overwrite a %s revision', async change => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    const error = new Error('lost preparation receipt')
    h.launch.mockResolvedValueOnce({ kind: 'preparation-failed', runId: occurrence.runId })
    h.claims.compareAndSet.mockImplementationOnce(compare).mockImplementationOnce(async (...args) => {
      if (change === 'committed') await compare(...args)
      else {
        const current = h.claims.current()
        h.claims.records.set(current.id, { ...current, revision: current.revision + 1, state: 'accepted' })
      }
      throw error
    })
    await expect(h.scheduler.tick()).rejects.toBe(error)
    expect(h.claims.current()).toMatchObject({ state: change === 'committed' ? 'failed' : 'accepted', revision: 3 })
    expect(h.claims.compareAndSet.mock.calls[2][0]).toEqual(h.claims.compareAndSet.mock.calls[1][0])
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('repeated preparation receipt write failures remain uncertain after recovery rather than replaying the run', async () => {
    const h = harness(), compare = h.claims.compareAndSet.getMockImplementation()!
    const errors = [new Error('preparation receipt write failed'), new Error('receipt retry failed')]
    h.launch.mockResolvedValueOnce({ kind: 'preparation-failed', runId: occurrence.runId })
    h.claims.compareAndSet.mockImplementationOnce(compare).mockRejectedValueOnce(errors[0]).mockRejectedValueOnce(errors[1])
    await expect(h.scheduler.tick()).rejects.toMatchObject({ name: 'AggregateError', errors })
    expect(h.claims.compareAndSet).toHaveBeenCalledTimes(3)
    expect(h.claims.current().state).toBe('dispatching')
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current()).toMatchObject({ state: 'needs-review', reason: 'missing-run' })
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it.each(['acknowledgement', 'snapshot'] as const)('does not accept another run from the %s', async source => {
    const h = harness()
    if (source === 'acknowledgement') h.launch.mockResolvedValueOnce({ runId: 'another-run' })
    else {
      h.claims.seed('accepted')
      h.read.mockResolvedValueOnce({ runId: 'another-run', status: 'succeeded' })
    }
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.claims.current().reason).toBe('run-id-mismatch')
    expect(h.claims.current().runId).toBe(occurrence.runId)
  })

  it.each(['succeeded', 'failed', 'cancelled'] as const)('records %s only from the exact durable snapshot', async status => {
    const h = harness()
    h.claims.seed('accepted')
    h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status })
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe(status)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it.each(['paused', 'awaiting-confirmation'] as const)('keeps %s work without automatic resume, approval or another occurrence', async status => {
    const h = harness()
    h.claims.seed('accepted')
    h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status })
    h.claims.planned.push({ ...occurrence, id: 'next-occurrence', occurrenceId: 'next-occurrence', runId: 'next-run' })
    await h.scheduler.tick()
    await h.scheduler.tick()
    expect(h.claims.current().state).toBe(status)
    expect(h.claims.records.has('next-occurrence')).toBe(false)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('does not turn an unreadable durable run into absence or dispatch other work', async () => {
    const h = harness(), failure = new Error('synthetic read failure')
    h.claims.seed('accepted')
    h.read.mockRejectedValueOnce(failure)
    await expect(h.scheduler.tick()).rejects.toBe(failure)
    expect(h.claims.current().state).toBe('accepted')
    expect(h.claims.claimDue).not.toHaveBeenCalled()
    expect(h.launch).not.toHaveBeenCalled()
  })
})

describe('agent task scheduler foreground and late results', () => {
  it('rechecks the foreground after reporting a recovered result before the next lookup', async () => {
    const h = harness()
    h.claims.seed('running')
    h.claims.seed('claimed', { id: 'tail', planId: 'other', occurrenceId: 'other', runId: 'other-run' })
    h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status: 'succeeded' })
    h.onReconciledBeforeDispatch.mockImplementationOnce(() => { h.environment.foreground = false })
    expect(await h.scheduler.tick()).toMatchObject({ kind: 'background', reconciled: 1, dispatched: 0 })
    expect(h.claims.current().state).toBe('succeeded')
    expect(h.claims.current('tail')).toMatchObject({ state: 'claimed', leaseUntil: 0 })
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(h.claims.claimDue).not.toHaveBeenCalled()
  })

  it('reports the claimed batch once and no further progress on a lost dispatch reservation', async () => {
    const h = harness()
    h.claims.planned.push({ ...occurrence, id: 'tail', planId: 'other', occurrenceId: 'other', runId: 'other-run' })
    h.claims.compareAndSet.mockResolvedValueOnce(undefined)
    expect(await h.scheduler.tick()).toMatchObject({ conflicts: 1, accepted: 1 })
    expect(h.onReconciledBeforeDispatch).toHaveBeenCalledTimes(1)
    expect(h.onReconciledBeforeDispatch.mock.invocationCallOrder[0]).toBeLessThan(h.claims.compareAndSet.mock.invocationCallOrder[0])
  })

  it.each((['due', 'recovered'] as const).flatMap(source =>
    (['cas', 'dedicated'] as const).map(cleanup => ({ source, cleanup })),
  ))('publishes a $source not-started release through $cleanup before the next slow preparation', async ({ source, cleanup }) => {
    const h = harness(), preparing = deferred<void>()
    const acknowledgement = deferred<Awaited<ReturnType<AgentTaskSchedulerRunsPort['launch']>>>()
    const tail = { ...occurrence, id: 'tail', planId: 'other', occurrenceId: 'other', runId: 'other-run' }
    h.claims.planned.push(tail)
    if (source === 'recovered') {
      h.claims.seed('claimed')
      h.claims.seed('claimed', tail)
    }
    if (cleanup === 'dedicated') Object.assign(h.claims, {
      releaseUnstartedDispatch: async (claim: AgentTaskSchedulerClaim, options: AgentTaskSchedulerOperationOptions) =>
        !!await h.claims.compareAndSet(claim, { state: 'claimed' }, options),
    })
    const published: StoredClaim[] = []
    h.onReconciledBeforeDispatch.mockImplementation(() => { published.push({ ...h.claims.current() }) })
    h.launch.mockResolvedValueOnce({ kind: 'not-started', runId: occurrence.runId })
      .mockImplementationOnce(async () => { preparing.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick()
    try {
      await preparing.promise
      const released = { ...h.claims.current() }
      expect(released).toMatchObject({ state: 'claimed', leaseUntil: 0 })
      expect(published).toHaveLength(source === 'due' ? 2 : 1)
      expect(published.at(-1)).toEqual(released)
      expect(h.snapshots.size).toBe(0)
    } finally { acknowledgement.resolve({ runId: tail.runId }); await tick }
    expect(await tick).toMatchObject({ accepted: 1, conflicts: 0, reconciled: source === 'recovered' ? 1 : 0,
      reconciledClaimIds: source === 'recovered' ? [tail.id] : [] })
    expect(h.launch).toHaveBeenCalledTimes(2)
  })

  it.each(['cas', 'dedicated'] as const)('does not publish a not-started release rejected by %s', async cleanup => {
    const h = harness(), preparing = deferred<void>()
    const acknowledgement = deferred<Awaited<ReturnType<AgentTaskSchedulerRunsPort['launch']>>>()
    h.claims.planned.push({ ...occurrence, id: 'tail', planId: 'other', occurrenceId: 'other', runId: 'other-run' })
    if (cleanup === 'dedicated') Object.assign(h.claims, { releaseUnstartedDispatch: async () => false })
    else h.claims.compareAndSet.mockImplementationOnce(h.claims.compareAndSet.getMockImplementation()!).mockResolvedValueOnce(undefined)
    h.launch.mockResolvedValueOnce({ kind: 'not-started', runId: occurrence.runId })
      .mockImplementationOnce(async () => { preparing.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick()
    try {
      await preparing.promise
      expect(h.claims.current().state).toBe('dispatching')
      expect(h.onReconciledBeforeDispatch).toHaveBeenCalledTimes(1)
    } finally { acknowledgement.resolve({ runId: 'other-run' }); await tick }
    expect(await tick).toMatchObject({ conflicts: 1, reconciledClaimIds: [] })
  })

  it('releases the newly claimed batch if the recovery notification retires its foreground owner', async () => {
    const h = harness()
    h.claims.seed('running')
    h.snapshots.set(occurrence.runId, { runId: occurrence.runId, status: 'succeeded' })
    h.claims.planned.push({ ...occurrence, id: 'next', occurrenceId: 'next', runId: 'next-run' })
    h.onReconciledBeforeDispatch.mockImplementationOnce(() => { h.environment.foreground = false })
    expect(await h.scheduler.tick()).toMatchObject({ kind: 'background', reconciled: 1, claimed: 1, dispatched: 0 })
    expect(h.claims.current().state).toBe('succeeded')
    expect(h.claims.current('next')).toMatchObject({ state: 'claimed', leaseUntil: 0 })
    expect(h.launch).not.toHaveBeenCalled()
    h.environment.foreground = true
    expect(await h.scheduler.tick()).toMatchObject({ kind: 'processed', dispatched: 1, accepted: 1 })
    expect(h.onReconciledBeforeDispatch).toHaveBeenCalledTimes(1)
    expect(h.launch.mock.calls[0][0].runId).toBe('next-run')
  })

  it.each((['recovery', 'claim', 'dispatch'] as const).flatMap(stage =>
    (['inactive', 'background', 'cancelled'] as const).map(kind => [stage, kind] as const),
  ))('does not start after %s loses %s admission', async (stage, kind) => {
    const h = harness(), controller = new AbortController()
    const stop = () => {
      if (kind === 'inactive') h.environment.active = false
      if (kind === 'background') h.environment.foreground = false
      if (kind === 'cancelled') controller.abort()
    }
    if (stage === 'recovery') {
      h.claims.seed('claimed')
      const claim = h.claims.claimUnsettled.getMockImplementation()!
      h.claims.claimUnsettled.mockImplementationOnce(async options => { const value = await claim(options); stop(); return value })
    } else if (stage === 'claim') {
      const claim = h.claims.claimDue.getMockImplementation()!
      h.claims.claimDue.mockImplementationOnce(async options => { const value = await claim(options); stop(); return value })
    } else {
      const compare = h.claims.compareAndSet.getMockImplementation()!
      h.claims.compareAndSet.mockImplementationOnce(async (...args) => { const value = await compare(...args); stop(); return value })
    }
    expect((await h.scheduler.tick({ signal: controller.signal })).kind).toBe(kind)
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.claims.current()).toMatchObject({ state: 'claimed', leaseUntil: 0 })
  })

  it.each(['inactive', 'background', 'cancelled'] as const)('restores a valid unlaunched dispatch to claimed after becoming %s', async kind => {
    const h = harness(), controller = new AbortController(), compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(async (...args) => {
      const value = await compare(...args)
      if (kind === 'inactive') h.environment.active = false
      else if (kind === 'background') h.environment.foreground = false
      else controller.abort()
      return value
    })
    expect(await h.scheduler.tick({ signal: controller.signal })).toMatchObject({ kind, dispatched: 0, accepted: 0 })
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.claims.current().state).toBe('claimed')
    expect(h.claims.compareAndSet.mock.calls[1][2]).toEqual({ now: h.environment.now })
    h.environment.active = true
    h.environment.foreground = true
    const nextController = new AbortController()
    expect((await h.another().tick({ signal: nextController.signal })).accepted).toBe(1)
    await h.scheduler.tick({ signal: nextController.signal })
    expect(h.launch).toHaveBeenCalledTimes(1)
    expect(h.launch.mock.calls[0][0].runId).toBe(occurrence.runId)
  })

  it.each(['background', 'cancelled'] as const)('does not reset an expired unlaunched dispatch or replay it after %s', async kind => {
    const h = harness(), controller = new AbortController(), compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(async (...args) => {
      const value = await compare(...args)
      if (kind === 'background') h.environment.foreground = false
      else controller.abort()
      h.environment.now += 1001
      return value
    })
    expect(await h.scheduler.tick({ signal: controller.signal })).toMatchObject({ kind, conflicts: 1 })
    expect(h.claims.current().state).toBe('dispatching')
    h.environment.foreground = true
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('surfaces a cancelled prelaunch cleanup write failure without replaying the dispatch', async () => {
    const h = harness(), controller = new AbortController(), failure = new Error('synthetic cleanup write failure')
    const compare = h.claims.compareAndSet.getMockImplementation()!
    h.claims.compareAndSet.mockImplementationOnce(async (...args) => {
      const value = await compare(...args)
      controller.abort()
      return value
    }).mockRejectedValueOnce(failure)
    await expect(h.scheduler.tick({ signal: controller.signal })).rejects.toBe(failure)
    expect(h.claims.current().state).toBe('dispatching')
    expect(h.claims.compareAndSet.mock.calls[1][2]).toEqual({ now: h.environment.now })
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('ignores a late snapshot after cancellation without persisting it or admitting work', async () => {
    const h = harness(), controller = new AbortController(), pending = deferred<AgentTaskSchedulerRunSnapshot | null>()
    const reading = deferred<void>()
    h.claims.seed('accepted')
    h.read.mockImplementationOnce(async () => { reading.resolve(); return pending.promise })
    const tick = h.scheduler.tick({ signal: controller.signal })
    await reading.promise
    controller.abort()
    pending.resolve({ runId: occurrence.runId, status: 'succeeded' })
    expect((await tick).kind).toBe('cancelled')
    expect(h.claims.compareAndSet).not.toHaveBeenCalled()
    expect(h.claims.claimDue).not.toHaveBeenCalled()
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('does not publish late acceptance or start another claim after losing the foreground', async () => {
    const h = harness(), acknowledgement = deferred<{ runId: string }>(), starting = deferred<void>()
    h.claims.planned.push({ ...occurrence, id: 'claim-two', planId: 'plan-two', runId: 'fixed-run-two' })
    h.launch.mockImplementationOnce(async () => { starting.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick()
    await starting.promise
    h.environment.foreground = false
    acknowledgement.resolve({ runId: occurrence.runId })
    expect((await tick).kind).toBe('background')
    expect(h.claims.current().state).toBe('dispatching')
    expect(h.claims.current('claim-two')).toMatchObject({ state: 'claimed', leaseUntil: 0 })
    expect(h.launch).toHaveBeenCalledTimes(1)
    h.environment.foreground = true
    expect(await h.another().tick()).toMatchObject({ accepted: 1 })
    expect(h.launch.mock.calls.map(([input]) => input.runId)).toEqual([occurrence.runId, 'fixed-run-two'])
    expect(h.claims.current().state).toBe('dispatching')
  })

  it('without a dedicated observation release, an interrupted read only yields claimed leases', async () => {
    const h = harness(), controller = new AbortController(), error = new Error('interrupted read')
    h.claims.seed('claimed')
    for (const state of ['accepted', 'dispatching', 'claimed'] as const) {
      h.claims.seed(state, { id: state, planId: 'plan-' + state, runId: 'run-' + state })
    }
    h.read.mockImplementationOnce(async () => { controller.abort(error); throw error })
    await expect(h.scheduler.tick({ signal: controller.signal })).rejects.toBe(error)
    expect(h.claims.current().leaseUntil).toBe(0)
    expect(h.claims.current('claimed').leaseUntil).toBe(0)
    for (const state of ['accepted', 'dispatching'] as const) {
      expect(h.claims.current(state)).toMatchObject({ state, leaseUntil: h.environment.now + 1000 })
    }
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.claims.claimDue).not.toHaveBeenCalled()
  })

  it.each(['read', 'write'])('reports the interrupted observation %s and cleanup failure but still yields later leases', async stage => {
    const h = harness(), failure = new Error('observation ' + stage), cleanupError = new Error('observation cleanup')
    h.claims.seed('accepted')
    h.claims.seed('dispatching', { id: 'tail', planId: 'other', runId: 'other-run' })
    const release = jest.fn(async (_claim: AgentTaskSchedulerClaim) => true).mockRejectedValueOnce(cleanupError)
    Object.assign(h.claims, { releaseObservation: release })
    if (stage === 'read') h.read.mockRejectedValueOnce(failure)
    else h.claims.compareAndSet.mockRejectedValueOnce(failure)
    await expect(h.scheduler.tick()).rejects.toMatchObject({ name: 'AggregateError', errors: [failure, cleanupError] })
    expect(release.mock.calls.map(([claim]) => claim.id)).toEqual([occurrence.id, 'tail'])
    expect(h.claims.compareAndSet).toHaveBeenCalledTimes(stage === 'read' ? 0 : 1)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it.each([false, true])('yields later claims despite a failed release (read also failed: %s)', async readFailed => {
    const h = harness(), controller = new AbortController()
    const readError = new Error('interrupted read'), releaseError = new Error('failed lease write')
    h.claims.seed('claimed')
    for (const state of ['accepted', 'dispatching', 'claimed'] as const) {
      h.claims.seed(state, { id: state, planId: 'plan-' + state, runId: 'run-' + state })
    }
    h.read.mockImplementationOnce(async () => {
      controller.abort()
      if (readFailed) throw readError
      return null
    })
    h.claims.compareAndSet.mockRejectedValueOnce(releaseError)
    const tick = h.scheduler.tick({ signal: controller.signal })
    if (readFailed) await expect(tick).rejects.toMatchObject({ name: 'AggregateError', errors: [readError, releaseError] })
    else await expect(tick).rejects.toBe(releaseError)
    expect(h.claims.current('claimed').leaseUntil).toBe(0)
    expect(h.claims.current()).toMatchObject({ state: 'claimed', leaseUntil: h.environment.now + 1000 })
    for (const state of ['accepted', 'dispatching'] as const) {
      expect(h.claims.current(state)).toMatchObject({ state, leaseUntil: h.environment.now + 1000 })
    }
    expect(h.launch).not.toHaveBeenCalled()
    expect(h.claims.claimDue).not.toHaveBeenCalled()
  })

  it('leaves a reclaimed lease intact and still releases the remaining unstarted claims', async () => {
    const h = harness(), controller = new AbortController()
    h.claims.seed('claimed')
    for (const id of ['taken', 'tail']) {
      h.claims.seed('claimed', { id, planId: 'plan-' + id, runId: 'run-' + id })
    }
    h.read.mockImplementationOnce(async () => {
      const taken = h.claims.current('taken')
      h.claims.seed('claimed', { ...taken, revision: taken.revision + 1, leaseUntil: 3000 })
      controller.abort()
      return null
    })
    expect(await h.scheduler.tick({ signal: controller.signal })).toMatchObject({ kind: 'cancelled', conflicts: 1 })
    expect(h.claims.current('taken')).toMatchObject({ state: 'claimed', leaseUntil: 3000, revision: 3 })
    expect(h.claims.current('tail').leaseUntil).toBe(0)
    expect(h.launch).not.toHaveBeenCalled()
  })

  it('does not undo or replay a dispatch cancelled after launch has been called', async () => {
    const h = harness(), controller = new AbortController(), acknowledgement = deferred<{ runId: string }>()
    const starting = deferred<void>()
    h.launch.mockImplementationOnce(async () => { starting.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick({ signal: controller.signal })
    await starting.promise
    controller.abort()
    acknowledgement.resolve({ runId: occurrence.runId })
    expect(await tick).toMatchObject({ kind: 'cancelled', dispatched: 1, accepted: 0 })
    expect(h.claims.current().state).toBe('dispatching')
    expect(h.claims.compareAndSet.mock.calls.map(call => call[1])).toEqual([{ state: 'dispatching' }])
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it.each(['inactive', 'background', 'cancelled'] as const)('restores a matching not-started receipt after losing %s admission', async kind => {
    const h = harness(), controller = new AbortController(), starting = deferred<void>()
    const acknowledgement = deferred<Awaited<ReturnType<AgentTaskSchedulerRunsPort['launch']>>>()
    h.launch.mockImplementationOnce(async () => { starting.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick({ signal: controller.signal })
    await starting.promise
    if (kind === 'inactive') h.environment.active = false
    else if (kind === 'background') h.environment.foreground = false
    else controller.abort()
    acknowledgement.resolve({ kind: 'not-started', runId: occurrence.runId })
    expect(await tick).toMatchObject({ kind, dispatched: 1, accepted: 0, needsReview: 0, conflicts: 0 })
    expect(h.claims.current()).toMatchObject({ state: 'claimed', runId: occurrence.runId, occurrenceId: occurrence.occurrenceId })
    expect(h.claims.compareAndSet.mock.calls[1][2]).toEqual({ now: h.environment.now })
    expect(h.snapshots.size).toBe(0)

    h.environment.active = true
    h.environment.foreground = true
    expect(await h.another().tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    await h.scheduler.tick()
    expect(h.launch).toHaveBeenCalledTimes(2)
    expect(h.launch.mock.calls.map(call => call[0].runId)).toEqual([occurrence.runId, occurrence.runId])
    expect(h.snapshots.size).toBe(1)
    expect(h.claims.current().state).toBe('accepted')
  })

  it('does not accept a matching not-started receipt while still in the foreground', async () => {
    const h = harness()
    h.launch.mockResolvedValueOnce({ kind: 'not-started', runId: occurrence.runId })
    expect(await h.scheduler.tick()).toMatchObject({ kind: 'processed', dispatched: 1, accepted: 0, needsReview: 0 })
    expect(h.claims.current().state).toBe('claimed')
    expect(h.snapshots.size).toBe(0)
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it.each(['foreground', 'cancelled'] as const)('does not restore a not-started receipt for another run while %s', async state => {
    const h = harness(), controller = new AbortController()
    h.launch.mockImplementationOnce(async () => {
      if (state === 'cancelled') controller.abort()
      return { kind: 'not-started', runId: 'another-run' }
    })
    expect(await h.scheduler.tick({ signal: controller.signal })).toMatchObject({
      kind: state === 'cancelled' ? 'cancelled' : 'processed', accepted: 0,
    })
    expect(h.claims.current()).toMatchObject({
      state: state === 'cancelled' ? 'dispatching' : 'needs-review', runId: occurrence.runId,
    })
    expect(h.claims.compareAndSet.mock.calls.some(call => call[1].state === 'claimed')).toBe(false)
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it.each(['expired', 'replaced'] as const)('does not restore or replay a not-started receipt with an %s claim', async kind => {
    const h = harness(), starting = deferred<void>()
    const acknowledgement = deferred<Awaited<ReturnType<AgentTaskSchedulerRunsPort['launch']>>>()
    h.launch.mockImplementationOnce(async () => { starting.resolve(); return acknowledgement.promise })
    const tick = h.scheduler.tick()
    await starting.promise
    h.environment.foreground = false
    if (kind === 'expired') h.environment.now += 1001
    else {
      const current = h.claims.current()
      h.claims.records.set(current.id, { ...current, revision: current.revision + 1, state: 'accepted' })
    }
    acknowledgement.resolve({ kind: 'not-started', runId: occurrence.runId })
    expect(await tick).toMatchObject({ kind: 'background', conflicts: 1, accepted: 0 })
    expect(h.claims.current().state).toBe(kind === 'expired' ? 'dispatching' : 'accepted')
    expect(h.claims.compareAndSet.mock.calls[1][2]).toEqual({ now: h.environment.now })
    h.environment.foreground = true
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('does not treat an unknown cancelled launch failure as a not-started receipt', async () => {
    const h = harness(), controller = new AbortController()
    h.launch.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error('synthetic launch acknowledgement failure')
    })
    expect(await h.scheduler.tick({ signal: controller.signal })).toMatchObject({ kind: 'cancelled', dispatched: 1, accepted: 0 })
    expect(h.claims.current().state).toBe('dispatching')
    expect(h.claims.compareAndSet.mock.calls.map(call => call[1])).toEqual([{ state: 'dispatching' }])
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('needs-review')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })

  it('preserves a second coordinator snapshot against a late expired launch acknowledgement', async () => {
    const h = harness(), acknowledgement = deferred<{ runId: string }>(), starting = deferred<void>()
    h.launch.mockImplementationOnce(async input => {
      h.snapshots.set(input.runId, { runId: input.runId, status: 'paused' })
      starting.resolve()
      return acknowledgement.promise
    })
    const first = h.scheduler.tick()
    await starting.promise
    h.environment.now += 1001
    await h.another().tick()
    expect(h.claims.current().state).toBe('paused')
    acknowledgement.resolve({ runId: occurrence.runId })
    expect((await first).conflicts).toBe(1)
    expect(h.claims.current().state).toBe('paused')
    expect(h.launch).toHaveBeenCalledTimes(1)
  })
})

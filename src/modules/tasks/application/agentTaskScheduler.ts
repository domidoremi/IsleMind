import type { Clock } from '@/core'

export type AgentTaskSchedulerRunStatus =
  | 'queued' | 'running' | 'paused' | 'awaiting-confirmation'
  | 'succeeded' | 'failed' | 'cancelled'

export type AgentTaskSchedulerClaimState =
  | 'claimed' | 'dispatching' | 'accepted' | 'needs-review'
  | Exclude<AgentTaskSchedulerRunStatus, 'queued'>

export function isTerminalScheduleClaim(state: AgentTaskSchedulerClaimState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled'
}

export interface AgentTaskSchedulerClaim {
  readonly id: string
  readonly planId: string
  readonly occurrenceId: string
  readonly runId: string
  readonly revision: number
  readonly state: AgentTaskSchedulerClaimState
}

export const AGENT_TASK_PREPARATION_FAILURES = [
  'preparation-failed', 'agent-unavailable', 'conversation-unavailable', 'conversation-scope-changed',
] as const
export type AgentTaskPreparationFailure = typeof AGENT_TASK_PREPARATION_FAILURES[number]
export type AgentTaskBindingFailure = Exclude<AgentTaskPreparationFailure, 'preparation-failed'>

/** Transient preconditions for the claimed -> dispatching write. Never part of
 * a persisted claim, a run request, or an instruction/credential snapshot. */
export interface AgentTaskDispatchBinding {
  readonly agentId: string
  readonly agentDefinitionDigest: string
  readonly conversationId: string
  readonly resourceRevision: string
}

export interface AgentTaskSchedulerClaimUpdate {
  readonly state: AgentTaskSchedulerClaimState
  readonly reason?: 'missing-run' | 'run-id-mismatch' | 'launch-unconfirmed' | 'plan-unavailable' | AgentTaskPreparationFailure
  readonly dispatchBinding?: AgentTaskDispatchBinding
}

export function isAgentTaskPreparationFailure(update: AgentTaskSchedulerClaimUpdate): boolean {
  return update.state === 'failed' && AGENT_TASK_PREPARATION_FAILURES.some(reason => reason === update.reason)
}

export interface AgentTaskSchedulerOccurrence {
  readonly planId: string
  readonly planRevision: number
  readonly occurrenceId: string
  readonly dueAt: number
}

export interface AgentTaskScheduleOccurrenceSnapshot {
  readonly claim: AgentTaskSchedulerClaim
  readonly occurrence: AgentTaskSchedulerOccurrence
  readonly reason: NonNullable<AgentTaskSchedulerClaimUpdate['reason']> | null
}

export interface AgentTaskScheduleLatestOccurrence extends AgentTaskScheduleOccurrenceSnapshot {
  /** The last observation is reserved or still awaiting foreground reconciliation.
   * A successful list read does not confirm the current Harness state. */
  readonly observationPending?: true
  /** The matching admitted run has requested cancellation but has no terminal receipt. Display only. */
  readonly cancellationPending?: true
  /** The local Agent no longer holds execution authority but its last record
   * still indicates activity. Display only; never changes the durable claim. */
  readonly executionUnconfirmed?: true
  /** While unsettled, retain the preceding result from this revision, even if
   * preparation failed before the Harness created a run. Never a history chain. */
  readonly previousResult?: AgentTaskScheduleOccurrenceSnapshot
}

/** Persisted observations only; never claims, advances or controls a run. */
export interface AgentTaskScheduleReadPort {
  /** Up to 100 distinct nonblank IDs; output follows requested plan order.
   * Missing plans are omitted. Default order is descending dueAt, then claim ID.
   * Plan management ranks newer plan revisions first, even after a clock rollback. */
  listLatestOccurrences(input: {
    readonly planIds: readonly string[]
    readonly order?: 'due-at' | 'plan-revision'
    readonly signal?: AbortSignal
  }): Promise<readonly AgentTaskScheduleLatestOccurrence[]>
}

export interface AgentTaskSchedulerOperationOptions {
  readonly now: number
  readonly signal?: AbortSignal
}

export interface AgentTaskSchedulerBatchOptions extends AgentTaskSchedulerOperationOptions {
  readonly limit: number
}

/**
 * The store owns fixed run IDs, atomic leases and revision/expiry CAS. Recovery
 * claims exclude another live dispatcher. Due claims are explicitly enabled
 * execution occurrences, never legacy reminders, and exclude every plan with an
 * unsettled occurrence (including paused, approval-waiting and unknown runs).
 * CAS must reject stale/expired claims; dispatching additionally rechecks the
 * occurrence deadline and plan admission. A supplied dispatch binding must be
 * checked in the same write: a confirmed mismatch records failed instead of
 * dispatching. A non-dispatching update releases the lease.
 * A valid claimed lease can be released in place. A dispatching claim may
 * return to claimed only before launch or on a matching not-started receipt;
 * settle it as cancelled instead when its plan admission has been revoked.
 * An authoritative preparation-failed receipt settles only this occurrence;
 * it never retries the fixed run or treats an unknown launch error as absence.
 * Recovery may retire expired/unowned claimed work with revoked admission;
 * dispatching and later states require observation of the fixed durable run.
 */
export interface AgentTaskSchedulerClaimsPort {
  claimUnsettled(options: AgentTaskSchedulerBatchOptions): Promise<readonly AgentTaskSchedulerClaim[]>
  claimDue(options: AgentTaskSchedulerBatchOptions): Promise<readonly AgentTaskSchedulerClaim[]>
  /** Acquire a fresh revision only for this owner's unchanged, expired claimed
   * occurrence. Never reclaim a dispatch or grant launch authority by itself. */
  reclaimPrepared?(
    expected: AgentTaskSchedulerClaim, options: AgentTaskSchedulerOperationOptions,
  ): Promise<AgentTaskSchedulerClaim | undefined>
  /** Renew only this owner's unchanged, expired observation lease. Record the
   * observed run or a confirmed pre-creation refusal, never a new launch. */
  reclaimObservation?(
    expected: AgentTaskSchedulerClaim, options: AgentTaskSchedulerOperationOptions,
  ): Promise<AgentTaskSchedulerClaim | undefined>
  /** Yield only this owner's unchanged post-dispatch lease after launch returns
   * or during recovery. Preserve the fixed run, state and reason; never relaunch. */
  releaseObservation?(expected: AgentTaskSchedulerClaim): Promise<boolean>
  /** Only the invocation that committed this barrier and knows it never
   * started Harness may yield it, even after expiry. Settle revoked admission
   * instead of restoring a reservation. Never renew or launch. */
  releaseUnstartedDispatch?(
    expected: AgentTaskSchedulerClaim, options: AgentTaskSchedulerOperationOptions,
  ): Promise<boolean>
  /** A matching preparation failure may close this owner's unchanged claimed
   * revision after expiry. Never renew it or settle a dispatch in progress. */
  settlePreparationFailure?(
    expected: AgentTaskSchedulerClaim, options: AgentTaskSchedulerOperationOptions, reason?: AgentTaskPreparationFailure,
  ): Promise<boolean>
  compareAndSet(
    expected: AgentTaskSchedulerClaim,
    update: AgentTaskSchedulerClaimUpdate,
    options: AgentTaskSchedulerOperationOptions,
  ): Promise<AgentTaskSchedulerClaim | undefined>
}

export interface AgentTaskSchedulerRunSnapshot {
  readonly runId: string
  readonly status: AgentTaskSchedulerRunStatus
}

/** Observation and admission to the existing executor, not a second executor. */
export interface AgentTaskSchedulerRunsPort {
  read(runId: string, options: { readonly signal?: AbortSignal }): Promise<AgentTaskSchedulerRunSnapshot | null>
  /** Direct launchers cross the durable barrier before launch. An adapter with
   * interruptible preparation must instead await beginDispatch exactly once
   * after preparation and must not invoke Harness unless it returns true. */
  readonly dispatchAfterPreparation?: true
  launch(
    input: Pick<AgentTaskSchedulerClaim, 'id' | 'planId' | 'occurrenceId' | 'runId'>,
    options: { readonly signal?: AbortSignal; readonly beginDispatch?: (binding?: AgentTaskDispatchBinding) => Promise<boolean> },
  ): Promise<
    | { readonly runId: string; readonly kind?: 'accepted' }
    /** Preparation was cancelled or deferred before the adapter invoked Harness start. */
    | { readonly runId: string; readonly kind: 'not-started' }
    /** The adapter or Harness confirmed failure before attempting run creation. */
    | { readonly runId: string; readonly kind: 'preparation-failed'; readonly reason?: AgentTaskBindingFailure }
  >
}

export interface AgentTaskSchedulerDependencies {
  readonly clock: Clock
  readonly claims: AgentTaskSchedulerClaimsPort
  readonly runs: AgentTaskSchedulerRunsPort
  readonly isActive: () => boolean
  readonly isForeground: () => boolean
  /** Read-only refresh after a persisted claim batch or result, before the next lookup or preparation.
   * This is not a completed tick and must not request another scheduling pass. */
  readonly onReconciledBeforeDispatch?: () => void
  readonly batchSize?: number
}

export interface AgentTaskSchedulerTickResult {
  readonly kind: 'processed' | 'busy' | 'inactive' | 'background' | 'cancelled'
  readonly reconciled: number
  readonly claimed: number
  readonly dispatched: number
  readonly accepted: number
  readonly needsReview: number
  readonly conflicts: number
  /** Successful durable observations let the driver finish one bounded recovery
   * cohort without polling already observed pauses or unknown states. */
  readonly reconciledClaimIds: readonly string[]
}

export interface AgentTaskScheduler {
  tick(options?: { readonly signal?: AbortSignal }): Promise<AgentTaskSchedulerTickResult>
}

/** No timers, replay, resume, approval or run cancellation authority lives here. */
export function createAgentTaskScheduler(dependencies: AgentTaskSchedulerDependencies): AgentTaskScheduler {
  const batchSize = dependencies.batchSize ?? 8
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 32) {
    throw new RangeError('Scheduled task batch size must be an integer between 1 and 32.')
  }
  let ticking = false

  function blocked(signal?: AbortSignal): 'inactive' | 'background' | 'cancelled' | undefined {
    if (signal?.aborted) return 'cancelled'
    if (!dependencies.isActive()) return 'inactive'
    if (!dependencies.isForeground()) return 'background'
    return undefined
  }

  return {
    async tick({ signal } = {}) {
      const reconciledClaimIds: string[] = []
      const counts = { reconciled: 0, claimed: 0, dispatched: 0, accepted: 0, needsReview: 0, conflicts: 0, reconciledClaimIds }
      if (ticking) return { kind: 'busy', ...counts }
      const initialBlock = blocked(signal)
      if (initialBlock) return { kind: initialBlock, ...counts }
      ticking = true
      const operationOptions = () => ({ now: dependencies.clock.now(), signal })
      const batchOptions = () => ({ ...operationOptions(), limit: batchSize })

      try {
        let refreshPending = false
        function recordProgress(claim: AgentTaskSchedulerClaim, recovered: boolean) {
          refreshPending = true
          if (recovered) { counts.reconciled += 1; reconciledClaimIds.push(claim.id) }
        }

        async function writePreparationReceipt<Value>(write: () => Promise<Value>): Promise<Value> {
          try { return await write() }
          catch (error) {
            // A matching no-creation receipt is already authoritative. Retry
            // only this owner's terminal receipt, never preparation or launch.
            // A lost commit reply or takeover must still defeat every CAS.
            let retried: Value
            try { retried = await write() }
            catch (retry) { throw new AggregateError([error, retry], 'Scheduled preparation receipt writes failed.') }
            if (!retried) throw error
            return retried
          }
        }

        async function recordPreparation(claim: AgentTaskSchedulerClaim, update: AgentTaskSchedulerClaimUpdate,
          options: AgentTaskSchedulerOperationOptions) {
          let expected = claim
          async function write(request: AgentTaskSchedulerOperationOptions) {
            try {
              if (isAgentTaskPreparationFailure(update)) {
                return await writePreparationReceipt(async () => {
                  const persist = () => dependencies.claims.compareAndSet(expected, update,
                    { ...request, now: dependencies.clock.now() })
                  let recorded = await persist()
                  if (!recorded && expected.state === 'dispatching') {
                    // A storage failure can consume the observation lease.
                    // Renew only our unchanged revision to save the known
                    // refusal, even after backgrounding; never grant a launch.
                    const fresh = await dependencies.claims.reclaimObservation?.(expected, { now: dependencies.clock.now() })
                    if (fresh?.state === 'dispatching') {
                      expected = fresh
                      recorded = await persist()
                    }
                  }
                  return recorded
                })
              }
              return await dependencies.claims.compareAndSet(expected, update, request)
            }
            catch (error) {
              // A failed binding read or interrupted transaction can leave an
              // unstarted lease behind. Only yield the exact pre-write revision:
              // a committed barrier, refusal or takeover must defeat this CAS.
              if (expected.state === 'claimed' && update.state === 'dispatching') {
                try { await releaseUnstarted(expected) }
                catch (cleanup) { throw new AggregateError([error, cleanup], 'Scheduled task dispatch and lease release failed.') }
              }
              throw error
            }
          }
          let recorded = await write(options)
          if (!recorded && claim.state === 'claimed' && dependencies.runs.dispatchAfterPreparation && !blocked(signal)) {
            // Preparation itself can be longer than every lease. Never use an
            // expired revision for dispatch or for cleanup after renewal.
            const fresh = await dependencies.claims.reclaimPrepared?.(claim, operationOptions())
            if (fresh?.state === 'claimed') {
              if (blocked(signal)) {
                await releaseUnstarted(fresh)
                return undefined
              }
              expected = fresh
              recorded = await write(operationOptions())
            }
          }
          if (!recorded) counts.conflicts += 1
          return { recorded, expected }
        }

        async function reserveDispatch(claim: AgentTaskSchedulerClaim, dispatchBinding?: AgentTaskDispatchBinding) {
          const attempt = await recordPreparation(claim, { state: 'dispatching', dispatchBinding }, operationOptions())
          const dispatching = attempt?.recorded
          if (!dispatching) return attempt
          if (dispatching.runId !== claim.runId || dispatching.id !== claim.id
            || dispatching.planId !== claim.planId || dispatching.occurrenceId !== claim.occurrenceId
            || (dispatching.state !== 'dispatching' && !(dispatchBinding && dispatching.state === 'failed'))) {
            throw new Error('Scheduled task dispatch changed its fixed claim identity.')
          }
          return attempt
        }

        async function releaseUnstarted(claim: AgentTaskSchedulerClaim, conflictAlreadyCounted = false) {
          // Cleanup must survive cancellation. Only our own successful dispatch
          // barrier can reach this path, never a dispatch found on recovery.
          const options = { now: dependencies.clock.now() }
          const restored = claim.state === 'dispatching' && dependencies.claims.releaseUnstartedDispatch
            ? await dependencies.claims.releaseUnstartedDispatch(claim, options)
            : await dependencies.claims.compareAndSet(claim, { state: 'claimed' }, options)
          // Publish the committed release or revoked-plan settlement before a
          // later slow preparation, without treating it as a run observation.
          if (restored) refreshPending = true
          else if (!conflictAlreadyCounted) counts.conflicts += 1
        }

        async function settlePreparationFailure(claim: AgentTaskSchedulerClaim, reason: AgentTaskPreparationFailure = 'preparation-failed') {
          // A known failure must outlive cancellation while SQLite is queued.
          // A dispatch barrier still requires the ordinary live-lease CAS.
          const options = { now: dependencies.clock.now() }
          if (claim.state === 'claimed' && dependencies.claims.settlePreparationFailure) {
            const settled = await writePreparationReceipt(() => dependencies.claims.settlePreparationFailure!(claim,
              { now: dependencies.clock.now() }, reason))
            if (!settled) counts.conflicts += 1
            return settled
          }
          const failed = await recordPreparation(claim, { state: 'failed', reason }, options)
          return !!failed?.recorded
        }

        async function dispatch(claim: AgentTaskSchedulerClaim, recovered = false): Promise<ReturnType<typeof blocked>> {
          let stop = blocked(signal)
          if (stop) return stop
          let reservation: ReturnType<typeof reserveDispatch> | undefined
          async function beginDispatch(binding?: AgentTaskDispatchBinding) {
            if (reservation || blocked(signal)) return false
            reservation = reserveDispatch(claim, binding)
            return (await reservation)?.recorded?.state === 'dispatching' && !blocked(signal)
          }
          const deferred = dependencies.runs.dispatchAfterPreparation
          if (!deferred) {
            reservation = reserveDispatch(claim)
            const reserved = (await reservation)?.recorded
            stop = blocked(signal)
            if (!reserved) return stop
            if (stop) {
              await releaseUnstarted(reserved)
              return blocked(signal) ?? stop
            }
          }

          let acknowledgement: Awaited<ReturnType<AgentTaskSchedulerRunsPort['launch']>> | undefined
          counts.dispatched += 1
          try {
            acknowledgement = await dependencies.runs.launch({
              id: claim.id, planId: claim.planId, occurrenceId: claim.occurrenceId, runId: claim.runId,
            }, deferred ? { signal, beginDispatch } : { signal })
          } catch {
            // Dispatch may have been accepted before the error. Persist unknown
            // status and reconcile this exact run later; never retry launch.
          }
          // Observe the actual CAS even if the starter caught its rejection as
          // a preparation error. A lost write reply is not a failed preparation.
          const attempt = await reservation
          if (reservation && !attempt) return blocked(signal) // Already released during renewal.
          // The dispatch transaction itself may have settled a stale binding.
          // Never yield that terminal claim on the launcher's not-started receipt.
          if (attempt?.recorded?.state === 'failed') {
            recordProgress(claim, recovered)
            return blocked(signal)
          }
          const dispatching = attempt?.recorded
          const current = dispatching ?? attempt?.expected ?? claim
          if (acknowledgement?.kind === 'not-started' && acknowledgement.runId === claim.runId) {
            // A clock rollback can reject dispatch while the lease is still
            // ours. Yield that exact revision, not a replacement owner's lease.
            await releaseUnstarted(current, !!attempt && !dispatching)
            return blocked(signal)
          }
          if (attempt && !dispatching) return blocked(signal)
          if (acknowledgement?.kind === 'preparation-failed' && acknowledgement.runId === claim.runId) {
            // Creation was never attempted. Settle this occurrence without
            // replaying it or blocking a later independent periodic occurrence.
            const settled = await settlePreparationFailure(current, acknowledgement.reason)
            if (settled) recordProgress(claim, recovered)
            return blocked(signal)
          }
          stop = blocked(signal)
          if (stop) {
            // The invocation has settled, not necessarily the run. Even a lost
            // reply leaves the dispatch barrier intact for the next reader.
            await releaseObservation(current)
            return stop
          }
          const update: AgentTaskSchedulerClaimUpdate = !acknowledgement || !dispatching
            ? { state: 'needs-review', reason: 'launch-unconfirmed' }
            : acknowledgement.runId !== claim.runId
              ? { state: 'needs-review', reason: 'run-id-mismatch' }
              : { state: 'accepted' }
          const recorded = await writeObservation(current, update)
          if (recorded) {
            recordProgress(claim, recovered)
            if (update.state === 'accepted') counts.accepted += 1
            else counts.needsReview += 1
          } else counts.conflicts += 1
          return blocked(signal)
        }

        async function releaseObservation(claim: AgentTaskSchedulerClaim) {
          // A failed observation is not a result. Only post-dispatch states
          // can yield here without restoring any launch authority.
          if (claim.state === 'claimed' || !dependencies.claims.releaseObservation) return
          if (!await dependencies.claims.releaseObservation(claim)) counts.conflicts += 1
        }

        async function writeObservation(expected: AgentTaskSchedulerClaim, update: AgentTaskSchedulerClaimUpdate) {
          try { return await dependencies.claims.compareAndSet(expected, update, operationOptions()) }
          catch (error) {
            // Use the exact revision sent to SQLite. A lost commit receipt
            // or a takeover must defeat cleanup, including after renewal.
            try { await releaseObservation(expected) }
            catch (cleanup) { throw new AggregateError([error, cleanup], 'Scheduled result write and lease release failed.') }
            throw error
          }
        }

        async function observe(claim: AgentTaskSchedulerClaim, snapshot: AgentTaskSchedulerRunSnapshot | null) {
          const update: AgentTaskSchedulerClaimUpdate = !snapshot
            ? { state: 'needs-review', reason: 'missing-run' }
            : snapshot.runId !== claim.runId
              ? { state: 'needs-review', reason: 'run-id-mismatch' }
              : { state: snapshot.status === 'queued' ? 'accepted' : snapshot.status }
          let recorded = await writeObservation(claim, update)
          if (!recorded && !blocked(signal)) {
            // All claims in this batch share a deadline. Later reads may never
            // fit it. Retry this observation once, not the read or the launch.
            const fresh = await dependencies.claims.reclaimObservation?.(claim, operationOptions())
            if (fresh) {
              if (blocked(signal)) return releaseObservation(fresh)
              recorded = await writeObservation(fresh, update)
            }
          }
          if (recorded) {
            recordProgress(claim, true)
            if (update.state === 'needs-review') counts.needsReview += 1
          } else counts.conflicts += 1
        }

        async function processBatch(batch: readonly AgentTaskSchedulerClaim[], recovery: boolean) {
          const limit = Math.min(batch.length, batchSize)
          const errors: unknown[] = []
          let next = 0
          let stop = blocked(signal)
          try {
            while (!stop && next < limit) {
              // A slow lookup or preparation must not hide committed progress.
              // The driver publishes the final result once the tick completes.
              if (refreshPending) {
                refreshPending = false
                dependencies.onReconciledBeforeDispatch?.()
                stop = blocked(signal)
                if (stop) break
              }
              const claim = batch[next]
              // A recovered reservation needs authoritative absence before its
              // first dispatch. An interrupted or failed read is not absence.
              const snapshot = recovery ? await dependencies.runs.read(claim.runId, { signal }) : null
              stop = blocked(signal)
              if (stop) break
              next++ // From here only dispatch or observation owns this lease.
              if (!recovery || (!snapshot && claim.state === 'claimed')) stop = await dispatch(claim, recovery)
              else await observe(claim, snapshot)
              stop = blocked(signal) ?? stop
            }
          } catch (error) {
            errors.push(error)
          }
          // An interrupted batch must not hold unrelated work until expiry.
          // Each untouched claim has its own lease; one failed write cannot
          // prevent the others from yielding or hide the original failure.
          for (; next < limit; next++) {
            const claim = batch[next]
            try {
              if (claim.state === 'claimed') await releaseUnstarted(claim)
              else if (recovery) await releaseObservation(claim)
            } catch (error) { errors.push(error) }
          }
          if (errors.length === 1) throw errors[0]
          if (errors.length > 1) throw new AggregateError(errors, 'Multiple scheduled task batch errors.')
          return stop
        }

        let stop = await processBatch(await dependencies.claims.claimUnsettled(batchOptions()), true)
        stop = blocked(signal) ?? stop
        if (stop) return { kind: stop, ...counts }
        const due = await dependencies.claims.claimDue(batchOptions())
        counts.claimed = due.length
        // Claiming advances every plan cursor, even when there was nothing to
        // reconcile. Publish the batch once before the first slow preparation.
        refreshPending = due.length > 0
        stop = await processBatch(due, false)
        return { kind: blocked(signal) ?? stop ?? 'processed', ...counts }
      } finally {
        ticking = false
      }
    },
  }
}

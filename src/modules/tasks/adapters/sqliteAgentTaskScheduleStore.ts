import { throwIfAborted, type Clock, type IdGenerator } from '@/core'
import type { SqliteDatabaseProvider, SqliteExecutor } from '@/platform/storage'
import * as v from 'valibot'
import { AgentTaskExecutionPlanConflictError, MAX_AGENT_TASK_EXECUTION_PLANS } from '../application/agentTaskExecutionPlans'
import type { AgentTaskScheduleWakeupOptions } from '../application/agentTaskScheduleDriver'
import { AGENT_TASK_PREPARATION_FAILURES, isAgentTaskPreparationFailure, isTerminalScheduleClaim } from '../application/agentTaskScheduler'
import type {
  AgentTaskBindingFailure, AgentTaskDispatchBinding,
  AgentTaskPreparationFailure, AgentTaskScheduleLatestOccurrence, AgentTaskScheduleOccurrenceSnapshot, AgentTaskScheduleReadPort,
  AgentTaskSchedulerBatchOptions, AgentTaskSchedulerClaim, AgentTaskSchedulerClaimUpdate,
  AgentTaskSchedulerClaimsPort, AgentTaskSchedulerOccurrence, AgentTaskSchedulerOperationOptions,
} from '../application/agentTaskScheduler'
import { applyAgentTaskScheduleMigrations, CLAIM_SCOPE } from './sqliteAgentTaskScheduleSchema'

export type SqliteAgentTaskScheduleOccurrence = AgentTaskSchedulerOccurrence

/** All callbacks operate on the supplied transaction, in the same SQLite file.
 * An AsyncStorage reminder repository cannot implement this atomic contract.
 * Only explicitly enabled execution plans may produce due occurrences.
 */
export interface SqliteAgentTaskSchedulePlansPort {
  /** Read the earliest enabled unclaimed occurrence, including future dates,
   * with the same history/unsettled exclusions as listDue. Never advance it. */
  nextDueAt(transaction: SqliteExecutor, options: AgentTaskSchedulerOperationOptions): Promise<number | null>
  /** Exclude plans with unsettled claims and already claimed occurrences in SQL
   * before applying LIMIT, so a paused overdue plan cannot hide other plans. */
  listDue(transaction: SqliteExecutor, options: AgentTaskSchedulerBatchOptions): Promise<readonly SqliteAgentTaskScheduleOccurrence[]>
  /** Rechecks plan revision/admission and advances once/daily/weekly nextDueAt.
   * False means no change. Failure rolls back both advancement and the claim. */
  advance(transaction: SqliteExecutor, occurrence: SqliteAgentTaskScheduleOccurrence, options: AgentTaskSchedulerOperationOptions): Promise<boolean>
  /** Only before launch. Correct skipped future dates for the same plan revision
   * without replaying the claimed occurrence or postponing another due date.
   * Return whether the binding is still admitted, even if no correction was needed. */
  restoreSkippedDates(transaction: SqliteExecutor, occurrence: SqliteAgentTaskScheduleOccurrence, options: AgentTaskSchedulerOperationOptions): Promise<boolean>
  isAdmitted(transaction: SqliteExecutor, occurrence: SqliteAgentTaskScheduleOccurrence,
    options: AgentTaskSchedulerOperationOptions & { readonly requireConsumedOnce?: true }): Promise<boolean>
}

export interface SqliteAgentTaskScheduleStore extends AgentTaskSchedulerClaimsPort, AgentTaskScheduleReadPort {
  reclaimPrepared: NonNullable<AgentTaskSchedulerClaimsPort['reclaimPrepared']>
  reclaimObservation: NonNullable<AgentTaskSchedulerClaimsPort['reclaimObservation']>
  releaseObservation: NonNullable<AgentTaskSchedulerClaimsPort['releaseObservation']>
  releaseUnstartedDispatch: NonNullable<AgentTaskSchedulerClaimsPort['releaseUnstartedDispatch']>
  settlePreparationFailure: NonNullable<AgentTaskSchedulerClaimsPort['settlePreparationFailure']>
  /** A bounded snapshot lets one lifecycle/event reconcile the entire initial
   * collection without repeatedly polling old pauses or unknown run states. */
  readRecoveryClaimIds(options: AgentTaskSchedulerOperationOptions): Promise<readonly string[]>
  /** A deadline requests foreground reconciliation only; observation acquires
   * no claim, and grants no replay, resume or approval authority. */
  readNextWakeAt(options: AgentTaskScheduleWakeupOptions): Promise<number | null>
  /** Inspection does not claim dispatch authority. */
  readOccurrence(id: string): Promise<AgentTaskScheduleOccurrenceSnapshot | null>
  /** Explicit withdrawal of an observed reservation only. Never controls a dispatched run. */
  withdrawClaimedOnce(expected: AgentTaskSchedulerClaim, options: AgentTaskSchedulerOperationOptions): Promise<AgentTaskScheduleOccurrenceSnapshot>
}

// All dispatchers sharing this database must respect the same upper bound.
// A shorter local lease never shortens a peer's valid reservation.
const maximumLeaseMs = 60_000
const states = ['claimed', 'dispatching', 'accepted', 'needs-review', 'running', 'paused',
  'awaiting-confirmation', 'succeeded', 'failed', 'cancelled'] as const
const identifier = v.pipe(v.string(), v.minLength(1), v.maxLength(512))
const latestPlanIds = v.pipe(
  v.array(v.pipe(identifier, v.check(value => !!value.trim()))),
  v.maxLength(MAX_AGENT_TASK_EXECUTION_PLANS),
  v.check(values => new Set(values).size === values.length),
)
const positiveInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(1))
const timestamp = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const rowSchema = v.object({
  id: identifier, planId: identifier, occurrenceId: identifier,
  runId: v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/)),
  planRevision: positiveInteger, dueAt: timestamp, revision: positiveInteger, recoveryOrder: positiveInteger,
  state: v.picklist(states), leaseOwner: v.nullable(identifier), leaseExpiresAt: v.nullable(timestamp),
  reason: v.nullable(v.picklist(['missing-run', 'run-id-mismatch', 'launch-unconfirmed', 'plan-unavailable', ...AGENT_TASK_PREPARATION_FAILURES])),
})
type ClaimRow = v.InferOutput<typeof rowSchema>

export class AgentTaskSchedulePersistenceDataError extends Error {
  constructor() { super('A persisted scheduled task occurrence is invalid.'); this.name = 'AgentTaskSchedulePersistenceDataError' }
}

function parseRow(value: unknown): ClaimRow {
  const result = v.safeParse(rowSchema, value)
  if (!result.success || ((result.output.leaseOwner === null) !== (result.output.leaseExpiresAt === null))) {
    throw new AgentTaskSchedulePersistenceDataError()
  }
  return result.output
}

function projectClaim(row: ClaimRow): AgentTaskSchedulerClaim {
  return Object.freeze({ id: row.id, planId: row.planId, occurrenceId: row.occurrenceId,
    runId: row.runId, revision: row.revision, state: row.state })
}

function occurrence(row: ClaimRow): SqliteAgentTaskScheduleOccurrence {
  return { planId: row.planId, planRevision: row.planRevision, occurrenceId: row.occurrenceId, dueAt: row.dueAt }
}

function snapshot(row: ClaimRow): AgentTaskScheduleOccurrenceSnapshot {
  return { claim: projectClaim(row), occurrence: occurrence(row), reason: row.reason }
}

export function createSqliteAgentTaskScheduleStore(
  provider: SqliteDatabaseProvider,
  plans: SqliteAgentTaskSchedulePlansPort,
  options: {
    readonly ownerId: string
    readonly leaseMs?: number
    readonly ids: IdGenerator
    readonly clock?: Clock
    readonly newRunsEnabled?: boolean
    /** Use the supplied transaction only. A read error is not proof of absence. */
    readonly checkDispatchBinding?: (transaction: SqliteExecutor, binding: AgentTaskDispatchBinding,
      signal?: AbortSignal) => Promise<AgentTaskBindingFailure | undefined>
  },
): SqliteAgentTaskScheduleStore {
  v.parse(identifier, options.ownerId)
  const { leaseMs = maximumLeaseMs } = options
  v.parse(v.pipe(positiveInteger, v.maxValue(maximumLeaseMs)), leaseMs)
  // In a rollback build preserve due cursors and pre-dispatch reservations.
  // Keep observing anything that could have launched. Apply the same filter
  // before LIMIT and to deadlines so deferred work cannot starve or spin recovery.
  const newRunsEnabled = options.newRunsEnabled !== false
  const unsettled = `SELECT * FROM agent_task_schedule_claims WHERE state NOT IN ('succeeded', 'failed', 'cancelled')`
    + (newRunsEnabled ? '' : " AND state <> 'claimed'")
  let initialized: Promise<void> | undefined
  async function database() {
    const value = await provider.get()
    initialized ??= applyAgentTaskScheduleMigrations(value, [{ scope: CLAIM_SCOPE, version: 1,
      name: 'scheduled-occurrences-and-dispatch-claims', async up(transaction) {
        await transaction.exec(`
          CREATE TABLE IF NOT EXISTS agent_task_schedule_claims (
            id TEXT PRIMARY KEY NOT NULL,
            planId TEXT NOT NULL,
            planRevision INTEGER NOT NULL CHECK (planRevision > 0),
            occurrenceId TEXT NOT NULL,
            runId TEXT NOT NULL UNIQUE,
            dueAt INTEGER NOT NULL CHECK (dueAt >= 0),
            revision INTEGER NOT NULL CHECK (revision > 0),
            recoveryOrder INTEGER NOT NULL UNIQUE CHECK (recoveryOrder > 0 AND recoveryOrder <= 9007199254740991),
            state TEXT NOT NULL CHECK (state IN ('claimed', 'dispatching', 'accepted', 'needs-review',
              'running', 'paused', 'awaiting-confirmation', 'succeeded', 'failed', 'cancelled')),
            leaseOwner TEXT,
            leaseExpiresAt INTEGER,
            reason TEXT,
            UNIQUE (planId, occurrenceId),
            CHECK ((leaseOwner IS NULL) = (leaseExpiresAt IS NULL))
          );
          CREATE UNIQUE INDEX IF NOT EXISTS agent_task_schedule_one_unsettled_plan
            ON agent_task_schedule_claims (planId) WHERE state NOT IN ('succeeded', 'failed', 'cancelled');
          CREATE INDEX IF NOT EXISTS agent_task_schedule_recovery
            ON agent_task_schedule_claims (recoveryOrder, leaseExpiresAt)
            WHERE state NOT IN ('succeeded', 'failed', 'cancelled');
        `)
      } }, { scope: CLAIM_SCOPE, version: 2,
      name: 'latest-occurrence-per-plan', async up(transaction) {
        await transaction.exec(`CREATE INDEX IF NOT EXISTS agent_task_schedule_latest_plan
          ON agent_task_schedule_claims (planId, dueAt DESC, id DESC)`)
      } }, { scope: CLAIM_SCOPE, version: 3,
      name: 'latest-occurrence-per-plan-revision', async up(transaction) {
        await transaction.exec(`CREATE INDEX IF NOT EXISTS agent_task_schedule_latest_revision
          ON agent_task_schedule_claims (planId, planRevision DESC, dueAt DESC, id DESC)`)
      } }, { scope: CLAIM_SCOPE, version: 4,
      name: 'scheduled-agent-failure-reason', async up() {
        // Older readers reject agent-unavailable. Fence downgrades without rewriting receipts.
      } }, { scope: CLAIM_SCOPE, version: 5,
      name: 'scheduled-conversation-failure-reason', async up() {
        // Older readers reject conversation-unavailable. Existing claims keep their original reason.
      } }, { scope: CLAIM_SCOPE, version: 6,
      name: 'scheduled-conversation-scope-failure-reason', async up() {
        // Fence readers that do not recognize conversation-scope-changed, without rewriting older receipts.
      } }]).catch(error => { initialized = undefined; throw error })
    await initialized
    return value
  }
  function leaseUntil(now: number) {
    return v.parse(timestamp, now + leaseMs)
  }
  function checkBatch(input: AgentTaskSchedulerBatchOptions) {
    throwIfAborted(input.signal)
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 32) throw new RangeError('Scheduled task batch limit must be between 1 and 32.')
    v.parse(timestamp, input.now)
  }
  function transactionInput<T extends AgentTaskSchedulerOperationOptions>(request: T) {
    throwIfAborted(request.signal)
    // SQLite serializes owners, not the wall clock. For a single claim sample
    // after the last binding read, immediately before testing the lease.
    return options.clock ? { ...request, now: v.parse(timestamp, options.clock.now()) } : request
  }
  async function nextRecoveryOrder(transaction: SqliteExecutor) {
    const row = await transaction.getFirst<{ next: number }>(
      'SELECT COALESCE(MAX(recoveryOrder), 0) + 1 AS next FROM agent_task_schedule_claims',
    )
    if (!row) throw new AgentTaskSchedulePersistenceDataError()
    return v.parse(positiveInteger, row.next)
  }
  async function recoveryRows(transaction: SqliteExecutor, signal?: AbortSignal): Promise<readonly ClaimRow[]> {
    const rows = await transaction.getAll<ClaimRow>(`${unsettled} LIMIT ?`, [MAX_AGENT_TASK_EXECUTION_PLANS + 1])
    throwIfAborted(signal)
    if (rows.length > MAX_AGENT_TASK_EXECUTION_PLANS) throw new AgentTaskSchedulePersistenceDataError()
    return rows.map(parseRow)
  }
  async function matchingClaim(transaction: SqliteExecutor, expected: AgentTaskSchedulerClaim) {
    const raw = await transaction.getFirst<ClaimRow>('SELECT * FROM agent_task_schedule_claims WHERE id = ?', [expected.id])
    if (!raw) return undefined
    const row = parseRow(raw)
    if (row.revision !== expected.revision || row.state !== expected.state || row.planId !== expected.planId
      || row.occurrenceId !== expected.occurrenceId || row.runId !== expected.runId) return undefined
    return row
  }
  async function ownedClaim(transaction: SqliteExecutor, expected: AgentTaskSchedulerClaim) {
    if (!newRunsEnabled && expected.state === 'claimed') return undefined
    const row = await matchingClaim(transaction, expected)
    if (!row || row.leaseOwner !== options.ownerId || row.leaseExpiresAt === null || isTerminalScheduleClaim(row.state)) return undefined
    return { row, expiresAt: row.leaseExpiresAt }
  }
  async function reclaimExpired(expected: AgentTaskSchedulerClaim, request: AgentTaskSchedulerOperationOptions) {
    throwIfAborted(request.signal)
    v.parse(timestamp, request.now)
    return (await database()).transaction(async transaction => {
      throwIfAborted(request.signal)
      const owned = await ownedClaim(transaction, expected)
      if (!owned) return undefined
      // An undispatched reservation still needs current plan authority. After
      // dispatch, even a disabled plan must retain its fixed run's result.
      if (owned.row.state === 'claimed' && !await plans.isAdmitted(transaction, occurrence(owned.row), request)) return undefined
      const input = transactionInput(request)
      if (owned.expiresAt > input.now || (owned.row.state === 'claimed' && owned.row.dueAt > input.now)) return undefined
      const expiresAt = leaseUntil(input.now)
      const next = parseRow({ ...owned.row, revision: owned.row.revision + 1, leaseExpiresAt: expiresAt })
      const result = await transaction.run(
        `UPDATE agent_task_schedule_claims SET revision = ?, leaseExpiresAt = ?
         WHERE id = ? AND revision = ? AND state = ? AND leaseOwner = ? AND leaseExpiresAt <= ?`,
        [next.revision, expiresAt, next.id, expected.revision, expected.state, options.ownerId, input.now],
      )
      throwIfAborted(input.signal)
      return result.changes === 1 ? projectClaim(next) : undefined
    })
  }

  async function finishUnstarted(expected: AgentTaskSchedulerClaim, request: AgentTaskSchedulerOperationOptions,
    outcome: 'release' | AgentTaskPreparationFailure) {
    throwIfAborted(request.signal)
    const release = outcome === 'release'
    if (expected.state !== (release ? 'dispatching' : 'claimed')) return false
    v.parse(timestamp, request.now)
    return (await database()).transaction(async transaction => {
      const owned = await ownedClaim(transaction, expected)
      if (!owned) return false
      // Expiry permits takeover, but only a new revision invalidates this
      // owner's proof of non-admission. Return no dispatch authority.
      const revoked = release && !await plans.isAdmitted(transaction, occurrence(owned.row), request)
      const input = transactionInput(request), { row } = owned
      const result = await transaction.run(`UPDATE agent_task_schedule_claims
        SET revision = ?, state = ?, reason = ?, leaseOwner = NULL, leaseExpiresAt = NULL
        WHERE id = ? AND revision = ? AND state = ? AND leaseOwner = ?`,
      [v.parse(positiveInteger, row.revision + 1), revoked ? 'cancelled' : release ? 'claimed' : 'failed',
        revoked ? 'plan-unavailable' : release ? null : outcome,
        row.id, row.revision, row.state, options.ownerId])
      throwIfAborted(input.signal)
      if (result.changes !== 1) return false
      if (!revoked && (input.now < owned.expiresAt - leaseMs || (row.state === 'claimed' && row.revision > 1))) {
        await plans.restoreSkippedDates(transaction, occurrence(row), input)
        throwIfAborted(input.signal)
      }
      return true
    })
  }

  return {
    async withdrawClaimedOnce(expected, input) {
      throwIfAborted(input.signal)
      if (expected.state !== 'claimed') throw new AgentTaskExecutionPlanConflictError()
      return (await database()).transaction(async transaction => {
        // A user may revoke a live reservation, including one deferred by a
        // rollback build. Only the exact revision can win against beginDispatch.
        const row = await matchingClaim(transaction, expected)
        if (!row || !await plans.isAdmitted(transaction, occurrence(row), { ...input, requireConsumedOnce: true })) {
          throw new AgentTaskExecutionPlanConflictError()
        }
        const retired = parseRow({ ...row, revision: row.revision + 1, state: 'cancelled',
          leaseOwner: null, leaseExpiresAt: null, reason: 'plan-unavailable' })
        const result = await transaction.run(`UPDATE agent_task_schedule_claims
          SET revision = ?, state = 'cancelled', reason = 'plan-unavailable', leaseOwner = NULL, leaseExpiresAt = NULL
          WHERE id = ? AND revision = ? AND state = 'claimed'`, [retired.revision, row.id, row.revision])
        throwIfAborted(input.signal)
        if (result.changes !== 1) throw new AgentTaskExecutionPlanConflictError()
        return snapshot(retired)
      })
    },
    async readRecoveryClaimIds(input) {
      throwIfAborted(input.signal)
      v.parse(timestamp, input.now)
      const value = await database()
      throwIfAborted(input.signal)
      return value.transaction(async transaction => {
        throwIfAborted(input.signal)
        return (await recoveryRows(transaction, input.signal)).map(row => row.id)
      })
    },
    async readNextWakeAt(input) {
      throwIfAborted(input.signal)
      v.parse(timestamp, input.now)
      const recoveryIds = new Set(v.parse(v.pipe(v.array(identifier), v.maxLength(MAX_AGENT_TASK_EXECUTION_PLANS)),
        input.recoveryClaimIds === undefined ? [] : input.recoveryClaimIds))
      const value = await database()
      throwIfAborted(input.signal)
      return value.transaction(async transaction => {
        throwIfAborted(input.signal)
        const dueAt = newRunsEnabled ? await plans.nextDueAt(transaction, input) : null
        throwIfAborted(input.signal)
        const deadline = v.safeParse(v.nullable(timestamp), dueAt)
        if (!deadline.success) throw new AgentTaskSchedulePersistenceDataError()
        const rows = await recoveryRows(transaction, input.signal)
        let earliest = deadline.output
        for (const row of rows) {
          // An expired lease still needs reconciliation, even if it expired
          // between the last tick and this read and the claim is now future.
          const wakeAt = row.leaseExpiresAt !== null ? Math.min(row.leaseExpiresAt, input.now + maximumLeaseMs)
            : row.state === 'claimed' ? row.dueAt : recoveryIds.has(row.id) ? input.now : null
          if (wakeAt !== null) earliest = earliest === null ? wakeAt : Math.min(earliest, wakeAt)
        }
        return earliest === null ? null : Math.max(input.now, earliest)
      })
    },
    async claimDue(request) {
      checkBatch(request)
      if (!newRunsEnabled) return []
      const value = await database()
      return value.transaction(async transaction => {
        const input = transactionInput(request), expiresAt = leaseUntil(input.now)
        const candidates = await plans.listDue(transaction, input)
        const claimed: AgentTaskSchedulerClaim[] = []
        // The transaction serializes writers. Only successful claims consume an order.
        let firstRecoveryOrder: number | undefined
        for (const candidate of candidates.slice(0, input.limit)) {
          throwIfAborted(input.signal)
          if (candidate.dueAt > input.now) continue
          const existing = await transaction.getFirst<{ blocked: number }>(`
            SELECT 1 AS blocked WHERE EXISTS (SELECT 1 FROM agent_task_schedule_claims
              WHERE planId = ? AND state NOT IN ('succeeded', 'failed', 'cancelled'))
              OR EXISTS (SELECT 1 FROM agent_task_schedule_claims WHERE planId = ? AND occurrenceId = ?)
          `, [candidate.planId, candidate.planId, candidate.occurrenceId])
          if (existing) continue
          throwIfAborted(input.signal)
          if (!await plans.advance(transaction, candidate, input)) continue
          throwIfAborted(input.signal)
          firstRecoveryOrder ??= await nextRecoveryOrder(transaction)
          const row = parseRow({ ...candidate, id: options.ids.next('schedule-claim'),
            runId: options.ids.next('scheduled-run'), revision: 1, state: 'claimed',
            recoveryOrder: firstRecoveryOrder + claimed.length,
            leaseOwner: options.ownerId, leaseExpiresAt: expiresAt, reason: null })
          await transaction.run(`
            INSERT INTO agent_task_schedule_claims
              (id, planId, planRevision, occurrenceId, runId, dueAt, revision, recoveryOrder, state, leaseOwner, leaseExpiresAt, reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [row.id, row.planId, row.planRevision, row.occurrenceId, row.runId, row.dueAt,
            row.revision, row.recoveryOrder, row.state, row.leaseOwner, row.leaseExpiresAt, row.reason])
          throwIfAborted(input.signal)
          claimed.push(projectClaim(row))
        }
        return claimed
      })
    },
    async claimUnsettled(request) {
      checkBatch(request)
      const value = await database()
      return value.transaction(async transaction => {
        const input = transactionInput(request), expiresAt = leaseUntil(input.now)
        // A rollback can put undispatched work back in the future. It must not
        // consume a recovery slot, but still retire it if an edit revoked its
        // binding so it cannot block a replacement with an earlier deadline.
        const available = `${unsettled} AND (leaseOwner IS NULL OR leaseExpiresAt <= ?)`
        const latestExpiry = Math.min(Number.MAX_SAFE_INTEGER, input.now + maximumLeaseMs)
        const rows = await transaction.getAll<ClaimRow>(`
          SELECT * FROM (${available} AND (state <> 'claimed' OR dueAt <= ?) ORDER BY recoveryOrder LIMIT ?)
          UNION ALL
          ${available} AND state = 'claimed' AND dueAt > ?
          UNION ALL
          ${unsettled} AND leaseExpiresAt > ? LIMIT ?
        `, [input.now, input.now, input.limit, input.now, input.now, latestExpiry, MAX_AGENT_TASK_EXECUTION_PLANS + 1])
        if (rows.length > MAX_AGENT_TASK_EXECUTION_PLANS) throw new AgentTaskSchedulePersistenceDataError()
        const claimed: AgentTaskSchedulerClaim[] = []
        let firstRecoveryOrder: number | undefined
        for (const raw of rows) {
          const row = parseRow(raw)
          throwIfAborted(input.signal)
          if (row.leaseExpiresAt !== null && row.leaseExpiresAt > latestExpiry) {
            // Keep the owner, revision and dispatch barrier. Even a crashed
            // process gets one full lease; another restart cannot extend it.
            const capped = await transaction.run(`UPDATE agent_task_schedule_claims SET leaseExpiresAt = ?
              WHERE id = ? AND revision = ? AND leaseOwner = ? AND leaseExpiresAt = ?`,
            [latestExpiry, row.id, row.revision, row.leaseOwner, row.leaseExpiresAt])
            throwIfAborted(input.signal)
            if (capped.changes === 1 && row.state === 'claimed') {
              await plans.restoreSkippedDates(transaction, occurrence(row), input)
              throwIfAborted(input.signal)
            }
            continue
          }
          // Only claimed is known not to have crossed the dispatch barrier.
          // Retire revoked work after its lease ends, in the same transaction
          // as admission observation. Unknown external effects are not cancelled.
          const future = row.state === 'claimed' && row.dueAt > input.now
          const admitted = row.state !== 'claimed' || (future
            ? await plans.restoreSkippedDates(transaction, occurrence(row), input)
            : await plans.isAdmitted(transaction, occurrence(row), input))
          throwIfAborted(input.signal)
          if (admitted === false) {
            const retired = parseRow({ ...row, revision: row.revision + 1, state: 'cancelled',
              leaseOwner: null, leaseExpiresAt: null, reason: 'plan-unavailable' })
            await transaction.run(`UPDATE agent_task_schedule_claims
              SET revision = ?, state = 'cancelled', reason = 'plan-unavailable', leaseOwner = NULL, leaseExpiresAt = NULL
              WHERE id = ? AND revision = ? AND state = 'claimed' AND (leaseOwner IS NULL OR leaseExpiresAt <= ?)`,
            [retired.revision, row.id, row.revision, input.now])
            throwIfAborted(input.signal)
            continue
          }
          if (future) {
            if (row.leaseExpiresAt !== null) {
              await transaction.run(`UPDATE agent_task_schedule_claims
                SET revision = revision + 1, leaseOwner = NULL, leaseExpiresAt = NULL
                WHERE id = ? AND revision = ? AND state = 'claimed' AND leaseExpiresAt <= ?`,
              [row.id, row.revision, input.now])
              throwIfAborted(input.signal)
            }
            continue
          }
          firstRecoveryOrder ??= await nextRecoveryOrder(transaction)
          const recoveryOrder = v.parse(positiveInteger, firstRecoveryOrder + claimed.length)
          const updated = await transaction.run(`
            UPDATE agent_task_schedule_claims SET revision = revision + 1, recoveryOrder = ?, leaseOwner = ?, leaseExpiresAt = ?
            WHERE id = ? AND revision = ? AND (leaseOwner IS NULL OR leaseExpiresAt <= ?)
          `, [recoveryOrder, options.ownerId, expiresAt, row.id, row.revision, input.now])
          throwIfAborted(input.signal)
          if (updated.changes === 1) claimed.push(projectClaim({ ...row, revision: row.revision + 1,
            recoveryOrder,
            leaseOwner: options.ownerId, leaseExpiresAt: expiresAt }))
        }
        return claimed
      })
    },
    async reclaimPrepared(expected, input) {
      throwIfAborted(input.signal)
      if (expected.state !== 'claimed') return undefined
      return reclaimExpired(expected, input)
    },
    reclaimObservation: reclaimExpired,
    async releaseObservation(expected) {
      if (expected.state === 'claimed' || isTerminalScheduleClaim(expected.state)) return false
      // No state transition or plan lookup: in particular, an uncertain
      // dispatch stays dispatching. A takeover or settled receipt wins the CAS.
      const result = await (await database()).run(
        `UPDATE agent_task_schedule_claims SET revision = ?, leaseOwner = NULL, leaseExpiresAt = NULL
         WHERE id = ? AND revision = ? AND state = ? AND leaseOwner = ?
           AND planId = ? AND occurrenceId = ? AND runId = ?`,
        [v.parse(positiveInteger, expected.revision + 1), expected.id, expected.revision, expected.state,
          options.ownerId, expected.planId, expected.occurrenceId, expected.runId],
      )
      return result.changes === 1
    },
    releaseUnstartedDispatch: (expected, request) => finishUnstarted(expected, request, 'release'),
    async settlePreparationFailure(expected, request, reason = 'preparation-failed') {
      return finishUnstarted(expected, request, v.parse(v.picklist(AGENT_TASK_PREPARATION_FAILURES), reason))
    },
    async compareAndSet(expected, update, request) {
      throwIfAborted(request.signal)
      v.parse(timestamp, request.now)
      const value = await database()
      return value.transaction(async transaction => {
        throwIfAborted(request.signal)
        const owned = await ownedClaim(transaction, expected)
        if (!owned) return undefined
        const { row } = owned
        const dispatch = update.state === 'dispatching'
        let refusal: AgentTaskBindingFailure | undefined
        if (dispatch) {
          if (row.state !== 'claimed' || !await plans.isAdmitted(transaction, occurrence(row), request)) return undefined
          if (update.dispatchBinding) {
            if (!options.checkDispatchBinding) throw new Error('Scheduled task dispatch binding check is unavailable')
            throwIfAborted(request.signal)
            refusal = await options.checkDispatchBinding(transaction, update.dispatchBinding, request.signal)
          }
        } else if (update.state === 'claimed' && row.state !== 'claimed' && row.state !== 'dispatching') return undefined
        // A confirmed unstarted dispatch may outlive an edit or pause. Settle
        // revoked work here instead of resurrecting an unusable reservation.
        const revoked = update.state === 'claimed' && !await plans.isAdmitted(transaction, occurrence(row), request)
        const input = transactionInput(request)
        if (owned.expiresAt <= input.now || (dispatch && row.dueAt > input.now)) return undefined
        const rolledBack = input.now < owned.expiresAt - leaseMs
        const retainedLease = dispatch && !refusal
        const next = parseRow({ ...row, revision: row.revision + 1, state: revoked ? 'cancelled' : refusal ? 'failed' : update.state,
          reason: revoked ? 'plan-unavailable' : refusal ?? update.reason ?? null,
          leaseOwner: retainedLease ? row.leaseOwner : null,
          leaseExpiresAt: retainedLease ? Math.min(owned.expiresAt, input.now + leaseMs) : null })
        const result = await transaction.run(`
          UPDATE agent_task_schedule_claims SET revision = ?, state = ?, reason = ?, leaseOwner = ?, leaseExpiresAt = ?
          WHERE id = ? AND revision = ? AND leaseOwner = ? AND leaseExpiresAt > ?
        `, [next.revision, next.state, next.reason, next.leaseOwner, next.leaseExpiresAt,
          row.id, row.revision, options.ownerId, input.now])
        throwIfAborted(input.signal)
        if (result.changes !== 1) return undefined
        // The claim may have skipped dates using a fast clock. A recovered
        // reservation has a new lease, so it cannot prove the original time.
        const unstarted = dispatch || update.state === 'claimed'
          || (isAgentTaskPreparationFailure(update) && (row.state === 'claimed' || row.state === 'dispatching'))
        if (unstarted && !revoked && (rolledBack || (row.state === 'claimed' && row.revision > 1))) {
          await plans.restoreSkippedDates(transaction, occurrence(row), input)
          throwIfAborted(input.signal)
        }
        return projectClaim(next)
      })
    },
    async readOccurrence(id) {
      const raw = await (await database()).getFirst<ClaimRow>('SELECT * FROM agent_task_schedule_claims WHERE id = ?', [id])
      return raw ? snapshot(parseRow(raw)) : null
    },
    async listLatestOccurrences(input) {
      throwIfAborted(input.signal)
      const planIds = v.parse(latestPlanIds, input.planIds)
      if (!planIds.length) return []
      const value = await database()
      throwIfAborted(input.signal)
      // The partial unique index allows at most one unsettled claim per plan.
      // Two indexed entries suffice to keep its last result in the same read.
      // Rank before LIMIT: older revisions can have arbitrarily many later deadlines.
      const revisionFirst = input.order === 'plan-revision'
      const index = revisionFirst ? 'agent_task_schedule_latest_revision' : 'agent_task_schedule_latest_plan'
      const order = (alias: 'latest' | 'selected') => (revisionFirst ? `${alias}.planRevision DESC, ` : '')
        + `${alias}.dueAt DESC, ${alias}.id DESC`
      const rows = await value.getAll<ClaimRow>(`WITH requested(planId, position) AS (
        VALUES ${planIds.map((_, index) => `(?, ${index})`).join(', ')}
      ) SELECT selected.* FROM requested
        JOIN agent_task_schedule_claims AS selected ON selected.id IN (
          SELECT latest.id FROM agent_task_schedule_claims AS latest INDEXED BY ${index}
          WHERE latest.planId = requested.planId ORDER BY ${order('latest')} LIMIT 2
        ) ORDER BY requested.position, ${order('selected')}`, planIds, input.signal)
      throwIfAborted(input.signal)
      const latest = new Map<string, AgentTaskScheduleLatestOccurrence>()
      for (const raw of rows) {
        const current = latest.get(raw.planId)
        if (!current) {
          const row = parseRow(raw), result = snapshot(row)
          // Expiry permits another owner to reconcile; it is not itself a result.
          latest.set(row.planId, row.leaseOwner !== null && !isTerminalScheduleClaim(row.state)
            ? { ...result, observationPending: true } : result)
        } else if (!isTerminalScheduleClaim(current.claim.state) && raw.planRevision === current.occurrence.planRevision) {
          latest.set(raw.planId, { ...current, previousResult: snapshot(parseRow(raw)) })
        }
      }
      return [...latest.values()]
    },
  }
}

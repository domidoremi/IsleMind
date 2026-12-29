import { expect, jest, test } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { createAgentTaskScheduler, type AgentTaskSchedulerClaimsPort,
  type AgentTaskSchedulerOperationOptions, type AgentTaskSchedulerRunSnapshot } from '../application/agentTaskScheduler'
import { createSqliteAgentTaskScheduleStore, AgentTaskSchedulePersistenceDataError,
  type SqliteAgentTaskSchedulePlansPort } from './sqliteAgentTaskScheduleStore'
import { createSqliteAgentTaskScheduleDataReset } from './sqliteAgentTaskScheduleDataReset'

interface NativeDatabase {
  exec(sql: string): void
  query(sql: string): {
    run(...values: readonly SqliteValue[]): { changes: number; lastInsertRowid: number | bigint }
    get(...values: readonly SqliteValue[]): unknown
    all(...values: readonly SqliteValue[]): readonly unknown[]
  }
  close(): void
}

function fixture() {
  const { Database } = require('bun:sqlite') as { Database: new (path: string) => NativeDatabase }
  const directory = mkdtempSync(join(tmpdir(), 'islemind-schedule-store-'))
  let native: NativeDatabase
  const open = () => {
    native = new Database(join(directory, 'schedules.db'))
    native.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  }
  open()
  native!.exec(`CREATE TABLE schedule_test_plans (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, dueAt INTEGER, repeatMs INTEGER, enabled INTEGER NOT NULL
  )`)
  let runFailure: ((sql: string) => Error | undefined) | undefined
  let execFailure: ((sql: string) => Error | undefined) | undefined
  let readFailure: ((sql: string, values: readonly SqliteValue[]) => Error | undefined) | undefined
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql); const failure = execFailure?.(sql); if (failure) throw failure },
    async run(sql, values = []) {
      const failure = runFailure?.(sql); if (failure) throw failure
      const result = native.query(sql).run(...values)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      const failure = readFailure?.(sql, values); if (failure) throw failure
      return native.query(sql).get(...values) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      const failure = readFailure?.(sql, values); if (failure) throw failure
      return native.query(sql).all(...values) as readonly Row[]
    },
  }
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <Value,>(work: () => Promise<Value>): Promise<Value> => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  const transactionEvents: string[] = []
  const database: SqliteDatabase = {
    exec: sql => enqueue(() => executor.exec(sql)),
    run: (sql, values) => enqueue(() => executor.run(sql, values)),
    getFirst: (sql, values) => enqueue(() => executor.getFirst(sql, values)),
    getAll: (sql, values) => enqueue(() => executor.getAll(sql, values)),
    transaction: work => enqueue(async () => {
      transactionEvents.push('begin')
      native.exec('BEGIN IMMEDIATE')
      try { const result = await work(executor); native.exec('COMMIT'); transactionEvents.push('commit'); return result }
      catch (error) { native.exec('ROLLBACK'); transactionEvents.push('rollback'); throw error }
    }),
  }
  const advance = async (transaction: SqliteExecutor, plan: { planId: string; planRevision: number; dueAt: number }) => {
    const updated = await transaction.run(`
      UPDATE schedule_test_plans SET dueAt = CASE WHEN repeatMs IS NULL THEN NULL ELSE dueAt + repeatMs END
      WHERE id = ? AND revision = ? AND dueAt = ? AND enabled = 1
    `, [plan.planId, plan.planRevision, plan.dueAt])
    return updated.changes === 1
  }
  const isAdmitted = async (transaction: SqliteExecutor, plan: { planId: string; planRevision: number }) =>
    !!await transaction.getFirst('SELECT id FROM schedule_test_plans WHERE id = ? AND revision = ? AND enabled = 1',
      [plan.planId, plan.planRevision])
  const plans = {
    nextDueAt: jest.fn(async (transaction: SqliteExecutor, _input: AgentTaskSchedulerOperationOptions) => {
      const row = await transaction.getFirst<{ nextDueAt: number | null }>(`
        SELECT MIN(p.dueAt) AS nextDueAt FROM schedule_test_plans p
        WHERE p.enabled = 1 AND p.dueAt IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM agent_task_schedule_claims c WHERE c.planId = p.id
            AND (c.state NOT IN ('succeeded', 'failed', 'cancelled') OR c.occurrenceId = p.id || ':' || p.dueAt))
      `)
      return row!.nextDueAt
    }),
    listDue: jest.fn(async (transaction: SqliteExecutor, input: { now: number; limit: number }) => {
      // The real SQL fixture enforces exclusion BEFORE LIMIT. Calendar policy
      // belongs to the future product plan owner, not this fixed-interval fixture.
      const rows = await transaction.getAll<{ planId: string; planRevision: number; occurrenceId: string; dueAt: number }>(`
        SELECT p.id AS planId, p.revision AS planRevision, p.id || ':' || p.dueAt AS occurrenceId, p.dueAt
        FROM schedule_test_plans p WHERE p.enabled = 1 AND p.dueAt <= ?
        AND NOT EXISTS (SELECT 1 FROM agent_task_schedule_claims c WHERE c.planId = p.id
          AND (c.state NOT IN ('succeeded', 'failed', 'cancelled') OR c.occurrenceId = p.id || ':' || p.dueAt))
        ORDER BY p.dueAt, p.id LIMIT ?
      `, [input.now, input.limit])
      return rows
    }),
    advance: jest.fn(advance),
    // The fixture's fixed interval never skips dates; only admission needs checking.
    restoreSkippedDates: jest.fn(isAdmitted),
    isAdmitted: jest.fn(isAdmitted),
  } satisfies SqliteAgentTaskSchedulePlansPort
  let sequence = 0
  const store = (ownerId = 'dispatcher-a', leaseMs = 100, clock?: { now(): number }, newRunsEnabled = true) => createSqliteAgentTaskScheduleStore(
    { get: async () => database }, plans, { ownerId, leaseMs, clock, newRunsEnabled, ids: { next: prefix => `${prefix}-${++sequence}` } },
  )
  const runs = new Map<string, AgentTaskSchedulerRunSnapshot>()
  const read = jest.fn(async (runId: string) => runs.get(runId) ?? null)
  const launch = jest.fn(async ({ runId }: { runId: string }) => { runs.set(runId, { runId, status: 'running' }); return { runId } })
  const scheduler = (claims: AgentTaskSchedulerClaimsPort, now: () => number = () => 1_000, batchSize = 8) =>
    createAgentTaskScheduler({ clock: { now }, claims, runs: { read, launch }, isActive: () => true, isForeground: () => true, batchSize })
  return { database, plans, advance, store, runs, read, launch, scheduler, transactionEvents,
    seed: (id = 'plan', dueAt = 1_000, repeatMs: number | null = null) => database.run(
      'INSERT INTO schedule_test_plans VALUES (?, 1, ?, ?, 1)', [id, dueAt, repeatMs]),
    dueAt: async (id = 'plan') => (await database.getFirst<{ dueAt: number | null }>(
      'SELECT dueAt FROM schedule_test_plans WHERE id = ?', [id]))?.dueAt,
    rows: () => database.getAll<{ id: string; planId: string; runId: string; state: string; revision: number; recoveryOrder: number }>(
      'SELECT * FROM agent_task_schedule_claims ORDER BY dueAt, id'),
    failRun: (failure?: typeof runFailure) => { runFailure = failure },
    failExec: (failure?: typeof execFailure) => { execFailure = failure },
    failRead: (failure?: typeof readFailure) => { readFailure = failure },
    reopen() { native.close(); open() },
    dispose() { native.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

for (const repeatMs of [null, 86_400_000, 7 * 86_400_000]) {
  test(`claim and plan advancement commit together for interval ${repeatMs ?? 'once'}`, async () => {
    const f = fixture()
    try {
      await f.seed('plan', 1_000, repeatMs)
      const [claim] = await f.store().claimDue({ now: 1_000, limit: 1 })
      expect(claim.state).toBe('claimed')
      expect(claim.occurrenceId).toBe('plan:1000')
      expect(await f.dueAt()).toBe(repeatMs === null ? null : 1_000 + repeatMs)
      expect((await f.rows()).length).toBe(1)
    } finally { f.dispose() }
  })
}

test('rollback excludes reservations before the recovery limit but retains a lost dispatch deadline', async () => {
  const f = fixture()
  try {
    await f.seed('a-reserved')
    await f.seed('b-dispatched')
    await f.seed('c-due', 1_001)
    const previous = f.store()
    const [reserved, second] = await previous.claimDue({ now: 1_000, limit: 2 })
    const dispatched = await previous.compareAndSet(second, { state: 'dispatching' }, { now: 1_000 })
    expect(dispatched?.state).toBe('dispatching')
    f.reopen()
    const rollback = f.store('dispatcher-a', 100, undefined, false)
    expect(await rollback.readRecoveryClaimIds({ now: 1_001 })).toEqual([second.id])
    expect(await rollback.readNextWakeAt({ now: 1_001 })).toBe(1_100)
    expect(await rollback.compareAndSet(reserved, { state: 'dispatching' }, { now: 1_001 })).toBeUndefined()
    expect(await rollback.reclaimPrepared(reserved, { now: 1_101 })).toBeUndefined()
    expect(await f.scheduler(rollback, () => 1_101, 1).tick()).toMatchObject({ claimed: 0, dispatched: 0, needsReview: 1 })
    expect(await rollback.readOccurrence(reserved.id)).toMatchObject({ claim: reserved })
    expect(await rollback.readOccurrence(second.id)).toMatchObject({ claim: { runId: second.runId, state: 'needs-review' } })
    expect(await rollback.readNextWakeAt({ now: 1_101 })).toBeNull()
    expect(await f.dueAt('c-due')).toBe(1_001)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('two dispatchers competing for a due occurrence retain one fixed run and advance once', async () => {
  const f = fixture()
  try {
    await f.seed('plan', 1_000, 100)
    const first = f.store('dispatcher-a'), second = f.store('dispatcher-b')
    const claims = await Promise.all([first.claimDue({ now: 1_000, limit: 1 }), second.claimDue({ now: 1_000, limit: 1 })])
    expect(claims.flat()).toHaveLength(1)
    expect(await f.dueAt()).toBe(1_100)
    expect(await f.rows()).toHaveLength(1)
  } finally { f.dispose() }
})

test('a claim insert failure rolls back the already advanced plan and permits a clean retry', async () => {
  const f = fixture()
  try {
    await f.seed('plan', 1_000, 100)
    const store = f.store(), failure = new Error('synthetic insert failure')
    f.failRun(sql => sql.includes('INSERT INTO agent_task_schedule_claims') ? failure : undefined)
    await expect(store.claimDue({ now: 1_000, limit: 1 })).rejects.toBe(failure)
    expect(await f.dueAt()).toBe(1_000)
    expect(await f.rows()).toHaveLength(0)
    f.failRun()
    expect(await store.claimDue({ now: 1_000, limit: 1 })).toHaveLength(1)
    expect(await f.dueAt()).toBe(1_100)
  } finally { f.dispose() }
})

test('a rolled-back initialization can retry without changing pre-existing plan data', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), failure = new Error('synthetic migration failure')
    let failed = false
    f.failExec(sql => {
      if (failed || !sql.includes('CREATE TABLE IF NOT EXISTS agent_task_schedule_claims')) return undefined
      failed = true
      return failure
    })
    await expect(store.claimDue({ now: 1_000, limit: 1 })).rejects.toBe(failure)
    expect(await f.dueAt()).toBe(1_000)
    expect(await store.claimDue({ now: 1_000, limit: 1 })).toHaveLength(1)
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM platform_schema_migrations WHERE scope = ?',
      ['agent-task-schedules'])).toEqual({ count: 6 })
  } finally { f.dispose() }
})

test.each([
  { scope: 'agent-task-schedules', version: 7, kind: 'claim' },
  { scope: 'agent-task-execution-plans', version: 4, kind: 'plan' },
])('a restarted dispatcher leaves expired leases and due plans untouched with a newer $kind schema', async ({ scope, version, kind }) => {
  const f = fixture()
  try {
    await f.seed('reserved')
    await f.store().claimDue({ now: 1_000, limit: 1 })
    await f.seed('due')
    await f.database.run(`INSERT INTO platform_schema_migrations (scope, version, name, appliedAt)
      VALUES (?, ?, 'synthetic future schema', 0)`, [scope, version])
    const before = await f.rows()
    f.reopen()
    const older = f.store('restarted')
    const error = `Unsupported scheduled task ${kind} schema`
    await expect(older.claimUnsettled({ now: 1_100, limit: 1 })).rejects.toThrow(error)
    await expect(older.claimDue({ now: 1_100, limit: 1 })).rejects.toThrow(error)
    expect(await f.rows()).toEqual(before)
    expect(await f.dueAt('due')).toBe(1_000)
  } finally { f.dispose() }
})

test('cancellation during plan advancement rolls back both the plan cursor and claim', async () => {
  const f = fixture()
  try {
    await f.seed('plan', 1_000, 100)
    const controller = new AbortController()
    f.plans.advance.mockImplementationOnce(async (transaction, candidate) => {
      const advanced = await f.advance(transaction, candidate)
      controller.abort()
      return advanced
    })
    await expect(f.store().claimDue({ now: 1_000, limit: 1, signal: controller.signal })).rejects.toThrow()
    expect(await f.dueAt()).toBe(1_000)
    expect(await f.rows()).toHaveLength(0)
  } finally { f.dispose() }
})

test('recovery excludes the live dispatcher, transfers an expired lease and rejects stale CAS', async () => {
  const f = fixture()
  try {
    await f.seed()
    const first = f.store('dispatcher-a'), second = f.store('dispatcher-b')
    const [original] = await first.claimDue({ now: 1_000, limit: 1 })
    expect(await second.compareAndSet(original, { state: 'dispatching' }, { now: 1_001 })).toBeUndefined()
    expect(await second.claimUnsettled({ now: 1_099, limit: 1 })).toHaveLength(0)
    const [recovered] = await second.claimUnsettled({ now: 1_100, limit: 1 })
    expect(recovered.runId).toBe(original.runId)
    expect(recovered.revision).toBeGreaterThan(original.revision)
    expect(await first.compareAndSet(original, { state: 'dispatching' }, { now: 1_100 })).toBeUndefined()
    const dispatching = await second.compareAndSet(recovered, { state: 'dispatching' }, { now: 1_100 })
    expect(dispatching?.state).toBe('dispatching')
    expect(await second.compareAndSet(recovered, { state: 'dispatching' }, { now: 1_100 })).toBeUndefined()
  } finally { f.dispose() }
})

test('clock correction keeps the original owner live for a full lease and does not renew on each observation', async () => {
  const f = fixture()
  try {
    await f.seed()
    const owner = f.store('live', 60_000), peer = f.store('peer')
    const [original] = await owner.claimDue({ now: 91_000, limit: 1 })
    expect(await peer.readNextWakeAt({ now: 1_000 })).toBe(61_000)
    expect(await f.rows()).toMatchObject([{ leaseExpiresAt: 151_000 }]) // read-only
    expect(await peer.claimUnsettled({ now: 1_000, limit: 1 })).toEqual([])
    expect(await f.rows()).toMatchObject([{ leaseExpiresAt: 61_000 }])
    expect(await peer.readNextWakeAt({ now: 1_000 })).toBe(61_000)
    expect(await peer.claimUnsettled({ now: 60_999, limit: 1 })).toEqual([])
    expect((await peer.readOccurrence(original.id))?.claim).toEqual(original)
    const dispatch = await owner.compareAndSet(original, { state: 'dispatching' }, { now: 60_999 })
    expect(dispatch?.runId).toBe(original.runId)
    expect(await peer.readNextWakeAt({ now: 60_999 })).toBe(61_000)
    expect(await f.scheduler(peer, () => 61_000).tick()).toMatchObject({ dispatched: 0, needsReview: 1 })
    expect((await peer.readOccurrence(original.id))?.claim.state).toBe('needs-review')
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('a queued recovery with a stale timestamp cannot shorten a newer valid lease', async () => {
  const f = fixture()
  try {
    await f.seed()
    const owner = f.store('live', 60_000), peer = f.store('peer', 100, { now: () => 91_001 })
    const [original] = await owner.claimDue({ now: 91_000, limit: 1 })
    expect(await peer.claimUnsettled({ now: 1_000, limit: 1 })).toEqual([])
    expect(await peer.readNextWakeAt({ now: 91_001 })).toBe(151_000)
    expect((await owner.compareAndSet(original, { state: 'dispatching' }, { now: 150_999 }))?.runId).toBe(original.runId)
  } finally { f.dispose() }
})

test('a rollback while recovery is queued cannot steal a new lease or keep the old fast-clock deadline', async () => {
  const f = fixture()
  try {
    await f.seed('fast')
    const owner = f.store('live', 60_000), peer = f.store('peer', 100, { now: () => 1_000 })
    const [fast] = await owner.claimDue({ now: 91_000, limit: 1 })
    await f.seed('corrected')
    const [live] = await owner.claimDue({ now: 1_000, limit: 1 })
    await f.seed('pending', 2_000)
    expect(await peer.claimDue({ now: 91_000, limit: 1 })).toEqual([])
    expect(await f.dueAt('pending')).toBe(2_000)
    expect(await peer.claimUnsettled({ now: 91_000, limit: 2 })).toEqual([])
    expect(await peer.readNextWakeAt({ now: 1_000 })).toBe(2_000)
    expect(await f.rows()).toMatchObject([
      { id: fast.id, leaseExpiresAt: 61_000 }, { id: live.id, leaseExpiresAt: 61_000 },
    ])
    expect((await owner.compareAndSet(live, { state: 'dispatching' }, { now: 1_001 }))?.runId).toBe(live.runId)
  } finally { f.dispose() }
})

test('the common lease ceiling is enforced and an invalid transaction clock cannot shorten a lease', async () => {
  const f = fixture()
  try {
    expect(() => f.store('owner', 60_001)).toThrow()
    await f.seed()
    await f.store('owner', 60_000).claimDue({ now: 91_000, limit: 1 })
    const peer = f.store('peer', 100, { now: () => Number.NaN })
    await expect(peer.claimUnsettled({ now: 1_000, limit: 1 })).rejects.toThrow()
    expect(await f.rows()).toMatchObject([{ leaseExpiresAt: 151_000 }])
  } finally { f.dispose() }
})

test('interrupting cursor correction rolls back the lease cap and allows retry', async () => {
  const f = fixture(), controller = new AbortController()
  try {
    await f.seed('daily', 1_000, 86_400_000)
    const [original] = await f.store().claimDue({ now: 86_401_000, limit: 1 })
    const peer = f.store('peer')
    f.plans.restoreSkippedDates.mockImplementationOnce(async () => { controller.abort(); return true })
    await expect(peer.claimUnsettled({ now: 1_000, limit: 1, signal: controller.signal })).rejects.toThrow()
    f.reopen()
    expect(await f.rows()).toMatchObject([{ leaseExpiresAt: 86_401_100 }])
    expect(await peer.claimUnsettled({ now: 1_000, limit: 1 })).toEqual([])
    expect((await peer.readOccurrence(original.id))?.claim).toEqual(original)
    expect(await peer.readNextWakeAt({ now: 1_000 })).toBe(61_000)
  } finally { f.dispose() }
})

test('an interrupted dispatch after a large clock correction is observed once without relaunching', async () => {
  const f = fixture()
  try {
    await f.seed()
    const owner = f.store(), [original] = await owner.claimDue({ now: 91_000, limit: 1 })
    await owner.compareAndSet(original, { state: 'dispatching' }, { now: 91_000 })
    f.reopen()
    const peer = f.store('peer')
    expect(await peer.claimUnsettled({ now: 1_000, limit: 1 })).toEqual([])
    expect(await peer.readNextWakeAt({ now: 1_000 })).toBe(61_000)
    f.runs.set(original.runId, { runId: original.runId, status: 'succeeded' })
    expect(await f.scheduler(peer, () => 61_000).tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect((await peer.readOccurrence(original.id))?.claim.state).toBe('succeeded')
    expect(f.launch).not.toHaveBeenCalled()
    expect(f.plans.restoreSkippedDates).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('a lease moved before a revoked deadline unblocks the replacement as soon as the lease expires', async () => {
  const f = fixture()
  try {
    await f.seed('future', 91_000)
    const [original] = await f.store().claimDue({ now: 91_000, limit: 1 })
    await f.database.run('UPDATE schedule_test_plans SET revision = 2, dueAt = 2000 WHERE id = ?', ['future'])
    const peer = f.store('peer')
    expect(await peer.claimUnsettled({ now: 1_000, limit: 1 })).toEqual([])
    expect(await peer.readNextWakeAt({ now: 1_000 })).toBe(61_000)
    // The timer read can straddle expiry even if the last tick did not.
    expect(await peer.claimUnsettled({ now: 60_999, limit: 1 })).toEqual([])
    expect(await peer.readNextWakeAt({ now: 61_000 })).toBe(61_000)
    expect(await f.scheduler(peer, () => 61_000).tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    expect((await peer.readOccurrence(original.id))?.claim.state).toBe('cancelled')
    expect(f.launch.mock.calls[0][0].runId).not.toBe(original.runId)
  } finally { f.dispose() }
})

test('after a corrected lease expires an admitted future claim waits for its deadline without polling', async () => {
  const f = fixture()
  try {
    await f.seed('future', 91_000)
    const [original] = await f.store().claimDue({ now: 91_000, limit: 1 })
    const peer = f.store('peer')
    expect(await peer.claimUnsettled({ now: 1_000, limit: 1 })).toEqual([])
    expect(await f.scheduler(peer, () => 61_000).tick()).toMatchObject({ dispatched: 0 })
    expect(await peer.readNextWakeAt({ now: 61_000, recoveryClaimIds: [original.id] })).toBe(91_000)
    expect(f.launch).not.toHaveBeenCalled()
    expect(await f.scheduler(peer, () => 91_000).tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    expect(f.launch.mock.calls[0][0].runId).toBe(original.runId)
  } finally { f.dispose() }
})

test('a queued dispatch must renew a lease that expired while waiting for SQLite', async () => {
  const f = fixture()
  let now = 1_000
  try {
    await f.seed()
    const store = f.store('owner', 100, { now: () => now })
    const [claim] = await store.claimDue({ now, limit: 1 })
    const ahead = f.database.transaction(async () => { now = 1_100 })
    const queued = store.compareAndSet(claim, { state: 'dispatching' }, { now })
    await ahead
    expect(await queued).toBeUndefined()
    expect((await store.readOccurrence(claim.id))?.claim).toEqual(claim)
    const fresh = await store.reclaimPrepared(claim, { now })
    if (!fresh) throw new Error('Expected a new claim revision')
    expect((await store.compareAndSet(fresh, { state: 'dispatching' }, { now }))?.runId).toBe(claim.runId)
  } finally { f.dispose() }
})

test('a clock rollback during the admission read cannot dispatch early or renew a live preparation', async () => {
  const f = fixture()
  let now = 1_000
  try {
    await f.seed()
    const store = f.store('owner', 100, { now: () => now })
    const [claim] = await store.claimDue({ now, limit: 1 })
    f.plans.isAdmitted.mockImplementationOnce(async () => { now = 999; return true })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now })).toBeUndefined()
    now = 1_099
    expect(await store.reclaimPrepared(claim, { now: 91_000 })).toBeUndefined()
    expect(await f.rows()).toMatchObject([{ revision: claim.revision, state: 'claimed', leaseExpiresAt: 1_100 }])
  } finally { f.dispose() }
})

test.each(['unavailable', 'read error', 'cancelled', 'clock rollback', 'expired', 'write error'] as const)(
  'a dispatch binding check cannot consume the claim on %s', async fault => {
    const f = fixture(), controller = new AbortController()
    let now = 1_000
    try {
      await f.seed()
      const dispatchBinding = { agentId: 'agent', agentDefinitionDigest: 'a'.repeat(64), conversationId: 'source', resourceRevision: 'original' }
      const store = createSqliteAgentTaskScheduleStore({ get: async () => f.database }, f.plans, {
        ownerId: 'owner', leaseMs: 100, ids: { next: kind => kind }, clock: { now: () => now },
        checkDispatchBinding: fault === 'unavailable' ? undefined : async (transaction, binding) => {
          expect(transaction).toBe(f.plans.isAdmitted.mock.calls[0][0])
          expect(binding).toEqual(dispatchBinding)
          if (fault === 'read error') throw new Error('Binding read failed')
          if (fault === 'cancelled') controller.abort()
          if (fault === 'clock rollback') now--
          if (fault === 'expired') now += 100
          return 'conversation-unavailable'
        },
      })
      const [claim] = await store.claimDue({ now, limit: 1 })
      if (fault === 'write error') f.failRun(sql => sql.includes('UPDATE agent_task_schedule_claims') ? new Error('Refusal write failed') : undefined)
      const result = store.compareAndSet(claim, { state: 'dispatching', dispatchBinding }, { now, signal: controller.signal })
      if (fault === 'clock rollback' || fault === 'expired') expect(await result).toBeUndefined()
      else if (fault === 'cancelled') await expect(result).rejects.toMatchObject({ name: 'AbortError' })
      else await expect(result).rejects.toThrow(fault === 'read error' ? 'Binding read failed'
        : fault === 'write error' ? 'Refusal write failed' : 'binding check is unavailable')
      expect(await store.readOccurrence(claim.id)).toMatchObject({ claim, reason: null })
      expect(await f.rows()).toMatchObject([{ state: 'claimed', leaseOwner: 'owner', leaseExpiresAt: 1_100 }])
    } finally { f.dispose() }
  },
)

test('an observation queued across expiry must renew from the current time before settlement', async () => {
  const f = fixture()
  let now = 1_000
  try {
    await f.seed()
    const store = f.store('owner', 100, { now: () => now })
    const [claim] = await store.claimDue({ now, limit: 1 })
    await store.compareAndSet(claim, { state: 'accepted' }, { now })
    const [read] = await store.claimUnsettled({ now, limit: 1 })
    now = 1_100
    expect(await store.compareAndSet(read, { state: 'succeeded' }, { now: 1_099 })).toBeUndefined()
    const ahead = f.database.transaction(async () => { now = 1_500 })
    const queued = store.reclaimObservation(read, { now })
    await ahead
    const fresh = await queued
    if (!fresh) throw new Error('Expected a new observation revision')
    expect(await store.readNextWakeAt({ now })).toBe(1_600)
    expect(await f.store('peer').claimUnsettled({ now, limit: 1 })).toEqual([])
    expect(await store.compareAndSet(fresh, { state: 'succeeded' }, { now })).toMatchObject({ state: 'succeeded', runId: claim.runId })
  } finally { f.dispose() }
})

test('a long preparation can reacquire only its unchanged expired claim and must dispatch with the new revision', async () => {
  const f = fixture()
  try {
    await f.seed()
    const first = f.store(), peer = f.store('peer')
    const [original] = await first.claimDue({ now: 1_000, limit: 1 })
    expect(await first.reclaimPrepared(original, { now: 1_099 })).toBeUndefined()
    expect(await first.compareAndSet(original, { state: 'dispatching' }, { now: 1_100 })).toBeUndefined()
    expect(await peer.reclaimPrepared(original, { now: 1_100 })).toBeUndefined()
    expect(await first.reclaimPrepared({ ...original, runId: 'another-run' }, { now: 1_100 })).toBeUndefined()
    const fresh = await first.reclaimPrepared(original, { now: 1_100 })
    if (!fresh) throw new Error('Expected the same unstarted occurrence under a fresh lease')
    expect(fresh).toEqual({ ...original, revision: original.revision + 1 })
    expect(await first.compareAndSet(original, { state: 'dispatching' }, { now: 1_100 })).toBeUndefined()
    expect(await peer.claimUnsettled({ now: 1_199, limit: 1 })).toHaveLength(0)
    const dispatch = await first.compareAndSet(fresh, { state: 'dispatching' }, { now: 1_199 })
    if (!dispatch) throw new Error('Expected dispatch under the new lease')
    expect(dispatch.state).toBe('dispatching')
    expect(await first.reclaimPrepared(dispatch, { now: 1_200 })).toBeUndefined()
    expect((await first.readOccurrence(original.id))?.claim).toEqual(dispatch)
  } finally { f.dispose() }
})

test('an expired observation needs a fresh matching revision even for a disabled plan', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), peer = f.store('peer')
    const [original] = await store.claimDue({ now: 1_000, limit: 1 })
    await store.compareAndSet(original, { state: 'accepted' }, { now: 1_000 })
    const [read] = await store.claimUnsettled({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE schedule_test_plans SET enabled = 0 WHERE id = ?', [read.planId])
    expect(await store.reclaimObservation(read, { now: 1_099 })).toBeUndefined()
    expect(await store.compareAndSet(read, { state: 'failed' }, { now: 1_100 })).toBeUndefined()
    expect(await peer.reclaimObservation(read, { now: 1_100 })).toBeUndefined()
    expect(await store.reclaimObservation({ ...read, runId: 'other' }, { now: 1_100 })).toBeUndefined()
    const fresh = await store.reclaimObservation(read, { now: 1_100 })
    if (!fresh) throw new Error('Expected a fresh observation lease')
    expect(fresh).toEqual({ ...read, revision: read.revision + 1 })
    expect(await store.compareAndSet(read, { state: 'failed' }, { now: 1_100 })).toBeUndefined()
    expect(await store.compareAndSet(fresh, { state: 'dispatching' }, { now: 1_100 })).toBeUndefined()
    expect(await peer.claimUnsettled({ now: 1_199, limit: 1 })).toHaveLength(0)
    expect((await store.compareAndSet(fresh, { state: 'succeeded' }, { now: 1_199 }))?.state).toBe('succeeded')
  } finally { f.dispose() }
})

test('an interrupted recovery read preserves barriers and reasons but does not delay the next foreground', async () => {
  const f = fixture(), controller = new AbortController()
  try {
    const states = ['accepted', 'dispatching', 'needs-review', 'running', 'paused', 'awaiting-confirmation'] as const
    for (const state of states) await f.seed(state)
    const store = f.store(), originals = await store.claimDue({ now: 1_000, limit: states.length })
    expect(originals).toHaveLength(states.length)
    for (const [index, state] of states.entries()) {
      const reason = state === 'needs-review' ? 'launch-unconfirmed' : undefined
      await store.compareAndSet(originals[index], { state, reason }, { now: 1_000 })
    }
    const now = 1_100 // Only the old dispatcher's lease has expired.
    f.read.mockImplementationOnce(async runId => { controller.abort(); return { runId, status: 'failed' } })
    expect(await f.scheduler(store, () => now).tick({ signal: controller.signal }))
      .toMatchObject({ kind: 'cancelled', reconciled: 0, conflicts: 0 })
    expect(f.read).toHaveBeenCalledTimes(1)
    f.reopen()
    const peer = f.store('foreground')
    for (const [index, state] of states.entries()) {
      const { id, runId } = originals[index]
      expect(await peer.readOccurrence(id)).toMatchObject({ claim: { state, runId },
        reason: state === 'needs-review' ? 'launch-unconfirmed' : null })
      if (state !== 'dispatching') f.runs.set(runId, { runId, status: 'succeeded' })
    }
    const recoveryClaimIds = await peer.readRecoveryClaimIds({ now })
    expect(await peer.readNextWakeAt({ now, recoveryClaimIds })).toBe(now)
    expect(await f.scheduler(peer, () => now).tick()).toMatchObject({ reconciled: states.length,
      claimed: 0, dispatched: 0, needsReview: 1 })
    expect(await peer.readOccurrence(originals[1].id)).toMatchObject({ claim: { state: 'needs-review' }, reason: 'missing-run' })
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('only an unchanged observation can yield its lease, including after a same-owner takeover', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), peer = f.store('peer')
    const [original] = await store.claimDue({ now: 1_000, limit: 1 })
    expect(await store.releaseObservation(original)).toBe(false)
    await store.compareAndSet(original, { state: 'running' }, { now: 1_000 })
    const [reading] = await store.claimUnsettled({ now: 1_000, limit: 1 })
    expect(await peer.releaseObservation(reading)).toBe(false)
    for (const field of ['id', 'runId', 'occurrenceId', 'planId'] as const) {
      expect(await store.releaseObservation({ ...reading, [field]: 'other' })).toBe(false)
    }
    expect(await store.releaseObservation({ ...reading, state: 'paused' })).toBe(false)
    const [fresh] = await store.claimUnsettled({ now: 1_100, limit: 1 })
    expect(await store.releaseObservation(reading)).toBe(false)
    expect(await peer.claimUnsettled({ now: 1_100, limit: 1 })).toEqual([])
    expect(await store.releaseObservation(fresh)).toBe(true)
    expect(await store.releaseObservation(fresh)).toBe(false)
    const [next] = await peer.claimUnsettled({ now: 1_100, limit: 1 })
    expect(next).toEqual({ ...fresh, revision: fresh.revision + 2 })
    expect(await store.compareAndSet(fresh, { state: 'failed' }, { now: 1_100 })).toBeUndefined()
    expect((await peer.compareAndSet(next, { state: 'succeeded' }, { now: 1_100 }))?.state).toBe('succeeded')
  } finally { f.dispose() }
})

test('an observer that loses its lease during a slow read cannot replace the new owner’s result', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), peer = f.store('peer')
    const [first] = await store.claimDue({ now: 1_000, limit: 1 })
    await store.compareAndSet(first, { state: 'running' }, { now: 1_000 })
    let now = 1_000
    f.read.mockImplementationOnce(async runId => {
      now += 100
      const [replacement] = await peer.claimUnsettled({ now, limit: 1 })
      await peer.compareAndSet(replacement, { state: 'failed' }, { now })
      return { runId, status: 'succeeded' }
    })
    expect(await f.scheduler(store, () => now).tick()).toMatchObject({ conflicts: 1, reconciled: 0, reconciledClaimIds: [] })
    expect((await store.readOccurrence(first.id))?.claim.state).toBe('failed')
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('a slow missing-run lookup after uncertain dispatch records needs-review once without a polling deadline', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [first] = await store.claimDue({ now: 1_000, limit: 1 })
    await store.compareAndSet(first, { state: 'dispatching' }, { now: 1_000 })
    let now = 1_100
    f.read.mockImplementationOnce(async () => { now += 101; return null })
    expect(await f.scheduler(store, () => now).tick()).toMatchObject({ conflicts: 0, reconciled: 1,
      reconciledClaimIds: [first.id], needsReview: 1, dispatched: 0 })
    expect(await store.readOccurrence(first.id)).toMatchObject({ claim: { runId: first.runId, state: 'needs-review' }, reason: 'missing-run' })
    expect(await store.readNextWakeAt({ now })).toBeNull()
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('cancellation after renewing an observation discards the late result but permits immediate rereading', async () => {
  const f = fixture(), controller = new AbortController()
  try {
    await f.seed()
    const store = f.store(), [first] = await store.claimDue({ now: 1_000, limit: 1 })
    await store.compareAndSet(first, { state: 'accepted' }, { now: 1_000 })
    let now = 1_000
    f.read.mockImplementationOnce(async runId => { now += 100; return { runId, status: 'succeeded' } })
    const coordinator = f.scheduler({ ...store, async reclaimObservation(expected, input) {
      const fresh = await store.reclaimObservation(expected, input)
      controller.abort()
      return fresh
    } }, () => now)
    expect(await coordinator.tick({ signal: controller.signal })).toMatchObject({ kind: 'cancelled', reconciled: 0 })
    expect((await store.readOccurrence(first.id))?.claim.state).toBe('accepted')
    expect(await store.readNextWakeAt({ now, recoveryClaimIds: [first.id] })).toBe(now)
    f.runs.set(first.runId, { runId: first.runId, status: 'failed' })
    expect(await f.scheduler(f.store('next'), () => now).tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
    expect((await store.readOccurrence(first.id))?.claim.state).toBe('failed')
    expect(f.read).toHaveBeenCalledTimes(2)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test.each([false, true])('a renewed observation write error only yields the unchanged lease (committed: %s)', async committed => {
  const f = fixture(), failure = new Error('Synthetic observation write error')
  try {
    await f.seed()
    const store = f.store(), [first] = await store.claimDue({ now: 1_000, limit: 1 })
    await store.compareAndSet(first, { state: 'needs-review', reason: 'launch-unconfirmed' }, { now: 1_000 })
    let now = 1_000
    f.read.mockImplementationOnce(async runId => { now += 100; return { runId, status: 'succeeded' } })
    let renewed = false
    const coordinator = f.scheduler({ ...store, async reclaimObservation(expected, input) {
      const fresh = await store.reclaimObservation(expected, input)
      renewed = !!fresh
      return fresh
    }, async compareAndSet(expected, update, input) {
      if (!renewed) return store.compareAndSet(expected, update, input)
      if (committed) await store.compareAndSet(expected, update, input)
      throw failure
    } }, () => now)
    await expect(coordinator.tick()).rejects.toBe(failure)
    f.reopen()
    const restarted = f.store('restart')
    expect(await restarted.readOccurrence(first.id)).toMatchObject({
      claim: { runId: first.runId, state: committed ? 'succeeded' : 'needs-review' },
      reason: committed ? null : 'launch-unconfirmed',
    })
    f.runs.set(first.runId, { runId: first.runId, status: 'cancelled' })
    expect(await f.scheduler(restarted, () => now).tick()).toMatchObject({ reconciled: committed ? 0 : 1, dispatched: 0 })
    expect((await restarted.readOccurrence(first.id))?.claim.state).toBe(committed ? 'succeeded' : 'cancelled')
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('a plan edit revokes expired preparation before reacquisition', async () => {
  const f = fixture()
  try {
    await f.seed()
    const owner = f.store(), [original] = await owner.claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE schedule_test_plans SET revision = 2 WHERE id = ?', [original.planId])
    expect(await owner.reclaimPrepared(original, { now: 1_100 })).toBeUndefined()
    expect((await owner.readOccurrence(original.id))?.claim).toEqual(original)
    expect(await owner.claimUnsettled({ now: 1_100, limit: 1 })).toHaveLength(0)
    expect((await owner.readOccurrence(original.id))?.reason).toBe('plan-unavailable')
  } finally { f.dispose() }
})

test('the dispatch barrier rechecks the original deadline after a rollback without breaking a live lease', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: 999 })).toBeUndefined()
    expect((await store.readOccurrence(claim.id))?.claim).toEqual(claim)
    expect(await store.readNextWakeAt({ now: 999, recoveryClaimIds: [claim.id] })).toBe(1_100)
    expect((await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_000 }))?.runId).toBe(claim.runId)
  } finally { f.dispose() }
})

test('a deferred unstarted claim cannot hide a previously admitted run in a one-item recovery batch', async () => {
  const f = fixture()
  try {
    await f.seed('deferred')
    await f.seed('started')
    const store = f.store(), [deferred, started] = await store.claimDue({ now: 1_000, limit: 2 })
    for (const claim of [deferred, started]) {
      const dispatching = await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_000 })
      await store.compareAndSet(dispatching!, { state: claim === deferred ? 'claimed' : 'accepted' }, { now: 1_000 })
    }
    f.runs.set(started.runId, { runId: started.runId, status: 'succeeded' })
    const recoveryClaimIds = await store.readRecoveryClaimIds({ now: 999 })
    expect(await store.readNextWakeAt({ now: 999, recoveryClaimIds })).toBe(999)
    expect(await f.scheduler(store, () => 999, 1).tick()).toMatchObject({ dispatched: 0, reconciledClaimIds: [started.id] })
    expect((await store.readOccurrence(started.id))?.claim.state).toBe('succeeded')
    expect(await store.readNextWakeAt({ now: 999, recoveryClaimIds })).toBe(1_000)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('editing a deferred plan can replace it with an earlier occurrence without waiting for the old deadline', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    const dispatching = await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_000 })
    await store.compareAndSet(dispatching!, { state: 'claimed' }, { now: 800 })
    await f.database.run('UPDATE schedule_test_plans SET revision = 2, dueAt = 900 WHERE id = ?', ['plan'])
    expect(await f.scheduler(store, () => 900, 1).tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    expect(await store.readOccurrence(claim.id)).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
    const { runId } = f.launch.mock.calls[0][0]
    expect(runId).not.toBe(claim.runId)
    f.reopen()
    const observer = f.store('after-edit')
    const page = { planIds: ['plan'], order: 'plan-revision' } as const
    const [active] = await observer.listLatestOccurrences(page)
    expect(active).toMatchObject({ claim: { runId, state: 'accepted' }, occurrence: { planRevision: 2, dueAt: 900 } })
    expect(active.previousResult).toBeUndefined()
    f.runs.set(runId, { runId, status: 'succeeded' })
    await f.scheduler(observer, () => 901).tick()
    f.reopen()
    const [result] = await f.store().listLatestOccurrences(page)
    expect(result).toMatchObject({ claim: { runId, state: 'succeeded' }, reason: null })
    expect(f.launch).toHaveBeenCalledTimes(1)
  } finally { f.dispose() }
})

test('disabled or changed execution bindings cannot cross the dispatching CAS barrier', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE schedule_test_plans SET enabled = 0 WHERE id = ?', ['plan'])
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_001 })).toBeUndefined()
    await f.database.run('UPDATE schedule_test_plans SET enabled = 1, revision = 2 WHERE id = ?', ['plan'])
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_001 })).toBeUndefined()
    expect((await store.readOccurrence(claim.id))?.claim.state).toBe('claimed')
  } finally { f.dispose() }
})

test('revoked claimed work retires only after its scheduling lease expires and rejects the old owner', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE schedule_test_plans SET enabled = 0 WHERE id = ?', ['plan'])
    expect(await store.claimUnsettled({ now: 1_099, limit: 1 })).toEqual([])
    expect((await store.readOccurrence(claim.id))?.claim.state).toBe('claimed')
    expect(f.plans.isAdmitted).not.toHaveBeenCalled()
    expect(await store.claimUnsettled({ now: 1_100, limit: 1 })).toEqual([])
    expect(await store.readOccurrence(claim.id)).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_100 })).toBeUndefined()
  } finally { f.dispose() }
})

test('an admission observation error does not retire claimed work as if the plan were unavailable', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    const failure = new Error('synthetic plan read failure')
    f.plans.isAdmitted.mockRejectedValueOnce(failure)
    await expect(store.claimUnsettled({ now: 1_100, limit: 1 })).rejects.toBe(failure)
    expect((await store.readOccurrence(claim.id))?.claim).toEqual(claim)
    expect(await store.claimUnsettled({ now: 1_100, limit: 1 })).toHaveLength(1)
  } finally { f.dispose() }
})

test('cancellation during unstarted claim retirement rolls back the terminal state and permits fresh recovery', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE schedule_test_plans SET enabled = 0 WHERE id = ?', ['plan'])
    const controller = new AbortController()
    f.failRun(sql => { if (sql.includes("state = 'cancelled'")) controller.abort(); return undefined })
    await expect(store.claimUnsettled({ now: 1_100, limit: 1, signal: controller.signal })).rejects.toThrow()
    expect((await store.readOccurrence(claim.id))?.claim).toEqual(claim)
    f.failRun()
    expect(await store.claimUnsettled({ now: 1_100, limit: 1 })).toEqual([])
    expect((await store.readOccurrence(claim.id))?.claim.state).toBe('cancelled')
  } finally { f.dispose() }
})

test('accepted is not completed; durable failed status settles the same occurrence', async () => {
  const f = fixture()
  try {
    await f.seed()
    const coordinator = f.scheduler(f.store())
    expect(await coordinator.tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    const [row] = await f.rows()
    expect(row.state).toBe('accepted')
    f.runs.set(row.runId, { runId: row.runId, status: 'failed' })
    expect(await coordinator.tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
    expect((await f.rows())[0].state).toBe('failed')
    expect(f.launch).toHaveBeenCalledTimes(1)
  } finally { f.dispose() }
})

test('a claimed occurrence survives SQLite reopen and first-dispatches its original run exactly once', async () => {
  const f = fixture()
  try {
    await f.seed()
    const [claim] = await f.store().claimDue({ now: 1_000, limit: 1 })
    f.reopen()
    const store = f.store('restarted-dispatcher')
    expect(await store.claimUnsettled({ now: 1_099, limit: 1 })).toHaveLength(0)
    const coordinator = f.scheduler(store, () => 1_100)
    expect(await coordinator.tick()).toMatchObject({ reconciled: 1, dispatched: 1, accepted: 1 })
    expect(f.launch).toHaveBeenCalledWith(expect.objectContaining({ runId: claim.runId }), expect.anything())
    expect((await f.rows())[0].runId).toBe(claim.runId)
    await coordinator.tick()
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toHaveLength(1)
  } finally { f.dispose() }
})

test('an uncertain dispatch survives reopen as needs-review and never replays a missing run', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_000 })).toBeDefined()
    f.reopen()
    const coordinator = f.scheduler(f.store('restarted-dispatcher'), () => 1_100)
    expect(await coordinator.tick()).toMatchObject({ needsReview: 1, dispatched: 0 })
    await coordinator.tick()
    expect((await f.rows())[0].state).toBe('needs-review')
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test.each([false, true])('cancellation after a committed barrier releases known unstarted work (expiry during cleanup: %s)', async expires => {
  const f = fixture()
  try {
    await f.seed()
    let now = 1_000
    const store = f.store('owner', 100, { now: () => now }), controller = new AbortController()
    let cancelled = false
    const claims: AgentTaskSchedulerClaimsPort = { ...store, async compareAndSet(expected, update, input) {
      const result = await store.compareAndSet(expected, update, input)
      if (result && update.state === 'dispatching' && !cancelled) {
        cancelled = true
        controller.abort()
        if (expires) f.failRead(() => { now = 1_100; return undefined })
      }
      return result
    } }
    const coordinator = f.scheduler(claims, () => now)
    expect(await coordinator.tick({ signal: controller.signal })).toMatchObject({ kind: 'cancelled', dispatched: 0, conflicts: 0 })
    f.failRead()
    expect(now).toBe(expires ? 1_100 : 1_000)
    const [row] = await f.rows()
    expect(row).toMatchObject({ state: 'claimed', revision: 3, leaseOwner: null, leaseExpiresAt: null })
    expect(f.launch).not.toHaveBeenCalled()
    f.read.mockRejectedValueOnce(new Error('Synthetic lookup unavailable'))
    await expect(coordinator.tick()).rejects.toThrow('Synthetic lookup unavailable')
    expect(f.launch).not.toHaveBeenCalled()
    expect(await coordinator.tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect((await f.rows())[0].runId).toBe(row.runId)
  } finally { f.dispose() }
})

test('only the original preparation can settle its unchanged claim after expiry', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), peer = f.store('peer'), expired = { now: 1_100 }
    const [original] = await store.claimDue({ now: 1_000, limit: 1 })
    expect(await store.compareAndSet(original, { state: 'failed', reason: 'preparation-failed' }, expired)).toBeUndefined()
    expect(await peer.settlePreparationFailure(original, expired)).toBe(false)
    for (const field of ['id', 'runId', 'occurrenceId', 'planId'] as const) {
      expect(await store.settlePreparationFailure({ ...original, [field]: 'different' }, expired)).toBe(false)
    }
    const [recovered] = await store.claimUnsettled({ ...expired, limit: 1 })
    expect(await store.settlePreparationFailure(original, expired)).toBe(false)
    expect((await store.readOccurrence(original.id))?.claim).toEqual(recovered)
    const dispatching = await store.compareAndSet(recovered, { state: 'dispatching' }, expired)
    if (!dispatching) throw new Error('Expected a committed dispatch barrier')
    expect(await store.settlePreparationFailure(dispatching, { now: 1_200 })).toBe(false)
    await expect(store.settlePreparationFailure(dispatching, { now: 1_200 }, 'release' as never)).rejects.toThrow()
    expect((await store.readOccurrence(original.id))?.claim).toEqual(dispatching)
  } finally { f.dispose() }
})

test.each([undefined, 'agent-unavailable', 'conversation-unavailable', 'conversation-scope-changed'] as const)('a recovered preparation failure (%s) commits with skipped-date correction or rolls back both', async reason => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), expired = { now: 1_200 }
    await store.claimDue({ now: 1_000, limit: 1 })
    const [recovered] = await store.claimUnsettled({ now: 1_100, limit: 1 })
    f.plans.restoreSkippedDates.mockRejectedValueOnce(new Error('Synthetic cursor failure'))
    await expect(store.settlePreparationFailure(recovered, expired, reason)).rejects.toThrow('Synthetic cursor failure')
    expect((await store.readOccurrence(recovered.id))?.claim).toEqual(recovered)
    expect(await store.settlePreparationFailure(recovered, expired, reason)).toBe(true)
    expect(await store.settlePreparationFailure(recovered, expired, reason)).toBe(false)
    expect(await f.rows()).toMatchObject([{ state: 'failed', reason: reason ?? 'preparation-failed', runId: recovered.runId,
      leaseOwner: null, leaseExpiresAt: null, revision: recovered.revision + 1 }])
  } finally { f.dispose() }
})

test.each(['CAS', 'unstarted dispatch'] as const)('%s never treats a failed or aborted admission read as revocation', async mode => {
  const f = fixture(), failure = new Error('Synthetic release persistence failure')
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    const barrier = await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_000 })
    if (!barrier) throw new Error('Expected a committed dispatch barrier')
    await f.database.run('UPDATE schedule_test_plans SET enabled = 0 WHERE id = ?', ['plan'])
    for (const fault of ['read', 'abort-read', 'write', 'abort-write'] as const) {
      const controller = new AbortController(), options = { now: 1_001, signal: controller.signal }
      if (fault === 'read') f.plans.isAdmitted.mockRejectedValueOnce(failure)
      if (fault === 'abort-read') f.plans.isAdmitted.mockImplementationOnce(async () => { controller.abort(); return false })
      f.failRun(sql => {
        if (!sql.includes('UPDATE agent_task_schedule_claims')) return undefined
        if (fault === 'write') return failure
        if (fault === 'abort-write') controller.abort()
        return undefined
      })
      f.transactionEvents.length = 0
      const release = mode === 'CAS' ? store.compareAndSet(barrier, { state: 'claimed' }, options)
        : store.releaseUnstartedDispatch(barrier, options)
      await expect(release).rejects.toThrow()
      f.failRun()
      expect((await store.readOccurrence(claim.id))?.claim).toEqual(barrier)
      expect(f.transactionEvents).toEqual(['begin', 'rollback'])
    }
    const settled = mode === 'CAS' ? !!await store.compareAndSet(barrier, { state: 'claimed' }, { now: 1_001 })
      : await store.releaseUnstartedDispatch(barrier, { now: 1_100 })
    expect(settled).toBe(true)
    expect(await store.readOccurrence(claim.id)).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
  } finally { f.dispose() }
})

test('unstarted dispatch cleanup is fenced by the original owner, identity and barrier revision even after expiry', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), peer = f.store('peer'), expired = { now: 1_100 }
    const [claimed] = await store.claimDue({ now: 1_000, limit: 1 })
    expect(await store.releaseUnstartedDispatch(claimed, { now: 1_000 })).toBe(false)
    const barrier = await store.compareAndSet(claimed, { state: 'dispatching' }, { now: 1_000 })
    if (!barrier) throw new Error('Expected a committed dispatch barrier')
    expect(await store.compareAndSet(barrier, { state: 'claimed' }, expired)).toBeUndefined()
    expect(await peer.releaseUnstartedDispatch(barrier, expired)).toBe(false)
    for (const field of ['id', 'runId', 'occurrenceId', 'planId'] as const) {
      expect(await store.releaseUnstartedDispatch({ ...barrier, [field]: 'different' }, expired)).toBe(false)
    }
    const [observing] = await store.claimUnsettled({ ...expired, limit: 1 })
    expect(observing).toEqual({ ...barrier, revision: barrier.revision + 1 })
    expect(await store.releaseUnstartedDispatch(barrier, expired)).toBe(false)
    expect((await store.readOccurrence(claimed.id))?.claim).toEqual(observing)
  } finally { f.dispose() }
})

for (const status of ['paused', 'awaiting-confirmation'] as const) {
  test(`an existing ${status} run prevents overdue repetitions without automatic resume`, async () => {
    const f = fixture()
    try {
      await f.seed('plan', 1_000, 1)
      const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
      const dispatching = await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_000 })
      expect(dispatching).toBeDefined()
      await store.compareAndSet(dispatching!, { state: status }, { now: 1_000 })
      f.runs.set(claim.runId, { runId: claim.runId, status })
      expect(await f.scheduler(store, () => 2_000).tick()).toMatchObject({ reconciled: 1, claimed: 0, dispatched: 0 })
      expect(await f.dueAt()).toBe(1_001)
      expect(f.launch).not.toHaveBeenCalled()
      expect(await f.rows()).toHaveLength(1)
    } finally { f.dispose() }
  })
}

test('persistent FIFO recovery reaches a newer completed run despite an old pause and wall-clock rollback', async () => {
  const f = fixture()
  try {
    await f.seed('old', 1_000)
    await f.seed('new', 1_001)
    const store = f.store(), claims = await store.claimDue({ now: 1_001, limit: 2 })
    for (const claim of claims) {
      const dispatching = await store.compareAndSet(claim, { state: 'dispatching' }, { now: 1_001 })
      await store.compareAndSet(dispatching!, { state: claim.planId === 'old' ? 'paused' : 'accepted' }, { now: 1_001 })
      f.runs.set(claim.runId, { runId: claim.runId, status: claim.planId === 'old' ? 'paused' : 'succeeded' })
    }
    let now = 1_010
    const coordinator = f.scheduler(store, () => now, 1)
    await coordinator.tick()
    now = 1_009
    await coordinator.tick()
    const rows = await f.rows()
    expect(rows.find(row => row.planId === 'old')?.state).toBe('paused')
    expect(rows.find(row => row.planId === 'new')?.state).toBe('succeeded')
    expect(f.read.mock.calls.map(([id]) => id)).toEqual(claims.map(claim => claim.runId))
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('the SQL due source excludes an old paused plan before LIMIT so an independent plan still launches', async () => {
  const f = fixture()
  try {
    await f.seed('old', 1_000, 1)
    const store = f.store(), [old] = await store.claimDue({ now: 1_000, limit: 1 })
    const dispatching = await store.compareAndSet(old, { state: 'dispatching' }, { now: 1_000 })
    await store.compareAndSet(dispatching!, { state: 'paused' }, { now: 1_000 })
    f.runs.set(old.runId, { runId: old.runId, status: 'paused' })
    await f.seed('independent', 1_002)
    expect(await f.scheduler(store, () => 2_000, 1).tick()).toMatchObject({ reconciled: 1, claimed: 1, dispatched: 1 })
    expect(await f.dueAt('old')).toBe(1_001)
    expect(f.launch.mock.calls[0][0].runId).not.toBe(old.runId)
    expect(await f.rows()).toHaveLength(2)
  } finally { f.dispose() }
})

test('historical occurrence identity prevents replay even after an obsolete plan cursor reappears', async () => {
  const f = fixture()
  try {
    await f.seed('old')
    const store = f.store(), [old] = await store.claimDue({ now: 1_000, limit: 1 })
    const dispatching = await store.compareAndSet(old, { state: 'dispatching' }, { now: 1_000 })
    await store.compareAndSet(dispatching!, { state: 'succeeded' }, { now: 1_000 })
    await f.database.run('UPDATE schedule_test_plans SET dueAt = 1000 WHERE id = ?', ['old'])
    await f.seed('independent', 1_001)
    const [next] = await store.claimDue({ now: 2_000, limit: 1 })
    expect(next.planId).toBe('independent')
    expect(await f.rows()).toHaveLength(2)
    expect(await store.claimUnsettled({ now: 2_000, limit: 2 })).toHaveLength(0)
  } finally { f.dispose() }
})

test('corrupt persisted identities are errors, not absent recoverable runs', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE agent_task_schedule_claims SET runId = ? WHERE id = ?', ['invalid identity', claim.id])
    await expect(store.readOccurrence(claim.id)).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    await expect(store.claimUnsettled({ now: 1_100, limit: 1 })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    await expect(store.readNextWakeAt({ now: 1_000 })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('wake observation finds future and overdue plans without acquiring or advancing an occurrence', async () => {
  const f = fixture()
  try {
    await f.seed('future', 2_000)
    const store = f.store()
    expect(await store.readNextWakeAt({ now: 1_000 })).toBe(2_000)
    expect(await store.readNextWakeAt({ now: 2_500 })).toBe(2_500)
    expect(f.plans.nextDueAt.mock.calls.map(call => call[1].now)).toEqual([1_000, 2_500])
    expect(f.plans.listDue).not.toHaveBeenCalled()
    expect(f.plans.advance).not.toHaveBeenCalled()
    expect(f.plans.isAdmitted).not.toHaveBeenCalled()
    expect(await f.rows()).toEqual([])
    expect(await f.dueAt('future')).toBe(2_000)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('plan and claim wake deadlines are observed through one supplied transaction', async () => {
  const f = fixture()
  try {
    await f.seed('future', 2_000)
    const store = f.store()
    await store.readOccurrence('missing')
    f.transactionEvents.length = 0
    const outsideFirst = jest.spyOn(f.database, 'getFirst')
    const outsideAll = jest.spyOn(f.database, 'getAll')
    expect(await store.readNextWakeAt({ now: 1_000 })).toBe(2_000)
    expect(f.transactionEvents).toEqual(['begin', 'commit'])
    expect(f.plans.nextDueAt.mock.calls[0][0]).not.toBe(f.database)
    expect(outsideFirst).not.toHaveBeenCalled()
    expect(outsideAll).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('wake selection excludes disabled, occupied and historical occurrences before choosing a deadline', async () => {
  const f = fixture()
  try {
    await f.seed('occupied', 1_000, 1)
    const store = f.store(), [occupied] = await store.claimDue({ now: 1_000, limit: 1 })
    const dispatching = await store.compareAndSet(occupied, { state: 'dispatching' }, { now: 1_000 })
    await store.compareAndSet(dispatching!, { state: 'paused' }, { now: 1_000 })
    await f.seed('history', 1_002)
    const [history] = await store.claimDue({ now: 1_002, limit: 1 })
    const historicalDispatch = await store.compareAndSet(history, { state: 'dispatching' }, { now: 1_002 })
    await store.compareAndSet(historicalDispatch!, { state: 'succeeded' }, { now: 1_002 })
    await f.database.run('UPDATE schedule_test_plans SET dueAt = 1002 WHERE id = ?', ['history'])
    await f.seed('disabled', 500)
    await f.database.run('UPDATE schedule_test_plans SET enabled = 0 WHERE id = ?', ['disabled'])
    await f.seed('independent', 5_000)
    const before = await f.rows()
    expect(await store.readNextWakeAt({ now: 2_000 })).toBe(5_000)
    expect(await f.rows()).toEqual(before)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

for (const state of ['claimed', 'dispatching', 'accepted', 'running', 'paused', 'awaiting-confirmation', 'needs-review'] as const) {
  test(`an owned ${state} claim contributes only its live or expired lease deadline`, async () => {
    const f = fixture()
    try {
      await f.seed()
      const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
      await f.database.run('UPDATE agent_task_schedule_claims SET state = ? WHERE id = ?', [state, claim.id])
      const before = await f.rows()
      const [latest] = await store.listLatestOccurrences({ planIds: [claim.planId] })
      expect(latest.observationPending).toBe(true)
      expect(latest).not.toHaveProperty('leaseOwner')
      expect(await store.readNextWakeAt({ now: 1_000 })).toBe(1_100)
      expect(await store.readNextWakeAt({ now: 1_200 })).toBe(1_200)
      expect(await f.rows()).toEqual(before)
      expect(f.launch).not.toHaveBeenCalled()
    } finally { f.dispose() }
  })
}

for (const state of ['dispatching', 'accepted', 'running', 'paused', 'awaiting-confirmation', 'needs-review', 'succeeded', 'failed', 'cancelled'] as const) {
  test(`an unowned or terminal ${state} occurrence never creates a polling wakeup`, async () => {
    const f = fixture()
    try {
      await f.seed()
      const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
      const terminal = state === 'succeeded' || state === 'failed' || state === 'cancelled'
      await f.database.run('UPDATE agent_task_schedule_claims SET state = ?, leaseOwner = ?, leaseExpiresAt = ? WHERE id = ?',
        [state, terminal ? 'dispatcher-a' : null, terminal ? 1_100 : null, claim.id])
      const before = await f.rows()
      const [latest] = await store.listLatestOccurrences({ planIds: [claim.planId] })
      expect(latest.observationPending).toBeUndefined()
      expect(await store.readNextWakeAt({ now: 1_000 })).toBeNull()
      expect(await store.readNextWakeAt({ now: 1_200 })).toBeNull()
      expect(await f.rows()).toEqual(before)
      expect(f.launch).not.toHaveBeenCalled()
    } finally { f.dispose() }
  })
}

test('a known unowned claimed occurrence requests reconciliation after restart without taking its lease', async () => {
  const f = fixture()
  try {
    await f.seed()
    const [claim] = await f.store().claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE agent_task_schedule_claims SET leaseOwner = NULL, leaseExpiresAt = NULL WHERE id = ?', [claim.id])
    const before = await f.rows()
    f.reopen()
    expect(await f.store('dispatcher-b').readNextWakeAt({ now: 1_050 })).toBe(1_050)
    expect(await f.rows()).toEqual(before)
    expect(await f.dueAt()).toBeNull()
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('a wakeup read failure rolls back the transaction and permits a fresh read without claim changes', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store()
    await store.claimDue({ now: 1_000, limit: 1 })
    const before = await f.rows(), failure = new Error('Synthetic claim observation failure')
    f.transactionEvents.length = 0
    f.failRead(sql => sql.includes('SELECT * FROM agent_task_schedule_claims') ? failure : undefined)
    await expect(store.readNextWakeAt({ now: 1_000 })).rejects.toBe(failure)
    expect(f.transactionEvents).toEqual(['begin', 'rollback'])
    f.failRead()
    expect(await f.rows()).toEqual(before)
    expect(await store.readNextWakeAt({ now: 1_000 })).toBe(1_100)
    expect(f.transactionEvents.slice(-2)).toEqual(['begin', 'commit'])
  } finally { f.dispose() }
})

test('a pre-cancelled wakeup observation does not initialize storage or read the plan source', async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic cancelled observation')
  try {
    controller.abort(reason)
    await expect(f.store().readNextWakeAt({ now: 1_000, signal: controller.signal })).rejects.toBe(reason)
    expect(f.transactionEvents).toEqual([])
    expect(f.plans.nextDueAt).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

for (const stage of ['plan', 'claims'] as const) {
  test(`cancellation after ${stage} observation rolls back without acquiring or modifying claims`, async () => {
    const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic late observation cancellation')
    try {
      await f.seed()
      const store = f.store()
      await store.claimDue({ now: 1_000, limit: 1 })
      const before = await f.rows()
      f.transactionEvents.length = 0
      if (stage === 'plan') {
        const next = f.plans.nextDueAt.getMockImplementation()!
        f.plans.nextDueAt.mockImplementationOnce(async (...args) => { const result = await next(...args); controller.abort(reason); return result })
      } else {
        f.failRead(sql => { if (sql.includes('SELECT * FROM agent_task_schedule_claims')) controller.abort(reason); return undefined })
      }
      await expect(store.readNextWakeAt({ now: 1_000, signal: controller.signal })).rejects.toBe(reason)
      expect(f.transactionEvents).toEqual(['begin', 'rollback'])
      f.failRead()
      expect(await f.rows()).toEqual(before)
      expect(await store.readNextWakeAt({ now: 1_000 })).toBe(1_100)
    } finally { f.dispose() }
  })
}

test('invalid observed plan deadlines are errors rather than absent or immediate wakeups', async () => {
  const f = fixture()
  try {
    await f.seed('future', 2_000)
    const store = f.store()
    for (const value of [undefined, Number.NaN, -1, 1.5]) {
      f.plans.nextDueAt.mockResolvedValueOnce(value as number)
      await expect(store.readNextWakeAt({ now: 1_000 })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    }
    expect(await f.rows()).toEqual([])
    expect(await f.dueAt('future')).toBe(2_000)
  } finally { f.dispose() }
})

test('a corrupt lease deadline cannot be projected as a valid wakeup', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    await f.database.run('UPDATE agent_task_schedule_claims SET leaseExpiresAt = 1100.5 WHERE id = ?', [claim.id])
    await expect(store.readNextWakeAt({ now: 1_000 })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('the recovery snapshot includes peer-leased and unowned nonterminal rows without acquiring or changing them', async () => {
  const f = fixture()
  try {
    for (const [index, id] of ['peer', 'paused', 'unknown', 'terminal'].entries()) await f.seed(id, 1_000 + index)
    const claims = await f.store('peer-owner').claimDue({ now: 1_003, limit: 4 })
    const peer = claims.find(claim => claim.planId === 'peer')!
    const paused = claims.find(claim => claim.planId === 'paused')!
    const unknown = claims.find(claim => claim.planId === 'unknown')!
    const terminal = claims.find(claim => claim.planId === 'terminal')!
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'paused', leaseOwner = NULL, leaseExpiresAt = NULL WHERE id = ?", [paused.id])
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'needs-review', leaseOwner = NULL, leaseExpiresAt = NULL WHERE id = ?", [unknown.id])
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'succeeded' WHERE id = ?", [terminal.id])
    const before = await f.rows(), observer = f.store('observer')
    f.plans.advance.mockClear()
    f.plans.listDue.mockClear()
    const ids = await observer.readRecoveryClaimIds({ now: 1_003 })
    expect([...ids].sort()).toEqual([peer.id, paused.id, unknown.id].sort())
    expect(f.plans.nextDueAt).not.toHaveBeenCalled()
    expect(f.plans.isAdmitted).not.toHaveBeenCalled()
    expect(f.plans.advance).not.toHaveBeenCalled()
    expect(f.plans.listDue).not.toHaveBeenCalled()
    expect(await observer.readNextWakeAt({ now: 1_003, recoveryClaimIds: [peer.id] })).toBe(1_103)
    expect(await observer.readNextWakeAt({ now: 1_200, recoveryClaimIds: [peer.id] })).toBe(1_200)
    expect(await f.rows()).toEqual(before)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

for (const state of ['paused', 'needs-review'] as const) {
  test(`an unowned ${state} wakes only while its ID remains in the specified observation cohort`, async () => {
    const f = fixture()
    try {
      await f.seed()
      const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
      await f.database.run('UPDATE agent_task_schedule_claims SET state = ?, leaseOwner = NULL, leaseExpiresAt = NULL WHERE id = ?', [state, claim.id])
      const before = await f.rows(), ids = await store.readRecoveryClaimIds({ now: 1_050 })
      expect(ids).toEqual([claim.id])
      expect(await store.readNextWakeAt({ now: 1_050 })).toBeNull()
      expect(await store.readNextWakeAt({ now: 1_050, recoveryClaimIds: ids })).toBe(1_050)
      // The driver removes an ID after observing it; the read-only store must
      // not create a recurring deadline for that already-observed pause/unknown.
      const remaining = ids.filter(id => id !== claim.id)
      expect(await store.readNextWakeAt({ now: 1_050, recoveryClaimIds: remaining })).toBeNull()
      expect(await store.readNextWakeAt({ now: 1_050, recoveryClaimIds: ['not-in-snapshot'] })).toBeNull()
      expect(await store.readNextWakeAt({ now: 1_050 })).toBeNull()
      expect(await f.rows()).toEqual(before)
      expect(f.launch).not.toHaveBeenCalled()
    } finally { f.dispose() }
  })
}

test('a pre-cancelled recovery snapshot does not initialize storage and a fresh read still succeeds', async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic cancelled recovery snapshot')
  try {
    const store = f.store()
    controller.abort(reason)
    await expect(store.readRecoveryClaimIds({ now: 1_000, signal: controller.signal })).rejects.toBe(reason)
    expect(f.transactionEvents).toEqual([])
    expect(f.plans.nextDueAt).not.toHaveBeenCalled()
    expect(await store.readRecoveryClaimIds({ now: 1_000 })).toEqual([])
  } finally { f.dispose() }
})

test('cancellation during recovery snapshot reading rolls back without changing peer ownership', async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic late recovery snapshot cancellation')
  try {
    await f.seed()
    const [claim] = await f.store('peer-owner').claimDue({ now: 1_000, limit: 1 })
    const observer = f.store('observer')
    await observer.readOccurrence('missing')
    const before = await f.rows()
    f.transactionEvents.length = 0
    f.failRead(sql => { if (sql.includes('SELECT * FROM agent_task_schedule_claims')) controller.abort(reason); return undefined })
    await expect(observer.readRecoveryClaimIds({ now: 1_000, signal: controller.signal })).rejects.toBe(reason)
    expect(f.transactionEvents).toEqual(['begin', 'rollback'])
    f.failRead()
    expect(await f.rows()).toEqual(before)
    expect(await observer.readRecoveryClaimIds({ now: 1_000 })).toEqual([claim.id])
  } finally { f.dispose() }
})

test('a recovery snapshot read failure is propagated rather than converted to an empty cohort', async () => {
  const f = fixture(), failure = new Error('Synthetic recovery snapshot read failure')
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    const before = await f.rows()
    f.transactionEvents.length = 0
    f.failRead(sql => sql.includes('SELECT * FROM agent_task_schedule_claims') ? failure : undefined)
    await expect(store.readRecoveryClaimIds({ now: 1_000 })).rejects.toBe(failure)
    expect(f.transactionEvents).toEqual(['begin', 'rollback'])
    f.failRead()
    expect(await f.rows()).toEqual(before)
    expect(await store.readRecoveryClaimIds({ now: 1_000 })).toEqual([claim.id])
  } finally { f.dispose() }
})

test('a corrupt unowned pause cannot masquerade as a valid recovery ID or an empty cohort wakeup', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'paused', leaseOwner = NULL, leaseExpiresAt = NULL, runId = 'invalid identity' WHERE id = ?", [claim.id])
    const before = await f.rows()
    await expect(store.readRecoveryClaimIds({ now: 1_000 })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    await expect(store.readNextWakeAt({ now: 1_000, recoveryClaimIds: [claim.id] })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    expect(await f.rows()).toEqual(before)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('a recovery snapshot accepts 100 fully observed rows but rejects 101 without truncating the cohort', async () => {
  const f = fixture()
  try {
    for (let index = 0; index < 100; index += 1) await f.seed(`plan-${index}`)
    const store = f.store()
    for (let batch = 0; batch < 4; batch += 1) await store.claimDue({ now: 1_000, limit: 32 })
    const before = await f.rows(), ids = await store.readRecoveryClaimIds({ now: 1_000 })
    expect(ids).toHaveLength(100)
    expect([...ids].sort()).toEqual(before.map(row => row.id).sort())
    expect(await store.readNextWakeAt({ now: 1_000, recoveryClaimIds: ids })).toBe(1_100)
    expect(await f.rows()).toEqual(before)
    // The synthetic plan fixture permits an extra row to exercise the persisted
    // collection guard independently of the production plan write limit.
    await f.seed('synthetic-overflow')
    await store.claimDue({ now: 1_000, limit: 1 })
    const overflow = await f.rows()
    expect(overflow).toHaveLength(101)
    await expect(store.readRecoveryClaimIds({ now: 1_000 })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    await expect(store.readNextWakeAt({ now: 1_000, recoveryClaimIds: ids })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
    expect(await f.rows()).toEqual(overflow)
  } finally { f.dispose() }
})

test('a caller cohort exceeding 100 IDs is rejected before any deadline read or claim transaction', async () => {
  const f = fixture()
  try {
    const store = f.store()
    await store.readOccurrence('missing')
    f.transactionEvents.length = 0
    const recoveryClaimIds = Array.from({ length: 101 }, (_, index) => `synthetic-claim-${index}`)
    await expect(store.readNextWakeAt({ now: 1_000, recoveryClaimIds })).rejects.toThrow()
    expect(f.transactionEvents).toEqual([])
    expect(f.plans.nextDueAt).not.toHaveBeenCalled()
    expect(await f.rows()).toEqual([])
  } finally { f.dispose() }
})

async function insertLatestOccurrenceFixture(
  executor: SqliteExecutor,
  input: { id: string; planId: string; dueAt: number; recoveryOrder: number; planRevision?: number },
) {
  await executor.run(`INSERT INTO agent_task_schedule_claims
    (id, planId, planRevision, occurrenceId, runId, dueAt, revision, recoveryOrder, state, leaseOwner, leaseExpiresAt, reason)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'succeeded', NULL, NULL, NULL)`,
  [input.id, input.planId, input.planRevision ?? 1, `${input.id}:occurrence`, `run-${input.id}`, input.dueAt, input.recoveryOrder])
}

test('latest occurrence observation selects newest dueAt then ID once per requested plan without changing scheduling', async () => {
  const f = fixture()
  try {
    await f.seed('plan-a', 950, 100)
    await f.seed('plan-b', 1_050)
    const store = f.store()
    await store.readOccurrence('initialize')
    await insertLatestOccurrenceFixture(f.database, { id: 'z-older', planId: 'plan-a', dueAt: 100, recoveryOrder: 1 })
    await insertLatestOccurrenceFixture(f.database, { id: 'a-tie', planId: 'plan-a', dueAt: 200, recoveryOrder: 2, planRevision: 2 })
    await insertLatestOccurrenceFixture(f.database, { id: 'z-tie', planId: 'plan-a', dueAt: 200, recoveryOrder: 3 })
    await insertLatestOccurrenceFixture(f.database, { id: 'b-latest', planId: 'plan-b', dueAt: 400, recoveryOrder: 4 })
    await insertLatestOccurrenceFixture(f.database, { id: 'unrequested', planId: 'plan-c', dueAt: 9_999, recoveryOrder: 5 })
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'needs-review', reason = 'launch-unconfirmed' WHERE id = 'z-tie'")
    const rows = await f.rows()
    const plans = await f.database.getAll('SELECT * FROM schedule_test_plans ORDER BY id')

    const result = await store.listLatestOccurrences({ planIds: ['plan-b', 'absent', 'plan-a'] })
    expect(result.map(row => row.claim.id)).toEqual(['b-latest', 'z-tie'])
    expect(result[1]).toEqual({
      claim: { id: 'z-tie', planId: 'plan-a', occurrenceId: 'z-tie:occurrence', runId: 'run-z-tie', revision: 1, state: 'needs-review' },
      occurrence: { planId: 'plan-a', planRevision: 1, occurrenceId: 'z-tie:occurrence', dueAt: 200 },
      reason: 'launch-unconfirmed',
    })
    expect(result[0].reason).toBeNull()
    const page = await store.listLatestOccurrences({ planIds: ['plan-b', 'absent', 'plan-a'], order: 'plan-revision' })
    expect(page.map(row => row.claim.id)).toEqual(['b-latest', 'a-tie'])
    expect(await f.rows()).toEqual(rows)
    expect(await f.database.getAll('SELECT * FROM schedule_test_plans ORDER BY id')).toEqual(plans)
    expect(f.plans.listDue).not.toHaveBeenCalled()
    expect(f.plans.nextDueAt).not.toHaveBeenCalled()
    expect(f.plans.advance).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('pending plans retain just the preceding outcome in the same revision across reopen and clear', async () => {
  const f = fixture()
  try {
    await f.store().readOccurrence('initialize')
    for (const [index, planId] of ['plan-a', 'plan-b', 'changed'].entries()) {
      for (const dueAt of [1, 2, 3]) {
        await insertLatestOccurrenceFixture(f.database, { id: planId + '-' + dueAt, planId, dueAt,
          recoveryOrder: index * 3 + dueAt, planRevision: planId === 'changed' && dueAt === 3 ? 2 : 1 })
      }
    }
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'running' WHERE dueAt = 3")
    await f.database.run("UPDATE agent_task_schedule_claims SET state = 'failed', reason = 'preparation-failed' WHERE id = 'plan-b-2'")
    const before = await f.rows()
    f.reopen()
    const store = f.store('observer'), input = { planIds: ['plan-b', 'missing', 'changed', 'plan-a'] }
    const result = await store.listLatestOccurrences(input)
    expect(result.map(row => row.claim.id)).toEqual(['plan-b-3', 'changed-3', 'plan-a-3'])
    expect(result[0].previousResult).toEqual(await store.readOccurrence('plan-b-2'))
    expect(result[1].previousResult).toBeUndefined()
    expect(result[2].previousResult).toEqual(await store.readOccurrence('plan-a-2'))
    expect(await store.listLatestOccurrences({ ...input, order: 'plan-revision' })).toEqual(result)
    expect(await f.rows()).toEqual(before)
    await createSqliteAgentTaskScheduleDataReset({ get: async () => f.database }).clear()
    expect(await store.listLatestOccurrences(input)).toEqual([])
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('empty latest-plan input returns without creating schedule tables or migrations', async () => {
  const f = fixture()
  try {
    expect(await f.store().listLatestOccurrences({ planIds: [] })).toEqual([])
    expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE name IN ('agent_task_schedule_claims', 'platform_schema_migrations')")).toEqual([])
    expect(f.transactionEvents).toEqual([])
    expect(f.plans.listDue).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('absent latest-plan observations are empty and never read or advance a due plan source', async () => {
  const f = fixture()
  try {
    await f.seed('due-plan')
    expect(await f.store().listLatestOccurrences({ planIds: ['due-plan', 'absent'] })).toEqual([])
    expect(await f.rows()).toEqual([])
    expect(await f.dueAt('due-plan')).toBe(1_000)
    expect(f.plans.listDue).not.toHaveBeenCalled()
    expect(f.plans.advance).not.toHaveBeenCalled()
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('latest observation accepts the complete 100-plan bound without truncation or mutation', async () => {
  const f = fixture()
  try {
    const store = f.store(), planIds = Array.from({ length: 100 }, (_, index) => `plan-${index}`)
    await store.readOccurrence('initialize')
    await f.database.transaction(async transaction => {
      for (let index = 0; index < planIds.length; index += 1) {
        await insertLatestOccurrenceFixture(transaction, { id: `latest-${index}`, planId: planIds[index], dueAt: 1_000 + index, recoveryOrder: index + 1 })
      }
    })
    const before = await f.rows()
    const result = await store.listLatestOccurrences({ planIds })
    expect(result).toHaveLength(100)
    expect(result.map(row => row.occurrence.planId)).toEqual(planIds)
    expect(new Set(result.map(row => row.claim.id)).size).toBe(100)
    expect(await f.rows()).toEqual(before)
  } finally { f.dispose() }
})

test('allocation and recovery remain indexed with retained terminal history', async () => {
  const f = fixture()
  try {
    const store = f.store()
    await store.readOccurrence('initialize')
    await f.database.transaction(async transaction => {
      for (let index = 0; index < 1_000; index++) {
        await insertLatestOccurrenceFixture(transaction, {
          id: `terminal-${index}`, planId: 'historical-plan', dueAt: index, recoveryOrder: index + 1,
        })
      }
    })
    await f.seed('plan-c', 1_002)
    await f.seed('plan-a', 1_000)
    await f.seed('plan-b', 1_001)
    const queries: { sql: string; values: readonly SqliteValue[] }[] = []
    f.failRead((sql, values) => { queries.push({ sql, values: [...values] }); return undefined })
    const allocations = () => queries.filter(query => query.sql.includes('COALESCE(MAX(recoveryOrder)'))
    const orders = async () => (await f.database.getAll<{ recoveryOrder: number }>(
      'SELECT recoveryOrder FROM agent_task_schedule_claims WHERE dueAt >= 1000 ORDER BY dueAt',
    )).map(row => row.recoveryOrder)
    const claims = await store.claimDue({ now: 1_002, limit: 8 })
    expect(claims.map(row => row.planId)).toEqual(['plan-a', 'plan-b', 'plan-c'])
    expect(await orders()).toEqual([1_001, 1_002, 1_003])
    const ids = claims.map(row => row.id)
    expect(new Set(await store.readRecoveryClaimIds({ now: 1_002 }))).toEqual(new Set(ids))
    expect(allocations()).toHaveLength(1)
    expect(await store.claimDue({ now: 1_003, limit: 8 })).toEqual([])
    expect(await store.claimUnsettled({ now: 1_101, limit: 8 })).toEqual([])
    expect(allocations()).toHaveLength(1)
    expect((await store.claimUnsettled({ now: 1_102, limit: 8 })).map(row => row.id)).toEqual(ids)
    expect(await orders()).toEqual([1_004, 1_005, 1_006])
    expect(allocations()).toHaveLength(2)
    f.failRead()

    const [allocation] = allocations()
    const recovery = queries.find(query => /SELECT \* FROM agent_task_schedule_claims\s+WHERE state NOT IN/.test(query.sql)
      && !query.sql.includes('ORDER BY'))
    const reclaim = queries.find(query => query.sql.includes('ORDER BY recoveryOrder LIMIT'))
    if (!allocation || !recovery || !reclaim) throw new Error('Expected the owning allocation and recovery queries')
    const explain = (query: typeof allocation) => f.database.getAll<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${query.sql}`, query.values,
    )
    const allocationPlan = await explain(allocation)
    expect(allocationPlan.some(row => row.detail.startsWith('SEARCH agent_task_schedule_claims USING COVERING INDEX'))).toBe(true)
    const partialIndexes = (await f.database.getAll<{ name: string; partial: number }>(
      'PRAGMA index_list(agent_task_schedule_claims)',
    )).filter(row => row.partial === 1).map(row => row.name)
    for (const query of [recovery, reclaim]) {
      const details = (await explain(query)).map(row => row.detail).join('\n')
      expect(partialIndexes.some(name => details.includes(`USING INDEX ${name}`))).toBe(true)
      expect(details).not.toContain('USE TEMP B-TREE')
    }
  } finally { f.dispose() }
})

test.each(['claimDue', 'claimUnsettled'] as const)('%s rolls back the whole batch when the second recovery order is unsafe', async method => {
  const f = fixture()
  try {
    const store = f.store()
    await store.readOccurrence('initialize')
    await f.seed('plan-a', 1_000)
    await f.seed('plan-b', 1_001)
    if (method === 'claimUnsettled') await store.claimDue({ now: 1_001, limit: 2 })
    await insertLatestOccurrenceFixture(f.database, {
      id: 'terminal', planId: 'history', dueAt: 900, recoveryOrder: Number.MAX_SAFE_INTEGER - 1,
    })
    const before = await f.rows()
    const cursors = [await f.dueAt('plan-a'), await f.dueAt('plan-b')]
    await expect(store[method]({ now: 1_101, limit: 2 })).rejects.toThrow()
    expect(await f.rows()).toEqual(before)
    expect([await f.dueAt('plan-a'), await f.dueAt('plan-b')]).toEqual(cursors)
    const [claim] = await store[method]({ now: 1_101, limit: 1 })
    expect(claim.planId).toBe('plan-a')
    expect((await f.rows()).find(row => row.id === claim.id)?.recoveryOrder).toBe(Number.MAX_SAFE_INTEGER)
  } finally { f.dispose() }
})

test.each([
  { order: 'due-at', indexName: 'agent_task_schedule_latest_plan', expected: 'history-0399' },
  { order: 'plan-revision', indexName: 'agent_task_schedule_latest_revision', expected: 'revised' },
] as const)('latest observation uses the $order index rather than scanning a plan history', async ({ order, indexName, expected }) => {
  const f = fixture()
  try {
    const store = f.store()
    await store.readOccurrence('initialize')
    await f.database.transaction(async transaction => {
      for (let index = 0; index < 400; index += 1) {
        await insertLatestOccurrenceFixture(transaction, {
          id: `history-${String(index).padStart(4, '0')}`, planId: 'plan', dueAt: index, recoveryOrder: index + 1,
        })
      }
      await insertLatestOccurrenceFixture(transaction, { id: 'other', planId: 'other-plan', dueAt: 10_000, recoveryOrder: 401 })
      await insertLatestOccurrenceFixture(transaction, { id: 'revised', planId: 'plan', dueAt: 1, recoveryOrder: 402, planRevision: 2 })
    })
    let source: string | undefined
    f.failRead(sql => { if (sql.startsWith('WITH requested')) source = sql; return undefined })
    expect((await store.listLatestOccurrences({ planIds: ['plan'], order })).map(row => row.claim.id)).toEqual([expected])
    f.failRead()
    expect(source).toBeDefined()
    const queryPlan = await f.database.getAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${source!}`, ['plan'])
    const details = queryPlan.map(row => row.detail).join('\n')
    expect(details).toMatch(new RegExp(`SEARCH latest USING (?:COVERING )?INDEX ${indexName}`))
    expect(details).not.toMatch(/SCAN (?:latest|selected)/)
  } finally { f.dispose() }
})

test.each([1, 2, 3, 4, 5])('upgrading version %i preserves claims, leases, revisions and advanced cursors across reopen', async version => {
  const f = fixture()
  try {
    await f.seed('plan', 1_000, 100)
    const original = f.store(), [claim] = await original.claimDue({ now: 1_000, limit: 1 })
    const rows = await f.rows(), cursor = await f.dueAt()
    const version1 = await f.database.getFirst('SELECT * FROM platform_schema_migrations WHERE scope = ? AND version = 1', ['agent-task-schedules'])
    // Reconstruct a deployed schema, keeping its actual row and migrations.
    if (version < 3) await f.database.exec('DROP INDEX agent_task_schedule_latest_revision')
    if (version === 1) await f.database.exec('DROP INDEX agent_task_schedule_latest_plan')
    await f.database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version > ?', ['agent-task-schedules', version])
    f.reopen()
    const observer = f.store('observer')
    expect((await observer.listLatestOccurrences({ planIds: ['plan'], order: 'plan-revision' }))[0].claim).toEqual(claim)
    expect(await f.rows()).toEqual(rows)
    expect(await f.dueAt()).toBe(cursor)
    expect(await f.database.getFirst('SELECT * FROM platform_schema_migrations WHERE scope = ? AND version = 1', ['agent-task-schedules'])).toEqual(version1)
    expect(await f.database.getAll('SELECT version, name FROM platform_schema_migrations WHERE scope = ? ORDER BY version', ['agent-task-schedules'])).toEqual([
      { version: 1, name: 'scheduled-occurrences-and-dispatch-claims' },
      { version: 2, name: 'latest-occurrence-per-plan' },
      { version: 3, name: 'latest-occurrence-per-plan-revision' },
      { version: 4, name: 'scheduled-agent-failure-reason' },
      { version: 5, name: 'scheduled-conversation-failure-reason' },
      { version: 6, name: 'scheduled-conversation-scope-failure-reason' },
    ])
    const columns = await f.database.getAll<{ name: string | null; desc: number; key: number }>('PRAGMA index_xinfo(agent_task_schedule_latest_plan)')
    expect(columns.filter(row => row.key === 1).map(row => [row.name, row.desc])).toEqual([
      ['planId', 0], ['dueAt', 1], ['id', 1],
    ])
    const revisionColumns = await f.database.getAll<{ name: string | null; desc: number; key: number }>('PRAGMA index_xinfo(agent_task_schedule_latest_revision)')
    expect(revisionColumns.filter(row => row.key === 1).map(row => [row.name, row.desc])).toEqual([
      ['planId', 0], ['planRevision', 1], ['dueAt', 1], ['id', 1],
    ])
    await observer.listLatestOccurrences({ planIds: ['plan'] })
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations WHERE scope = ?', ['agent-task-schedules'])).toHaveLength(6)
    expect(f.plans.advance).toHaveBeenCalledTimes(1)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test.each([2, 3])('a failed version-%i index migration rolls back and permits a non-destructive retry', async version => {
  const f = fixture()
  try {
    await f.store().readOccurrence('initialize')
    await insertLatestOccurrenceFixture(f.database, { id: 'existing', planId: 'plan', dueAt: 1_000, recoveryOrder: 1 })
    const before = await f.rows()
    const indexName = version === 2 ? 'agent_task_schedule_latest_plan' : 'agent_task_schedule_latest_revision'
    await f.database.exec('DROP INDEX agent_task_schedule_latest_revision')
    if (version === 2) await f.database.exec('DROP INDEX agent_task_schedule_latest_plan')
    await f.database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version >= ?', ['agent-task-schedules', version])
    const error = new Error('Synthetic index migration failure')
    f.failExec(sql => sql.includes('CREATE INDEX IF NOT EXISTS ' + indexName) ? error : undefined)
    const observer = f.store('observer')
    await expect(observer.listLatestOccurrences({ planIds: ['plan'] })).rejects.toBe(error)
    expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", [indexName])).toEqual([])
    expect(await f.database.getFirst('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['agent-task-schedules', version])).toBeNull()
    expect(await f.rows()).toEqual(before)
    f.failExec()
    expect((await observer.listLatestOccurrences({ planIds: ['plan'], order: 'plan-revision' }))[0].claim.id).toBe('existing')
    expect(await f.rows()).toEqual(before)
  } finally { f.dispose() }
})

for (const invalid of [
  { name: '101 plans', planIds: Array.from({ length: 101 }, (_, index) => `plan-${index}`) },
  { name: 'duplicate plans', planIds: ['plan', 'plan'] },
  { name: 'empty plan ID', planIds: [''] },
  { name: 'blank plan ID', planIds: [' \t '] },
  { name: 'oversized plan ID', planIds: ['x'.repeat(513)] },
  { name: 'non-string plan ID', planIds: [42] },
  { name: 'non-array input', planIds: 'plan' },
  { name: 'null input', planIds: null },
]) {
  test(`latest observation rejects ${invalid.name} before initializing or reading scheduling`, async () => {
    const f = fixture()
    try {
      await expect(f.store().listLatestOccurrences({ planIds: invalid.planIds as unknown as readonly string[] })).rejects.toThrow()
      expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE name IN ('agent_task_schedule_claims', 'platform_schema_migrations')")).toEqual([])
      expect(f.transactionEvents).toEqual([])
      expect(f.plans.listDue).not.toHaveBeenCalled()
    } finally { f.dispose() }
  })
}

for (const planIds of [[], ['plan']]) {
  test(`pre-cancelled latest observation with ${planIds.length} plans rejects before initializing`, async () => {
    const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic cancelled latest observation')
    try {
      controller.abort(reason)
      await expect(f.store().listLatestOccurrences({ planIds, signal: controller.signal })).rejects.toBe(reason)
      expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE name IN ('agent_task_schedule_claims', 'platform_schema_migrations')")).toEqual([])
      expect(f.transactionEvents).toEqual([])
    } finally { f.dispose() }
  })
}

test('cancellation during the latest query propagates instead of returning rows or modifying claims', async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic late latest-read cancellation')
  try {
    const store = f.store()
    await f.seed()
    await store.claimDue({ now: 1_000, limit: 1 })
    const before = await f.rows()
    f.failRead(sql => { if (sql.startsWith('WITH requested')) controller.abort(reason); return undefined })
    await expect(store.listLatestOccurrences({ planIds: ['plan'], signal: controller.signal })).rejects.toBe(reason)
    expect(await f.rows()).toEqual(before)
    f.failRead()
    expect(await store.listLatestOccurrences({ planIds: ['plan'] })).toHaveLength(1)
    expect(f.plans.advance).toHaveBeenCalledTimes(1)
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

test('cancellation during metadata initialization prevents the latest query and preserves existing rows', async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic initialization cancellation')
  try {
    await f.seed()
    await f.store().claimDue({ now: 1_000, limit: 1 })
    const before = await f.rows()
    let readLatest = false
    f.failRead(sql => {
      if (sql.startsWith('SELECT version FROM platform_schema_migrations')) controller.abort(reason)
      if (sql.startsWith('WITH requested')) readLatest = true
      return undefined
    })
    await expect(f.store('observer').listLatestOccurrences({ planIds: ['plan'], signal: controller.signal })).rejects.toBe(reason)
    expect(readLatest).toBe(false)
    expect(await f.rows()).toEqual(before)
  } finally { f.dispose() }
})

test('latest query failures propagate unchanged and a fresh observation succeeds without claim changes', async () => {
  const f = fixture(), error = new Error('Synthetic latest-read failure')
  try {
    await f.seed()
    const store = f.store(), [claim] = await store.claimDue({ now: 1_000, limit: 1 })
    const before = await f.rows()
    f.failRead(sql => sql.startsWith('WITH requested') ? error : undefined)
    await expect(store.listLatestOccurrences({ planIds: ['plan'] })).rejects.toBe(error)
    expect(await f.rows()).toEqual(before)
    f.failRead()
    expect((await store.listLatestOccurrences({ planIds: ['plan'] }))[0].claim).toEqual(claim)
    expect(await f.rows()).toEqual(before)
  } finally { f.dispose() }
})

for (const invalid of [
  { name: 'run identity', update: "runId = 'invalid identity'" },
  { name: 'plan revision', update: 'planRevision = 1.5' },
  { name: 'reason', update: "reason = 'invalid reason'" },
]) {
  test(`a malformed latest ${invalid.name} is an error, not an absent row or an older fallback`, async () => {
    const f = fixture()
    try {
      const store = f.store()
      await store.readOccurrence('initialize')
      await insertLatestOccurrenceFixture(f.database, { id: 'older', planId: 'plan', dueAt: 100, recoveryOrder: 1 })
      await insertLatestOccurrenceFixture(f.database, { id: 'latest', planId: 'plan', dueAt: 200, recoveryOrder: 2 })
      await f.database.run(`UPDATE agent_task_schedule_claims SET ${invalid.update} WHERE id = 'latest'`)
      const before = await f.rows()
      await expect(store.listLatestOccurrences({ planIds: ['plan'] })).rejects.toBeInstanceOf(AgentTaskSchedulePersistenceDataError)
      expect(await store.listLatestOccurrences({ planIds: ['unrelated'] })).toEqual([])
      expect(await f.rows()).toEqual(before)
      expect(f.launch).not.toHaveBeenCalled()
    } finally { f.dispose() }
  })
}

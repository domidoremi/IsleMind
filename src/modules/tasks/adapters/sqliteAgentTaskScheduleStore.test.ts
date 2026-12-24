import { expect, jest, test } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { createAgentTaskScheduler, type AgentTaskSchedulerClaimsPort,
  type AgentTaskSchedulerRunSnapshot } from '../application/agentTaskScheduler'
import { createSqliteAgentTaskScheduleStore, AgentTaskSchedulePersistenceDataError,
  type SqliteAgentTaskSchedulePlansPort } from './sqliteAgentTaskScheduleStore'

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
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql); const failure = execFailure?.(sql); if (failure) throw failure },
    async run(sql, values = []) {
      const failure = runFailure?.(sql); if (failure) throw failure
      const result = native.query(sql).run(...values)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.query(sql).get(...values) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.query(sql).all(...values) as readonly Row[]
    },
  }
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <Value,>(work: () => Promise<Value>): Promise<Value> => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  const database: SqliteDatabase = {
    exec: sql => enqueue(() => executor.exec(sql)),
    run: (sql, values) => enqueue(() => executor.run(sql, values)),
    getFirst: (sql, values) => enqueue(() => executor.getFirst(sql, values)),
    getAll: (sql, values) => enqueue(() => executor.getAll(sql, values)),
    transaction: work => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const result = await work(executor); native.exec('COMMIT'); return result }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }),
  }
  const advance = async (transaction: SqliteExecutor, plan: { planId: string; planRevision: number; dueAt: number }) => {
    const updated = await transaction.run(`
      UPDATE schedule_test_plans SET dueAt = CASE WHEN repeatMs IS NULL THEN NULL ELSE dueAt + repeatMs END
      WHERE id = ? AND revision = ? AND dueAt = ? AND enabled = 1
    `, [plan.planId, plan.planRevision, plan.dueAt])
    return updated.changes === 1
  }
  const plans = {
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
    isAdmitted: jest.fn(async (transaction: SqliteExecutor, plan: { planId: string; planRevision: number }) =>
      !!await transaction.getFirst('SELECT id FROM schedule_test_plans WHERE id = ? AND revision = ? AND enabled = 1',
        [plan.planId, plan.planRevision])),
  } satisfies SqliteAgentTaskSchedulePlansPort
  let sequence = 0
  const store = (ownerId = 'dispatcher-a') => createSqliteAgentTaskScheduleStore(
    { get: async () => database }, plans, { ownerId, leaseMs: 100, ids: { next: prefix => `${prefix}-${++sequence}` } },
  )
  const runs = new Map<string, AgentTaskSchedulerRunSnapshot>()
  const read = jest.fn(async (runId: string) => runs.get(runId) ?? null)
  const launch = jest.fn(async ({ runId }: { runId: string }) => { runs.set(runId, { runId, status: 'running' }); return { runId } })
  const scheduler = (claims: AgentTaskSchedulerClaimsPort, now: () => number = () => 1_000, batchSize = 8) =>
    createAgentTaskScheduler({ clock: { now }, claims, runs: { read, launch }, isActive: () => true, isForeground: () => true, batchSize })
  return { database, plans, advance, store, runs, read, launch, scheduler,
    seed: (id = 'plan', dueAt = 1_000, repeatMs: number | null = null) => database.run(
      'INSERT INTO schedule_test_plans VALUES (?, 1, ?, ?, 1)', [id, dueAt, repeatMs]),
    dueAt: async (id = 'plan') => (await database.getFirst<{ dueAt: number | null }>(
      'SELECT dueAt FROM schedule_test_plans WHERE id = ?', [id]))?.dueAt,
    rows: () => database.getAll<{ id: string; planId: string; runId: string; state: string; revision: number; recoveryOrder: number }>(
      'SELECT * FROM agent_task_schedule_claims ORDER BY dueAt, id'),
    failRun: (failure?: typeof runFailure) => { runFailure = failure },
    failExec: (failure?: typeof execFailure) => { execFailure = failure },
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
      ['agent-task-schedules'])).toEqual({ count: 1 })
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

test('cancellation after a committed dispatch barrier rolls back known unstarted work using cleanup CAS', async () => {
  const f = fixture()
  try {
    await f.seed()
    const store = f.store(), controller = new AbortController()
    let cancelled = false
    const claims: AgentTaskSchedulerClaimsPort = { ...store, async compareAndSet(expected, update, input) {
      const result = await store.compareAndSet(expected, update, input)
      if (result && update.state === 'dispatching' && !cancelled) { cancelled = true; controller.abort() }
      return result
    } }
    const coordinator = f.scheduler(claims)
    expect(await coordinator.tick({ signal: controller.signal })).toMatchObject({ kind: 'cancelled', dispatched: 0 })
    const [row] = await f.rows()
    expect(row.state).toBe('claimed')
    expect(f.launch).not.toHaveBeenCalled()
    expect(await coordinator.tick()).toMatchObject({ dispatched: 1, accepted: 1 })
    expect(f.launch).toHaveBeenCalledTimes(1)
    expect((await f.rows())[0].runId).toBe(row.runId)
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
    expect(f.launch).not.toHaveBeenCalled()
  } finally { f.dispose() }
})

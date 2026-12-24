import { expect, jest, test } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { AgentTaskExecutionPlanConflictError, AgentTaskExecutionPlansFullError,
  type AgentTaskExecutionPlanInput } from '../application/agentTaskExecutionPlans'
import { createSqliteAgentTaskExecutionPlanRepository, AgentTaskExecutionPlanPersistenceDataError } from './sqliteAgentTaskExecutionPlanRepository'
import { createSqliteAgentTaskScheduleStore } from './sqliteAgentTaskScheduleStore'
import { createAgentTaskScheduler, type AgentTaskSchedulerRunSnapshot } from '../application/agentTaskScheduler'

interface NativeDatabase {
  exec(sql: string): void
  query(sql: string): {
    run(...values: readonly SqliteValue[]): { changes: number; lastInsertRowid: number | bigint }
    get(...values: readonly SqliteValue[]): unknown
    all(...values: readonly SqliteValue[]): readonly unknown[]
  }
  close(): void
}

const firstDueAt = Date.UTC(2027, 0, 30, 12, 15)
const input: AgentTaskExecutionPlanInput = { id: 'plan-a', agentId: 'agent-a', agentRevision: 3,
  conversationId: 'conversation-a', text: 'Synthetic report task', firstDueAt, repeat: 'once',
  timeZone: 'UTC', analysisOnly: true, enabled: true }

function fixture() {
  const { Database } = require('bun:sqlite') as { Database: new (path: string) => NativeDatabase }
  const directory = mkdtempSync(join(tmpdir(), 'islemind-execution-plans-'))
  let native: NativeDatabase
  const open = () => {
    native = new Database(join(directory, 'plans.db'))
    native.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  }
  open()
  let runFailure: ((sql: string) => Error | undefined) | undefined
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const failure = runFailure?.(sql)
      if (failure) throw failure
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
  const database: SqliteDatabase = { exec: sql => enqueue(() => executor.exec(sql)),
    run: (sql, values) => enqueue(() => executor.run(sql, values)),
    getFirst: (sql, values) => enqueue(() => executor.getFirst(sql, values)),
    getAll: (sql, values) => enqueue(() => executor.getAll(sql, values)),
    transaction: work => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const result = await work(executor); native.exec('COMMIT'); return result }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }),
  }
  const provider = { get: async () => database }
  const repository = () => createSqliteAgentTaskExecutionPlanRepository(provider)
  const plans = repository()
  const save = (value = input) => plans.save(value, undefined, { now: firstDueAt - 60_000 })
  let ids = 0
  const store = async (ownerId = 'dispatcher-a') => createSqliteAgentTaskScheduleStore(provider,
    await plans.schedulePlans(), { ownerId, leaseMs: 100, ids: { next: prefix => `${prefix}-${++ids}` } })
  return { database, plans, repository, save, store,
    claims: () => database.getAll<{ id: string; planId: string; occurrenceId: string; runId: string; state: string }>(
      'SELECT * FROM agent_task_schedule_claims ORDER BY dueAt, id'),
    failRun: (failure?: typeof runFailure) => { runFailure = failure },
    reopen() { native.close(); open() },
    dispose() { native.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('persists explicit execution intent, pins Agent revision and restores the cursor on a new connection', async () => {
  const f = fixture()
  try {
    const saved = await f.save()
    expect(saved).toEqual({ ...input, revision: 1, nextDueAt: firstDueAt })
    expect(Object.isFrozen(saved)).toBe(true)
    f.reopen()
    const restored = f.repository()
    expect(await restored.get(input.id)).toEqual(saved)
    expect(await restored.list({ conversationId: input.conversationId })).toEqual([saved])
    expect(await restored.list({ conversationId: 'other' })).toEqual([])
  } finally { f.dispose() }
})

test('does not promote legacy reminders, accept implicit permission fields, or create a past plan', async () => {
  const f = fixture()
  try {
    const legacy = { id: input.id, conversationId: input.conversationId, text: input.text, dueAt: firstDueAt, repeat: 'once' }
    for (const value of [legacy, { ...input, background: true }, { ...input, approved: true },
      { ...input, analysisOnly: undefined }, { ...input, agentRevision: 0 }, { ...input, timeZone: 'Invalid/Zone' },
      { ...input, timeZone: '+02:00' }, { ...input, timeZone: ' UTC' },
      { ...input, firstDueAt: NaN }, { ...input, text: '  ' }]) {
      await expect(f.plans.save(value as AgentTaskExecutionPlanInput, undefined,
        { now: firstDueAt - 1 })).rejects.toThrow()
    }
    await expect(f.plans.save(input, undefined, { now: firstDueAt })).rejects.toThrow()
    expect(await f.plans.list({ conversationId: input.conversationId })).toEqual([])
  } finally { f.dispose() }
})

test('concurrent creation and edits use durable revision conflicts without overwriting the winner', async () => {
  const f = fixture()
  try {
    const other = f.repository(), options = { now: firstDueAt - 1 }
    const creates = await Promise.allSettled([f.plans.save(input, undefined, options), other.save(input, undefined, options)])
    expect(creates.filter(value => value.status === 'fulfilled')).toHaveLength(1)
    const rejected = creates.find(value => value.status === 'rejected')
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    const edits = await Promise.allSettled([
      f.plans.save({ ...input, text: 'First edit' }, 1, options), other.save({ ...input, text: 'Other edit' }, 1, options),
    ])
    expect(edits.filter(value => value.status === 'fulfilled')).toHaveLength(1)
    expect((await f.plans.get(input.id))?.revision).toBe(2)
    await expect(f.plans.setEnabled(input.id, 1, false, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
  } finally { f.dispose() }
})

for (const [repeat, nextDueAt] of [['once', null], ['daily', Date.UTC(2027, 1, 9, 12, 15)],
  ['weekly', Date.UTC(2027, 1, 13, 12, 15)]] as const) {
  test(`real ${repeat} plan advances atomically with its claim, skipping missed dates without backfill`, async () => {
    const f = fixture()
    try {
      await f.save({ ...input, repeat })
      const store = await f.store()
      const [claim] = await store.claimDue({ now: Date.UTC(2027, 1, 8, 13), limit: 1 })
      expect(claim.occurrenceId).toBe(`schedule:v1:plan-a:1:${firstDueAt}`)
      expect((await f.plans.get(input.id))?.nextDueAt).toBe(nextDueAt)
      expect((await f.plans.get(input.id))?.revision).toBe(1)
      expect(await store.compareAndSet(claim, { state: 'dispatching' },
        { now: Date.UTC(2027, 1, 8, 13) + 1 })).toMatchObject({ state: 'dispatching', runId: claim.runId })
      expect(await store.claimDue({ now: Date.UTC(2027, 1, 20), limit: 1 })).toHaveLength(0)
      expect(await f.claims()).toHaveLength(1)
    } finally { f.dispose() }
  })
}

test('a real SQLite claim trigger failure rolls back advancement, retaining the exact first occurrence for retry', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store()
    await store.claimDue({ now: firstDueAt - 1, limit: 1 })
    await f.database.exec(`CREATE TRIGGER synthetic_claim_failure BEFORE INSERT ON agent_task_schedule_claims
      BEGIN SELECT RAISE(ABORT, 'synthetic claim failure'); END;`)
    await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toThrow('synthetic claim failure')
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt)
    expect(await f.claims()).toEqual([])
    await f.database.exec('DROP TRIGGER synthetic_claim_failure')
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toHaveLength(1)
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(Date.UTC(2027, 0, 31, 12, 15))
  } finally { f.dispose() }
})

test('competing dispatchers using the production plan source create one fixed run and one advancement', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const first = await f.store('first'), second = await f.store('second')
    const result = await Promise.all([first.claimDue({ now: firstDueAt, limit: 1 }), second.claimDue({ now: firstDueAt, limit: 1 })])
    expect(result.flat()).toHaveLength(1)
    expect(await f.claims()).toHaveLength(1)
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(Date.UTC(2027, 0, 31, 12, 15))
  } finally { f.dispose() }
})

test('the production SQL excludes an occupied overdue plan before LIMIT, admitting an independent plan', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    await f.save({ ...input, id: 'plan-b', firstDueAt: firstDueAt + 1 })
    const store = await f.store()
    const [old] = await store.claimDue({ now: firstDueAt, limit: 1 })
    await store.compareAndSet(old, { state: 'paused' }, { now: firstDueAt + 1 })
    const [independent] = await store.claimDue({ now: firstDueAt + 7 * 86_400_000, limit: 1 })
    expect(independent.planId).toBe('plan-b')
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(Date.UTC(2027, 0, 31, 12, 15))
  } finally { f.dispose() }
})

test('disabled, replaced and re-enabled bindings cannot dispatch an older claimed occurrence', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store()
    const [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    const disabled = await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt + 1 })
    expect(disabled).toMatchObject({ enabled: false, revision: 2, nextDueAt: Date.UTC(2027, 0, 31, 12, 15) })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt + 2 })).toBeUndefined()
    const enabled = await f.plans.setEnabled(input.id, 2, true, { now: firstDueAt + 3 })
    expect(enabled).toMatchObject({ revision: 3, nextDueAt: disabled.nextDueAt })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt + 4 })).toBeUndefined()
    await expect(f.plans.save({ ...input, firstDueAt: firstDueAt + 1_000 }, 2,
      { now: firstDueAt + 5 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    const replacement = await f.plans.save({ ...input, firstDueAt: firstDueAt + 1_000, agentRevision: 4 }, 3,
      { now: firstDueAt + 5 })
    expect(replacement).toMatchObject({ revision: 4, nextDueAt: firstDueAt + 1_000, agentRevision: 4 })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt + 6 })).toBeUndefined()
  } finally { f.dispose() }
})

test('a consumed once plan remains consumed after disable, re-enable and restart', async () => {
  const f = fixture()
  try {
    await f.save()
    const store = await f.store()
    const [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    await store.compareAndSet(claim, { state: 'succeeded' }, { now: firstDueAt + 1 })
    await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt + 2 })
    await f.plans.setEnabled(input.id, 2, true, { now: firstDueAt + 3 })
    f.reopen()
    const restored = f.repository()
    expect((await restored.get(input.id))?.nextDueAt).toBeNull()
    expect(await store.claimDue({ now: firstDueAt + 1_000, limit: 1 })).toEqual([])
    expect(await f.claims()).toHaveLength(1)
  } finally { f.dispose() }
})

test('a recurring plan retains occurrence history and admits its next date only after settlement', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store()
    const [first] = await store.claimDue({ now: firstDueAt, limit: 1 })
    await store.compareAndSet(first, { state: 'failed' }, { now: firstDueAt + 1 })
    const tomorrow = Date.UTC(2027, 0, 31, 12, 15)
    const [second] = await store.claimDue({ now: tomorrow, limit: 1 })
    expect(second.runId).not.toBe(first.runId)
    expect(second.occurrenceId).toBe(`schedule:v1:plan-a:1:${tomorrow}`)
    expect(await f.claims()).toHaveLength(2)
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(Date.UTC(2027, 1, 1, 12, 15))
  } finally { f.dispose() }
})

test('cancellation during plan update rolls back its cursor and claim using the same transaction', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store(), controller = new AbortController()
    f.failRun(sql => { if (sql.includes('UPDATE agent_task_execution_plans SET nextDueAt')) controller.abort(); return undefined })
    await expect(store.claimDue({ now: firstDueAt, limit: 1, signal: controller.signal })).rejects.toThrow()
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt)
    expect(await f.claims()).toEqual([])
    f.failRun()
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toHaveLength(1)
  } finally { f.dispose() }
})

test('cancellation during save and enable writes leaves the previous durable plan unchanged', async () => {
  const f = fixture()
  try {
    const saved = await f.save()
    for (const write of [
      (signal: AbortSignal) => f.plans.save({ ...input, text: 'Cancelled edit' }, 1, { now: firstDueAt - 1, signal }),
      (signal: AbortSignal) => f.plans.setEnabled(input.id, 1, false, { now: firstDueAt - 1, signal }),
    ]) {
      const controller = new AbortController()
      f.failRun(sql => { if (sql.includes('INSERT INTO agent_task_execution_plans')) controller.abort(); return undefined })
      await expect(write(controller.signal)).rejects.toThrow()
      f.failRun()
      expect(await f.plans.get(input.id)).toEqual(saved)
    }
  } finally { f.dispose() }
})

test('an aborted read or invalid page fails rather than returning an empty successful result', async () => {
  const f = fixture()
  try {
    await f.save()
    const controller = new AbortController()
    controller.abort()
    await expect(f.plans.get(input.id, controller.signal)).rejects.toThrow()
    await expect(f.plans.list({ conversationId: input.conversationId, signal: controller.signal })).rejects.toThrow()
    await expect(f.plans.list({ conversationId: input.conversationId, limit: 52 })).rejects.toThrow()
    expect(await f.plans.list({ conversationId: input.conversationId, afterId: input.id })).toEqual([])
  } finally { f.dispose() }
})

test('malformed or index-mismatched records cannot be read, advanced, or overwritten as if absent', async () => {
  const f = fixture()
  try {
    const store = await f.store()
    await f.save()
    const originals = JSON.stringify(input)
    for (const [field, value] of [['inputJson', '{'], ['inputJson', JSON.stringify({ ...input, id: 'other' })],
      ['conversationId', 'other'], ['nextDueAt', firstDueAt - 1]] as const) {
      await f.database.run(`UPDATE agent_task_execution_plans SET ${field} = ? WHERE id = ?`, [value, input.id])
      await expect(f.plans.get(input.id)).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
      await expect(f.plans.save(input, 1, { now: firstDueAt - 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
      await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
      await f.database.run('UPDATE agent_task_execution_plans SET inputJson = ?, conversationId = ?, nextDueAt = ? WHERE id = ?',
        [originals, input.conversationId, firstDueAt, input.id])
    }
    expect(await f.claims()).toEqual([])
  } finally { f.dispose() }
})

test('plan storage stays bounded without preventing edits to an existing plan', async () => {
  const f = fixture()
  try {
    await f.save()
    for (let index = 1; index < 100; index += 1) await f.save({ ...input, id: `plan-${index}` })
    await expect(f.save({ ...input, id: 'overflow' })).rejects.toBeInstanceOf(AgentTaskExecutionPlansFullError)
    expect((await f.plans.save({ ...input, text: 'Edit within the bound' }, 1, { now: firstDueAt - 1 })).revision).toBe(2)
    expect(await f.plans.list({ conversationId: input.conversationId, limit: 51 })).toHaveLength(51)
  } finally { f.dispose() }
})

test('a known disabled plan never produces a due occurrence', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, enabled: false })
    const store = await f.store()
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toEqual([])
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt)
    expect(await f.claims()).toEqual([])
  } finally { f.dispose() }
})

test('a future persisted schema is rejected without adding migrations or overwriting plans', async () => {
  const f = fixture()
  try {
    const saved = await f.save()
    await f.database.run(`INSERT INTO platform_schema_migrations (scope, version, name, appliedAt)
      VALUES ('agent-task-execution-plans', 2, 'synthetic future schema', 0)`)
    const older = f.repository()
    await expect(older.get(input.id)).rejects.toThrow('Unsupported scheduled task plan schema')
    await expect(older.save(input, 1, { now: firstDueAt - 1 })).rejects.toThrow('Unsupported scheduled task plan schema')
    expect(await f.plans.get(input.id)).toEqual(saved)
    expect(await f.database.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM platform_schema_migrations')).toEqual({ count: 2 })
  } finally { f.dispose() }
})

for (const change of ['edit', 'disable-reenable'] as const) {
  test(`a ${change} retires a known undispatched old claim and admits the new occurrence once`, async () => {
    const f = fixture()
    try {
      await f.save({ ...input, repeat: change === 'edit' ? 'once' : 'daily' })
      const store = await f.store(), [old] = await store.claimDue({ now: firstDueAt, limit: 1 })
      const nextDueAt = change === 'edit' ? firstDueAt + 200 : Date.UTC(2027, 0, 31, 12, 15)
      if (change === 'edit') {
        await f.plans.save({ ...input, firstDueAt: nextDueAt }, 1, { now: firstDueAt + 1 })
      } else {
        await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt + 1 })
        await f.plans.setEnabled(input.id, 2, true, { now: firstDueAt + 2 })
      }
      const runs = new Map<string, AgentTaskSchedulerRunSnapshot>()
      const launch = jest.fn(async ({ runId }: { runId: string }) => {
        runs.set(runId, { runId, status: 'running' }); return { runId }
      })
      const scheduler = createAgentTaskScheduler({ clock: { now: () => nextDueAt }, claims: store,
        runs: { read: async runId => runs.get(runId) ?? null, launch }, isActive: () => true, isForeground: () => true })
      expect(await scheduler.tick()).toMatchObject({ dispatched: 1, accepted: 1 })
      expect((await store.readOccurrence(old.id))).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
      expect(launch).toHaveBeenCalledTimes(1)
      expect(launch.mock.calls[0][0].runId).not.toBe(old.runId)
      await scheduler.tick()
      expect(launch).toHaveBeenCalledTimes(1)
      expect(await f.claims()).toHaveLength(2)
    } finally { f.dispose() }
  })
}

for (const state of ['dispatching', 'accepted'] as const) {
  test(`a plan edit never retires or replays an uncertain ${state} occurrence`, async () => {
    const f = fixture()
    try {
      await f.save()
      const store = await f.store(), [old] = await store.claimDue({ now: firstDueAt, limit: 1 })
      const dispatching = await store.compareAndSet(old, { state: 'dispatching' }, { now: firstDueAt })
      expect(dispatching).toBeDefined()
      if (state === 'accepted') await store.compareAndSet(dispatching!, { state }, { now: firstDueAt + 1 })
      await f.plans.save({ ...input, firstDueAt: firstDueAt + 200 }, 1, { now: firstDueAt + 2 })
      const launch = jest.fn(async ({ runId }: { runId: string }) => ({ runId }))
      const scheduler = createAgentTaskScheduler({ clock: { now: () => firstDueAt + 200 }, claims: store,
        runs: { read: async () => null, launch }, isActive: () => true, isForeground: () => true })
      expect(await scheduler.tick()).toMatchObject({ dispatched: 0, needsReview: 1 })
      expect((await store.readOccurrence(old.id))).toMatchObject({ claim: { state: 'needs-review' }, reason: 'missing-run' })
      expect(launch).not.toHaveBeenCalled()
      expect(await f.claims()).toHaveLength(1)
    } finally { f.dispose() }
  })
}

test('an enabled repeating plan with a missing cursor is a persistence error, not an empty due batch', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store()
    await f.database.run('UPDATE agent_task_execution_plans SET nextDueAt = NULL WHERE id = ?', [input.id])
    await expect(f.plans.get(input.id)).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    expect(await f.claims()).toEqual([])
  } finally { f.dispose() }
})

test('null-cursor inspection accepts 100 legitimately consumed once plans and rejects an overfull collection', async () => {
  const f = fixture()
  try {
    for (let index = 0; index < 100; index += 1) await f.save({ ...input, id: `consumed-${index}` })
    const store = await f.store()
    for (let batch = 0; batch < 4; batch += 1) await store.claimDue({ now: firstDueAt, limit: 32 })
    expect(await f.claims()).toHaveLength(100)
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toEqual([])
    const overflow = { ...input, id: 'synthetic-overflow' }
    await f.database.run(`INSERT INTO agent_task_execution_plans (id, revision, inputJson, enabled, nextDueAt, conversationId)
      VALUES (?, 1, ?, 1, NULL, ?)`, [overflow.id, JSON.stringify(overflow), overflow.conversationId])
    await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    expect(await f.claims()).toHaveLength(100)
  } finally { f.dispose() }
})

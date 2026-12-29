import { expect, test } from '@jest/globals'
import { DatabaseSync } from 'node:sqlite'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { AgentTaskExecutionPlanRetiredError, type AgentTaskExecutionPlanInput } from '../application/agentTaskExecutionPlans'
import { createSqliteAgentTaskExecutionPlanRepository } from './sqliteAgentTaskExecutionPlanRepository'
import { createSqliteAgentTaskScheduleDataReset } from './sqliteAgentTaskScheduleDataReset'
import { createSqliteAgentTaskScheduleStore } from './sqliteAgentTaskScheduleStore'

function fixture() {
  const native = new DatabaseSync(':memory:')
  native.exec('PRAGMA foreign_keys = ON')
  const bindings = (values: readonly SqliteValue[]) => values.map(value => typeof value === 'boolean' ? Number(value) : value)
  const executor: SqliteExecutor = {
    async exec(source) { native.exec(source) },
    async run(source, parameters = []) {
      const result = native.prepare(source).run(...bindings(parameters))
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(source: string, parameters: readonly SqliteValue[] = []) {
      return (native.prepare(source).get(...bindings(parameters)) ?? null) as Row | null
    },
    async getAll<Row extends object>(source: string, parameters: readonly SqliteValue[] = []) {
      return native.prepare(source).all(...bindings(parameters)) as unknown as readonly Row[]
    },
  }
  const transactionEvents: string[] = []
  const database: SqliteDatabase = {
    ...executor,
    async transaction(work) {
      transactionEvents.push('begin')
      native.exec('BEGIN IMMEDIATE')
      try {
        const result = await work(executor)
        native.exec('COMMIT')
        transactionEvents.push('commit')
        return result
      } catch (error) {
        native.exec('ROLLBACK')
        transactionEvents.push('rollback')
        throw error
      }
    },
  }
  const provider: SqliteDatabaseProvider = { get: async () => database }
  return {
    database, provider, transactionEvents,
    schema: () => database.getAll<{ type: string; name: string; sql: string | null }>(
      'SELECT type, name, sql FROM sqlite_master ORDER BY type, name'),
    close: () => native.close(),
  }
}

const dueAt = Date.UTC(2027, 0, 30, 12, 15)
const plan: AgentTaskExecutionPlanInput = {
  id: 'reset-plan-a', agentId: 'reset-agent', agentRevision: 1,
  conversationId: 'reset-conversation', text: 'Synthetic scheduled reset fixture',
  firstDueAt: dueAt, repeat: 'once', timeZone: 'UTC', analysisOnly: true, enabled: true,
}

async function seedScheduledRows(provider: SqliteDatabaseProvider) {
  const plans = createSqliteAgentTaskExecutionPlanRepository(provider)
  for (const id of ['reset-plan-a', 'reset-plan-b']) {
    await plans.save({ ...plan, id }, undefined, { now: dueAt - 60_000 })
  }
  let sequence = 0
  const store = createSqliteAgentTaskScheduleStore(provider, await plans.schedulePlans(), {
    ownerId: 'synthetic-reset-owner', leaseMs: 100,
    ids: { next: prefix => `${prefix}-${++sequence}` },
  })
  const claims = await store.claimDue({ now: dueAt, limit: 8 })
  expect(claims).toHaveLength(2)
  return { plans, store, claims }
}

test('clears an empty database without creating tables or migration records', async () => {
  const f = fixture()
  try {
    expect(await f.schema()).toEqual([])
    await createSqliteAgentTaskScheduleDataReset(f.provider).clear()
    expect(await f.schema()).toEqual([])
    expect(f.transactionEvents).toEqual(['begin', 'commit'])
  } finally { f.close() }
})

test.each(['agent_task_schedule_claims', 'agent_task_execution_plans', 'agent_task_execution_plan_tombstones'])(
  'clears existing %s rows without creating the other schedule tables', async table => {
    const f = fixture()
    try {
      await f.database.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY); INSERT INTO ${table} VALUES ('synthetic-row')`)
      const schema = await f.schema()
      await createSqliteAgentTaskScheduleDataReset(f.provider).clear()
      expect(await f.database.getAll(`SELECT * FROM ${table}`)).toEqual([])
      expect(await f.schema()).toEqual(schema)
      expect(f.transactionEvents).toEqual(['begin', 'commit'])
    } finally { f.close() }
  },
)

test('clears real repository plans and claims while preserving schema, migrations and unrelated data', async () => {
  const f = fixture()
  try {
    const { plans, store, claims } = await seedScheduledRows(f.provider)
    await f.database.exec(`CREATE TABLE unrelated_records (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO unrelated_records VALUES ('keep', 'synthetic unrelated data')`)
    await f.database.run('INSERT INTO platform_schema_migrations (scope, version, name, appliedAt) VALUES (?, ?, ?, ?)',
      ['unrelated-scope', 1, 'preserve-unrelated-migration', 1])
    const schema = await f.schema()
    const migrations = await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')
    const unrelated = await f.database.getAll('SELECT * FROM unrelated_records')
    expect(migrations).toMatchObject([
      { scope: 'agent-task-execution-plans', version: 1 },
      { scope: 'agent-task-execution-plans', version: 2, name: 'retired-execution-plan-identities' },
      { scope: 'agent-task-execution-plans', version: 3, name: 'scheduled-agent-definition-digest' },
      { scope: 'agent-task-schedules', version: 1 },
      { scope: 'agent-task-schedules', version: 2 },
      { scope: 'agent-task-schedules', version: 3, name: 'latest-occurrence-per-plan-revision' },
      { scope: 'agent-task-schedules', version: 4, name: 'scheduled-agent-failure-reason' },
      { scope: 'agent-task-schedules', version: 5, name: 'scheduled-conversation-failure-reason' },
      { scope: 'agent-task-schedules', version: 6, name: 'scheduled-conversation-scope-failure-reason' },
      { scope: 'unrelated-scope', version: 1 },
    ])
    expect(schema).toContainEqual(expect.objectContaining({ type: 'index', name: 'agent_task_schedule_latest_revision' }))
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plans')).toHaveLength(2)
    expect(await f.database.getAll('SELECT * FROM agent_task_schedule_claims')).toHaveLength(2)
    f.transactionEvents.length = 0

    const reset = createSqliteAgentTaskScheduleDataReset(f.provider)
    await reset.clear()
    expect(f.transactionEvents).toEqual(['begin', 'commit'])
    expect(await plans.get('reset-plan-a')).toBeNull()
    expect(await plans.get('reset-plan-b')).toBeNull()
    for (const claim of claims) expect(await store.readOccurrence(claim.id)).toBeNull()
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plans')).toEqual([])
    expect(await f.database.getAll('SELECT * FROM agent_task_schedule_claims')).toEqual([])
    expect(await f.schema()).toEqual(schema)
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')).toEqual(migrations)
    expect(await f.database.getAll('SELECT * FROM unrelated_records')).toEqual(unrelated)

    await reset.clear()
    expect(await f.schema()).toEqual(schema)
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')).toEqual(migrations)
    expect(await f.database.getAll('SELECT * FROM unrelated_records')).toEqual(unrelated)
  } finally { f.close() }
})

test('rolls back both tables when the second deletion fails after the first table was cleared', async () => {
  const f = fixture()
  try {
    await seedScheduledRows(f.provider)
    await f.database.exec(`CREATE TRIGGER reject_execution_plan_reset BEFORE DELETE ON agent_task_execution_plans
      WHEN NOT EXISTS (SELECT 1 FROM agent_task_schedule_claims)
      BEGIN SELECT RAISE(ABORT, 'synthetic second deletion failure'); END`)
    const plans = await f.database.getAll('SELECT * FROM agent_task_execution_plans ORDER BY id')
    const claims = await f.database.getAll('SELECT * FROM agent_task_schedule_claims ORDER BY id')
    const migrations = await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')
    const schema = await f.schema()
    f.transactionEvents.length = 0

    await expect(createSqliteAgentTaskScheduleDataReset(f.provider).clear()).rejects.toThrow('synthetic second deletion failure')
    expect(f.transactionEvents).toEqual(['begin', 'rollback'])
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plans ORDER BY id')).toEqual(plans)
    expect(await f.database.getAll('SELECT * FROM agent_task_schedule_claims ORDER BY id')).toEqual(claims)
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')).toEqual(migrations)
    expect(await f.schema()).toEqual(schema)
  } finally { f.close() }
})

test('a full reset clears retired identities so the same ID can receive a first creation again', async () => {
  const f = fixture()
  try {
    const plans = createSqliteAgentTaskExecutionPlanRepository(f.provider), options = { now: dueAt - 1 }
    const saved = await plans.createOnce(plan, options)
    await plans.remove(saved.id, saved.revision, options)
    expect(await plans.get(plan.id)).toBeNull()
    await expect(plans.findCreated(plan)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([{ id: plan.id }])
    const schema = await f.schema()
    const migrations = await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')

    await createSqliteAgentTaskScheduleDataReset(f.provider).clear()
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([])
    expect(await plans.findCreated(plan)).toBeNull()
    expect(await plans.createOnce(plan, options)).toEqual(saved)
    expect(await f.schema()).toEqual(schema)
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')).toEqual(migrations)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'agent_task_schedule_claims'")).toBeNull()
  } finally { f.close() }
})

test('a failed final identity deletion rolls back the already cleared plans and claims', async () => {
  const f = fixture()
  try {
    const { plans } = await seedScheduledRows(f.provider)
    const retired = await plans.createOnce({ ...plan, id: 'retired-before-reset' }, { now: dueAt - 1 })
    await plans.remove(retired.id, retired.revision, { now: dueAt - 1 })
    await f.database.exec(`CREATE TRIGGER reject_retired_identity_reset BEFORE DELETE ON agent_task_execution_plan_tombstones
      WHEN NOT EXISTS (SELECT 1 FROM agent_task_schedule_claims) AND NOT EXISTS (SELECT 1 FROM agent_task_execution_plans)
      BEGIN SELECT RAISE(ABORT, 'synthetic final deletion failure'); END`)
    const before = {
      plans: await f.database.getAll('SELECT * FROM agent_task_execution_plans ORDER BY id'),
      claims: await f.database.getAll('SELECT * FROM agent_task_schedule_claims ORDER BY id'),
      retired: await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones ORDER BY id'),
      migrations: await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version'),
      schema: await f.schema(),
    }
    f.transactionEvents.length = 0
    await expect(createSqliteAgentTaskScheduleDataReset(f.provider).clear()).rejects.toThrow('synthetic final deletion failure')
    expect(f.transactionEvents).toEqual(['begin', 'rollback'])
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plans ORDER BY id')).toEqual(before.plans)
    expect(await f.database.getAll('SELECT * FROM agent_task_schedule_claims ORDER BY id')).toEqual(before.claims)
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones ORDER BY id')).toEqual(before.retired)
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')).toEqual(before.migrations)
    expect(await f.schema()).toEqual(before.schema)
  } finally { f.close() }
})

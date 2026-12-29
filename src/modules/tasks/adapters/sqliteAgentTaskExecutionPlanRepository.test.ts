import { expect, jest, test } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySqliteMigrations, type SqliteDatabase, type SqliteExecutor, type SqliteValue } from '@/platform/storage'
import { AgentTaskExecutionPlanConflictError, AgentTaskExecutionPlanRetiredError, AgentTaskExecutionPlansFullError,
  type AgentTaskExecutionPlanInput } from '../application/agentTaskExecutionPlans'
import { createSqliteAgentTaskExecutionPlanRepository, AgentTaskExecutionPlanPersistenceDataError,
  readSqliteAgentTaskRevisionPins } from './sqliteAgentTaskExecutionPlanRepository'
import { createSqliteAgentTaskScheduleStore } from './sqliteAgentTaskScheduleStore'
import { createAgentTaskScheduler, type AgentTaskSchedulerClaim, type AgentTaskSchedulerRunSnapshot } from '../application/agentTaskScheduler'
import { createAgentTaskScheduleDriver } from '../application/agentTaskScheduleDriver'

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

function fixture(onRows?: (rows: readonly object[]) => void) {
  const { Database } = require('bun:sqlite') as { Database: new (path: string) => NativeDatabase }
  const directory = mkdtempSync(join(tmpdir(), 'islemind-execution-plans-'))
  let native: NativeDatabase
  const open = () => {
    native = new Database(join(directory, 'plans.db'))
    native.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  }
  open()
  let runFailure: ((sql: string) => Error | undefined) | undefined
  let readFailure: ((sql: string, values: readonly SqliteValue[]) => Error | undefined) | undefined
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const failure = runFailure?.(sql)
      if (failure) throw failure
      const result = native.query(sql).run(...values)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      const failure = readFailure?.(sql, values)
      if (failure) throw failure
      return native.query(sql).get(...values) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      const failure = readFailure?.(sql, values)
      if (failure) throw failure
      const rows = native.query(sql).all(...values) as readonly Row[]
      onRows?.(rows)
      return rows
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
  const store = async (ownerId = 'dispatcher-a', clock?: { now(): number }) => createSqliteAgentTaskScheduleStore(provider,
    await plans.schedulePlans(), { ownerId, leaseMs: 100, clock, ids: { next: prefix => `${prefix}-${++ids}` } })
  return { database, plans, repository, save, store,
    claims: () => database.getAll<{ id: string; planId: string; occurrenceId: string; runId: string; state: string }>(
      'SELECT * FROM agent_task_schedule_claims ORDER BY dueAt, id'),
    failRun: (failure?: typeof runFailure) => { runFailure = failure },
    failRead: (failure?: typeof readFailure) => { readFailure = failure },
    reopen() { native.close(); open() },
    dispose() { native.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('looks up only saved Agent revision pins without initializing or changing schedules', async () => {
  const rows: object[] = []
  const f = fixture(page => rows.push(...page))
  const provider = { get: async () => f.database }
  try {
    expect(await readSqliteAgentTaskRevisionPins(provider)).toEqual(new Map())
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table'")).toBeNull()
    const original = await f.save()
    await f.save({ ...input, id: 'plan-b', enabled: false, agentRevision: 7 })
    await f.save({ ...input, id: 'plan-c', agentId: 'agent-b', agentRevision: 5 })
    await f.save({ ...input, id: 'plan-d', agentRevision: 6 })
    f.reopen()
    rows.length = 0
    expect(await readSqliteAgentTaskRevisionPins(provider)).toEqual(new Map([['agent-a', 7], ['agent-b', 5]]))
    expect(rows).toHaveLength(4)
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['agentId', 'agentRevision'])
    expect(await f.repository().get(input.id)).toEqual(original)
    await f.plans.remove('plan-b', 1, { now: firstDueAt - 1 })
    expect((await readSqliteAgentTaskRevisionPins(provider)).get(input.agentId)).toBe(6)
    await f.database.run('UPDATE agent_task_execution_plans SET inputJson = ? WHERE id = ?',
      [JSON.stringify({ ...input, agentRevision: '3' }), input.id])
    await expect(readSqliteAgentTaskRevisionPins(provider)).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
  } finally { f.dispose() }
})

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

test('global plan management reads bounded saved intent across sources after reopening without needing a conversation record', async () => {
  const f = fixture()
  try {
    const saved = []
    for (const [id, repeat, source] of [['plan-c', 'weekly', 'gone-source'], ['plan-a', 'once', 'other-source'],
      ['plan-b', 'daily', 'gone-source']] as const) saved.push(await f.save({ ...input, id, repeat, conversationId: source }))
    f.reopen()
    const restored = f.repository()
    expect(await restored.listAll({ limit: 2 })).toEqual([saved[1], saved[2]])
    expect(await restored.listAll({ afterId: 'plan-b', limit: 2 })).toEqual([saved[0]])
    expect(await restored.listAll({ afterId: 'plan-c', limit: 2 })).toEqual([])
    expect(await restored.list({ conversationId: 'other-source' })).toEqual([saved[1]])
    // @ts-expect-error A missing source must not silently widen the existing reader.
    await expect(restored.list({ limit: 2 })).rejects.toThrow()
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_task_schedule_claims'")).toBeNull()
    await restored.remove('plan-b', 1, { now: firstDueAt - 1 })
    expect(await restored.listAll({})).toEqual([saved[1], saved[0]])
  } finally { f.dispose() }
})

test('full-capacity cross-source management decodes bounded pages using the primary cursor index without sorting all saved text', async () => {
  const returned: number[] = []
  const f = fixture(rows => { if (rows.length && 'inputJson' in rows[0]) returned.push(rows.length) })
  try {
    const saved = []
    for (let index = 0; index < 100; index++) saved.push(await f.save({ ...input,
      id: `plan-${String(index).padStart(3, '0')}`, conversationId: `source-${index % 8}`, text: 'x'.repeat(32_000),
      repeat: (['once', 'daily', 'weekly'] as const)[index % 3] }))
    const queries: { sql: string; values: readonly SqliteValue[] }[] = []
    f.failRead((sql, values) => { if (sql.includes('SELECT * FROM agent_task_execution_plans')) queries.push({ sql, values }); return undefined })
    const found = [], cursors = []
    let afterId: string | undefined
    do {
      const rows = await f.plans.listAll({ afterId, limit: 21 })
      const displayed = rows.slice(0, 20)
      found.push(...displayed)
      cursors.push(afterId ?? '')
      afterId = rows.length > 20 ? displayed.at(-1)!.id : undefined
    } while (afterId)
    f.failRead()
    expect(found).toEqual(saved)
    expect(returned).toEqual([21, 21, 21, 21, 20])
    expect(queries.map(row => row.values)).toEqual(cursors.map(cursor => [cursor, 21]))
    for (const { sql, values } of queries) {
      const details = (await f.database.getAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, values)).map(row => row.detail).join('\n')
      expect(details).toMatch(/SEARCH .*sqlite_autoindex_agent_task_execution_plans_1 \(id>\?\)/)
      expect(details).not.toMatch(/USE TEMP B-TREE/)
    }
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_task_schedule_claims'")).toBeNull()
  } finally { f.dispose() }
})

test('does not promote legacy reminders, accept implicit permission fields, or create a past plan', async () => {
  const f = fixture()
  try {
    const legacy = { id: input.id, conversationId: input.conversationId, text: input.text, dueAt: firstDueAt, repeat: 'once' }
    for (const value of [legacy, { ...input, background: true }, { ...input, approved: true },
      { ...input, analysisOnly: undefined }, { ...input, agentRevision: 0 }, { ...input, timeZone: 'Invalid/Zone' },
      { ...input, agentDefinitionDigest: 'a'.repeat(63) }, { ...input, agentDefinitionDigest: 'Z'.repeat(64) },
      { ...input, agentDefinitionDigest: null },
      { ...input, timeZone: '+02:00' }, { ...input, timeZone: ' UTC' },
      { ...input, firstDueAt: NaN }, { ...input, text: '  ' }]) {
      await expect(f.plans.save(value as AgentTaskExecutionPlanInput, undefined,
        { now: firstDueAt - 1 })).rejects.toThrow()
    }
    await expect(f.plans.save(input, undefined, { now: firstDueAt })).rejects.toThrow()
    expect(await f.plans.list({ conversationId: input.conversationId })).toEqual([])
  } finally { f.dispose() }
})

test('a stable creation ID acknowledges one persisted intent across competing callers and connection replacement', async () => {
  const f = fixture()
  try {
    const options = { now: firstDueAt - 1 }, other = f.repository()
    const replies = await Promise.all([f.plans.createOnce(input, options), other.createOnce(input, options)])
    expect(replies[0]).toEqual(replies[1])
    expect(replies[0].revision).toBe(1)
    expect(await f.plans.list({ conversationId: input.conversationId })).toHaveLength(1)
    f.reopen()
    expect(await f.repository().createOnce(input, { now: firstDueAt + 100 })).toEqual(replies[0])
    expect(await f.repository().findCreated(input)).toEqual(replies[0])
  } finally { f.dispose() }
})

test('creation receipts, edits and toggles cannot silently drop the captured Agent binding', async () => {
  const f = fixture()
  try {
    const options = { now: firstDueAt - 1 }, bound = { ...input, agentDefinitionDigest: 'a'.repeat(64) }
    const saved = await f.plans.createOnce(bound, options)
    f.reopen()
    const plans = f.repository()
    expect(await plans.findCreated(bound)).toEqual(saved)
    for (const changed of [input, { ...bound, agentDefinitionDigest: 'b'.repeat(64) }]) {
      await expect(plans.findCreated(changed)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
      await expect(plans.createOnce(changed, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    }
    await expect(plans.save(input, 1, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    await plans.setEnabled(input.id, 1, false, options)
    await plans.setEnabled(input.id, 2, true, options)
    expect(await plans.get(input.id)).toEqual({ ...saved, revision: 3, agentDefinitionDigest: bound.agentDefinitionDigest })
  } finally { f.dispose() }
})

test('repeating the same creation never resets a consumed once occurrence or starts another run', async () => {
  const f = fixture()
  try {
    await f.plans.createOnce(input, { now: firstDueAt - 1 })
    const store = await f.store()
    const [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    const consumed = await f.plans.get(input.id)
    expect(consumed?.nextDueAt).toBeNull()
    expect(await f.plans.createOnce(input, { now: firstDueAt + 1 })).toEqual(consumed)
    expect(await store.claimDue({ now: firstDueAt + 1, limit: 1 })).toEqual([])
    expect((await f.claims())[0].runId).toBe(claim.runId)
  } finally { f.dispose() }
})

test.each([
  { text: 'Different task' }, { agentRevision: 4 }, { agentId: 'another-agent' },
  { agentDefinitionDigest: 'a'.repeat(64) },
  { conversationId: 'another-conversation' }, { repeat: 'daily' as const },
  { firstDueAt: firstDueAt + 1 }, { timeZone: 'Asia/Tokyo' }, { analysisOnly: false }, { enabled: false },
])('a reused creation ID with changed intent rejects without modifying the stored plan (%j)', async patch => {
  const f = fixture()
  try {
    const saved = await f.plans.createOnce(input, { now: firstDueAt - 1 })
    await expect(f.plans.createOnce({ ...input, ...patch }, { now: firstDueAt - 1 }))
      .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    await expect(f.plans.findCreated({ ...input, ...patch })).rejects.toMatchObject({ name: 'AgentTaskExecutionPlanConflictError' })
    expect(await f.plans.get(input.id)).toEqual(saved)
  } finally { f.dispose() }
})

test('creation retry never re-enables a plan that was subsequently disabled', async () => {
  const f = fixture()
  try {
    await f.plans.createOnce(input, { now: firstDueAt - 1 })
    const disabled = await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt - 1 })
    await expect(f.plans.findCreated(input)).rejects.toMatchObject({ name: 'AgentTaskExecutionPlanConflictError' })
    await expect(f.plans.createOnce(input, { now: firstDueAt - 1 }))
      .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    expect(await f.plans.get(input.id)).toEqual(disabled)
  } finally { f.dispose() }
})

test('creation retry validates malformed input even when the same ID already exists', async () => {
  const f = fixture()
  try {
    const saved = await f.plans.createOnce(input, { now: firstDueAt - 1 })
    await expect(f.plans.createOnce({ ...input, background: true } as AgentTaskExecutionPlanInput,
      { now: firstDueAt - 1 })).rejects.toThrow()
    expect(await f.plans.get(input.id)).toEqual(saved)
    await expect(f.plans.createOnce({ ...input, id: 'past-plan' }, { now: firstDueAt })).rejects.toThrow('future')
  } finally { f.dispose() }
})

test('a cancelled creation write rolls back and leaves the stable ID available for its first commit', async () => {
  const f = fixture()
  try {
    const controller = new AbortController()
    f.failRun(sql => { if (sql.includes('INSERT INTO agent_task_execution_plans')) controller.abort(); return undefined })
    await expect(f.plans.createOnce(input, { now: firstDueAt - 1, signal: controller.signal })).rejects.toThrow()
    expect(await f.plans.get(input.id)).toBeNull()
    f.failRun()
    expect((await f.plans.createOnce(input, { now: firstDueAt - 1 })).revision).toBe(1)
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

test('a rollback before dispatch preserves missed-date skipping and bounds the live lease to the corrected clock', async () => {
  const f = fixture(), day = 86_400_000
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store()
    const [claim] = await store.claimDue({ now: firstDueAt + 4 * day, limit: 1 })
    const now = firstDueAt + day + 1
    const dispatch = await store.compareAndSet(claim, { state: 'dispatching' }, { now })
    expect(dispatch).toMatchObject({ state: 'dispatching', runId: claim.runId })
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt + 2 * day)
    expect(await store.readNextWakeAt({ now })).toBe(now + 100)
    f.reopen()
    const peer = await f.store('peer')
    expect(await peer.claimUnsettled({ now: now + 99, limit: 1 })).toEqual([])
    const [observed] = await peer.claimUnsettled({ now: now + 100, limit: 1 })
    expect(observed).toMatchObject({ state: 'dispatching', runId: claim.runId })
    await peer.compareAndSet(observed, { state: 'accepted' }, { now: firstDueAt })
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt + 2 * day)
  } finally { f.dispose() }
})

test('a queued dispatch corrects the skipped weekly date even when still due after clock rollback', async () => {
  const f = fixture(), week = 7 * 86_400_000
  let now = firstDueAt + week
  try {
    await f.save({ ...input, repeat: 'weekly' })
    const store = await f.store('owner', { now: () => now })
    const [claim] = await store.claimDue({ now, limit: 1 })
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt + 2 * week)
    const ahead = f.database.transaction(async () => { now = firstDueAt + 1 })
    const queued = store.compareAndSet(claim, { state: 'dispatching' }, { now })
    await ahead
    const dispatch = await queued
    if (!dispatch) throw new Error('The first occurrence is still due')
    await store.compareAndSet(dispatch, { state: 'succeeded' }, { now })
    f.reopen()
    expect(await (await f.store('peer')).readNextWakeAt({ now })).toBe(firstDueAt + week)
    expect(await f.claims()).toMatchObject([{ runId: claim.runId, state: 'succeeded' }])
  } finally { f.dispose() }
})

test('an unstarted claim released before the clock correction restores the next date on recovered dispatch', async () => {
  const f = fixture(), now = firstDueAt + 7 * 86_400_000
  try {
    await f.save({ ...input, repeat: 'weekly' })
    const store = await f.store(), [claim] = await store.claimDue({ now, limit: 1 })
    await store.compareAndSet(claim, { state: 'claimed' }, { now })
    f.reopen()
    const peer = await f.store('peer')
    const [restored] = await peer.claimUnsettled({ now: firstDueAt, limit: 1 })
    const dispatch = await peer.compareAndSet(restored, { state: 'dispatching' }, { now: firstDueAt })
    expect(dispatch?.runId).toBe(claim.runId)
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(now)
  } finally { f.dispose() }
})

test.each((['daily', 'weekly'] as const).flatMap(repeat => [false, true].map(reconcile => ({ repeat, reconcile }))))(
  '$repeat keeps the next real date when paused after clock correction (reconcile first: $reconcile)', async ({ repeat, reconcile }) => {
    const f = fixture(), period = (repeat === 'daily' ? 1 : 7) * 86_400_000
    const fast = firstDueAt + period + 60_000, now = firstDueAt - 30_000
    try {
      await f.save({ ...input, repeat })
      const store = await f.store(), [early] = await store.claimDue({ now: fast, limit: 1 })
      await store.compareAndSet(early, { state: 'claimed' }, { now: fast })
      expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt + 2 * period)
      f.reopen()
      const peer = await f.store('peer')
      if (reconcile) {
        expect(await peer.claimUnsettled({ now, limit: 1 })).toEqual([])
        expect(await peer.readNextWakeAt({ now })).toBe(firstDueAt)
        expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt + period)
      }
      await f.plans.setEnabled(input.id, 1, false, { now })
      await f.plans.setEnabled(input.id, 2, true, { now: now + 1 })
      expect(await peer.claimUnsettled({ now: now + 2, limit: 1 })).toEqual([])
      expect(await peer.readOccurrence(early.id)).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
      expect(await peer.readNextWakeAt({ now: now + 2 })).toBe(firstDueAt + period)
      expect(await peer.claimDue({ now: firstDueAt, limit: 1 })).toEqual([])
      const next = { now: firstDueAt + period, limit: 1 }
      const [fresh] = await peer.claimDue(next)
      expect(fresh.runId).not.toBe(early.runId)
      expect((await peer.readOccurrence(fresh.id))?.occurrence).toMatchObject({ dueAt: next.now, planRevision: 3 })
      expect(await store.claimDue(next)).toEqual([])
    } finally { f.dispose() }
  },
)

test('future reservations share one plan read per binding without crowding the recovery batch after clock correction', async () => {
  const f = fixture(), day = 86_400_000, fast = firstDueAt + 8 * day, now = firstDueAt - 30_000
  try {
    for (let index = 0; index < 10; index++) {
      await f.save({ ...input, id: `future-${index}`, repeat: (['once', 'daily', 'weekly'] as const)[index % 3] })
    }
    await f.save({ ...input, id: 'started' })
    const store = await f.store(), claims = await store.claimDue({ now: fast, limit: 11 })
    expect(claims).toHaveLength(11)
    for (const claim of claims) {
      await store.compareAndSet(claim, { state: claim.planId === 'started' ? 'accepted' : 'claimed' }, { now: fast })
    }
    await f.plans.setEnabled('future-9', 1, false, { now })
    await f.save({ ...input, id: 'independent', firstDueAt: now })
    f.reopen()
    const peer = await f.store('peer'), recoveryClaimIds = await peer.readRecoveryClaimIds({ now })
    const launch = jest.fn(async ({ runId }: { runId: string }) => ({ runId }))
    const scheduler = createAgentTaskScheduler({ clock: { now: () => now }, claims: peer,
      runs: { read: async runId => ({ runId, status: 'succeeded' }), launch }, isActive: () => true, isForeground: () => true })
    let futureReads = 0
    f.failRead((sql, values) => {
      if (sql.includes('FROM agent_task_execution_plans') && String(values[0]).startsWith('future-')) futureReads++
      return undefined
    })
    expect(await scheduler.tick()).toMatchObject({ reconciled: 1, claimed: 1, dispatched: 1, accepted: 1 })
    f.failRead()
    const rows = await f.claims()
    expect(rows.filter(row => row.state === 'claimed')).toHaveLength(9)
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ planId: 'started', state: 'succeeded' }),
      expect.objectContaining({ planId: 'future-9', state: 'cancelled' }),
      expect.objectContaining({ planId: 'independent', state: 'accepted', runId: launch.mock.calls[0][0].runId }),
    ]))
    expect(launch).toHaveBeenCalledTimes(1)
    expect((await f.plans.get('future-1'))?.nextDueAt).toBe(firstDueAt + day)
    expect((await f.plans.get('future-2'))?.nextDueAt).toBe(firstDueAt + 7 * day)
    expect(await peer.readNextWakeAt({ now, recoveryClaimIds })).toBe(firstDueAt)
    expect(futureReads).toBeLessThanOrEqual(10)
  } finally { f.dispose() }
})

test('pausing after clock correction cannot rewind a date skipped by an uncertain dispatch', async () => {
  const f = fixture(), day = 86_400_000, now = firstDueAt + day
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store(), [early] = await store.claimDue({ now, limit: 1 })
    const dispatched = await store.compareAndSet(early, { state: 'dispatching' }, { now })
    expect(dispatched).toBeDefined()
    const paused = await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt - 1 })
    expect(paused.nextDueAt).toBe(firstDueAt + 2 * day)
    expect((await store.readOccurrence(early.id))?.claim).toEqual(dispatched)
  } finally { f.dispose() }
})

test('clock correction on a preparation failure retains the local time through a DST change', async () => {
  const f = fixture(), due = Date.UTC(2027, 2, 13, 14, 15)
  try {
    await f.save({ ...input, repeat: 'daily', firstDueAt: due, timeZone: 'America/New_York' })
    const store = await f.store(), [claim] = await store.claimDue({ now: Date.UTC(2027, 2, 15), limit: 1 })
    const failed = await store.compareAndSet(claim, { state: 'failed', reason: 'preparation-failed' }, { now: due })
    expect(failed).toMatchObject({ state: 'failed', runId: claim.runId })
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(Date.UTC(2027, 2, 14, 13, 15))
    expect(await store.claimDue({ now: due, limit: 1 })).toEqual([])
  } finally { f.dispose() }
})

test.each(['CAS', 'unstarted dispatch'] as const)('a failed clock correction rolls back %s release and retry preserves edits', async mode => {
  const f = fixture(), day = 86_400_000, now = firstDueAt - 1
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt + day, limit: 1 })
    const dispatch = await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt + day })
    if (!dispatch) throw new Error('Expected a reserved dispatch')
    const release = async () => mode === 'CAS'
      ? !!await store.compareAndSet(dispatch, { state: 'claimed' }, { now })
      : store.releaseUnstartedDispatch(dispatch, { now })
    f.failRun(sql => sql.includes('UPDATE agent_task_execution_plans') ? new Error('cursor unavailable') : undefined)
    await expect(release()).rejects.toThrow('cursor unavailable')
    f.failRun()
    expect((await store.readOccurrence(claim.id))?.claim).toEqual(dispatch)
    expect((await f.plans.get(input.id))?.nextDueAt).toBe(firstDueAt + 2 * day)
    const edit = await f.plans.save({ ...input, repeat: 'daily', firstDueAt: firstDueAt + 3 * day }, 1, { now })
    expect(await release()).toBe(true)
    expect(await store.readOccurrence(claim.id)).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
    expect(await f.plans.get(input.id)).toEqual(edit)
  } finally { f.dispose() }
})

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

test.each((['daily', 'weekly'] as const).flatMap(repeat =>
  (['pause', 'edit'] as const).map(change => ({ repeat, change }))))(
  '$change atomically retires an undispatched $repeat reservation even in a rollback build', async ({ repeat, change }) => {
    const f = fixture(), period = (repeat === 'daily' ? 1 : 7) * 86_400_000
    try {
      await f.save({ ...input, repeat })
      const owner = await f.store(), [reserved] = await owner.claimDue({ now: firstDueAt, limit: 1 })
      const options = { now: firstDueAt + 1 }
      const changed = change === 'pause'
        ? await f.plans.setEnabled(input.id, 1, false, options)
        : await f.plans.save({ ...input, repeat, firstDueAt: firstDueAt + 1_000 }, 1, options)
      expect(await owner.readOccurrence(reserved.id)).toMatchObject({
        claim: { id: reserved.id, runId: reserved.runId, state: 'cancelled', revision: reserved.revision + 1 },
        reason: 'plan-unavailable',
      })
      expect(await f.database.getFirst('SELECT leaseOwner, leaseExpiresAt FROM agent_task_schedule_claims WHERE id = ?', [reserved.id]))
        .toEqual({ leaseOwner: null, leaseExpiresAt: null })
      expect(await owner.compareAndSet(reserved, { state: 'dispatching' }, options)).toBeUndefined()
      expect(changed.nextDueAt).toBe(firstDueAt + (change === 'pause' ? period : 1_000))
      f.reopen()
      const rollback = createSqliteAgentTaskScheduleStore({ get: async () => f.database }, await f.plans.schedulePlans(),
        { ownerId: 'rollback', newRunsEnabled: false, ids: { next: prefix => prefix + '-must-not-run' } })
      const [observed] = await rollback.listLatestOccurrences({ planIds: [input.id], order: 'plan-revision' })
      expect(observed).toMatchObject({ claim: { state: 'cancelled', runId: reserved.runId }, reason: 'plan-unavailable' })
      expect(observed.observationPending).toBeUndefined()
      expect(await rollback.readNextWakeAt(options)).toBeNull()
      expect(await rollback.claimDue({ ...options, limit: 1 })).toEqual([])
      const active = change === 'pause' ? await f.plans.setEnabled(input.id, changed.revision, true, options) : changed
      const restored = await f.store('restored'), next = { now: active.nextDueAt!, limit: 1 }
      const [fresh] = await restored.claimDue(next)
      expect(fresh.runId).not.toBe(reserved.runId)
      expect(await restored.claimDue(next)).toEqual([])
      expect(await f.claims()).toHaveLength(2)
    } finally { f.dispose() }
  })

test.each(['pause', 'edit'] as const)('a failed or aborted %s retirement rolls back both plan and reservation', async change => {
  const f = fixture(), failure = new Error('Synthetic claim retirement failure')
  try {
    await f.save({ ...input, repeat: 'daily' })
    const owner = await f.store(), [reserved] = await owner.claimDue({ now: firstDueAt, limit: 1 })
    const before = await f.plans.get(input.id)
    for (const mode of ['failure', 'abort'] as const) {
      const controller = new AbortController(), options = { now: firstDueAt + 1, signal: controller.signal }
      f.failRun(sql => {
        if (!sql.includes('UPDATE agent_task_schedule_claims')) return undefined
        if (mode === 'failure') return failure
        controller.abort()
        return undefined
      })
      const result = change === 'pause' ? f.plans.setEnabled(input.id, 1, false, options)
        : f.plans.save({ ...input, repeat: 'daily', firstDueAt: firstDueAt + 1_000 }, 1, options)
      await expect(result).rejects.toThrow()
      f.failRun()
      expect(await f.plans.get(input.id)).toEqual(before)
      expect((await owner.readOccurrence(reserved.id))?.claim).toEqual(reserved)
    }
    expect(await owner.compareAndSet(reserved, { state: 'dispatching' }, { now: firstDueAt + 2 }))
      .toMatchObject({ state: 'dispatching', runId: reserved.runId })
  } finally { f.dispose() }
})

test('editing and toggling a never-claimed plan need not initialize claim storage', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'weekly' })
    const paused = await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt - 1 })
    const edited = await f.plans.save({ ...input, repeat: 'daily' }, paused.revision, { now: firstDueAt - 1 })
    expect(edited).toMatchObject({ revision: 3, enabled: true, nextDueAt: firstDueAt })
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_task_schedule_claims'")).toBeNull()
  } finally { f.dispose() }
})

test.each((['dispatching', 'accepted'] as const).flatMap(state =>
  (['pause', 'edit'] as const).map(change => ({ state, change }))))(
  'a $change never retires a live $state claim or releases the following occurrence', async ({ state, change }) => {
    const f = fixture()
    try {
      await f.save({ ...input, repeat: 'daily' })
      const owner = await f.store(), [claim] = await owner.claimDue({ now: firstDueAt, limit: 1 })
      let dispatched = await owner.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt })
      if (state === 'accepted') dispatched = await owner.compareAndSet(dispatched!, { state }, { now: firstDueAt })
      const before = await owner.readOccurrence(claim.id)
      const changed = change === 'pause' ? await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt + 1 })
        : await f.plans.save({ ...input, firstDueAt: firstDueAt + 10 }, 1, { now: firstDueAt + 1 })
      expect((await owner.readOccurrence(claim.id))?.claim).toEqual(dispatched)
      expect(await owner.readOccurrence(claim.id)).toEqual(before)
      if (change === 'pause') await f.plans.setEnabled(input.id, changed.revision, true, { now: firstDueAt + 2 })
      expect(await owner.claimDue({ now: firstDueAt + 86_400_000, limit: 1 })).toEqual([])
      expect(await f.claims()).toHaveLength(1)
    } finally { f.dispose() }
  })

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['pause', 'edit'] as const).filter(change => repeat !== 'once' || change === 'edit').flatMap(change =>
    (['CAS', 'unstarted dispatch'] as const).map(mode => ({ repeat, change, mode })))))(
  '$mode settles a revoked $repeat occurrence after a $change rather than restoring its reservation', async ({ repeat, change, mode }) => {
    const f = fixture()
    try {
      await f.save({ ...input, repeat })
      const owner = await f.store(), [claim] = await owner.claimDue({ now: firstDueAt, limit: 1 })
      const barrier = await owner.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt })
      if (!barrier) throw new Error('Expected a committed dispatch barrier')
      const options = { now: firstDueAt + 1 }
      const changed = change === 'pause' ? await f.plans.setEnabled(input.id, 1, false, options)
        : await f.plans.save({ ...input, repeat, firstDueAt: firstDueAt + 1_000 }, 1, options)
      expect((await owner.readOccurrence(claim.id))?.claim).toEqual(barrier)
      const released = mode === 'CAS' ? !!await owner.compareAndSet(barrier, { state: 'claimed' }, options)
        : await owner.releaseUnstartedDispatch(barrier, options)
      expect(released).toBe(true)
      expect(await owner.readOccurrence(claim.id)).toMatchObject({
        claim: { state: 'cancelled', revision: barrier.revision + 1, runId: claim.runId }, reason: 'plan-unavailable',
      })
      expect(await f.plans.get(input.id)).toEqual(changed)
      f.reopen()
      const rollback = createSqliteAgentTaskScheduleStore({ get: async () => f.database }, await f.plans.schedulePlans(),
        { ownerId: 'rollback', newRunsEnabled: false, ids: { next: prefix => prefix + '-must-not-run' } })
      const [observed] = await rollback.listLatestOccurrences({ planIds: [input.id] })
      expect(observed).toMatchObject({ claim: { state: 'cancelled', runId: claim.runId }, reason: 'plan-unavailable' })
      expect(observed.observationPending).toBeUndefined()
      expect(await rollback.readRecoveryClaimIds(options)).toEqual([])
      expect(await rollback.readNextWakeAt(options)).toBeNull()
      const active = change === 'pause' ? await f.plans.setEnabled(input.id, changed.revision, true, options) : changed
      const restored = await f.store('restored'), next = { now: active.nextDueAt!, limit: 1 }
      const [fresh] = await restored.claimDue(next)
      expect(fresh.runId).not.toBe(claim.runId)
      expect(await restored.claimDue(next)).toEqual([])
      expect(await f.claims()).toHaveLength(2)
    } finally { f.dispose() }
  })

test('a list toggle can pause and resume a once plan only until the occurrence is claimed', async () => {
  const f = fixture()
  try {
    const saved = await f.save()
    const store = await f.store()
    const toggle = { now: firstDueAt, requireNextDueAt: true } as const
    const paused = await f.plans.setEnabled(saved.id, saved.revision, false, toggle)
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toEqual([])
    const shown = await f.plans.setEnabled(saved.id, paused.revision, true, toggle)
    const [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    await expect(f.plans.setEnabled(shown.id, shown.revision, false, toggle))
      .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    expect(await f.plans.get(shown.id)).toEqual({ ...shown, nextDueAt: null })
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt + 1 }))
      .toMatchObject({ state: 'dispatching', runId: claim.runId })
    await expect(f.plans.setEnabled(shown.id, shown.revision, false, toggle))
      .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
  } finally { f.dispose() }
})

test('withdrawing the observed once claim fences its live owner without resetting the cursor', async () => {
  const f = fixture()
  try {
    await f.save()
    const owner = await f.store(), viewer = await f.store('viewer')
    const [claim] = await owner.claimDue({ now: firstDueAt, limit: 1 })
    const options = { now: firstDueAt + 1 }
    const [visible] = await viewer.listLatestOccurrences({ planIds: [input.id] })
    expect(visible.observationPending).toBe(true)
    for (const patch of [{ planId: 'other' }, { occurrenceId: 'other' }, { runId: 'other' }, { id: 'other' },
      { revision: claim.revision + 1 }, { state: 'dispatching' as const }]) {
      await expect(viewer.withdrawClaimedOnce({ ...visible.claim, ...patch }, options))
        .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    }
    const receipt = await viewer.withdrawClaimedOnce(visible.claim, options)
    expect(receipt).toEqual({ claim: { ...claim, state: 'cancelled', revision: claim.revision + 1 },
      occurrence: visible.occurrence, reason: 'plan-unavailable' })
    expect(await f.claims()).toMatchObject([{ state: 'cancelled', leaseOwner: null, leaseExpiresAt: null }])
    expect(await owner.compareAndSet(claim, { state: 'dispatching' }, options)).toBeUndefined()
    expect(await owner.settlePreparationFailure(claim, options)).toBe(false)
    await expect(viewer.withdrawClaimedOnce(visible.claim, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    f.reopen()
    const restored = await f.store('restored')
    expect(await restored.readOccurrence(claim.id)).toEqual(receipt)
    expect(await f.plans.get(input.id)).toMatchObject({ revision: 1, nextDueAt: null })
    expect(await restored.readNextWakeAt({ now: firstDueAt + 101 })).toBeNull()
    expect(await restored.claimUnsettled({ now: firstDueAt + 101, limit: 1 })).toEqual([])
    expect(await restored.claimDue({ now: firstDueAt + 101, limit: 1 })).toEqual([])
  } finally { f.dispose() }
})

test('a stale withdrawal cannot cancel a takeover or a dispatch that won the transaction', async () => {
  const f = fixture()
  try {
    await f.save()
    const viewer = await f.store(), next = await f.store('next')
    const [shown] = await viewer.claimDue({ now: firstDueAt, limit: 1 })
    const options = { now: firstDueAt + 100 }
    const [taken] = await next.claimUnsettled({ ...options, limit: 1 })
    await expect(viewer.withdrawClaimedOnce(shown, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    const dispatch = await next.compareAndSet(taken, { state: 'dispatching' }, options)
    expect(dispatch).toMatchObject({ state: 'dispatching' })
    await expect(viewer.withdrawClaimedOnce(taken, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    await expect(viewer.withdrawClaimedOnce(dispatch!, options)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    expect(await next.compareAndSet(dispatch!, { state: 'accepted' }, options)).toMatchObject({ state: 'accepted' })
  } finally { f.dispose() }
})

test.each(['daily', 'weekly', 'replaced', 'remaining cursor', 'different date'] as const)(
  'withdrawal requires the consumed one-time plan still bound to this occurrence (%s)', async scenario => {
    const f = fixture()
    try {
      await f.save({ ...input, repeat: scenario === 'weekly' || scenario === 'daily' ? scenario : 'once' })
      const store = await f.store()
      const [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
      if (scenario === 'replaced') await f.plans.save({ ...input, firstDueAt: firstDueAt + 1 }, 1, { now: firstDueAt })
      if (scenario === 'remaining cursor') await f.database.run('UPDATE agent_task_execution_plans SET nextDueAt = ?', [firstDueAt])
      if (scenario === 'different date') await f.database.run('UPDATE agent_task_execution_plans SET inputJson = ?',
        [JSON.stringify({ ...input, firstDueAt: firstDueAt + 1 })])
      const before = await store.readOccurrence(claim.id)
      expect(before?.claim).toEqual(scenario === 'replaced' ? { ...claim, state: 'cancelled', revision: claim.revision + 1 } : claim)
      await expect(store.withdrawClaimedOnce(claim, { now: firstDueAt })).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
      expect(await store.readOccurrence(claim.id)).toEqual(before)
    } finally { f.dispose() }
  })

test('a failed withdrawal leaves the original once dispatch authority intact', async () => {
  const f = fixture(), failure = new Error('Synthetic withdrawal write failed')
  try {
    await f.save()
    const store = await f.store()
    const [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    f.failRun(sql => sql.includes('UPDATE agent_task_schedule_claims') ? failure : undefined)
    await expect(store.withdrawClaimedOnce(claim, { now: firstDueAt })).rejects.toBe(failure)
    f.failRun()
    expect(await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt })).toMatchObject({ state: 'dispatching' })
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
    await expect(f.plans.listAll({ signal: controller.signal })).rejects.toThrow()
    await expect(f.plans.list({ conversationId: input.conversationId, limit: 52 })).rejects.toThrow()
    for (const limit of [0, -1, 1.5, 52, NaN]) await expect(f.plans.listAll({ limit })).rejects.toThrow()
    await expect(f.plans.listAll({ afterId: 'not a plan id' })).rejects.toThrow()
    expect(await f.plans.list({ conversationId: input.conversationId, afterId: input.id })).toEqual([])
  } finally { f.dispose() }
})

test('a cancelled or failed global page read propagates the original error without hiding saved plans', async () => {
  const controller = new AbortController(), failure = new Error('Synthetic global plan page failure')
  const f = fixture(() => controller.abort(failure))
  try {
    const saved = await f.save()
    await expect(f.plans.listAll({ signal: controller.signal })).rejects.toBe(failure)
    f.failRead(sql => sql.includes('SELECT * FROM agent_task_execution_plans') ? failure : undefined)
    await expect(f.plans.listAll({})).rejects.toBe(failure)
    f.failRead()
    expect(await f.plans.listAll({})).toEqual([saved])
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_task_schedule_claims'")).toBeNull()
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
      await expect(f.plans.listAll({})).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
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

test.each([1, 2])('upgrading plan schema v%i preserves its consumed cursor and complete claim history', async version => {
  const f = fixture()
  try {
    await f.save()
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    await store.compareAndSet(claim, { state: 'succeeded' }, { now: firstDueAt + 1 })
    const saved = await f.plans.get(input.id), claims = await f.claims()
    // Old plans have no reviewed definition digest. Upgrading must not infer one.
    if (version === 1) await f.database.exec('DROP TABLE agent_task_execution_plan_tombstones')
    await f.database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version > ?', ['agent-task-execution-plans', version])
    const migrations = await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')
    f.reopen()
    const upgraded = f.repository()
    expect(await upgraded.get(input.id)).toEqual(saved)
    expect(await f.claims()).toEqual(claims)
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([])
    const after = await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')
    expect(after).toHaveLength(migrations.length + 3 - version)
    for (const migration of migrations) expect(after).toContainEqual(migration)
    expect(after).toContainEqual(expect.objectContaining({ scope: 'agent-task-execution-plans', version: 2,
      name: 'retired-execution-plan-identities' }))
    expect(after).toContainEqual(expect.objectContaining({ scope: 'agent-task-execution-plans', version: 3,
      name: 'scheduled-agent-definition-digest' }))
    f.reopen()
    expect(await f.repository().get(input.id)).toEqual(saved)
    expect(await f.database.getAll('SELECT * FROM platform_schema_migrations ORDER BY scope, version')).toEqual(after)
  } finally { f.dispose() }
})

test.each(['once', 'daily', 'weekly'] as const)('a removed %s identity has a distinct receipt after reopen', async repeat => {
  const f = fixture(), retiredInput = { ...input, repeat }
  try {
    const saved = await f.plans.createOnce(retiredInput, { now: firstDueAt - 60_000 })
    await f.plans.remove(saved.id, saved.revision, { now: firstDueAt - 1 })
    f.reopen()
    const reopened = f.repository()
    await expect(reopened.findCreated(retiredInput)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    await expect(reopened.createOnce(retiredInput, { now: firstDueAt + 1 }))
      .rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    for (const expectedRevision of [undefined, saved.revision]) {
      await expect(reopened.save(retiredInput, expectedRevision, { now: firstDueAt - 1 }))
        .rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    }
    expect(await reopened.list({ conversationId: input.conversationId })).toEqual([])
    const fresh = { ...retiredInput, id: 'fresh-plan' }
    await expect(reopened.createOnce(fresh, { now: firstDueAt - 1 })).resolves.toMatchObject({ ...fresh, revision: 1 })
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([{ id: input.id }])
  } finally { f.dispose() }
})

test('removing a consumed plan frees capacity but its identity cannot recreate intent after reopen', async () => {
  const f = fixture()
  try {
    await f.save()
    for (let index = 1; index < 100; index++) await f.save({ ...input, id: `plan-b${index}` })
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    expect(claim.planId).toBe(input.id)
    await store.compareAndSet(claim, { state: 'succeeded' }, { now: firstDueAt + 1 })
    const history = await f.claims(), replacement = { ...input, id: 'replacement', firstDueAt: firstDueAt + 60_000 }
    await expect(f.plans.createOnce(replacement, { now: firstDueAt + 2 })).rejects.toBeInstanceOf(AgentTaskExecutionPlansFullError)
    await f.plans.remove(input.id, 1, { now: firstDueAt + 2 })
    expect(await f.plans.get(input.id)).toBeNull()
    expect(await f.claims()).toEqual(history)
    expect((await f.plans.createOnce(replacement, { now: firstDueAt + 2 })).revision).toBe(1)
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM agent_task_execution_plans')).toEqual({ count: 100 })
    f.reopen()
    const reopened = f.repository()
    await expect(reopened.findCreated(input)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    await expect(reopened.createOnce(input, { now: firstDueAt + 3 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    for (const expectedRevision of [undefined, 1]) {
      await expect(reopened.save({ ...input, firstDueAt: firstDueAt + 60_000 }, expectedRevision, { now: firstDueAt + 3 }))
        .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    }
    expect(await reopened.get(input.id)).toBeNull()
    expect(await f.claims()).toEqual(history)
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([{ id: input.id }])
  } finally { f.dispose() }
})

test.each(['once', 'daily', 'weekly'] as const)('removing a never-claimed %s plan does not initialize claim storage', async repeat => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat })
    await f.plans.remove(input.id, 1, { now: firstDueAt - 1 })
    expect(await f.plans.list({ conversationId: input.conversationId })).toEqual([])
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'agent_task_schedule_claims'")).toBeNull()
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([{ id: input.id }])
  } finally { f.dispose() }
})

test.each(['claimed', 'dispatching', 'accepted', 'running', 'paused', 'awaiting-confirmation', 'needs-review'] as const)(
  'removal rejects an unsettled %s occurrence without changing its plan, lease, or history', async state => {
    const f = fixture()
    try {
      await f.save({ ...input, repeat: 'daily' })
      const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
      if (state !== 'claimed') expect(await store.compareAndSet(claim, { state }, { now: firstDueAt + 1 })).toBeDefined()
      const saved = await f.plans.get(input.id), claims = await f.claims()
      await expect(f.plans.remove(input.id, 1, { now: firstDueAt + 2 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
      expect(await f.plans.get(input.id)).toEqual(saved)
      expect(await f.claims()).toEqual(claims)
      expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([])
    } finally { f.dispose() }
  },
)

test('removal checks unsettled claims from every revision, not just the displayed plan revision', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    await store.compareAndSet(claim, { state: 'paused' }, { now: firstDueAt + 1 })
    const saved = await f.plans.setEnabled(input.id, 1, false, { now: firstDueAt + 2 }), claims = await f.claims()
    expect(saved.revision).toBe(2)
    await expect(f.plans.remove(input.id, 2, { now: firstDueAt + 3 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    expect(await f.plans.get(input.id)).toEqual(saved)
    expect(await f.claims()).toEqual(claims)
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([])
  } finally { f.dispose() }
})

test.each(['succeeded', 'failed', 'cancelled'] as const)('removal retains a settled %s occurrence unchanged across reopen', async state => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    expect(await store.compareAndSet(claim, { state }, { now: firstDueAt + 1 })).toBeDefined()
    const claims = await f.claims()
    await f.plans.remove(input.id, 1, { now: firstDueAt + 2 })
    f.reopen()
    expect(await f.repository().get(input.id)).toBeNull()
    expect(await f.claims()).toEqual(claims)
    expect(await store.readOccurrence(claim.id)).toMatchObject({ claim: { ...claim, state, revision: claim.revision + 1 } })
    expect(await store.claimDue({ now: firstDueAt + 86_400_000, limit: 1 })).toEqual([])
  } finally { f.dispose() }
})

test.each([
  { id: 'missing', revision: 1, now: firstDueAt - 1 },
  { id: input.id, revision: 2, now: firstDueAt - 1 },
  { id: ' ', revision: 1, now: firstDueAt - 1 },
  { id: input.id, revision: 0, now: firstDueAt - 1 },
  { id: input.id, revision: 1, now: NaN },
])('an invalid or stale removal rejects without retiring any identity (%j)', async request => {
  const f = fixture()
  try {
    const saved = await f.save()
    await expect(f.plans.remove(request.id, request.revision, { now: request.now })).rejects.toThrow()
    expect(await f.plans.get(input.id)).toEqual(saved)
    expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([])
  } finally { f.dispose() }
})

for (const operation of ['INSERT INTO agent_task_execution_plan_tombstones', 'DELETE FROM agent_task_execution_plans']) {
  test.each(['error', 'abort'] as const)(`removal rolls back identity and plan when ${operation} encounters %s`, async mode => {
    const f = fixture(), controller = new AbortController(), failure = new Error('Synthetic removal failure')
    try {
      const saved = await f.save()
      f.failRun(sql => {
        if (!sql.includes(operation)) return undefined
        if (mode === 'error') return failure
        controller.abort()
        return undefined
      })
      await expect(f.plans.remove(input.id, 1, { now: firstDueAt - 1, signal: controller.signal })).rejects.toThrow()
      f.failRun()
      f.reopen()
      expect(await f.repository().get(input.id)).toEqual(saved)
      expect(await f.database.getAll('SELECT * FROM agent_task_execution_plan_tombstones')).toEqual([])
      expect(await f.repository().createOnce(input, { now: firstDueAt - 1 })).toEqual(saved)
    } finally { f.dispose() }
  })
}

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
      VALUES ('agent-task-execution-plans', 4, 'synthetic future schema', 0)`)
    const older = f.repository()
    await expect(older.get(input.id)).rejects.toThrow('Unsupported scheduled task plan schema')
    await expect(older.save(input, 1, { now: firstDueAt - 1 })).rejects.toThrow('Unsupported scheduled task plan schema')
    expect(await f.plans.get(input.id)).toEqual(saved)
    expect(await f.database.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM platform_schema_migrations')).toEqual({ count: 4 })
  } finally { f.dispose() }
})

test('a newer claim schema blocks plan creation before any plan migration', async () => {
  const f = fixture()
  try {
    await applySqliteMigrations(f.database, [{ scope: 'agent-task-schedules', version: 7,
      name: 'synthetic future schema', async up() {} }])
    await expect(f.plans.createOnce(input, { now: firstDueAt - 1 })).rejects.toThrow('Unsupported scheduled task claim schema')
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'agent_task_execution_plans'")).toBeNull()
    expect(await f.database.getAll('SELECT scope, version FROM platform_schema_migrations'))
      .toEqual([{ scope: 'agent-task-schedules', version: 7 }])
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
    await expect(store.readNextWakeAt({ now: firstDueAt })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    await f.database.run("UPDATE agent_task_execution_plans SET id = '' WHERE id = ?", [input.id])
    await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    await expect(store.readNextWakeAt({ now: firstDueAt })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    expect(await f.claims()).toEqual([])
  } finally { f.dispose() }
})

test('consumed plans share time zone validation without hiding a damaged row on the next refresh', async () => {
  const f = fixture(), original = Intl.DateTimeFormat
  const formatter = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation((locales, options) => new original(locales, options))
  try {
    const timeZone = 'Europe/Helsinki', store = await f.store()
    for (let index = 0; index < 12; index += 1) {
      const plan = { ...input, id: `completed-${index}`, timeZone }
      await f.database.run(`INSERT INTO agent_task_execution_plans (id, revision, inputJson, enabled, nextDueAt, conversationId)
        VALUES (?, 1, ?, 1, NULL, ?)`, [plan.id, JSON.stringify(plan), plan.conversationId])
    }
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toEqual([])
    expect(await store.readNextWakeAt({ now: firstDueAt })).toBeNull()
    expect(await f.plans.list({ conversationId: input.conversationId })).toHaveLength(12)
    expect(formatter.mock.calls.filter(([, options]) => options?.timeZone === timeZone).length).toBeLessThanOrEqual(1)

    const damaged = { ...input, id: 'completed-7', timeZone: 'Invalid/Helsinki' }
    await f.database.run('UPDATE agent_task_execution_plans SET inputJson = ? WHERE id = ?', [JSON.stringify(damaged), damaged.id])
    await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    await expect(store.readNextWakeAt({ now: firstDueAt })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
  } finally { formatter.mockRestore(); f.dispose() }
})

test('wake and due scans read long consumed plans in bounded batches without skipping a plan', async () => {
  const batches: string[][] = []
  const f = fixture(rows => {
    const ids = rows.flatMap(row => 'inputJson' in row && 'id' in row ? [String(row.id)] : [])
    if (ids.length) batches.push(ids)
  })
  try {
    const ids = Array.from({ length: 17 }, (_, index) => 'done-' + index).sort()
    for (const id of ids) await f.save({ ...input, id, text: 'a' + '\u0001'.repeat(31_999) })
    await f.database.run('UPDATE agent_task_execution_plans SET nextDueAt = NULL')
    await f.save()
    const store = await f.store()
    expect(await store.readNextWakeAt({ now: firstDueAt - 1 })).toBe(firstDueAt)
    expect(batches.flat().sort()).toEqual(ids)
    expect(Math.max(...batches.map(batch => batch.length))).toBeLessThanOrEqual(8)
    batches.length = 0
    expect(await store.claimDue({ now: firstDueAt, limit: 1 })).toMatchObject([{ planId: input.id }])
    expect(batches.flat().sort()).toEqual(ids)
    expect(Math.max(...batches.map(batch => batch.length))).toBeLessThanOrEqual(8)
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
    const plans = await f.plans.schedulePlans()
    expect(await f.database.transaction(transaction => plans.nextDueAt(transaction, { now: firstDueAt }))).toBeNull()
    expect(await store.readNextWakeAt({ now: firstDueAt })).toBe(firstDueAt + 100)
    const overflow = { ...input, id: 'synthetic-overflow' }
    await f.database.run(`INSERT INTO agent_task_execution_plans (id, revision, inputJson, enabled, nextDueAt, conversationId)
      VALUES (?, 1, ?, 1, NULL, ?)`, [overflow.id, JSON.stringify(overflow), overflow.conversationId])
    await expect(store.claimDue({ now: firstDueAt, limit: 1 })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    await expect(store.readNextWakeAt({ now: firstDueAt })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    expect(await f.claims()).toHaveLength(100)
  } finally { f.dispose() }
})

test('the production deadline observes future and overdue occurrences without moving their cursor', async () => {
  const f = fixture()
  try {
    const saved = await f.save(), store = await f.store()
    expect(await store.readNextWakeAt({ now: firstDueAt - 60_000 })).toBe(firstDueAt)
    const plans = await f.plans.schedulePlans()
    expect(await f.database.transaction(transaction => plans.nextDueAt(transaction, { now: firstDueAt + 1 }))).toBe(firstDueAt)
    expect(await store.readNextWakeAt({ now: firstDueAt + 1 })).toBe(firstDueAt + 1)
    expect(await f.plans.get(input.id)).toEqual(saved)
    expect(await f.claims()).toEqual([])
  } finally { f.dispose() }
})

test('deadline, due selection and claim recheck use indexed probes rather than walking the plan history', async () => {
  const f = fixture()
  try {
    await f.save()
    const store = await f.store(), [prior] = await store.claimDue({ now: firstDueAt, limit: 1 })
    const dispatching = await store.compareAndSet(prior, { state: 'dispatching' }, { now: firstDueAt })
    await store.compareAndSet(dispatching!, { state: 'succeeded' }, { now: firstDueAt })
    // A revised occurrence may legitimately reuse the previous deadline.
    await f.plans.save(input, 1, { now: firstDueAt - 1 })
    const reads: { sql: string; values: readonly SqliteValue[] }[] = []
    f.failRead((sql, values) => {
      if (sql.includes('agent_task_schedule_claims') && sql.includes('occurrenceId')) reads.push({ sql, values })
      return undefined
    })
    expect(await store.readNextWakeAt({ now: firstDueAt - 1 })).toBe(firstDueAt)
    const [current] = await store.claimDue({ now: firstDueAt, limit: 1 })
    f.failRead()
    expect(current.occurrenceId).toBe(`schedule:v1:plan-a:2:${firstDueAt}`)
    expect(current.runId).not.toBe(prior.runId)
    expect(reads).toHaveLength(3)
    for (const { sql, values } of reads) {
      const rows = await f.database.getAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, values)
      const details = rows.map(row => row.detail).join('\n')
      expect(details).toMatch(/SEARCH .*agent_task_schedule_one_unsettled_plan \(planId=\?\)/)
      expect(details).toMatch(/SEARCH .*\(planId=\? AND occurrenceId=\?\)/)
    }
  } finally { f.dispose() }
})

test('the production minimum excludes disabled and unsettled plans before choosing an independent future deadline', async () => {
  const f = fixture()
  try {
    await f.save({ ...input, repeat: 'daily' })
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    const dispatching = await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt })
    await store.compareAndSet(dispatching!, { state: 'paused' }, { now: firstDueAt })
    await f.save({ ...input, id: 'disabled', enabled: false, firstDueAt: firstDueAt - 1 })
    const independentDueAt = firstDueAt + 2 * 86_400_000
    await f.save({ ...input, id: 'independent', firstDueAt: independentDueAt })
    const before = await f.claims(), plans = await f.plans.schedulePlans()
    expect(await f.database.transaction(transaction => plans.nextDueAt(transaction, { now: firstDueAt }))).toBe(independentDueAt)
    expect(await store.readNextWakeAt({ now: firstDueAt })).toBe(independentDueAt)
    expect(await f.claims()).toEqual(before)
  } finally { f.dispose() }
})

test('the production minimum does not wake for an already claimed occurrence whose old cursor reappears', async () => {
  const f = fixture()
  try {
    await f.save()
    const store = await f.store(), [claim] = await store.claimDue({ now: firstDueAt, limit: 1 })
    const dispatching = await store.compareAndSet(claim, { state: 'dispatching' }, { now: firstDueAt })
    await store.compareAndSet(dispatching!, { state: 'succeeded' }, { now: firstDueAt })
    await f.database.run('UPDATE agent_task_execution_plans SET nextDueAt = ? WHERE id = ?', [firstDueAt, input.id])
    await f.save({ ...input, id: 'independent', firstDueAt: firstDueAt + 1_000 })
    const plans = await f.plans.schedulePlans()
    expect(await f.database.transaction(transaction => plans.nextDueAt(transaction, { now: firstDueAt }))).toBe(firstDueAt + 1_000)
    expect(await store.readNextWakeAt({ now: firstDueAt })).toBe(firstDueAt + 1_000)
    expect(await f.claims()).toHaveLength(1)
  } finally { f.dispose() }
})

test('a corrupt minimum timestamp fails instead of scheduling an invalid deadline', async () => {
  const f = fixture()
  try {
    await f.save()
    const store = await f.store()
    await f.database.run('UPDATE agent_task_execution_plans SET nextDueAt = ? WHERE id = ?', [firstDueAt + 0.5, input.id])
    await expect(store.readNextWakeAt({ now: firstDueAt })).rejects.toBeInstanceOf(AgentTaskExecutionPlanPersistenceDataError)
    expect(await f.claims()).toEqual([])
  } finally { f.dispose() }
})

for (const stage of ['null-cursor', 'later null-cursor page', 'deadline'] as const) {
  test(`cancellation during the production ${stage} observation remains visible and does not change plans`, async () => {
    const f = fixture(), controller = new AbortController(), reason = new Error('Synthetic plan observation cancellation')
    try {
      if (stage === 'later null-cursor page') {
        for (let i = 0; i < 17; i += 1) await f.save({ ...input, id: 'done-' + i })
        await f.database.run('UPDATE agent_task_execution_plans SET nextDueAt = NULL')
      }
      const saved = await f.save(), store = await f.store()
      await store.readOccurrence('missing')
      let pages = 0
      f.failRead(sql => {
        if (stage === 'deadline') {
          if (sql.includes('SELECT MIN')) controller.abort(reason)
        } else if (sql.includes('nextDueAt IS NULL')) {
          pages += 1
          if (pages === (stage === 'null-cursor' ? 1 : 2)) controller.abort(reason)
        }
        return undefined
      })
      await expect(store.readNextWakeAt({ now: firstDueAt - 1, signal: controller.signal })).rejects.toBe(reason)
      if (stage === 'later null-cursor page') expect(pages).toBe(2)
      f.failRead()
      expect(await f.plans.get(input.id)).toEqual(saved)
      expect(await f.claims()).toEqual([])
      expect(await store.readNextWakeAt({ now: firstDueAt - 1 })).toBe(firstDueAt)
    } finally { f.dispose() }
  })
}

test('a failed production deadline read propagates without advancing or claiming the plan', async () => {
  const f = fixture(), failure = new Error('Synthetic minimum read failure')
  try {
    const saved = await f.save(), store = await f.store()
    f.failRead(sql => sql.includes('SELECT MIN') ? failure : undefined)
    await expect(store.readNextWakeAt({ now: firstDueAt - 1 })).rejects.toBe(failure)
    f.failRead()
    expect(await f.plans.get(input.id)).toEqual(saved)
    expect(await f.claims()).toEqual([])
    expect(await store.readNextWakeAt({ now: firstDueAt - 1 })).toBe(firstDueAt)
  } finally { f.dispose() }
})

test('the foreground driver wakes a real SQLite plan once and settles only its same injected run snapshot', async () => {
  const f = fixture()
  let driver: ReturnType<typeof createAgentTaskScheduleDriver> | undefined
  try {
    await f.save()
    const store = await f.store(), clock = { value: firstDueAt - 60_000 }
    const runs = new Map<string, AgentTaskSchedulerRunSnapshot>()
    const launch = jest.fn(async ({ runId }: { runId: string }) => {
      runs.set(runId, { runId, status: 'running' })
      return { runId }
    })
    const scheduler = createAgentTaskScheduler({ clock: { now: () => clock.value }, claims: store,
      runs: { read: async runId => runs.get(runId) ?? null, launch }, isActive: () => true, isForeground: () => true })
    const timers = new Set<{ callback: () => void; delay: number }>(), onError = jest.fn()
    driver = createAgentTaskScheduleDriver({ clock: { now: () => clock.value }, scheduler, wakeups: store, onError,
      setTimer(callback, delay) {
        const timer = { callback, delay }
        timers.add(timer)
        return { cancel() { timers.delete(timer) } }
      } })
    await driver.start(true)
    expect(driver.getSnapshot()).toMatchObject({ phase: 'scheduled', nextWakeAt: firstDueAt })
    expect(launch).not.toHaveBeenCalled()
    expect(timers.size).toBe(1)
    const [timer] = timers
    expect(timer.delay).toBe(60_000)
    clock.value = firstDueAt
    timer.callback()
    await driver.refresh()
    expect(launch).toHaveBeenCalledTimes(1)
    const [accepted] = await f.claims()
    expect(accepted.state).toBe('accepted')
    expect(accepted.runId).toBe(launch.mock.calls[0][0].runId)
    expect(timers.size).toBe(0)
    runs.set(accepted.runId, { runId: accepted.runId, status: 'succeeded' })
    await driver.refresh()
    expect(await f.claims()).toEqual([expect.objectContaining({ id: accepted.id, runId: accepted.runId, state: 'succeeded' })])
    expect(driver.getSnapshot()).toMatchObject({ phase: 'idle', nextWakeAt: null })
    expect(timers.size).toBe(0)
    expect(launch).toHaveBeenCalledTimes(1)
    expect((await f.plans.get(input.id))?.nextDueAt).toBeNull()
    expect(onError).not.toHaveBeenCalled()
  } finally { driver?.stop(); f.dispose() }
})

test('foreground startup reconciles a complete bounded collection behind old pauses without polling them', async () => {
  const f = fixture()
  let driver: ReturnType<typeof createAgentTaskScheduleDriver> | undefined
  try {
    for (let index = 0; index < 100; index += 1) await f.save({ ...input, id: `recovery-${index}` })
    const store = await f.store(), claims: AgentTaskSchedulerClaim[] = []
    for (let batch = 0; batch < 4; batch += 1) claims.push(...await store.claimDue({ now: firstDueAt, limit: 32 }))
    expect(claims).toHaveLength(100)
    const target = claims[claims.length - 1], runs = new Map<string, AgentTaskSchedulerRunSnapshot>()
    for (const claim of claims) {
      await store.compareAndSet(claim, { state: claim === target ? 'accepted' : 'paused' }, { now: firstDueAt + 1 })
      runs.set(claim.runId, { runId: claim.runId, status: claim === target ? 'succeeded' : 'paused' })
    }
    const launch = jest.fn(async ({ runId }: { runId: string }) => ({ runId }))
    const scheduler = createAgentTaskScheduler({ clock: { now: () => firstDueAt + 1 }, claims: store,
      runs: { read: async runId => runs.get(runId) ?? null, launch }, isActive: () => true, isForeground: () => true })
    const tick = jest.fn(scheduler.tick), timers = new Set<{ callback: () => void; delay: number }>()
    const setTimer = jest.fn((callback: () => void, delay: number) => {
      const timer = { callback, delay }
      timers.add(timer)
      return { cancel() { timers.delete(timer) } }
    })
    driver = createAgentTaskScheduleDriver({ clock: { now: () => firstDueAt + 1 }, scheduler: { ...scheduler, tick },
      wakeups: store, setTimer, onError: jest.fn() })
    await driver.start(true)
    for (let wake = 0; timers.size && wake < 16; wake += 1) {
      const [timer] = timers
      expect(timer.delay).toBe(0)
      timer.callback()
      await driver.start(true) // Idempotent startup observes the current worker without resetting its cohort.
    }
    expect((await store.readOccurrence(target.id))?.claim.state).toBe('succeeded')
    expect(tick.mock.calls.length).toBeLessThanOrEqual(13)
    expect(timers.size).toBe(0)
    expect(launch).not.toHaveBeenCalled()
    expect(driver.getSnapshot()).toMatchObject({ phase: 'idle', nextWakeAt: null })
  } finally { driver?.stop(); f.dispose() }
})

for (const repeat of ['once', 'daily', 'weekly'] as const) {
  test(`a slow recovery batch settles ${repeat} behind a pause without polling or replaying`, async () => {
    const f = fixture(), clock = { value: firstDueAt + 7 * 86_400_000 }
    let driver: ReturnType<typeof createAgentTaskScheduleDriver> | undefined
    try {
      await f.save()
      await f.save({ ...input, id: 'plan-b', repeat })
      await f.save({ ...input, id: 'plan-c' })
      const original = await f.store(), claims = await original.claimDue({ now: firstDueAt, limit: 3 })
      const target = claims[1]
      for (const claim of claims) {
        await original.compareAndSet(claim, { state: claim === target ? 'accepted' : 'paused' }, { now: firstDueAt })
      }
      f.reopen()
      const store = await f.store('restarted'), now = () => clock.value
      const read = jest.fn(async (runId: string): Promise<AgentTaskSchedulerRunSnapshot> => {
        // Each read fits a 100 ms lease, but the second and third no longer do.
        clock.value += 60
        return { runId, status: runId === target.runId ? 'succeeded' : 'paused' }
      })
      const launch = jest.fn(async ({ runId }: { runId: string }) => ({ runId }))
      const scheduler = createAgentTaskScheduler({ clock: { now }, claims: store, runs: { read, launch },
        isActive: () => true, isForeground: () => true })
      const onError = jest.fn(), delays: number[] = []
      driver = createAgentTaskScheduleDriver({ clock: { now }, scheduler, wakeups: store, onError,
        setTimer(_callback, delay) { delays.push(delay); return { cancel() {} } } })
      await driver.start(true)
      const periodic = repeat !== 'once'
      expect(await store.readOccurrence(target.id)).toMatchObject({ claim: { runId: target.runId, state: 'succeeded' } })
      expect(launch).toHaveBeenCalledTimes(periodic ? 1 : 0)
      if (periodic) expect(launch.mock.calls[0][0].runId).not.toBe(target.runId)
      expect((await f.claims()).map(row => row.state)).toEqual(['paused', 'succeeded', 'paused', ...(periodic ? ['accepted'] : [])])
      expect(read.mock.calls.map(([id]) => id)).toEqual(claims.map(claim => claim.runId))
      expect(delays).toEqual([])
      expect(driver.getSnapshot()).toMatchObject({ phase: 'idle', lastTick: { reconciled: 3, conflicts: 0 } })
      expect(onError).not.toHaveBeenCalled()
    } finally { driver?.stop(); f.dispose() }
  })
}

test('a peer releasing a stale snapshot cannot make an unobserved recovery claim lose its wakeup', async () => {
  const f = fixture()
  let driver: ReturnType<typeof createAgentTaskScheduleDriver> | undefined
  try {
    for (let index = 0; index < 8; index += 1) await f.save({ ...input, id: `peer-pause-${index}` })
    await f.save({ ...input, id: 'peer-target' })
    const peer = await f.store('peer'), claims = await peer.claimDue({ now: firstDueAt, limit: 9 })
    const target = claims.find(claim => claim.planId === 'peer-target')!
    for (const claim of claims) await peer.compareAndSet(claim, { state: claim === target ? 'accepted' : 'paused' }, { now: firstDueAt + 1 })
    const held = await peer.claimUnsettled({ now: firstDueAt + 2, limit: 9 })
    const oldRead = held.find(claim => claim.id === target.id)!
    for (const claim of held) if (claim.id !== target.id) await peer.compareAndSet(claim, { state: 'paused' }, { now: firstDueAt + 3 })
    const current = await f.store('current'), timers = new Set<{ callback: () => void; delay: number }>()
    let pauses = 0, released: AgentTaskSchedulerClaim | undefined
    const launch = jest.fn(async ({ runId }: { runId: string }) => ({ runId }))
    const scheduler = createAgentTaskScheduler({ clock: { now: () => firstDueAt + 4 }, claims: current,
      runs: { async read(runId) {
        if (runId === target.runId) return { runId, status: 'succeeded' }
        if (++pauses === 8) {
          // The peer read running earlier; the run actually finished before this
          // driver started. Its delayed projection releases the existing lease.
          released = await peer.compareAndSet(oldRead, { state: 'running' }, { now: firstDueAt + 4 })
        }
        return { runId, status: 'paused' }
      }, launch }, isActive: () => true, isForeground: () => true })
    const tick = jest.fn(scheduler.tick), onError = jest.fn()
    driver = createAgentTaskScheduleDriver({ clock: { now: () => firstDueAt + 4 }, scheduler: { ...scheduler, tick },
      wakeups: current, onError, setTimer(callback, delay) {
        const timer = { callback, delay }; timers.add(timer)
        return { cancel() { timers.delete(timer) } }
      } })
    await driver.start(true)
    expect(released?.state).toBe('running')
    expect(timers.size).toBe(1)
    const [timer] = timers
    expect(timer.delay).toBe(0)
    timer.callback()
    await driver.start(true)
    expect((await current.readOccurrence(target.id))?.claim.state).toBe('succeeded')
    expect(tick).toHaveBeenCalledTimes(2)
    expect(timers.size).toBe(0)
    expect(launch).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(driver.getSnapshot()).toMatchObject({ phase: 'idle', nextWakeAt: null })
  } finally { driver?.stop(); f.dispose() }
})

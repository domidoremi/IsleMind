import { expect, test } from '@jest/globals'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { createSqliteRunBudgetStore } from './sqliteRunBudgetStore'
import { createRunBudget, DEFAULT_RUN_BUDGET, reserveRunAttempt, runBudgetTotals } from '../application/runBudget'

function fixture() {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  const hooks: { beforeCommit?: () => Promise<void>; transactionQueued?: () => void } = {}
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) { const result = native.query(sql).run(...values); return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).get(...values) as Row | null },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).all(...values) as Row[] },
  }
  let tail = Promise.resolve()
  const database: SqliteDatabase = { ...executor, transaction(work) {
    const result = tail.then(async () => {
      native.exec('BEGIN IMMEDIATE')
      try {
        const value = await work(executor)
        await hooks.beforeCommit?.()
        native.exec('COMMIT')
        return value
      }
      catch (error) { native.exec('ROLLBACK'); throw error }
    })
    tail = result.then(() => undefined, () => undefined)
    hooks.transactionQueued?.()
    return result
  } }
  return { native, hooks, provider: { get: async () => database } }
}

test('serializes concurrent root/child reservations in real SQLite and reopens missing/late usage', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, tokens: 500 })
    const reserve = (attemptId: string) => store.reserve('root', { attemptId, runId: attemptId, inputEstimate: 100, outputReservation: 200 }, 0)
    const outcomes = await Promise.allSettled([reserve('root-attempt'), reserve('child-attempt')])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(native.query('SELECT COUNT(*) AS count FROM harness_attempt_owners').get().count).toBe(1)
    const reopened = createSqliteRunBudgetStore(provider)
    await reopened.settle({ attemptId: 'root-attempt', sequence: 0, settled: true, complete: false })
    expect(runBudgetTotals((await reopened.get('root'))!, 0).estimatedTokens).toBe(300)
    const final = { attemptId: 'root-attempt', sequence: 1, settled: true, complete: true, usage: { source: 'provider' as const, inputTokens: 50, outputTokens: 40 } }
    await reopened.settle(final)
    await reopened.settle(final)
    expect(runBudgetTotals((await store.get('root'))!, 0).actualTokens).toBe(90)
    await reserve('child-attempt')
    expect(native.query('SELECT COUNT(*) AS count FROM harness_attempt_owners').get().count).toBe(2)
  } finally { native.close() }
})

const attempt = (attemptId: string, runId = 'root') => ({ attemptId, runId, inputEstimate: 100, outputReservation: 200 })

test.each([
  { modelRequests: 2, tokens: 1_000, reason: 'model_requests' },
  { modelRequests: 3, tokens: 600, reason: 'tokens' },
])('a protected main request survives store reopen and blocks sibling admission by $reason', async ({ modelRequests, tokens, reason }) => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, modelRequests, tokens })
    await store.attach('root', 'holder')
    await store.attach('root', 'sibling')
    const reopened = createSqliteRunBudgetStore(provider)
    await store.reserveWithMainHold('holder', attempt('summary', 'holder'), attempt('main'), 0)
    expect((await reopened.get('root'))?.mainRequestHolds).toEqual([attempt('summary', 'holder')])
    expect(native.query('SELECT attemptId FROM harness_attempt_owners').all()).toEqual([{ attemptId: 'summary' }])

    await expect(reopened.reserve('sibling', attempt('sibling-request', 'sibling'), 0)).rejects.toMatchObject({ reason })
    await expect(reopened.redeemMainHold('root', 'summary', attempt('wrong-owner'), 0)).rejects.toThrow('mismatched')
    await expect(reopened.redeemMainHold('sibling', 'summary', attempt('impostor', 'holder'), 0)).rejects.toThrow('another run')
    await expect(reopened.releaseMainHold('sibling', 'summary')).rejects.toThrow('another run')
    expect(native.query('SELECT attemptId FROM harness_attempt_owners').all()).toEqual([{ attemptId: 'summary' }])

    await reopened.settle({ attemptId: 'summary', sequence: 0, complete: true, settled: true,
      usage: { source: 'provider', inputTokens: 100, outputTokens: 200 } })
    await reopened.redeemMainHold('holder', 'summary', attempt('main', 'holder'), 0)
    await expect(reopened.redeemMainHold('holder', 'summary', attempt('again', 'holder'), 0)).rejects.toThrow('Missing')
    const after = (await store.get('root'))!
    expect(after.mainRequestHolds).toBeUndefined()
    expect(after.attempts.map(item => item.attemptId)).toEqual(['summary', 'main'])
    expect(runBudgetTotals(after, 0)).toMatchObject({ modelRequests: 2, actualTokens: 300, reservedTokens: 300 })
  } finally { native.close() }
})

test('a failed atomic write leaves no auxiliary attempt, and release does not create a main attempt', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, modelRequests: 2, tokens: 600 })
    native.exec(`CREATE TRIGGER refuse_hold BEFORE UPDATE OF snapshotJson ON harness_run_budgets
      BEGIN SELECT RAISE(ABORT, 'hold storage unavailable'); END;`)
    await expect(store.reserveWithMainHold('root', attempt('summary'), attempt('main'), 0)).rejects.toThrow('hold storage unavailable')
    expect(native.query('SELECT attemptId FROM harness_attempt_owners').all()).toEqual([])
    expect(await store.get('root')).toMatchObject({ attempts: [] })
    expect((await store.get('root'))?.mainRequestHolds).toBeUndefined()
    native.exec('DROP TRIGGER refuse_hold')

    await store.reserveWithMainHold('root', attempt('summary'), attempt('main'), 0)
    await store.releaseMainHold('root', 'summary')
    await store.releaseMainHold('root', 'summary')
    const after = (await store.get('root'))!
    expect(after.mainRequestHolds).toBeUndefined()
    expect(after.attempts.map(item => item.attemptId)).toEqual(['summary'])
    expect(native.query('SELECT attemptId FROM harness_attempt_owners').all()).toEqual([{ attemptId: 'summary' }])
    await store.reserve('root', attempt('local-main'), 0)
  } finally { native.close() }
})

test.each([
  { actualInput: 100, admitted: true },
  { actualInput: 101, admitted: false },
])('main hold redemption uses the committed summary receipt after snapshot failure ($actualInput input tokens)', async ({ actualInput, admitted }) => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, modelRequests: 2, tokens: 600 })
    await store.attach('root', 'child')
    await store.reserveWithMainHold('child', attempt('summary', 'child'), attempt('main'), 0)
    native.exec(`CREATE TRIGGER refuse_budget_snapshot BEFORE UPDATE OF snapshotJson ON harness_run_budgets
      BEGIN SELECT RAISE(ABORT, 'summary snapshot unavailable'); END;`)
    await expect(store.settle({ attemptId: 'summary', sequence: 0, settled: true, complete: true,
      usage: { source: 'provider', inputTokens: actualInput, outputTokens: 200 } })).rejects.toThrow('summary snapshot unavailable')
    const readOwner = () => native.query('SELECT pendingReceiptJson FROM harness_attempt_owners WHERE attemptId = ?').get('summary')
    expect(readOwner().pendingReceiptJson).not.toBeNull()
    native.exec('DROP TRIGGER refuse_budget_snapshot')

    const reopened = createSqliteRunBudgetStore(provider)
    const redemption = reopened.redeemMainHold('child', 'summary', attempt('main', 'child'), 0)
    if (admitted) await expect(redemption).resolves.toBeUndefined()
    else await expect(redemption).rejects.toMatchObject({ reason: 'tokens' })
    const snapshot = (await reopened.get('root'))!
    expect(snapshot.attempts[0]).toMatchObject({ attemptId: 'summary', complete: true, settled: true })
    expect(runBudgetTotals(snapshot, 0).actualTokens).toBe(actualInput + 200)
    expect(snapshot.attempts.map(item => item.attemptId)).toEqual(admitted ? ['summary', 'main'] : ['summary'])
    expect(snapshot.mainRequestHolds).toEqual(admitted ? undefined : [attempt('summary', 'child')])
    expect(readOwner().pendingReceiptJson).toBeNull()
  } finally { native.close() }
})

test('interrupted recovery releases only unused holds and retains an unobserved auxiliary attempt', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, modelRequests: 2, tokens: 600 })
    await store.reserveWithMainHold('root', attempt('summary'), attempt('main'), 0)
    const reopened = createSqliteRunBudgetStore(provider)
    expect(await reopened.recoverActiveTime(() => true)).toEqual([])
    expect((await reopened.get('root'))?.mainRequestHolds).toHaveLength(1)
    let livenessChecks = 0
    // The root can begin executing while the recovery transaction reads its snapshot.
    expect(await reopened.recoverActiveTime(() => ++livenessChecks > 1)).toEqual([])
    expect((await reopened.get('root'))?.mainRequestHolds).toHaveLength(1)

    expect(await reopened.recoverActiveTime(() => false)).toEqual(['root'])
    const recovered = (await reopened.get('root'))!
    expect(recovered.mainRequestHolds).toBeUndefined()
    expect(runBudgetTotals(recovered, 0)).toMatchObject({ modelRequests: 1, reservedTokens: 300 })
    expect(native.query('SELECT attemptId FROM harness_attempt_owners').all()).toEqual([{ attemptId: 'summary' }])
    await reopened.reserve('root', attempt('fresh-main'), 0)
  } finally { native.close() }
})

test('corrupt storage fails closed without rewriting history', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root')
    native.query('UPDATE harness_run_budgets SET snapshotJson = ?').run('{broken')
    await expect(store.reserveTool('root', 'tool', 0)).rejects.toThrow()
    expect(native.query('SELECT snapshotJson FROM harness_run_budgets').get().snapshotJson).toBe('{broken')
  } finally { native.close() }
})

test('reopened root/child admission keeps observed usage when a provider reports a smaller total', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, tokens: 500 })
    await store.attach('root', 'child')
    await store.reserve('root', { attemptId: 'audio', runId: 'root', inputEstimate: 200, outputReservation: 100 }, 0)
    await store.settle({ attemptId: 'audio', sequence: 0, settled: true, complete: true,
      usage: { source: 'provider', inputTokens: 300, outputTokens: 100, totalTokens: 1 } })
    const reopened = createSqliteRunBudgetStore(provider)
    expect(runBudgetTotals((await reopened.get('child'))!, 0).actualTokens).toBe(400)
    await expect(reopened.reserve('child', { attemptId: 'summary', runId: 'child', inputEstimate: 100, outputReservation: 100 }, 0)).rejects.toThrow('tokens')
    expect(native.query('SELECT COUNT(*) AS count FROM harness_attempt_owners').get().count).toBe(1)
  } finally { native.close() }
})

test('upgrades a v2 ledger without changing its reservations or child ownership', async () => {
  const { native, provider } = fixture()
  try {
    native.exec(`CREATE TABLE platform_schema_migrations (
        scope TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, appliedAt INTEGER NOT NULL, PRIMARY KEY (scope, version));
      INSERT INTO platform_schema_migrations VALUES ('harness-budget', 1, 'actual-attempt-ledger', 1),
        ('harness-budget', 2, 'root-budget-members', 1);
      CREATE TABLE harness_run_budgets (rootRunId TEXT PRIMARY KEY NOT NULL, snapshotJson TEXT NOT NULL);
      CREATE TABLE harness_attempt_owners (attemptId TEXT PRIMARY KEY NOT NULL, rootRunId TEXT NOT NULL);
      CREATE TABLE harness_budget_members (runId TEXT PRIMARY KEY NOT NULL, rootRunId TEXT NOT NULL);
      INSERT INTO harness_budget_members VALUES ('child', 'root');
      INSERT INTO harness_attempt_owners VALUES ('v2-attempt', 'root');`)
    const snapshot = reserveRunAttempt(createRunBudget('root'), {
      attemptId: 'v2-attempt', runId: 'child', inputEstimate: 100, outputReservation: 200,
    }, 0)
    const stored = JSON.stringify(snapshot)
    native.query('INSERT INTO harness_run_budgets VALUES (?, ?)').run('root', stored)
    const upgraded = createSqliteRunBudgetStore(provider)
    expect(await upgraded.get('child')).toEqual(snapshot)
    expect(native.query('SELECT snapshotJson FROM harness_run_budgets').get().snapshotJson).toBe(stored)
    await upgraded.settle({ attemptId: 'v2-attempt', sequence: 0, settled: true, complete: true,
      usage: { source: 'provider', inputTokens: 13, outputTokens: 5 } })
    expect(runBudgetTotals((await upgraded.get('child'))!, 0)).toMatchObject({ actualTokens: 18, modelRequests: 1 })
  } finally { native.close() }
})

test('a failed receipt write leaves the reservation intact and cannot authorize a new attempt', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, tokens: 350 })
    await store.reserve('root', { attemptId: 'first', runId: 'root', inputEstimate: 100, outputReservation: 200 }, 0)
    native.exec(`CREATE TRIGGER reject_budget_receipt BEFORE UPDATE OF pendingReceiptJson ON harness_attempt_owners
      BEGIN SELECT RAISE(ABORT, 'receipt storage unavailable'); END;`)
    await expect(store.settle({ attemptId: 'first', sequence: 0, settled: true, complete: true,
      usage: { source: 'provider', inputTokens: 13, outputTokens: 5 } })).rejects.toThrow('receipt storage unavailable')
    const reopened = createSqliteRunBudgetStore(provider)
    await expect(reopened.reserve('root', { attemptId: 'second', runId: 'root', inputEstimate: 100, outputReservation: 200 }, 0)).rejects.toThrow('tokens')
    expect(runBudgetTotals((await reopened.get('root'))!, 0)).toMatchObject({ actualTokens: 0, reservedTokens: 300, modelRequests: 1 })
  } finally { native.close() }
})

test.each([
  { kind: 'model', commitFails: false },
  { kind: 'model', commitFails: true },
  { kind: 'tool', commitFails: true },
] as const)('queued child $kind admission uses the committed receipt (snapshot COMMIT fails: $commitFails)', async ({ kind, commitFails }) => {
  const { native, hooks, provider } = fixture()
  const measured = kind === 'model' ? 400 : 500
  const readStoredBudget = () => JSON.parse(native.query('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get('root').snapshotJson)
  let admission: Promise<unknown> | undefined
  try {
    native.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE commit_guard (rootRunId TEXT REFERENCES harness_run_budgets(rootRunId) DEFERRABLE INITIALLY DEFERRED);`)
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, tokens: 500 })
    await store.attach('root', 'child')
    await store.reserve('root', { attemptId: 'first', runId: 'root', inputEstimate: 100, outputReservation: 200 }, 0)
    const child = createSqliteRunBudgetStore(provider)
    expect((await child.get('child'))?.rootRunId).toBe('root')
    expect(runBudgetTotals((await store.get('root'))!, 0)).toMatchObject({ reservedTokens: 300, modelRequests: 1, tools: 0 })

    hooks.beforeCommit = async () => {
      if (commitFails) {
        if (!readStoredBudget().attempts[0].complete) return
        // The UPDATE succeeded. Make SQLite reject the outer COMMIT.
        native.exec("INSERT INTO commit_guard VALUES ('missing-root')")
      } else {
        const row = native.query('SELECT pendingReceiptJson FROM harness_attempt_owners WHERE attemptId = ?').get('first')
        if (!row.pendingReceiptJson) return
        expect(readStoredBudget().attempts[0].complete).toBe(false)
      }
      hooks.beforeCommit = undefined
      // Queue the sibling before the settlement can enqueue another transaction.
      await new Promise<void>(resolve => {
        hooks.transactionQueued = () => { hooks.transactionQueued = undefined; resolve() }
        const request = kind === 'model'
          ? child.reserve('child', { attemptId: 'second', runId: 'child', inputEstimate: 100, outputReservation: 100 }, 0)
          : child.reserveTool('child', 'child-tool', 0)
        admission = request.then(() => undefined, error => error)
      })
    }

    const settlement = store.settle({ attemptId: 'first', sequence: 0, settled: true, complete: true,
      usage: { source: 'provider', inputTokens: measured - 100, outputTokens: 100 } })
    if (commitFails) await expect(settlement).rejects.toThrow('FOREIGN KEY constraint failed')
    else await expect(settlement).resolves.toBeUndefined()
    expect(await admission).toMatchObject({ reason: 'tokens' })
    const persisted = readStoredBudget()
    expect(persisted.attempts.map((attempt: { attemptId: string }) => attempt.attemptId)).toEqual(['first'])
    expect(runBudgetTotals(persisted, 0)).toMatchObject({ actualTokens: measured, reservedTokens: 0, modelRequests: 1, tools: 0 })
  } finally { await admission; native.close() }
})

test('budget details include a committed receipt after snapshot COMMIT fails without writing history', async () => {
  const { native, hooks, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root')
    await store.attach('root', 'child')
    for (const [attemptId, runId] of [['measured', 'root'], ['still-reserved', 'child']]) {
      await store.reserve(runId, { attemptId, runId, inputEstimate: 100, outputReservation: 200 }, 0)
    }
    native.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE commit_guard (rootRunId TEXT REFERENCES harness_run_budgets(rootRunId) DEFERRABLE INITIALLY DEFERRED);`)
    const readSnapshot = () => native.query('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get('root').snapshotJson
    const readReceipt = () => native.query('SELECT pendingReceiptJson FROM harness_attempt_owners WHERE attemptId = ?').get('measured').pendingReceiptJson
    const priorSnapshot = readSnapshot()
    hooks.beforeCommit = async () => {
      if (readSnapshot() === priorSnapshot) return
      native.exec("INSERT INTO commit_guard VALUES ('missing-root')")
    }
    await expect(store.settle({ attemptId: 'measured', sequence: 0, settled: true, complete: true,
      usage: { source: 'provider', inputTokens: 13, outputTokens: 5 } })).rejects.toThrow('FOREIGN KEY constraint failed')
    expect(readSnapshot()).toBe(priorSnapshot)
    const receipt = readReceipt()
    expect(receipt).not.toBeNull()

    const reopened = createSqliteRunBudgetStore(provider)
    const childDetails = (await reopened.get('child'))!
    expect(childDetails.rootRunId).toBe('root')
    expect(runBudgetTotals(childDetails, 0)).toMatchObject({ actualTokens: 18, reservedTokens: 300, modelRequests: 2 })
    expect(await reopened.get('root')).toEqual(childDetails)
    expect(readSnapshot()).toBe(priorSnapshot)
    expect(readReceipt()).toBe(receipt)
  } finally { native.close() }
})

test('persisted child ownership resolves the same root tool budget and active-time union after reopening', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteRunBudgetStore(provider)
    await store.create('root', { ...DEFAULT_RUN_BUDGET, tools: 1 })
    await store.attach('root', 'child')
    await store.setActive('root', true, 100, 'root')
    await store.setActive('root', true, 120, 'child')
    await store.setActive('root', false, 150, 'root')
    const reopened = createSqliteRunBudgetStore(provider)
    expect((await reopened.get('child'))?.rootRunId).toBe('root')
    await reopened.reserveTool('child', 'child-tool', 160)
    await expect(reopened.reserveTool('root', 'root-tool', 170)).rejects.toThrow('tools')
    await reopened.setActive('root', false, 200, 'child')
    expect(runBudgetTotals((await reopened.get('root'))!, 10_000).activeMs).toBe(100)
    expect(native.query('SELECT COUNT(*) AS count FROM harness_run_budgets').get().count).toBe(1)
    for (let index = 0; index < 5; index++) await reopened.attach('root', `child-${index}`)
    await expect(reopened.attach('root', 'seventh')).rejects.toThrow('limit')
  } finally { native.close() }
})

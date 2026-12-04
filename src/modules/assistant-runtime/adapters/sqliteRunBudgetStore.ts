import { applySqliteMigrations, type SqliteDatabaseProvider, type SqliteExecutor } from '@/platform/storage'
import { createRunBudget, decodeRunBudget, redeemRunMainHold, releaseRunMainHold, reserveRunAttempt,
  reserveRunAttemptWithMainHold, reserveRunTool, RunBudgetAdmissionError, setRunBudgetActive, settleRunAttempt,
  type RunAttemptReservation, type RunAttemptTokenBound, type RunAttemptUsageUpdate, type RunBudgetLimits, type RunBudgetSnapshot } from '../application/runBudget'

export interface RunBudgetStore {
  create(rootRunId: string, limits?: RunBudgetLimits): Promise<void>
  attach(rootRunId: string, runId: string): Promise<void>
  get(rootRunId: string): Promise<RunBudgetSnapshot | undefined>
  reserve(rootRunId: string, attempt: RunAttemptReservation, now: number): Promise<void>
  reserveWithMainHold(runId: string, auxiliary: RunAttemptReservation, main: RunAttemptTokenBound, now: number): Promise<void>
  redeemMainHold(runId: string, auxiliaryAttemptId: string, main: RunAttemptReservation, now: number): Promise<void>
  releaseMainHold(runId: string, auxiliaryAttemptId: string): Promise<void>
  settle(update: RunAttemptUsageUpdate): Promise<void>
  reserveTool(rootRunId: string, operationId: string, now: number): Promise<void>
  setActive(rootRunId: string, active: boolean, now: number, runId?: string): Promise<void>
  recoverActiveTime(isActiveRoot: (rootRunId: string) => boolean): Promise<readonly string[]>
  clear(): Promise<void>
}

interface PendingBudgetReceipt {
  attemptId: string
  pendingReceiptJson: string
}

function applyPendingReceipt(snapshot: RunBudgetSnapshot, attemptId: string, receiptJson: string) {
  const receipt = JSON.parse(receiptJson) as RunAttemptUsageUpdate & { runId: string }
  const attempt = snapshot.attempts.find(item => item.attemptId === attemptId)
  if (!attempt || receipt?.attemptId !== attemptId || receipt.runId !== attempt.runId
    || receipt.settled !== true || typeof receipt.complete !== 'boolean') throw new Error('Invalid pending budget receipt')
  return settleRunAttempt(snapshot, receipt)
}

function applyPendingReceipts(snapshot: RunBudgetSnapshot, receipts: readonly PendingBudgetReceipt[]) {
  if (receipts.length > 256) throw new Error('Too many pending budget receipts')
  return receipts.reduce((budget, receipt) => applyPendingReceipt(budget, receipt.attemptId, receipt.pendingReceiptJson), snapshot)
}

export function createSqliteRunBudgetStore(provider: SqliteDatabaseProvider): RunBudgetStore {
  let initialized: Promise<void> | undefined
  async function database() {
    const db = await provider.get()
    // Rejected migration remains rejected. Never interpret failed storage as empty history.
    initialized ??= applySqliteMigrations(db, [{ scope: 'harness-budget', version: 1, name: 'actual-attempt-ledger', async up(tx) {
      await tx.exec(`CREATE TABLE harness_run_budgets (rootRunId TEXT PRIMARY KEY NOT NULL, snapshotJson TEXT NOT NULL);
        CREATE TABLE harness_attempt_owners (attemptId TEXT PRIMARY KEY NOT NULL, rootRunId TEXT NOT NULL);`)
    } }, { scope: 'harness-budget', version: 2, name: 'root-budget-members', async up(tx) {
      await tx.exec('CREATE TABLE harness_budget_members (runId TEXT PRIMARY KEY NOT NULL, rootRunId TEXT NOT NULL);')
    } }, { scope: 'harness-budget', version: 3, name: 'pending-terminal-receipts', async up(tx) {
      await tx.exec(`ALTER TABLE harness_attempt_owners ADD COLUMN pendingReceiptJson TEXT;
        CREATE INDEX harness_pending_receipts_by_root ON harness_attempt_owners (rootRunId) WHERE pendingReceiptJson IS NOT NULL;`)
    } }])
    await initialized
    return db
  }
  async function read(tx: SqliteExecutor, runId: string, includePending = false) {
    // Readers need a consistent view while settlement moves receipts into the snapshot.
    const pending = includePending ? `, (
      SELECT json_group_array(json_object('attemptId', attemptId, 'pendingReceiptJson', pendingReceiptJson))
      FROM (SELECT attemptId, pendingReceiptJson FROM harness_attempt_owners
        WHERE rootRunId = budget.rootRunId AND pendingReceiptJson IS NOT NULL LIMIT 257)
    ) AS pendingReceiptsJson` : ''
    const row = await tx.getFirst<{ rootRunId: string; snapshotJson: string; pendingReceiptsJson?: string }>(
      `SELECT rootRunId, snapshotJson${pending} FROM harness_run_budgets AS budget
       WHERE rootRunId = COALESCE((SELECT rootRunId FROM harness_budget_members WHERE runId = ?), ?)`, [runId, runId])
    if (!row) return undefined
    const snapshot = decodeRunBudget(row.snapshotJson)
    if (snapshot.rootRunId !== row.rootRunId) throw new Error('Budget owner mismatch')
    return includePending ? applyPendingReceipts(snapshot, JSON.parse(row.pendingReceiptsJson!)) : snapshot
  }
  async function save(tx: SqliteExecutor, snapshot: RunBudgetSnapshot) {
    const { changes } = await tx.run('UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?', [JSON.stringify(snapshot), snapshot.rootRunId])
    if (changes !== 1) throw new Error('Budget snapshot was not saved')
  }
  async function mutate(rootRunId: string, update: (snapshot: RunBudgetSnapshot) => RunBudgetSnapshot) {
    await (await database()).transaction(async (tx) => {
      const snapshot = await read(tx, rootRunId)
      if (!snapshot) throw new Error('Missing root budget')
      const next = update(snapshot)
      if (next !== snapshot) await save(tx, next)
    })
  }
  async function admit(rootRunId: string, update: (tx: SqliteExecutor, snapshot: RunBudgetSnapshot) => RunBudgetSnapshot | Promise<RunBudgetSnapshot>) {
    const denied = await (await database()).transaction(async (tx) => {
      const snapshot = await read(tx, rootRunId)
      if (!snapshot) throw new Error('Missing root budget')
      const receipts = await tx.getAll<PendingBudgetReceipt>(
        'SELECT attemptId, pendingReceiptJson FROM harness_attempt_owners WHERE rootRunId = ? AND pendingReceiptJson IS NOT NULL LIMIT 257',
        [snapshot.rootRunId])
      let next = applyPendingReceipts(snapshot, receipts)
      let denied: RunBudgetAdmissionError | undefined
      try { next = await update(tx, next) }
      catch (error) {
        if (!(error instanceof RunBudgetAdmissionError)) throw error
        denied = error
      }
      // A cap can deny dispatch after recovery. Keep that settlement committed.
      if (next !== snapshot) await save(tx, next)
      if (receipts.length) await tx.run('UPDATE harness_attempt_owners SET pendingReceiptJson = NULL WHERE rootRunId = ? AND pendingReceiptJson IS NOT NULL', [snapshot.rootRunId])
      return denied
    })
    if (denied) throw denied
  }
  const readAttemptOwner = (tx: SqliteExecutor, attemptId: string) => tx.getFirst<{ rootRunId: string; pendingReceiptJson: string | null }>(
    'SELECT rootRunId, pendingReceiptJson FROM harness_attempt_owners WHERE attemptId = ?', [attemptId])
  async function registerAttempt(tx: SqliteExecutor, snapshot: RunBudgetSnapshot, attempt: RunAttemptReservation,
    update: () => RunBudgetSnapshot) {
    const owner = await readAttemptOwner(tx, attempt.attemptId)
    if (owner && owner.rootRunId !== snapshot.rootRunId) throw new Error('Attempt belongs to another root')
    const next = update()
    if (!owner) await tx.run('INSERT INTO harness_attempt_owners (attemptId, rootRunId) VALUES (?, ?)', [attempt.attemptId, snapshot.rootRunId])
    return next
  }
  async function readAttemptBudget(tx: SqliteExecutor, rootRunId: string) {
    const snapshot = await read(tx, rootRunId)
    if (snapshot?.rootRunId !== rootRunId) throw new Error('Missing attempt budget')
    return snapshot
  }
  const clearReceipt = (tx: SqliteExecutor, attemptId: string) =>
    tx.run('UPDATE harness_attempt_owners SET pendingReceiptJson = NULL WHERE attemptId = ?', [attemptId])
  return {
    async create(rootRunId, limits) {
      const snapshot = createRunBudget(rootRunId, limits)
      await (await database()).run('INSERT INTO harness_run_budgets (rootRunId, snapshotJson) VALUES (?, ?)', [rootRunId, JSON.stringify(snapshot)])
    },
    async attach(rootRunId, runId) {
      await (await database()).transaction(async (tx) => {
        const budget = await read(tx, rootRunId)
        if (!budget || budget.rootRunId !== rootRunId || rootRunId === runId) throw new Error('Invalid child budget owner')
        if (await read(tx, runId)) throw new Error('Child already belongs to a budget')
        const members = await tx.getAll<{ runId: string }>('SELECT runId FROM harness_budget_members WHERE rootRunId = ?', [rootRunId])
        if (members.length >= 6) throw new Error('Root child budget limit exceeded')
        await tx.run('INSERT INTO harness_budget_members (runId, rootRunId) VALUES (?, ?)', [runId, rootRunId])
      })
    },
    async get(rootRunId) { return read(await database(), rootRunId, true) },
    reserve: (id, attempt, now) => admit(id, (tx, snapshot) =>
      registerAttempt(tx, snapshot, attempt, () => reserveRunAttempt(snapshot, attempt, now))),
    async reserveWithMainHold(runId, auxiliary, main, now) {
      if (auxiliary.runId !== runId) throw new Error('Auxiliary attempt belongs to another run')
      await admit(runId, (tx, snapshot) => registerAttempt(tx, snapshot, auxiliary,
        () => reserveRunAttemptWithMainHold(snapshot, auxiliary, main, now)))
    },
    async redeemMainHold(runId, auxiliaryAttemptId, main, now) {
      if (main.runId !== runId) throw new Error('Main attempt belongs to another run')
      await admit(runId, (tx, snapshot) => registerAttempt(tx, snapshot, main,
        () => redeemRunMainHold(snapshot, auxiliaryAttemptId, main, now)))
    },
    releaseMainHold: (runId, auxiliaryAttemptId) => mutate(runId, snapshot => releaseRunMainHold(snapshot, runId, auxiliaryAttemptId)),
    async settle(update) {
      const db = await database()
      const { attemptId } = update
      const rootRunId = await db.transaction(async (tx) => {
        const owner = await readAttemptOwner(tx, attemptId)
        // Non-Harness provider operations have no owner and keep their existing statistics path.
        if (!owner) return
        const snapshot = await readAttemptBudget(tx, owner.rootRunId)
        const baseline = owner.pendingReceiptJson === null ? snapshot : applyPendingReceipt(snapshot, attemptId, owner.pendingReceiptJson)
        const next = settleRunAttempt(baseline, update)
        if (update.settled && next !== baseline) {
          const { runId, sequence, settled, complete, usage } = next.attempts.find(item => item.attemptId === attemptId)!
          const { changes } = await tx.run('UPDATE harness_attempt_owners SET pendingReceiptJson = ? WHERE attemptId = ?',
            [JSON.stringify({ attemptId, runId, sequence, settled, complete, usage }), attemptId])
          if (changes !== 1) throw new Error('Budget receipt was not saved')
          return owner.rootRunId
        }
        if (next !== snapshot) await save(tx, next)
        if (owner.pendingReceiptJson !== null) await clearReceipt(tx, attemptId)
      })
      if (rootRunId === undefined) return
      // Commit the receipt separately so a snapshot write or commit failure cannot erase it.
      await db.transaction(async (tx) => {
        const owner = await readAttemptOwner(tx, attemptId)
        if (owner?.rootRunId !== rootRunId || owner.pendingReceiptJson === null) return
        const snapshot = await readAttemptBudget(tx, rootRunId)
        const next = applyPendingReceipt(snapshot, attemptId, owner.pendingReceiptJson)
        if (next !== snapshot) await save(tx, next)
        await clearReceipt(tx, attemptId)
      })
    },
    reserveTool: (rootRunId, operationId, now) => admit(rootRunId, (_tx, snapshot) => reserveRunTool(snapshot, operationId, now)),
    setActive: (rootRunId, active, now, runId = rootRunId) => mutate(rootRunId, (snapshot) => setRunBudgetActive(snapshot, active, now, runId)),
    async recoverActiveTime(isActiveRoot) {
      const db = await database()
      const recovered: string[] = []
      let after = ''
      // Read bounded pages and commit one root at a time. Include terminal/waiting
      // runs: their last status commit may have preceded a failed budget update.
      for (;;) {
        const rows = await db.getAll<{ rootRunId: string }>(
          `SELECT rootRunId FROM harness_run_budgets
           WHERE rootRunId > ? AND (json_extract(snapshotJson, '$.activeSince') IS NOT NULL
             OR json_array_length(snapshotJson, '$.mainRequestHolds') > 0)
           ORDER BY rootRunId LIMIT 32`, [after])
        if (!rows.length) break
        for (const { rootRunId } of rows) {
          after = rootRunId
          await db.transaction(async (tx) => {
            if (isActiveRoot(rootRunId)) return
            const snapshot = await read(tx, rootRunId)
            if (!snapshot || (snapshot.activeSince === undefined && !snapshot.mainRequestHolds?.length)) return
            // An unredeemed hold has no upstream effect. On restart, keep actual
            // attempts and let the recovered run reserve its next dispatch afresh.
            if (snapshot.activeSince === undefined) {
              if (isActiveRoot(rootRunId)) return
              await save(tx, { ...snapshot, mainRequestHolds: undefined })
              recovered.push(rootRunId)
              return
            }
            const children = await tx.getAll<{ runId: string }>(
              'SELECT runId FROM harness_budget_members WHERE rootRunId = ? LIMIT 7', [rootRunId])
            if (children.length > 6) throw new Error('Root child budget limit exceeded')
            let lastActivity = snapshot.activeSince
            for (const runId of [rootRunId, ...children.map((child) => child.runId)]) {
              const entry = await tx.getFirst<{ occurredAt: number }>(
                'SELECT occurredAt FROM assistant_run_journal WHERE runId = ? ORDER BY sequence DESC LIMIT 1', [runId])
              if (entry) {
                if (!Number.isSafeInteger(entry.occurredAt) || entry.occurredAt < 0) throw new Error('Invalid activity timestamp')
                lastActivity = Math.max(lastActivity, entry.occurredAt)
              }
            }
            if (isActiveRoot(rootRunId)) return
            // Wall time after the last durable activity is not evidence of work.
            // Keep actual attempts and tools, including unknown effects.
            await save(tx, { ...snapshot, activeMs: snapshot.activeMs + lastActivity - snapshot.activeSince,
              activeSince: undefined, activeRunIds: [], mainRequestHolds: undefined })
            recovered.push(rootRunId)
          })
        }
      }
      return recovered
    },
    async clear() {
      await (await database()).transaction(async (tx) => {
        await tx.run('DELETE FROM harness_attempt_owners')
        await tx.run('DELETE FROM harness_budget_members')
        await tx.run('DELETE FROM harness_run_budgets')
      })
    },
  }
}

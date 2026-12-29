import { expect, jest, test } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asAssistantRunId, asContextSnapshotId, asTaskId } from '@/core'
import {
  createContextSnapshotAssembler,
  createKnowledgeRagReplaySnapshot,
  createSqliteContextSnapshotRepository,
  createSqliteKnowledgeRagReplaySnapshotRepository,
  replayKnowledgeRagSnapshotOutput,
} from '@/modules/knowledge'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import type { Task, TaskJournalEntry } from '../contracts'
import { createTaskRuntime } from '../runtime'
import { createSqliteTaskPersistence } from './sqliteTaskStore'
import type { TaskEffectActivity, TaskEffectCursor } from '../application/taskEffect'

function fixture() {
  const { Database } = require('bun:sqlite')
  const directory = mkdtempSync(join(tmpdir(), 'islemind-task-effects-'))
  let native: any
  const open = () => { native = new Database(join(directory, 'effects.db')); native.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON') }
  open()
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
      try { const value = await work(executor); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    })
    tail = result.then(() => undefined, () => undefined)
    return result
  } }
  const provider = { get: async () => database }
  let persistence = createSqliteTaskPersistence(provider)
  let now = 1
  const runtime = (outcome: 'allowed' | 'requires-confirmation' = 'allowed') => createTaskRuntime({ persistence, ids: { next: () => `task-${now++}` }, clock: { now: () => now++ },
    policyEvaluator: { async evaluate() { return { outcome, reasonCode: 'fixture' } } } })
  return { database, runtime, get store() { return persistence }, get now() { return now },
    reopen() { native.close(); open(); persistence = createSqliteTaskPersistence(provider) },
    dispose() { native.close(); rmSync(directory, { recursive: true, force: true }) } }
}

function migrationFailureFixture(table: string, alwaysFail = false) {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  native.exec('PRAGMA foreign_keys=ON')
  const failure = new Error('SQLITE_BUSY: injected migration failure')
  let initializationCount = 0
  let migrationAttempts = 0
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) { const result = native.query(sql).run(...values); return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).get(...values) as Row | null },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).all(...values) as Row[] },
  }
  const transactionExecutor: SqliteExecutor = { ...executor, async exec(sql) {
    await executor.exec(sql)
    if (sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`)) {
      migrationAttempts++
      // Fail after real DDL so the retry must recover from a rolled-back migration.
      if (alwaysFail || migrationAttempts === 1) throw failure
    }
  } }
  // Match the production adapter's serialized operations on one connection.
  let tail = Promise.resolve()
  const enqueue = <Value,>(work: () => Promise<Value>) => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  const database: SqliteDatabase = {
    exec(sql) {
      if (sql.includes('CREATE TABLE IF NOT EXISTS platform_schema_migrations')) initializationCount++
      return enqueue(() => executor.exec(sql))
    },
    run: (sql, values) => enqueue(() => executor.run(sql, values)),
    getFirst: (sql, values) => enqueue(() => executor.getFirst(sql, values)),
    getAll: (sql, values) => enqueue(() => executor.getAll(sql, values)),
    transaction(work) { return enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const value = await work(transactionExecutor); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }) },
  }
  return { database, provider: { get: async () => database }, failure,
    get initializationCount() { return initializationCount }, get migrationAttempts() { return migrationAttempts },
    dispose() { native.close() } }
}

const runId = asAssistantRunId('effects-run')
const intent = (id = 'saf-1') => ({ id, kind: 'file' as const, action: 'copy' as const,
  sourceUri: 'content://provider/tree/root/document/source', targetParentUri: 'content://provider/tree/root', targetName: 'file.txt' })
const receipt = (id = 'saf-1') => ({ id, status: 'succeeded' as const, effect: 'applied' as const, bytesCopied: 12,
  targetUri: 'content://provider/tree/root/document/destination', completedSteps: ['created', 'copied'] as const })
async function create(f: ReturnType<typeof fixture>, id = 'task-1', run = runId) {
  const result = await f.runtime().create({ taskId: asTaskId(id), runId: run, toolId: 'android.files.apply_operations', idempotencyKey: id })
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

test('task initialization retries after rollback and concurrent callers create one task and journal entry', async () => {
  const f = migrationFailureFixture('assistant_tasks')
  try {
    const persistence = createSqliteTaskPersistence(f.provider)
    const runtime = createTaskRuntime({ persistence, ids: { next: () => 'task-recovery' }, clock: { now: () => 1 },
      policyEvaluator: { async evaluate() { return { outcome: 'allowed', reasonCode: 'fixture' } } } })
    const input = { taskId: asTaskId('task-recovery'), runId, toolId: 'fixture.tool', idempotencyKey: 'task-recovery' }
    const [failed, waiting] = await Promise.all([
      runtime.create(input), persistence.get(input.taskId).catch(error => error),
    ])
    expect(failed).toMatchObject({ ok: false, error: { code: 'persistence_failed', retryable: true } })
    expect(waiting).toBe(f.failure)
    expect(f.initializationCount).toBe(1)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assistant_tasks'")).toBeNull()
    expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ?', ['tasks'])).toEqual([])

    const recovered = await Promise.all([runtime.create(input), runtime.create(input)])
    expect(recovered).toEqual([
      expect.objectContaining({ ok: true, value: expect.objectContaining({ id: input.taskId }) }),
      expect.objectContaining({ ok: true, value: expect.objectContaining({ id: input.taskId }) }),
    ])
    expect(await persistence.get(input.taskId)).toMatchObject({ journalSequence: 1, status: 'queued' })
    expect(await persistence.list(input.taskId)).toHaveLength(1)
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM assistant_tasks')).toEqual({ count: 1 })
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM assistant_task_journal')).toEqual({ count: 1 })
    expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ? ORDER BY version', ['tasks'])).toEqual([{ version: 1 }, { version: 2 }])
    expect(f.initializationCount).toBe(2)
    expect(f.migrationAttempts).toBe(2)
  } finally { f.dispose() }
})

test('context snapshot initialization retries on the same repository and shares recovery with waiting reads', async () => {
  const f = migrationFailureFixture('knowledge_context_snapshots')
  try {
    const repository = createSqliteContextSnapshotRepository(f.provider)
    let sequence = 0
    const assembler = createContextSnapshotAssembler({ repository, clock: { now: () => 1 },
      ids: { next: () => `recovery-snapshot-${++sequence}` } })
    const input = { conversationId: 'chat-recovery', conversationMessageIds: ['message-recovery'], requestText: 'Retry context' }
    const missingId = asContextSnapshotId('missing-snapshot')
    const [failed, waiting] = await Promise.all([
      assembler.assemble(input), repository.get(missingId).catch(error => error),
    ])
    expect(failed).toMatchObject({ ok: false, error: { code: 'persistence_failed', retryable: true } })
    expect(waiting).toBe(f.failure)
    expect(f.initializationCount).toBe(1)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_context_snapshots'")).toBeNull()
    expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ?', ['knowledge'])).toEqual([])

    const [recovered, absent] = await Promise.all([assembler.assemble(input), repository.get(missingId)])
    expect(recovered).toMatchObject({ ok: true, value: { snapshot: { id: 'recovery-snapshot-2' } } })
    expect(absent).toBeUndefined()
    expect(await repository.get(asContextSnapshotId('recovery-snapshot-1'))).toBeUndefined()
    expect(await repository.get(asContextSnapshotId('recovery-snapshot-2'))).toMatchObject({
      conversationId: input.conversationId, snapshot: { id: 'recovery-snapshot-2', conversationMessageIds: input.conversationMessageIds },
    })
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM knowledge_context_snapshots')).toEqual({ count: 1 })
    expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ?', ['knowledge'])).toEqual([{ version: 1 }])
    expect(f.initializationCount).toBe(2)
    expect(f.migrationAttempts).toBe(2)
  } finally { f.dispose() }
})

test('RAG replay initialization retries after rollback and preserves the saved replay on the same repository', async () => {
  const f = migrationFailureFixture('knowledge_rag_replay_snapshots')
  try {
    const repository = createSqliteKnowledgeRagReplaySnapshotRepository(f.provider)
    const snapshot = createKnowledgeRagReplaySnapshot({
      createdAt: 10, query: 'recovery evidence', profile: 'offline', profileSource: 'settings',
      sourceCount: 1, citationCount: 1, confidence: 0.8, missingEvidence: false,
      ragTraceCount: 1, outputCharLimit: 4800, visibleOutput: '{"durable":true,"source":"恢复证据"}',
      warnings: [], fallbackReasons: ['local-statistical'], contextPrompt: 'Complete retained context.\n恢复证据',
      citations: [{ id: 'recovery-source', label: '[1]', type: 'knowledge', title: 'Retained source', excerpt: '恢复证据', score: 0.8 }],
    })
    if (!snapshot) throw new Error('Invalid RAG replay recovery fixture')
    const failed = await Promise.all([
      repository.save('recovery-task', snapshot).catch(error => error),
      repository.get('recovery-task').catch(error => error),
      repository.delete('missing-task').catch(error => error),
    ])
    expect(failed).toEqual([f.failure, f.failure, f.failure])
    expect(f.initializationCount).toBe(1)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_rag_replay_snapshots'")).toBeNull()
    expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ?', ['knowledge-rag-replay'])).toEqual([])

    const [, , absent] = await Promise.all([
      repository.save('recovery-task', snapshot), repository.save('recovery-task', snapshot), repository.get('missing-task'),
    ])
    expect(absent).toBeUndefined()
    const recovered = await repository.get('recovery-task')
    expect(recovered).toEqual(snapshot)
    if (!recovered) throw new Error('Recovered RAG replay snapshot is missing')
    expect(replayKnowledgeRagSnapshotOutput(recovered)).toBe(snapshot.visibleOutput)
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM knowledge_rag_replay_snapshots')).toEqual({ count: 1 })
    expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ?', ['knowledge-rag-replay'])).toEqual([{ version: 1 }])
    await repository.delete('recovery-task')
    expect(await repository.get('recovery-task')).toBeUndefined()
    expect(await f.database.getFirst('SELECT COUNT(*) AS count FROM knowledge_rag_replay_snapshots')).toEqual({ count: 0 })
    expect(f.initializationCount).toBe(2)
    expect(f.migrationAttempts).toBe(2)
  } finally { f.dispose() }
})

test.each([
  { scope: 'tasks', table: 'assistant_tasks', reader(provider: SqliteDatabaseProvider) {
    const persistence = createSqliteTaskPersistence(provider)
    return () => persistence.get(asTaskId('failed-task'))
  } },
  { scope: 'knowledge', table: 'knowledge_context_snapshots', reader(provider: SqliteDatabaseProvider) {
    const repository = createSqliteContextSnapshotRepository(provider)
    return () => repository.get(asContextSnapshotId('failed-snapshot'))
  } },
  { scope: 'knowledge-rag-replay', table: 'knowledge_rag_replay_snapshots', reader(provider: SqliteDatabaseProvider) {
    const repository = createSqliteKnowledgeRagReplaySnapshotRepository(provider)
    return () => repository.get('failed-task')
  } },
])('$scope initialization keeps propagating a persistent migration failure on every retry', async ({ scope, table, reader }) => {
  const f = migrationFailureFixture(table, true)
  try {
    const read = reader(f.provider)
    for (let attempt = 1; attempt <= 2; attempt++) {
      await expect(read()).rejects.toBe(f.failure)
      expect(f.initializationCount).toBe(attempt)
      expect(f.migrationAttempts).toBe(attempt)
      expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table])).toBeNull()
      expect(await f.database.getAll('SELECT version FROM platform_schema_migrations WHERE scope = ?', [scope])).toEqual([])
    }
  } finally { f.dispose() }
})

test('all 64 effects survive actual SQLite close/reopen with stable 20-item pages and run isolation', async () => {
  const f = fixture()
  try {
    const task = await create(f)
    const output = await f.runtime().execute(task.id, { async execute(_, { effects }) {
      for (let i = 0; i < 64; i++) { await effects.begin(intent(`saf-${i}`)); await effects.settle(receipt(`saf-${i}`)) }
      return {}
    } })
    expect(output.ok).toBe(true)
    await create(f, 'other-task', asAssistantRunId('other-run'))
    f.reopen()
    const all: TaskEffectActivity[] = []
    let before: TaskEffectCursor | undefined
    let pages = 0
    do {
      const page = await f.store.listEffects(runId, before)
      expect(page.entries.length).toBeLessThanOrEqual(20)
      all.push(...page.entries); before = page.before; pages++
    } while (before)
    expect(pages).toBe(4)
    expect(new Set(all.map(entry => entry.intent.id)).size).toBe(64)
    expect(all.every(entry => entry.taskId === task.id && entry.state === 'succeeded' && entry.receipt?.bytesCopied === 12)).toBe(true)
    expect(await f.runtime().getEffectSummary(task.id)).toContain('"applied":64')
    expect((await f.store.listEffects(asAssistantRunId('other-run'))).entries).toHaveLength(0)
  } finally { f.dispose() }
})

test('process loss between intent and receipt yields uncertain evidence, no automatic replay', async () => {
  const f = fixture()
  try {
    const task = await create(f)
    // Exact durable state at process death, before the native completion arrives.
    const running: Task = { ...task, status: 'running', startedAt: 2, journalSequence: 2 }
    await f.store.appendAndSave({ schema: 'islemind.task-journal-entry.v1', taskId: task.id, sequence: 2, occurredAt: 2, type: 'task.started' }, running)
    const entry: TaskJournalEntry = { schema: 'islemind.task-journal-entry.v1', taskId: task.id, sequence: 3,
      occurredAt: 3, type: 'task.effect-started', data: { intent: intent() } }
    await f.store.appendAndSave(entry, { ...running, journalSequence: 3 })
    f.reopen()
    const runtime = f.runtime()
    expect((await runtime.recoverInterruptedTasks()).ok).toBe(true)
    const page = await f.store.listEffects(runId)
    expect(page.entries[0]).toMatchObject({ state: 'uncertain', intent: intent() })
    expect(page.entries[0].receipt).toBeUndefined()
    expect(await runtime.getEffectSummary(task.id)).toContain('"missing":1')
    expect(await runtime.execute(task.id, { async execute() { throw new Error('must not run') } })).toMatchObject({ ok: false, error: { code: 'task_not_active' } })
  } finally { f.dispose() }
})

test('a second runtime skips live SQLite tasks during recovery and can cancel their executor', async () => {
  const f = fixture()
  try {
    const task = await create(f)
    const started = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<void>()
    const execution = f.runtime().execute(task.id, { async execute(_, { signal }) {
      started.resolve(signal)
      await release.promise
      return {}
    } })
    const signal = await started.promise
    const other = f.runtime()
    const recovered = await other.recoverInterruptedTasks()
    const cancelled = await other.cancel(task.id)
    release.resolve()
    const result = await execution

    expect(recovered).toEqual({ ok: true, value: [] })
    expect(cancelled).toMatchObject({ ok: true, value: { status: 'cancelled' } })
    expect(signal.aborted).toBe(true)
    expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    f.reopen()
    expect((await f.store.list(task.id)).map(entry => entry.type)).toEqual([
      'task.created', 'task.started', 'task.cancellation-requested', 'task.cancelled',
    ])
  } finally { f.dispose() }
})

test('late native receipt commits after cancellation and survives reopen without changing terminal state', async () => {
  const f = fixture()
  try {
    const task = await create(f); const runtime = f.runtime()
    let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve })
    let finish!: () => void; const release = new Promise<void>(resolve => { finish = resolve })
    const execution = runtime.execute(task.id, { async execute(_, { effects }) {
      await effects.begin(intent()); entered(); await release
      await effects.settle({ ...receipt(), status: 'cancelled', effect: 'partial' })
      return {}
    } })
    await started
    await runtime.cancel(task.id)
    const cancelled = await f.store.get(task.id)
    expect((await f.store.listEffects(runId)).entries[0].state).toBe('uncertain')
    finish(); await execution; f.reopen()
    expect(await f.store.get(task.id)).toMatchObject({ status: 'cancelled', completedAt: cancelled?.completedAt })
    expect((await f.store.listEffects(runId)).entries[0]).toMatchObject({ state: 'cancelled', receipt: { effect: 'partial', bytesCopied: 12 } })
    expect(await f.runtime().getEffectSummary(task.id)).toContain('"partial":1')
  } finally { f.dispose() }
})

test('SQLite receipt commit failure rolls back the task sequence and fences subsequent writes', async () => {
  const f = fixture()
  try {
    const task = await create(f)
    await f.database.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON assistant_task_journal
      WHEN NEW.type = 'task.effect-settled' BEGIN SELECT RAISE(ABORT, 'disk fault'); END;`)
    const result = await f.runtime().execute(task.id, { async execute(_, { effects }) {
      await effects.begin(intent()); await effects.settle(receipt())
      await effects.begin(intent('must-not-start'))
      return {}
    } })
    expect(result).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
    expect(await f.store.get(task.id)).toMatchObject({ journalSequence: 4, status: 'failed' })
    expect(await f.store.list(task.id)).toHaveLength(4)
    f.reopen(); await f.runtime().recoverInterruptedTasks()
    expect((await f.store.listEffects(runId)).entries[0].state).toBe('uncertain')
  } finally { f.dispose() }
})

test.each(['target_exists', 'private detail'])(
  'reopened task feedback describes only a known file conflict: %s', async reason => {
    const f = fixture()
    try {
      const task = await create(f)
      const result = await f.runtime().execute(task.id, { async execute(_, { effects }) {
        await effects.begin(intent())
        await effects.settle({ id: 'saf-1', status: 'skipped', effect: 'none', bytesCopied: 0, reason })
        return {}
      } })
      expect(result).toMatchObject({ ok: false, error: { code: 'executor_failed' } })
      f.reopen()
      const summary = await f.runtime().getEffectSummary(task.id)
      expect(summary).toContain('"skipped":1')
      expect(summary).not.toContain('private detail')
      if (reason === 'target_exists') expect(summary).toContain('destination already exists')
      else expect(summary).not.toContain('destination already exists')
    } finally { f.dispose() }
  },
)

test('an array-valued effect cannot settle a write or admit the next operation', async () => {
  const f = fixture()
  try {
    const task = await create(f)
    const rejected = jest.fn()
    const dispatchNext = jest.fn()
    const result = await f.runtime().execute(task.id, { async execute(_, { effects }) {
      await effects.begin(intent())
      // @ts-expect-error Simulate a malformed executor result and an attempt to continue after rejection.
      await effects.settle({ ...receipt(), effect: ['uncertain'] }).catch(rejected)
      await effects.begin(intent('next'))
      dispatchNext()
      await effects.settle(receipt('next'))
      return {}
    } })
    expect(result).toMatchObject({ ok: false, error: { code: 'executor_failed' } })
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ message: 'Invalid task effect receipt' }))
    expect(dispatchNext).not.toHaveBeenCalled()
    f.reopen()
    expect((await f.store.list(task.id)).map(entry => entry.type)).toEqual([
      'task.created', 'task.started', 'task.effect-started', 'task.failed',
    ])
    expect((await f.store.listEffects(runId)).entries).toMatchObject([{ state: 'uncertain' }])
    expect(await f.runtime().getEffectSummary(task.id)).toContain('"missing":1')
  } finally { f.dispose() }
})

test.each([
  { field: 'action', type: 'task.effect-started', data: { intent: { ...intent(), action: ['copy'] } } },
  { field: 'status', type: 'task.effect-settled', data: { receipt: { ...receipt(), status: ['succeeded'] } } },
  { field: 'effect', type: 'task.effect-settled', data: { receipt: { ...receipt(), effect: ['applied'] } } },
])('an array-valued $field in the journal fails both effect reads after reopen', async ({ type, data }) => {
  const f = fixture()
  try {
    const task = await create(f)
    const result = await f.runtime().execute(task.id, { async execute(_, { effects }) {
      await effects.begin(intent()); await effects.settle(receipt()); return {}
    } })
    expect(result.ok).toBe(true)
    await f.database.run('UPDATE assistant_task_journal SET dataJson = ? WHERE type = ?', [JSON.stringify(data), type])
    f.reopen()
    await expect(f.store.listEffects(runId)).rejects.toThrow('Invalid task effect record')
    await expect(f.runtime().getEffectSummary(task.id)).rejects.toThrow('Invalid task effect record')
  } finally { f.dispose() }
})

test('malformed or duplicated receipts fail the read rather than projecting success', async () => {
  const f = fixture()
  try {
    const task = await create(f)
    await f.runtime().execute(task.id, { async execute(_, { effects }) { await effects.begin(intent()); await effects.settle(receipt()); return {} } })
    await f.database.run("UPDATE assistant_task_journal SET dataJson = ? WHERE type = 'task.effect-settled'", [JSON.stringify({ receipt: { ...receipt(), effect: 'partial' } })])
    await expect(f.store.listEffects(runId)).rejects.toThrow()
    await f.database.run("UPDATE assistant_task_journal SET dataJson = ? WHERE type = 'task.effect-settled'", [JSON.stringify({ receipt: receipt() })])
    await f.database.run("INSERT INTO assistant_task_journal SELECT taskId, 6, type, occurredAt, dataJson, schema FROM assistant_task_journal WHERE type = 'task.effect-settled'")
    await expect(f.store.listEffects(runId)).rejects.toThrow('Ambiguous')
  } finally { f.dispose() }
})

test('restart expires admitted tasks that never started; a pre-restart confirmation cannot execute later', async () => {
  const f = fixture()
  try {
    const before = f.runtime('requires-confirmation')
    const created = await before.create({ taskId: asTaskId('confirmed-task'), runId, toolId: 'android.files.apply_operations', idempotencyKey: 'confirmed-task' })
    if (!created.ok) throw new Error(created.error.message)
    expect(created.value.status).toBe('awaiting-confirmation')
    const confirmed = await before.confirm(created.value.id, { confirmationId: 'user-approval' })
    expect(confirmed).toMatchObject({ ok: true, value: { status: 'queued' } })
    const pendingConfirmation = await create(f, 'pending-confirmation-task')
    await f.store.save({ ...pendingConfirmation, status: 'awaiting-confirmation' })
    // Process death after confirmation and before dispatch; the new process starts later.
    f.reopen()
    const processStartedAt = f.now
    const current = await create(f, 'current-process-task')
    const runtime = f.runtime()
    const recovered = await runtime.recoverInterruptedTasks({ staleQueuedBefore: processStartedAt })
    expect(recovered.ok).toBe(true)
    expect(await f.store.get(created.value.id)).toMatchObject({ status: 'expired', confirmationConfirmedAt: expect.any(Number) })
    expect(await f.store.get(pendingConfirmation.id)).toMatchObject({ status: 'expired' })
    expect((await f.store.list(created.value.id)).at(-1)).toMatchObject({ type: 'task.expired', data: { reason: 'not_started_before_restart' } })
    const execute = jest.fn(async () => ({}))
    expect(await runtime.execute(created.value.id, { execute })).toMatchObject({ ok: false, error: { code: 'task_not_active' } })
    expect(execute).not.toHaveBeenCalled()
    // A task admitted by the current process is not treated as stale.
    expect(await f.store.get(current.id)).toMatchObject({ status: 'queued' })
    expect(await runtime.execute(current.id, { execute })).toMatchObject({ ok: true, value: { status: 'succeeded' } })
    // Without an explicit process boundary, recovery keeps queued tasks untouched.
    const other = await create(f, 'unbounded-task')
    await runtime.recoverInterruptedTasks()
    expect(await f.store.get(other.id)).toMatchObject({ status: 'queued' })
  } finally { f.dispose() }
})

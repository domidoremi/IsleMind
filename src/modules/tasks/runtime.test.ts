import { asTaskId } from '@/core'
import type { Task, TaskJournalEntry, TaskPersistence } from './contracts'
import { createTaskRuntime } from './runtime'
import type { TaskEffectRecorder } from './contracts'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

async function fixture(outcome: 'allowed' | 'requires-confirmation' = 'allowed') {
  const records = new Map<string, Task>()
  const journal: TaskJournalEntry[] = []
  const hooks: { read?: () => Promise<void>; write?: (entry: TaskJournalEntry) => Promise<void> } = {}
  const persistence: TaskPersistence = {
    async get(id) { const task = records.get(id); await hooks.read?.(); return task },
    async findByIdempotencyKey(key) { return [...records.values()].find(task => task.idempotencyKey === key) },
    async listRecoverable() { return [...records.values()].filter(task => ['running', 'queued', 'awaiting-confirmation'].includes(task.status)) },
    async save(task) { records.set(task.id, task) },
    async append(entry) { journal.push(entry) },
    async list(id) { return journal.filter(entry => entry.taskId === id) },
    async appendAndSave(entry, task) {
      await hooks.write?.(entry)
      if (entry.sequence !== (records.get(task.id)?.journalSequence ?? 0) + 1) throw new Error('sequence conflict')
      journal.push(entry); records.set(task.id, task)
    },
  }
  let now = 1
  const createRuntime = () => createTaskRuntime({ persistence, ids: { next: () => 'task' }, clock: { now: () => ++now },
    policyEvaluator: { async evaluate() { return { outcome, reasonCode: 'test' } } } })
  const runtime = createRuntime()
  const id = asTaskId('task')
  expect((await runtime.create({ taskId: id, toolId: 'read_file', idempotencyKey: 'read-1' })).ok).toBe(true)
  return { runtime, createRuntime, id, records, journal, hooks }
}

test('cancel durably terminalizes a live task without freeing an uncooperative executor slot', async () => {
  const f = await fixture()
  const started = deferred(); const finish = deferred()
  let signal!: AbortSignal
  const execute = jest.fn(async (_task, options) => { signal = options.signal; started.resolve(); await finish.promise; return { summary: 'late success' } })
  const execution = f.runtime.execute(f.id, { execute })
  await started.promise
  const cancelled = await f.runtime.cancel(f.id)
  expect(signal.aborted).toBe(true)
  expect(cancelled).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(f.records.get(f.id)?.status).toBe('cancelled')
  expect(await f.runtime.execute(f.id, { execute })).toMatchObject({ ok: false, error: { code: 'task_already_active' } })
  finish.resolve()
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.journal.filter(entry => entry.type === 'task.cancelled')).toHaveLength(1)
  expect(f.journal.some(entry => entry.type === 'task.succeeded')).toBe(false)
})

test('repeated cancellation awaits the same durable barrier, not an optimistic in-memory flag', async () => {
  const f = await fixture()
  const started = deferred(); const finish = deferred(); const writing = deferred(); const disk = deferred()
  f.hooks.write = async entry => { if (entry.type === 'task.cancellation-requested') { writing.resolve(); await disk.promise } }
  const execution = f.runtime.execute(f.id, { async execute() { started.resolve(); await finish.promise; return {} } })
  await started.promise
  let acknowledged = 0
  const first = f.runtime.cancel(f.id).then(result => { acknowledged++; return result })
  await writing.promise
  const second = f.runtime.cancel(f.id).then(result => { acknowledged++; return result })
  await Promise.resolve(); await Promise.resolve()
  expect(acknowledged).toBe(0)
  disk.resolve()
  expect((await first).ok && (await second).ok).toBe(true)
  expect(f.journal.filter(entry => entry.type === 'task.cancellation-requested')).toHaveLength(1)
  finish.resolve(); await execution
})

test.each(['task.cancellation-requested', 'task.cancelled'] as const)('failed %s persistence is not acknowledged and can be retried', async type => {
  const f = await fixture()
  const started = deferred(); const finish = deferred()
  const execution = f.runtime.execute(f.id, { async execute() { started.resolve(); await finish.promise; return {} } })
  await started.promise
  let failed = false
  f.hooks.write = async entry => { if (entry.type === type && !failed) { failed = true; throw new Error('disk full') } }
  expect(await f.runtime.cancel(f.id)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
  expect(await f.runtime.cancel(f.id)).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  finish.resolve(); await execution
  expect(f.journal.filter(entry => entry.type === 'task.cancelled')).toHaveLength(1)
})

test('cancellation during artifact persistence prevents later artifacts and success', async () => {
  const f = await fixture()
  const writing = deferred(); const disk = deferred()
  f.hooks.write = async entry => { if (entry.type === 'task.artifact-recorded') { writing.resolve(); await disk.promise } }
  const execution = f.runtime.execute(f.id, { async execute() { return { artifacts: [
    { id: 'one', label: 'one', createdAt: 1 }, { id: 'two', label: 'two', createdAt: 1 },
  ] } } })
  await writing.promise
  const cancelled = f.runtime.cancel(f.id)
  disk.resolve()
  expect(await cancelled).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.records.get(f.id)?.artifacts.map(item => item.id)).toEqual(['one'])
  expect(f.journal.some(entry => entry.type === 'task.succeeded')).toBe(false)
})

test('reserves admission across the initial read and delivers cancellation before dispatch', async () => {
  const f = await fixture()
  const disk = deferred()
  f.hooks.read = () => disk.promise
  const execute = jest.fn(async () => ({}))
  const first = f.runtime.execute(f.id, { execute })
  expect(await f.runtime.execute(f.id, { execute })).toMatchObject({ ok: false, error: { code: 'task_already_active' } })
  const cancelled = f.runtime.cancel(f.id)
  disk.resolve()
  expect(await cancelled).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await first).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(execute).not.toHaveBeenCalled()
})

test('reports a cancellation that wins while execute is waiting on its initial read', async () => {
  const f = await fixture()
  const disk = deferred()
  f.hooks.read = () => disk.promise
  const execute = jest.fn(async () => ({}))
  const cancellation = f.runtime.cancel(f.id)
  const execution = f.runtime.execute(f.id, { execute })
  disk.resolve()

  expect(await cancellation).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.records.get(f.id)?.status).toBe('cancelled')
  expect(execute).not.toHaveBeenCalled()
})

test.each(['read', 'write'] as const)('a pending queued cancellation prevents dispatch during its %s', async phase => {
  const f = await fixture()
  const paused = deferred(); const disk = deferred()
  if (phase === 'read') f.hooks.read = () => { paused.resolve(); return disk.promise }
  else f.hooks.write = async entry => {
    if (entry.type === 'task.cancellation-requested') { paused.resolve(); await disk.promise }
  }
  const first = f.runtime.cancel(f.id)
  await paused.promise
  f.hooks.read = undefined
  const execute = jest.fn(async () => ({}))
  const execution = f.runtime.execute(f.id, { execute })
  const second = f.runtime.cancel(f.id)
  expect(await f.runtime.recoverInterruptedTasks({ staleQueuedBefore: 100 })).toEqual({ ok: true, value: [] })
  disk.resolve()

  expect(await first).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await second).toEqual(await first)
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(execute).not.toHaveBeenCalled()
  expect(f.journal.map(entry => entry.type)).toEqual(['task.created', 'task.cancellation-requested', 'task.cancelled'])
})

test('pending cancellation takes precedence over confirmation and expiration of the same task', async () => {
  const f = await fixture('requires-confirmation')
  const paused = deferred(); const disk = deferred()
  f.hooks.read = () => { paused.resolve(); return disk.promise }
  const cancellation = f.runtime.cancel(f.id)
  await paused.promise
  f.hooks.read = undefined
  const confirmation = f.runtime.confirm(f.id, { confirmationId: 'user-approval' })
  const expiration = f.runtime.expire(f.id)
  disk.resolve()

  expect(await cancellation).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await confirmation).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(await expiration).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.journal.map(entry => entry.type)).toEqual(['task.created', 'task.cancellation-requested', 'task.cancelled'])
})

test.each([
  { method: 'confirm', policy: 'requires-confirmation' },
  { method: 'expire', policy: 'requires-confirmation' },
  { method: 'expire', policy: 'allowed' },
] as const)('$method retries an incomplete durable cancellation for a $policy task', async ({ method, policy }) => {
  const f = await fixture(policy)
  f.hooks.write = async entry => { if (entry.type === 'task.cancelled') throw new Error('disk full') }
  expect(await f.runtime.cancel(f.id)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
  const { confirm, expire } = f.createRuntime()
  const transition = () => method === 'confirm' ? confirm(f.id, { confirmationId: 'user-approval' }) : expire(f.id)
  expect(await transition()).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
  expect(f.journal.map(entry => entry.type)).toEqual(['task.created', 'task.cancellation-requested'])

  f.hooks.write = undefined
  expect(await transition()).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.records.get(f.id)?.status).toBe('cancelled')
  expect(f.journal.map(entry => entry.type)).toEqual(['task.created', 'task.cancellation-requested', 'task.cancelled'])
})

test('runtimes sharing a store wait for queued cancellation while an unrelated store can dispatch the same ID', async () => {
  const f = await fixture()
  const other = f.createRuntime()
  const paused = deferred(); const disk = deferred()
  f.hooks.read = () => { paused.resolve(); return disk.promise }
  const cancellation = f.runtime.cancel(f.id)
  await paused.promise
  f.hooks.read = undefined
  const execute = jest.fn(async () => ({}))
  const execution = other.execute(f.id, { execute })
  const repeated = other.cancel(f.id)
  const independent = await fixture()
  const separateExecution = independent.runtime.execute(independent.id, { async execute() { return {} } })
  disk.resolve()

  expect(await cancellation).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await repeated).toEqual(await cancellation)
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(execute).not.toHaveBeenCalled()
  expect(f.journal.map(entry => entry.type)).toEqual(['task.created', 'task.cancellation-requested', 'task.cancelled'])
  expect(await separateExecution).toMatchObject({ ok: true, value: { status: 'succeeded' } })
})

test('another runtime can stop a task during admission before the executor starts', async () => {
  const f = await fixture()
  const disk = deferred()
  f.hooks.read = () => disk.promise
  const execute = jest.fn(async () => ({}))
  const execution = f.runtime.execute(f.id, { execute })
  const cancellation = f.createRuntime().cancel(f.id)
  disk.resolve()

  expect(await cancellation).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(execute).not.toHaveBeenCalled()
})

test('a failed queued cancellation blocks concurrent dispatch and releases its slot for a retry', async () => {
  const f = await fixture()
  const execute = jest.fn(async () => ({}))
  f.hooks.write = async entry => { if (entry.type === 'task.cancellation-requested') throw new Error('disk full') }
  const cancellation = f.runtime.cancel(f.id)
  const execution = f.runtime.execute(f.id, { execute })
  expect(await cancellation).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
  expect(await execution).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
  expect(execute).not.toHaveBeenCalled()
  f.hooks.write = undefined
  expect(await f.runtime.cancel(f.id)).toMatchObject({ ok: true, value: { status: 'cancelled' } })
})

test('a success already admitted for persistence wins a late cancellation without contradictory terminal events', async () => {
  const f = await fixture()
  const writing = deferred(); const disk = deferred()
  f.hooks.write = async entry => { if (entry.type === 'task.succeeded') { writing.resolve(); await disk.promise } }
  const execution = f.runtime.execute(f.id, { async execute() { return {} } })
  await writing.promise
  const lateCancel = f.runtime.cancel(f.id)
  disk.resolve()
  expect(await execution).toMatchObject({ ok: true, value: { status: 'succeeded' } })
  expect(await lateCancel).toMatchObject({ ok: true, value: { status: 'succeeded' } })
  expect(f.journal.some(entry => entry.type === 'task.cancelled')).toBe(false)
})

test('an older durable cancellation marker cannot be dispatched before startup recovery', async () => {
  const f = await fixture()
  f.records.set(f.id, { ...f.records.get(f.id)!, cancellationRequestedAt: 12 })
  const execute = jest.fn(async () => ({}))
  expect(await f.runtime.execute(f.id, { execute })).toMatchObject({ ok: true, value: { status: 'cancelled' } })
  expect(execute).not.toHaveBeenCalled()
})

const intent = (id = 'saf-1') => ({ id, kind: 'file' as const, action: 'copy' as const,
  sourceUri: 'content://files/tree/root/document/source', targetParentUri: 'content://files/tree/root', targetName: 'copy.txt' })
const receipt = (id = 'saf-1') => ({ id, status: 'succeeded' as const, effect: 'applied' as const, bytesCopied: 10 })

test.each(['task.effect-started', 'task.effect-settled'] as const)('%s commit failure fences later I/O and cannot be swallowed as success or cancellation', async type => {
  const f = await fixture(); const dispatch = jest.fn()
  f.hooks.write = async entry => { if (entry.type === type) throw new Error('disk full') }
  const result = await f.runtime.execute(f.id, { async execute(_, { effects, signal }) {
    try { await effects.begin(intent()); dispatch(); await effects.settle(receipt()) } catch { /* Deliberately bad executor. */ }
    expect(signal.aborted).toBe(true)
    await expect(effects.begin(intent('saf-2'))).rejects.toThrow()
    return { summary: 'must not be reported as success' }
  } })
  expect(result).toMatchObject({ ok: false, error: { code: 'persistence_failed', retryable: false } })
  expect(dispatch).toHaveBeenCalledTimes(type === 'task.effect-started' ? 0 : 1)
  expect(f.records.get(f.id)?.status).toBe('failed')
  expect(f.journal.some(entry => ['task.succeeded', 'task.cancelled'].includes(entry.type))).toBe(false)
  expect((await f.runtime.recoverInterruptedTasks()).ok).toBe(true)
  expect(await f.runtime.execute(f.id, { execute: dispatch })).toMatchObject({ ok: false, error: { code: 'task_not_active' } })
})

test('drains unawaited writes, rejects missing receipts, and revokes old callbacks', async () => {
  const f = await fixture(); const writing = deferred(); const commit = deferred()
  let effects!: TaskEffectRecorder
  f.hooks.write = async entry => { if (entry.type === 'task.effect-started') { writing.resolve(); await commit.promise } }
  let completed = false
  const result = f.runtime.execute(f.id, { async execute(_, options) {
    effects = options.effects
    void effects.begin(intent())
    return {}
  } }).then(value => { completed = true; return value })
  await writing.promise
  expect(completed).toBe(false)
  commit.resolve()
  expect(await result).toMatchObject({ ok: false, error: { code: 'executor_failed' } })
  const count = f.journal.length
  await expect(effects.settle(receipt())).rejects.toThrow('closed')
  expect(f.journal).toHaveLength(count)
})

test.each(['applied', 'partial', 'uncertain'] as const)('owned %s receipt may settle after durable cancellation without resurrection', async effect => {
  const f = await fixture(); const started = deferred(); const finish = deferred()
  const execution = f.runtime.execute(f.id, { async execute(_, { effects }) {
    await effects.begin(intent()); started.resolve(); await finish.promise
    await effects.settle({ ...receipt(), status: effect === 'applied' ? 'succeeded' : 'cancelled', effect })
    return {}
  } })
  await started.promise
  await f.runtime.cancel(f.id)
  const cancelled = f.records.get(f.id)!
  finish.resolve()
  expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
  expect(f.records.get(f.id)).toMatchObject({ status: 'cancelled', completedAt: cancelled.completedAt })
  expect(f.journal.at(-1)).toMatchObject({ type: 'task.effect-settled', data: { receipt: { effect } } })
})

test.each(['duplicate', 'concurrent', 'unknown', 'invalid', 'failed-receipt'] as const)('effect protocol violation %s cannot be hidden by an executor', async scenario => {
  const f = await fixture()
  const result = await f.runtime.execute(f.id, { async execute(_, { effects }) {
    if (scenario === 'invalid') {
      await expect(effects.begin({ ...intent(), sourceUri: 'file:///private' })).rejects.toThrow()
    } else if (scenario === 'unknown') {
      await expect(effects.settle(receipt())).rejects.toThrow()
    } else {
      const first = effects.begin(intent())
      const second = scenario === 'concurrent' ? effects.begin(intent('saf-2')).catch(() => undefined) : undefined
      await first; await second
      await effects.settle({ ...receipt(), ...(scenario === 'failed-receipt' ? { status: 'failed' as const } : {}) })
      if (scenario === 'duplicate') await expect(effects.begin(intent())).rejects.toThrow()
    }
    return {}
  } })
  expect(result).toMatchObject({ ok: false, error: { code: 'executor_failed' } })
  expect(f.records.get(f.id)?.status).toBe('failed')
})

test('64 effects are allowed, the 65th is not dispatched', async () => {
  const f = await fixture()
  const result = await f.runtime.execute(f.id, { async execute(_, { effects }) {
    for (let i = 0; i < 64; i++) { await effects.begin(intent(`saf-${i}`)); await effects.settle(receipt(`saf-${i}`)) }
    await expect(effects.begin(intent('saf-64'))).rejects.toThrow()
    return {}
  } })
  expect(result.ok).toBe(false)
  expect(f.journal.filter(entry => entry.type === 'task.effect-settled')).toHaveLength(64)
})

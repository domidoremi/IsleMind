import { DatabaseSync } from 'node:sqlite'
import { renderHook } from '@testing-library/react-native'
import { AppState, type AppStateStatus } from 'react-native'
import { asAssistantRunId, asContextSnapshotId } from '@/core'
import { useAgentTaskScheduling } from '@/hooks/useAgentTaskScheduling'
import { RUN_JOURNAL_ENTRY_SCHEMA, type AssistantRun, type AssistantRunProjection, type RunJournalEventType } from '@/modules/assistant-runtime'
import { createPortableDataResetRuntime, PortableUsagePreservationError } from '@/modules/data-management'
import { AgentTaskExecutionPlanConflictError, AgentTaskExecutionPlanRetiredError, createExecutionResources,
  createSqliteAgentTaskExecutionPlanRepository, createSqliteAgentTaskScheduleStore, type AgentTaskExecutionPlanInput } from '@/modules/tasks'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import type { AgentTaskRuntime } from './agentTaskRuntime'
import { reportAgentTaskScheduleFailure } from './agentTaskScheduleFeedback'
import { getAgentTaskScheduleImportRetry } from './agentTaskScheduleImportRecovery'
import * as scheduling from './agentTaskScheduling'
import { createAssistantExecutionHost } from './assistantExecutionHost'

// The composition uses its injected public launcher. These tests execute real
// plan/claim SQLite owners and driver, not a model, native host or user data.
jest.mock('./agentTaskRuntime', () => ({ agentTaskRuntime: {} }))
jest.mock('./assistantExecutionHostRuntime', () => ({ assistantExecutionHost: { prepareUserResume: jest.fn() } }))
jest.mock('./agentTaskScheduleFeedback', () => ({ reportAgentTaskScheduleFailure: jest.fn() }))
jest.mock('./portableDataPayload', () => ({ portableDataPayloadRuntime: {} }))
jest.mock('@/platform/native/expoPortableDataTransfer', () => ({ createExpoPortableDataTransferPort: () => ({}) }))

const firstDueAt = Date.UTC(2027, 0, 30, 12, 15)
const plan: AgentTaskExecutionPlanInput = {
  id: 'plan-a', agentId: 'agent-a', agentRevision: 3, conversationId: 'conversation-a',
  text: 'Synthetic scheduled task', firstDueAt, repeat: 'once', timeZone: 'UTC',
  analysisOnly: true, enabled: true,
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve))
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}

function run(id: string, status: AssistantRun['status']): AssistantRun {
  return { id: asAssistantRunId(id), kind: 'chat', conversationId: plan.conversationId,
    providerId: 'synthetic-provider', model: 'synthetic-model', contextSnapshotId: asContextSnapshotId('synthetic-context'),
    createdAt: firstDueAt, journalSequence: 1, status, engineVersion: 'islemind.harness.v1',
    // The event bridge only checks presence. Definition validation belongs to
    // the public launcher and is not exercised by this injected substitute.
    agentDefinition: { id: plan.agentId, revision: plan.agentRevision } as AssistantRun['agentDefinition'] }
}

function fixture(prepareManualStart?: () => void) {
  const native = new DatabaseSync(':memory:')
  let latestReadGate: { entered: () => void; promise: Promise<void> } | undefined
  const parameters = (values: readonly SqliteValue[]) => values.map(value => typeof value === 'boolean' ? Number(value) : value)
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const result = native.prepare(sql).run(...parameters(values))
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return (native.prepare(sql).get(...parameters(values)) ?? null) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      if (sql.includes('WITH requested') && latestReadGate) {
        latestReadGate.entered()
        await latestReadGate.promise
      }
      return native.prepare(sql).all(...parameters(values)) as unknown as readonly Row[]
    },
  }
  let tail: Promise<unknown> = Promise.resolve()
  function enqueue<Value>(work: () => Promise<Value>): Promise<Value> {
    const result = tail.then(work)
    tail = result.catch(() => undefined)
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
  const provider = { get: jest.fn(async () => database) }
  const runs = new Map<string, AssistantRun>()
  const listRunControlStates = jest.fn<ReturnType<AgentTaskRuntime['listRunControlStates']>, Parameters<AgentTaskRuntime['listRunControlStates']>>(
    async ids => ids.flatMap(id => runs.get(id) ?? []))
  const listeners = new Set<AssistantRunProjection>()
  const get = jest.fn<ReturnType<AgentTaskRuntime['get']>, Parameters<AgentTaskRuntime['get']>>(async id => runs.get(id))
  const start = jest.fn<ReturnType<AgentTaskRuntime['start']>, Parameters<AgentTaskRuntime['start']>>(async (_input, scheduled) => {
    if (!scheduled) throw new Error('Scheduled public binding was not supplied')
    await scheduled.assertCurrent()
    const accepted = run(scheduled.runId, 'running')
    runs.set(accepted.id, accepted)
    return accepted
  })
  const subscribe = jest.fn<ReturnType<AgentTaskRuntime['subscribe']>, Parameters<AgentTaskRuntime['subscribe']>>(listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  const onError = jest.fn()
  const timers: { callback: () => void; delayMs: number; cancelled: boolean }[] = []
  const time = { now: firstDueAt - 60_000 }
  let sequence = 0
  const create = () => scheduling.createAgentTaskScheduling({ provider, tasks: { get, start, subscribe, listRunControlStates }, prepareManualStart,
    getImportRetry: getAgentTaskScheduleImportRetry,
    clock: { now: () => time.now }, ids: { next: prefix => `${prefix}-${++sequence}` }, leaseMs: 100, onError,
    setTimer(callback, delayMs) {
      const timer = { callback, delayMs, cancelled: false }
      timers.push(timer)
      return { cancel() { timer.cancelled = true } }
    },
  })
  const owners: ReturnType<typeof create>[] = []
  function owner() { const value = create(); owners.push(value); return value }
  const runtime = owner()
  async function emit(value: AssistantRun, type: RunJournalEventType) {
    runs.set(value.id, value)
    for (const listener of listeners) await listener({ run: value, journalEntry: {
      schema: RUN_JOURNAL_ENTRY_SCHEMA, runId: value.id, sequence: value.journalSequence,
      occurredAt: time.now, type,
    } })
    await flush()
  }
  return {
    native, database, provider, runtime, owner, get, start, subscribe, listRunControlStates, listeners, onError, timers, time, runs, emit,
    holdLatestRead: (gate: typeof latestReadGate) => { latestReadGate = gate },
    rows: () => database.getAll<{ id: string; runId: string; state: string; reason: string | null }>(
      'SELECT id, runId, state, reason FROM agent_task_schedule_claims ORDER BY dueAt, id'),
    async wake() {
      const timer = timers.findLast(value => !value.cancelled)
      if (!timer) throw new Error('Expected one application scheduling deadline')
      time.now += timer.delayMs
      timer.callback()
      await flush()
    },
    async close() {
      for (const value of owners) value.stop()
      await flush()
      await tail
      native.close()
    },
  }
}

test('removal publishes a lost commit receipt without recreating intent or starting the driver', async () => {
  const f = fixture(), failure = new Error('Synthetic lost removal commit receipt'), changed = jest.fn()
  try {
    const { enabled: _enabled, ...input } = plan
    const saved = await f.runtime.create(input)
    const unsubscribe = f.runtime.subscribe(changed)
    const committed: SqliteDatabase = { ...f.database, async transaction(work) {
      await f.database.transaction(work)
      throw failure
    } }
    f.provider.get.mockResolvedValueOnce(committed)
    await expect(f.runtime.remove(saved.id, saved.revision)).rejects.toBe(failure)
    await flush()
    unsubscribe()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(await f.runtime.list({ conversationId: plan.conversationId })).toEqual([])
    await expect(f.runtime.findCreated(input)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    await expect(f.runtime.create(input)).rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    expect(f.start).not.toHaveBeenCalled()
    expect(f.timers).toEqual([])
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test.each(['once', 'daily', 'weekly'] as const)('a lost %s creation reply remains removed until an explicit fresh identity is submitted', async repeat => {
  const f = fixture(), failure = new Error('Synthetic lost creation commit reply')
  try {
    const { enabled: _enabled, ...input } = { ...plan, repeat }
    await f.runtime.list({ conversationId: plan.conversationId })
    const committed: SqliteDatabase = { ...f.database, async transaction(work) {
      await f.database.transaction(work)
      throw failure
    } }
    f.provider.get.mockResolvedValueOnce(committed)
    await expect(f.runtime.create(input)).rejects.toBe(failure)
    const [saved] = await f.runtime.list({ conversationId: plan.conversationId })
    expect(saved).toMatchObject(input)
    await f.runtime.remove(saved.id, saved.revision)
    const anotherOwner = f.owner()
    await expect(anotherOwner.findCreated(input)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    await expect(anotherOwner.create(input)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    expect(await anotherOwner.list({ conversationId: plan.conversationId })).toEqual([])
    const fresh = { ...input, id: anotherOwner.newPlanId() }
    expect(fresh.id).not.toBe(input.id)
    await expect(anotherOwner.create(fresh)).resolves.toMatchObject({ ...fresh, revision: 1, nextDueAt: input.firstDueAt })
    expect(await anotherOwner.list({ conversationId: plan.conversationId })).toHaveLength(1)
    await expect(f.runtime.findCreated(input)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    expect(f.start).not.toHaveBeenCalled(); expect(f.timers).toEqual([])
  } finally { await f.close() }
})

test('reset drains a same-turn plan removal and rejects new removals until tombstones are cleared', async () => {
  const f = fixture(), entered = deferred(), release = deferred(), pending: Promise<unknown>[] = []
  try {
    const { enabled: _enabled, ...input } = plan
    const saved = await f.runtime.create(input)
    f.provider.get.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return f.database })
    const removing = f.runtime.remove(saved.id, saved.revision)
    pending.push(removing)
    await entered.promise
    let clearing = false
    const reset = f.runtime.withSuspended(async () => { clearing = true; await f.runtime.clearData() })
    pending.push(reset)
    await flush()
    expect(clearing).toBe(false)
    await expect(f.runtime.remove(saved.id, saved.revision)).rejects.toThrow('agent_task_schedule_mutation_suspended')
    release.resolve()
    await removing
    await reset
    expect(clearing).toBe(true)
    expect(await f.runtime.list({ conversationId: plan.conversationId })).toEqual([])
    expect(await f.runtime.create(input)).toMatchObject({ id: saved.id, revision: 1 })
    expect(f.start).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
  } finally { release.resolve(); await Promise.allSettled(pending); await f.close() }
})

test('creates no database work before startup and never launches or arms a timer while backgrounded', async () => {
  const f = fixture()
  try {
    expect(f.provider.get).not.toHaveBeenCalled()
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(false)
    f.time.now = firstDueAt
    await f.runtime.refresh()
    expect(f.start).not.toHaveBeenCalled()
    expect(f.timers).toHaveLength(0)
    await f.runtime.setForeground(true)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.start.mock.calls[0][0]).toEqual({ conversationId: plan.conversationId, agentId: plan.agentId, text: plan.text })
    expect(f.start.mock.calls[0][1]).toMatchObject({ agentRevision: 3, analysisOnly: true })
    expect(f.start.mock.calls[0][0]).not.toHaveProperty('background')
  } finally { await f.close() }
})

test.each([1, 2])('returns the whole due batch immediately after %i background interruptions during first preparation', async interruptions => {
  const f = fixture()
  try {
    for (const repeat of ['once', 'daily', 'weekly'] as const) {
      await f.runtime.plans.save({ ...plan, id: 'plan-' + repeat, repeat }, undefined, { now: f.time.now })
    }
    f.time.now = firstDueAt
    for (let i = 0; i < interruptions; i++) {
      f.start.mockImplementationOnce(async (_input, scheduled) => {
        if (!scheduled) throw new Error('Expected schedule admission')
        await f.runtime.setForeground(false)
        await scheduled.assertCurrent()
        return run(scheduled.runId, 'running')
      })
      if (i === 0) await f.runtime.start(true)
      else await f.runtime.setForeground(true)
      expect(f.start).toHaveBeenCalledTimes(i + 1)
      expect(f.runs.size).toBe(0)
    }
    const pending = await f.rows()
    expect(pending.map(row => row.state)).toEqual(['claimed', 'claimed', 'claimed'])
    await f.runtime.setForeground(true)
    expect(await f.rows()).toEqual(pending.map(row => ({ ...row, state: 'accepted' })))
    expect([...f.runs.keys()].sort()).toEqual(pending.map(row => row.runId).sort())
    await f.runtime.refresh()
    expect(f.start).toHaveBeenCalledTimes(interruptions + 3)
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test.each(['once', 'daily', 'weekly'] as const)('%s clock rollback during preparation defers the same run without losing the next date', async repeat => {
  const f = fixture()
  try {
    const period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    f.time.now = repeat === 'once' ? firstDueAt : firstDueAt + period + 1
    f.start.mockImplementationOnce(async (_input, scheduled) => {
      if (!scheduled) throw new Error('Expected schedule admission')
      f.time.now = firstDueAt - 60_000
      await scheduled.assertCurrent()
      return run(scheduled.runId, 'running')
    })
    await f.runtime.start(true)
    const [deferred] = await f.rows()
    expect(deferred).toMatchObject({ state: 'claimed', reason: null })
    expect(f.timers.filter(timer => !timer.cancelled).map(timer => timer.delayMs)).toEqual([60_000])
    expect(f.runs.size).toBe(0)
    expect((await f.runtime.plans.get(plan.id))?.nextDueAt).toBe(repeat === 'once' ? null : firstDueAt + period)
    await f.wake()
    expect(f.time.now).toBe(firstDueAt)
    expect(await f.rows()).toEqual([{ ...deferred, state: 'accepted' }])
    expect([...f.runs.keys()]).toEqual([deferred.runId])
    await f.emit(run(deferred.runId, 'succeeded'), 'run.succeeded')
    f.runtime.stop()
    const next = f.owner()
    f.time.now = firstDueAt + period - 1
    await next.start(true)
    expect(f.runs.size).toBe(1)
    if (repeat === 'once') expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(0)
    else {
      await f.wake()
      expect(f.time.now).toBe(firstDueAt + period)
      await next.refresh()
      expect(f.runs.size).toBe(2)
      expect(await f.rows()).toMatchObject([{ runId: deferred.runId, state: 'succeeded' }, { state: 'running' }])
    }
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test.each(['once', 'daily', 'weekly'] as const)('%s claims once after a foreground clock jump without polling SQLite', async repeat => {
  const f = fixture()
  try {
    f.time.now = firstDueAt - 86_400_000
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    await f.runtime.start(true)
    f.provider.get.mockClear()
    await f.wake()
    expect(f.time.now).toBe(firstDueAt - 86_400_000 + 60_000)
    expect(f.provider.get).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
    const active = f.timers.filter(timer => !timer.cancelled)
    expect(active.map(timer => timer.delayMs)).toEqual([60_000])
    f.time.now = firstDueAt + 1
    active[0].callback()
    await flush()
    expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
    active[0].callback()
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test('a once deadline records durable admission, observes completion and survives owner replacement without a second launch', async () => {
  const f = fixture()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(true)
    expect(f.timers.findLast(value => !value.cancelled)?.delayMs).toBe(60_000)
    await f.wake()
    const [claim] = await f.rows()
    expect(claim.state).toBe('accepted')
    expect((await f.runtime.plans.get(plan.id))?.nextDueAt).toBeNull()
    await f.emit(run(claim.runId, 'succeeded'), 'run.succeeded')
    expect((await f.rows())[0].state).toBe('succeeded')
    expect(f.start).toHaveBeenCalledTimes(1)
    f.runtime.stop()
    await f.owner().start(true)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toHaveLength(1)
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test.each(['daily', 'weekly'] as const)('%s skips missed occurrences, waits for settlement and schedules one next occurrence', async repeat => {
  const f = fixture()
  try {
    const period = (repeat === 'daily' ? 1 : 7) * 86_400_000
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    f.time.now = firstDueAt + period * 4 + 10
    await f.runtime.start(true)
    const [first] = await f.rows()
    const nextDueAt = (await f.runtime.plans.get(plan.id))!.nextDueAt!
    expect(nextDueAt).toBe(firstDueAt + period * 5)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.timers.filter(value => !value.cancelled)).toHaveLength(0)
    await f.emit(run(first.runId, 'failed'), 'run.failed')
    expect((await f.rows())[0].state).toBe('failed')
    expect(f.timers.filter(value => !value.cancelled)).toHaveLength(1)
    f.time.now = nextDueAt - 60_001
    await f.wake()
    expect(f.time.now).toBe(nextDueAt - 1)
    expect(f.start).toHaveBeenCalledTimes(1)
    await f.wake()
    expect(f.time.now).toBe(nextDueAt)
    expect(f.start).toHaveBeenCalledTimes(2)
    const rows = await f.rows()
    expect(rows).toHaveLength(2)
    expect(rows[1].runId).not.toBe(rows[0].runId)
    await f.runtime.refresh()
    expect(f.start).toHaveBeenCalledTimes(2)
  } finally { await f.close() }
})

test.each(['once', 'daily', 'weekly'] as const)('explicit review finds a late %s result without replaying the missing run', async repeat => {
  const f = fixture()
  try {
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    const [original] = await f.rows()
    f.runtime.stop()
    f.runs.delete(original.runId)
    const next = f.owner(), recovery = next.observationRecovery
    await next.start(true)
    const latest = async () => (await next.listLatestOccurrences({ planIds: [plan.id], order: 'plan-revision' }))[0]
    const { claim } = await latest()
    expect(claim).toMatchObject({ id: original.id, runId: original.runId, state: 'needs-review' })
    expect(recovery.needed()).toBe(false)
    f.get.mockClear()
    await recovery.retry([claim])
    expect((await latest()).reason).toBe('missing-run')
    expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(0)
    expect(f.get).toHaveBeenCalledTimes(1)

    // The record becomes visible without a projection event. Inspection alone
    // must neither poll the Harness nor unconditionally run the scheduler.
    f.runs.set(original.runId, run(original.runId, 'failed'))
    const pending = await latest()
    await recovery.retry()
    await recovery.retry([{ ...pending.claim, runId: 'other-run' }])
    expect((await latest()).reason).toBe('missing-run')
    expect(f.get).toHaveBeenCalledTimes(1)
    await recovery.retry([pending.claim])
    expect(f.get.mock.calls).toEqual([[original.runId], [original.runId]])
    expect(await latest()).toMatchObject({ reason: null, claim: { id: original.id, runId: original.runId, state: 'failed' } })
    expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(repeat === 'once' ? 0 : 1)
    await recovery.retry([pending.claim])
    expect(f.get).toHaveBeenCalledTimes(2)
    expect(await f.rows()).toHaveLength(1)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test.each(['background', 'stopped', 'aborted', 'reset'] as const)('a %s page review cannot request a tick after its identity read', async interruption => {
  const f = fixture(), entered = deferred(), release = deferred(), controller = new AbortController()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    const [original] = await f.rows()
    f.runs.delete(original.runId)
    await f.runtime.refresh()
    const [{ claim }] = await f.runtime.listLatestOccurrences({ planIds: [plan.id] })
    expect(claim.state).toBe('needs-review')
    f.runs.set(original.runId, run(original.runId, 'succeeded'))
    f.get.mockClear()
    f.holdLatestRead({ entered: entered.resolve, promise: release.promise })
    const review = f.runtime.observationRecovery.retry([claim], controller.signal)
    await entered.promise
    let reset: Promise<void> | undefined
    const aborted = new Error('Page no longer focused')
    if (interruption === 'background') await f.runtime.setForeground(false)
    if (interruption === 'stopped') f.runtime.stop()
    if (interruption === 'aborted') controller.abort(aborted)
    if (interruption === 'reset') reset = f.runtime.withSuspended(f.runtime.clearData)
    release.resolve()
    if (interruption === 'aborted') await expect(review).rejects.toBe(aborted)
    else await review
    await reset
    expect(f.get).not.toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.onError).not.toHaveBeenCalled()
    if (interruption === 'reset') expect(await f.rows()).toEqual([])
    else expect(await f.rows()).toMatchObject([{ state: 'needs-review', runId: original.runId }])
  } finally { release.resolve(); await f.close() }
})

test('filters stream fragments, provider events, ordinary Chat and child runs but observes Agent root terminal events', async () => {
  const f = fixture()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    await f.runtime.start(true)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    const [claim] = await f.rows()
    f.get.mockClear()
    for (const type of ['stream.event', 'provider.route-selected', 'run.checkpointed'] as const) {
      await f.emit(run(claim.runId, 'running'), type)
    }
    await f.emit({ ...run('ordinary-chat', 'succeeded'), agentDefinition: undefined }, 'run.succeeded')
    await f.emit({ ...run('child-run', 'succeeded'), parentRunId: asAssistantRunId(claim.runId) }, 'run.succeeded')
    expect(f.get).not.toHaveBeenCalled()
    await f.emit(run(claim.runId, 'succeeded'), 'run.succeeded')
    expect(f.get).toHaveBeenCalledWith(claim.runId)
    expect((await f.rows())[0].state).toBe('succeeded')
    f.runtime.stop()
    expect(f.listeners.size).toBe(0)
  } finally { await f.close() }
})

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat => [false, true].map(peer => ({ repeat, peer }))))(
  '$repeat interrupted success stays stale until root recovery after a failed startup read (peer lease: $peer)', async ({ repeat, peer }) => {
  const f = fixture(), failure = new Error('Synthetic run lookup failed on restart')
  try {
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    await f.runtime.refresh()
    const [first] = await f.rows()
    expect(first.state).toBe('running')
    f.runtime.stop()
    // Harness committed the terminal result, but the owner never received it.
    f.runs.set(first.runId, run(first.runId, 'succeeded'))
    f.time.now += 8 * 86_400_000
    const next = f.owner(), changes: boolean[] = []
    const recovery = next.observationRecovery
    const unsubscribe = next.subscribe(() => { changes.push(recovery.needed()) })
    f.get.mockClear().mockRejectedValueOnce(failure)
    await expect(next.start(true)).rejects.toBe(failure)
    await flush()
    expect(changes).toEqual([true])
    expect(f.onError).not.toHaveBeenCalled()
    await recovery.retry()
    const [current] = await next.listLatestOccurrences({ planIds: [plan.id] })
    expect(current.claim).toMatchObject({ runId: first.runId, state: 'running' })
    expect(recovery.needed()).toBe(true)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.get).toHaveBeenCalledTimes(1)
    expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(0)

    if (peer) {
      // The failed reader yielded its lease. A different owner can now take
      // it, and the root must still show a pending result until that lease ends.
      const plans = createSqliteAgentTaskExecutionPlanRepository(f.provider)
      const claims = createSqliteAgentTaskScheduleStore(f.provider, await plans.schedulePlans(), {
        ownerId: 'peer', leaseMs: 100, ids: { next: prefix => prefix + '-peer' },
      })
      expect(await claims.claimUnsettled({ now: f.time.now, limit: 1 })).toMatchObject([{ id: first.id, runId: first.runId }])
    }
    await next.start(true)
    await flush()
    if (peer) {
      expect(changes).toEqual([true, false])
      expect(await next.listLatestOccurrences({ planIds: [plan.id] })).toMatchObject([
        { observationPending: true, claim: { runId: first.runId, state: 'running' } },
      ])
      expect(f.get).toHaveBeenCalledTimes(1)
      expect(f.start).toHaveBeenCalledTimes(1)
      await f.wake()
    } else {
      expect(changes).toEqual(repeat === 'once' ? [true, false] : [true, false, false])
      expect(f.get).toHaveBeenCalledTimes(2)
    }
    expect((await next.listLatestOccurrences({ planIds: [plan.id] }))[0].observationPending).toBeUndefined()
    const rows = await f.rows()
    expect(rows[0]).toMatchObject({ runId: first.runId, state: 'succeeded' })
    expect(rows).toHaveLength(repeat === 'once' ? 1 : 2)
    if (repeat !== 'once') expect(rows[1].runId).not.toBe(first.runId)
    await next.refresh()
    expect(f.start).toHaveBeenCalledTimes(rows.length)
    unsubscribe()
  } finally { await f.close() }
})

test.each(['event', 'timer'])('one failed %s refresh reports once across coalesced run events and still rejects explicit callers', async source => {
  const f = fixture(), failure = new Error('Synthetic schedule observation failed')
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(true)
    const changes: boolean[] = []
    const unsubscribe = f.runtime.subscribe(() => { changes.push(f.runtime.observationRecovery.needed()) })
    f.provider.get.mockClear().mockRejectedValueOnce(failure)
    const activity = run('another-agent', 'running')
    const wake = source === 'timer' ? f.wake() : undefined
    const created = f.emit(activity, 'run.created')
    const started = f.emit(activity, 'run.started')
    await Promise.all([wake, created, started, expect(f.runtime.refresh()).rejects.toBe(failure)])
    expect(f.provider.get).toHaveBeenCalledTimes(1)
    expect(f.onError.mock.calls).toEqual([[failure]])
    expect(changes).toEqual([true])

    // The same cause on a later worker is a new failure, not a duplicate.
    f.provider.get.mockRejectedValueOnce(failure)
    await f.emit(activity, 'run.paused')
    expect(f.onError.mock.calls).toEqual([[failure], [failure]])
    expect(changes).toEqual([true, true])
    await f.emit(activity, 'run.resumed')
    expect(f.runtime.observationRecovery.needed()).toBe(false)
    expect(f.start).toHaveBeenCalledTimes(source === 'timer' ? 1 : 0)
    unsubscribe()
  } finally { await f.close() }
})

test('run events sharing a worker across background return leave failure feedback to the current root', async () => {
  const f = fixture(), failure = new Error('Synthetic foreground schedule read failed')
  try {
    await f.runtime.start(true)
    const changes: boolean[] = []
    const unsubscribe = f.runtime.subscribe(() => { changes.push(f.runtime.observationRecovery.needed()) })
    const activity = run('another-agent', 'running')
    const created = f.emit(activity, 'run.created')
    const hidden = f.runtime.setForeground(false)
    f.provider.get.mockRejectedValueOnce(failure)
    const returning = f.runtime.setForeground(true)
    const started = f.emit(activity, 'run.started')
    await Promise.all([created, hidden, started, expect(returning).rejects.toBe(failure)])
    expect(f.onError).not.toHaveBeenCalled()
    expect(changes).toEqual([true])
    unsubscribe()
  } finally { await f.close() }
})

test.each(['start', 'return', 'retry'])('a foreground failure during an interrupted %s belongs only to the latest return', async origin => {
  const f = fixture(), entered = deferred(), release = deferred()
  const failure = new Error('Synthetic latest foreground read failure')
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(origin === 'retry')
    if (origin === 'retry') {
      f.provider.get.mockRejectedValueOnce(new Error('Synthetic timer read failed'))
      await f.wake()
      expect(f.runtime.observationRecovery.needed()).toBe(true)
      expect(f.onError).toHaveBeenCalledTimes(1)
      f.onError.mockClear()
    }
    f.time.now = firstDueAt
    const changes: boolean[] = []
    const unsubscribe = f.runtime.subscribe(() => { changes.push(f.runtime.observationRecovery.needed()) })
    f.provider.get.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return f.database })
    const previous = origin === 'retry' ? f.runtime.observationRecovery.retry()
      : origin === 'start' ? f.runtime.start(true) : f.runtime.setForeground(true)
    await entered.promise
    await f.runtime.setForeground(false)
    f.provider.get.mockRejectedValueOnce(failure)
    const returning = f.runtime.setForeground(true)
    release.resolve()
    const results = await Promise.allSettled([previous, returning])
    expect(results).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'rejected', reason: failure }])
    expect(f.runtime.shouldRetryStart()).toBe(false)
    expect(changes).toEqual([true])
    expect(f.start).not.toHaveBeenCalled()
    if (origin === 'retry') await f.runtime.observationRecovery.retry()
    else await f.emit(run('another-agent', 'running'), 'run.started')
    expect(f.runtime.observationRecovery.needed()).toBe(false)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
    expect(f.onError).not.toHaveBeenCalled()
    unsubscribe()
  } finally { release.resolve(); await f.close() }
})

test('a settled foreground phase excludes earlier ticks, in-flight work and failed returns', async () => {
  const f = fixture(), entered = deferred(), release = deferred()
  const phase = f.runtime.getSettledForegroundPhase
  try {
    expect(phase()).toBeUndefined()
    expect(f.provider.get).not.toHaveBeenCalled()
    await f.runtime.start(true)
    expect(phase()).toBe('idle')
    await f.runtime.setForeground(false)
    expect(phase()).toBeUndefined()
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.provider.get.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return f.database })
    const returning = f.runtime.setForeground(true)
    await entered.promise
    expect(phase()).toBeUndefined()
    release.resolve()
    await returning
    expect(phase()).toBe('scheduled')
    await f.runtime.setForeground(false)
    const failure = new Error('Synthetic observation failure')
    f.provider.get.mockRejectedValueOnce(failure)
    await expect(f.runtime.setForeground(true)).rejects.toBe(failure)
    expect(phase()).toBeUndefined()
    expect(f.runtime.observationRecovery.needed()).toBe(true)
    expect(f.start).not.toHaveBeenCalled()
  } finally { release.resolve(); await f.close() }
})

test('a missed foreground observation notifies the mounted page and cannot be retried behind the root', async () => {
  const f = fixture(), failure = new Error('Synthetic foreground schedule read failed')
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(false)
    const recovery = f.runtime.observationRecovery
    const changes: boolean[] = []
    const unsubscribe = f.runtime.subscribe(() => { changes.push(recovery.needed()) })
    f.time.now = firstDueAt
    f.provider.get.mockRejectedValueOnce(failure)
    await expect(f.runtime.setForeground(true)).rejects.toBe(failure)
    await flush()
    expect(changes).toEqual([true])
    expect(f.onError).not.toHaveBeenCalled()
    await f.runtime.setForeground(false)
    await recovery.retry()
    expect(f.start).not.toHaveBeenCalled()
    expect(f.timers).toHaveLength(0)
    await f.runtime.setForeground(true)
    await flush()
    // The new claim and the completed tick both reflect foreground recovery.
    expect(changes).toEqual([true, false, false])
    expect(f.start).toHaveBeenCalledTimes(1)
    unsubscribe()
  } finally { await f.close() }
})

test('a foreground retry keeps the unobserved tail of a recovery batch stale without replaying it', async () => {
  const f = fixture(), failure = new Error('Synthetic recovery read failed')
  const planIds = Array.from({ length: 9 }, (_, index) => 'plan-' + index)
  const latest = () => f.runtime.listLatestOccurrences({ planIds, order: 'plan-revision' })
  try {
    for (const id of planIds) await f.runtime.plans.save({ ...plan, id }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    await f.wake()
    await f.runtime.refresh()
    await f.wake()
    expect((await latest()).filter(row => row.claim.state === 'running' && !row.observationPending)).toHaveLength(9)

    await f.runtime.setForeground(false)
    for (const id of f.runs.keys()) f.runs.set(id, run(id, 'succeeded'))
    f.provider.get.mockRejectedValueOnce(failure)
    await expect(f.runtime.setForeground(true)).rejects.toBe(failure)
    expect(f.runtime.observationRecovery.needed()).toBe(true)
    await f.runtime.setForeground(false)
    await f.runtime.setForeground(true)
    expect(f.runtime.observationRecovery.needed()).toBe(false)
    const firstBatch = await latest()
    expect(firstBatch.filter(row => row.claim.state === 'succeeded' && !row.observationPending)).toHaveLength(8)
    expect(firstBatch.filter(row => row.claim.state === 'running')).toMatchObject([{ observationPending: true }])
    expect(f.timers.filter(timer => !timer.cancelled).map(timer => timer.delayMs)).toEqual([0])

    await f.wake()
    expect((await latest()).filter(row => row.claim.state === 'succeeded' && !row.observationPending)).toHaveLength(9)
    expect(f.start).toHaveBeenCalledTimes(9)
    expect(f.timers.filter(timer => !timer.cancelled)).toHaveLength(0)
  } finally { await f.close() }
})

test('a foreground return invalidates the mounted page before reading the recovery cohort, then publishes the result', async () => {
  const f = fixture(), entered = deferred(), release = deferred()
  const planIds = [plan.id, 'plan-b']
  const latest = () => f.runtime.listLatestOccurrences({ planIds })
  let returning: Promise<void> | undefined
  try {
    for (const id of planIds) await f.runtime.plans.save({ ...plan, id }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    const [first, second] = await latest()
    await f.emit(run(first.claim.runId, 'succeeded'), 'run.succeeded')
    const pages: Awaited<ReturnType<typeof latest>>[] = []
    const pendingReview = jest.fn()
    const unsubscribe = f.runtime.subscribe(async () => { pages.push(await latest()) }, pendingReview)
    await f.runtime.setForeground(false)
    expect(pendingReview).not.toHaveBeenCalled()
    f.runs.set(second.claim.runId, run(second.claim.runId, 'failed'))
    f.provider.get.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return f.database })
    returning = f.runtime.setForeground(true)
    const duplicate = f.runtime.setForeground(true)
    await entered.promise
    await flush()
    expect(pendingReview).toHaveBeenCalledTimes(1)
    expect(pages).toEqual([])
    const [settled, pending] = await latest()
    expect(settled.claim.state).toBe('succeeded')
    expect(settled.observationPending).toBeUndefined()
    expect(pending).toMatchObject({ claim: { state: 'running' }, observationPending: true })
    expect(f.runtime.observationRecovery.needed()).toBe(false)
    release.resolve()
    await Promise.all([returning, duplicate])
    await flush()
    const [, recovered] = await latest()
    expect(recovered.claim.state).toBe('failed')
    expect(recovered.observationPending).toBeUndefined()
    expect(pages.at(-1)).toEqual([settled, recovered])
    unsubscribe()
    await f.runtime.setForeground(false)
    await f.runtime.setForeground(true)
    expect(pendingReview).toHaveBeenCalledTimes(1)
    expect(f.start).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve()
    try { await returning } finally { await f.close() }
  }
})

test.each([
  { command: 'create', committed: true },
  { command: 'create', committed: false },
  { command: 'save', committed: true },
  { command: 'enable', committed: true },
  { command: 'enable', committed: false },
])('a $command receipt error schedules only the durable plan (committed: $committed)', async ({ command, committed }) => {
  const f = fixture(), failure = new Error('Plan transaction unconfirmed')
  try {
    const options = { now: f.time.now }
    if (command !== 'create') await f.runtime.plans.save({ ...plan, enabled: false }, undefined, options)
    await f.runtime.start(true)
    expect(f.timers).toHaveLength(0)
    const transaction = f.database.transaction
    f.database.transaction = async work => {
      f.database.transaction = transaction
      await transaction(async executor => {
        const result = await work(executor)
        if (!committed) throw failure
        return result
      })
      throw failure
    }
    const { enabled: _enabled, ...input } = plan
    const change = command === 'create' ? f.runtime.create(input)
      : command === 'save' ? f.runtime.plans.save(plan, 1, options) : f.runtime.setEnabled(plan.id, 1, true)
    await expect(change).rejects.toBe(failure)
    await flush()
    const stored = await f.runtime.plans.get(plan.id)
    if (command === 'create') {
      const changed = jest.fn(), unsubscribe = f.runtime.subscribe(changed)
      const timerCount = f.timers.length
      expect(await f.runtime.findCreated(input)).toEqual(stored)
      await flush()
      expect(changed).not.toHaveBeenCalled()
      expect(f.timers).toHaveLength(timerCount)
      expect(await f.runtime.plans.get(plan.id)).toEqual(stored)
      unsubscribe()
    }
    if (command === 'create' && !committed) expect(stored).toBeNull()
    else expect(stored).toMatchObject({ enabled: committed, nextDueAt: firstDueAt })
    expect(f.timers.filter(timer => !timer.cancelled).map(timer => timer.delayMs)).toEqual(committed ? [60_000] : [])
    expect(f.start).not.toHaveBeenCalled()
    if (committed) {
      await f.wake()
      expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
      expect(f.start).toHaveBeenCalledTimes(1)
    }
    expect(f.onError).not.toHaveBeenCalled()
  } finally { await f.close() }
})

test('a durable plan edit returns its committed result even if the scheduling refresh fails', async () => {
  const f = fixture()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    const error = new Error('Synthetic durable run read failed')
    f.get.mockRejectedValueOnce(error)
    const saved = await f.runtime.plans.setEnabled(plan.id, 1, false, { now: f.time.now })
    expect(saved.enabled).toBe(false)
    await flush()
    expect(await f.runtime.plans.get(plan.id)).toEqual(saved)
    expect(f.onError).toHaveBeenCalledTimes(1)
    expect(f.onError).toHaveBeenCalledWith(error)
    expect(f.start).toHaveBeenCalledTimes(1)
  } finally { await f.close() }
})

test('the reset participant clears the same plan/claim database while suspended without controlling admitted runs', async () => {
  const f = fixture()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    const [claim] = await f.rows()
    await f.runtime.withSuspended(async () => {
      await f.runtime.setForeground(false)
      await f.runtime.setForeground(true)
      await f.runtime.refresh()
      await f.runtime.clearData()
    })
    expect(await f.runtime.plans.get(plan.id)).toBeNull()
    expect(await f.rows()).toEqual([])
    expect(f.runs.get(claim.runId)?.status).toBe('running')
    expect(f.start).toHaveBeenCalledTimes(1)
  } finally { await f.close() }
})

test('the foreground root can reload after an import failure when the task page retries a saved plan', async () => {
  const f = fixture(), failure = new Error('Synthetic schedule module unavailable')
  const load = jest.fn(() => ({ agentTaskScheduling: f.runtime })).mockImplementationOnce(() => { throw failure })
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const report = jest.mocked(reportAgentTaskScheduleFailure).mockClear()
  const previousState = AppState.currentState
  try {
    AppState.currentState = 'active'
    jest.doMock('./agentTaskScheduling', load)
    // Bootstrap binds data commands before the hydrated root can offer a retry.
    const { initializePortableDataApplication } = await import('./portableDataApplication')
    initializePortableDataApplication()
    expect(load).not.toHaveBeenCalled()
    const root = await renderHook(() => useAgentTaskScheduling(true))
    await flush()
    expect(report.mock.calls).toEqual([[failure]])
    // The route loads the same module independently of the hydrated root.
    const { agentTaskScheduling: page } = await import('./agentTaskScheduling')
    const { enabled: _enabled, ...input } = plan
    await page.create(input)
    expect(await page.list({ conversationId: plan.conversationId })).toHaveLength(1)
    expect(f.timers).toHaveLength(0)
    expect(f.subscribe).not.toHaveBeenCalled()
    expect(page.observationRecovery.needed()).toBe(true)
    await Promise.all([page.observationRecovery.retry(), page.observationRecovery.retry()])
    expect(page.observationRecovery.needed()).toBe(false)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    expect(f.timers).toHaveLength(1)
    expect(f.start).not.toHaveBeenCalled()
    await f.wake()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
    await root.unmount()
  } finally {
    jest.dontMock('./agentTaskScheduling')
    AppState.currentState = previousState
    events.mockRestore()
    await f.close()
  }
})

test('only an explicit retry through the foreground root recovers a failed startup and dispatches once', async () => {
  const f = fixture(), recovery = f.runtime.observationRecovery
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const report = jest.mocked(reportAgentTaskScheduleFailure).mockClear()
  const previousState = AppState.currentState
  const first = new Error('Synthetic startup failure'), second = new Error('Still unavailable')
  try {
    AppState.currentState = 'active'
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    f.provider.get.mockRejectedValueOnce(first)
    const root = await renderHook(() => useAgentTaskScheduling(true))
    const change = events.mock.calls[0][1] as (state: AppStateStatus) => void
    await flush()
    expect(recovery.needed()).toBe(true)
    expect(await f.runtime.list({ conversationId: plan.conversationId })).toHaveLength(1)
    expect(await f.runtime.listLatestOccurrences({ planIds: [plan.id] })).toEqual([])
    change('active')
    await flush()
    expect(f.start).not.toHaveBeenCalled()
    expect(report.mock.calls).toEqual([[first]])

    f.provider.get.mockRejectedValueOnce(second)
    await recovery.retry()
    await flush()
    expect(report.mock.calls).toEqual([[first], [second]])
    expect(recovery.needed()).toBe(true)
    expect(f.start).not.toHaveBeenCalled()
    await Promise.all([recovery.retry(), recovery.retry()])
    expect(recovery.needed()).toBe(false)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
    expect(f.onError).not.toHaveBeenCalled()
    await root.unmount()
  } finally {
    AppState.currentState = previousState
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test('manual startup recovery cannot bypass background, reset or root teardown', async () => {
  const f = fixture(), recovery = f.runtime.observationRecovery
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const start = jest.spyOn(f.runtime, 'start')
  try {
    f.provider.get.mockRejectedValueOnce(new Error('Synthetic startup failure'))
    const root = await renderHook(() => useAgentTaskScheduling(true))
    const change = events.mock.calls[0][1] as (state: AppStateStatus) => void
    await flush()
    expect(recovery.needed()).toBe(true)
    change('background')
    await recovery.retry()
    expect(recovery.needed()).toBe(true)
    expect(start).toHaveBeenCalledTimes(1)
    f.provider.get.mockRejectedValueOnce(new Error('Synthetic return failure'))
    change('active')
    await flush()
    expect(recovery.needed()).toBe(true)
    await expect(f.runtime.withSuspended(async () => {
      await recovery.retry()
      throw new Error('Synthetic partial clear')
    })).rejects.toThrow('Synthetic partial clear')
    await recovery.retry()
    expect(f.runtime.hasFailedReset()).toBe(true)
    await root.unmount()
    await recovery.retry()
    expect(start).toHaveBeenCalledTimes(2)
    expect(f.provider.get).toHaveBeenCalledTimes(2)
    expect(f.listeners.size).toBe(0)
  } finally {
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test('a real foreground return during clear retries failed startup only after release and runs the next plan once', async () => {
  const f = fixture()
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  try {
    f.provider.get.mockRejectedValueOnce(new Error('Synthetic initial database failure'))
    const root = await renderHook(() => useAgentTaskScheduling(true))
    await flush()
    expect(f.runtime.shouldRetryStart()).toBe(true)
    const change = events.mock.calls[0][1] as (state: AppStateStatus) => void
    await f.runtime.withSuspended(async () => {
      change('background')
      change('active')
      change('active')
      await flush()
      expect(f.provider.get).toHaveBeenCalledTimes(1)
      expect(f.timers).toHaveLength(0)
      await f.runtime.clearData()
    })
    const { enabled: _enabled, ...input } = plan
    await f.runtime.create(input)
    await flush()
    expect(f.timers.filter(timer => !timer.cancelled).map(timer => timer.delayMs)).toEqual([60_000])
    await f.wake()
    expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
    change('background')
    change('active')
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    expect(f.onError).not.toHaveBeenCalled()
    await root.unmount()
  } finally {
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test('the mounted root retries a failed post-clear restart on foreground return and runs the new plan once', async () => {
  const f = fixture(), failure = new Error('Synthetic read failure after a successful clear')
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  try {
    const root = await renderHook(() => useAgentTaskScheduling(true))
    const change = events.mock.calls[0][1] as (state: AppStateStatus) => void
    change('active')
    await flush()
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    await expect(f.runtime.withSuspended(async () => {
      await f.runtime.clearData()
      f.provider.get.mockRejectedValueOnce(failure)
      return 'cleared'
    })).resolves.toBe('cleared')
    expect(f.onError).toHaveBeenCalledWith(failure)
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    change('active')
    await flush()
    expect(f.start).not.toHaveBeenCalled()
    change('background')
    change('active')
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toMatchObject([{ state: 'accepted' }])
    change('background')
    change('active')
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    await root.unmount()
  } finally {
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test.each(['usage', 'providers'] as const)('a failed %s reset preflight leaves an enabled deadline armed exactly once', async source => {
  const f = fixture(), failure = source === 'usage' ? new PortableUsagePreservationError() : new Error('Unreadable provider inventory')
  const clear = jest.fn(async () => {}), reportFailure = jest.fn()
  const reset = createPortableDataResetRuntime({ runGuarded: f.runtime.withSuspended,
    async prepare() { throw failure }, participants: [{ id: 'plans', clear }], reportFailure })
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(true)
    const result = reset.clearAllData()
    if (source === 'usage') await expect(result).rejects.toBe(failure)
    else await expect(result).rejects.toThrow('Application data could not be cleared completely.')
    expect(reportFailure).toHaveBeenCalledWith(failure)
    expect(clear).not.toHaveBeenCalled()
    expect(f.runtime.hasFailedReset()).toBe(false)
    expect(f.timers.filter(timer => !timer.cancelled).map(timer => timer.delayMs)).toEqual([60_000])
    await f.wake()
    await f.runtime.setForeground(false)
    await f.runtime.setForeground(true)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toMatchObject([{ state: 'running' }])
  } finally { await f.close() }
})

test('a partial clear marks readable run results stale until a successful reset, even after manual refresh', async () => {
  const f = fixture(), recovery = f.runtime.observationRecovery, failure = new Error('Synthetic partial clear')
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    await f.runtime.refresh()
    const [row] = await f.rows()
    expect(row.state).toBe('running')
    const changes: boolean[] = []
    const unsubscribe = f.runtime.subscribe(() => { changes.push(recovery.needed()) })
    await expect(f.runtime.withSuspended(async () => { throw failure })).rejects.toBe(failure)
    await f.emit(run(row.runId, 'succeeded'), 'run.succeeded')
    const [last] = await f.runtime.listLatestOccurrences({ planIds: [plan.id] })
    expect(last.claim).toMatchObject({ runId: row.runId, state: 'running' })
    expect(last.observationPending).toBeUndefined()
    expect(changes).toEqual([true])
    await recovery.retry()
    await f.runtime.setForeground(false)
    await f.runtime.setForeground(true)
    expect(recovery.needed()).toBe(true)
    expect(await f.rows()).toEqual([row])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.timers.every(timer => timer.cancelled)).toBe(true)

    await f.runtime.withSuspended(() => f.runtime.clearData())
    await flush()
    expect(changes.at(-1)).toBe(false)
    expect(await f.rows()).toEqual([])
    unsubscribe()
  } finally { await f.close() }
})

test('a failed initialization drain publishes stale status after releasing reads without running reset work', async () => {
  const f = fixture(), failure = new Error('Synthetic scheduling initialization failure')
  const clear = jest.fn(async () => {})
  try {
    const changes: boolean[] = []
    const unsubscribe = f.runtime.subscribe(async () => {
      await f.runtime.list({ conversationId: plan.conversationId })
      changes.push(f.runtime.observationRecovery.needed())
    })
    f.provider.get.mockRejectedValueOnce(failure)
    const starting = f.runtime.start(true)
    const clearing = f.runtime.withSuspended(clear)
    await Promise.all([expect(starting).rejects.toBe(failure), expect(clearing).rejects.toBe(failure)])
    await flush()
    expect(clear).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
    expect(changes).toEqual([true])
    unsubscribe()
  } finally { await f.close() }
})

test('a failed reset preflight cannot lift an earlier partial-clear fence', async () => {
  const f = fixture(), failure = new PortableUsagePreservationError()
  const reset = createPortableDataResetRuntime({ runGuarded: f.runtime.withSuspended,
    prepare: jest.fn<Promise<void>, []>().mockResolvedValueOnce(undefined).mockRejectedValue(failure),
    participants: [{ id: 'records', async clear() { throw failure } }], reportFailure: jest.fn() })
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await f.runtime.start(true)
    // A participant raising the same error must never be mistaken for a preflight failure.
    await expect(reset.clearAllData()).rejects.toThrow('Application data could not be cleared completely.')
    expect(f.runtime.hasFailedReset()).toBe(true)
    await expect(reset.clearAllData()).rejects.toBe(failure)
    f.time.now = firstDueAt
    await f.runtime.setForeground(false)
    await f.runtime.setForeground(true)
    expect(f.runtime.hasFailedReset()).toBe(true)
    expect(f.start).not.toHaveBeenCalled()
    expect(f.timers.every(timer => timer.cancelled)).toBe(true)
  } finally { await f.close() }
})

test.each([
  ['once', 'mounted'], ['daily', 'mounted'], ['weekly', 'mounted'], ['once', 'late'],
] as const)('successful clear retry restores only new %s work for a %s root without a restart', async (repeat, attachment) => {
  const f = fixture(), failure = new Error('Synthetic partial clear')
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const mount = () => renderHook(() => useAgentTaskScheduling(true))
  let root: Awaited<ReturnType<typeof mount>> | undefined
  try {
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    if (attachment === 'mounted') root = await mount()
    await expect(f.runtime.withSuspended(async () => { throw failure })).rejects.toBe(failure)
    root ??= await mount()
    const change = events.mock.calls[0][1] as (state: AppStateStatus) => void
    f.time.now = firstDueAt
    change('background')
    change('active')
    await flush()
    expect(f.runtime.hasFailedReset()).toBe(true)
    expect(f.start).not.toHaveBeenCalled()
    await f.runtime.withSuspended(() => f.runtime.clearData())
    await flush()
    expect(f.runtime.hasFailedReset()).toBe(false)
    expect(await f.runtime.plans.get(plan.id)).toBeNull()
    const { enabled: _enabled, ...input } = plan
    const fresh = await f.runtime.create({ ...input, id: f.runtime.newPlanId(), repeat, text: 'Fresh after retry', firstDueAt: firstDueAt + 60_000 })
    await flush()
    await f.wake()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.start.mock.calls[0][0].text).toBe('Fresh after retry')
    const [{ claim }] = await f.runtime.listLatestOccurrences({ planIds: [fresh.id] })
    expect(claim.state).toBe('accepted')
    change('background')
    change('active')
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    expect(await f.rows()).toMatchObject([{ runId: claim.runId, state: 'running' }])
    await f.emit(run(claim.runId, 'succeeded'), 'run.succeeded')
    expect(await f.rows()).toMatchObject([{ runId: claim.runId, state: 'succeeded' }])
  } finally {
    await root?.unmount()
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test('a late root ignores plan edits after a partial clear and detaches before the retry finishes', async () => {
  const f = fixture(), failure = new Error('Synthetic partial clear')
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const gate = deferred(), entered = deferred()
  let clearing: Promise<void> | undefined
  try {
    await expect(f.runtime.withSuspended(async () => { throw failure })).rejects.toBe(failure)
    const root = await renderHook(() => useAgentTaskScheduling(true))
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await flush()
    expect(f.subscribe).not.toHaveBeenCalled()
    clearing = f.runtime.withSuspended(async () => {
      await f.runtime.clearData()
      entered.resolve()
      await gate.promise
    })
    await Promise.race([entered.promise, clearing])
    await root.unmount()
    gate.resolve()
    await clearing
    await flush()
    expect(f.subscribe).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
    expect(f.timers).toHaveLength(0)
  } finally {
    gate.resolve()
    await Promise.allSettled([clearing])
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test('a root receiving the module after a failed reset cannot run leftover due work on foreground return', async () => {
  const f = fixture(), failure = new Error('Synthetic partial clear')
  const runtime = jest.replaceProperty(scheduling, 'agentTaskScheduling', f.runtime)
  const events = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    // Initialize the claim table through a read, independently of root startup.
    expect(await f.runtime.listLatestOccurrences({ planIds: [plan.id] })).toEqual([])
    await expect(f.runtime.withSuspended(async () => { throw failure })).rejects.toBe(failure)
    f.provider.get.mockClear()
    const root = await renderHook(() => useAgentTaskScheduling(true))
    const change = events.mock.calls[0][1] as (state: AppStateStatus) => void
    change('background')
    change('active')
    await flush()
    expect(f.start).not.toHaveBeenCalled()
    expect(f.subscribe).not.toHaveBeenCalled()
    expect(f.provider.get).not.toHaveBeenCalled()
    expect(await f.rows()).toEqual([])
    await root.unmount()
    const replacement = await renderHook(() => useAgentTaskScheduling(true))
    const resume = events.mock.calls[1][1] as (state: AppStateStatus) => void
    resume('active')
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    await replacement.unmount()
  } finally {
    events.mockRestore()
    runtime.restore()
    await f.close()
  }
})

test('stable creation and latest-result inspection share the same single driver and never replay a once task', async () => {
  const f = fixture()
  try {
    const { enabled: _enabled, ...input } = { ...plan, id: f.runtime.newPlanId() }
    expect(f.provider.get).not.toHaveBeenCalled()
    expect(await f.runtime.listLatestOccurrences({ planIds: [] })).toEqual([])
    expect(f.provider.get).not.toHaveBeenCalled()
    const saved = await f.runtime.create(input)
    expect(saved.enabled).toBe(true)
    expect(await f.runtime.listLatestOccurrences({ planIds: [saved.id] })).toEqual([])
    expect(f.start).not.toHaveBeenCalled()
    expect(f.subscribe).not.toHaveBeenCalled()
    f.time.now = firstDueAt
    await f.runtime.start(true)
    const [first] = await f.runtime.listLatestOccurrences({ planIds: [saved.id] })
    expect(first.claim.state).toBe('accepted')
    const repeat = await f.runtime.create(input)
    expect(repeat.nextDueAt).toBeNull()
    expect(await f.runtime.findCreated(input)).toEqual(repeat)
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    await f.emit(run(first.claim.runId, 'succeeded'), 'run.succeeded')
    const [latest] = await f.runtime.listLatestOccurrences({ planIds: [saved.id] })
    expect(latest.claim).toMatchObject({ runId: first.claim.runId, state: 'succeeded' })
  } finally { await f.close() }
})

test('one visible batch only marks the matching open run as stopping while claims await reconciliation', async () => {
  const f = fixture(), planIds = ['pending', 'settled', 'missing'], { signal } = new AbortController()
  try {
    for (const id of planIds) await f.runtime.plans.save({ ...plan, id }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    await f.runtime.setForeground(false)
    const [pending, settled, missing] = await f.runtime.listLatestOccurrences({ planIds })
    f.runs.set(pending.claim.runId, { ...run(pending.claim.runId, 'running'), cancellationRequestedAt: 0 })
    f.runs.set(settled.claim.runId, { ...run(settled.claim.runId, 'cancelled'), cancellationRequestedAt: 0 })
    f.runs.delete(missing.claim.runId)
    f.listRunControlStates.mockClear()
    expect(await f.runtime.listLatestOccurrences({ planIds, signal })).toEqual([
      { ...pending, cancellationPending: true }, settled, missing,
    ])
    expect(f.listRunControlStates.mock.calls).toEqual([[[pending.claim.runId, settled.claim.runId, missing.claim.runId], signal]])
    expect(f.start).toHaveBeenCalledTimes(3)
  } finally { await f.close() }
})

test('a read that initializes schedule storage is physically drained before reset clears it', async () => {
  const f = fixture(), entered = deferred(), release = deferred()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.holdLatestRead({ entered: entered.resolve, promise: release.promise })
    const reading = f.runtime.listLatestOccurrences({ planIds: [plan.id] })
    await entered.promise
    let clearing = false
    const reset = f.runtime.withSuspended(async () => { clearing = true; await f.runtime.clearData() })
    await flush()
    expect(clearing).toBe(false)
    await expect(f.runtime.listLatestOccurrences({ planIds: [plan.id] })).rejects.toThrow('suspended')
    release.resolve()
    await Promise.all([reading, reset])
    expect(clearing).toBe(true)
    expect(await f.runtime.plans.get(plan.id)).toBeNull()
    expect(await f.rows()).toEqual([])
    expect(f.start).not.toHaveBeenCalled()
  } finally { release.resolve(); await f.close() }
})

test.each(['source', 'global'] as const)('the first %s UI plan list initializes within the reset barrier, without starting scheduling', async scope => {
  const f = fixture(), entered = deferred(), release = deferred()
  try {
    const read = () => scope === 'source' ? f.runtime.list({ conversationId: plan.conversationId }) : f.runtime.listAll({})
    f.provider.get.mockImplementationOnce(async () => { entered.resolve(); await release.promise; return f.database })
    const reading = read()
    await entered.promise
    let clearing = false
    const reset = f.runtime.withSuspended(async () => { clearing = true; await f.runtime.clearData() })
    await flush()
    expect(clearing).toBe(false)
    await expect(read()).rejects.toThrow('suspended')
    const { enabled: _enabled, ...input } = plan
    await expect(f.runtime.findCreated(input)).rejects.toThrow('suspended')
    release.resolve()
    const [rows] = await Promise.all([reading, reset])
    expect(rows).toEqual([])
    expect(clearing).toBe(true)
    expect(await read()).toEqual([])
    expect(f.start).not.toHaveBeenCalled(); expect(f.subscribe).not.toHaveBeenCalled()
  } finally { release.resolve(); await f.close() }
})

test.each(['successful', 'partial'])('%s reset publishes after the read barrier releases so an open UI observes cleared plans', async outcome => {
  const f = fixture(), failure = new Error('Another reset participant failed')
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    await flush()
    const pages: string[][] = []
    const unsubscribe = f.runtime.subscribe(async () => {
      pages.push((await f.runtime.list({ conversationId: plan.conversationId })).map(row => row.id))
    })
    const reset = f.runtime.withSuspended(async () => {
      await f.runtime.clearData()
      await expect(f.runtime.withSuspended(async () => {})).rejects.toThrow('suspension_in_progress')
      await flush()
      expect(pages).toEqual([])
      if (outcome === 'partial') throw failure
      return 'reset-result'
    })
    if (outcome === 'partial') await expect(reset).rejects.toBe(failure)
    else await expect(reset).resolves.toBe('reset-result')
    await flush()
    expect(f.runtime.hasFailedReset()).toBe(outcome === 'partial')
    expect(pages).toEqual([[]])
    expect(f.onError).not.toHaveBeenCalled(); expect(f.start).not.toHaveBeenCalled()
    unsubscribe()
  } finally { await f.close() }
})

test.each([
  ['preparation', 'failed', 'preparation-failed'],
  ['admission', 'needs-review', 'launch-unconfirmed'],
] as const)('a failure during %s without any run event still publishes its persisted %s result', async (phase, state, reason) => {
  const f = fixture()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    f.start.mockImplementationOnce(async (_input, scheduled) => {
      if (!scheduled) throw new Error('Expected schedule admission')
      await scheduled.assertCurrent()
      if (phase === 'admission') scheduled.onAdmissionStarted?.()
      throw new Error('Synthetic scheduled start failure')
    })
    const snapshots: string[] = []
    const unsubscribe = f.runtime.subscribe(async () => {
      const [latest] = await f.runtime.listLatestOccurrences({ planIds: [plan.id] })
      if (latest) snapshots.push(latest.claim.state)
    })
    await f.runtime.start(true)
    await flush()
    expect(snapshots).toContain(state)
    const [latest] = await f.runtime.listLatestOccurrences({ planIds: [plan.id] })
    expect(latest.reason).toBe(reason)
    await f.runtime.refresh()
    expect(f.start).toHaveBeenCalledTimes(1)
    unsubscribe()
  } finally { await f.close() }
})

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['claimed', 'expired-dispatching'] as const).map(stage => ({ repeat, stage }))))(
  '$repeat root publishes a repaired $stage preparation refusal without replay after foreground return and owner restart', async ({ repeat, stage }) => {
    const f = fixture(), error = new Error('Synthetic preparation receipt storage failure')
    const snapshots: Awaited<ReturnType<typeof f.runtime.listLatestOccurrences>>[number][] = []
    let unsubscribe = () => {}
    try {
      await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
      f.time.now = firstDueAt
      let writeFailed = false
      f.start.mockImplementationOnce(async (_input, scheduled) => {
        if (!scheduled) throw new Error('Expected schedule admission')
        if (stage === 'expired-dispatching') await scheduled.assertCurrent()
        f.provider.get.mockImplementationOnce(async () => {
          writeFailed = true
          if (stage === 'expired-dispatching') {
            f.time.now = firstDueAt + 100
            await f.runtime.setForeground(false)
          }
          throw error
        })
        throw new Error('Synthetic refusal before run creation')
      })
      unsubscribe = f.runtime.subscribe(async () => {
        snapshots.push(...await f.runtime.listLatestOccurrences({ planIds: [plan.id] }))
      })
      await f.runtime.start(true)
      await flush()
      expect(writeFailed).toBe(true)
      const [failed] = await f.rows()
      expect(failed).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.runs.size).toBe(0)
      expect(f.runtime.shouldRetryStart()).toBe(false)
      if (stage === 'expired-dispatching') {
        expect(f.timers.filter(timer => !timer.cancelled)).toEqual([])
        await f.runtime.setForeground(true)
        await flush()
      }
      expect(snapshots).toContainEqual(expect.objectContaining({
        claim: expect.objectContaining({ runId: failed.runId, state: 'failed' }), reason: 'preparation-failed',
      }))

      unsubscribe()
      f.runtime.stop()
      const restarted = f.owner()
      await restarted.start(true)
      await restarted.refresh()
      expect(await restarted.listLatestOccurrences({ planIds: [plan.id] })).toEqual([
        expect.objectContaining({ claim: expect.objectContaining({ runId: failed.runId, state: 'failed' }), reason: 'preparation-failed' }),
      ])
      expect(await f.rows()).toEqual([failed])
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.runs.size).toBe(0)
      expect(f.onError).not.toHaveBeenCalled()
      expect((await restarted.plans.get(plan.id))?.nextDueAt).toBe(repeat === 'once' ? null
        : firstDueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000)
      expect(restarted.getSettledForegroundPhase()).toBe(repeat === 'once' ? 'idle' : 'scheduled')
    } finally { unsubscribe(); await f.close() }
  },
)

test('publishes every advanced cursor while the first newly claimed task is still preparing', async () => {
  const f = fixture(), preparing = deferred(), release = deferred()
  const launch = f.start.getMockImplementation()!
  let starting: Promise<void> | undefined
  try {
    const repeats = ['once', 'daily', 'weekly'] as const
    for (const [index, repeat] of repeats.entries()) {
      await f.runtime.plans.save({ ...plan, id: 'plan-' + index, repeat }, undefined, { now: f.time.now })
    }
    const [shown] = await f.runtime.list({ conversationId: plan.conversationId })
    expect(shown).toMatchObject({ repeat: 'once', nextDueAt: firstDueAt })
    f.time.now = firstDueAt
    f.start.mockImplementationOnce(async (...args) => {
      preparing.resolve()
      await release.promise
      return launch(...args)
    })
    const pages: (number | null)[][] = []
    const unsubscribe = f.runtime.subscribe(async () => {
      const rows = await f.runtime.list({ conversationId: plan.conversationId })
      pages.push(rows.map(row => row.nextDueAt))
    })
    starting = f.runtime.start(true)
    await preparing.promise
    await flush()
    expect(await f.rows()).toMatchObject(repeats.map(() => ({ state: 'claimed' })))
    expect(pages).toEqual([[null, firstDueAt + 86_400_000, firstDueAt + 7 * 86_400_000]])
    expect(f.runtime.getSettledForegroundPhase()).toBeUndefined()
    await expect(f.runtime.setEnabled(shown.id, shown.revision, false))
      .rejects.toBeInstanceOf(AgentTaskExecutionPlanConflictError)
    unsubscribe()
    release.resolve()
    await starting
    expect(f.start).toHaveBeenCalledTimes(3)
    expect(await f.rows()).toMatchObject(repeats.map(() => ({ state: 'accepted' })))
    expect(f.get).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    try { await starting } finally { await f.close() }
  }
})

test.each(['failed', 'accepted'] as const)('publishes the first %s occurrence while the same batch is still preparing the second', async state => {
  const f = fixture(), preparing = deferred(), release = deferred()
  const launch = f.start.getMockImplementation()!
  const planIds = [plan.id, 'plan-b']
  const latest = () => f.runtime.listLatestOccurrences({ planIds, order: 'plan-revision' })
  let starting: Promise<void> | undefined
  try {
    for (const id of planIds) await f.runtime.plans.save({ ...plan, id }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    f.start.mockImplementationOnce(async (...args) => {
      if (state === 'failed') throw new Error('Synthetic failure before admission')
      return launch(...args)
    }).mockImplementationOnce(async (...args) => {
      preparing.resolve()
      await release.promise
      return launch(...args)
    })
    const pages: Awaited<ReturnType<typeof latest>>[] = []
    const unsubscribe = f.runtime.subscribe(async () => { pages.push(await latest()) })
    starting = f.runtime.start(true)
    await preparing.promise
    await flush()
    const current = await latest()
    expect(current).toMatchObject([
      { claim: { state }, reason: state === 'failed' ? 'preparation-failed' : null },
      { claim: { state: 'claimed' }, observationPending: true },
    ])
    expect(pages).toHaveLength(2)
    expect(pages[0].map(row => row.claim.state)).toEqual(['claimed', 'claimed'])
    expect(pages[1]).toEqual(current)
    expect(f.runtime.getSettledForegroundPhase()).toBeUndefined()
    release.resolve()
    await starting
    await flush()
    expect(pages.at(-1)?.[1].claim).toMatchObject({ state: 'accepted', runId: current[1].claim.runId })
    expect(f.start.mock.calls.map(([, binding]) => binding?.runId)).toEqual(current.map(row => row.claim.runId))
    expect(f.onError).not.toHaveBeenCalled()
    unsubscribe()
  } finally {
    release.resolve()
    try { await starting } finally { await f.close() }
  }
})

test.each(['once', 'daily', 'weekly'] as const)('%s root restart after a post-admission write failure observes the fixed run without a second launch', async repeat => {
  const f = fixture(), error = new Error('Synthetic post-admission claim write failure')
  const launch = f.start.getMockImplementation()!
  try {
    await f.runtime.plans.save({ ...plan, repeat }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    f.start.mockImplementationOnce(async (...args) => {
      const accepted = await launch(...args)
      f.provider.get.mockRejectedValueOnce(error)
      return accepted
    })
    await expect(f.runtime.start(true)).rejects.toBe(error)
    const [pending] = await f.rows()
    expect(pending.state).toBe('dispatching')
    expect(f.runs.get(pending.runId)?.status).toBe('running')
    expect(f.start).toHaveBeenCalledTimes(1)
    await f.runtime.setForeground(false)
    await f.runtime.setForeground(true)
    expect((await f.rows())[0].state).toBe('dispatching')

    // Explicit re-arm must observe the fixed run without a lease-length wait.
    await f.runtime.start(true)
    expect((await f.rows())[0]).toMatchObject({ runId: pending.runId, state: 'running' })
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.subscribe).toHaveBeenCalledTimes(1)
    await f.emit(run(pending.runId, 'succeeded'), 'run.succeeded')
    expect((await f.rows())[0]).toMatchObject({ runId: pending.runId, state: 'succeeded' })
    await f.runtime.refresh()
    expect(f.start).toHaveBeenCalledTimes(1)
  } finally { await f.close() }
})

test('re-arming after a failed acknowledgement immediately runs only the unstarted tail of the batch', async () => {
  const f = fixture(), failure = new Error('Synthetic acknowledgement write failure')
  const launch = f.start.getMockImplementation()!
  try {
    for (const id of ['plan-a', 'plan-b']) await f.runtime.plans.save({ ...plan, id }, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    f.start.mockImplementationOnce(async (...args) => {
      const accepted = await launch(...args)
      f.provider.get.mockRejectedValueOnce(failure)
      return accepted
    })
    await expect(f.runtime.start(true)).rejects.toBe(failure)
    const [uncertain, tail] = await f.rows()
    expect(uncertain.state).toBe('dispatching')
    expect(tail.state).toBe('claimed')
    expect([...f.runs.keys()]).toEqual([uncertain.runId])

    await f.runtime.start(true)
    expect(await f.rows()).toEqual([{ ...uncertain, state: 'running' }, { ...tail, state: 'accepted' }])
    await f.runtime.refresh()
    expect((await f.rows()).map(row => row.state)).toEqual(['running', 'running'])
    expect(f.start.mock.calls.map(([, scheduled]) => scheduled?.runId)).toEqual([uncertain.runId, tail.runId])
  } finally { await f.close() }
})

test('feedback observer failure cannot fail durable admission or create a retry loop', async () => {
  const f = fixture()
  try {
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    const error = new Error('Synthetic feedback subscriber failure')
    const unsubscribe = f.runtime.subscribe(() => { throw error })
    await expect(f.runtime.start(true)).resolves.toBeUndefined()
    await flush()
    expect((await f.rows())[0].state).toBe('accepted')
    // One failure for the new claim, another for the completed tick.
    expect(f.onError.mock.calls).toEqual([[error], [error]])
    expect(f.start).toHaveBeenCalledTimes(1)
    unsubscribe()
  } finally { await f.close() }
})

function pressureFixture() {
  const resources = createExecutionResources()
  const host = createAssistantExecutionHost({ resources, pause: async () => undefined, port: {
    isAvailable: () => true,
    getState: async () => ({ available: true, reason: 'ready', androidApiLevel: 37, elapsedRealtimeMs: 1000,
      leaseTtlMs: 15000, renewIntervalMs: 5000, foregroundServiceRunning: false, wakeLockHeld: false,
      runningCriticalCallbacksReliable: false, leases: [], controls: [], lastControlSequence: 0,
      pressure: { sequence: 1, level: 'critical', source: 'low_memory', androidTrimLevel: 0,
        cacheTrimOnly: false, observedAtElapsedMs: 500 } }),
    acquire: jest.fn(), renew: jest.fn(), release: jest.fn(),
    subscribeControl: () => () => {}, subscribeMemoryPressure: () => () => {},
  } })
  const f = fixture(() => host.prepareUserResume())
  f.start.mockImplementation(async () => {
    resources.assertAdmission()
    return run('manual-retry', 'running')
  })
  return { ...f, host, resources }
}

test('an explicit foreground start rechecks pressure without resuming a previously paused run', async () => {
  const f = pressureFixture(), id = asAssistantRunId('previous')
  const finish = f.host.executionStarted({ runId: id, rootRunId: id })
  try {
    await f.host.persisted({ id, status: 'running', sequence: 1, waiting: false, pendingSteeringCount: 0 })
    f.host.start()
    await flush()
    expect(f.resources.assertAdmission).toThrow('memory_pressure')
    await f.host.persisted({ id, status: 'paused', sequence: 2, waiting: true, pendingSteeringCount: 0 })
    finish()
    await expect(f.runtime.startTask({ conversationId: plan.conversationId, agentId: plan.agentId,
      text: plan.text, background: true })).resolves.toMatchObject({ id: 'manual-retry' })
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(() => f.host.assertAdmission('manual-retry')).not.toThrow()
    expect(() => f.host.assertAdmission(id)).toThrow('memory_pressure')
  } finally { finish(); f.host.stop(); await f.close() }
})

test('hidden, reset-rejected and automatic starts cannot clear memory pressure', async () => {
  const f = pressureFixture()
  const input = { conversationId: plan.conversationId, agentId: plan.agentId, text: plan.text }
  try {
    f.host.start()
    await flush()
    f.host.setVisible(false)
    await expect(f.runtime.startTask(input)).rejects.toThrow('visible Activity')
    expect(f.resources.assertAdmission).toThrow('memory_pressure')
    f.host.setVisible(true)
    await f.runtime.withSuspended(async () => {
      await expect(f.runtime.startTask(input)).rejects.toThrow('agent_task_schedule_mutation_suspended')
    })
    expect(f.start).not.toHaveBeenCalled()
    expect(f.resources.assertAdmission).toThrow('memory_pressure')
    await f.runtime.plans.save(plan, undefined, { now: f.time.now })
    f.time.now = firstDueAt
    await f.runtime.start(true)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.resources.assertAdmission).toThrow('memory_pressure')
    expect(await f.rows()).toMatchObject([{ state: 'failed', reason: 'preparation-failed' }])
  } finally { f.host.stop(); await f.close() }
})

test('manual start forwards the complete public input and admission receipt without starting the scheduler', async () => {
  const f = fixture()
  const input: Parameters<AgentTaskRuntime['start']>[0] = {
    conversationId: plan.conversationId, agentId: plan.agentId, text: ' Synthetic manual request ',
    background: true, taskKind: 'artifact',
  }
  const accepted = run('manual-forwarded', 'running')
  f.start.mockResolvedValueOnce(accepted)
  try {
    await expect(f.runtime.startTask(input)).resolves.toBe(accepted)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.start.mock.calls[0]).toEqual([input])
    expect(f.start.mock.calls[0][0]).toBe(input)
    expect(f.provider.get).not.toHaveBeenCalled()
    expect(f.timers).toEqual([])
  } finally { await f.close() }
})

test('a same-turn manual admission is registered before reset and rejects new starts throughout drain and clear', async () => {
  const f = fixture(), admission = deferred(), clearEntered = deferred(), finishClear = deferred()
  const input: Parameters<AgentTaskRuntime['start']>[0] = {
    conversationId: plan.conversationId, agentId: plan.agentId, text: 'Synthetic pending preparation',
    background: false, taskKind: 'research',
  }
  const accepted = run('manual-pending', 'running')
  let clearing = false
  f.start.mockImplementationOnce(async () => { await admission.promise; return accepted })
  // No await between these calls: registration must precede the queued public start.
  const starting = f.runtime.startTask(input)
  const reset = f.runtime.withSuspended(async () => {
    clearing = true
    clearEntered.resolve()
    await finishClear.promise
    await f.runtime.clearData()
    return 'reset-finished'
  })
  try {
    await flush()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(clearing).toBe(false)
    await expect(f.runtime.startTask({ ...input, text: 'Must not start during drain' })).rejects.toThrow('suspended')
    expect(f.start).toHaveBeenCalledTimes(1)

    admission.resolve()
    await expect(starting).resolves.toBe(accepted)
    expect(await Promise.race([clearEntered.promise.then(() => 'clearing'), reset.then(() => 'finished')])).toBe('clearing')
    await expect(f.runtime.startTask({ ...input, text: 'Must not start during clear' })).rejects.toThrow('suspended')
    expect(f.start).toHaveBeenCalledTimes(1)

    finishClear.resolve()
    await expect(reset).resolves.toBe('reset-finished')
    const freshInput = { ...input, text: 'Fresh explicit request after reset' }
    const fresh = run('manual-after-reset', 'running')
    f.start.mockResolvedValueOnce(fresh)
    await expect(f.runtime.startTask(freshInput)).resolves.toBe(fresh)
    expect(f.start).toHaveBeenCalledTimes(2)
    expect(f.start).toHaveBeenLastCalledWith(freshInput)
  } finally {
    admission.resolve(); finishClear.resolve()
    await Promise.allSettled([starting, reset])
    await f.close()
  }
})

test('reset waits for public manual admission but not the already accepted synthetic model lifetime', async () => {
  const f = fixture(), finishModel = deferred()
  const input: Parameters<AgentTaskRuntime['start']>[0] = {
    conversationId: plan.conversationId, agentId: plan.agentId, text: 'Synthetic accepted manual task',
  }
  const accepted = run('manual-with-running-model', 'running')
  let modelFinished = false, modelWork: Promise<void> | undefined
  f.start.mockImplementationOnce(async () => {
    f.runs.set(accepted.id, accepted)
    // Public start acknowledges admission; this independent worker is not a new executor.
    modelWork = finishModel.promise.then(() => {
      modelFinished = true
      f.runs.set(accepted.id, run(accepted.id, 'succeeded'))
    })
    return accepted
  })
  try {
    await expect(f.runtime.startTask(input)).resolves.toBe(accepted)
    let clearing = false
    await expect(f.runtime.withSuspended(async () => {
      clearing = true
      await f.runtime.clearData()
      return 'cleared-after-admission'
    })).resolves.toBe('cleared-after-admission')
    expect(clearing).toBe(true)
    expect(modelFinished).toBe(false)
    expect(f.runs.get(accepted.id)?.status).toBe('running')
    expect(f.start).toHaveBeenCalledTimes(1)
  } finally {
    finishModel.resolve()
    await modelWork
    await f.close()
  }
})

test('a refused manual start releases the reset drain, preserves its failure and permits a later explicit start', async () => {
  const f = fixture(), admission = deferred()
  const input: Parameters<AgentTaskRuntime['start']>[0] = {
    conversationId: plan.conversationId, agentId: plan.agentId, text: 'Synthetic refused preparation',
  }
  const failure = new Error('Synthetic manual preparation refusal')
  let clearing = false
  f.start.mockImplementationOnce(async () => { await admission.promise; throw failure })
  const starting = f.runtime.startTask(input)
  const reset = f.runtime.withSuspended(async () => {
    clearing = true
    await f.runtime.clearData()
  })
  try {
    await flush()
    expect(clearing).toBe(false)
    admission.resolve()
    await expect(starting).rejects.toBe(failure)
    await expect(reset).resolves.toBeUndefined()
    expect(clearing).toBe(true)
    expect(f.onError).not.toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledTimes(1)

    const fresh = run('manual-after-refusal', 'running')
    f.start.mockResolvedValueOnce(fresh)
    await expect(f.runtime.startTask(input)).resolves.toBe(fresh)
    expect(f.start).toHaveBeenCalledTimes(2)
  } finally {
    admission.resolve()
    await Promise.allSettled([starting, reset])
    await f.close()
  }
})

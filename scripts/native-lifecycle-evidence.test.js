const { DatabaseSync } = require('node:sqlite')
const { createAssistantRuntime, createSqliteAssistantRunPersistence } = require('../src/modules/assistant-runtime')
const { createProviderRemoteCompactLifecycle } = require('../src/modules/providers/providerRemoteCompactLifecycle')
const { createProviderCompactStateRepository } = require('../src/modules/providers/providerCompactStateRepository')
const { assertQualificationLifecycleSeed, assertQualificationLifecycleBaseline, assertQualificationLifecycleRecovery } = require('./native-availability-qualification')

// Run the isolated commands against real run and continuation persistence.
// No provider, native file or user data access.
const native = new DatabaseSync(':memory:')
let tail = Promise.resolve()
const db = {
  async exec(sql) { native.exec(sql) },
  async run(sql, args = []) {
    const result = native.prepare(sql).run(...args)
    return { changes: result.changes, lastInsertRowId: result.lastInsertRowid }
  },
  async getFirst(sql, args = []) { return native.prepare(sql).get(...args) ?? null },
  async getAll(sql, args = []) { return native.prepare(sql).all(...args) },
  transaction(work) {
    // lifecycle-inspect reads the two snapshots concurrently on one connection.
    const task = tail.then(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const value = await work(db); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    })
    tail = task.then(() => undefined, () => undefined)
    return task
  },
}
const provider = { get: async () => db }
const compactDb = new DatabaseSync(':memory:')
const compactStore = createProviderCompactStateRepository({ openDatabase: async () => ({
  execAsync: async sql => compactDb.exec(sql),
  runAsync: async (sql, ...args) => compactDb.prepare(sql).run(...args),
  getAllAsync: async (sql, ...args) => compactDb.prepare(sql).all(...args),
}) })
const compactLifecycle = createProviderRemoteCompactLifecycle({
  saveCompactState: compactStore.saveCompactState, listActiveCompactStates: compactStore.listActiveCompactStates,
  now: Date.now, recordCompactUsage: input => ({ id: 'usage', createdAt: Date.now(), ...input }),
  emitRuntimeEvent: async () => {},
})
const { NativeModules } = require('react-native')
beforeAll(() => { NativeModules.Stage9 = { packageName: 'com.islemind.stage9' } })
afterAll(() => { delete NativeModules.Stage9 })
jest.doMock('../src/platform/storage', () => ({ createExpoSqliteDatabaseProvider: () => provider }))
jest.doMock('../src/bootstrap/conversationPersistence', () => ({ conversationPersistence: { save: async () => {}, loadRecord: async () => undefined } }))
jest.doMock('../src/bootstrap/documentLibrary', () => ({ documentLibrary: { create: async () => ({ id: 'document' }) } }))
jest.doMock('../src/bootstrap/providerRemoteCompactLifecycle', () => ({ providerRemoteCompactLifecycle: compactLifecycle }))
jest.doMock('../src/bootstrap/providerCompactStateRepository', () => ({ providerCompactStateRepository: compactStore }))
const { nativeLifecycleEvidence: command } = require('./native-lifecycle-evidence')
const copy = value => JSON.parse(JSON.stringify(value))
const runIds = ['local-qualification-interrupted', 'local-qualification-cancelled']
const inspect = async (ids = runIds) => copy((await command('lifecycle-inspect', { runIds: ids })).runs)
function recover() {
  return createAssistantRuntime({ persistence: createSqliteAssistantRunPersistence(provider), clock: { now: Date.now },
    ids: { next: () => { throw new Error('Unexpected new run') } },
    providerGateway: { describe: () => undefined, async *stream() { throw new Error('Unexpected provider') } },
  }).recoverInterruptedRuns()
}

let baseline, before, after
beforeAll(async () => {
  const started = []
  for (const id of runIds) started.push(await command('lifecycle-start-run', { id }))
  const cancelled = await command('lifecycle-cancel-run', { id: runIds[1] })
  baseline = copy({ runIds, started, cancelled, text: started[0].checkpoint.outputText })
  before = await inspect()
  expect(await recover()).toMatchObject({ ok: true, value: [{ id: runIds[0], status: 'failed', failure: { code: 'interrupted' } }] })
  after = await inspect()
})
afterAll(() => { native.close(); compactDb.close() })

test.each([undefined, 'manual', '  '])('a launch without a unique identity (%s) cannot seed recovery', async runId => {
  NativeModules.Stage9.runId = runId
  await expect(command('lifecycle-seed', {})).rejects.toThrow(/launch ID/)
})

test('a failed continuation write cannot acknowledge an earlier launch, even if its active row survives', async () => {
  NativeModules.Stage9.runId = 'first-launch'
  const first = copy(await command('lifecycle-seed', {}))
  NativeModules.Stage9.runId = 'second-launch'
  compactDb.exec(`CREATE TRIGGER reject_continuation BEFORE INSERT ON compact_states
    BEGIN SELECT RAISE(ABORT, 'synthetic continuation write failure'); END`)
  try { await expect(command('lifecycle-seed', {})).rejects.toThrow(/continuation/) }
  finally { compactDb.exec('DROP TRIGGER reject_continuation') }
  expect(copy(await command('lifecycle-inspect', {})).compact).toEqual(first.compact)
  const second = copy(await command('lifecycle-seed', {}))
  assertQualificationLifecycleSeed('second-launch', second)
  expect(() => assertQualificationLifecycleSeed('second-launch', first)).toThrow(/continuation/)
  const mixed = copy(second)
  mixed.compact.previousFragments = first.compact.previousFragments
  expect(() => assertQualificationLifecycleSeed('second-launch', mixed)).toThrow(/continuation/)
  NativeModules.Stage9.runId = 'after-restart'
  expect(copy(await command('lifecycle-inspect', {})).compact).toEqual(second.compact)
})

test('the isolated Harness preserves cancellation and appends only one interruption on fresh recovery', async () => {
  assertQualificationLifecycleBaseline(baseline, before)
  assertQualificationLifecycleRecovery(before, after)
  expect(await recover()).toEqual({ ok: true, value: [] })
  expect(await inspect()).toEqual(after)
})

test.each([
  ['wrong start identity', (ack) => { ack.started[1].id = runIds[0] }],
  ['wrong checkpoint', (ack) => { ack.text += 'lost' }],
  ['missing cancellation acknowledgement', (ack) => { ack.cancelled = ack.started[1] }],
  ['cancellation not committed until restart', (ack, rows) => {
    rows[1].journal.pop(); rows[1].run.status = 'running'; rows[1].run.journalSequence--; ack.cancelled = rows[1].run
  }],
  ['journal from another run', (_, rows) => { rows[1].journal[2].runId = runIds[0] }],
  ['duplicate sequence', (_, rows) => { rows[0].journal[1].sequence = 1 }],
  ['wrong event', (_, rows) => { rows[1].journal[3].type = 'run.paused' }],
])('pre-kill evidence rejects %s', (_, mutate) => {
  const ack = copy(baseline), rows = copy(before)
  mutate(ack, rows)
  expect(() => assertQualificationLifecycleBaseline(ack, rows)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
})

test.each([
  ['missing terminal event', rows => { rows[0].journal.pop() }],
  ['repeated terminal event', rows => { rows[0].journal.push({ ...rows[0].journal.at(-1), sequence: ++rows[0].run.journalSequence }) }],
  ['changed prefix', rows => { rows[0].journal[0].occurredAt++ }],
  ['changed checkpoint', rows => { rows[0].run.checkpoint.streamEventCount++ }],
  ['changed cancellation', rows => { rows[1].run.completedAt++ }],
  ['wrong interruption', rows => { rows[0].journal.at(-1).data.recovery = 'other' }],
  ['wrong final sequence', rows => { rows[0].run.journalSequence++ }],
])('first restart rejects %s', (_, mutate) => {
  const rows = copy(after)
  mutate(rows)
  expect(() => assertQualificationLifecycleRecovery(before, rows)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
})

test('a failed terminal write is not a cancellation acknowledgement, even when restart can finish it', async () => {
  const id = 'local-qualification-partial'
  await command('lifecycle-start-run', { id })
  native.exec(`CREATE TRIGGER fail_terminal BEFORE INSERT ON assistant_run_journal WHEN NEW.type = 'run.cancelled'
    BEGIN SELECT RAISE(ABORT, 'synthetic terminal write failure'); END`)
  try { await expect(command('lifecycle-cancel-run', { id })).rejects.toThrow(/persisted/) }
  finally { native.exec('DROP TRIGGER fail_terminal') }
  const [partial] = await inspect([id])
  expect(partial.run.status).toBe('running')
  expect(partial.journal.at(-1).type).toBe('run.cancellation-requested')
  expect(await recover()).toMatchObject({ ok: true, value: [{ id, status: 'cancelled' }] })
})

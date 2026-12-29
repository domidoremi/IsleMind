const { DatabaseSync } = require('node:sqlite')
const { mkdtempSync, rmdirSync, unlinkSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { agentDefinitionDigest, createAssistantRuntime, createSqliteAgentDefinitionRepository, createSqliteAssistantRunPersistence } = require('../src/modules/assistant-runtime')
const { createSqliteConversationRepository } = require('../src/modules/conversations')
const { createSqliteDocumentRepository } = require('../src/modules/documents')
const { createProviderRemoteCompactLifecycle } = require('../src/modules/providers/providerRemoteCompactLifecycle')
const { createProviderCompactStateRepository } = require('../src/modules/providers/providerCompactStateRepository')
const { assertQualificationLifecycleSeed, assertQualificationLifecycleBaseline, assertQualificationLifecycleRecovery,
  assertQualificationLifecycleSchedule, assertQualificationScheduleStarts, waitForStoppedSchedule, assertQualificationRestartSchedule,
  assertAdmittedSchedule, assertAdmittedScheduleRecovery, assertAdmittedScheduleCancellation, collectAdmittedScheduleRecovery,
  assertQualificationLifecycleRead, assertQualificationLifecycleData,
  waitForBackgroundSchedule, assertQualificationBackgroundSchedule } = require('./native-availability-qualification')

// The continuation store owns another connection to the same application file.
// No provider, native file or user data access.
const directory = mkdtempSync(join(tmpdir(), 'islemind-lifecycle-'))
const file = join(directory, 'fixture.db')
const { native, provider } = require('./native-lifecycle-sqlite-fixture').lifecycleSqliteFixture(file)
const compactDb = new DatabaseSync(file)
function openStores() {
  for (const db of [native, compactDb]) {
    if (!db.isOpen) db.open()
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;')
  }
}
function closeStores() {
  for (const db of [native, compactDb]) if (db.isOpen) db.close()
}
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
const { AppState, NativeModules } = require('react-native')
const launchId = 'activity-launch'
beforeAll(() => { NativeModules.Stage9 = { packageName: 'com.islemind.stage9', runId: launchId } })
afterAll(() => { delete NativeModules.Stage9 })
jest.doMock('../src/platform/storage', () => ({ ...jest.requireActual('../src/platform/storage'), createExpoSqliteDatabaseProvider: () => provider }))
const agents = createSqliteAgentDefinitionRepository(provider)
const definition = jest.fn(agents.get)
jest.doMock('../src/bootstrap/agentDefinitionManagement', () => ({ agentDefinitionManagement: { get: definition, save: agents.save } }))
jest.doMock('../src/bootstrap/agentTaskRuntime', () => ({ agentTaskRuntime: {} }))
jest.doMock('../src/bootstrap/agentTaskScheduleFeedback', () => ({ reportAgentTaskScheduleFailure: jest.fn() }))
const scheduling = require('../src/bootstrap/agentTaskScheduling')
jest.doMock('../src/bootstrap/conversationPersistence', () => ({ conversationPersistence: createSqliteConversationRepository(provider) }))
jest.doMock('../src/bootstrap/documentLibrary', () => ({ documentLibrary: createSqliteDocumentRepository({
  databaseProvider: provider, createId: randomUUID, now: Date.now,
}) }))
jest.doMock('../src/bootstrap/providerRemoteCompactLifecycle', () => ({ providerRemoteCompactLifecycle: compactLifecycle }))
jest.doMock('../src/bootstrap/providerCompactStateRepository', () => ({ providerCompactStateRepository: compactStore }))
const { nativeLifecycleEvidence: command, armBackgroundSchedule, readRestartScheduleBoundary } = require('./native-lifecycle-evidence')
const copy = value => JSON.parse(JSON.stringify(value))
const runIds = ['local-qualification-interrupted', 'local-qualification-cancelled']
const inspect = async (ids = runIds) => copy((await command('lifecycle-inspect', { runIds: ids })).runs)
function recover() {
  return createAssistantRuntime({ persistence: createSqliteAssistantRunPersistence(provider), clock: { now: Date.now },
    ids: { next: () => { throw new Error('Unexpected new run') } },
    providerGateway: { describe: () => undefined, async *stream() { throw new Error('Unexpected provider') } },
  }).recoverInterruptedRuns()
}

let seed, reopened, baseline, before, after
beforeAll(async () => {
  openStores()
  seed = copy(await command('lifecycle-seed', {}))
  const started = []
  for (const id of runIds) started.push(await command('lifecycle-start-run', { id }))
  const cancelled = await command('lifecycle-cancel-run', { id: runIds[1] })
  baseline = copy({ runIds, started, cancelled, text: seed.conversation.messages[0].content })
  before = await inspect()
  closeStores()
  openStores()
  expect(await recover()).toMatchObject({ ok: true, value: [{ id: runIds[0], status: 'failed', failure: { code: 'interrupted' } }] })
  after = await inspect()
  reopened = copy(await command('lifecycle-inspect', { documentId: seed.document.id }))
})
afterAll(() => {
  closeStores()
  unlinkSync(file)
  rmdirSync(directory)
})

test('the conversation, document and continuation survive reopening both SQLite connections', () => {
  assertQualificationLifecycleSeed(launchId, seed)
  assertQualificationLifecycleData(seed, reopened)
  expect(reopened.document.body).toBe(baseline.text)
})

test.each([
  ['missing', value => { value.compactRows = [] }],
  ['duplicated', value => { value.compactRows.push({ ...value.compactRows[0], id: 'duplicate' }) }],
  ['another session', value => { value.compactRows[0].sessionId = 'other' }],
  ['another provider', value => { value.compactRows[0].providerId = 'other' }],
  ['another message', value => { value.compactRows[0].sourceMessageEndIndex++ }],
  ['lost fragments', value => { value.compactRows[0].contextFragmentIdentitiesJson = '[]' }],
])('a matching continuation projection cannot hide a changed SQLite row: %s', (_, mutate) => {
  const value = copy(reopened)
  mutate(value)
  expect(() => assertQualificationLifecycleData(seed, value)).toThrow(/continuation/i)
})

test.each([
  ['empty document', value => { value.document.body = '' }],
  ['changed cancellation', value => { value.conversation.messages[0].status = 'completed' }],
  ['wrong conversation', value => { value.conversation.id = 'another-chat' }],
  ['same normalized text on both sides', value => {
    value.document.body = value.conversation.messages[0].content = baseline.text.normalize('NFC')
  }],
])('a consistent readback is insufficient for %s', (_, mutate) => {
  const value = copy(seed)
  mutate(value)
  expect(() => assertQualificationLifecycleSeed(launchId, value)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
})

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
  expect(() => assertQualificationLifecycleSeed('second-launch', { ...second, document: first.document })).toThrow(/document/)
  expect(() => assertQualificationLifecycleSeed('second-launch', { ...second, conversation: first.conversation })).toThrow(/conversation/)
  expect(() => assertQualificationLifecycleSeed('second-launch', first)).toThrow(/continuation/)
  const mixed = copy(second)
  mixed.compact.previousFragments = first.compact.previousFragments
  expect(() => assertQualificationLifecycleSeed('second-launch', mixed)).toThrow(/continuation/)
  NativeModules.Stage9.runId = 'after-restart'
  closeStores()
  openStores()
  const snapshot = copy(await command('lifecycle-inspect', { documentId: second.document.id }))
  expect(snapshot.compactRows.map(row => row.responseId)).toContain(first.compact.previousResponseId)
  assertQualificationLifecycleData(second, snapshot)
})

test('the isolated Harness preserves cancellation and appends only one interruption on fresh recovery', async () => {
  assertQualificationLifecycleBaseline(baseline, before)
  assertQualificationLifecycleRecovery(before, after)
  expect(await recover()).toEqual({ ok: true, value: [] })
  expect(await inspect()).toEqual(after)
})

test.each([
  ['wrong start identity', (ack) => { ack.started[1].id = runIds[0] }],
  ['start bound to the other context', ack => { ack.started[1].contextSnapshotId = ack.started[0].contextSnapshotId }],
  ['cancellation bound to the other reply', (ack, rows) => {
    ack.cancelled.responseMessageId = rows[1].run.responseMessageId = ack.started[0].responseMessageId
  }],
  ['creation logged against the other reply', (_, rows) => {
    rows[0].journal[0].data.responseMessageId = rows[1].run.responseMessageId
  }],
  ['consistently wrong conversation', (ack, rows) => {
    ack.started[0].conversationId = rows[0].run.conversationId = rows[0].journal[0].data.conversationId = 'another-chat'
  }],
  ['wrong checkpoint', (ack) => { ack.text += 'lost' }],
  ['missing cancellation acknowledgement', (ack) => { ack.cancelled = ack.started[1] }],
  ['cancellation not committed until restart', (ack, rows) => {
    rows[1].journal.pop(); rows[1].run.status = 'running'; rows[1].run.journalSequence--; ack.cancelled = rows[1].run
  }],
  ['journal from another run', (_, rows) => { rows[1].journal[2].runId = runIds[0] }],
  ['duplicate sequence', (_, rows) => { rows[0].journal[1].sequence = 1 }],
  ['wrong event', (_, rows) => { rows[1].journal[3].type = 'run.paused' }],
  ['wrong cancellation output length', (_, rows) => { rows[1].journal.at(-1).data.outputLength = 0 }],
  ['missing cancellation event count', (_, rows) => { delete rows[1].journal.at(-1).data.streamEventCount }],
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
  ['wrong interrupted output length', rows => { rows[0].journal.at(-1).data.outputLength = 0 }],
  ['missing interrupted event count', rows => { delete rows[0].journal.at(-1).data.streamEventCount }],
  ['wrong final sequence', rows => { rows[0].run.journalSequence++ }],
])('first restart rejects %s', (_, mutate) => {
  const rows = copy(after)
  mutate(rows)
  expect(() => assertQualificationLifecycleRecovery(before, rows)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
})

test('a failed terminal write is not a cancellation acknowledgement, even when restart can finish it', async () => {
  NativeModules.Stage9.runId = 'partial-cancellation'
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

describe('isolated once schedule across lifecycle reads', () => {
  const runtime = require('../src/bootstrap/agentTaskRuntime')
  const scheduleLaunchId = randomUUID()
  const previousState = AppState.currentState
  const start = jest.fn()
  const onError = jest.fn()
  let owner, created, receipt, time = Date.now()
  async function mount(autoAdvance = true, scheduleProvider = provider) {
    const attempts = []
    runtime.readStage9MissingStarts = () => [...attempts]
    start.mockImplementation(async ({ agentId, conversationId, text, background }, { runId, agentRevision, agentDefinitionDigest: digest, analysisOnly, onPreparationRejected }) => {
      const source = agentId.startsWith('local-qualification-source-agent-')
      const matchesTask = conversationId === agentId.replace(source ? '-agent-' : '-missing-', '-absent-chat-') && text === 'Offline schedule qualification'
      attempts.push({ agentId, at: time, runId, agentRevision, analysisOnly, matchesTask, appState: AppState.currentState, background: !!background,
        ...(source && { agentDefinitionDigest: digest }) })
      if (source) {
        const agent = await agents.get(agentId)
        expect(agentDefinitionDigest(agent)).toBe(digest)
        expect(await require('../src/bootstrap/conversationPersistence').conversationPersistence.loadRecord(conversationId)).toBeUndefined()
        onPreparationRejected?.('conversation-unavailable')
        throw new Error('Synthetic missing conversation')
      }
      onPreparationRejected?.('agent-unavailable')
      throw new Error('Synthetic missing Agent')
    })
    owner = scheduling.createAgentTaskScheduling({ provider: scheduleProvider, tasks: { start, get: async () => undefined,
      subscribe: () => () => {}, listRunControlStates: async () => [] },
      clock: { now: () => time }, ids: { next: kind => kind + '-' + randomUUID() }, onError,
      setTimer(callback, delay) {
        if (!autoAdvance) return { cancel() {} }
        const handle = setImmediate(() => { time += delay; callback() })
        return { cancel: () => clearImmediate(handle) }
      },
    })
    scheduling.agentTaskScheduling = owner
    await owner.start(true)
  }
  const read = async () => copy(await command('lifecycle-inspect', { scheduleLaunchId }))
  const originalOwner = scheduling.agentTaskScheduling
  beforeAll(async () => {
    AppState.currentState = 'active'
    Object.assign(NativeModules.Stage9, { mode: 'bench', runId: randomUUID() })
    expect(await command('lifecycle-schedule-preflight', {})).toEqual({ idle: true })
    Object.assign(NativeModules.Stage9, { mode: 'app', runId: scheduleLaunchId })
    await mount()
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => time)
    try { created = copy(await command('lifecycle-schedule', {})) }
    finally { clock.mockRestore() }
    receipt = (await read()).schedule
  })
  afterAll(() => {
    owner?.stop()
    delete runtime.readStage9MissingStarts
    scheduling.agentTaskScheduling = originalOwner
    AppState.currentState = previousState
  })
  test('natural timer, foreground return and fresh SQLite owners keep one pre-admission failure', async () => {
    assertQualificationLifecycleSchedule(scheduleLaunchId, created, receipt)
    assertQualificationScheduleStarts(await read(), [created.plan])
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ agentId: created.plan.agentId }),
      expect.objectContaining({ analysisOnly: true, runId: receipt.latest.claim.runId }))
    await owner.setForeground(false)
    await owner.setForeground(true)
    const returned = await read()
    expect(returned.schedule).toEqual(receipt)
    assertQualificationScheduleStarts(returned, [created.plan])
    for (let i = 0; i < 3; i++) {
      owner.stop()
      closeStores()
      openStores()
      NativeModules.Stage9.runId = randomUUID()
      await mount()
      const snapshot = await read()
      expect(snapshot.schedule).toEqual(receipt)
      assertQualificationScheduleStarts(snapshot, [])
    }
    expect(start).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })
  test.each([
    ['wrong launch', value => { value.plan.id = 'old-plan' }],
    ['unconsumed schedule', value => { value.plan.nextDueAt = value.plan.firstDueAt }],
    ['duplicate claim', value => { value.claimCount++ }],
    ['different occurrence', value => { value.latest.occurrence.dueAt++ }],
    ['missing result', value => { delete value.latest }],
    ['uncertain dispatch', value => { value.latest.claim.state = 'dispatching' }],
    ['pending observation', value => { value.latest.observationPending = true }],
    ['missing failure reason', value => { value.latest.reason = null }],
    ['generic failure instead of a missing Agent', value => { value.latest.reason = 'preparation-failed' }],
    ['unexpected Harness run', value => { value.hasRun = true }],
    ['unexpected journal', value => { value.journalLength++ }],
  ])('a stable snapshot is insufficient for %s', (_, change) => {
    const value = copy(receipt)
    change(value)
    expect(() => assertQualificationLifecycleSchedule(scheduleLaunchId, { ...created, latest: value.latest }, value))
      .toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
  })
  test('a second valid-looking settlement cannot replace the acknowledged claim or run', () => {
    const value = copy(receipt)
    value.latest.claim.runId = 'scheduled-run-' + randomUUID()
    expect(() => assertQualificationLifecycleSchedule(scheduleLaunchId, created, value)).toThrow(/acknowledged/)
    expect(() => assertQualificationLifecycleSchedule(randomUUID(), created, receipt)).toThrow(/stale/)
    expect(() => assertQualificationLifecycleSchedule(scheduleLaunchId, { ...created, observedAt: created.requestedAt }, receipt)).toThrow(/before/)
  })
  test('preflight refuses other work without claiming it, including a non-terminal dispatch', async () => {
    owner.stop()
    NativeModules.Stage9.mode = 'bench'
    expect(await command('lifecycle-schedule-preflight', {})).toEqual({ idle: true })
    native.exec('SAVEPOINT remaining')
    try {
      native.exec('UPDATE agent_task_execution_plans SET nextDueAt = 1')
      await expect(command('lifecycle-schedule-preflight', {})).rejects.toThrow(/pending/)
      native.exec("UPDATE agent_task_execution_plans SET nextDueAt = NULL; UPDATE agent_task_schedule_claims SET state = 'running'")
      await expect(command('lifecycle-schedule-preflight', {})).rejects.toThrow(/pending/)
    } finally { native.exec('ROLLBACK TO remaining; RELEASE remaining'); NativeModules.Stage9.mode = 'app' }
    expect((await read()).schedule).toEqual(receipt)
  })
  test('no network, bench, background, absent launch identity or existing Agent can seed a schedule', async () => {
    const stage = NativeModules.Stage9
    const original = { ...stage }
    try {
      for (const change of [{ packageName: 'com.islemind.stage9.network' }, { mode: 'bench' }, { runId: 'manual' }]) {
        Object.assign(stage, original, change)
        await expect(command('lifecycle-schedule', {})).rejects.toThrow()
        await expect(command('lifecycle-schedule-missing-source', {})).rejects.toThrow(/foreground|launch ID/)
        await expect(armBackgroundSchedule()).rejects.toThrow()
        await expect(readRestartScheduleBoundary(randomUUID())).rejects.toThrow()
      }
      Object.assign(stage, original)
      AppState.currentState = 'background'
      await expect(command('lifecycle-schedule', {})).rejects.toThrow(/foreground/)
      await expect(command('lifecycle-schedule-missing-source', {})).rejects.toThrow(/foreground/)
      await expect(armBackgroundSchedule()).rejects.toThrow(/foreground/)
      AppState.currentState = 'active'
      definition.mockResolvedValueOnce({ revision: 1 })
      await expect(command('lifecycle-schedule', {})).rejects.toThrow(/already exists/)
      expect(native.prepare('SELECT COUNT(*) AS n FROM agent_task_execution_plans').get().n).toBe(1)
    } finally { Object.assign(stage, original); AppState.currentState = 'active' }
  })
  test('a saved Agent with a missing source keeps a distinct pre-admission receipt after return and restart', async () => {
    owner.stop()
    start.mockClear()
    const runId = NativeModules.Stage9.runId = randomUUID()
    await mount()
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => time)
    let control, missing
    try {
      control = copy(await command('lifecycle-schedule', {}))
      missing = copy(await command('lifecycle-schedule-missing-source', {}))
      await expect(command('lifecycle-schedule-missing-source', {})).rejects.toThrow(/already exists/)
    } finally { clock.mockRestore() }
    const inspect = async () => copy(await command('lifecycle-inspect', { scheduleLaunchId: runId, sourceScheduleLaunchId: runId }))
    const result = await inspect(), plans = [control.plan, missing.plan]
    assertQualificationLifecycleSchedule(runId, control, result.schedule)
    assertQualificationLifecycleSchedule(runId, missing, result.sourceSchedule, 'source')
    assertQualificationScheduleStarts(result, plans)
    expect(result.sourceSchedule.latest.reason).toBe('conversation-unavailable')
    const saved = await agents.get(missing.plan.agentId)
    expect(missing.plan.agentDefinitionDigest).toBe(agentDefinitionDigest(saved))
    for (const change of [value => { value.latest.reason = 'agent-unavailable' }, value => { value.latest.reason = 'preparation-failed' },
      value => { value.hasRun = true }, value => { value.journalLength = 1 }, value => { value.claimCount = 2 },
      value => { value.sourceBinding.sourceAbsent = false }, value => { value.sourceBinding.agentDefinitionDigest = 'f'.repeat(64) }]) {
      const value = copy(result.sourceSchedule)
      change(value)
      expect(() => assertQualificationLifecycleSchedule(runId, { ...missing, latest: value.latest }, value, 'source')).toThrow(/pre-admission/)
    }
    const duplicate = copy(result)
    duplicate.sourceSchedule.latest.claim.id = result.schedule.latest.claim.id
    expect(() => assertQualificationScheduleStarts(duplicate, plans)).toThrow(/duplicate/i)
    await owner.setForeground(false)
    await owner.setForeground(true)
    const returned = await inspect()
    expect(returned.sourceSchedule).toEqual(result.sourceSchedule)
    assertQualificationScheduleStarts(returned, plans)
    owner.stop()
    closeStores()
    openStores()
    NativeModules.Stage9.runId = randomUUID()
    await mount()
    const reopened = await inspect()
    expect(reopened.sourceSchedule).toEqual(result.sourceSchedule)
    assertQualificationScheduleStarts(reopened, [])
    expect(start).toHaveBeenCalledTimes(2)
    definition.mockResolvedValueOnce({ ...saved, instructions: 'Different Agent' })
    await expect(inspect()).rejects.toThrow(/source binding/)
    expect(onError).not.toHaveBeenCalled()
  })
  test('a deadline crossed in the same background process remains unclaimed until the foreground return', async () => {
    owner.stop()
    start.mockClear()
    const runId = NativeModules.Stage9.runId = randomUUID()
    await mount(false)
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => time)
    let probe
    try { probe = await armBackgroundSchedule() }
    finally { clock.mockRestore() }
    const armed = copy(probe.armed)
    const startup = { runId, pid: 42, uptimeMs: 900, processElapsedMs: 30 }
    const event = (state, at) => ({ runId, processStartUptimeMs: 870, state, at })
    const prior = [event('active', time - 100)], hidden = [...prior, event('background', time + 50)]
    AppState.currentState = 'background'
    await owner.setForeground(false)
    time += 1200
    const window = await waitForBackgroundSchedule(startup, armed, prior, hidden, {
      shell(cmd) {
        if (cmd === 'date +%s') return String(Math.floor(time / 1000))
        expect(cmd).toBe('pidof com.islemind.stage9 2>&1; echo status=$?')
        return '42\nstatus=0'
      },
      async sleep(delay) { time += delay }, readLifecycle: () => copy(hidden),
    })
    expect(window.before + 999).toBeLessThan(armed.plan.firstDueAt)
    expect(window.after).toBeGreaterThanOrEqual(armed.plan.firstDueAt)
    expect(start).not.toHaveBeenCalled()
    AppState.currentState = 'active'
    const active = event('active', time)
    const priorStarts = jest.spyOn(runtime, 'readStage9MissingStarts')
      .mockReturnValueOnce([{ agentId: created.plan.agentId }, { agentId: armed.plan.agentId }])
      .mockReturnValueOnce([{ agentId: created.plan.agentId }])
    let read
    try {
      expect((await probe.readBoundary()).startAttempts).toBe(1)
      read = probe.readBoundary()
      expect(priorStarts).toHaveBeenCalledTimes(2)
    } finally { priorStarts.mockRestore() }
    const resumed = owner.setForeground(true)
    const inspect = async () => copy(await command('lifecycle-inspect', { backgroundScheduleLaunchId: runId }))
    const value = { lifecycle: [...hidden, active], observedPids: ['42'], scheduleReturn: { event: active, ...copy(await read) },
      ...await inspect() }
    await resumed
    assertQualificationBackgroundSchedule(startup, armed, hidden, value)
    assertQualificationScheduleStarts(value, [armed.plan])
    expect(value.missingAgentStarts[0].at).toBe(active.at)
    // The same process can have already served the foreground control plan.
    const control = { ...value.missingAgentStarts[0], agentId: created.plan.agentId, at: created.observedAt,
      runId: receipt.latest.claim.runId }
    const combined = { ...value, schedule: receipt, missingAgentStarts: [control, ...value.missingAgentStarts] }
    assertQualificationScheduleStarts(combined, [created.plan, armed.plan])
    assertQualificationBackgroundSchedule(startup, armed, hidden, combined)
    for (const field of ['id', 'runId']) {
      const duplicate = copy(combined)
      duplicate.backgroundSchedule.latest.claim[field] = receipt.latest.claim[field]
      duplicate.missingAgentStarts[1].runId = duplicate.backgroundSchedule.latest.claim.runId
      assertQualificationBackgroundSchedule(startup, armed, hidden, duplicate)
      expect(() => assertQualificationScheduleStarts(duplicate, [created.plan, armed.plan])).toThrow(/duplicate/i)
    }
    const early = copy(combined)
    early.missingAgentStarts[1].at = active.at - 1
    expect(early.missingAgentStarts[1].at).toBeGreaterThanOrEqual(window.dueAt)
    expect(() => assertQualificationBackgroundSchedule(startup, armed, hidden, early)).toThrow(/before.*foreground/i)
    for (const change of [v => { v.scheduleReturn.row.claimCount++ }, v => { v.scheduleReturn.row.nextDueAt = null },
      v => { delete v.scheduleReturn.startAttempts }, v => { v.scheduleReturn.startAttempts = 1 },
      v => { v.scheduleReturn.row.revision++ }, v => { v.scheduleReturn.event.processStartUptimeMs++ },
      v => { delete v.scheduleReturn }, v => { v.lifecycle.splice(-1, 0, active, hidden.at(-1)) },
      v => { v.lifecycle.at(-1).at = v.scheduleReturn.event.at = window.dueAt - 1 },
      v => { v.backgroundSchedule.claimCount++ }, v => { v.backgroundSchedule.hasRun = true }]) {
      const invalid = copy(value)
      change(invalid)
      expect(() => assertQualificationBackgroundSchedule(startup, armed, hidden, invalid)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
    }
    await owner.setForeground(false)
    await owner.setForeground(true)
    expect((await inspect()).backgroundSchedule).toEqual(value.backgroundSchedule)
    owner.stop()
    closeStores()
    openStores()
    NativeModules.Stage9.runId = randomUUID()
    await mount(false)
    const reopened = await inspect()
    expect(reopened.backgroundSchedule).toEqual(value.backgroundSchedule)
    assertQualificationScheduleStarts(reopened, [])
    expect(start).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })
  test('a deadline crossed with the database closed is caught up once on a fresh foreground launch', async () => {
    owner.stop()
    start.mockClear()
    const restartScheduleLaunchId = randomUUID()
    NativeModules.Stage9.runId = restartScheduleLaunchId
    await mount(false)
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => time)
    let armed
    try { armed = copy(await command('lifecycle-schedule-before-stop', {})) }
    finally { clock.mockRestore() }
    await expect(command('lifecycle-inspect', { restartScheduleLaunchId })).rejects.toThrow(/new application launch/)
    await expect(readRestartScheduleBoundary(restartScheduleLaunchId)).rejects.toThrow(/new offline application launch/)
    await owner.setForeground(false)
    owner.stop()
    expect(start).not.toHaveBeenCalled()
    closeStores()
    const hidden = { state: 'background', at: time + 100, runId: restartScheduleLaunchId }
    time += 1200
    const window = await waitForStoppedSchedule(restartScheduleLaunchId, armed, hidden, {
      shell(cmd) {
        if (cmd === 'date +%s') return String(Math.floor(time / 1000))
        expect(cmd).toBe('pidof com.islemind.stage9 2>&1; echo status=$?')
        return 'status=1'
      },
      async sleep(delay) { expect(native.isOpen).toBe(false); time += delay },
    })
    expect(window.before + 999).toBeLessThan(armed.plan.firstDueAt)
    expect(window.after).toBeGreaterThanOrEqual(armed.plan.firstDueAt)
    openStores()
    expect(native.prepare('SELECT COUNT(*) AS n FROM agent_task_schedule_claims WHERE planId = ?').get(armed.plan.id).n).toBe(0)
    const launch = async previousResult => {
      const runId = NativeModules.Stage9.runId = randomUUID()
      const event = { runId, at: time, state: 'active', processStartUptimeMs: 900 }
      let restartScheduleBoundary
      if (!previousResult) {
        const clock = jest.spyOn(Date, 'now').mockReturnValue(time)
        try {
          clock.mockReturnValueOnce(window.dueAt - 1)
          await expect(readRestartScheduleBoundary(restartScheduleLaunchId)).rejects.toThrow(/overdue/)
          const priorStarts = jest.spyOn(runtime, 'readStage9MissingStarts').mockReturnValueOnce([{ agentId: armed.plan.agentId }])
          try { expect((await readRestartScheduleBoundary(restartScheduleLaunchId)).startAttempts).toBe(1) }
          finally { priorStarts.mockRestore() }
          restartScheduleBoundary = { launch: event, ...copy(await readRestartScheduleBoundary(restartScheduleLaunchId)) }
        } finally { clock.mockRestore() }
        expect(start).not.toHaveBeenCalled()
      }
      const mounted = mount(false)
      const snapshot = copy(await command('lifecycle-inspect', { scheduleLaunchId, restartScheduleLaunchId }))
      await mounted
      expect(snapshot.schedule).toEqual(receipt)
      const value = { ...snapshot, lifecycle: [event], restartScheduleBoundary }
      assertQualificationRestartSchedule(restartScheduleLaunchId, armed, value, previousResult)
      const duplicate = copy(value)
      duplicate.schedule.latest.claim.id = duplicate.restartSchedule.latest.claim.id
      expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed, duplicate, previousResult)).toThrow(/duplicate/i)
      // A repeated preparation failure leaves both the claim and journal unchanged.
      const attempts = value.missingAgentStarts
      const replay = { agentId: armed.plan.agentId, at: time, runId: value.restartSchedule.latest.claim.runId, appState: 'active', background: false,
        matchesTask: true, agentRevision: armed.plan.agentRevision, analysisOnly: armed.plan.analysisOnly }
      for (const missingAgentStarts of [[...attempts, replay], [...attempts, { ...replay, agentId: created.plan.agentId }], undefined]) {
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed,
          { ...value, missingAgentStarts }, previousResult)).toThrow(/start attempts/)
      }
      const initial = { ...event, state: null }
      assertQualificationRestartSchedule(restartScheduleLaunchId, armed, {
        ...value, lifecycle: [initial, event, event],
        restartScheduleBoundary: restartScheduleBoundary && { ...restartScheduleBoundary, launch: initial },
      }, previousResult)
      for (const state of ['background', 'inactive']) {
        const lifecycle = [event, { ...event, state, at: time + 1 }, { ...event, at: time + 2 }]
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed,
          { ...value, lifecycle }, previousResult)).toThrow(/uninterrupted foreground/)
      }
      for (const observation of [undefined, { runId: restartScheduleLaunchId, phase: 'idle' }, { runId, phase: 'scheduled' }]) {
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed,
          { ...value, restartScheduleObservation: observation }, previousResult)).toThrow(/root scheduler/)
      }
      await expect(readRestartScheduleBoundary(restartScheduleLaunchId)).rejects.toThrow(/unclaimed/)
      if (!previousResult) {
        expect(attempts[0].at).toBe(restartScheduleBoundary.observedAt)
        const activation = { ...event, at: time + 100 }
        const delayed = { ...value, lifecycle: [initial, activation, { ...event, at: activation.at + 1 }],
          restartScheduleBoundary: { ...restartScheduleBoundary, launch: initial },
          missingAgentStarts: [{ ...attempts[0], at: activation.at }] }
        assertQualificationRestartSchedule(restartScheduleLaunchId, armed, delayed)
        const beforeActive = copy(delayed)
        beforeActive.missingAgentStarts[0].at--
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed, beforeActive)).toThrow(/before.*activation/i)
        for (const at of [undefined, null, String(activation.at), activation.at - 0.5, initial.at - 1]) {
          const invalid = copy(delayed)
          invalid.lifecycle[1].at = at
          expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed, invalid)).toThrow(/activation/i)
        }
        const early = copy(value)
        early.restartScheduleBoundary.observedAt++
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed, early)).toThrow(/before.*mount/i)
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed,
          { ...value, missingAgentStarts: [] })).toThrow(/start attempts/)
        for (const change of [v => { delete v.restartScheduleBoundary }, v => { v.restartScheduleBoundary.row.claimCount++ },
          v => { delete v.restartScheduleBoundary.startAttempts }, v => { v.restartScheduleBoundary.startAttempts = 1 },
          v => { v.restartScheduleBoundary.row.nextDueAt = null }, v => { v.restartScheduleBoundary.row.id = created.plan.id },
          v => { v.restartScheduleBoundary.row.enabled = 0 }, v => { v.restartScheduleBoundary.row.revision++ },
          v => { v.restartScheduleBoundary.launch.processStartUptimeMs++ }, v => { v.restartScheduleBoundary.launch.runId = randomUUID() },
          v => { v.restartScheduleBoundary.observedAt = time - 1 }]) {
          const invalid = copy(value)
          change(invalid)
          expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed, invalid)).toThrow(/before.*mount/i)
        }
      } else {
        const replacement = copy(value)
        replacement.restartSchedule.latest.claim.runId = 'scheduled-run-' + randomUUID()
        expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed, replacement, previousResult)).toThrow(/replaced/)
      }
      expect(() => assertQualificationRestartSchedule(restartScheduleLaunchId, armed,
        { ...value, lifecycle: [{ runId, at: window.dueAt - 1 }] }, previousResult)).toThrow(/after/)
      return value.restartSchedule
    }
    const recovered = await launch()
    for (let i = 0; i < 3; i++) {
      owner.stop()
      closeStores()
      openStores()
      expect(await launch(recovered)).toEqual(recovered)
    }
    owner.stop()
    closeStores()
    openStores()
    NativeModules.Stage9.runId = randomUUID()
    const failure = new Error('Synthetic startup read failure')
    const get = jest.fn(provider.get).mockRejectedValueOnce(failure)
    await expect(mount(false, { get })).rejects.toBe(failure)
    expect(owner.shouldRetryStart()).toBe(true)
    expect(copy(await owner.listLatestOccurrences({ planIds: [armed.plan.id] }))).toEqual([recovered.latest])
    await expect(command('lifecycle-inspect', { restartScheduleLaunchId })).rejects.toThrow(/root scheduler/i)
    expect(owner.shouldRetryStart()).toBe(true)
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ agentId: armed.plan.agentId }),
      expect.objectContaining({ runId: recovered.latest.claim.runId }))
    expect(onError).not.toHaveBeenCalled()
  })
})

test('a scheduled synthetic Agent survives process loss at a real Harness checkpoint without replay', async () => {
  const stage = NativeModules.Stage9, original = { ...stage }, state = AppState.currentState
  const originalOwner = scheduling.agentTaskScheduling
  const runtime = require('../src/bootstrap/agentTaskRuntime'), tasks = runtime.agentTaskRuntime
  const start = jest.fn(async () => { throw new Error('Unexpected automatic replay') })
  const admittedScheduleLaunchId = randomUUID()
  const port = require('../src/bootstrap/agentTaskScheduleRunPort'), check = port.checkAgentTaskDispatchBinding
  const inTransaction = []
  let preparedContext
  const dispatch = jest.spyOn(port, 'checkAgentTaskDispatchBinding').mockImplementation((...args) => {
    inTransaction.push(native.isTransaction)
    preparedContext = native.prepare('SELECT id, conversationId, createdAt FROM knowledge_context_snapshots WHERE conversationId = ?')
      .all(args[1].conversationId)
    return check(...args)
  })
  let owner
  try {
    Object.assign(stage, { mode: 'bench', runId: admittedScheduleLaunchId })
    AppState.currentState = 'background'
    await expect(command('lifecycle-admit-schedule', {})).rejects.toThrow(/foreground/)
    AppState.currentState = 'active'
    stage.packageName = 'com.islemind.stage9.network'
    await expect(command('lifecycle-admit-schedule', {})).rejects.toThrow(/offline/)
    stage.packageName = original.packageName
    const conversations = require('../src/bootstrap/conversationPersistence').conversationPersistence
    stage.runId = randomUUID()
    const existingId = 'local-qualification-admitted-chat-' + stage.runId
    await conversations.save({ ...seed.conversation, id: existingId, title: 'Preserved fixture', messages: [] })
    const existing = await conversations.loadRecord(existingId)
    await expect(command('lifecycle-admit-schedule', {})).rejects.toThrow(/already exists/)
    expect(await agents.get('local-qualification-admitted-agent-' + stage.runId)).toBeUndefined()
    expect(await conversations.loadRecord(existingId)).toEqual(existing)
    stage.runId = admittedScheduleLaunchId
    const bench = { ...stage, package: stage.packageName, processStartUptimeMs: 100 }
    const events = {}
    let pid = 42
    let launchedAt
    const device = {
      readPids: () => [String(pid)],
      record(name, value) { events[name] = value; return value },
      command: async (name, args = {}) => {
        const snapshot = copy(await command(name, args))
        if (name === 'lifecycle-admit-schedule') {
          await expect(command('lifecycle-cancel-run', { id: snapshot.run.id })).rejects.toThrow(/qualification run ID/)
          await expect(command('lifecycle-admit-schedule', {})).rejects.toThrow(/pending/)
        }
        if (name === 'lifecycle-inspect') {
          snapshot.lifecycle = [{ runId: stage.runId, at: launchedAt, processStartUptimeMs: pid * 100, state: 'active' }]
          await expect(command('lifecycle-cancel-admitted-schedule', { admittedScheduleLaunchId: randomUUID() })).rejects.toThrow()
          expect(tasks.cancel).not.toHaveBeenCalled()
        }
        return snapshot
      },
      async launchApp(name, previous) {
        expect(previous?.pid).toBe(pid === 42 ? undefined : pid)
        owner?.stop()
        closeStores()
        openStores()
        Object.assign(stage, { runId: randomUUID(), mode: 'app' })
        launchedAt = Date.now()
        const ids = { next: kind => kind + '-' + randomUUID() }
        const persistence = createSqliteAssistantRunPersistence(provider)
        const instance = createAssistantRuntime({ persistence, clock: { now: Date.now },
          ids, providerGateway: { describe: () => undefined, async *stream() { throw new Error('Unexpected provider') } } })
        tasks.cancel = jest.fn(instance.cancel)
        runtime.readStage9AdmittedStarts = () => start.mock.calls.length
        owner = scheduling.agentTaskScheduling = scheduling.createAgentTaskScheduling({ provider,
          tasks: { start, get: instance.getRun, subscribe: instance.subscribe,
            listRunControlStates: persistence.listRunControlStates }, clock: { now: Date.now },
          ids, onError: error => { throw error } })
        await expect(instance.recoverInterruptedRuns()).resolves.toMatchObject({ ok: true,
          value: previous ? [] : [{ id: events['admitted-schedule'].run.id, status: 'paused' }] })
        await owner.start(true)
        pid++
        return { runId: stage.runId, pid, uptimeMs: pid * 100 + 50, processElapsedMs: 50 }
      },
    }
    const { startup, cancelledAdmission } = await collectAdmittedScheduleRecovery(bench, device)
    expect(events['cancel-admitted-schedule']).toMatchObject({ claimCount: 1, startAttempts: 0, run: { status: 'cancelled' } })
    expect(startup.pid).toBe(44)
    const before = events['admitted-schedule']
    expect(before.startAttempts).toBe(1)
    expect(inTransaction).toEqual([true])
    expect(dispatch.mock.calls[0][1]).toEqual(before.sourceBinding)
    expect(await agents.get(before.plan.agentId)).toEqual(before.run.agentDefinition)
    const source = await conversations.loadRecord(before.plan.conversationId)
    expect(source).toMatchObject({ messages: [], resourceScopeOverride: { tools: 'none', knowledge: 'none' } })
    const contexts = require('../src/modules/knowledge').createSqliteContextSnapshotRepository(provider)
    const context = await contexts.get(before.run.contextSnapshotId)
    expect(context).toMatchObject({ conversationId: before.plan.conversationId, providerContext: '', sources: [], citations: [],
      snapshot: { id: before.run.contextSnapshotId, conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [],
        attachmentIds: [], approvedToolContextIds: [] } })
    expect(context.requestMessageId).toBeUndefined()
    expect(before.contextIdentity).toEqual({ id: context.snapshot.id, conversationId: context.conversationId, createdAt: context.snapshot.createdAt })
    expect(preparedContext).toEqual([before.contextIdentity])
    expect(before.plan.agentDefinitionDigest).toBe(agentDefinitionDigest(before.run.agentDefinition))
    expect(() => assertAdmittedSchedule(admittedScheduleLaunchId, undefined)).toThrow(/receipt/)
    const dueAt = before.plan.firstDueAt
    for (const preparationStartedAt of [dueAt, before.contextIdentity.createdAt, before.run.createdAt]) {
      const contextIdentity = { ...before.contextIdentity, createdAt: Math.max(preparationStartedAt, before.contextIdentity.createdAt) }
      expect(() => assertAdmittedSchedule(admittedScheduleLaunchId, { ...before, preparationStartedAt, contextIdentity })).not.toThrow()
    }
    for (const change of [
      v => { v.contextIdentity.createdAt = v.preparationStartedAt - 1 },
      v => { v.contextIdentity.createdAt = v.run.createdAt + 1 }, v => { delete v.contextIdentity.createdAt },
      v => { v.requestIdentity.capturedAt = v.journal[0].occurredAt = v.run.createdAt - 1 },
      v => { delete v.run.startedAt }, v => { v.run.startedAt = v.journal[0].occurredAt - 1 },
      v => { v.journal[1].occurredAt = v.run.startedAt - 1 },
      v => { v.journal[2].occurredAt = v.journal[1].occurredAt - 1 },
      v => { v.journal[3].occurredAt = v.journal[2].occurredAt - 1 },
    ]) {
      const invalid = copy(before)
      change(invalid)
      expect(() => assertAdmittedSchedule(admittedScheduleLaunchId, invalid)).toThrow(/admission times/)
    }
    for (const change of [v => { v.startAttempts++ }, v => { delete v.startAttempts },
      v => { delete v.preparationStartedAt }, v => { v.preparationStartedAt = dueAt - 1 },
      v => { v.preparationStartedAt = v.run.createdAt + 1 }, v => { v.preparationStartedAt = dueAt + 0.5 },
      v => { v.preparationStartedAt = String(dueAt) },
      v => { v.claimCount++ }, v => { v.latest.observationPending = true },
      v => { delete v.sourceBinding }, v => { v.sourceBinding.resourceRevision = 'other' },
      v => { delete v.contextIdentity }, v => { v.contextIdentity.id = 'other' }, v => { v.contextIdentity.conversationId = 'other' },
      v => { v.sourceBinding.agentDefinitionDigest = '0'.repeat(64) },
      v => { v.run.agentDefinition.instructions = 'Different synthetic instructions' },
      v => { delete v.run.agentDefinition }, v => { delete v.plan.agentDefinitionDigest },
      v => { v.plan.agentDefinitionDigest = '0'.repeat(64) },
      v => { v.run.agentDefinition.id = 'other' }, v => { v.plan.nextDueAt = v.plan.firstDueAt },
      v => { v.journal[0].data.conversationId = 'other' }, v => { v.journal[0].data.contextSnapshotId = 'other' },
      v => { v.journal[0].data.providerId = 'other' }, v => { v.journal[2].data.phase = 'operation' },
      v => { v.journal[2].data.stepIndex++ }, v => { v.journal[3].data.eventType = 'reasoning-delta' },
      v => { v.run.lifecycleCheckpoint.request.messages[0].text = 'different task' }, v => { delete v.requestIdentity },
      v => { v.run.checkpoint.outputText = 'lost' }, v => { v.journal.pop() }]) {
      const invalid = copy(before)
      change(invalid)
      expect(() => assertAdmittedSchedule(admittedScheduleLaunchId, invalid)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
    }
    const recovered = events['recovered-admission'], repeated = events['repeat-admission']
    const pauseAt = recovered.admittedSchedule.journal.at(-1).occurredAt
    const launch = { ...recovered.lifecycle[0], at: pauseAt }
    const streamAt = before.journal.at(-1).occurredAt
    expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, { ...recovered,
      lifecycle: [{ ...launch, at: streamAt }],
    })).not.toThrow()
    expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, { ...recovered,
      lifecycle: [{ ...launch, at: streamAt - 1 }],
    })).toThrow(/pause time/)
    // Bootstrap can pause the run before the first active state arrives.
    expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, { ...recovered,
      lifecycle: [{ ...launch, state: null }, { ...launch, at: pauseAt + 1 }],
    })).not.toThrow()
    // A second launch must keep the original pause, even though it predates that launch.
    expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, { ...repeated,
      lifecycle: [{ ...repeated.lifecycle[0], at: pauseAt + 1 }],
    }, recovered.admittedSchedule)).not.toThrow()
    for (const occurredAt of [pauseAt - 1, undefined, pauseAt + 0.5, String(pauseAt)]) {
      const invalid = copy(recovered)
      invalid.lifecycle = [launch]
      invalid.admittedSchedule.journal.at(-1).occurredAt = occurredAt
      expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, invalid))
        .toThrow(/pause time/)
    }
    let paused
    for (const value of [events['recovered-admission'], events['repeat-admission']]) {
      expect(value.admittedSchedule.startAttempts).toBe(0)
      expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, {
        ...value, admittedSchedule: paused ?? before,
      }, paused)).toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
      for (const change of [v => { v.startAttempts++ }, v => { delete v.startAttempts },
        v => { delete v.sourceBinding }, v => { v.sourceBinding.agentId = 'other' },
        v => { delete v.contextIdentity }, v => { v.contextIdentity.createdAt++ },
        v => { delete v.requestIdentity },
        v => { v.run.agentDefinition.instructions = 'Different synthetic instructions' },
        v => { delete v.plan.agentDefinitionDigest },
        v => { v.latest.claim.runId = randomUUID() }, v => { v.latest.claim.state = 'running' },
        v => { v.journal.at(-1).data.reason = 'application_background' }, v => { v.journal[0].occurredAt++ },
        v => { v.run.lifecycleCheckpoint.waitingReason = 'other' }, v => { v.journal.push(v.journal.at(-1)) }]) {
        const invalid = copy(value)
        change(invalid.admittedSchedule)
        expect(() => assertAdmittedScheduleRecovery(admittedScheduleLaunchId, before, invalid, paused))
          .toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
      }
      paused = value.admittedSchedule
    }
    await expect(command('lifecycle-cancel-admitted-schedule', { admittedScheduleLaunchId })).rejects.toThrow(/paused/)
    expect(tasks.cancel).toHaveBeenCalledTimes(1)
    expect(cancelledAdmission).toEqual(events['cancel-admitted-schedule'])
    // The second launch reuses the first pause, but the cancellation must be
    // new. Each run timestamp and the corresponding journal write can differ.
    const activeAt = Math.max(pauseAt, repeated.lifecycle.at(-1).at) + 1
    const timedCancellation = (requested, recorded, completed, terminal) => {
      const receipt = copy(cancelledAdmission)
      receipt.run.cancellationRequestedAt = requested
      receipt.journal.at(-2).occurredAt = recorded
      receipt.run.completedAt = completed
      receipt.journal.at(-1).occurredAt = terminal
      return () => assertAdmittedScheduleCancellation(paused, receipt, activeAt)
    }
    expect(timedCancellation(activeAt, activeAt, activeAt, activeAt)).not.toThrow()
    expect(timedCancellation(activeAt, activeAt + 1, activeAt + 2, activeAt + 3)).not.toThrow()
    for (const times of [
      [activeAt - 1, activeAt, activeAt, activeAt],
      [activeAt + 1, activeAt, activeAt + 2, activeAt + 3],
      [activeAt, activeAt + 1, activeAt, activeAt + 2],
      [activeAt, activeAt, activeAt + 1, activeAt],
      [activeAt, undefined, activeAt, activeAt],
      [activeAt, activeAt + 0.5, activeAt + 1, activeAt + 1],
      [activeAt, activeAt, activeAt, String(activeAt)],
    ]) expect(timedCancellation(...times)).toThrow(/cancellation time/)
    for (const change of [v => { v.startAttempts++ }, v => { delete v.startAttempts },
      v => { delete v.sourceBinding }, v => { v.sourceBinding.conversationId = 'other' },
      v => { delete v.contextIdentity }, v => { v.contextIdentity.id = 'other' },
      v => { delete v.requestIdentity },
      v => { v.run.agentDefinition.instructions = 'Different synthetic instructions' },
      v => { delete v.plan.agentDefinitionDigest },
      v => { v.claimCount++ }, v => { v.latest.claim.revision = paused.latest.claim.revision },
      v => { v.latest.claim.runId = randomUUID() }, v => { v.plan.nextDueAt = v.plan.firstDueAt },
      v => { v.run.checkpoint.outputText = 'lost' }, v => { delete v.run.cancellationRequestedAt },
      v => { v.journal.at(-2).data.reason = 'external_signal' }, v => { v.journal.at(-2).sequence-- },
      v => { v.journal.at(-1).data.outputLength++ }, v => { v.journal.at(-1).runId = randomUUID() },
      v => { v.journal[0].occurredAt++ }, v => { v.journal.push(v.journal.at(-1)) }]) {
      const invalid = copy(cancelledAdmission)
      change(invalid)
      expect(() => assertAdmittedScheduleCancellation(paused, invalid, repeated.lifecycle.at(-1).at))
        .toThrow(expect.objectContaining({ code: 'ERR_ASSERTION' }))
    }
    let previous = startup
    for (let index = 0; index < 2; index++) {
      const next = await device.launchApp('post-cancellation', previous)
      const snapshot = await device.command('lifecycle-inspect', { admittedScheduleLaunchId })
      const value = { ...snapshot, observedPids: device.readPids() }
      assertQualificationLifecycleRead(next, value, cancelledAdmission)
      expect(tasks.cancel).not.toHaveBeenCalled()
      const duplicate = copy(snapshot.admittedSchedule)
      duplicate.journal.push(duplicate.journal.at(-1))
      for (const admittedSchedule of [undefined, paused, duplicate]) {
        expect(() => assertQualificationLifecycleRead(next, { ...value, admittedSchedule }, cancelledAdmission))
          .toThrow(/scheduled cancellation/)
      }
      previous = next
    }
    expect(start).not.toHaveBeenCalled()
    // A journal alone must not conceal a changed or missing source on reopening.
    definition.mockResolvedValueOnce({ ...before.run.agentDefinition, instructions: 'Changed synthetic instructions' })
    await expect(device.command('lifecycle-inspect', { admittedScheduleLaunchId })).rejects.toThrow(/source binding/)
    try {
      await conversations.save({ ...source, resourceScopeOverride: { ...source.resourceScopeOverride, tools: 'selected' } })
      await expect(device.command('lifecycle-inspect', { admittedScheduleLaunchId })).rejects.toThrow(/source binding/)
    } finally { await conversations.save(source) }
    expect(dispatch).toHaveBeenCalledTimes(1)
    // The run and journal still refer to this ID even if the separate context is lost or changed.
    const modify = native.prepare('UPDATE knowledge_context_snapshots SET payloadJson = ? WHERE id = ?')
    const contextId = context.snapshot.id
    const move = native.prepare('UPDATE knowledge_context_snapshots SET id = ? WHERE id = ?')
    const missing = randomUUID()
    try {
      expect(move.run(missing, contextId).changes).toBe(1)
      await expect(device.command('lifecycle-inspect', { admittedScheduleLaunchId })).rejects.toThrow(/scheduled context/)
    } finally { move.run(contextId, missing) }
    try {
      for (const change of [v => { v.snapshot.memoryIds.push('unrelated') }, v => { v.providerContext = 'unexpected' }]) {
        const invalid = copy(context)
        change(invalid)
        expect(modify.run(JSON.stringify(invalid), contextId).changes).toBe(1)
        await expect(device.command('lifecycle-inspect', { admittedScheduleLaunchId })).rejects.toThrow(/scheduled context/)
      }
    } finally { modify.run(JSON.stringify(context), contextId) }
    // Keep the run and journal intact while changing only the stored request receipt.
    const updateCapture = native.prepare('UPDATE assistant_run_request_snapshots SET capturedAt = ? WHERE runId = ?')
    const { capturedAt } = before.requestIdentity
    try {
      expect(updateCapture.run(capturedAt + 1, before.run.id).changes).toBe(1)
      const changed = await device.command('lifecycle-inspect', { admittedScheduleLaunchId })
      expect(() => assertQualificationLifecycleRead(previous, { ...changed, observedPids: device.readPids() }, cancelledAdmission))
        .toThrow(/scheduled cancellation/)
    } finally { updateCapture.run(capturedAt, before.run.id) }
    // A failed entry into start can leave both the persisted run and the journal intact.
    await expect(start()).rejects.toThrow('Unexpected automatic replay')
    const late = await device.command('lifecycle-inspect', { admittedScheduleLaunchId })
    expect(late.admittedSchedule).toEqual({ ...cancelledAdmission, startAttempts: 1 })
    expect(() => assertQualificationLifecycleRead(previous, { ...late, observedPids: device.readPids() }, cancelledAdmission))
      .toThrow(/scheduled cancellation/)
    stage.mode = 'bench'
    await expect(command('lifecycle-schedule-preflight', {})).resolves.toEqual({ idle: true })
  } finally {
    dispatch.mockRestore()
    owner?.stop()
    delete tasks.cancel
    delete runtime.readStage9AdmittedStarts
    scheduling.agentTaskScheduling = originalOwner
    Object.assign(stage, original)
    AppState.currentState = state
  }
}, 15000)

test.each([
  ['existing claim', v => { v.armed.claimCount++ }, /unclaimed/],
  ['late acknowledgement', v => { v.armed.observedAt = v.armed.plan.firstDueAt }, /future/],
  ['old background', v => { v.hidden.at = v.armed.observedAt - 1 }, /background/],
  ['unknown clock', v => { v.before = 'unavailable' }, /wall clock/],
  ['clock rollback', v => { v.before -= 4 }, /process death/],
  ['ambiguous death second', v => { v.before = v.after - 1 }, /process death/],
  ['ambiguous restart second', v => { v.after-- }, /overdue/],
  ['another process', v => { v.pids = '42\nstatus=0' }, /stay stopped/],
])('a restart cannot prove a missed deadline with %s', async (_, change, error) => {
  const id = randomUUID(), prefix = 'local-qualification-restart-'
  const requestedAt = 1800000000500, due = requestedAt + 15000
  const armed = { requestedAt, observedAt: requestedAt + 10, claimCount: 0,
    plan: { id: prefix + 'plan-' + id, agentId: prefix + 'missing-' + id, conversationId: prefix + 'absent-chat-' + id,
      agentRevision: 1, text: 'Offline schedule qualification', analysisOnly: true, firstDueAt: due, nextDueAt: due,
      timeZone: 'UTC', repeat: 'once', enabled: true, revision: 1 } }
  const input = { armed, hidden: { state: 'background', runId: id, at: requestedAt + 20 },
    before: 1800000002, after: 1800000016, pids: 'status=1' }
  change(input)
  const readings = [input.before, input.after]
  await expect(waitForStoppedSchedule(id, armed, input.hidden, { sleep: async () => {},
    shell: cmd => cmd === 'date +%s' ? String(readings.shift()) : input.pids })).rejects.toThrow(error)
})

test.each(['extra transition', 'stale background', 'changed PID', 'lost process', 'early return', 'late entry'])(
  'a background deadline cannot be established with %s', async change => {
    const runId = randomUUID(), prefix = 'local-qualification-background-', requestedAt = 1800000000500, dueAt = requestedAt + 15000
    const startup = { runId, pid: 42, uptimeMs: 900, processElapsedMs: 30 }
    const armed = { requestedAt, observedAt: requestedAt + 5, claimCount: 0, plan: {
      id: prefix + 'plan-' + runId, agentId: prefix + 'missing-' + runId, conversationId: prefix + 'absent-chat-' + runId,
      agentRevision: 1, text: 'Offline schedule qualification', analysisOnly: true, firstDueAt: dueAt, nextDueAt: dueAt,
      timeZone: 'UTC', repeat: 'once', enabled: true, revision: 1 } }
    const first = { state: 'active', at: requestedAt, runId, processStartUptimeMs: 870 }
    const last = { ...first, state: 'background', at: requestedAt + 10 }
    const hidden = change === 'extra transition' ? [first, last, first, last] : [first, last]
    const pids = ['42\nstatus=0', change === 'changed PID' ? '43\nstatus=0' : change === 'lost process' ? 'status=1' : '42\nstatus=0']
    const readings = [change === 'late entry' ? 1800000015 : 1800000002, change === 'early return' ? 1800000015 : 1800000016]
    await expect(waitForBackgroundSchedule(startup, armed, [first], hidden, { sleep: async () => {},
      readLifecycle: () => change === 'stale background' ? [...hidden, first] : hidden,
      shell: cmd => cmd === 'date +%s' ? String(readings.shift()) : pids.shift(),
    })).rejects.toMatchObject({ code: 'ERR_ASSERTION' })
  })

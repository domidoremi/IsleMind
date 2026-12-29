import { expect, jest, test } from '@jest/globals'
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { asAssistantRunId, asContextSnapshotId } from '@/core'
import { agentDefinitionDigest, createAssistantRuntime, createAgentDefinition, createSqliteAgentDefinitionRepository, createSqliteAssistantRunPersistence, projectRunSnapshot,
  type AgentDefinition, type AssistantRuntime, type AssistantRun, type AssistantRunGovernance, type AssistantRunPersistence } from '@/modules/assistant-runtime'
import { createAgentTaskScheduler, createExecutionResources, createSqliteAgentTaskExecutionPlanRepository, createSqliteAgentTaskScheduleStore,
  AgentTaskExecutionPlanRetiredError, type AgentTaskExecutionPlanInput } from '@/modules/tasks'
import { createModelOperationCatalogSnapshot, formatTaggedModelOperationPrompt, type ModelOperationDescriptor } from '@/modules/integrations'
import { createSqliteContextSnapshotRepository, KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST } from '@/modules/knowledge'
import { createSqliteConversationRepository } from '@/modules/conversations'
import { DEFAULT_PROVIDER_CAPABILITIES, type ProviderGateway } from '@/modules/providers'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { createExpoAndroidAgentExecutionPort } from '@/platform/native/androidAgentExecution'
import * as harnessAdmission from '@/platform/native/agentHarnessAdmission'
import { createAssistantExecutionHost } from './assistantExecutionHost'
import { agentTaskRuntime, type AgentTaskRuntime } from './agentTaskRuntime'
import { checkAgentTaskDispatchBinding, createAgentTaskScheduleRunPort } from './agentTaskScheduleRunPort'
import { createAgentTaskScheduling } from './agentTaskScheduling'
import { assistantExecutionHost } from './assistantExecutionHostRuntime'
import { executionResources, executionSqliteMaintenance, SqliteMaintenanceAdmissionError } from './executionResources'
import { createConversationModelOperationSession, type ConversationModelOperationSessionDependencies } from './conversationModelOperationRuntime'
import { conversationPersistence } from './conversationPersistence'

let mockRuntime: AssistantRuntime
let mockPersistence: ReturnType<typeof createSqliteAssistantRunPersistence>
let mockDatabase: SqliteDatabase
let mockDefinition: AgentDefinition
let mockConversations: ReturnType<typeof createSqliteConversationRepository>
let mockDefinitionRead: (id: string) => Promise<AgentDefinition | undefined> = async () => mockDefinition
let mockGateway: ProviderGateway
let mockProviderAvailable = true
let mockUuidSequence = 0

// Substitute only external preparation/application bindings. The public launcher,
// context assembler, Harness, persistence, plans, claims and coordinator are real.
jest.mock('@/modules/providers', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/modules/providers'),
  createProviderGateway: () => mockGateway,
}))
jest.mock('@/platform/storage', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/platform/storage'),
  createExpoSqliteDatabaseProvider: () => ({ get: async () => mockDatabase }),
}))
jest.mock('@/types/modelCatalog', () => ({ getModelConfig: () => ({ id: 'integration-model', contextWindow: 8192, defaultMaxTokens: 128 }) }))
jest.mock('expo-crypto', () => ({ randomUUID: () => 'integration-' + ++mockUuidSequence }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {},
  hydrateProviderKey: async () => ({ id: 'integration-provider', name: 'Synthetic', enabled: mockProviderAvailable, type: 'openai' }) }) } }))
jest.mock('./agentDefinitionManagement', () => ({ agentDefinitionManagement: { get: (id: string) => mockDefinitionRead(id) } }))
jest.mock('./agentModelBinding', () => ({ assertAgentModelBinding: () => undefined }))
jest.mock('./applicationAssistantRuntime', () => ({
  applicationAssistantRuntime: {
    getRun: (id: Parameters<AssistantRuntime['getRun']>[0]) => mockRuntime.getRun(id),
    cancel: (id: Parameters<AssistantRuntime['cancel']>[0]) => mockRuntime.cancel(id),
    subscribe: (listener: Parameters<AssistantRuntime['subscribe']>[0]) => mockRuntime.subscribe(listener),
  },
  assistantRunPersistence: {
    listRuns: (...args: Parameters<NonNullable<AssistantRunPersistence['listRuns']>>) => mockPersistence.listRuns!(...args),
    listRunControlStates: (...args: Parameters<typeof mockPersistence.listRunControlStates>) =>
      mockPersistence.listRunControlStates(...args),
  },
  // Same application binding shape: one real Harness, only a per-call gateway.
  bindAssistantRuntimeGateway: (gateway: ProviderGateway) => ({ ...mockRuntime,
    start: (input: Parameters<AssistantRuntime['start']>[0]) => mockRuntime.start({ ...input, providerGateway: gateway }),
    resume: (input: Parameters<AssistantRuntime['resume']>[0]) => mockRuntime.resume({ ...input, providerGateway: gateway }),
    approve: (input: Parameters<AssistantRuntime['approve']>[0]) => mockRuntime.approve({ ...input, providerGateway: gateway }) }),
}))
jest.mock('./assistantExecutionHostRuntime', () => ({ assistantExecutionHost: {
  backgroundEnabled: () => false,
  persisted: jest.fn(), subscribeAgentStatus: jest.fn(), hasUnconfirmedExecution: jest.fn(),
  requestAgentStatusCheck: jest.fn(),
  enableBackground: jest.fn(async () => { throw new Error('Unexpected background side effect') }),
  prepareUserResume: jest.fn(() => { throw new Error('Unexpected resume side effect') }),
} }))
jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: {} }))
jest.mock('./agentTaskScheduleFeedback', () => ({ reportAgentTaskScheduleFailure: jest.fn() }))
jest.mock('./conversationModelOperationRuntime', () => ({ createConversationModelOperationSession: jest.fn() }))
jest.mock('./providerRuntime', () => ({ createProviderRuntimeAdapter: () => ({}) }))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  loadRecord: (id: string, signal?: AbortSignal) => mockConversations.loadRecord(id, signal),
  loadResourceSummary: (id: string, signal?: AbortSignal) => mockConversations.loadResourceSummary(id, signal),
} }))
jest.mock('./applicationDataRecords', () => ({ readApplicationDataRecord: async () => [] }))
jest.mock('./contextPacking', () => ({ packChatMessages: (input: { messages: unknown[] }) => ({ messages: input.messages }) }))
jest.mock('./documentLibrary', () => ({ documentLibrary: { create: () => { throw new Error('Unexpected document side effect') } } }))
jest.mock('./taskRuntime', () => ({ taskEffectHistory: {} }))

interface NativeDatabase {
  exec(sql: string): void
  prepare(sql: string): {
    run(...values: readonly SqliteValue[]): { changes: number | bigint; lastInsertRowid: number | bigint }
    get(...values: readonly SqliteValue[]): unknown
    all(...values: readonly SqliteValue[]): readonly unknown[]
  }
  close(): void
}

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(done => { resolve = done })
  return { promise, resolve }
}

const dueAt = Date.UTC(2026, 11, 24, 12)
const plan: AgentTaskExecutionPlanInput = { id: 'integration-plan', agentId: 'integration-agent', agentRevision: 3,
  conversationId: 'integration-conversation', text: 'Complete this synthetic integration task', firstDueAt: dueAt,
  repeat: 'once', timeZone: 'UTC', analysisOnly: true, enabled: true }

async function fixture(outcome: 'succeeded' | 'failed' = 'succeeded', loseAdmissionReply = false,
  repeat: AgentTaskExecutionPlanInput['repeat'] = 'once',
  { analysisOnly = true, governance }: { analysisOnly?: boolean; governance?: AssistantRunGovernance } = {}) {
  jest.clearAllMocks()
  mockUuidSequence = 0
  jest.mocked(createConversationModelOperationSession).mockReset().mockResolvedValue(undefined)
  mockProviderAvailable = true
  // Node's built-in SQLite keeps this test compatible with the ordinary Jest
  // entry point; transaction serialization matches the existing Bun fixtures.
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => NativeDatabase }
  const temporaryRoot = realpathSync(tmpdir())
  const prefix = 'islemind-schedule-harness-integration-'
  const directory = mkdtempSync(join(temporaryRoot, prefix))
  let databasePath = join(directory, 'integration.db')
  let native: NativeDatabase
  const open = () => {
    native = new DatabaseSync(databasePath)
    native.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  }
  open()
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const result = native.prepare(sql).run(...values)
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.prepare(sql).get(...values) as Row | undefined ?? null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.prepare(sql).all(...values) as readonly Row[]
    },
  }
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <Value,>(work: () => Promise<Value>): Promise<Value> => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  mockDatabase = {
    exec: sql => enqueue(() => executor.exec(sql)),
    run: (sql, values) => enqueue(() => executor.run(sql, values)),
    getFirst: (sql, values) => enqueue(() => executor.getFirst(sql, values)),
    getAll: (sql, values) => enqueue(() => executor.getAll(sql, values)),
    transaction: work => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const value = await work(executor); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }),
  }
  const provider = { get: async () => mockDatabase }
  // Each test uses a new file, even though the application assembler is shared.
  // Initialize its schema outside the host benchmark's measurement window.
  await createSqliteContextSnapshotRepository(provider).get(asContextSnapshotId('fixture-initialize'))
  mockDefinition = createAgentDefinition({ id: plan.agentId, name: 'Synthetic Integration Agent',
    providerId: 'integration-provider', modelId: 'integration-model' })
  mockDefinition.revision = plan.agentRevision
  // Preparation-race coverage needs a tool-capable binding: text-only agents
  // deliberately skip operation-session discovery. Each launch still scopes it.
  mockDefinition.modelBinding = { ...mockDefinition.modelBinding, actionCapability: 'native_tool_calling',
    capabilityRevision: 'integration-capability' }
  const definitions = createSqliteAgentDefinitionRepository(provider)
  await definitions.replaceSnapshot([mockDefinition], [[]])
  mockDefinitionRead = definitions.get
  mockConversations = createSqliteConversationRepository(provider)
  await mockConversations.save({ id: plan.conversationId, title: 'Synthetic source', providerId: null, model: null,
    systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - 1, updatedAt: dueAt - 1, messages: [] })
  const entered = deferred<void>(), release = deferred<void>()
  const stream = jest.fn<ProviderGateway['stream']>().mockImplementation(async function* () {
    entered.resolve(undefined)
    await release.promise
    if (outcome === 'failed') throw new Error('Controlled synthetic provider failure')
    yield { type: 'text-delta', text: 'Synthetic completed result' }
  })
  mockGateway = { describe: () => undefined, stream }
  let runtimeTime = dueAt
  const terminals = new Map<string, ReturnType<typeof deferred<AssistantRun>>>()
  const executions: ReturnType<AssistantRuntime['execute']>[] = []
  let unsubscribe = () => undefined as void
  function newRuntime(governance?: AssistantRunGovernance) {
    unsubscribe()
    mockPersistence = createSqliteAssistantRunPersistence(provider)
    mockRuntime = createAssistantRuntime({ persistence: mockPersistence, providerGateway: mockGateway, governance,
      options: { newRunsEnabled: harnessAdmission.agentHarnessNewRunsEnabled() },
      clock: { now: () => runtimeTime++ }, ids: { next: prefix => `${prefix}-unexpected-fallback` } })
    const execute = mockRuntime.execute
    mockRuntime.execute = input => {
      const pending = execute(input)
      executions.push(pending)
      return pending
    }
    unsubscribe = mockRuntime.subscribe(({ run }) => {
      let terminal = terminals.get(run.id)
      if (!terminal) { terminal = deferred<AssistantRun>(); terminals.set(run.id, terminal) }
      if (['succeeded', 'failed', 'cancelled'].includes(run.status)) terminal.resolve(run)
    })
  }
  newRuntime(governance)
  let plans = createSqliteAgentTaskExecutionPlanRepository(provider)
  await plans.save({ ...plan, repeat, analysisOnly }, undefined, { now: dueAt - 60_000 })
  const start = jest.fn<AgentTaskRuntime['start']>().mockImplementation(async (...args) => {
    const admitted = await agentTaskRuntime.start(...args)
    if (loseAdmissionReply) throw new Error('Controlled lost admission reply after real durable acceptance')
    return admitted
  })
  let sequence = 0
  const time = { now: dueAt }
  async function coordinator(ownerId = 'integration-owner', state = { active: true, foreground: true }) {
    const clock = { now: () => time.now }
    const checkDispatchBinding = jest.fn(checkAgentTaskDispatchBinding)
    const claims = createSqliteAgentTaskScheduleStore(provider, await plans.schedulePlans(),
      { ownerId, leaseMs: 100, clock, checkDispatchBinding, ids: { next: prefix => `${prefix}-integration-${++sequence}` } })
    const lifecycle = { isActive: () => state.active, isForeground: () => state.foreground }
    const runs = createAgentTaskScheduleRunPort({ clock, plans, claims, tasks: { start, get: agentTaskRuntime.get }, ...lifecycle })
    const scheduler = createAgentTaskScheduler({ clock, claims, runs, ...lifecycle })
    return { claims, runs, scheduler, checkDispatchBinding }
  }
  return {
    start, stream, entered, release, coordinator,
    now: () => time.now,
    setNow(now: number) { time.now = now; runtimeTime = now },
    claims: () => mockDatabase.getAll<{ id: string; runId: string; state: string; reason: string | null }>(
      'SELECT id, runId, state, reason FROM agent_task_schedule_claims ORDER BY dueAt, id'),
    plans: () => plans,
    persistence: () => mockPersistence,
    waitForTerminal: (runId: string) => terminals.get(runId)!.promise,
    waitForExecution: (index: number) => executions[index],
    async reopen(from?: 'running-checkpoint', nextGovernance?: AssistantRunGovernance) {
      if (from === 'running-checkpoint') {
        // Capture only committed state while the synthetic provider is blocked.
        // Drain the old invocation on its own database; its terminal writes must
        // never reach the fresh Harness or satisfy the new terminal observers.
        const checkpoint = join(directory, 'interrupted.db')
        await mockDatabase.run('VACUUM INTO ?', [checkpoint])
        release.resolve(undefined)
        await Promise.all(executions)
        terminals.clear()
        databasePath = checkpoint
      }
      await tail
      native.close()
      open()
      newRuntime(nextGovernance)
      plans = createSqliteAgentTaskExecutionPlanRepository(provider)
    },
    async dispose() {
      release.resolve(undefined)
      // A reset deliberately removes the journal: a failed late write cannot
      // publish a terminal projection. Drain physical executions instead.
      await Promise.all(executions)
      await tail
      unsubscribe()
      native.close()
      expect(lstatSync(directory).isSymbolicLink()).toBe(false)
      expect(dirname(realpathSync(directory))).toBe(temporaryRoot)
      expect(basename(directory).startsWith(prefix)).toBe(true)
      const pending = [directory]
      while (pending.length) {
        for (const entry of readdirSync(pending.pop()!, { withFileTypes: true })) {
          expect(entry.isSymbolicLink()).toBe(false)
          if (entry.isDirectory()) throw new Error('Unexpected directory in SQLite integration fixture')
        }
      }
      rmSync(directory, { recursive: true, force: true })
      expect(existsSync(directory)).toBe(false)
    },
  }
}

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['due', 'claimed', 'accepted'] as const).map(stage => ({ repeat, stage }))))(
  'rollback build observes admitted work without consuming $repeat occurrences ($stage)', async ({ repeat, stage }) => {
    const f = await fixture('succeeded', false, repeat)
    const admission = jest.spyOn(harnessAdmission, 'agentHarnessNewRunsEnabled')
    const onError = jest.fn(), setTimer = jest.fn(() => ({ cancel() {} }))
    let application: ReturnType<typeof createAgentTaskScheduling> | undefined
    try {
      const first = await f.coordinator()
      f.release.resolve(undefined)
      if (stage === 'claimed') await first.claims.claimDue({ now: dueAt, limit: 1 })
      if (stage === 'accepted') {
        expect(await first.scheduler.tick()).toMatchObject({ accepted: 1 })
        await f.waitForExecution(0) // The result committed without a scheduling refresh.
      }
      const original = stage === 'due' ? undefined : (await f.claims())[0]
      const before = await f.plans().get(plan.id)
      expect(before).toBeDefined()
      admission.mockReturnValue(false)
      await f.reopen()
      f.setNow(dueAt + (stage === 'accepted' ? (repeat === 'weekly' ? 7 : 1) * 86_400_000 : 101))
      application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
        tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
        ids: { next: prefix => prefix + '-rollback' }, onError, setTimer })
      expect(application.newRunsEnabled).toBe(false)
      await application.start(true)
      await application.setForeground(false)
      await application.setForeground(true)
      await application.refresh()
      expect(await f.claims()).toEqual(!original ? [] : [stage === 'accepted' ? { ...original, state: 'succeeded' } : original])
      expect(await f.plans().get(plan.id)).toEqual(before)
      expect(f.start).toHaveBeenCalledTimes(stage === 'accepted' ? 1 : 0)
      expect(f.stream).toHaveBeenCalledTimes(stage === 'accepted' ? 1 : 0)
      expect(setTimer).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()

      application.stop()
      admission.mockReturnValue(true)
      await f.reopen()
      const restored = await f.coordinator('enabled-after-rollback')
      const launch = stage !== 'accepted' || repeat !== 'once'
      expect(await restored.scheduler.tick()).toMatchObject({ accepted: launch ? 1 : 0, needsReview: 0 })
      if (launch) await f.waitForExecution(stage === 'accepted' ? 1 : 0)
      expect(await restored.scheduler.tick()).toMatchObject({ dispatched: 0 })
      const rows = await f.claims()
      expect(rows).toHaveLength(stage === 'accepted' && launch ? 2 : 1)
      if (original) expect(rows[0].runId).toBe(original.runId)
      expect(rows.every(row => row.state === 'succeeded')).toBe(true)
      expect(f.stream).toHaveBeenCalledTimes(rows.length)
    } finally { application?.stop(); admission.mockRestore(); await f.dispose() }
  }, 10_000)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['preparing', 'expired preparation', 'expired dispatch barrier'] as const).map(stage => ({ repeat, stage }))))(
  'backgrounded $repeat preparation preserves one foreground launch ($stage)', async ({ repeat, stage }) => {
    const f = await fixture('succeeded', false, repeat)
    const preparing = deferred<void>(), prepare = deferred<void>()
    const state = { active: true, foreground: true }, controller = new AbortController()
    const first = await f.coordinator('integration-before-background', state)
    const barrier = stage === 'expired dispatch barrier', expired = stage !== 'preparing'
    if (barrier) {
      const compare = first.claims.compareAndSet
      jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(async (...args) => {
        const committed = await compare(...args)
        preparing.resolve(undefined)
        await prepare.promise
        return committed
      })
    } else mockDefinitionRead = async () => { preparing.resolve(undefined); await prepare.promise; return mockDefinition }
    const tick = first.scheduler.tick({ signal: controller.signal })
    try {
      await preparing.promise
      const [original] = await f.claims()
      expect(original.state).toBe(barrier ? 'dispatching' : 'claimed')
      state.foreground = false
      controller.abort()
      if (expired) f.setNow(dueAt + 101)
      prepare.resolve(undefined)
      expect(await tick).toMatchObject({ kind: 'cancelled', dispatched: 1, accepted: 0, conflicts: stage === 'expired preparation' ? 1 : 0 })
      expect(await f.persistence().get(asAssistantRunId(original.runId))).toBeUndefined()
      expect(f.stream).not.toHaveBeenCalled()
      expect((await f.claims())[0]).toMatchObject({ id: original.id, runId: original.runId, state: 'claimed' })

      state.foreground = true
      if (expired) await f.reopen()
      const foreground = await f.coordinator('integration-after-background', state)
      if (!expired) {
        f.setNow(dueAt - 1)
        const recoveryClaimIds = await foreground.claims.readRecoveryClaimIds({ now: dueAt - 1 })
        expect(await foreground.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0, reconciled: 0 })
        expect(await foreground.claims.readNextWakeAt({ now: dueAt - 1, recoveryClaimIds })).toBe(dueAt)
        expect(f.start).toHaveBeenCalledTimes(1)
        expect(f.stream).not.toHaveBeenCalled()
        f.setNow(dueAt)
      }
      expect(await foreground.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 1, accepted: 1, reconciled: 1, needsReview: 0 })
      await f.entered.promise
      f.release.resolve(undefined)
      await f.waitForTerminal(original.runId)
      expect(await foreground.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
      expect(await f.claims()).toEqual([expect.objectContaining({ id: original.id, runId: original.runId, state: 'succeeded' })])
      expect(f.start).toHaveBeenCalledTimes(2)
      expect(f.stream).toHaveBeenCalledTimes(1)
      expect((await f.persistence().list(asAssistantRunId(original.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
      await f.reopen()
      const reopened = await f.coordinator('integration-background-reopened', state)
      expect(await reopened.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(f.start).toHaveBeenCalledTimes(2)

      const period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
      f.setNow(dueAt + period)
      const next = await reopened.scheduler.tick()
      if (repeat === 'once') {
        expect(next).toMatchObject({ claimed: 0, dispatched: 0 })
      } else {
        expect(next).toMatchObject({ claimed: 1, accepted: 1 })
        const [, following] = await f.claims()
        expect(following.runId).not.toBe(original.runId)
        await f.waitForTerminal(following.runId)
        expect(await reopened.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
      }
      expect(f.stream).toHaveBeenCalledTimes(repeat === 'once' ? 1 : 2)
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
    } finally {
      prepare.resolve(undefined)
      f.release.resolve(undefined)
      await tick
      await f.dispose()
    }
  }, 10_000,
)

test('one real scheduling driver fences backgrounded preparation and reuses its occurrence on foreground return', async () => {
  const f = await fixture(), preparing = deferred<void>(), prepare = deferred<void>()
  mockDefinitionRead = async () => { preparing.resolve(undefined); await prepare.promise; return mockDefinition }
  const onError = jest.fn()
  const setTimer = jest.fn((_callback: () => void, _delayMs: number) => ({ cancel: jest.fn() }))
  let sequence = 0
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { start: f.start, get: agentTaskRuntime.get, subscribe: agentTaskRuntime.subscribe,
      listRunControlStates: agentTaskRuntime.listRunControlStates },
    clock: { now: () => dueAt }, ids: { next: prefix => `${prefix}-driver-integration-${++sequence}` },
    leaseMs: 100, onError, setTimer })
  const starting = application.start(true)
  let foreground: Promise<void> | undefined
  try {
    await Promise.race([preparing.promise, starting.then(() => { throw new Error('Expected scheduling preparation to remain pending') })])
    const [original] = await f.claims()
    const runId = asAssistantRunId(original.runId)
    const oldSignal = f.start.mock.calls[0][1]?.signal
    expect(original.state).toBe('claimed')
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(oldSignal).toBeInstanceOf(AbortSignal)
    expect(oldSignal?.aborted).toBe(false)
    expect(await f.persistence().get(runId)).toBeUndefined()
    expect(await f.persistence().list(runId)).toEqual([])
    expect(f.stream).not.toHaveBeenCalled()

    await application.setForeground(false)
    expect(oldSignal?.aborted).toBe(true)
    foreground = application.setForeground(true)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(await f.claims()).toEqual([expect.objectContaining({ id: original.id, runId, state: 'claimed' })])
    expect(await f.persistence().get(runId)).toBeUndefined()
    expect(await f.persistence().list(runId)).toEqual([])
    expect(f.stream).not.toHaveBeenCalled()
    expect(setTimer).not.toHaveBeenCalled()

    // Keep the clock inside the original lease while the retired preparation
    // proves it never reached Harness; the same driver owns its fresh attempt.
    prepare.resolve(undefined)
    await Promise.all([starting, foreground])
    await f.entered.promise
    await application.refresh()
    expect(f.start).toHaveBeenCalledTimes(2)
    expect(f.start.mock.calls.map(([, scheduled]) => scheduled?.runId)).toEqual([runId, runId])
    const freshSignal = f.start.mock.calls[1][1]?.signal
    expect(freshSignal).toBeInstanceOf(AbortSignal)
    expect(freshSignal).not.toBe(oldSignal)
    expect(freshSignal?.aborted).toBe(false)
    expect(oldSignal?.aborted).toBe(true)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect((await f.persistence().get(runId))?.status).toBe('running')
    expect(await f.claims()).toEqual([expect.objectContaining({ id: original.id, runId, state: 'running' })])

    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    await f.waitForExecution(0)
    await application.refresh()
    expect(await f.claims()).toEqual([expect.objectContaining({ id: original.id, runId, state: 'succeeded' })])
    await application.refresh()
    expect(f.start).toHaveBeenCalledTimes(2)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect((await f.persistence().list(runId)).filter(entry => entry.type === 'run.created')).toHaveLength(1)
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
    expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  } finally {
    prepare.resolve(undefined)
    f.release.resolve(undefined)
    application.stop()
    await Promise.allSettled([starting, foreground])
    await application.withSuspended(async () => undefined)
    await f.dispose()
  }
}, 10_000)

test.each(['once', 'daily', 'weekly'] as const)('reopens an unstarted %s reservation across missed dates without replaying it or dropping the next due occurrence', async repeat => {
  const f = await fixture('succeeded', false, repeat)
  const period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
  try {
    const first = await f.coordinator()
    const [original] = await first.claims.claimDue({ now: dueAt, limit: 1 })
    expect(original.state).toBe('claimed')
    expect(f.start).not.toHaveBeenCalled()
    await f.reopen()
    f.setNow(dueAt + 3 * period + 1)
    const recovered = await f.coordinator('integration-missed-dates')
    expect(await recovered.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 1, accepted: 1 })
    await f.entered.promise
    expect(await recovered.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    expect(await f.claims()).toEqual([expect.objectContaining({ runId: original.runId, state: 'running' })])
    expect((await f.plans().get(plan.id))?.nextDueAt).toBe(repeat === 'once' ? null : dueAt + period)
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)

    const next = await recovered.scheduler.tick()
    if (repeat === 'once') expect(next).toMatchObject({ claimed: 0, dispatched: 0 })
    else {
      expect(next).toMatchObject({ claimed: 1, dispatched: 1, accepted: 1 })
      const [latest] = await recovered.claims.listLatestOccurrences({ planIds: [plan.id] })
      expect(latest.occurrence.dueAt).toBe(dueAt + period)
      expect(latest.claim.runId).not.toBe(original.runId)
      await f.waitForTerminal(latest.claim.runId)
      expect(await recovered.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0, reconciled: 1 })
    }
    await f.reopen()
    const reopened = await f.coordinator('integration-after-missed-dates')
    expect(await reopened.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    expect(await reopened.claims.readNextWakeAt({ now: f.now() })).toBe(repeat === 'once' ? null : dueAt + 4 * period)
    const settled = await f.claims()
    expect(settled).toHaveLength(repeat === 'once' ? 1 : 2)
    expect(f.stream).toHaveBeenCalledTimes(settled.length)
    for (const { runId, state } of settled) {
      expect(state).toBe('succeeded')
      expect((await f.persistence().list(asAssistantRunId(runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
    }
  } finally { await f.dispose() }
}, 10_000)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat => [true, false].map(replaced => ({ repeat, replaced }))))(
  'a reopened $repeat plan checks the selected definition before preparation (same-revision replacement: $replaced)', async ({ repeat, replaced }) => {
    const f = await fixture('succeeded', false, repeat)
    try {
      const provider = { get: async () => mockDatabase }
      const selected = { ...mockDefinition, instructions: 'Original synthetic instructions' }
      const definitions = createSqliteAgentDefinitionRepository(provider)
      await definitions.replaceSnapshot([selected], [[mockDefinition]])
      const digest = agentDefinitionDigest(selected)
      if (replaced) await definitions.replaceSnapshot([{ ...selected, instructions: 'Replacement from restore' }], [[selected]])
      // The retained form can submit its original selection after the restore.
      await f.plans().save({ ...plan, repeat, agentDefinitionDigest: digest }, 1, { now: dueAt - 1 })
      await f.reopen()
      mockDefinitionRead = createSqliteAgentDefinitionRepository(provider).get
      const first = await f.coordinator('reopened-with-definition')
      f.release.resolve(undefined)
      expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: replaced ? 0 : 1, needsReview: 0 })
      expect(f.start.mock.calls[0][1]?.agentDefinitionDigest).toBe(digest)
      expect(createConversationModelOperationSession).toHaveBeenCalledTimes(replaced ? 0 : 1)
      const [original] = await f.claims()
      if (replaced) {
        expect(original).toMatchObject({ state: 'failed', reason: 'agent-unavailable' })
        expect(await agentTaskRuntime.get(original.runId)).toBeUndefined()
      } else {
        await f.waitForExecution(0)
        expect(await agentTaskRuntime.get(original.runId)).toMatchObject({ status: 'succeeded', agentDefinition: selected })
      }
      await f.reopen()
      const after = await f.coordinator('after-definition-check')
      expect(await after.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
      expect(await f.claims()).toEqual([{ ...original, state: replaced ? 'failed' : 'succeeded' }])
      expect(f.stream).toHaveBeenCalledTimes(replaced ? 0 : 1)
      expect(f.start).toHaveBeenCalledTimes(1)
      const next = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
      expect(await after.claims.readNextWakeAt({ now: f.now() })).toBe(next)
    } finally { await f.dispose() }
  }, 10_000)

test.each([
  { repeat: 'once', change: 'removed' },
  { repeat: 'daily', change: 'edited' },
  { repeat: 'weekly', change: 'replaced at the same revision' },
] as const)('a $repeat Agent $change during preparation cannot start from a stale binding', async ({ repeat, change }) => {
  const f = await fixture('succeeded', false, repeat)
  try {
    const definitions = createSqliteAgentDefinitionRepository({ get: async () => mockDatabase })
    mockDefinitionRead = definitions.get
    // An editor or a restore commits while the launcher's session is being prepared.
    const edited = { ...mockDefinition, instructions: 'Updated synthetic instructions' }
    jest.mocked(createConversationModelOperationSession).mockImplementationOnce(async () => {
      if (change === 'removed') await definitions.remove(mockDefinition)
      else if (change === 'edited') await definitions.save(edited, mockDefinition)
      else await definitions.replaceSnapshot([edited], [[mockDefinition]])
      return undefined
    })
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: 0, needsReview: 0 })
    expect(createConversationModelOperationSession).toHaveBeenCalledTimes(1)
    expect(await definitions.get(plan.agentId)).toEqual(change === 'removed' ? undefined
      : { ...edited, revision: change === 'edited' ? plan.agentRevision + 1 : plan.agentRevision })
    const [original] = await f.claims()
    expect(original).toMatchObject({ state: 'failed', reason: 'agent-unavailable' })
    await f.reopen()
    const restarted = await f.coordinator('after-definition-change')
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    const [feedback] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
    expect(feedback.reason).toBe('agent-unavailable')
    expect(await f.claims()).toEqual([original])
    expect(await agentTaskRuntime.get(original.runId)).toBeUndefined()
    expect(await f.persistence().list(asAssistantRunId(original.runId))).toEqual([])
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledTimes(1)
    const next = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    expect(await restarted.claims.readNextWakeAt({ now: f.now() })).toBe(next)
  } finally { await f.dispose() }
}, 10_000)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat => [
  { repeat, duringPreparation: false }, { repeat, duringPreparation: true },
]))('a deleted source conversation settles only the due $repeat occurrence across restart (during preparation: $duringPreparation)', async ({ repeat, duringPreparation }) => {
  const f = await fixture('succeeded', false, repeat)
  const conversations = createSqliteConversationRepository({ get: async () => mockDatabase })
  const read = jest.spyOn(conversationPersistence, 'loadRecord').mockImplementation(conversations.loadRecord)
  const recheck = jest.spyOn(conversationPersistence, 'loadResourceSummary').mockImplementation(conversations.loadResourceSummary)
  try {
    await conversations.save({ id: plan.conversationId, title: 'Synthetic source', providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - 1, updatedAt: dueAt - 1, messages: [] })
    if (duringPreparation) {
      jest.mocked(createConversationModelOperationSession).mockImplementationOnce(async () => {
        await conversations.remove(plan.conversationId)
        return undefined
      })
    } else await conversations.remove(plan.conversationId)
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: 0, needsReview: 0 })
    expect(createConversationModelOperationSession).toHaveBeenCalledTimes(duringPreparation ? 1 : 0)
    expect(read).toHaveBeenCalledTimes(1)
    expect(first.checkDispatchBinding).toHaveBeenCalledTimes(duringPreparation ? 1 : 0)
    expect(recheck).not.toHaveBeenCalled()
    const [original] = await f.claims()
    expect(original).toMatchObject({ state: 'failed', reason: 'conversation-unavailable' })
    await f.reopen()
    const restarted = await f.coordinator('after-conversation-removal')
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    const [feedback] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
    expect(feedback.reason).toBe('conversation-unavailable')
    expect(await f.claims()).toEqual([original])
    expect(await agentTaskRuntime.get(original.runId)).toBeUndefined()
    expect(await f.persistence().list(asAssistantRunId(original.runId))).toEqual([])
    expect(f.stream).not.toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledTimes(1)
    const next = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    expect(await restarted.claims.readNextWakeAt({ now: f.now() })).toBe(next)
  } finally { recheck.mockRestore(); read.mockRestore(); await f.dispose() }
}, 10_000)

test.each([
  { repeat: 'once', change: 'deleted', reason: 'conversation-unavailable' },
  { repeat: 'daily', change: 'narrowed', reason: 'conversation-scope-changed' },
  { repeat: 'weekly', change: 'restored', reason: 'agent-unavailable' },
  { repeat: 'weekly', change: 'renewed', reason: 'conversation-scope-changed' },
  { repeat: 'daily', change: 'renamed', reason: null },
] as const)('the $repeat dispatch transaction checks edits queued after preparation: $change', async ({ repeat, change, reason }) => {
  const f = await fixture('succeeded', false, repeat)
  const provider = { get: async () => mockDatabase }
  const definitions = createSqliteAgentDefinitionRepository(provider)
  const conversations = createSqliteConversationRepository(provider)
  const source = { id: plan.conversationId, title: 'Synthetic source', providerId: null, model: null,
    systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - 1, updatedAt: dueAt - 1, messages: [],
    enabledTools: ['tool-a', 'tool-b'], resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', tools: 'selected' } as const }
  const read = jest.spyOn(conversationPersistence, 'loadRecord').mockImplementation(conversations.loadRecord)
  const recheck = jest.spyOn(conversationPersistence, 'loadResourceSummary').mockImplementation(conversations.loadResourceSummary)
  try {
    mockDefinitionRead = definitions.get
    await conversations.save(source)
    const first = await f.coordinator()
    const compare = first.claims.compareAndSet
    const writes = jest.spyOn(first.claims, 'compareAndSet')
    if (change === 'renewed') writes.mockImplementationOnce(async (...args) => {
      f.setNow(dueAt + 101)
      return compare(...args)
    })
    writes.mockImplementationOnce(async (...args) => {
      // The application already finished preparation and its final plan read.
      // An edit ahead of the dispatch transaction in the file queue wins.
      if (change === 'deleted') await conversations.remove(source.id)
      else if (change === 'restored') await definitions.replaceSnapshot([{ ...mockDefinition, instructions: 'Replaced' }], [[mockDefinition]])
      else await conversations.save({ ...source, title: 'Renamed', updatedAt: dueAt,
        enabledTools: change === 'renamed' ? ['tool-b', 'tool-a'] : ['tool-a'] })
      return compare(...args)
    })
    f.release.resolve(undefined)
    expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: reason ? 0 : 1, needsReview: 0, conflicts: 0 })
    expect(writes.mock.calls[0][1].state).toBe('dispatching')
    expect(read).toHaveBeenCalledTimes(1)
    const [claim] = await f.claims()
    if (reason) {
      expect(writes).toHaveBeenCalledTimes(change === 'renewed' ? 2 : 1)
      expect(claim).toMatchObject({ state: 'failed', reason })
      expect(await agentTaskRuntime.get(claim.runId)).toBeUndefined()
      expect(await f.persistence().list(asAssistantRunId(claim.runId))).toEqual([])
    } else await f.waitForExecution(0)
    await f.reopen()
    const restarted = await f.coordinator('after-queued-edit')
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    expect(await f.claims()).toEqual([{ ...claim, state: reason ? 'failed' : 'succeeded', reason }])
    expect(f.stream).toHaveBeenCalledTimes(reason ? 0 : 1)
    expect(f.start).toHaveBeenCalledTimes(1)
    const next = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    expect(await restarted.claims.readNextWakeAt({ now: f.now() })).toBe(next)
  } finally { recheck.mockRestore(); read.mockRestore(); await f.dispose() }
}, 10_000)

test.each(['valid', 'missing message', 'invalid answer selection'] as const)('scheduled operation discovery validates but does not capture history: %s', async history => {
  const f = await fixture()
  const conversations = createSqliteConversationRepository({ get: async () => mockDatabase })
  const read = jest.spyOn(conversationPersistence, 'loadRecord').mockImplementation(conversations.loadRecord)
  const recheck = jest.spyOn(conversationPersistence, 'loadResourceSummary').mockImplementation(conversations.loadResourceSummary)
  try {
    await conversations.save({ id: plan.conversationId, title: 'Synthetic source', providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - 2, updatedAt: dueAt - 1,
      messages: [{ id: 'root', role: 'assistant', status: 'done', content: 'Earlier reply', timestamp: dueAt - 2 },
        { id: 'alt', role: 'assistant', status: 'done', content: 'Alternate reply', timestamp: dueAt - 1, answerVersionOf: 'root' }],
      answerVersionSelections: { root: 'alt' } })
    if (history === 'missing message') {
      await mockDatabase.run('DELETE FROM conversation_message_records WHERE conversationId = ? AND ordinal = 1', [plan.conversationId])
    } else if (history === 'invalid answer selection') {
      await mockDatabase.run("UPDATE conversation_record_state SET stateJson = json_set(stateJson, '$.answerVersionSelections.root', 'missing') WHERE conversationId = ?", [plan.conversationId])
    }
    f.release.resolve(undefined)
    const first = await f.coordinator(), tick = await first.scheduler.tick()
    const [claim] = await f.claims()
    expect(read).toHaveBeenCalledTimes(1)
    if (history === 'valid') {
      expect(tick.accepted).toBe(1)
      expect((await f.waitForTerminal(claim.runId)).status).toBe('succeeded')
      const source = jest.mocked(createConversationModelOperationSession).mock.calls[0][0].conversation
      expect(source.messages).toEqual([])
      expect(source.answerVersionSelections).toBeUndefined()
      expect(f.stream.mock.calls[0][0].messages).toEqual([expect.objectContaining({ text: plan.text })])
      expect((await conversations.loadRecord(plan.conversationId))?.messages.map(message => message.id)).toEqual(['root', 'alt'])
    } else {
      expect(tick.accepted).toBe(0)
      expect(claim).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
      expect(createConversationModelOperationSession).not.toHaveBeenCalled()
      expect(f.stream).not.toHaveBeenCalled()
      expect(await agentTaskRuntime.get(claim.runId)).toBeUndefined()
    }
  } finally { recheck.mockRestore(); read.mockRestore(); await f.dispose() }
}, 10_000)

test.each([true, false])('a foreground preparation slower than every lease finishes once (provider available: %s)', async available => {
  const f = await fixture()
  try {
    mockProviderAvailable = available
    mockDefinitionRead = async () => { f.setNow(f.now() + 101); return mockDefinition }
    const owner = await f.coordinator('long-preparation')
    expect(await owner.scheduler.tick()).toMatchObject({ accepted: available ? 1 : 0, conflicts: 0, needsReview: 0 })
    const [original] = await f.claims()
    if (available) {
      await f.entered.promise
      f.release.resolve(undefined)
      await f.waitForTerminal(original.runId)
    }
    expect(await owner.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(await f.claims()).toEqual([expect.objectContaining({ runId: original.runId,
      state: available ? 'succeeded' : 'failed', reason: available ? null : 'preparation-failed' })])
    expect(await owner.claims.readNextWakeAt({ now: f.now() })).toBeNull()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(available ? 1 : 0)
  } finally { await f.dispose() }
}, 10_000)

test.each(['cancelled', 'background'] as const)('interrupted preparation lease renewal allows immediate recovery (%s)', async kind => {
  const f = await fixture(), controller = new AbortController()
  const state = { active: true, foreground: true }
  try {
    const first = await f.coordinator('interrupted-renewal', state)
    mockDefinitionRead = async () => { f.setNow(dueAt + 101); return mockDefinition }
    const reclaim = first.claims.reclaimPrepared
    jest.spyOn(first.claims, 'reclaimPrepared').mockImplementationOnce(async (...args) => {
      const fresh = await reclaim(...args)
      if (kind === 'cancelled') controller.abort()
      else state.foreground = false
      return fresh
    })
    const result = await first.scheduler.tick({ signal: controller.signal })
    expect(result).toMatchObject({ kind, accepted: 0, needsReview: 0 })
    const [original] = await f.claims()
    expect(original.state).toBe('claimed')
    expect(await f.persistence().get(asAssistantRunId(original.runId))).toBeUndefined()
    expect(f.stream).not.toHaveBeenCalled()
    expect(await first.claims.readNextWakeAt({ now: f.now() })).toBe(f.now())
    expect(result.conflicts).toBe(0)

    mockDefinitionRead = async () => mockDefinition
    await f.reopen()
    const foreground = await f.coordinator('after-renewal')
    expect(await foreground.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 1, accepted: 1, reconciled: 1 })
    await f.entered.promise
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    expect(await foreground.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(await f.claims()).toEqual([expect.objectContaining({ id: original.id, runId: original.runId, state: 'succeeded' })])
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect((await f.persistence().list(asAssistantRunId(original.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
  } finally { await f.dispose() }
}, 10_000)

test.each(['once', 'daily', 'weekly'] as const)('%s recovers a fast-clock lease left by a process exit before dispatch', async repeat => {
  const f = await fixture('succeeded', false, repeat)
  try {
    const first = await f.coordinator('before-clock-correction'), period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
    f.setNow(dueAt + period)
    const [original] = await first.claims.claimDue({ now: f.now(), limit: 1 })
    await f.reopen()
    f.setNow(dueAt)
    const restarted = await f.coordinator('after-clock-correction')
    const recoveryClaimIds = await restarted.claims.readRecoveryClaimIds({ now: dueAt })
    expect(recoveryClaimIds).toEqual([original.id])
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    const wakeAt = dueAt + 60_000
    expect(await restarted.claims.readNextWakeAt({ now: dueAt, recoveryClaimIds })).toBe(wakeAt)
    f.setNow(wakeAt - 1)
    await f.reopen()
    const second = await f.coordinator('second-restart')
    expect(await second.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(await second.claims.readNextWakeAt({ now: f.now(), recoveryClaimIds })).toBe(wakeAt)
    expect(f.start).not.toHaveBeenCalled()
    f.setNow(wakeAt)
    expect(await second.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 1, accepted: 1 })
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    expect(await second.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(await f.claims()).toMatchObject([{ id: original.id, runId: original.runId, state: 'succeeded' }])
    expect((await f.plans().get(plan.id))?.nextDueAt).toBe(repeat === 'once' ? null : dueAt + period)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect((await f.persistence().list(asAssistantRunId(original.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
  } finally { await f.dispose() }
}, 10_000)

test.each(['initial', 'renewed'] as const)('clock rollback before the %s dispatch CAS defers only until the original deadline', async lease => {
  const f = await fixture()
  try {
    const first = await f.coordinator('clock-rollback')
    if (lease === 'initial') {
      const launch = first.runs.launch
      jest.spyOn(first.runs, 'launch').mockImplementationOnce((input, { signal, beginDispatch }) =>
        launch(input, { signal, beginDispatch: async binding => {
          f.setNow(dueAt - 1000)
          return beginDispatch ? beginDispatch(binding) : false
        } }))
    } else {
      mockDefinitionRead = async () => { f.setNow(dueAt + 101); return mockDefinition }
      const reclaim = first.claims.reclaimPrepared
      jest.spyOn(first.claims, 'reclaimPrepared').mockImplementationOnce(async (...args) => {
        const fresh = await reclaim(...args)
        f.setNow(dueAt - 1000)
        return fresh
      })
    }
    expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: 0, needsReview: 0, conflicts: 1 })
    const [original] = await f.claims()
    expect(original.state).toBe('claimed')
    expect(await first.claims.readNextWakeAt({ now: f.now() })).toBe(dueAt)
    mockDefinitionRead = async () => mockDefinition
    await f.reopen()
    const restarted = await f.coordinator('after-rollback')
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    expect(await f.persistence().get(asAssistantRunId(original.runId))).toBeUndefined()
    expect(f.stream).not.toHaveBeenCalled()
    f.setNow(dueAt)
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, accepted: 1, reconciled: 1 })
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(await f.claims()).toEqual([expect.objectContaining({ id: original.id, runId: original.runId, state: 'succeeded' })])
    expect(f.stream).toHaveBeenCalledTimes(1)
  } finally { await f.dispose() }
}, 10_000)

test.each(['replaced', 'mismatched', 'unknown'] as const)('a rejected dispatch cannot release a lease on %s evidence', async kind => {
  const f = await fixture()
  try {
    const first = await f.coordinator('rejected-dispatch'), peer = await f.coordinator('replacement')
    let reserved: boolean | undefined
    jest.spyOn(first.runs, 'launch').mockImplementationOnce(async (input, { beginDispatch }) => {
      if (kind === 'replaced') {
        f.setNow(dueAt + 101)
        await peer.claims.claimUnsettled({ now: f.now(), limit: 1 })
      } else f.setNow(dueAt - 1000)
      reserved = await beginDispatch?.()
      if (kind === 'unknown') throw new Error('Synthetic missing receipt')
      return { runId: kind === 'replaced' ? input.runId : 'other-run', kind: 'not-started' }
    })
    expect(await first.scheduler.tick()).toMatchObject({ accepted: 0, needsReview: 0, conflicts: 1 })
    expect(reserved).toBe(false)
    expect(await first.claims.readNextWakeAt({ now: f.now() })).toBe(dueAt + (kind === 'replaced' ? 201 : 100))
    expect(f.stream).not.toHaveBeenCalled()
  } finally { await f.dispose() }
})

test.each([
  { repeat: 'daily', reenableBeforeSettlement: false },
  { repeat: 'weekly', reenableBeforeSettlement: true },
] as const)('pausing a $repeat plan during preparation cancels only the revoked occurrence', async ({ repeat, reenableBeforeSettlement }) => {
  const f = await fixture('succeeded', false, repeat)
  const nextDueAt = dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => prefix + '-before-pause' }, leaseMs: 100,
    onError: jest.fn(), setTimer: () => ({ cancel() {} }) })
  try {
    jest.mocked(createConversationModelOperationSession).mockImplementationOnce(async () => {
      // Pause after the claim but before the public launcher's final binding check.
      await application.setEnabled(plan.id, 1, false)
      if (reenableBeforeSettlement) {
        f.setNow(dueAt + 101)
        await application.setEnabled(plan.id, 2, true)
      }
      return undefined
    })
    await application.start(true)
    const [latest] = await application.listLatestOccurrences({ planIds: [plan.id], order: 'plan-revision' })
    expect(latest).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable', occurrence: { dueAt, planRevision: 1 } })
    expect(await f.persistence().get(asAssistantRunId(latest.claim.runId))).toBeUndefined()
    expect(f.stream).not.toHaveBeenCalled()
    if (!reenableBeforeSettlement) await application.setEnabled(plan.id, 2, true)
    await application.refresh()
    application.stop()
    await f.reopen()
    expect(await f.plans().get(plan.id)).toMatchObject({ revision: 3, enabled: true, nextDueAt })
    const restarted = await f.coordinator('after-pause')
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0 })
    f.setNow(nextDueAt)
    expect(await restarted.scheduler.tick()).toMatchObject({ accepted: 1 })
    const [previous, current] = await f.claims()
    expect(previous).toMatchObject({ state: 'cancelled', runId: latest.claim.runId })
    expect(current.runId).not.toBe(previous.runId)
    f.release.resolve(undefined)
    await f.waitForTerminal(current.runId)
    expect(f.stream).toHaveBeenCalledTimes(1)
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each((['daily', 'weekly'] as const).flatMap(repeat => [false, true].map(lostReceipt => ({ repeat, lostReceipt }))))(
  'pausing a reserved $repeat task in a rollback build settles it before lease expiry (lost receipt: $lostReceipt)', async ({ repeat, lostReceipt }) => {
    const f = await fixture('succeeded', false, repeat)
    const admission = jest.spyOn(harnessAdmission, 'agentHarnessNewRunsEnabled')
    const changed = jest.fn<() => void>(), onError = jest.fn()
    let application: ReturnType<typeof createAgentTaskScheduling> | undefined
    try {
      const first = await f.coordinator(), [reserved] = await first.claims.claimDue({ now: dueAt, limit: 1 })
      admission.mockReturnValue(false)
      await f.reopen()
      f.setNow(dueAt + 1)
      const app = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
        tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
        ids: { next: prefix => prefix + '-rollback-pause' }, onError, setTimer: () => ({ cancel() {} }) })
      application = app
      await app.start(true)
      app.subscribe(changed)
      if (lostReceipt) {
        const transaction = mockDatabase.transaction
        mockDatabase.transaction = async work => {
          mockDatabase.transaction = transaction
          await transaction(work)
          throw new Error('Synthetic missing pause reply')
        }
        await expect(app.setEnabled(plan.id, 1, false)).rejects.toThrow('Synthetic missing pause reply')
      } else expect(await app.setEnabled(plan.id, 1, false)).toMatchObject({ revision: 2, enabled: false })
      expect(changed).toHaveBeenCalled()
      const [observed] = await app.listLatestOccurrences({ planIds: [plan.id], order: 'plan-revision' })
      expect(observed).toMatchObject({ claim: { id: reserved.id, runId: reserved.runId, state: 'cancelled' }, reason: 'plan-unavailable' })
      expect(observed.observationPending).toBeUndefined()
      const enabled = await app.setEnabled(plan.id, 2, true)
      expect(enabled.nextDueAt).toBe(dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000)
      await app.setForeground(false)
      await app.setForeground(true)
      await app.refresh()
      expect(f.start).not.toHaveBeenCalled()
      expect(await f.persistence().get(asAssistantRunId(reserved.runId))).toBeUndefined()
      app.stop()
      admission.mockReturnValue(true)
      await f.reopen()
      const restored = await f.coordinator('after-rollback-pause')
      f.setNow(enabled.nextDueAt! - 1)
      expect(await restored.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      f.setNow(enabled.nextDueAt!)
      expect(await restored.scheduler.tick()).toMatchObject({ dispatched: 1, accepted: 1, claimed: 1 })
      const [old, current] = await f.claims()
      expect(old).toMatchObject({ id: reserved.id, runId: reserved.runId, state: 'cancelled' })
      expect(current.runId).not.toBe(reserved.runId)
      f.release.resolve(undefined)
      await f.waitForExecution(0)
      expect(await restored.scheduler.tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
      expect((await f.claims())[1]).toMatchObject({ runId: current.runId, state: 'succeeded', reason: null })
      await f.reopen()
      expect(await (await f.coordinator('settled-after-rollback-pause')).scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
    } finally { application?.stop(); admission.mockRestore(); await f.dispose() }
  }, 10_000)

test.each([
  { repeat: 'once', change: 'edit' },
  { repeat: 'daily', change: 'pause' },
  { repeat: 'weekly', change: 'edit' },
] as const)('a confirmed unstarted $repeat dispatch settles after a $change before rollback recovery', async ({ repeat, change }) => {
  const f = await fixture('succeeded', false, repeat), controller = new AbortController()
  const state = { active: true, foreground: true }, admission = jest.spyOn(harnessAdmission, 'agentHarnessNewRunsEnabled')
  let application: ReturnType<typeof createAgentTaskScheduling> | undefined
  try {
    const first = await f.coordinator('before-revocation', state), compare = first.claims.compareAndSet
    jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(async (...args) => {
      const barrier = await compare(...args)
      if (!barrier) throw new Error('Expected a committed dispatch barrier')
      f.setNow(dueAt + 1)
      if (change === 'pause') await f.plans().setEnabled(plan.id, 1, false, { now: f.now() })
      else await f.plans().save({ ...plan, repeat, firstDueAt: dueAt + 1_000 }, 1, { now: f.now() })
      state.foreground = false
      controller.abort()
      return barrier
    })
    expect(await first.scheduler.tick({ signal: controller.signal })).toMatchObject({ kind: 'cancelled', accepted: 0, conflicts: 0 })
    const [retired] = await f.claims()
    expect(retired).toMatchObject({ state: 'cancelled', reason: 'plan-unavailable' })
    expect(await f.persistence().get(asAssistantRunId(retired.runId))).toBeUndefined()
    expect(f.stream).not.toHaveBeenCalled()
    const preparations = f.start.mock.calls.length
    admission.mockReturnValue(false)
    await f.reopen()
    const app = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
      tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
      ids: { next: prefix => prefix + '-revoked-barrier' }, onError: jest.fn(), setTimer: () => ({ cancel() {} }) })
    application = app
    await app.start(false)
    await app.setForeground(true)
    await app.refresh()
    const [observed] = await app.listLatestOccurrences({ planIds: [plan.id] })
    expect(observed).toMatchObject({ claim: { id: retired.id, runId: retired.runId, state: 'cancelled' }, reason: 'plan-unavailable' })
    expect(observed.observationPending).toBeUndefined()
    expect(f.start).toHaveBeenCalledTimes(preparations)
    const current = change === 'pause' ? await app.setEnabled(plan.id, 2, true) : await f.plans().get(plan.id)
    app.stop()
    admission.mockRestore()
    await f.reopen()
    f.setNow(current!.nextDueAt!)
    const restored = await f.coordinator('after-revoked-barrier')
    expect(await restored.scheduler.tick()).toMatchObject({ claimed: 1, dispatched: 1, accepted: 1 })
    const [, fresh] = await f.claims()
    expect(fresh.runId).not.toBe(retired.runId)
    f.release.resolve(undefined)
    await f.waitForExecution(0)
    expect(await restored.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(await f.claims()).toEqual([retired, { ...fresh, state: 'succeeded' }])
    expect(f.stream).toHaveBeenCalledTimes(1)
  } finally { application?.stop(); admission.mockRestore(); await f.dispose() }
}, 10_000)

test.each([{ repeat: 'daily', change: 'pause' }, { repeat: 'weekly', change: 'edit' }] as const)(
  'publishes a revoked $repeat not-started dispatch before the next preparation ($change)', async ({ repeat, change }) => {
    const f = await fixture('succeeded', false, repeat), preparing = deferred<void>(), prepare = deferred<void>()
    let tick: ReturnType<ReturnType<typeof createAgentTaskScheduler>['tick']> | undefined
    try {
      await f.plans().save({ ...plan, repeat, id: 'tail-plan' }, undefined, { now: dueAt - 60_000 })
      // Wait for the second task's preparation, not a second read of the first Agent.
      jest.mocked(createConversationModelOperationSession).mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
        preparing.resolve(undefined); await prepare.promise
        return undefined
      })
      const first = await f.coordinator('unstarted-feedback'), compare = first.claims.compareAndSet
      jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(async (...args) => {
        const barrier = await compare(...args)
        if (!barrier) throw new Error('Expected a committed dispatch barrier')
        if (change === 'pause') await f.plans().setEnabled(plan.id, 1, false, { now: dueAt })
        else await f.plans().save({ ...plan, repeat, firstDueAt: dueAt + 1_000 }, 1, { now: dueAt })
        // Rollback at the last time fence proves this invocation never started Harness.
        f.setNow(dueAt - 1)
        return barrier
      })
      const release = first.claims.releaseUnstartedDispatch
      jest.spyOn(first.claims, 'releaseUnstartedDispatch').mockImplementation(async (...args) => {
        const settled = await release(...args)
        f.setNow(dueAt)
        return settled
      })
      const published: ReturnType<typeof first.claims.listLatestOccurrences>[] = []
      const scheduler = createAgentTaskScheduler({ clock: { now: f.now }, claims: first.claims, runs: first.runs,
        isActive: () => true, isForeground: () => true,
        onReconciledBeforeDispatch: () => { published.push(first.claims.listLatestOccurrences({ planIds: [plan.id] })) } })
      tick = scheduler.tick()
      await preparing.promise
      const [retired] = await first.claims.listLatestOccurrences({ planIds: [plan.id] })
      expect(retired).toMatchObject({ claim: { state: 'cancelled' }, reason: 'plan-unavailable' })
      expect((await Promise.all(published)).at(-1)).toEqual([retired])
      expect(published).toHaveLength(2)
      expect(await f.persistence().get(asAssistantRunId(retired.claim.runId))).toBeUndefined()
      expect(f.stream).not.toHaveBeenCalled()
      prepare.resolve(undefined)
      expect(await tick).toMatchObject({ claimed: 2, accepted: 1, conflicts: 0, reconciledClaimIds: [] })
      f.release.resolve(undefined)
      await f.waitForExecution(0)
      expect(await scheduler.tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
      expect((await first.claims.listLatestOccurrences({ planIds: ['tail-plan'] }))[0].claim.state).toBe('succeeded')
      expect(f.stream).toHaveBeenCalledTimes(1)
    } finally {
      prepare.resolve(undefined)
      f.release.resolve(undefined)
      try { await tick } finally { await f.dispose() }
    }
  }, 10_000,
)

test.each(['preparing', 'disabled build', 'disabled build, lost receipt'])(
  'withdrawing a claimed once task prevents a Harness run after recovery (%s)', async stage => {
    const f = await fixture(), preparing = deferred<void>(), prepare = deferred<void>()
    const admission = jest.spyOn(harnessAdmission, 'agentHarnessNewRunsEnabled')
    const onError = jest.fn(), changed = jest.fn<() => void>()
    let application: ReturnType<typeof createAgentTaskScheduling> | undefined, starting: Promise<void> | undefined
    try {
      if (stage === 'preparing') {
        mockDefinitionRead = async () => { preparing.resolve(undefined); await prepare.promise; return mockDefinition }
      } else {
        const first = await f.coordinator()
        await first.claims.claimDue({ now: dueAt, limit: 1 })
        admission.mockReturnValue(false)
        await f.reopen()
        f.setNow(dueAt + 101)
      }
      const app = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
        tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
        ids: { next: prefix => prefix + '-viewer' }, onError, setTimer: () => ({ cancel() {} }) })
      application = app
      starting = app.start(true)
      await (stage === 'preparing' ? preparing.promise : starting)
      const [visible] = await app.listLatestOccurrences({ planIds: [plan.id] })
      expect(visible.claim.state).toBe('claimed')
      if (stage !== 'preparing') await app.withSuspended(async () => {
        await expect(app.withdrawClaimedOnce(visible.claim)).rejects.toThrow('agent_task_schedule_mutation_suspended')
      })
      app.subscribe(changed)
      if (stage === 'disabled build, lost receipt') {
        const transaction = mockDatabase.transaction
        mockDatabase.transaction = async work => {
          mockDatabase.transaction = transaction
          await transaction(work)
          throw new Error('Synthetic missing commit reply')
        }
        await expect(app.withdrawClaimedOnce(visible.claim)).rejects.toThrow('Synthetic missing commit reply')
      } else {
        expect(await app.withdrawClaimedOnce(visible.claim)).toMatchObject({ claim: { state: 'cancelled' } })
      }
      expect(changed).toHaveBeenCalled()
      prepare.resolve(undefined)
      await starting
      await app.setForeground(false)
      await app.setForeground(true)
      app.stop()
      admission.mockReturnValue(true)
      await f.reopen()
      f.setNow(dueAt + 86_400_000)
      const restored = await f.coordinator('restored')
      expect(await restored.scheduler.tick()).toMatchObject({ dispatched: 0, accepted: 0 })
      expect(await f.claims()).toEqual([{ id: visible.claim.id, runId: visible.claim.runId, state: 'cancelled', reason: 'plan-unavailable' }])
      expect(await f.persistence().get(asAssistantRunId(visible.claim.runId))).toBeUndefined()
      expect(f.start).toHaveBeenCalledTimes(stage === 'preparing' ? 1 : 0)
      expect(f.stream).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      prepare.resolve(undefined)
      try { await starting } finally { application?.stop(); admission.mockRestore(); await f.dispose() }
    }
  }, 10_000)

test('a second owner taking the expired lease during preparation fences the late starter before Harness', async () => {
  const f = await fixture(), preparing = deferred<void>(), prepare = deferred<void>()
  mockDefinitionRead = async () => { preparing.resolve(undefined); await prepare.promise; return mockDefinition }
  const first = await f.coordinator('slow-preparation')
  const tick = first.scheduler.tick()
  try {
    await preparing.promise
    const [original] = await f.claims()
    f.setNow(dueAt + 101)
    mockDefinitionRead = async () => mockDefinition
    const second = await f.coordinator('replacement-preparation')
    expect(await second.scheduler.tick()).toMatchObject({ claimed: 0, accepted: 1, needsReview: 0 })
    await f.entered.promise
    prepare.resolve(undefined)
    expect(await tick).toMatchObject({ accepted: 0, conflicts: 1 })
    expect(await f.claims()).toEqual([expect.objectContaining({ runId: original.runId, state: 'accepted' })])
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    expect(await second.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect((await f.persistence().list(asAssistantRunId(original.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
  } finally {
    prepare.resolve(undefined)
    await tick
    await f.dispose()
  }
}, 10_000)

test.each([
  { repeat: 'once', fault: 'cancelled' }, { repeat: 'daily', fault: 'read failed' },
  { repeat: 'weekly', fault: 'cancelled after renewal' }, { repeat: 'weekly', fault: 'lost refusal reply' },
] as const)('the $repeat dispatch guard yields only a rolled-back preparation on $fault', async ({ repeat, fault }) => {
  const f = await fixture('succeeded', false, repeat)
  const controller = new AbortController(), error = new Error('Synthetic guard interruption')
  try {
    const first = await f.coordinator('interrupted-guard')
    const committed = fault === 'lost refusal reply'
    if (committed) {
      const compare = first.claims.compareAndSet
      jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(async (...args) => {
        await mockConversations.remove(plan.conversationId)
        await compare(...args)
        throw error
      })
    } else {
      if (fault === 'cancelled after renewal') first.checkDispatchBinding.mockImplementationOnce(async (...args) => {
        f.setNow(dueAt + 101)
        return checkAgentTaskDispatchBinding(...args)
      })
      first.checkDispatchBinding.mockImplementationOnce(async (...args) => {
        if (fault === 'read failed') throw error
        controller.abort(error)
        return checkAgentTaskDispatchBinding(...args)
      })
    }
    await expect(first.scheduler.tick({ signal: controller.signal })).rejects.toBe(error)
    const [original] = await f.claims()
    expect(original).toMatchObject(committed ? { state: 'failed', reason: 'conversation-unavailable' } : { state: 'claimed', reason: null })
    expect(await agentTaskRuntime.get(original.runId)).toBeUndefined()
    expect(f.stream).not.toHaveBeenCalled()
    // No advance to lease expiry. A fresh foreground must observe the exact
    // same occurrence now, without re-admitting a committed refusal.
    await f.reopen()
    const restarted = await f.coordinator('retry-after-guard')
    const next = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    expect(await restarted.claims.readNextWakeAt({ now: f.now() })).toBe(committed ? next : f.now())
    f.release.resolve(undefined)
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, accepted: committed ? 0 : 1, needsReview: 0 })
    if (!committed) {
      await f.waitForExecution(0)
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    }
    expect(await f.claims()).toEqual([committed ? original : { ...original, state: 'succeeded' }])
    expect(await restarted.claims.readNextWakeAt({ now: f.now() })).toBe(next)
    expect(f.stream).toHaveBeenCalledTimes(committed ? 0 : 1)
    expect((await f.persistence().list(asAssistantRunId(original.runId))).filter(entry => entry.type === 'run.created'))
      .toHaveLength(committed ? 0 : 1)
  } finally { await f.dispose() }
}, 10_000)

test.each([false, true])('a dispatch write error during final preparation surfaces without admitting Harness (committed: %s)', async committed => {
  const f = await fixture(), error = new Error('Synthetic dispatch write error')
  try {
    const first = await f.coordinator('dispatch-write')
    const compare = first.claims.compareAndSet
    jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(async (...args) => {
      if (committed) await compare(...args)
      throw error
    })
    await expect(first.scheduler.tick()).rejects.toBe(error)
    const [original] = await f.claims()
    expect(original.state).toBe(committed ? 'dispatching' : 'claimed')
    expect(await f.persistence().get(asAssistantRunId(original.runId))).toBeUndefined()
    f.setNow(dueAt + 101)
    const resumed = await f.coordinator('dispatch-write-recovery')
    expect(await resumed.scheduler.tick()).toMatchObject({ accepted: committed ? 0 : 1, needsReview: committed ? 1 : 0 })
    if (!committed) await f.entered.promise
    expect(f.stream).toHaveBeenCalledTimes(committed ? 0 : 1)
  } finally { await f.dispose() }
}, 10_000)

test.each(['daily', 'weekly'] as const)('a missing %s run after a dispatch crash holds later occurrences even after re-enabling', async repeat => {
  const f = await fixture('succeeded', false, repeat)
  const nextDueAt = dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
  try {
    const first = await f.coordinator('before-dispatch-crash')
    const [original] = await first.claims.claimDue({ now: dueAt, limit: 1 })
    expect(await first.claims.compareAndSet(original, { state: 'dispatching' }, { now: dueAt })).toBeDefined()
    await f.reopen()
    expect(await mockRuntime.recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
    f.setNow(nextDueAt)
    const resumed = await f.coordinator('after-dispatch-crash')
    expect(await resumed.scheduler.tick()).toMatchObject({ needsReview: 1, claimed: 0, dispatched: 0 })
    await f.plans().setEnabled(plan.id, 1, false, { now: f.now() })
    expect(await f.plans().setEnabled(plan.id, 2, true, { now: f.now() })).toMatchObject({ enabled: true, nextDueAt })
    expect(await resumed.scheduler.tick()).toMatchObject({ needsReview: 1, claimed: 0, dispatched: 0 })
    expect(await resumed.claims.readNextWakeAt({ now: f.now() })).toBeNull()
    expect(await resumed.claims.listLatestOccurrences({ planIds: [plan.id], order: 'plan-revision' })).toMatchObject([{
      claim: { id: original.id, runId: original.runId, state: 'needs-review' }, reason: 'missing-run',
      occurrence: { dueAt, planRevision: 1 },
    }])
    expect(await f.claims()).toHaveLength(1)
    expect(f.start).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
  } finally { await f.dispose() }
}, 10_000)

test.each(['committed', 'taken over'] as const)('a failed admission write reply cannot yield a %s revision', async state => {
  const f = await fixture(), error = new Error('Controlled schedule admission receipt failure')
  try {
    const first = await f.coordinator('admission-write'), peer = await f.coordinator('admission-peer')
    const compare = first.claims.compareAndSet
    jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(compare).mockImplementationOnce(async (...args) => {
      if (state === 'committed') await compare(...args)
      else {
        f.setNow(dueAt + 101)
        expect(await peer.claims.claimUnsettled({ now: f.now(), limit: 1 })).toHaveLength(1)
      }
      throw error
    })
    await expect(first.scheduler.tick()).rejects.toBe(error)
    await f.entered.promise
    const [original] = await f.claims()
    expect(original.state).toBe(state === 'committed' ? 'accepted' : 'dispatching')
    if (state === 'taken over') {
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 0 })
      f.setNow(f.now() + 101)
    }
    f.release.resolve(undefined)
    await f.waitForExecution(0)
    expect(await peer.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(await f.claims()).toEqual([{ ...original, state: 'succeeded' }])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
  } finally { await f.dispose() }
}, 10_000)

test.each(['confirmed', 'lost'] as const)('background during a real %s admission reply permits observation only after launch returns', async receipt => {
  const f = await fixture(), admitted = deferred<void>(), reply = deferred<void>()
  const state = { active: true, foreground: true }, controller = new AbortController()
  f.start.mockImplementationOnce(async (...args) => {
    const run = await agentTaskRuntime.start(...args)
    await f.entered.promise
    admitted.resolve(undefined)
    await reply.promise
    if (receipt === 'lost') throw new Error('Controlled lost reply after actual Harness admission')
    return run
  })
  const first = await f.coordinator('integration-accepted-background', state)
  const tick = first.scheduler.tick({ signal: controller.signal })
  try {
    await admitted.promise
    const [original] = await f.claims()
    state.foreground = false
    controller.abort()
    const foreground = await f.coordinator('integration-accepted-foreground')
    expect(await foreground.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 0 })
    reply.resolve(undefined)
    expect(await tick).toMatchObject({ kind: 'cancelled', dispatched: 1, accepted: 0 })
    expect((await f.claims())[0].state).toBe('dispatching')
    expect((await f.persistence().get(asAssistantRunId(original.runId)))?.status).toBe('running')
    // Once the invocation has returned, even a lost reply needs only a read
    // of the fixed run. Do not advance the clock to expire its lease.
    expect(await foreground.claims.readNextWakeAt({ now: dueAt, recoveryClaimIds: [original.id] })).toBe(dueAt)
    expect(await foreground.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect((await f.claims())[0]).toMatchObject({ runId: original.runId, state: 'running' })
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    await foreground.scheduler.tick()
    await f.reopen()
    const reopened = await f.coordinator('integration-accepted-reopened', state)
    expect(await reopened.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect((await f.persistence().list(asAssistantRunId(original.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
  } finally {
    reply.resolve(undefined)
    f.release.resolve(undefined)
    await tick
    await f.dispose()
  }
}, 10_000)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['before-claim', 'run-read', 'result-write'] as const).map(stage => ({ repeat, stage })),
))(
  'explicit refresh recovers a missed $repeat Harness failure without waiting for the lease ($stage)', async ({ repeat, stage }) => {
    const f = await fixture('failed', false, repeat)
    const failure = new Error('Synthetic schedule observation unavailable')
    const reported = deferred<unknown>()
    const provider = { get: jest.fn(async () => mockDatabase) }
    const get = jest.fn(agentTaskRuntime.get)
    const deadlines = new Set<number>()
    const application = createAgentTaskScheduling({ provider,
      tasks: { ...agentTaskRuntime, start: f.start, get, subscribe: listener => agentTaskRuntime.subscribe(event => {
        if (event.journalEntry.type === 'run.failed') {
          if (stage === 'before-claim') provider.get.mockRejectedValueOnce(failure)
          else if (stage === 'run-read') get.mockRejectedValueOnce(failure)
        }
        return listener(event)
      }) },
      clock: { now: () => dueAt }, ids: { next: prefix => prefix + '-observation' }, onError: reported.resolve,
      setTimer(_callback, delay) { deadlines.add(delay); return { cancel() { deadlines.delete(delay) } } },
    })
    const recovery = application.observationRecovery
    try {
      await application.start(true)
      await f.entered.promise
      await application.refresh()
      const [claim] = await f.claims()
      expect(claim.state).toBe('running')
      if (stage === 'result-write') {
        await mockDatabase.exec(`CREATE TEMP TRIGGER reject_result BEFORE UPDATE OF state ON agent_task_schedule_claims
          WHEN NEW.state = 'failed' BEGIN SELECT RAISE(ABORT, 'Controlled result write failure'); END`)
      }
      f.release.resolve(undefined)
      expect((await f.waitForTerminal(claim.runId)).status).toBe('failed')
      if (stage === 'result-write') {
        expect(await reported.promise).toMatchObject({ message: expect.stringContaining('Controlled result write failure') })
        await mockDatabase.exec('DROP TRIGGER reject_result')
      } else expect(await reported.promise).toBe(failure)
      expect(recovery.needed()).toBe(true)
      expect((await application.listLatestOccurrences({ planIds: [plan.id] }))[0].claim.state).toBe('running')
      expect(deadlines.size).toBe(0)

      await recovery.retry()
      expect(recovery.needed()).toBe(false)
      const [retried] = await application.listLatestOccurrences({ planIds: [plan.id] })
      expect(retried.claim).toMatchObject({ id: claim.id, runId: claim.runId, state: 'failed' })
      expect(retried.observationPending).toBeUndefined()
      const nextDueAt = repeat === 'once' ? null : dueAt + 86_400_000 * (repeat === 'daily' ? 1 : 7)
      expect((await f.plans().get(plan.id))?.nextDueAt).toBe(nextDueAt)
      expect([...deadlines]).toEqual(repeat === 'once' ? [] : [60_000])
      provider.get.mockClear()
      await recovery.retry()
      await application.setForeground(false)
      await recovery.retry()
      application.stop()
      await recovery.retry()
      expect(provider.get).not.toHaveBeenCalled()
      expect(deadlines.size).toBe(0)
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).toHaveBeenCalledTimes(1)
    } finally { application.stop(); await f.dispose() }
  }, 10_000,
)

test.each([
  { repeat: 'daily', outcome: 'failed' }, { repeat: 'weekly', outcome: 'succeeded' },
] as const)('returning to foreground publishes the $repeat $outcome result before the next preparation finishes', async ({ repeat, outcome }) => {
  const f = await fixture(outcome, false, repeat)
  const preparing = deferred<void>(), prepare = deferred<void>(), onError = jest.fn()
  let sequence = 0, returning: Promise<void> | undefined
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => `${prefix}-feedback-${++sequence}` }, onError,
    setTimer: () => ({ cancel() {} }) })
  const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id], order: 'plan-revision' }))[0]
  try {
    await application.start(true)
    await f.entered.promise
    await application.refresh()
    const initial = await latest()
    expect(initial.claim.state).toBe('running')
    const page: Awaited<ReturnType<typeof latest>>[] = []
    const unsubscribe = application.subscribe(async () => { page.push(await latest()) })
    await application.setForeground(false)
    f.release.resolve(undefined)
    await f.waitForExecution(0)
    expect((await f.persistence().get(asAssistantRunId(initial.claim.runId)))?.status).toBe(outcome)
    expect(page).toHaveLength(0)

    f.setNow(dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000)
    mockDefinitionRead = async () => { preparing.resolve(undefined); await prepare.promise; return mockDefinition }
    returning = application.setForeground(true)
    await preparing.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    const current = await latest()
    expect(current).toMatchObject({ claim: { state: 'claimed' }, observationPending: true,
      previousResult: { claim: { runId: initial.claim.runId, state: outcome } } })
    expect(current.claim.runId).not.toBe(initial.claim.runId)
    expect(page).toEqual([current])
    expect(application.getSettledForegroundPhase()).toBeUndefined()
    expect(f.stream).toHaveBeenCalledTimes(1)

    prepare.resolve(undefined)
    await returning
    await f.waitForExecution(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(page.at(-1)?.claim).toMatchObject({ runId: current.claim.runId, state: outcome })
    expect(f.start).toHaveBeenCalledTimes(2)
    expect(f.stream).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
    unsubscribe()
  } finally {
    application.stop()
    prepare.resolve(undefined)
    try { await returning } finally { await f.dispose() }
  }
}, 10_000)

const terminalFailures = ['none', 'rollback', 'background rollback', 'lost reply', 'budget sync'] as const
test.each(terminalFailures)('the execution host rechecks the admitted run without replay (terminal failure: %s)', async failure => {
  const committed = failure !== 'rollback' && failure !== 'background rollback'
  const executionHost = createAssistantExecutionHost({ resources: createExecutionResources(), pause: jest.fn(async () => {}),
    port: createExpoAndroidAgentExecutionPort({ platform: { os: 'test', version: 0 } }) })
  const f = await fixture('failed', false, 'daily', { governance: {
    created: async () => {}, beforeAttempt: async () => {}, executionStarted: executionHost.executionStarted,
    async lifecycle(run) {
      if (failure !== 'budget sync' || run.status !== 'failed') return executionHost.persisted(projectRunSnapshot(run))
      // The journal committed but the real governance hook fails before the UI projection.
      const { assistantRunGovernance, assistantRunBudgetStore } = jest.requireActual<typeof import('./assistantRunGovernance')>('./assistantRunGovernance')
      const get = jest.spyOn(assistantRunBudgetStore, 'get').mockRejectedValueOnce(new Error('Synthetic budget sync failure'))
      jest.mocked(assistantExecutionHost.persisted).mockImplementationOnce(executionHost.persisted)
      jest.mocked(assistantExecutionHost.requestAgentStatusCheck).mockImplementationOnce(executionHost.requestAgentStatusCheck)
      try { await assistantRunGovernance.lifecycle(run) } finally { get.mockRestore() }
    },
  } })
  const setTimer = jest.fn(() => ({ cancel() {} }))
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase }, executionHost,
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => prefix + '-write-gap' }, onError: jest.fn(), setTimer })
  const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id] }))[0]
  const check = jest.fn<(runId: string) => void>()
  jest.mocked(assistantExecutionHost.subscribeAgentStatus).mockImplementationOnce(executionHost.subscribeAgentStatus)
  const stopChecks = agentTaskRuntime.subscribeExecutionCheck(check)
  try {
    await application.start(true)
    await f.entered.promise
    await application.refresh()
    const { claim, executionUnconfirmed } = await latest()
    expect(claim.state).toBe('running')
    expect(executionUnconfirmed).toBeUndefined()
    const changed = jest.fn(() => {})
    const unsubscribe = application.subscribe(changed)
    if (failure === 'lost reply') {
      const append = f.persistence().appendAndSave
      jest.spyOn(f.persistence(), 'appendAndSave').mockImplementation(async (...args) => {
        await append(...args)
        if (args[0].type === 'run.failed') throw new Error('Synthetic lost commit reply')
      })
    } else if (!committed) {
      await mockDatabase.exec(`CREATE TEMP TRIGGER reject_terminal BEFORE INSERT ON assistant_run_journal
        WHEN NEW.type = 'run.failed' BEGIN SELECT RAISE(ABORT, 'Synthetic terminal write failure'); END`)
    }
    if (failure === 'background rollback') await application.setForeground(false)
    f.release.resolve(undefined)
    expect(await f.waitForExecution(0)).toMatchObject({ ok: false,
      error: { code: failure === 'none' ? 'provider_failed' : 'persistence_failed' } })
    await new Promise<void>(resolve => setImmediate(resolve))
    if (failure === 'background rollback') {
      expect(changed).not.toHaveBeenCalled()
      await application.setForeground(true)
    }
    expect(changed).toHaveBeenCalledTimes(1)
    unsubscribe()
    const row = await latest()
    expect(row.claim).toMatchObject({ runId: claim.runId, state: committed ? 'failed' : 'running' })
    expect(row.executionUnconfirmed).toBe(committed ? undefined : true)
    expect(check.mock.calls).toEqual(failure === 'none' ? [] : [[claim.runId]])
    const stored = await agentTaskRuntime.get(claim.runId)
    expect(stored?.status).toBe(row.claim.state)
    jest.mocked(assistantExecutionHost.hasUnconfirmedExecution).mockImplementationOnce(executionHost.hasUnconfirmedExecution)
    expect(agentTaskRuntime.hasUnconfirmedExecution(claim.runId, stored!.status)).toBe(!committed)
    if (committed) expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 60_000)
    else {
      expect(setTimer).not.toHaveBeenCalled()
      await mockDatabase.exec('DROP TRIGGER reject_terminal')
      f.setNow(dueAt + 86_400_000)
      await application.refresh()
      expect((await latest()).executionUnconfirmed).toBe(true)
    }
    application.stop()
    await f.reopen()
    expect(await mockRuntime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: committed ? [] : [
      { id: claim.runId, status: 'paused', lifecycleCheckpoint: { waitingReason: 'process_restart' } },
    ] })
    const reopened = await f.coordinator('integration-write-gap-reopened')
    expect(await reopened.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(await f.claims()).toEqual([expect.objectContaining({ runId: claim.runId, state: committed ? 'failed' : 'paused' })])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
  } finally { stopChecks(); application.stop(); await f.dispose() }
}, 10_000)

test('manual preparation drains before real SQLite reset without waiting for the accepted Harness completion', async () => {
  const f = await fixture()
  const preparing = deferred<void>(), prepare = deferred<void>()
  mockDefinitionRead = async () => { preparing.resolve(undefined); await prepare.promise; return mockDefinition }
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: () => dueAt }, ids: { next: prefix => `${prefix}-manual-integration` }, onError: jest.fn() })
  // Hold only the external launch reply until the real Harness reaches its
  // synthetic provider. Clearing immediately after run.started may instead
  // stop safely before the first provider request; this case needs live work.
  f.start.mockImplementationOnce(async (...args) => {
    const accepted = await agentTaskRuntime.start(...args)
    await f.entered.promise
    return accepted
  })
  const clear = jest.fn(async () => { await f.persistence().clear!(); await application.clearData() })
  const starting = application.startTask({ conversationId: plan.conversationId, agentId: plan.agentId,
    agentRevision: plan.agentRevision, text: plan.text })
  let resetting: Promise<void> | undefined
  try {
    await preparing.promise
    resetting = application.withSuspended(clear)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(clear).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
    await expect(application.startTask({ conversationId: plan.conversationId, agentId: plan.agentId,
      agentRevision: plan.agentRevision, text: 'New synthetic request' }))
      .rejects.toThrow('agent_task_schedule_mutation_suspended')

    prepare.resolve(undefined)
    const accepted = await starting
    await f.entered.promise
    expect(accepted.contextSnapshotId).toBe('context-integration-1')
    expect(accepted.id).toBe('run-integration-2')
    await resetting
    expect(clear).toHaveBeenCalledTimes(1)
    expect(await f.persistence().get(accepted.id)).toBeUndefined()
    expect(await f.plans().get(plan.id)).toBeNull()

    f.release.resolve(undefined)
    expect((await f.waitForExecution(0)).ok).toBe(false)
    expect(await f.persistence().list(accepted.id)).toEqual([])
    expect(await f.persistence().listRecoverable()).toEqual([])
    await f.reopen()
    expect(await f.persistence().get(accepted.id)).toBeUndefined()
    expect(await f.plans().get(plan.id)).toBeNull()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  } finally {
    prepare.resolve(undefined)
    f.release.resolve(undefined)
    await Promise.allSettled([starting, resetting])
    application.stop()
    await f.dispose()
  }
}, 10_000)

async function readScheduledContext(runId: string) {
  const run = await agentTaskRuntime.get(runId)
  if (!run) throw new Error('Missing scheduled run')
  const snapshots = createSqliteContextSnapshotRepository({ get: async () => mockDatabase })
  const record = await snapshots.get(run.contextSnapshotId)
  expect(record).toMatchObject({ conversationId: plan.conversationId, providerContext: '', sources: [], citations: [],
    snapshot: { id: run.contextSnapshotId, conversationMessageIds: [], knowledgeSourceIds: [], memoryIds: [],
      attachmentIds: [], approvedToolContextIds: [] } })
  expect(record?.requestMessageId).toBeUndefined()
  return run.contextSnapshotId
}

test.each(['once', 'daily', 'weekly'] as const)('a rejected %s context write never admits a run or replays its occurrence', async repeat => {
  const f = await fixture('succeeded', false, repeat)
  try {
    await mockDatabase.exec(`CREATE TEMP TRIGGER reject_context BEFORE INSERT ON knowledge_context_snapshots
      BEGIN SELECT RAISE(ABORT, 'Controlled snapshot write failure'); END`)
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: 0, needsReview: 0, conflicts: 0 })
    expect(first.checkDispatchBinding).not.toHaveBeenCalled()
    const [original] = await f.claims()
    expect(original).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
    expect(f.stream).not.toHaveBeenCalled()
    await f.reopen() // Drops the temporary trigger, not the failed receipt.
    const restarted = await f.coordinator('after-context-write-failure')
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(await f.claims()).toEqual([original])
    expect(await agentTaskRuntime.get(original.runId)).toBeUndefined()
    expect(await mockDatabase.getAll('SELECT id FROM knowledge_context_snapshots')).toEqual([])
    if (repeat !== 'once') {
      f.setNow(dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000)
      f.release.resolve(undefined)
      expect(await restarted.scheduler.tick()).toMatchObject({ accepted: 1, claimed: 1 })
      await f.waitForExecution(0)
      const [retained, next] = await f.claims()
      expect(retained).toEqual(original)
      expect(next.runId).not.toBe(original.runId)
      const id = await readScheduledContext(next.runId)
      expect(await mockDatabase.getAll('SELECT id FROM knowledge_context_snapshots')).toEqual([{ id }])
    }
    expect(f.stream).toHaveBeenCalledTimes(repeat === 'once' ? 0 : 1)
  } finally { await f.dispose() }
}, 10_000)

test.each(['succeeded', 'failed'] as const)(
  'real scheduled Harness admission is not completion and reconciles durable %s without replay after reopen', async outcome => {
    const f = await fixture(outcome)
    try {
      const first = await f.coordinator()
      const admitted = await first.scheduler.tick()
      expect(admitted).toMatchObject({ dispatched: 1, accepted: 1 })
      await f.entered.promise
      const [claim] = await f.claims()
      expect(claim.state).toBe('accepted')
      expect(f.start.mock.calls[0][1]?.runId).toBe(claim.runId)
      expect(await first.runs.read(claim.runId, {})).toEqual({ runId: claim.runId, status: 'running' })
      expect((await f.persistence().get(asAssistantRunId(claim.runId)))?.status).toBe('running')
      expect((await f.plans().get(plan.id))?.nextDueAt).toBeNull()
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
      expect((await f.claims())[0].state).toBe('running')
      expect(f.start).toHaveBeenCalledTimes(1)

      f.release.resolve(undefined)
      await f.waitForTerminal(claim.runId)
      const completed = await f.persistence().get(asAssistantRunId(claim.runId))
      expect(completed?.status).toBe(outcome)
      if (outcome === 'succeeded') expect(completed?.result?.outputText).toBe('Synthetic completed result')
      else expect(completed?.failure?.code).toBe('provider_failed')
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
      expect((await f.claims())[0].state).toBe(outcome)

      await f.reopen()
      const restarted = await f.coordinator('integration-restarted-owner')
      expect(await readScheduledContext(claim.runId)).toBe(completed?.contextSnapshotId)
      expect(await restarted.runs.read(claim.runId, {})).toEqual({ runId: claim.runId, status: outcome })
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(await f.claims()).toHaveLength(1)
      expect((await f.persistence().list(asAssistantRunId(claim.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).toHaveBeenCalledTimes(1)
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
      expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  }, 10_000,
)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['succeeded', 'failed'] as const).map(outcome => ({ repeat, outcome })),
))('removing a settled $repeat $outcome plan retains its Harness journal and blocks every old creation after reopen', async ({ repeat, outcome }) => {
  const f = await fixture(outcome, false, repeat), onError = jest.fn()
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
    ids: { next: prefix => prefix + '-removal-must-not-start' }, onError })
  try {
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ accepted: 1 })
    const [original] = await f.claims()
    f.release.resolve(undefined)
    await f.waitForTerminal(original.runId)
    expect(await first.scheduler.tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
    const before = await agentTaskRuntime.get(original.runId)
    const journal = await f.persistence().list(asAssistantRunId(original.runId))
    expect(before?.status).toBe(outcome)
    expect(journal.filter(entry => entry.type === 'run.created')).toHaveLength(1)
    await application.remove(plan.id, 1)
    expect(await application.list({ conversationId: plan.conversationId })).toEqual([])
    expect(await agentTaskRuntime.get(original.runId)).toEqual(before)
    expect(await f.persistence().list(asAssistantRunId(original.runId))).toEqual(journal)
    const history = await f.claims()
    expect(history).toEqual([{ ...original, state: outcome }])
    await f.reopen()
    f.setNow(dueAt + 30 * 86_400_000)
    const restarted = await f.coordinator('after-plan-removal')
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(await f.claims()).toEqual(history)
    expect(await agentTaskRuntime.get(original.runId)).toEqual(before)
    expect(await f.persistence().list(asAssistantRunId(original.runId))).toEqual(journal)
    const { enabled: _enabled, ...creation } = { ...plan, repeat }
    await expect(application.findCreated(creation)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    await expect(application.create(creation)).rejects.toBeInstanceOf(AgentTaskExecutionPlanRetiredError)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each([
  { repeat: 'once', state: 'needs-review' },
  { repeat: 'daily', state: 'accepted' },
  { repeat: 'weekly', state: 'running' },
] as const)('restart while $repeat is $state pauses the same Harness before scheduling and waits for explicit cancellation', async ({ repeat, state }) => {
  const f = await fixture('succeeded', state === 'needs-review', repeat)
  const period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
  try {
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ dispatched: 1 })
    await f.entered.promise
    if (state === 'running') expect(await first.scheduler.tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
    const [original] = await f.claims()
    expect(original.state).toBe(state)
    const runId = asAssistantRunId(original.runId)
    await f.reopen('running-checkpoint')
    f.setNow(dueAt + period + 101)
    expect(await agentTaskRuntime.get(runId)).toMatchObject({ status: 'running' })
    expect(await mockRuntime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id: runId, status: 'paused',
      lifecycleCheckpoint: { waitingReason: 'process_restart' } }] })
    const recovered = await f.coordinator('integration-after-interruption')
    expect(await recovered.scheduler.tick()).toMatchObject({ reconciled: 1, dispatched: 0, claimed: 0, needsReview: 0 })
    const [latest] = await recovered.claims.listLatestOccurrences({ planIds: [plan.id] })
    expect(latest).toMatchObject({ claim: { id: original.id, runId, state: 'paused' }, reason: null })

    await f.reopen()
    expect(await mockRuntime.recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
    const restarted = await f.coordinator('integration-already-paused')
    expect(await restarted.scheduler.tick()).toMatchObject({ reconciled: 1, claimed: 0, dispatched: 0 })
    expect(await restarted.runs.read(runId, {})).toEqual({ runId, status: 'paused' })
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()

    expect(await agentTaskRuntime.cancel(runId)).toMatchObject({ ok: true, value: { id: runId, status: 'cancelled' } })
    const nextCount = repeat === 'once' ? 0 : 1
    expect(await restarted.scheduler.tick()).toMatchObject({ reconciled: 1, claimed: nextCount, dispatched: nextCount, accepted: nextCount })
    const claims = await f.claims()
    expect(claims).toHaveLength(1 + nextCount)
    expect(claims[0]).toMatchObject({ id: original.id, runId, state: 'cancelled' })
    if (repeat !== 'once') {
      expect(claims[1].runId).not.toBe(runId)
      await f.waitForTerminal(claims[1].runId)
      expect(await restarted.scheduler.tick()).toMatchObject({ reconciled: 1, dispatched: 0 })
      expect((await f.claims())[1].state).toBe('succeeded')
    }
    expect(f.start).toHaveBeenCalledTimes(1 + nextCount)
    expect(f.stream).toHaveBeenCalledTimes(1 + nextCount)
    const journal = await f.persistence().list(runId)
    expect(journal.filter(entry => entry.type === 'run.created')).toHaveLength(1)
    expect(journal.filter(entry => entry.type === 'run.paused')).toHaveLength(1)
    expect(journal.some(entry => entry.type === 'run.resumed' || entry.type === 'run.succeeded')).toBe(false)
  } finally { await f.dispose() }
}, 10_000)

// Load the real session alongside the other suite dependencies, outside the
// individual confirmation scenarios' execution deadlines.
const realOperations = jest.requireActual<typeof import('./conversationModelOperationRuntime')>('./conversationModelOperationRuntime')

// Recreate the production operation session for start and approval, including
// the frozen Agent scope, pending identity and confirmation lifetime. Only the
// catalog and the final operation are synthetic; nothing reaches a device.
async function bindConfirmationOperation(f: Awaited<ReturnType<typeof fixture>>, includeRead = false) {
  const previous = mockDefinition
  mockDefinition = { ...previous, modelBinding: { ...previous.modelBinding, actionCapability: 'native_tool_calling' } }
  const operation: ModelOperationDescriptor = {
    id: 'sample-note', name: 'Synthetic note', description: 'Acknowledge a synthetic note',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, permission: 'read-write',
    requiresConfirmation: true, capabilityScopes: ['source:builtin', 'permission:read-write'],
    executor: { kind: 'builtin', id: 'sample-note' }, availability: { status: 'available' },
  }
  const operations = [operation]
  if (includeRead) {
    const { id, name, description, inputSchema } = KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST
    operations.push({ id, name, description, inputSchema, permission: 'read-only', requiresConfirmation: false,
      capabilityScopes: ['source:rag', 'permission:read-only'], executor: { kind: 'rag', id }, availability: { status: 'available' } })
    mockDefinition.knowledgeIds = ['integration-source']
  }
  const catalog = createModelOperationCatalogSnapshot(operations)
  if (!catalog.ok) throw new Error(catalog.message)
  const tagged = formatTaggedModelOperationPrompt(catalog.snapshot)
  if (!tagged.ok) throw new Error(tagged.message)
  mockDefinition.allowedToolIds = operations.map(item => item.id)
  await createSqliteAgentDefinitionRepository({ get: async () => mockDatabase }).replaceSnapshot([mockDefinition], [[previous]])
  const execute = jest.fn<ConversationModelOperationSessionDependencies['executeExternal']>().mockResolvedValue({
    summary: 'Confirmed', observation: { ok: true, status: 'done', output: 'Confirmed', blocks: [],
      diagnostic: { id: 'note', type: 'tool', title: 'Synthetic note', status: 'done' } },
  })
  jest.mocked(createConversationModelOperationSession).mockImplementation(input => realOperations.createConversationModelOperationSession({
    ...input, provider: { ...input.provider, capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, nativeTools: true } },
    settings: { ...input.settings, agentWorkflowAllowReadWriteTools: true },
  }, {
    createCatalog: async () => ({ ok: true, catalog: { snapshot: catalog.snapshot, taggedPrompt: tagged.prompt,
      manifests: operations.map(item => ({ ...item, enabled: true, source: item.executor.kind === 'rag' ? 'rag' : 'builtin' })) } }),
    executeExternal: execute, executeInternal: async () => { throw new Error('Unexpected internal operation') },
    declinePendingTask: async () => ({ ok: true }), now: f.now,
    createRagRuntime: async () => ({ buildContextPack: async () => { throw new Error('Unexpected retrieval') } }),
  }))
  f.stream.mockImplementation(async function* (request) {
    if (request.messages.some(message => message.role === 'tool')) {
      yield { type: 'text-delta', text: 'Reviewed the operation receipt' }
      return
    }
    const tool = request.toolDefinitions?.find(item => item.operationId === operation.id)
    if (!tool) throw new Error('Missing synthetic operation')
    yield { type: 'tool-call', toolCallId: 'synthetic-call', toolName: tool.name, arguments: {} }
  })
  return execute
}

async function waitingTaskFixture(repeat: AgentTaskExecutionPlanInput['repeat']) {
  const executionHost = createAssistantExecutionHost({ resources: createExecutionResources(), pause: jest.fn(async () => {}),
    port: createExpoAndroidAgentExecutionPort({ platform: { os: 'test', version: 0 } }) })
  const governance: AssistantRunGovernance = { created: async () => {}, beforeAttempt: async () => {},
    executionStarted: executionHost.executionStarted, lifecycle: run => executionHost.persisted(projectRunSnapshot(run)) }
  const f = await fixture('succeeded', false, repeat, { analysisOnly: false, governance })
  const timers = new Map<() => void, number>(), onError = jest.fn()
  let sequence = 0
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase }, executionHost,
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => prefix + '-waiting-' + ++sequence }, onError,
    setTimer(callback, delay) { timers.set(callback, delay); return { cancel() { timers.delete(callback) } } } })
  async function waitForTask(state: 'paused' | 'awaiting-confirmation') {
    const execute = state === 'awaiting-confirmation' ? await bindConfirmationOperation(f) : undefined
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ accepted: 1 })
    if (state === 'paused') {
      await f.entered.promise
      await f.reopen('running-checkpoint', governance)
      expect(await mockRuntime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ status: state }] })
    } else {
      expect(await f.waitForExecution(0)).toMatchObject({ ok: true, value: { status: state } })
    }
    await application.start(true)
    const [original] = await f.claims()
    const runId = asAssistantRunId(original.runId)
    expect(original.state).toBe(state)
    expect(timers.size).toBe(0)
    return { original, runId, execute }
  }
  return { f, application, executionHost, timers, onError, waitForTask }
}

test.each([
  { repeat: 'once', state: 'paused' },
  { repeat: 'daily', state: 'awaiting-confirmation' },
  { repeat: 'weekly', state: 'paused' },
] as const)('a mounted $repeat plan observes the durable stop request while the $state terminal write is pending', async ({ repeat, state }) => {
  const { f, application, timers, onError, waitForTask } = await waitingTaskFixture(repeat)
  const entered = deferred<void>(), release = deferred<void>()
  try {
    const { runId, original, execute } = await waitForTask(state)
    const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id] }))[0]
    const pages: Awaited<ReturnType<typeof latest>>[] = []
    const unsubscribe = application.subscribe(async () => { pages.push(await latest()) })
    const append = f.persistence().appendAndSave
    const write = jest.spyOn(f.persistence(), 'appendAndSave').mockImplementation(async (...args) => {
      if (args[0].type === 'run.cancelled') { entered.resolve(undefined); await release.promise }
      return append(...args)
    })
    const cancelling = agentTaskRuntime.cancel(runId)
    try {
      await entered.promise
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await agentTaskRuntime.get(runId))?.cancellationRequestedAt).toEqual(expect.any(Number))
      const stopping = await latest()
      expect(stopping).toMatchObject({ claim: { id: original.id, runId, state }, cancellationPending: true })
      expect(pages.at(-1)).toEqual(stopping)
      expect(timers.size).toBe(0)
      release.resolve(undefined)
      expect(await cancelling).toMatchObject({ ok: true, value: { id: runId, status: 'cancelled' } })
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(pages.at(-1)?.claim).toMatchObject({ id: original.id, runId, state: 'cancelled' })
      expect(pages.at(-1)).not.toHaveProperty('cancellationPending')
      expect(f.start).toHaveBeenCalledTimes(1)
      if (execute) expect(execute).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      await cancelling
      unsubscribe()
      write.mockRestore()
    }
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each([
  { repeat: 'daily', state: 'paused', committed: true },
  { repeat: 'weekly', state: 'paused', committed: false },
  { repeat: 'weekly', state: 'awaiting-confirmation', committed: true },
  { repeat: 'daily', state: 'awaiting-confirmation', committed: false },
] as const)('a failed $state cancellation receipt rechecks the $repeat run without replay (committed: $committed)', async ({ repeat, state, committed }) => {
  const { f, application, executionHost, timers, onError, waitForTask } = await waitingTaskFixture(repeat)
  try {
    const { original, runId, execute } = await waitForTask(state)

    // The cancel command runs outside the original execution scope. Fail only
    // its terminal receipt, leaving the preceding cancellation request intact.
    const append = f.persistence().appendAndSave
    const write = jest.spyOn(f.persistence(), 'appendAndSave').mockImplementation(async (...args) => {
      if (args[0].type !== 'run.cancelled') return append(...args)
      if (committed) await append(...args)
      throw new Error('Synthetic cancellation write failure')
    })
    jest.mocked(assistantExecutionHost.requestAgentStatusCheck).mockReset().mockImplementationOnce(executionHost.requestAgentStatusCheck)
    expect(await agentTaskRuntime.cancel(runId)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
    expect(assistantExecutionHost.requestAgentStatusCheck).toHaveBeenCalledWith(runId)
    write.mockRestore()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect((await agentTaskRuntime.get(runId))?.status).toBe(committed ? 'cancelled' : state)
    expect(await f.claims()).toEqual([{ ...original, state: committed ? 'cancelled' : state }])
    const nextDueAt = dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    expect((await f.plans().get(plan.id))?.nextDueAt).toBe(nextDueAt)
    expect([...timers.values()]).toEqual(committed ? [60_000] : [])
    expect(f.start).toHaveBeenCalledTimes(1)
    if (!committed) {
      const stopping = await agentTaskRuntime.get(runId)
      expect(stopping?.cancellationRequestedAt).toEqual(expect.any(Number))
      const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id] }))[0]
      const expected = { claim: { id: original.id, runId, state }, cancellationPending: true }
      expect(await latest()).toMatchObject(expected)
      await application.setForeground(false)
      await application.setForeground(true)
      expect(await latest()).toMatchObject(expected)
      expect(timers.size).toBe(0)
      expect(f.start).toHaveBeenCalledTimes(1)

      // Opening the same run lets the user retry Stop. A read or a return to
      // foreground must not perform that command or release the next date.
      const observed = deferred<void>()
      const unsubscribe = application.subscribe(async () => {
        if ((await latest()).claim.state === 'cancelled') observed.resolve(undefined)
      })
      try {
        expect(await agentTaskRuntime.cancel(runId)).toMatchObject({ ok: true, value: { id: runId,
          status: 'cancelled', cancellationRequestedAt: stopping?.cancellationRequestedAt } })
        await observed.promise
      } finally { unsubscribe() }
      const settled = await latest()
      expect(settled.claim).toMatchObject({ id: original.id, runId, state: 'cancelled' })
      expect(settled).not.toHaveProperty('cancellationPending')
      expect(f.start).toHaveBeenCalledTimes(1)
    }
    if (committed) {
      f.setNow(nextDueAt)
      const [wake] = timers.keys()
      wake()
      await new Promise<void>(resolve => setImmediate(resolve))
      const claims = await f.claims()
      expect(claims).toHaveLength(2)
      expect(claims[1].runId).not.toBe(runId)
      expect(f.start.mock.calls.map(([, scheduled]) => scheduled?.runId)).toEqual(claims.map(claim => claim.runId))
    }
    if (execute) expect(execute).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['paused', 'awaiting-confirmation'] as const).map(state => ({ repeat, state })),
))('reopening a $repeat $state cancellation request keeps its feedback until an explicit retry', async ({ repeat, state }) => {
  const { f, application, waitForTask } = await waitingTaskFixture(repeat)
  let reopened: ReturnType<typeof createAgentTaskScheduling> | undefined
  try {
    const { original, runId, execute } = await waitForTask(state)
    const append = f.persistence().appendAndSave
    const write = jest.spyOn(f.persistence(), 'appendAndSave').mockImplementation(async (...args) => {
      if (args[0].type === 'run.cancelled') throw new Error('Synthetic cancellation receipt rollback before restart')
      return append(...args)
    })
    try { expect(await agentTaskRuntime.cancel(runId)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } }) }
    finally { write.mockRestore() }
    await application.refresh()
    const requestedAt = (await agentTaskRuntime.get(runId))?.cancellationRequestedAt
    expect(requestedAt).toEqual(expect.any(Number))
    application.stop()

    const executionHost = createAssistantExecutionHost({ resources: createExecutionResources(), pause: jest.fn(async () => {}),
      port: createExpoAndroidAgentExecutionPort({ platform: { os: 'test', version: 0 } }) })
    await f.reopen(undefined, { created: async () => {}, beforeAttempt: async () => {},
      executionStarted: executionHost.executionStarted, lifecycle: run => executionHost.persisted(projectRunSnapshot(run)) })
    f.setNow(dueAt + 1)
    const timers = new Map<() => void, number>(), onError = jest.fn()
    let sequence = 0
    const app = createAgentTaskScheduling({ provider: { get: async () => mockDatabase }, executionHost,
      tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
      ids: { next: prefix => prefix + '-cancel-restart-' + ++sequence }, onError,
      setTimer(callback, delay) { timers.set(callback, delay); return { cancel() { timers.delete(callback) } } } })
    reopened = app
    const latest = async () => (await app.listLatestOccurrences({ planIds: [plan.id] }))[0]
    await app.start(false)
    const pending = { claim: { id: original.id, runId, state }, cancellationPending: true }
    expect(await latest()).toMatchObject(pending)
    await app.setForeground(true)
    await app.refresh()
    expect(await latest()).toMatchObject(pending)
    expect((await agentTaskRuntime.get(runId))?.cancellationRequestedAt).toBe(requestedAt)
    expect(await f.claims()).toEqual([original])
    expect(timers.size).toBe(0)
    expect(f.start).toHaveBeenCalledTimes(1)

    // Public list toggles change the plan revision, not the waiting run's
    // cancellation intent. Retiring an unstarted reservation must not settle
    // this admitted occurrence or make another period runnable.
    if (repeat !== 'once') {
      let currentPlan = await app.plans.get(plan.id)
      for (const enabled of [false, true]) {
        currentPlan = await app.setEnabled(plan.id, currentPlan!.revision, enabled)
        await app.refresh()
        expect(currentPlan).toMatchObject({ enabled, nextDueAt: dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000 })
        expect(await latest()).toMatchObject({ ...pending, occurrence: { planRevision: 1 } })
        expect((await agentTaskRuntime.get(runId))?.cancellationRequestedAt).toBe(requestedAt)
        expect(await f.claims()).toEqual([original])
        expect(timers.size).toBe(0)
        expect(f.start).toHaveBeenCalledTimes(1)
      }
      expect(currentPlan?.revision).toBe(3)
    }

    expect(await agentTaskRuntime.cancel(runId)).toMatchObject({ ok: true, value: { id: runId, status: 'cancelled' } })
    await app.refresh()
    const settled = await latest()
    expect(settled.claim).toMatchObject({ id: original.id, runId, state: 'cancelled' })
    expect(settled).not.toHaveProperty('cancellationPending')
    const nextDueAt = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    expect((await f.plans().get(plan.id))?.nextDueAt).toBe(nextDueAt)
    expect([...timers.values()]).toEqual(repeat === 'once' ? [] : [60_000])
    f.setNow(nextDueAt ?? dueAt + 86_400_000)
    await app.refresh()
    const nextCount = repeat === 'once' ? 0 : 1
    if (nextCount) {
      await f.waitForExecution(1)
      await app.refresh()
      const current = await latest()
      expect(current.claim.runId).not.toBe(runId)
      expect(current.claim.state).toBe(state === 'paused' ? 'succeeded' : 'awaiting-confirmation')
      expect(current.occurrence.planRevision).toBe(3)
    }
    expect(await f.claims()).toHaveLength(1 + nextCount)
    expect(f.start).toHaveBeenCalledTimes(1 + nextCount)
    expect(f.stream).toHaveBeenCalledTimes(1 + nextCount)
    const journal = await f.persistence().list(runId)
    expect(journal.filter(entry => entry.type === 'run.created')).toHaveLength(1)
    expect(journal.filter(entry => entry.type === 'run.cancelled')).toHaveLength(1)
    expect(journal.some(entry => entry.type === 'run.resumed')).toBe(false)
    if (execute) expect(execute).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  } finally { application.stop(); reopened?.stop(); await f.dispose() }
}, 10_000)

test.each((['paused', 'awaiting-confirmation'] as const).flatMap(state =>
  (['request', 'terminal'] as const).map(stage => ({ state, stage })),
))('clearing while a $state cancellation $stage write is pending cannot recreate its run or schedule', async ({ state, stage }) => {
  const { f, application, onError, waitForTask } = await waitingTaskFixture(state === 'paused' ? 'daily' : 'weekly')
  const entered = deferred<void>(), release = deferred<void>()
  let cancelling: ReturnType<AgentTaskRuntime['cancel']> | undefined
  try {
    const { runId, execute } = await waitForTask(state)
    const append = f.persistence().appendAndSave
    const write = jest.spyOn(f.persistence(), 'appendAndSave').mockImplementation(async (...args) => {
      if (args[0].type === (stage === 'request' ? 'run.cancellation-requested' : 'run.cancelled')) {
        entered.resolve(undefined)
        await release.promise
      }
      return append(...args)
    })
    try {
      cancelling = agentTaskRuntime.cancel(runId)
      await entered.promise
      // This is the production reset ordering for the two affected owners.
      // It need not await this control reply: the cleared journal fences it.
      await application.withSuspended(async () => {
        await f.persistence().clear!()
        await application.clearData()
      })
      expect(await agentTaskRuntime.get(runId)).toBeUndefined()
      expect(await f.plans().get(plan.id)).toBeNull()
      expect(await application.listLatestOccurrences({ planIds: [plan.id] })).toEqual([])
      release.resolve(undefined)
      expect(await cancelling).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      await application.refresh()
      expect(await agentTaskRuntime.get(runId)).toBeUndefined()
      expect(await f.persistence().list(runId)).toEqual([])
      expect(await f.persistence().listRecoverable()).toEqual([])
      expect(await f.claims()).toEqual([])
      application.stop()
      await f.reopen()
      const restored = await f.coordinator('after-cleared-cancellation')
      expect(await restored.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0, reconciled: 0 })
      expect(await f.persistence().get(runId)).toBeUndefined()
      expect(await f.persistence().list(runId)).toEqual([])
      expect(await f.plans().get(plan.id)).toBeNull()
      expect(await f.claims()).toEqual([])
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).toHaveBeenCalledTimes(1)
      if (execute) expect(execute).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      write.mockRestore()
      await cancelling
    }
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each([
  { repeat: 'daily', state: 'paused', committed: true },
  { repeat: 'daily', state: 'paused', committed: false },
  { repeat: 'weekly', state: 'awaiting-confirmation', committed: true },
  { repeat: 'weekly', state: 'awaiting-confirmation', committed: false },
] as const)('a failed $state continuation receipt rechecks the $repeat run without replay (committed: $committed)', async ({ repeat, state, committed }) => {
  const { f, application, executionHost, timers, onError, waitForTask } = await waitingTaskFixture(repeat)
  try {
    // The next occurrence is due by the time the user acts, within the
    // confirmation lifetime. Neither a lost reply nor a rollback releases it.
    const nextDueAt = dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
    f.setNow(nextDueAt - 60_000)
    const { original, runId, execute } = await waitForTask(state)
    const before = await agentTaskRuntime.get(runId)
    f.setNow(nextDueAt)
    const event = state === 'paused' ? 'run.resumed' : 'run.confirmation-resolved'
    const expectedState = committed ? 'running' : state
    const observed = deferred<void>()
    const unsubscribe = application.subscribe(async () => {
      const [latest] = await application.listLatestOccurrences({ planIds: [plan.id] })
      if (latest?.claim.state === expectedState) observed.resolve(undefined)
    })
    const append = f.persistence().appendAndSave
    const write = jest.spyOn(f.persistence(), 'appendAndSave').mockImplementation(async (...args) => {
      if (args[0].type !== event) return append(...args)
      if (committed) await append(...args)
      throw new Error('Synthetic continuation write failure')
    })
    jest.mocked(assistantExecutionHost.prepareUserResume).mockImplementationOnce(executionHost.prepareUserResume)
    jest.mocked(assistantExecutionHost.requestAgentStatusCheck).mockReset().mockImplementationOnce(executionHost.requestAgentStatusCheck)
    if (state === 'paused') await expect(agentTaskRuntime.resume(runId, before!.journalSequence)).rejects.toThrow('could not be persisted')
    else {
      const pending = before?.pendingModelOperation
      if (!pending) throw new Error('No saved confirmation')
      await expect(agentTaskRuntime.approve(runId, true, { continuationToken: pending.continuationToken,
        continuationDigest: pending.continuationDigest })).rejects.toThrow('could not be checkpointed')
    }
    expect(assistantExecutionHost.requestAgentStatusCheck).toHaveBeenCalledWith(runId)
    await observed.promise
    unsubscribe()
    write.mockRestore()
    expect(executionHost.isBusy()).toBe(false)
    const durable = await agentTaskRuntime.get(runId)
    expect(durable?.status).toBe(expectedState)
    // No manual refresh: the scheduler must observe the durable write, not
    // the old paused/waiting projection or an inferred terminal state.
    const [row] = await application.listLatestOccurrences({ planIds: [plan.id] })
    expect(row.claim).toMatchObject({ id: original.id, runId, state: expectedState })
    expect(row.executionUnconfirmed).toBe(committed ? true : undefined)
    expect(executionHost.hasUnconfirmedExecution(runId, durable?.status)).toBe(committed)
    expect(timers.size).toBe(0)
    expect(onError).not.toHaveBeenCalled()

    application.stop()
    await f.reopen()
    expect(await mockRuntime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: committed ? [
      { id: runId, status: 'paused', lifecycleCheckpoint: { waitingReason: 'process_restart',
        ...(execute ? { recovery: 'reconciliation-required' } : {}) } },
    ] : [] })
    if (!committed) expect(await agentTaskRuntime.get(runId)).toEqual(before)
    const reopened = await f.coordinator('integration-continuation-reopened')
    expect(await reopened.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    expect(await f.claims()).toEqual([{ ...original, state: committed ? 'paused' : state }])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    if (execute) expect(execute).not.toHaveBeenCalled()
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each([
  { scope: 'selected', sources: undefined, analysisOnly: true, rag: false },
  { scope: 'selected', sources: [], analysisOnly: true, rag: false },
  { scope: 'selected', sources: ['other-source'], analysisOnly: true, rag: false },
  { scope: 'selected', sources: ['integration-source'], analysisOnly: true, rag: true },
  { scope: 'none', sources: ['integration-source'], analysisOnly: true, rag: false },
  { scope: 'legacy', sources: [], analysisOnly: true, rag: true },
  { scope: 'selected', sources: [], analysisOnly: false, rag: false },
  { scope: 'selected', sources: ['integration-source'], analysisOnly: false, rag: true },
] as const)('scheduled task respects $scope knowledge sources $sources (analysisOnly: $analysisOnly)', async ({ scope, sources, analysisOnly, rag }) => {
  const f = await fixture('succeeded', false, 'once', { analysisOnly })
  const conversations = createSqliteConversationRepository({ get: async () => mockDatabase })
  const read = jest.spyOn(conversationPersistence, 'loadRecord').mockImplementation(conversations.loadRecord)
  const recheck = jest.spyOn(conversationPersistence, 'loadResourceSummary').mockImplementation(conversations.loadResourceSummary)
  try {
    await conversations.save({ id: plan.conversationId, title: 'Synthetic source', providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - 1, updatedAt: dueAt - 1, messages: [],
      knowledgeSources: sources && [...sources], resourceScopeOverride: scope === 'legacy' ? undefined
        : { schema: 'islemind.conversation-resource-scope.v1', knowledge: scope } })
    const stream = f.stream.getMockImplementation()!
    const execute = await bindConfirmationOperation(f, true)
    f.stream.mockImplementationOnce(stream)
    f.release.resolve(undefined)
    const owner = await f.coordinator()
    const tick = await owner.scheduler.tick()
    const [claim] = await f.claims()
    if (analysisOnly && !rag) {
      // Harness rejects a tool-bound root Agent when no eligible operation remains.
      expect(tick.accepted).toBe(0)
      expect(claim).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
      expect(f.stream).not.toHaveBeenCalled()
    } else {
      expect(tick.accepted).toBe(1)
      expect((await f.waitForTerminal(claim.runId)).status).toBe('succeeded')
      expect(f.stream.mock.calls[0][0].toolDefinitions?.map(tool => tool.operationId)).toEqual([
        ...(rag ? [KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST.id] : []), ...(analysisOnly ? [] : ['sample-note']),
      ])
    }
    expect(execute).not.toHaveBeenCalled()
  } finally { recheck.mockRestore(); read.mockRestore(); await f.dispose() }
})

test.each([
  { repeat: 'once', change: 'tools' }, { repeat: 'daily', change: 'knowledge' },
  { repeat: 'weekly', change: 'none' }, { repeat: 'once', change: 'unrelated' },
] as const)('a $repeat task rechecks source permissions changed during preparation: $change', async ({ repeat, change }) => {
  const f = await fixture('succeeded', false, repeat, { analysisOnly: change === 'knowledge' })
  const conversations = createSqliteConversationRepository({ get: async () => mockDatabase })
  const read = jest.spyOn(conversationPersistence, 'loadRecord').mockImplementation(conversations.loadRecord)
  const recheck = jest.spyOn(conversationPersistence, 'loadResourceSummary').mockImplementation(conversations.loadResourceSummary)
  const rag = KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST.id
  const source = { id: plan.conversationId, title: 'Synthetic source', providerId: null, model: null,
    systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - 1, updatedAt: dueAt - 1, messages: [],
    enabledTools: [rag, 'sample-note'], knowledgeSources: ['integration-source', 'other-source'],
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected', tools: 'selected' } as const }
  try {
    await conversations.save(source)
    const stream = f.stream.getMockImplementation()!
    const execute = await bindConfirmationOperation(f, true)
    const prepare = jest.mocked(createConversationModelOperationSession).getMockImplementation()!
    jest.mocked(createConversationModelOperationSession).mockImplementationOnce(async input => {
      const session = await prepare(input)
      await conversations.save({ ...source, title: 'Renamed', updatedAt: dueAt,
        messages: [{ id: 'new', role: 'user', status: 'done', content: 'Synthetic edit', timestamp: dueAt }],
        enabledTools: change === 'tools' ? [rag] : ['sample-note', rag],
        knowledgeSources: change === 'knowledge' ? ['other-source'] : ['other-source', 'integration-source'],
        resourceScopeOverride: change === 'none' ? { ...source.resourceScopeOverride, tools: 'none' } : source.resourceScopeOverride })
      return session
    })
    f.stream.mockImplementationOnce(stream)
    f.release.resolve(undefined)
    const owner = await f.coordinator()
    const tick = await owner.scheduler.tick()
    expect(read).toHaveBeenCalledTimes(1)
    expect(owner.checkDispatchBinding).toHaveBeenCalledTimes(1)
    expect(recheck).not.toHaveBeenCalled()
    const [claim] = await f.claims()
    if (change === 'unrelated') {
      expect(tick.accepted).toBe(1)
      expect((await f.waitForTerminal(claim.runId)).status).toBe('succeeded')
      expect(f.stream.mock.calls[0][0].toolDefinitions?.map(tool => tool.operationId)).toEqual([rag, 'sample-note'])
    } else {
      expect(tick).toMatchObject({ accepted: 0, needsReview: 0 })
      expect(claim).toMatchObject({ state: 'failed', reason: 'conversation-scope-changed' })
      expect(await agentTaskRuntime.get(claim.runId)).toBeUndefined()
      expect(f.stream).not.toHaveBeenCalled()
      await f.reopen()
      const restarted = await f.coordinator('after-resource-change')
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      const [feedback] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
      expect(feedback.reason).toBe('conversation-scope-changed')
      expect(await f.claims()).toEqual([claim])
      const next = repeat === 'once' ? null : dueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000
      expect(await restarted.claims.readNextWakeAt({ now: f.now() })).toBe(next)
    }
    expect(execute).not.toHaveBeenCalled()
  } finally { recheck.mockRestore(); read.mockRestore(); await f.dispose() }
}, 10_000)

test.each([true, false])('manual resume after restart keeps original scheduled declarations (analysisOnly: %s)', async analysisOnly => {
  const f = await fixture('succeeded', false, 'once', { analysisOnly })
  try {
    // Capture the in-flight provider checkpoint before any operation selection.
    const initialStream = f.stream.getMockImplementation()
    if (!initialStream) throw new Error('Missing initial provider stream')
    f.stream.mockImplementationOnce(initialStream)
    const execute = await bindConfirmationOperation(f, true)
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ accepted: 1 })
    await f.entered.promise
    const [claim] = await f.claims(), runId = asAssistantRunId(claim.runId)
    const original = f.stream.mock.calls[0][0]
    expect(original.toolDefinitions?.map(tool => tool.operationId)).toEqual(analysisOnly
      ? [KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST.id] : [KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST.id, 'sample-note'])
    // The synthetic provider knows the name from the complete unscoped catalog.
    const binding = jest.mocked(createConversationModelOperationSession).mock.results[0]
    if (binding.type !== 'return') throw new Error('Missing initial session')
    const note = (await binding.value)?.prepareRequest(original).toolDefinitions?.find(tool => tool.operationId === 'sample-note')
    if (!note) throw new Error('Missing synthetic note declaration')
    await f.reopen('running-checkpoint')
    expect(await mockRuntime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id: runId, status: 'paused' }] })
    await f.plans().save({ ...plan, firstDueAt: dueAt + 60_000, analysisOnly: !analysisOnly }, 1, { now: dueAt })
    const restarted = await f.coordinator('integration-manual-resume')
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0 })
    expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    const settled = deferred<AssistantRun>()
    const unsubscribe = mockRuntime.subscribe(({ run }) => {
      if (run.id === runId && ['succeeded', 'failed', 'awaiting-confirmation'].includes(run.status)) settled.resolve(run)
    })
    f.stream.mockImplementationOnce(async function* () {
      yield { type: 'tool-call', toolCallId: 'synthetic-note', toolName: note.name, arguments: {} }
    })
    jest.mocked(assistantExecutionHost.prepareUserResume).mockImplementationOnce(() => {})
    const paused = await agentTaskRuntime.get(runId)
    expect(paused?.status).toBe('paused')
    await agentTaskRuntime.resume(runId, paused!.journalSequence)
    const result = await settled.promise
    unsubscribe()
    expect(f.stream.mock.calls[1][0].toolDefinitions).toEqual(original.toolDefinitions)
    expect(result.status).toBe(analysisOnly ? 'succeeded' : 'awaiting-confirmation')
    if (analysisOnly) {
      expect(f.stream.mock.calls[2][0].toolDefinitions).toEqual(original.toolDefinitions)
      const receipt = f.stream.mock.calls[2][0].messages.find(message => message.role === 'tool')
      expect(JSON.parse(receipt?.text ?? 'null')).toMatchObject({ status: 'rejected', operationId: 'sample-note' })
    } else expect(result.pendingModelOperation?.operationId).toBe('sample-note')
    expect(execute).not.toHaveBeenCalled()
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect(await f.claims()).toEqual([{ ...claim, state: result.status }])
    expect(f.start).toHaveBeenCalledTimes(1)
  } finally { await f.dispose() }
}, 10_000)

test.each([
  { repeat: 'once', expired: false }, { repeat: 'daily', expired: false },
  { repeat: 'weekly', expired: false }, { repeat: 'daily', expired: true },
] as const)('$repeat confirmation across restart gates the next occurrence (expired: $expired)', async ({ repeat, expired }) => {
  const f = await fixture('succeeded', false, repeat, { analysisOnly: false })
  const period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
  const periodic = repeat !== 'once'
  let sequence = 0
  const settled = deferred<unknown>()
  const onError = jest.fn(settled.resolve), setTimer = jest.fn(() => ({ cancel: jest.fn() }))
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => prefix + '-confirmation-' + ++sequence }, onError, setTimer })
  try {
    const execute = await bindConfirmationOperation(f)
    // A late first dispatch crosses the next due time within the 15-minute
    // confirmation lifetime. The expired case instead misses several dates.
    f.setNow(dueAt + period - 60_000)
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ accepted: 1 })
    expect(await f.waitForExecution(0)).toMatchObject({ ok: true, value: { status: 'awaiting-confirmation' } })
    await first.scheduler.tick()
    const [original] = await f.claims()
    const runId = asAssistantRunId(original.runId)
    const pending = (await agentTaskRuntime.get(runId))?.pendingModelOperation
    if (!pending) throw new Error('No saved confirmation')
    expect(original.state).toBe('awaiting-confirmation')
    expect(execute).not.toHaveBeenCalled()

    await f.reopen()
    f.setNow(dueAt + (expired ? 3 : 1) * period + 1000)
    expect(await mockRuntime.recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
    await application.start(false)
    await application.setForeground(true)
    expect(await f.claims()).toEqual([original])
    expect((await agentTaskRuntime.get(runId))?.pendingModelOperation).toEqual(pending)
    expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(setTimer).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()

    const unsubscribe = application.subscribe(async () => {
      const rows = await f.claims()
      if (rows[0]?.state === 'succeeded' && (!periodic || rows[1]?.state === 'awaiting-confirmation')) settled.resolve(undefined)
    })
    jest.mocked(assistantExecutionHost.prepareUserResume).mockImplementationOnce(() => {})
    const identity = { continuationToken: pending.continuationToken, continuationDigest: pending.continuationDigest }
    await agentTaskRuntime.approve(runId, true, identity)
    expect((await f.waitForTerminal(runId)).status).toBe('succeeded')
    // Only persisted run events can advance the scheduler here.
    expect(await settled.promise).toBeUndefined()
    unsubscribe()
    await application.withSuspended(async () => application.stop())
    expect(onError).not.toHaveBeenCalled()
    expect(execute).toHaveBeenCalledTimes(expired ? 0 : 1)
    if (!expired) expect(execute.mock.calls[0][0]).toMatchObject({ assistantRunId: runId, options: { userConfirmed: true } })
    const receipt = f.stream.mock.calls[1][0].messages.find(message => message.role === 'tool')
    expect(JSON.parse(receipt?.text ?? 'null')).toMatchObject(expired ? { code: 'confirmation_expired' } : { status: 'succeeded' })
    const claims = await f.claims()
    expect(claims).toHaveLength(periodic ? 2 : 1)
    expect(claims[0]).toMatchObject({ ...original, state: 'succeeded' })
    if (periodic) {
      expect(claims[1].runId).not.toBe(runId)
      const next = await agentTaskRuntime.get(claims[1].runId)
      expect(next?.pendingModelOperation?.continuationToken).toBeTruthy()
      expect(next?.pendingModelOperation?.continuationToken).not.toBe(identity.continuationToken)
    }
    await f.reopen()
    const reopened = await f.coordinator('integration-confirmation-reopened')
    expect(await reopened.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
    expect(await f.claims()).toEqual(claims)
    expect((await f.plans().get(plan.id))?.nextDueAt).toBe(periodic ? dueAt + (expired ? 4 : 2) * period : null)
    const decisions = (await f.persistence().list(runId)).filter(entry => entry.type === 'run.confirmation-resolved')
    expect(decisions.map(entry => entry.data?.approved)).toEqual([!expired])
    expect(f.start).toHaveBeenCalledTimes(periodic ? 2 : 1)
    expect(f.stream).toHaveBeenCalledTimes(periodic ? 3 : 2)
    expect(assistantExecutionHost.prepareUserResume).toHaveBeenCalledTimes(1)
    expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test.each(['once', 'daily', 'weekly'] as const)(
  'a lost %s creation receipt leaves a queued run without execution authority, not a confirmed launch', async repeat => {
    const executionHost = createAssistantExecutionHost({ resources: createExecutionResources(), pause: jest.fn(async () => {}),
      port: createExpoAndroidAgentExecutionPort({ platform: { os: 'test', version: 0 } }) })
    const f = await fixture('succeeded', false, repeat, { governance: {
      created: async () => {}, beforeAttempt: async () => {}, executionStarted: executionHost.executionStarted,
      lifecycle: run => executionHost.persisted(projectRunSnapshot(run)),
    } })
    const onError = jest.fn(), setTimer = jest.fn(() => ({ cancel() {} }))
    const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase }, executionHost,
      tasks: { ...agentTaskRuntime, start: f.start }, clock: { now: f.now },
      ids: { next: prefix => prefix + '-lost-creation' }, onError, setTimer })
    const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id] }))[0]
    try {
      const append = f.persistence().appendAndSave
      jest.spyOn(f.persistence(), 'appendAndSave').mockImplementationOnce(async (...args) => {
        await append(...args)
        throw new Error('Lost run.created reply')
      })
      await application.start(true)
      const { claim } = await latest()
      expect(claim.state).toBe('needs-review')
      const runId = asAssistantRunId(claim.runId)
      expect(await agentTaskRuntime.get(runId)).toMatchObject({ id: runId, status: 'queued' })
      expect(executionHost.isBusy()).toBe(false)
      expect(executionHost.hasUnconfirmedExecution(runId, 'queued')).toBe(true)
      await application.setForeground(false)
      f.setNow(dueAt + 8 * 86_400_000)
      await application.setForeground(true)
      const queued = await latest()
      expect(queued.claim).toMatchObject({ id: claim.id, runId, state: 'accepted' })
      expect(queued.executionUnconfirmed).toBe(true)
      await application.observationRecovery.retry([queued.claim])
      expect((await latest()).executionUnconfirmed).toBe(true)
      expect((await f.persistence().list(runId)).map(entry => entry.type)).toEqual(['run.created'])
      expect(setTimer).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      application.stop()
      await f.reopen()
      expect(await mockRuntime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id: runId, status: 'paused' }] })
      const reopened = await f.coordinator('lost-creation-reopened')
      expect(await reopened.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
      expect(await f.claims()).toEqual([expect.objectContaining({ id: claim.id, runId, state: 'paused' })])
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).not.toHaveBeenCalled()
    } finally { application.stop(); await f.dispose() }
  }, 10_000)
test.each([
  { repeat: 'once', outcome: 'succeeded' },
  { repeat: 'daily', outcome: 'failed' },
  { repeat: 'weekly', outcome: 'succeeded' },
] as const)('restart waits for the rolled-back $repeat settlement lease and recovers $outcome without replay', async ({ repeat, outcome }) => {
  const f = await fixture(outcome, false, repeat)
  const timers = new Map<() => void, number>(), onError = jest.fn()
  const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase },
    tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => prefix + '-settlement-recovery' }, onError,
    setTimer(callback, delay) { timers.set(callback, delay); return { cancel() { timers.delete(callback) } } } })
  const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id] }))[0]
  try {
    const initial = await f.coordinator()
    expect(await initial.scheduler.tick()).toMatchObject({ accepted: 1 })
    const [claim] = await f.claims(), id = asAssistantRunId(claim.runId)
    f.release.resolve(undefined)
    await f.waitForExecution(0)
    const terminal = await f.persistence().get(id), journal = await f.persistence().list(id)
    expect(terminal?.status).toBe(outcome)
    expect(journal.filter(entry => entry.type === 'run.created')).toHaveLength(1)
    // Simulate a process losing both the settlement write and cleanup access.
    // Both writes roll back, retaining the lease until the reopened connection
    // can take it over; its temporary trigger disappears with the old process.
    await mockDatabase.exec(`CREATE TEMP TRIGGER reject_settlement AFTER UPDATE ON agent_task_schedule_claims
      WHEN NEW.state IN ('succeeded', 'failed') OR NEW.leaseOwner IS NULL
      BEGIN SELECT RAISE(ABORT, 'Synthetic settlement rollback'); END`)
    await expect(initial.scheduler.tick()).rejects.toThrow('Scheduled result write and lease release failed.')
    expect(await f.claims()).toEqual([claim])
    expect(await mockDatabase.getFirst('SELECT leaseOwner, leaseExpiresAt FROM agent_task_schedule_claims WHERE id = ?', [claim.id]))
      .toEqual({ leaseOwner: 'integration-owner', leaseExpiresAt: dueAt + 100 })

    await f.reopen()
    f.setNow(dueAt + 99)
    await application.start(true)
    expect(await latest()).toMatchObject({
      claim: { id: claim.id, runId: claim.runId, state: claim.state }, reason: claim.reason, observationPending: true,
    })
    expect([...timers.values()]).toEqual([1])
    f.setNow(dueAt + 100)
    const [wake] = timers.keys()
    wake()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await f.claims()).toEqual([{ ...claim, state: outcome }])
    expect((await latest()).observationPending).toBeUndefined()
    expect(await f.persistence().get(id)).toEqual(terminal)
    expect(await f.persistence().list(id)).toEqual(journal)
    expect([...timers.values()]).toEqual(repeat === 'once' ? [] : [60_000])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  } finally { application.stop(); await f.dispose() }
}, 10_000)

test('a lost reply after real durable admission becomes needs-review, then observation reconciles without another start', async () => {
  const f = await fixture('succeeded', true)
  try {
    const first = await f.coordinator()
    expect(await first.scheduler.tick()).toMatchObject({ dispatched: 1, accepted: 0, needsReview: 1 })
    await f.entered.promise
    const [claim] = await f.claims()
    expect(claim).toMatchObject({ state: 'needs-review', reason: 'launch-unconfirmed' })
    expect(await agentTaskRuntime.get(claim.runId)).toMatchObject({ id: claim.runId, status: 'running' })
    const recovered = await f.coordinator('integration-recovery-owner')
    expect(await recovered.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect((await f.claims())[0].state).toBe('running')
    expect(f.start).toHaveBeenCalledTimes(1)
    f.release.resolve(undefined)
    await f.waitForTerminal(claim.runId)
    expect(await recovered.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
    expect((await f.claims())[0].state).toBe('succeeded')
    await f.reopen()
    const restarted = await f.coordinator('integration-reopened-owner')
    expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
    expect(await f.claims()).toHaveLength(1)
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).toHaveBeenCalledTimes(1)
  } finally { await f.dispose() }
}, 10_000)

test.each([
  { repeat: 'daily', first: '2027-03-11', following: '2027-03-15', outcome: 'failed' },
  { repeat: 'weekly', first: '2027-02-28', following: '2027-03-21', outcome: 'succeeded' },
] as const)('restart settles a missed $repeat result and arms the next local deadline through the execution host',
  async ({ repeat, first, following, outcome }) => {
    const f = await fixture(outcome, false, repeat)
    const executionHost = createAssistantExecutionHost({ resources: createExecutionResources(), pause: jest.fn(async () => {}),
      port: createExpoAndroidAgentExecutionPort({ platform: { os: 'test', version: 0 } }) })
    const timers = new Map<() => void, number>(), onError = jest.fn()
    let sequence = 0
    const application = createAgentTaskScheduling({ provider: { get: async () => mockDatabase }, executionHost,
      tasks: { ...agentTaskRuntime, start: f.start },
      clock: { now: f.now }, ids: { next: prefix => prefix + '-restarted-' + ++sequence }, onError,
      setTimer(callback, delay) { timers.set(callback, delay); return { cancel() { timers.delete(callback) } } } })
    const flush = () => new Promise<void>(resolve => setImmediate(resolve))
    const latest = async () => (await application.listLatestOccurrences({ planIds: [plan.id] }))[0]
    try {
      const firstDueAt = Date.parse(first + 'T07:30:00Z')
      await f.plans().save({ ...plan, repeat, firstDueAt, timeZone: 'America/New_York' }, 1, { now: firstDueAt - 1 })
      f.setNow(firstDueAt)
      const initial = await f.coordinator()
      expect(await initial.scheduler.tick()).toMatchObject({ accepted: 1 })
      f.release.resolve(undefined)
      await f.waitForExecution(0)
      const [prior] = await f.claims()
      expect(prior.state).toBe('accepted')
      expect((await agentTaskRuntime.get(prior.runId))?.status).toBe(outcome)

      // The old process never observed settlement. From reopening onward, only
      // foreground activation, persisted host events and the real driver can wake it.
      await f.reopen(undefined, { created: async () => {}, beforeAttempt: async () => {},
        executionStarted: executionHost.executionStarted, lifecycle: run => executionHost.persisted(projectRunSnapshot(run)) })
      f.setNow(Date.parse('2027-03-13T08:00:00Z'))
      expect(await mockRuntime.recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
      await application.start(false)
      expect(await f.claims()).toEqual([prior])
      expect(timers.size).toBe(0)
      await application.setForeground(true)
      await f.waitForExecution(1)
      await flush()
      const catchUp = await latest()
      expect(catchUp.occurrence.dueAt).toBe(firstDueAt + (repeat === 'daily' ? 1 : 7) * 86_400_000)
      expect(catchUp.claim.state).toBe(outcome)
      expect(await f.claims()).toEqual([{ ...prior, state: outcome }, expect.objectContaining({ runId: catchUp.claim.runId })])
      expect(application.getSettledForegroundPhase()).toBe('scheduled')
      expect([...timers.values()]).toEqual([60_000])

      // New York skips 02:30 on March 14. Fire the clock check just before
      // the shifted 03:30, then the deadline. Subsequent dates return to 02:30.
      const gap = Date.parse('2027-03-14T07:30:00Z')
      expect((await f.plans().get(plan.id))?.nextDueAt).toBe(gap)
      f.setNow(gap - 1)
      const [check] = timers.keys()
      check()
      await flush()
      expect([...timers.values()]).toEqual([1])
      expect(f.start).toHaveBeenCalledTimes(2)
      f.setNow(gap)
      const [wake] = timers.keys()
      wake()
      await flush()
      const current = await latest()
      expect(current.occurrence.dueAt).toBe(gap)
      expect(current.claim.state).toBe(outcome)
      expect((await f.plans().get(plan.id))?.nextDueAt).toBe(Date.parse(following + 'T06:30:00Z'))
      expect([...timers.values()]).toEqual([60_000])
      const ids = [prior.runId, catchUp.claim.runId, current.claim.runId]
      expect(new Set(ids).size).toBe(3)
      expect(f.start.mock.calls.map(([, scheduled]) => scheduled?.runId)).toEqual(ids)
      expect(f.stream).toHaveBeenCalledTimes(3)
      expect(onError).not.toHaveBeenCalled()
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
      expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    } finally { application.stop(); await f.dispose() }
  }, 10_000,
)

test.each((['daily', 'weekly'] as const).flatMap(repeat =>
  (['succeeded', 'failed'] as const).map(outcome => ({ repeat, outcome }))))(
  'real $repeat Harness plans wait for $outcome settlement, skip missed dates and retain the next occurrence after SQLite reopen', async ({ repeat, outcome }) => {
    const f = await fixture(outcome, false, repeat)
    const period = (repeat === 'daily' ? 1 : 7) * 86_400_000
    try {
      const first = await f.coordinator()
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 1, accepted: 1 })
      await f.entered.promise
      const [initial] = await f.claims()
      expect((await f.plans().get(plan.id))?.nextDueAt).toBe(dueAt + period)

      f.setNow(dueAt + 3 * period + 1000)
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0, reconciled: 1 })
      expect(await f.claims()).toHaveLength(1)
      expect(f.start).toHaveBeenCalledTimes(1)
      expect((await f.claims())[0].state).toBe('running')

      f.release.resolve(undefined)
      await f.waitForTerminal(initial.runId)
      const completed = await f.persistence().get(asAssistantRunId(initial.runId))
      expect(completed?.status).toBe(outcome)
      if (outcome === 'succeeded') expect(completed?.result?.outputText).toBe('Synthetic completed result')
      else expect(completed?.failure?.code).toBe('provider_failed')

      // A terminal outcome frees the next planned occurrence, not a retry of
      // the old run. Only one delayed occurrence starts; missed dates are skipped.
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 1, claimed: 1, accepted: 1, reconciled: 1 })
      const [settled, next] = await f.claims()
      expect(settled).toMatchObject({ runId: initial.runId, state: outcome })
      expect(next.runId).not.toBe(initial.runId)
      expect((await f.plans().get(plan.id))?.nextDueAt).toBe(dueAt + 4 * period)
      await f.waitForTerminal(next.runId)
      expect(await first.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0, reconciled: 1 })
      expect((await f.claims())[1].state).toBe(outcome)

      await f.reopen()
      const restarted = await f.coordinator('integration-periodic-restarted-owner')
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(await f.claims()).toHaveLength(2)
      const [latest] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
      expect(latest.claim).toMatchObject({ runId: next.runId, state: outcome })
      expect(latest.occurrence).toMatchObject({ planId: plan.id, planRevision: 1, dueAt: dueAt + period })
      expect((await f.plans().get(plan.id))?.nextDueAt).toBe(dueAt + 4 * period)
      expect(await restarted.runs.read(next.runId, {})).toEqual({ runId: next.runId, status: outcome })
      expect(await readScheduledContext(initial.runId)).toBe(completed?.contextSnapshotId)
      expect(await readScheduledContext(next.runId)).not.toBe(completed?.contextSnapshotId)
      for (const id of [initial.runId, next.runId]) {
        expect((await f.persistence().list(asAssistantRunId(id))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
      }
      expect(f.start).toHaveBeenCalledTimes(2)
      expect(f.stream).toHaveBeenCalledTimes(2)
      expect(f.start.mock.calls.every(([, options]) => options?.agentRevision === plan.agentRevision && options.analysisOnly)).toBe(true)
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
      expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  }, 10_000,
)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['memory', 'checkpoint', 'pressure during dispatch', 'pressure after lookup', 'pressure after expired lookup',
    'pressure before journal', 'pressure at checkpoint gate'] as const)
    .map(block => ({ repeat, block }))))(
  'a $repeat resource refusal ($block) settles before creation and does not block the next period', async ({ repeat, block }) => {
    const { assistantRunGovernance, assistantRunBudgetStore } = jest.requireActual<typeof import('./assistantRunGovernance')>('./assistantRunGovernance')
    const governance: AssistantRunGovernance = { reserveText: executionResources.reserveText,
      reserveStopText: executionResources.reserveStopText,
      assertCreationAdmission: assistantRunGovernance.assertCreationAdmission, created: assistantRunGovernance.created,
      admissionPauseReason: assistantRunGovernance.admissionPauseReason,
      beforeAttempt: async () => {}, lifecycle: async () => {} }
    const f = await fixture('succeeded', false, repeat, { governance })
    const budget = jest.spyOn(assistantRunBudgetStore, 'create').mockResolvedValue(undefined)
    const snapshot = executionSqliteMaintenance.getSnapshot()
    const maintenance = jest.spyOn(executionSqliteMaintenance, 'getSnapshot')
    const request = jest.spyOn(executionSqliteMaintenance, 'request').mockResolvedValue(undefined)
    try {
      const first = await f.coordinator()
      const harness = jest.spyOn(mockRuntime, 'start')
      const append = jest.spyOn(f.persistence(), 'appendAndSave')
      const compare = first.claims.compareAndSet
      const writes = jest.spyOn(first.claims, 'compareAndSet')
      if (block === 'memory') executionResources.setPressure(true)
      else if (block === 'checkpoint') maintenance.mockReturnValue({ ...snapshot, admissionBlocked: true, pressure: 'blocked' })
      else if (block.endsWith('lookup')) {
        const get = f.persistence().get
        jest.spyOn(f.persistence(), 'get').mockImplementationOnce(async id => {
          const saved = await get(id)
          if (block === 'pressure after expired lookup') f.setNow(dueAt + 101)
          executionResources.setPressure(true)
          return saved
        })
      } else if (block === 'pressure before journal' || block === 'pressure at checkpoint gate') {
        // The request is frozen. Text admission and the real budget guard
        // still run before the first journal append.
        governance.executionStarted = () => {
          if (block === 'pressure before journal') executionResources.setPressure(true)
          else maintenance.mockReturnValue({ ...snapshot, admissionBlocked: true, pressure: 'blocked' })
          return () => {}
        }
      } else writes.mockImplementationOnce(async (...args) => {
        const committed = await compare(...args)
        executionResources.setPressure(true)
        return committed
      })
      const result = await first.scheduler.tick()
      const [failed] = await f.claims()
      expect(harness).toHaveBeenCalledTimes(['memory', 'checkpoint', 'pressure during dispatch'].includes(block) ? 0 : 1)
      expect(executionResources.retainedTextBytes).toBe(0)
      expect(budget).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
      expect(failed).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
      expect(result).toMatchObject({ claimed: 1, accepted: 0, needsReview: 0, conflicts: 0 })
      expect(writes.mock.calls.some(([, update]) => update.state === 'dispatching')).toBe(block.startsWith('pressure '))
      expect(f.stream).not.toHaveBeenCalled()
      expect(await f.persistence().get(asAssistantRunId(failed.runId))).toBeUndefined()
      expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
      const checkpoint = block === 'checkpoint' || block === 'pressure at checkpoint gate'
      expect(request).toHaveBeenCalledTimes(checkpoint ? 1 : 0)
      if (!checkpoint) expect(executionResources.assertAdmission).toThrow('memory_pressure')

      delete governance.executionStarted
      executionResources.setPressure(false)
      maintenance.mockReturnValue(snapshot)
      await f.reopen(undefined, governance)
      const restarted = await f.coordinator('integration-resources-restored')
      expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
      f.setNow(dueAt + (repeat === 'weekly' ? 7 : 1) * 86_400_000)
      const next = await restarted.scheduler.tick()
      if (repeat === 'once') expect(next).toMatchObject({ claimed: 0, dispatched: 0 })
      else {
        expect(next).toMatchObject({ claimed: 1, accepted: 1 })
        const [, following] = await f.claims()
        expect(following.runId).not.toBe(failed.runId)
        f.release.resolve(undefined)
        await f.waitForTerminal(following.runId)
        expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
        expect((await f.claims())[1]).toMatchObject({ state: 'succeeded' })
      }
      expect((await f.claims())[0]).toEqual(failed)
      expect(f.stream).toHaveBeenCalledTimes(repeat === 'once' ? 0 : 1)
      expect(budget).toHaveBeenCalledTimes(repeat === 'once' ? 0 : 1)
    } finally {
      executionResources.setPressure(false)
      budget.mockRestore()
      maintenance.mockRestore()
      request.mockRestore()
      await f.dispose()
    }
  }, 10_000,
)

test.each(['background', 'takeover'] as const)('a confirmed pre-creation refusal at dispatch expiry respects %s', async change => {
  const f = await fixture('succeeded', false, 'daily')
  const controller = new AbortController(), state = { active: true, foreground: true }
  try {
    const first = await f.coordinator('original', state), peer = await f.coordinator('replacement')
    const compare = first.claims.compareAndSet
    jest.spyOn(first.claims, 'compareAndSet').mockImplementationOnce(async (...args) => {
      const barrier = await compare(...args)
      executionResources.setPressure(true)
      return barrier
    })
    const launch = first.runs.launch
    let refusal: Awaited<ReturnType<typeof launch>> | undefined
    let replacement: Awaited<ReturnType<typeof peer.claims.readOccurrence>> | undefined
    jest.spyOn(first.runs, 'launch').mockImplementationOnce(async (...args) => {
      refusal = await launch(...args)
      f.setNow(dueAt + 100)
      if (change === 'takeover') {
        await peer.scheduler.tick()
        replacement = await peer.claims.readOccurrence(args[0].id)
      } else {
        state.foreground = false
        controller.abort()
      }
      return refusal
    })
    const result = await first.scheduler.tick({ signal: controller.signal })
    const [row] = await f.claims()
    expect(refusal).toEqual({ kind: 'preparation-failed', runId: row.runId })
    if (change === 'takeover') {
      expect(result).toMatchObject({ conflicts: 1, accepted: 0 })
      expect(row).toMatchObject({ state: 'needs-review', reason: 'missing-run' })
      expect(await first.claims.readOccurrence(row.id)).toEqual(replacement)
    } else {
      expect(result).toMatchObject({ kind: 'cancelled', conflicts: 0, accepted: 0 })
      expect(row).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
    }
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).not.toHaveBeenCalled()
    expect(await f.persistence().list(asAssistantRunId(row.runId))).toEqual([])
  } finally {
    executionResources.setPressure(false)
    await f.dispose()
  }
}, 10_000)

test.each(['lookup', 'budget', 'budget under pressure', 'append', 'append under pressure'] as const)('an uncertain Harness %s failure does not authorize a later period even when the run is absent', async stage => {
  const { assistantRunGovernance } = jest.requireActual<typeof import('./assistantRunGovernance')>('./assistantRunGovernance')
  const error = stage.endsWith('under pressure') ? new SqliteMaintenanceAdmissionError() : new Error('Synthetic storage error')
  const f = await fixture('succeeded', false, 'daily', { governance: {
    async created() { if (stage.startsWith('budget')) throw error }, beforeAttempt: async () => {}, lifecycle: async () => {},
    admissionPauseReason: assistantRunGovernance.admissionPauseReason,
  } })
  try {
    const first = await f.coordinator()
    if (stage === 'lookup') jest.spyOn(f.persistence(), 'get').mockRejectedValueOnce(error)
    else if (stage.startsWith('append')) jest.spyOn(f.persistence(), 'appendAndSave').mockRejectedValueOnce(error)
    expect(await first.scheduler.tick()).toMatchObject({ claimed: 1, accepted: 0, needsReview: 1 })
    const [unconfirmed] = await f.claims()
    expect(unconfirmed).toMatchObject({ state: 'needs-review', reason: 'launch-unconfirmed' })
    await f.reopen()
    f.setNow(dueAt + 86_400_000)
    const restarted = await f.coordinator('unconfirmed-storage-reopened')
    expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0, needsReview: 1 })
    expect(await f.claims()).toEqual([{ ...unconfirmed, reason: 'missing-run' }])
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.stream).not.toHaveBeenCalled()
  } finally { await f.dispose() }
}, 10_000)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat => [false, true].map(expired => ({ repeat, expired }))))(
  'real $repeat preparation failure settles only this occurrence (expired in background: $expired)', async ({ repeat, expired }) => {
    const f = await fixture('succeeded', false, repeat)
    const period = (repeat === 'weekly' ? 7 : 1) * 86_400_000
    try {
      mockProviderAvailable = false
      const controller = new AbortController(), state = { active: true, foreground: true }
      const first = await f.coordinator('integration-preparation-failure', state)
      if (expired) {
        const launch = first.runs.launch
        jest.spyOn(first.runs, 'launch').mockImplementationOnce(async (...args) => {
          const receipt = await launch(...args)
          // The failure is known before backgrounding. The settlement write
          // reaches SQLite at lease expiry, after the lifecycle cancelled us.
          const transaction = mockDatabase.transaction
          mockDatabase.transaction = work => transaction(async tx => {
            mockDatabase.transaction = transaction
            f.setNow(dueAt + 100)
            state.foreground = false
            controller.abort()
            return work(tx)
          })
          return receipt
        })
      }
      const result = await first.scheduler.tick({ signal: controller.signal })
      expect(result).toMatchObject({ kind: expired ? 'cancelled' : 'processed', dispatched: 1, accepted: 0, needsReview: 0 })
      const [failed] = await f.claims()
      expect(await f.persistence().get(asAssistantRunId(failed.runId))).toBeUndefined()
      expect(await f.persistence().list(asAssistantRunId(failed.runId))).toEqual([])
      expect(f.stream).not.toHaveBeenCalled()

      await f.reopen()
      mockProviderAvailable = true
      f.setNow(dueAt + 101)
      const restarted = await f.coordinator('integration-preparation-repaired')
      expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect(failed).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
      expect(result.conflicts).toBe(0)
      expect(await f.claims()).toEqual([expect.objectContaining(failed)])
      const [observed] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
      expect(observed.claim).toMatchObject({ runId: failed.runId, state: 'failed' })
      expect(observed.reason).toBe('preparation-failed')
      expect(f.start).toHaveBeenCalledTimes(1)

      f.setNow(dueAt + period + 101)
      if (repeat === 'once') {
        expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
        expect((await f.plans().get(plan.id))?.nextDueAt).toBeNull()
        expect(f.start).toHaveBeenCalledTimes(1)
        expect(f.stream).not.toHaveBeenCalled()
      } else {
        expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 1, claimed: 1, accepted: 1 })
        await f.entered.promise
        const [retained, next] = await f.claims()
        expect(retained).toMatchObject(failed)
        expect(next.runId).not.toBe(failed.runId)
        const [active] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
        expect(active.claim.runId).toBe(next.runId)
        expect(active.previousResult).toEqual(observed)
        expect((await f.plans().get(plan.id))?.nextDueAt).toBe(dueAt + 2 * period)
        f.release.resolve(undefined)
        await f.waitForTerminal(next.runId)
        expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
        expect((await f.claims())[1]).toMatchObject({ runId: next.runId, state: 'succeeded', reason: null })
        const [settled] = await restarted.claims.listLatestOccurrences({ planIds: [plan.id] })
        expect(settled.claim.state).toBe('succeeded')
        expect(settled.previousResult).toBeUndefined()
        expect((await f.persistence().list(asAssistantRunId(next.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
        expect(f.start).toHaveBeenCalledTimes(2)
        expect(f.stream).toHaveBeenCalledTimes(1)
      }
      expect(await f.persistence().get(asAssistantRunId(failed.runId))).toBeUndefined()
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
      expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    } finally { await f.dispose() }
  }, 10_000,
)

test.each(['committed', 'taken-over'] as const)(
  'a failed preparation receipt retry at expiry leaves a %s revision untouched', async change => {
    const f = await fixture()
    const error = new Error('Lost preparation receipt at expiry')
    try {
      const first = await f.coordinator('receipt-writer'), peer = await f.coordinator('receipt-peer')
      const compare = first.claims.compareAndSet
      let failedWrite = false
      let retained: Awaited<ReturnType<typeof first.claims.readOccurrence>> = null
      jest.spyOn(first.claims, 'compareAndSet').mockImplementation(async (...args) => {
        const [expected, update] = args
        if (update.state === 'failed' && update.reason === 'preparation-failed' && !failedWrite) {
          failedWrite = true
          if (change === 'committed') await compare(...args)
          f.setNow(dueAt + 100)
          if (change === 'taken-over') await peer.scheduler.tick()
          retained = await peer.claims.readOccurrence(expected.id)
          throw error
        }
        const saved = await compare(...args)
        if (update.state === 'dispatching') executionResources.setPressure(true)
        return saved
      })
      await expect(first.scheduler.tick()).rejects.toBe(error)
      const [row] = await f.claims()
      expect(failedWrite).toBe(true)
      expect(retained).not.toBeNull()
      expect(await first.claims.readOccurrence(row.id)).toEqual(retained)
      expect(row).toMatchObject(change === 'committed'
        ? { state: 'failed', reason: 'preparation-failed' }
        : { state: 'needs-review', reason: 'missing-run' })

      executionResources.setPressure(false)
      await f.reopen()
      f.setNow(dueAt + 201)
      const restarted = await f.coordinator('receipt-guard-reopened')
      expect(await restarted.scheduler.tick()).toMatchObject({ claimed: 0, dispatched: 0 })
      expect(await f.claims()).toEqual([row])
      expect(await f.persistence().list(asAssistantRunId(row.runId))).toEqual([])
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).not.toHaveBeenCalled()
    } finally {
      executionResources.setPressure(false)
      await f.dispose()
    }
  }, 10_000,
)

test.each((['once', 'daily', 'weekly'] as const).flatMap(repeat =>
  (['claimed', 'dispatching', 'expired-dispatching'] as const).map(stage => ({ repeat, stage }))))(
  'real $repeat preparation refusal survives a transient $stage settlement write failure without replay', async ({ repeat, stage }) => {
    const f = await fixture('succeeded', false, repeat)
    const error = new Error('Controlled preparation receipt write failure')
    const state = { active: true, foreground: true }, controller = new AbortController()
    try {
      const first = await f.coordinator('preparation-receipt-original', state)
      let failedWrite = false
      if (stage === 'claimed') {
        mockProviderAvailable = false
        const settle = first.claims.settlePreparationFailure
        jest.spyOn(first.claims, 'settlePreparationFailure').mockImplementationOnce(async () => {
          failedWrite = true
          throw error
        }).mockImplementation(settle)
      } else {
        const compare = first.claims.compareAndSet
        jest.spyOn(first.claims, 'compareAndSet').mockImplementation(async (...args) => {
          const [, update] = args
          if (update.state === 'failed' && update.reason === 'preparation-failed' && !failedWrite) {
            failedWrite = true
            if (stage === 'expired-dispatching') {
              f.setNow(dueAt + 100)
              state.foreground = false
              controller.abort()
            }
            throw error
          }
          const saved = await compare(...args)
          if (update.state === 'dispatching') executionResources.setPressure(true)
          return saved
        })
      }
      let initialError: unknown
      const result = await first.scheduler.tick({ signal: controller.signal }).catch(error => { initialError = error })
      expect(failedWrite).toBe(true)
      expect(f.stream).not.toHaveBeenCalled()
      executionResources.setPressure(false)
      mockProviderAvailable = true
      await f.reopen()
      f.setNow(dueAt + 101)
      const restarted = await f.coordinator('preparation-receipt-recovered')
      await restarted.scheduler.tick()
      const [failed] = await f.claims()
      expect(failed).toMatchObject({ state: 'failed', reason: 'preparation-failed' })
      expect(initialError).toBeUndefined()
      expect(result).toMatchObject({ kind: stage === 'expired-dispatching' ? 'cancelled' : 'processed', accepted: 0 })
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).not.toHaveBeenCalled()
      expect(await f.persistence().list(asAssistantRunId(failed.runId))).toEqual([])
      expect((await restarted.claims.listLatestOccurrences({ planIds: [plan.id] }))[0]).toMatchObject({
        claim: { runId: failed.runId, state: 'failed' }, reason: 'preparation-failed',
      })

      f.setNow(dueAt + (repeat === 'weekly' ? 7 : 1) * 86_400_000)
      const next = await restarted.scheduler.tick()
      if (repeat === 'once') expect(next).toMatchObject({ claimed: 0, dispatched: 0 })
      else {
        expect(next).toMatchObject({ claimed: 1, accepted: 1 })
        const [, following] = await f.claims()
        expect(following.runId).not.toBe(failed.runId)
        f.release.resolve(undefined)
        await f.waitForTerminal(following.runId)
        expect(await restarted.scheduler.tick()).toMatchObject({ dispatched: 0, reconciled: 1 })
        expect((await f.claims())[1]).toMatchObject({ state: 'succeeded' })
      }
      expect((await f.claims())[0]).toEqual(failed)
      expect(f.start).toHaveBeenCalledTimes(repeat === 'once' ? 1 : 2)
      expect(f.stream).toHaveBeenCalledTimes(repeat === 'once' ? 0 : 1)
    } finally {
      executionResources.setPressure(false)
      await f.dispose()
    }
  }, 10_000,
)

test.each(['once', 'daily', 'weekly'] as const)(
  'real %s Harness admission survives a failed initial schedule acknowledgement and re-arm without replay', async repeat => {
    const f = await fixture('succeeded', false, repeat)
    const error = new Error('Controlled schedule acknowledgement storage failure')
    let failScheduleRead = false
    const application = createAgentTaskScheduling({ provider: { async get() {
      if (failScheduleRead) { failScheduleRead = false; throw error }
      return mockDatabase
    } }, tasks: { ...agentTaskRuntime, start: f.start },
    clock: { now: f.now }, ids: { next: prefix => `${prefix}-rearm-${repeat}` }, leaseMs: 100, onError: jest.fn() })
    f.start.mockImplementationOnce(async (...args) => {
      const accepted = await agentTaskRuntime.start(...args)
      // Only the schedule's next storage observation fails. The real Harness
      // remains live with its persisted run/journal and synthetic provider.
      failScheduleRead = true
      return accepted
    })
    try {
      await expect(application.start(true)).rejects.toBe(error)
      await f.entered.promise
      const [claim] = await f.claims()
      expect(claim.state).toBe('dispatching')
      expect((await f.persistence().get(asAssistantRunId(claim.runId)))?.status).toBe('running')
      expect(f.start).toHaveBeenCalledTimes(1)
      await application.setForeground(false)
      await application.setForeground(true)
      expect((await f.claims())[0].state).toBe('dispatching')

      await application.start(true)
      expect((await f.claims())[0]).toMatchObject({ runId: claim.runId, state: 'running' })
      f.release.resolve(undefined)
      await f.waitForTerminal(claim.runId)
      await f.waitForExecution(0)
      await application.refresh()
      expect((await f.claims())[0]).toMatchObject({ runId: claim.runId, state: 'succeeded' })
      application.stop()
      await f.reopen()
      const reopened = await f.coordinator(`rearm-reopened-${repeat}`)
      expect(await reopened.scheduler.tick()).toMatchObject({ dispatched: 0, claimed: 0 })
      expect((await f.persistence().list(asAssistantRunId(claim.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
      expect(f.start).toHaveBeenCalledTimes(1)
      expect(f.stream).toHaveBeenCalledTimes(1)
      expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
      expect(assistantExecutionHost.prepareUserResume).not.toHaveBeenCalled()
    } finally {
      application.stop()
      f.release.resolve(undefined)
      await f.dispose()
    }
  }, 10_000,
)

// Opt-in host measurements reuse the real integration fixture. The normal
// functional suite is unchanged; run scripts/agent-task-schedule-host-performance.js.
if (process.env.ISLEMIND_SCHEDULE_HOST_PERFORMANCE === '1') {
  const { SCHEMA, REPORT_PREFIX } = require('../../scripts/agent-task-schedule-host-performance')
  const { summarize } = require('../../scripts/provider-performance-baseline')
  test.each(['once', 'daily', 'weekly'] as const)('host-only durable schedule %s baseline', async repeat => {
    const samples = 30, warmups = 5, retainedTerminalClaims = 1000, priorRevisionClaims = 500
    const admissionDefinitionReads = 2
    const conversationMessages = 128, conversationMessageTextLength = 512
    const admissionConversationReads = 1, admissionConversationSummaryReads = 1
    const operationCatalogReads = 1, operationConversationMessages = 0
    const admissionContextWrites = 1
    const empty = createModelOperationCatalogSnapshot([])
    if (!empty.ok) throw new Error(empty.message)
    const emptyCatalog = { snapshot: empty.snapshot, manifests: [], taggedPrompt: '' }
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected host operation') }
    const managementSavedPlans = 100, managementPageSize = 20, managementPeerTextLength = 1024
    const page = { planIds: [plan.id], order: 'plan-revision' } as const
    const admission: number[] = [], settlement: number[] = [], recoveryObservation: number[] = [], interruptedReconciliation: number[] = [], planManagement: number[] = []
    const memorySamples: { rssBefore: number; rssAfter: number; heapUsedBefore: number; heapUsedAfter: number }[] = []
    async function measureRestart(interrupted: boolean, record: boolean) {
      const f = await fixture('succeeded', false, 'daily')
      const conversations = createSqliteConversationRepository({ get: async () => mockDatabase })
      const read = jest.spyOn(conversationPersistence, 'loadRecord').mockImplementation(conversations.loadRecord)
      const recheck = jest.spyOn(conversationPersistence, 'loadResourceSummary').mockImplementation(conversations.loadResourceSummary)
      try {
        const first = await f.coordinator('host-baseline-owner')
        const definitions = createSqliteAgentDefinitionRepository({ get: async () => mockDatabase })
        expect(await definitions.get(plan.agentId)).toEqual(mockDefinition)
        await conversations.save({ id: plan.conversationId, title: 'Synthetic host conversation', providerId: null, model: null,
          systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: dueAt - conversationMessages, updatedAt: dueAt - 1,
          messages: Array.from({ length: conversationMessages }, (_, index) => ({
            id: 'host-message-' + index, role: index % 2 === 0 ? 'user' : 'assistant', status: 'done',
            timestamp: dueAt - conversationMessages + index, content: ('Synthetic turn ' + index).padEnd(conversationMessageTextLength, '.'),
          })) })
        await first.claims.readRecoveryClaimIds({ now: dueAt })
        await f.persistence().get(asAssistantRunId('host-baseline-initialize'))
        // Seed in one statement outside the timer. After a clock rollback the
        // old revision sorts later by deadline; ten other plans predate it.
        const seeded = await mockDatabase.run(`WITH RECURSIVE history(n) AS (
          VALUES (0) UNION ALL SELECT n + 1 FROM history WHERE n + 1 < ?
        ), rows AS (
          SELECT n, CASE WHEN n < ? THEN ? ELSE 'host-old-plan-' || (n % 10) END AS planId,
            CAST(? + (CASE WHEN n < ? THEN n + 1 ELSE n - ? END) * 86400000 AS INTEGER) AS deadline
          FROM history
        ) INSERT INTO agent_task_schedule_claims
          (id, planId, planRevision, occurrenceId, runId, dueAt, revision, recoveryOrder, state, leaseOwner, leaseExpiresAt, reason)
          SELECT 'host-history-' || n, planId, 1, 'schedule:v1:' || planId || ':1:' || deadline,
            'run-host-history-' || n, deadline, 1, n + 1, 'succeeded', NULL, NULL, NULL FROM rows`,
        [retainedTerminalClaims, priorRevisionClaims, plan.id, dueAt, priorRevisionClaims, retainedTerminalClaims])
        expect(seeded.changes).toBe(retainedTerminalClaims)
        expect(await mockDatabase.getFirst(`SELECT COUNT(DISTINCT planId) AS plans,
          SUM(planId = ? AND planRevision = 1 AND dueAt > ?) AS prior FROM agent_task_schedule_claims`,
        [plan.id, dueAt])).toEqual({ plans: 11, prior: priorRevisionClaims })
        // A newly saved plan includes the selected Agent's digest. Capture it
        // outside the timer, but leave the launcher's verification inside.
        const digest = agentDefinitionDigest(mockDefinition)
        await f.plans().save({ ...plan, repeat, agentDefinitionDigest: digest }, 1, { now: dueAt - 1 })
        f.release.resolve(undefined)
        let definitionReads = 0, summaryReads = 0
        mockDefinitionRead = id => { definitionReads++; return definitions.get(id) }
        const standaloneWrites = jest.spyOn(mockDatabase, 'run')
        const contextWrites = () => standaloneWrites.mock.calls.filter(([sql]) => sql.includes('INSERT INTO knowledge_context_snapshots'))
        // Count actual transaction reads, not just calls to the binding guard.
        first.checkDispatchBinding.mockImplementation((tx, binding, signal) => checkAgentTaskDispatchBinding({ ...tx,
          getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
            if (values[0] === plan.agentId) definitionReads++
            if (values[0] === plan.conversationId) summaryReads++
            return tx.getFirst<Row>(sql, values)
          },
        }, binding, signal))
        let catalogs = 0
        jest.mocked(createConversationModelOperationSession).mockImplementation(input => realOperations.createConversationModelOperationSession(input, {
          createCatalog: async () => { catalogs++; return { ok: true, catalog: emptyCatalog } },
          executeExternal: unexpected, executeInternal: unexpected, declinePendingTask: unexpected, createRagRuntime: unexpected, now: f.now,
        }))
        global.gc?.()
        const before = process.memoryUsage(), started = performance.now()
        const admitted = await first.scheduler.tick()
        const admissionMs = performance.now() - started
        const contextWritesAtAdmission = contextWrites()
        const readsAtAdmission = definitionReads
        const catalogsAtAdmission = catalogs
        const conversationReads = read.mock.calls.length, summaryReadsAtAdmission = summaryReads
        const [latest] = await first.claims.listLatestOccurrences(page)
        if (admitted.accepted !== 1 || latest?.occurrence.planRevision !== 2 || latest.occurrence.dueAt !== dueAt) {
          throw new Error('Host schedule measurement did not admit its revised occurrence')
        }
        await f.entered.promise
        const terminal = await f.waitForTerminal(latest.claim.runId)
        await f.waitForExecution(0)
        // In the interrupted cohort the Harness committed, but its coordinator
        // never got to record the result. Only the new owner can reconcile it.
        const reconciled = interrupted ? undefined : await first.scheduler.tick()
        const [beforeRestart] = await first.claims.listLatestOccurrences(page)
        const settlementMs = performance.now() - started
        await f.reopen()
        const reopened = await f.coordinator('host-baseline-reopened-owner')
        const recoveryStarted = performance.now()
        const recovered = await reopened.scheduler.tick()
        const [observed] = await reopened.claims.listLatestOccurrences(page)
        const recoveryMs = performance.now() - recoveryStarted, after = process.memoryUsage()
        let managementMs = 0
        if (!interrupted) {
          // Keep the existing admission/recovery cohorts unchanged. Populate
          // only this settled read stage, outside its timer and memory endpoints.
          const peers: AgentTaskExecutionPlanInput[] = Array.from({ length: managementSavedPlans - 1 }, (_, index) => ({
            ...plan, id: index < 10 ? `host-old-plan-${index}` : `z-host-saved-${String(index).padStart(2, '0')}`,
            conversationId: `host-management-source-${index % 8}`, enabled: false, agentDefinitionDigest: digest,
            firstDueAt: dueAt + (index < 10 ? -600 : 30) * 86_400_000,
            repeat: index < 10 ? 'daily' : (['once', 'daily', 'weekly'] as const)[index % 3],
            text: 'Synthetic saved management plan'.padEnd(managementPeerTextLength, '.'),
          }))
          const inserted = await mockDatabase.run(`INSERT INTO agent_task_execution_plans
            (id, revision, inputJson, enabled, nextDueAt, conversationId) VALUES ${peers.map(() => '(?, 1, ?, 0, ?, ?)').join(',')}`,
          peers.flatMap(peer => [peer.id, JSON.stringify(peer), Math.max(dueAt, peer.firstDueAt), peer.conversationId]))
          expect(inserted.changes).toBe(managementSavedPlans - 1)
          expect(await mockDatabase.getFirst('SELECT COUNT(*) AS plans, COUNT(DISTINCT conversationId) AS sources FROM agent_task_execution_plans'))
            .toEqual({ plans: managementSavedPlans, sources: 9 })
          const managementStarted = performance.now()
          const rows = await f.plans().listAll({ limit: managementPageSize + 1 })
          const displayed = rows.slice(0, managementPageSize)
          const observations = await reopened.claims.listLatestOccurrences({ planIds: displayed.map(row => row.id), order: page.order })
          managementMs = performance.now() - managementStarted
          expect(rows).toHaveLength(managementPageSize + 1)
          expect(displayed).toHaveLength(managementPageSize)
          expect(displayed.map(row => row.id)).toContain(plan.id)
          expect(rows.every(row => row.agentDefinitionDigest === digest)).toBe(true)
          expect(displayed.filter(row => row.id !== plan.id).every(row => row.text.length === managementPeerTextLength && !row.enabled)).toBe(true)
          expect(observations).toHaveLength(11)
          expect(observations.find(row => row.occurrence.planId === plan.id)).toEqual(observed)
          expect(observations.every(row => displayed.some(saved => saved.id === row.occurrence.planId))).toBe(true)
        }
        // Verify each scenario against the reopened database outside the timed
        // window. At the first deadline all three schedules can look identical.
        const nextDueAt = repeat === 'once' ? null : dueAt + 86_400_000 * (repeat === 'daily' ? 1 : 7)
        expect(await f.plans().get(plan.id)).toMatchObject({ revision: 2, repeat, enabled: true,
          agentDefinitionDigest: digest, timeZone: 'UTC', firstDueAt: dueAt, nextDueAt })
        expect(await reopened.claims.readNextWakeAt({ now: dueAt })).toBe(nextDueAt)
        expect(admitted).toMatchObject({ dispatched: 1, accepted: 1, claimed: 1 })
        expect(readsAtAdmission).toBe(admissionDefinitionReads)
        expect(definitionReads).toBe(readsAtAdmission)
        expect(conversationReads).toBe(admissionConversationReads)
        expect(summaryReadsAtAdmission).toBe(admissionConversationSummaryReads)
        expect(summaryReads).toBe(summaryReadsAtAdmission)
        expect(read).toHaveBeenCalledTimes(conversationReads)
        expect(recheck).not.toHaveBeenCalled()
        expect(read.mock.calls[0][0]).toBe(plan.conversationId)
        expect(first.checkDispatchBinding).toHaveBeenCalledTimes(1)
        expect(first.checkDispatchBinding.mock.calls[0][1]).toMatchObject({
          conversationId: plan.conversationId, agentId: plan.agentId, agentDefinitionDigest: digest,
        })
        const full = read.mock.results[0]
        if (full.type !== 'return') throw new Error('Missing source conversation read')
        const loaded = await full.value
        expect(loaded?.messages).toHaveLength(conversationMessages)
        expect(loaded?.messages.every((message, index) => message.id === 'host-message-' + index
          && message.role === (index % 2 === 0 ? 'user' : 'assistant') && message.content.length === conversationMessageTextLength)).toBe(true)
        expect(catalogsAtAdmission).toBe(operationCatalogReads)
        expect(catalogs).toBe(catalogsAtAdmission)
        expect(createConversationModelOperationSession).toHaveBeenCalledTimes(1)
        const source = jest.mocked(createConversationModelOperationSession).mock.calls[0][0].conversation
        expect(source.id).toBe(plan.conversationId)
        expect(source.messages).toHaveLength(operationConversationMessages)
        expect(source.answerVersionSelections).toBeUndefined()
        expect(latest.previousResult).toBeUndefined()
        expect(terminal.status).toBe('succeeded')
        expect(beforeRestart).toMatchObject({ occurrence: latest.occurrence,
          claim: { runId: latest.claim.runId, state: interrupted ? 'accepted' : 'succeeded' } })
        expect(recovered).toMatchObject({ dispatched: 0, claimed: 0, reconciled: interrupted ? 1 : 0 })
        if (interrupted) {
          expect(recovered.reconciledClaimIds).toEqual([latest.claim.id])
          expect(observed).toMatchObject({ occurrence: latest.occurrence,
            claim: { id: latest.claim.id, runId: latest.claim.runId, state: 'succeeded' } })
        } else {
          expect(reconciled).toMatchObject({ dispatched: 0, reconciled: 1 })
          expect(observed).toEqual(beforeRestart)
        }
        const savedRun = await f.persistence().get(asAssistantRunId(latest.claim.runId))
        expect(savedRun?.result?.outputText).toBe('Synthetic completed result')
        expect(savedRun?.agentDefinition).toEqual(mockDefinition)
        expect(contextWritesAtAdmission).toHaveLength(admissionContextWrites)
        expect(contextWrites()).toHaveLength(admissionContextWrites)
        const contextId = await readScheduledContext(latest.claim.runId)
        expect(contextWritesAtAdmission[0][1]?.slice(0, 3)).toEqual([contextId, plan.conversationId, null])
        expect(await mockDatabase.getAll('SELECT id FROM knowledge_context_snapshots')).toEqual([{ id: contextId }])
        standaloneWrites.mockRestore()
        expect(f.start).toHaveBeenCalledTimes(1)
        expect(f.start.mock.calls[0][1]?.agentDefinitionDigest).toBe(digest)
        expect(f.stream).toHaveBeenCalledTimes(1)
        expect((await f.persistence().list(asAssistantRunId(latest.claim.runId))).filter(entry => entry.type === 'run.created')).toHaveLength(1)
        expect(assistantExecutionHost.enableBackground).not.toHaveBeenCalled()
        if (!record) return
        if (interrupted) interruptedReconciliation.push(recoveryMs)
        else {
          admission.push(admissionMs); settlement.push(settlementMs); recoveryObservation.push(recoveryMs); planManagement.push(managementMs)
          memorySamples.push({ rssBefore: before.rss, rssAfter: after.rss, heapUsedBefore: before.heapUsed, heapUsedAfter: after.heapUsed })
        }
      } finally { recheck.mockRestore(); read.mockRestore(); await f.dispose() }
    }
    for (const interrupted of [false, true]) {
      for (let index = 0; index < samples + warmups; index++) await measureRestart(interrupted, index >= warmups)
    }
    console.log(`${REPORT_PREFIX}${JSON.stringify({ schema: SCHEMA, scope: 'host-synthetic-not-android', nativeQualified: false,
      repeat, samples, warmups, retainedTerminalClaims, priorRevisionClaims, latestOrder: page.order,
      definitionSource: 'sqlite', definitionBinding: 'revision-and-digest', admissionDefinitionReads, bindingRecheck: 'dispatch-transaction',
      conversationSource: 'sqlite', conversationMessages, conversationMessageTextLength, admissionConversationReads, admissionConversationSummaryReads,
      operationPreparation: 'session-with-empty-catalog', operationCatalogReads, operationConversationMessages,
      contextPreparation: 'assembler-with-sqlite', admissionContextWrites, contextVerifiedAfterReopen: true,
      managementSavedPlans, managementPageSize, managementPeerTextLength,
      gc: typeof global.gc === 'function' ? 'forced-before-each-sample' : 'runtime-managed',
      metrics: Object.fromEntries(Object.entries({ admission, settlement, recoveryObservation, interruptedReconciliation, planManagement })
        .map(([name, latencySamplesMs]) => [name, { latencySamplesMs, ...summarize(latencySamplesMs) }])), memorySamples,
      maxObservedRssBytes: Math.max(...memorySamples.flatMap(value => [value.rssBefore, value.rssAfter])),
      maxObservedHeapUsedBytes: Math.max(...memorySamples.flatMap(value => [value.heapUsedBefore, value.heapUsedAfter])) })}`)
  }, 30_000)
}

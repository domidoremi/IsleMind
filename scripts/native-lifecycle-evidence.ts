/** Qualification-only commands. Never imported by the application entry. */
import { AppState, NativeModules } from 'react-native'
import { asAssistantRunId, asContextSnapshotId, CHAT_REQUEST_SCHEMA, systemClock, throwIfAborted, type ContextSnapshotId } from '../src/core'
import { agentDefinitionDigest, createAgentDefinition, createAssistantRuntime, createSqliteAssistantRunPersistence, parseAgentDefinition } from '../src/modules/assistant-runtime'
import { conversationResourceScopeRevision } from '../src/modules/conversations'
import { createContextSnapshotAssembler, createSqliteContextSnapshotRepository } from '../src/modules/knowledge'
import { createExpoSqliteDatabaseProvider, type SqliteDatabase } from '../src/platform/storage'
import { conversationPersistence } from '../src/bootstrap/conversationPersistence'
import { documentLibrary } from '../src/bootstrap/documentLibrary'
import { providerCompactStateRepository } from '../src/bootstrap/providerCompactStateRepository'
import { providerRemoteCompactLifecycle } from '../src/bootstrap/providerRemoteCompactLifecycle'
import type { AgentTaskScheduling } from '../src/bootstrap/agentTaskScheduling'
import type { AgentTaskScheduleLatestOccurrence } from '../src/modules/tasks'

const database = createExpoSqliteDatabaseProvider()
const runs = createSqliteAssistantRunPersistence(database)
const contexts = createSqliteContextSnapshotRepository(database)
const pending = new Map<string, ReturnType<typeof createAssistantRuntime>>()
const prefix = 'local-qualification-'
function launchPayload() {
  const runId = NativeModules.Stage9.runId
  if (typeof runId !== 'string' || !runId.trim() || runId === 'manual') throw new Error('A qualification launch ID is required')
  return { runId, text: runId + '\n' + 'Durable output 繁體 日本語 😀 e\u0301\n'.repeat(8) }
}
const compact = {
  conversationId: `${prefix}conversation`, providerId: `${prefix}provider`, model: 'qualification/model',
  strategy: 'native-openai-responses' as const, capabilityKind: 'native-compaction' as const,
  remoteClassification: 'remote-available' as const, settings: { remoteCompactMode: 'auto' as const },
}
function assertIsolated() {
  if (!['com.islemind.stage9', 'com.islemind.stage9.network'].includes(NativeModules.Stage9?.packageName)) {
    throw new Error('Lifecycle evidence requires the isolated qualification identity')
  }
}
type ScheduleScenario = 'foreground' | 'source' | 'background' | 'restart' | 'admitted'
function scheduleIdentity(runId: unknown, scenario: ScheduleScenario) {
  if (typeof runId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(runId)) {
    throw new Error('A unique schedule qualification launch ID is required')
  }
  const scope = scenario === 'foreground' ? prefix : prefix + scenario + '-'
  const hasAgent = scenario === 'admitted' || scenario === 'source'
  return { id: scope + 'plan-' + runId, agentId: scope + (hasAgent ? 'agent-' : 'missing-') + runId,
    conversationId: scope + (scenario === 'admitted' ? 'chat-' : 'absent-chat-') + runId }
}
function scheduleScope(mode: 'bench' | 'app', scenario: ScheduleScenario = 'foreground') {
  const stage = NativeModules.Stage9
  if (stage.packageName !== 'com.islemind.stage9' || stage.mode !== mode || AppState.currentState !== 'active') {
    throw new Error('Schedule evidence requires the foreground offline qualification ' + mode)
  }
  return scheduleIdentity(stage.runId, scenario)
}
// The app root scans all enabled plans. Refuse a reused sandbox with work to
// run or recover before mounting it; never clear or disable somebody else's plan.
async function schedulePreflight() {
  scheduleScope('bench')
  const db = await database.get()
  const tables = await db.getAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_task_execution_plans', 'agent_task_schedule_claims')")
  if ((tables.some(row => row.name === 'agent_task_execution_plans')
    && await db.getFirst('SELECT 1 FROM agent_task_execution_plans WHERE enabled = 1 AND nextDueAt IS NOT NULL LIMIT 1'))
    || (tables.some(row => row.name === 'agent_task_schedule_claims')
    && await db.getFirst("SELECT 1 FROM agent_task_schedule_claims WHERE state NOT IN ('succeeded', 'failed', 'cancelled') LIMIT 1"))) {
    throw new Error('Isolated database has pending scheduled work')
  }
  return { idle: true }
}
function scheduleOwner(): AgentTaskScheduling {
  return require('../src/bootstrap/agentTaskScheduling').agentTaskScheduling
}
function scheduleAgents(): typeof import('../src/bootstrap/agentDefinitionManagement').agentDefinitionManagement {
  return require('../src/bootstrap/agentDefinitionManagement').agentDefinitionManagement
}
async function claimCount(id: string) {
  const db = await database.get()
  const count = await db.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM agent_task_schedule_claims WHERE planId = ?', [id])
  return count?.n
}
function sourceProbeAgent(id: string) {
  return createAgentDefinition({ id, name: 'Offline missing source', providerId: compact.providerId, modelId: compact.model })
}
async function createSchedule(scenario: Exclude<ScheduleScenario, 'admitted'>) {
  const identity = scheduleScope('app', scenario)
  const agentDefinitionManagement = scheduleAgents()
  const owner = scheduleOwner()
  if (await agentDefinitionManagement.get(identity.agentId) || await conversationPersistence.loadRecord(identity.conversationId)
    || await owner.plans.get(identity.id)) throw new Error('Qualification schedule, Agent or conversation already exists')
  // Only the source control has a persisted, text-only Agent. Insert-only save
  // refuses a concurrent replacement. Neither control needs a provider or chat.
  scheduleScope('app')
  const agent = scenario === 'source' ? await agentDefinitionManagement.save(sourceProbeAgent(identity.agentId)) : undefined
  const waitHere = scenario === 'foreground' || scenario === 'source'
  // Do not start or refresh a driver here: only the mounted root may wake it.
  scheduleScope('app')
  const requestedAt = Date.now()
  const plan = await owner.create({ ...identity, agentRevision: 1, text: 'Offline schedule qualification',
    ...(agent && { agentDefinitionDigest: agentDefinitionDigest(agent) }),
    firstDueAt: requestedAt + (waitHere ? 1000 : 15000), repeat: 'once', timeZone: 'UTC', analysisOnly: true })
  if (!waitHere) {
    const saved = await owner.plans.get(plan.id)
    const count = await claimCount(plan.id)
    scheduleScope('app')
    return { requestedAt, plan: saved, claimCount: count, observedAt: Date.now() }
  }
  const latest = await waitForSchedule(owner, plan.id)
  scheduleScope('app')
  return { requestedAt, plan, latest, observedAt: Date.now() }
}
function readScheduleBoundary(db: SqliteDatabase, id: string) {
  return db.getFirst<{ id: string; revision: number; enabled: number; nextDueAt: number | null; claimCount: number }>(
    `SELECT p.id, p.revision, p.enabled, p.nextDueAt,
      (SELECT COUNT(*) FROM agent_task_schedule_claims c WHERE c.planId = p.id) AS claimCount
      FROM agent_task_execution_plans p WHERE p.id = ?`, [id])
}
// A preparation attempt can leave no journal. Count just this probe's Agent:
// the same process may have already handled the foreground control plan.
function countScheduleStarts(agentId: string) {
  const starts: readonly { agentId: string }[] = require('../src/bootstrap/agentTaskRuntime').readStage9MissingStarts()
  return starts.filter(start => start.agentId === agentId).length
}
export async function readRestartScheduleBoundary(launchId: unknown) {
  const stage = NativeModules.Stage9
  if (stage.packageName !== 'com.islemind.stage9' || stage.mode !== 'app' || stage.runId === launchId) {
    throw new Error('A new offline application launch is required')
  }
  // AppState may still be initializing before the root is mounted. The host
  // also verifies foreground presentation and process ownership after mount.
  scheduleIdentity(stage.runId, 'restart')
  const { id, agentId } = scheduleIdentity(launchId, 'restart')
  const row = await readScheduleBoundary(await database.get(), id)
  const observedAt = Date.now()
  if (!row || row.revision !== 1 || row.enabled !== 1 || row.nextDueAt === null || row.nextDueAt > observedAt || row.claimCount !== 0) {
    throw new Error('Expected an unclaimed overdue schedule before root mount')
  }
  return { row, observedAt, startAttempts: countScheduleStarts(agentId) }
}
export async function armBackgroundSchedule() {
  const armed = await createSchedule('background')
  if (!armed.plan) throw new Error('Missing future background plan')
  const { id, agentId } = armed.plan, db = await database.get()
  scheduleScope('app')
  // The entry calls this before the root's active listener. Enqueue synchronously
  // on the same file queue as claimDue; do not await a connection on return.
  return { armed, readBoundary: async () => {
    const startAttempts = countScheduleStarts(agentId)
    return { startAttempts, row: await readScheduleBoundary(db, id) }
  } }
}
function waitForSchedule(owner: AgentTaskScheduling, id: string) {
  return new Promise<AgentTaskScheduleLatestOccurrence>((resolve, reject) => {
    const inspect = async () => {
      try {
        const [row] = await owner.listLatestOccurrences({ planIds: [id] })
        if (row && !row.observationPending) { cleanup(); resolve(row) }
      } catch (error) { cleanup(); reject(error) }
    }
    const unsubscribe = owner.subscribe(inspect)
    const timer = setTimeout(() => { cleanup(); reject(new Error('Root scheduler did not settle the qualification plan')) }, 15000)
    function cleanup() { clearTimeout(timer); unsubscribe() }
    void inspect()
  })
}
async function waitForScheduler(owner: AgentTaskScheduling, ready = () => true) {
  const deadline = performance.now() + 15000
  do {
    if (owner.hasFailedReset() || owner.observationRecovery.needed()) throw new Error('Root scheduler failed')
    const phase = owner.getSettledForegroundPhase()
    if (ready() && phase) return phase
    await new Promise<void>(resolve => setTimeout(resolve, 50))
  } while (performance.now() < deadline)
  throw new Error('Root scheduler did not settle')
}
async function waitForRestartObservation(launchId: unknown) {
  scheduleScope('app')
  const runId = NativeModules.Stage9.runId
  if (launchId === runId) throw new Error('A new application launch is required')
  // Old terminal rows remain readable before (or without) a successful startup.
  // Observe the current root in memory only; never start, refresh or retry it.
  return { runId, phase: await waitForScheduler(scheduleOwner()) }
}
async function inspectSchedule(launchId: unknown, scenario: Exclude<ScheduleScenario, 'admitted'>) {
  scheduleScope('app')
  const { id, agentId, conversationId } = scheduleIdentity(launchId, scenario)
  const owner = scheduleOwner()
  // The navigation root can present before the initial reconciliation finishes.
  // Wait only for the first observation; never refresh or start the scheduler.
  const latest = scenario === 'foreground' || scenario === 'source'
    ? (await owner.listLatestOccurrences({ planIds: [id] }))[0] : await waitForSchedule(owner, id)
  const plan = await owner.plans.get(id)
  if (!plan || !latest) throw new Error('Missing qualification schedule or result')
  let sourceBinding
  if (scenario === 'source') {
    const agent = await scheduleAgents().get(agentId)
    const digest = agentDefinitionDigest(sourceProbeAgent(agentId))
    if (!agent || agentDefinitionDigest(agent) !== digest || await conversationPersistence.loadResourceSummary(conversationId)) {
      throw new Error('Unexpected qualification source binding')
    }
    sourceBinding = { agentDefinitionDigest: digest, sourceAbsent: true }
  }
  const runId = asAssistantRunId(latest.claim.runId)
  return { plan, latest, claimCount: await claimCount(id), hasRun: !!await runs.get(runId), journalLength: (await runs.list(runId)).length,
    ...(sourceBinding && { sourceBinding }) }
}
function runtime() {
  return createAssistantRuntime({ clock: systemClock, ids: { next: kind => `${prefix}${kind}-${Date.now()}` }, persistence: runs,
    providerGateway: { describe: () => undefined, async *stream() { throw new Error('Qualification must never call a provider') } } })
}

function readAppStarts(): number {
  // The offline source copy counts attempts from the first entry into start.
  // A missing probe must never be interpreted as zero attempts.
  return require('../src/bootstrap/agentTaskRuntime').readStage9AdmittedStarts()
}

const admittedScope = { schema: 'islemind.conversation-resource-scope.v1', tools: 'none', knowledge: 'none' } as const
async function readAdmittedBinding(agentId: string, conversationId: string, digest: string) {
  const agent = await scheduleAgents().get(agentId)
  const source = await conversationPersistence.loadResourceSummary(conversationId)
  const resourceRevision = conversationResourceScopeRevision({ id: conversationId, resourceScopeOverride: admittedScope })
  if (!agent || agentDefinitionDigest(agent) !== digest || !source || conversationResourceScopeRevision(source) !== resourceRevision) {
    throw new Error('Unexpected scheduled qualification source binding')
  }
  return { agentId, agentDefinitionDigest: digest, conversationId, resourceRevision }
}

async function readAdmittedContext(id: ContextSnapshotId, conversationId: string) {
  const record = await contexts.get(id)
  if (!record || record.conversationId !== conversationId || record.requestMessageId !== undefined
    || record.providerContext || record.sources.length || record.citations?.length
    || record.snapshot.conversationMessageIds.length || record.snapshot.memoryIds.length || record.snapshot.knowledgeSourceIds.length
    || record.snapshot.attachmentIds.length || record.snapshot.approvedToolContextIds.length) {
    throw new Error('Missing or unexpected scheduled context')
  }
  return { id: record.snapshot.id, conversationId, createdAt: record.snapshot.createdAt }
}

async function admittedSnapshot(owner: AgentTaskScheduling, launchId: unknown, readStarts = readAppStarts) {
  const { id, agentId, conversationId } = scheduleIdentity(launchId, 'admitted')
  const [latest] = await owner.listLatestOccurrences({ planIds: [id] })
  const runId = asAssistantRunId(`scheduled-run-${launchId}`)
  if (latest?.claim.runId !== runId || latest.observationPending) throw new Error('Missing settled qualification claim')
  const run = await runs.get(runId)
  if (run?.agentDefinition?.id !== agentId || run.conversationId !== conversationId || run.parentRunId) {
    throw new Error('Missing scheduled qualification Agent')
  }
  // The request lives in a separate table. Read it through the production
  // decoder, but do not duplicate its prompt in the qualification evidence.
  const request = await runs.getRequestSnapshot(runId)
  const sourceBinding = await readAdmittedBinding(agentId, conversationId, agentDefinitionDigest(parseAgentDefinition(run.agentDefinition)))
  return { plan: await owner.plans.get(id), latest, claimCount: await claimCount(id), run, journal: await runs.list(runId),
    sourceBinding, contextIdentity: await readAdmittedContext(run.contextSnapshotId, conversationId),
    requestIdentity: request && { runId: request.runId, capturedAt: request.capturedAt,
      requestHash: request.requestHash, capabilityRevision: request.capabilityRevision },
    startAttempts: readStarts() }
}

// Only the offline bench has no mounted application scheduler. Exercise its
// real timer, dispatch binding and Harness with a synthetic source and one delta.
// The next app process must recover these rows without any help from the bench.
async function admitSchedule() {
  const identity = scheduleScope('bench', 'admitted'), { runId: launchId, text } = launchPayload()
  const { createAgentTaskScheduling } = require('../src/bootstrap/agentTaskScheduling') as typeof import('../src/bootstrap/agentTaskScheduling')
  const ids = { next: (kind: string) => `${kind}-${launchId}` }
  const agentDefinition = createAgentDefinition({ id: identity.agentId, name: 'Offline recovery',
    providerId: compact.providerId, modelId: compact.model })
  const snapshots = createContextSnapshotAssembler({ repository: contexts, clock: systemClock, ids })
  const digest = agentDefinitionDigest(agentDefinition)
  function assertBench() {
    if (failure) throw failure
    if (scheduleScope('bench', 'admitted').id !== identity.id) throw new Error('Schedule qualification launch changed')
  }
  const instance = createAssistantRuntime({ persistence: runs, clock: systemClock, ids,
    providerGateway: { describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text }
      await new Promise<never>(() => { /* the host stops this isolated process */ })
    } } })
  let checkpointed = false, failure: unknown, startAttempts = 0
  let preparationStartedAt: number | undefined
  const owner = createAgentTaskScheduling({ provider: database, clock: systemClock, ids, onError: error => { failure = error },
    tasks: { subscribe: instance.subscribe, get: id => instance.getRun(asAssistantRunId(id)),
      listRunControlStates: (ids, signal) => runs.listRunControlStates(ids.map(asAssistantRunId), signal),
      async start(input, scheduled) {
        preparationStartedAt ??= Date.now()
        startAttempts++
        if (!scheduled?.analysisOnly || !scheduled.checksDispatchBinding || scheduled.agentRevision !== agentDefinition.revision || input.background
          || scheduled.agentDefinitionDigest !== digest
          || input.conversationId !== identity.conversationId || input.agentId !== identity.agentId
          || scheduled.runId !== ids.next('scheduled-run')) throw new Error('Unexpected scheduled work')
        const binding = await readAdmittedBinding(input.agentId, input.conversationId, digest)
        assertBench()
        const assembled = await snapshots.assemble({ conversationId: input.conversationId, conversationMessageIds: [],
          requestText: input.text, cancellationSignal: scheduled.signal })
        throwIfAborted(scheduled.signal)
        if (!assembled.ok) throw new Error(assembled.error.message)
        await scheduled.assertCurrent(binding)
        throwIfAborted(scheduled.signal)
        assertBench()
        scheduled.onAdmissionStarted?.()
        const result = await instance.start({ runId: scheduled.runId, agentDefinition,
          request: { schema: CHAT_REQUEST_SCHEMA, providerId: compact.providerId, model: compact.model,
            conversationId: identity.conversationId, messages: [{ id: 'fixture', role: 'user', text: input.text }], generationParameterSources: {} },
          context: assembled.value.snapshot,
          onPersisted: ({ journalEntry }) => { if (journalEntry.type === 'stream.event') checkpointed = true },
        })
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      } },
  })
  const subscription = AppState.addEventListener('change', state => {
    if (state !== 'active') { failure = new Error('Interrupted schedule preparation'); owner.stop() }
  })
  try {
    await schedulePreflight()
    assertBench()
    // The offline bench has a single writer. Refuse a reused launch before
    // saving any fixture; an insert-only Agent also fences a duplicate command.
    const agents = scheduleAgents()
    if (await owner.plans.get(identity.id) || await agents.get(identity.agentId)
      || await conversationPersistence.loadRecord(identity.conversationId) || await contexts.get(asContextSnapshotId(ids.next('context')))
      || await runs.get(asAssistantRunId(ids.next('scheduled-run')))) {
      throw new Error('Qualification schedule source or run already exists')
    }
    assertBench()
    await agents.save(agentDefinition)
    assertBench()
    const now = Date.now()
    await conversationPersistence.save({ id: identity.conversationId, title: 'Offline scheduled recovery', providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: now, updatedAt: now, messages: [], resourceScopeOverride: admittedScope })
    assertBench()
    const requestedAt = Date.now()
    await owner.create({ ...identity, agentRevision: agentDefinition.revision, agentDefinitionDigest: digest,
      text: 'Offline schedule qualification', firstDueAt: requestedAt + 1000,
      repeat: 'once', timeZone: 'UTC', analysisOnly: true })
    assertBench()
    await owner.start(true)
    await waitForScheduler(owner, () => { if (failure) throw failure; return checkpointed })
    const snapshot = await admittedSnapshot(owner, launchId, () => startAttempts)
    assertBench()
    // Retain the synthetic stream until process death, not for manual cancellation.
    pending.set(snapshot.run.id, instance)
    return { requestedAt, preparationStartedAt, ...snapshot }
  } finally { subscription.remove(); owner.stop() }
}

async function cancelAdmittedSchedule(launchId: unknown) {
  await waitForRestartObservation(launchId)
  const owner = scheduleOwner(), { run, latest, claimCount } = await admittedSnapshot(owner, launchId)
  if (claimCount !== 1 || latest.claim.state !== 'paused' || run.status !== 'paused'
    || run.lifecycleCheckpoint?.waitingReason !== 'process_restart') throw new Error('Expected the paused qualification run')
  const { agentTaskRuntime } = require('../src/bootstrap/agentTaskRuntime') as typeof import('../src/bootstrap/agentTaskRuntime')
  scheduleScope('app')
  const result = await agentTaskRuntime.cancel(run.id)
  if (!result.ok) throw new Error(result.error.message)
  await waitForScheduler(owner)
  const saved = await admittedSnapshot(owner, launchId)
  if (result.value.status !== 'cancelled' || saved.run.status !== 'cancelled' || saved.latest.claim.state !== 'cancelled'
    || saved.run.journalSequence !== result.value.journalSequence) throw new Error('Schedule cancellation not acknowledged')
  return saved
}
export async function nativeLifecycleEvidence(name: string, input: Record<string, any>) {
  assertIsolated()
  if (name === 'lifecycle-schedule-preflight') return schedulePreflight()
  if (name === 'lifecycle-admit-schedule') return admitSchedule()
  if (name === 'lifecycle-cancel-admitted-schedule') return cancelAdmittedSchedule(input.admittedScheduleLaunchId)
  if (name === 'lifecycle-schedule') return createSchedule('foreground')
  if (name === 'lifecycle-schedule-missing-source') return createSchedule('source')
  if (name === 'lifecycle-schedule-before-stop') return createSchedule('restart')
  if (name === 'lifecycle-seed') {
    const { runId, text } = launchPayload()
    const responseId = 'qualification-response-' + runId
    const now = Date.now()
    const conversation = { id: compact.conversationId, title: 'Local qualification', providerId: null, model: null,
      systemPrompt: '', temperature: 0.7, maxTokens: 128, createdAt: now, updatedAt: now,
      messages: [{ id: `${prefix}message`, role: 'assistant' as const, content: text, status: 'cancelled' as const, timestamp: now }] }
    await conversationPersistence.save(conversation)
    const document = await documentLibrary.create({ title: 'Local qualification document', body: text })
    await providerRemoteCompactLifecycle.recordCompleted({ ...compact, mode: 'auto', messageCount: 1,
      responseId, contextFragments: [{ id: 'fragment', sourceId: 'source', sourceHash: 'qualification-hash-' + runId }] })
    // The production lifecycle tolerates persistence failure. A previous active
    // row is not evidence that this launch durably saved its continuation.
    const saved = await providerRemoteCompactLifecycle.resolvePreviousState(compact)
    if (saved.previousResponseId !== responseId) throw new Error('Current continuation was not durably acknowledged')
    return { conversation, document, compact: saved }
  }
  if (name === 'lifecycle-start-run') {
    if (typeof input.id !== 'string' || !input.id.startsWith(prefix)) throw new Error('A qualification run ID is required')
    const { text } = launchPayload()
    const instance = runtime()
    pending.set(input.id, instance)
    let acknowledge!: () => void
    const acknowledged = new Promise<void>(resolve => { acknowledge = resolve })
    let fail!: (error: unknown) => void
    const failed = new Promise<never>((_resolve, reject) => { fail = reject })
    void instance.executeActivity({ runId: asAssistantRunId(input.id), kind: 'chat', conversationId: compact.conversationId,
      responseMessageId: `${input.id}-message`, context: { schema: 'islemind.context-snapshot.v1',
        id: asContextSnapshotId(`${input.id}-context`), createdAt: Date.now(), conversationMessageIds: [], memoryIds: [],
        knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] },
      executor: { async execute({ checkpointTextDelta }) {
        await checkpointTextDelta!(text)
        acknowledge()
        await new Promise<void>(() => { /* host kills the process after durable acknowledgement */ })
        return { outputText: text }
      } },
    }).then(result => { if (!result.ok) fail(new Error(result.error.message)) }, fail)
    await Promise.race([acknowledged, failed])
    return runs.get(asAssistantRunId(input.id))
  }
  if (name === 'lifecycle-cancel-run') {
    if (typeof input.id !== 'string' || !input.id.startsWith(prefix)) throw new Error('A qualification run ID is required')
    const instance = pending.get(input.id)
    if (!instance) throw new Error('No owned qualification run')
    const id = asAssistantRunId(input.id)
    const result = await instance.cancel(id)
    if (!result.ok) throw new Error(result.error.message)
    const saved = await runs.get(id)
    if (result.value.status !== 'cancelled' || saved?.status !== 'cancelled' || saved.cancellationRequestedAt === undefined
      || saved.journalSequence !== result.value.journalSequence) throw new Error('Cancellation was not durably acknowledged')
    pending.delete(input.id)
    return saved
  }
  if (name === 'lifecycle-inspect') {
    const db = await database.get()
    const previousLaunch = input.restartScheduleLaunchId ?? input.admittedScheduleLaunchId
    const inspectStarts = input.scheduleLaunchId !== undefined || input.sourceScheduleLaunchId !== undefined || input.backgroundScheduleLaunchId !== undefined
      || input.restartScheduleLaunchId !== undefined
    return { restartScheduleObservation: previousLaunch === undefined ? undefined : await waitForRestartObservation(previousLaunch),
      admittedSchedule: input.admittedScheduleLaunchId === undefined ? undefined : await admittedSnapshot(scheduleOwner(), input.admittedScheduleLaunchId),
      schedule: input.scheduleLaunchId === undefined ? undefined : await inspectSchedule(input.scheduleLaunchId, 'foreground'),
      sourceSchedule: input.sourceScheduleLaunchId === undefined ? undefined : await inspectSchedule(input.sourceScheduleLaunchId, 'source'),
      backgroundSchedule: input.backgroundScheduleLaunchId === undefined ? undefined : await inspectSchedule(input.backgroundScheduleLaunchId, 'background'),
      restartSchedule: input.restartScheduleLaunchId === undefined ? undefined : await inspectSchedule(input.restartScheduleLaunchId, 'restart'),
      conversation: await conversationPersistence.loadRecord(compact.conversationId),
      document: input.documentId ? await documentLibrary.get(input.documentId) : undefined,
      compact: await providerRemoteCompactLifecycle.resolvePreviousState(compact),
      compactRows: await providerCompactStateRepository.listActiveCompactStates(compact.conversationId, compact.providerId, compact.model),
      runs: await Promise.all((input.runIds ?? []).map(async (id: string) => {
        if (!id.startsWith(prefix)) throw new Error('Only qualification runs may be inspected')
        return { run: await runs.get(asAssistantRunId(id)), journal: await runs.list(asAssistantRunId(id)) }
      })),
      sqlite: await db.getFirst('SELECT sqlite_version() AS version'),
      journal: await db.getFirst('PRAGMA journal_mode'), synchronous: await db.getFirst('PRAGMA synchronous'),
      foreignKeys: await db.getFirst('PRAGMA foreign_keys'), integrity: await db.getAll('PRAGMA integrity_check'),
      foreignKeyViolations: await db.getAll('PRAGMA foreign_key_check'),
      missingAgentStarts: inspectStarts ? require('../src/bootstrap/agentTaskRuntime').readStage9MissingStarts() : undefined }
  }
  throw new Error(`Unknown lifecycle evidence command: ${name}`)
}

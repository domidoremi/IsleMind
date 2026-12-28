/** Isolated Android qualification entry. Never selected by the production build. */
import React, { useEffect, useState } from 'react'
import { AppState, NativeModules, Text, View } from 'react-native'
import { registerRootComponent } from 'expo'
import { File, Paths } from 'expo-file-system'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '../src/platform/storage/contracts'
import type { ProviderModelAvailabilityRepository, ProviderModelObservationInput, ProviderModelScopeIdentity } from '../src/modules/providers/providerModelAvailabilityContracts'
import type { ProviderModelAvailabilityPort } from '../src/modules/providers/providerModelAvailabilityRuntime'
import type { StreamSurface } from './native-stream-fixture'
import type { captureStartupHistory } from './native-history-fixture'

type Input = Record<string, any>
const native = NativeModules.Stage9
if (!native || !['com.islemind.stage9', 'com.islemind.stage9.network'].includes(native.packageName)) throw new Error('Qualification entry refuses a non-isolated package')
const global = globalThis as typeof globalThis & Record<string, any>
const started = performance.now()
const commandFile = new File(Paths.document, 'stage9-command.json')
const resultFile = new File(Paths.document, 'stage9-result.json')
const measurementFile = new File(Paths.document, 'stage9-measurement.json')
const statusFile = new File(Paths.document, 'stage9-status.json')
const checkpointFile = new File(Paths.document, 'stage9-checkpoint.json')
const releaseFile = new File(Paths.document, 'stage9-release.json')
const lifecycleFile = new File(Paths.document, 'stage9-lifecycle.json')
const warmStartFile = new File(Paths.document, 'stage9-warm-start.json')
const startupReads: string[] = []
function appStateEvent(state: string) {
  return { state, at: Date.now(), runId: native.runId, processStartUptimeMs: native.processStartUptimeMs }
}
const lifecycle = [appStateEvent(AppState.currentState)]
type ScheduleBoundary = { row: unknown; startAttempts: number }
let readScheduleOnReturn: (() => Promise<ScheduleBoundary>) | undefined
let scheduleReturn: Promise<unknown> | undefined
let restartScheduleBoundary: ScheduleBoundary & { launch: ReturnType<typeof appStateEvent>; observedAt: number } | undefined
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
function save(file: File, value: unknown) { file.write(JSON.stringify(value)) }
const operationHeapScope = 'Hermes heap at operation endpoints; does not observe in-operation peaks'
function memory() {
  const info = (performance as any).memory
  return { usedJSHeapSize: info?.usedJSHeapSize ?? null, totalJSHeapSize: info?.totalJSHeapSize ?? null }
}
let foregroundGeneration = 0
let interruptUsageCommand: (() => void) | undefined
let interruptStream: (() => void) | undefined
let startupReceiptWritten = false
function failStartup(error: string) {
  if (startupReceiptWritten) return
  save(resultFile, { id: native.runId, name: 'startup', error })
  startupReceiptWritten = true
  if (native.startupPssRequested) native.stopStartupSampling()
}
AppState.addEventListener('change', state => {
  if (state !== 'active') {
    foregroundGeneration += 1
    interruptUsageCommand?.()
    interruptStream?.()
    if (native.mode === 'app') failStartup('Startup was interrupted before foreground presentation')
  }
  const event = appStateEvent(state)
  if (state === 'active' && readScheduleOnReturn) {
    // Registered before ExpoRoot: take the first return snapshot before the
    // root can schedule a catch-up tick, without relying on background timers.
    scheduleReturn = readScheduleOnReturn().then(snapshot => ({ event, ...snapshot }), error => ({ event, error: String(error) }))
    readScheduleOnReturn = undefined
  }
  lifecycle.push(event); save(lifecycleFile, lifecycle)
  if (warmStart) observeWarmTransition(warmStart, state)
})
global.__stage9SqlRead = (sql: string) => { if (native.mode === 'app' && /provider_model_observations/.test(sql)) startupReads.push(sql.replace(/\s+/g, ' ')) }
type StartupHistory = ReturnType<typeof captureStartupHistory>
type BootstrapDetail = { initialErrors: number; history?: StartupHistory; historyMessages?: WeakSet<object>; reference?: StartupReference }
const startupBootstraps = new WeakMap<object, BootstrapDetail>()
let startupRoot: { detail: Input; pending: boolean; history?: StartupHistory } | undefined
type StartupReference = { runId: string; clock: 'android-uptime'; pid: number; uptimeMs: number; processStartUptimeMs: number; fontsLoaded: true }
function rootBootstrap() {
  return startupRoot && startupBootstraps.get(startupRoot.detail.stage9Bootstrap)
}
function checkPresentationTiming(rendered: Input, processStartUptimeMs: number, phase: string) {
  const { uptimeMs, activityElapsedMs, processElapsedMs } = rendered
  assert([uptimeMs, activityElapsedMs, processElapsedMs].every(Number.isSafeInteger)
    && 0 <= activityElapsedMs && activityElapsedMs <= processElapsedMs && processElapsedMs <= uptimeMs
    && uptimeMs - processElapsedMs === processStartUptimeMs, `Invalid native ${phase} presentation timing`)
}
function presentStartupIfReady() {
  const bootstrap = rootBootstrap(), root = startupRoot
  if (!bootstrap || !root || root.pending || startupReceiptWritten) return
  root.pending = true
  void completeStartup(bootstrap, root)
}
async function completeStartup(bootstrap: BootstrapDetail, root: NonNullable<typeof startupRoot>) {
  try {
    const { runId, processStartUptimeMs } = native
    const rendered = await native.presented()
    if (startupRoot !== root || startupReceiptWritten) return
    assert(AppState.currentState === 'active' && rendered?.startupInterrupted === false,
      'Startup was interrupted or lacks a foreground presentation')
    const { clock, pid, uptimeMs } = rendered
    assert(typeof runId === 'string' && runId.trim() && runId === native.runId && processStartUptimeMs === native.processStartUptimeMs
      && clock === 'android-uptime' && Number.isSafeInteger(pid) && pid > 0, 'Invalid startup launch or process')
    checkPresentationTiming(rendered, processStartUptimeMs, 'startup')
    if (native.startupPssRequested) {
      assert(rendered.activityElapsedMs > 0, 'Expected a positive cold startup presentation interval')
      assert(Array.isArray(rendered.memorySamples) && rendered.memorySamples.length > 0,
        'Missing requested startup process memory observations')
    }
    const settings = require('../src/store/settingsStore').useSettingsStore.getState().settings
    const jsElapsedMs = performance.now() - started, hermes = Boolean(global.HermesInternal)
    save(resultFile, { id: runId, name: 'startup', value: { initialErrors: bootstrap.initialErrors, ...rendered,
      startupPhase: 'root-navigation-presented', bootstrapReady: root.detail.bootstrapReady, fontsReady: root.detail.fontsReady,
      fontsLoaded: root.detail.fontsLoaded,
      jsElapsedMs, memory: memory(), availabilityHistoryReads: startupReads, hermes, dev: __DEV__,
      fixtureSettings: { autoUpdateCheckEnabled: settings.autoUpdateCheckEnabled, lastPreferredModel: settings.lastPreferredModel } } })
    if (bootstrap.initialErrors === 0 && hermes && !__DEV__ && Number.isFinite(jsElapsedMs) && jsElapsedMs >= 0) {
      bootstrap.reference = { runId, clock, pid, uptimeMs, processStartUptimeMs, fontsLoaded: root.detail.fontsLoaded }
      root.history = bootstrap.history
    }
    startupReceiptWritten = true
  } catch (error) {
    if (startupRoot === root) failStartup(error instanceof Error ? error.message : String(error))
    return
  }
  if (native.startupPssRequested) native.stopStartupSampling()
}
global.__stage9BootstrapReady = (attempt: { initialErrors: number }, chat?: Parameters<typeof captureStartupHistory>[0]) => {
  if (startupReceiptWritten || startupBootstraps.has(attempt)) return
  const bootstrap: BootstrapDetail = { initialErrors: attempt.initialErrors }
  if (native.packageName === 'com.islemind.stage9' && native.mode === 'app' && chat?.currentId?.startsWith('stage9-history-v1-')) {
    const fixture = require('./native-history-fixture') as typeof import('./native-history-fixture')
    bootstrap.history = fixture.captureStartupHistory(chat)
    // Bind the later content check to this bootstrap's immutable message list
    // without retaining the conversation or scanning bodies on the startup clock.
    if (bootstrap.history) bootstrap.historyMessages = new WeakSet([chat.conversations[0].messages])
  }
  startupBootstraps.set(attempt, bootstrap)
  presentStartupIfReady()
}
global.__stage9AppReady = (detail: Input) => {
  assert(detail.bootstrapReady === true && detail.fontsReady === true, 'Startup root is not ready')
  if (warmStart) finishWarmStart(warmStart, { error: 'Warm start lost its navigation root' })
  if (detail.fontsLoaded !== true) {
    startupRoot = undefined
    startupBootstraps.delete(detail.stage9Bootstrap)
    failStartup('Startup fonts failed to load')
    return
  }
  const root = { detail: { ...detail }, pending: false }
  startupRoot = root
  presentStartupIfReady()
  // A remount may outlive the previous native presentation request.
  return () => {
    if (startupRoot !== root) return
    startupRoot = undefined
    if (warmStart) finishWarmStart(warmStart, { error: 'Warm start lost its navigation root' })
    foregroundGeneration += 1
    interruptUsageCommand?.()
    interruptStream?.()
  }
}

let usageCommandActive = false, usageSequence = 0
type SamplingStart = { commandId: string; clock: 'android-uptime'; uptimeMs: number; pid: number; memorySampleIntervalMs: number }
function requireForegroundStartup(operation = 'Usage') {
  const startupReference = rootBootstrap()?.reference
  assert(startupReference && AppState.currentState === 'active'
    && startupReference.runId === native.runId && startupReference.processStartUptimeMs === native.processStartUptimeMs,
  operation + ' requires a ready foreground app from this launch')
  return startupReference
}
type WarmStart = {
  commandId: string; sampleId: string; startup: StartupReference; armedAtMs: number
  history?: StartupHistory
  initialEvents: number; timer: ReturnType<typeof setTimeout>
}
function activeHistory(expected: Input, operation: string) {
  const startup = startupRoot?.history
  assert(startup && expected && startup.conversationId === expected.conversationId && startup.activeMessages === expected.activeMessages
    && startup.historyRows === expected.historyRows, operation + ' needs the requested history at startup')
  const { captureStartupHistory } = require('./native-history-fixture') as typeof import('./native-history-fixture')
  const { useChatStore } = require('../src/store/chatStore') as typeof import('../src/store/chatStore')
  const chat = useChatStore.getState(), current = captureStartupHistory(chat)
  assert(current && current.conversationId === startup.conversationId && current.activeMessages === startup.activeMessages
    && rootBootstrap()?.historyMessages?.has(chat.conversations[0].messages),
    operation + ' lost its active history')
  return { history: startup, conversation: chat.conversations[0] }
}
function requireActiveHistory(expected: Input, operation: string) {
  const { history, conversation } = activeHistory(expected, operation)
  const { requireHydratedHistory } = require('./native-history-fixture') as typeof import('./native-history-fixture')
  requireHydratedHistory(conversation)
  return history
}
let warmStart: WarmStart | undefined, warmSequence = 0
function finishWarmStart(sample: WarmStart, result: { error: string } | { presented: Input; history?: StartupHistory }) {
  if (warmStart !== sample) return
  warmStart = undefined
  clearTimeout(sample.timer)
  native.stopWarmStart(sample.commandId)
  save(warmStartFile, { runId: sample.startup.runId, sampleId: sample.sampleId, commandId: sample.commandId, lifecycle, ...result })
}
function observeWarmTransition(sample: WarmStart, state: string) {
  const events = lifecycle.length - sample.initialEvents
  if (events === 1 && state === 'background') return
  if (events !== 2 || state !== 'active') {
    finishWarmStart(sample, { error: 'Expected one background and one active event' })
    return
  }
  void presentWarmStart(sample)
}
async function presentWarmStart(sample: WarmStart) {
  let reply: Input
  try {
    reply = await native.warmPresented(sample.commandId)
    if (warmStart !== sample) return
    const startup = requireForegroundStartup('Warm start')
    assert(startup === sample.startup && reply?.commandId === sample.commandId && reply.pid === startup.pid
      && reply.clock === startup.clock, 'Warm start resumed a different command or process')
    checkPresentationTiming(reply, startup.processStartUptimeMs, 'warm start')
    assert(Number.isSafeInteger(reply.resumeUptimeMs) && sample.armedAtMs <= reply.resumeUptimeMs
      && reply.resumeUptimeMs < reply.uptimeMs && reply.uptimeMs - sample.armedAtMs < 30000
      && reply.uptimeMs - reply.activityElapsedMs <= startup.uptimeMs
      && Number.isSafeInteger(reply.memorySampleIntervalMs) && reply.memorySampleIntervalMs > 0, 'Invalid warm resume timing')
    checkMemorySamples(reply.memorySamples, startup.clock, reply.resumeUptimeMs, reply.uptimeMs, 'warm start')
    if (sample.history) requireActiveHistory(sample.history, 'Warm start')
  } catch (error) {
    finishWarmStart(sample, { error: String(error) })
    return
  }
  finishWarmStart(sample, { presented: reply, history: sample.history })
}
async function armWarmStart(input: Input) {
  assert(native.mode === 'app' && native.packageName === 'com.islemind.stage9' && native.runId !== 'manual',
    'Warm start requires the offline app and a unique launch')
  const startup = requireForegroundStartup('Warm start'), root = startupRoot
  assert(typeof input.sampleId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(input.sampleId), 'Invalid warm sample ID')
  assert(!usageCommandActive && !warmStart, 'A measurement is already active')
  const history = input.history === undefined ? undefined : requireActiveHistory(input.history, 'Warm start')
  const sampleId = input.sampleId, commandId = 'warm-' + sampleId + '-' + ++warmSequence
  const before = lifecycle.slice()
  assert(before[before.length - 1]?.state === 'active', 'Expected a foreground event before arming')
  assert(typeof native.armWarmStart === 'function' && typeof native.stopWarmStart === 'function'
    && typeof native.warmPresented === 'function', 'Missing native warm start support')
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const armed = await Promise.race([native.armWarmStart(commandId), new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Warm start arm timed out')), 30000)
    })])
    assert(requireForegroundStartup('Warm start') === startup && root === startupRoot && lifecycle.length === before.length
      && armed?.commandId === commandId && armed.pid === startup.pid && Number.isSafeInteger(armed.armedAtMs)
      && armed.armedAtMs >= startup.uptimeMs, 'Warm start changed during preparation')
    const sample: WarmStart = { commandId, sampleId, startup, history, initialEvents: before.length, armedAtMs: armed.armedAtMs,
      timer: setTimeout(() => finishWarmStart(sample, { error: 'Warm start timed out' }), 30000) }
    warmStart = sample
    return { runId: startup.runId, sampleId, commandId, armedAtMs: armed.armedAtMs, startupReference: startup, lifecycle: before }
  } catch (error) {
    native.stopWarmStart(commandId)
    throw error
  } finally { if (timeout !== undefined) clearTimeout(timeout) }
}
function checkSamplingStart(start: Input, commandId: string, operation: string, earliest: number, pid?: number): asserts start is SamplingStart {
  assert(start?.commandId === commandId && start.clock === 'android-uptime'
    && Number.isSafeInteger(start.pid) && start.pid > 0 && (pid === undefined || start.pid === pid)
    && Number.isSafeInteger(start.uptimeMs) && start.uptimeMs >= earliest
    && Number.isSafeInteger(start.memorySampleIntervalMs) && start.memorySampleIntervalMs > 0,
  'Invalid native ' + operation + ' sampling start')
}
function checkUsageQuery(detail: Input) {
  // The screen keys its snapshot by [runtimeFilter, offset]. A full page and
  // a matching count alone cannot distinguish page two or a filtered query.
  const message = 'Expected the first unfiltered all-time Usage overview'
  assert(detail.activeTab === 'overview' && typeof detail.queryKey === 'string', message)
  const query: unknown = JSON.parse(detail.queryKey)
  assert(Array.isArray(query) && query.length === 2 && query[1] === 0, message)
  const filter: unknown = query[0]
  assert(filter && typeof filter === 'object' && Object.keys(filter).length === 2
    && 'includeEstimated' in filter && filter.includeEstimated === false
    && 'endAt' in filter && typeof filter.endAt === 'number' && Number.isSafeInteger(filter.endAt) && filter.endAt > 0, message)
}
function checkMemorySamples(memorySamples: unknown, clock: string, uptimeMs: number, end: number, operation: string) {
  assert(Array.isArray(memorySamples) && memorySamples.length > 0, 'Missing native ' + operation + ' memory observations')
  let previous = uptimeMs
  for (const point of memorySamples) {
    assert(point?.clock === clock && Number.isSafeInteger(point.atMs) && point.atMs >= previous && point.atMs <= end
      && Number.isSafeInteger(point.bytes) && point.bytes > 0, 'Invalid native ' + operation + ' memory observation')
    previous = point.atMs
  }
}
function processObservation(start: SamplingStart, presented: Input, memorySamples: unknown,
  workload: { usageRecords: number; historyMessages?: number } | { streamEvents: number }
    | { streamEvents: number; usageRecords: number; historyMessages: number }) {
  const { clock, uptimeMs, pid } = start
  const stream = 'streamEvents' in workload
  const operation = stream ? 'stream' : 'Usage'
  // Native sampling begins before rendering and ends after two frame callbacks.
  assert(presented.commandId === start.commandId && presented.pid === pid && presented.clock === clock
    && Number.isSafeInteger(presented.uptimeMs) && presented.uptimeMs > uptimeMs, 'Mismatched native ' + operation + ' presentation')
  checkMemorySamples(memorySamples, clock, uptimeMs, presented.uptimeMs, operation)
  return { scenario: stream ? 'stream-refresh' : 'usage-load', pidBefore: pid, pidAfter: presented.pid, workload,
    start: { clock, atMs: uptimeMs, phase: stream ? 'stream-refresh-start' : 'usage-load-start' },
    end: { clock, atMs: presented.uptimeMs, phase: stream ? 'stream-last-batch-presented' : 'usage-data-presented' },
    memorySampler: 'android.os.Debug.getPss (KiB to bytes, uptime after read, fixed delay)',
    memorySampleIntervalMs: start.memorySampleIntervalMs, memorySamples }
}
let usageSample: { id: string; commandId: string; lifecycleGeneration: number; expectedRecords: number; startAtMs: number; memoryBefore: ReturnType<typeof memory>;
  nativeStart: SamplingStart; startupReference: StartupReference
  history?: StartupHistory
  fixture?: { fixtureId: string; seededAt: number }
  resolve(value: Input): void; reject(error: Error): void; commit?: object } | undefined
global.__stage9UsageCommitted = (detail: Input) => {
  const sample = usageSample
  if (!sample || detail.commandId !== sample.commandId
    || foregroundGeneration !== sample.lifecycleGeneration || AppState.currentState !== 'active') return
  const commit = {}
  sample.commit = commit
  const current = () => usageSample === sample && sample.commit === commit
    && foregroundGeneration === sample.lifecycleGeneration && AppState.currentState === 'active'
  if (detail.state === 'error' || detail.pricingState === 'error') {
    sample.reject(new Error('The isolated Usage page failed to load'))
  } else if (detail.state === 'ready' && detail.pricingState === 'ready') {
    void (async () => {
      try {
        checkUsageQuery(detail)
        // Raw rows, deduplicated attempts (including archives) and grouped
        // requests are distinct. Only the seeded fixture promises one of each.
        assert(detail.totalRecords === sample.expectedRecords && detail.attemptCount === sample.expectedRecords
          && detail.pageRecords === Math.min(100, sample.expectedRecords)
          && Number.isSafeInteger(detail.totalRequests) && detail.totalRequests >= detail.pageRecords
          && detail.totalRequests <= detail.totalRecords && (!sample.fixture || detail.totalRequests === detail.totalRecords),
          'Presented Usage data does not match the fixture')
        const reply = await native.usagePresented(sample.commandId)
        if (!current()) return
        const endAtMs = performance.now()
        // The untimed history comparison builds a second synthetic record.
        const memoryAfter = memory()
        const { memorySamples, ...presented } = reply ?? {}
        requireForegroundStartup()
        const history = sample.history && requireActiveHistory(sample.history, 'Usage')
        checkPresentationTiming(presented, sample.startupReference.processStartUptimeMs, 'Usage')
        assert(Number.isFinite(endAtMs) && endAtMs >= sample.startAtMs, 'Usage observation clock must be finite and monotonic')
        sample.resolve({ schema: 'islemind.native-usage-ui-observation.v1', nativeQualified: false,
          runId: sample.startupReference.runId, startupReference: sample.startupReference,
          sampleId: sample.id, scope: 'actual-usage-page-on-isolated-package',
          clock: 'hermes-performance-now', startAtMs: sample.startAtMs, endAtMs,
          ...(history && { history }),
          androidObservation: processObservation(sample.nativeStart, presented, memorySamples, { usageRecords: detail.totalRecords,
            ...(history && { historyMessages: history.activeMessages }) }),
          startPhase: 'usage-load-start', endPhase: 'usage-data-presented', presented,
          totalRecords: detail.totalRecords, attemptCount: detail.attemptCount, totalRequests: detail.totalRequests,
          pageRecords: detail.pageRecords, activeTab: detail.activeTab, queryKey: detail.queryKey,
          fixturePreflightExcluded: true, ...(sample.fixture
            ? { ...sample.fixture, fixtureVerification: 'seeded-row-and-request-identities' }
            : { fixtureVerification: 'all-record-ids-have-stage9-usage-prefix' }),
          lifecycleScope: 'uninterrupted-active-app',
          memoryBefore: sample.memoryBefore, memoryAfter,
          memoryScope: operationHeapScope,
          pricingState: detail.pricingState, hermes: Boolean(global.HermesInternal), dev: __DEV__ })
      } catch (error) { if (current()) sample.reject(error instanceof Error ? error : new Error(String(error))) }
    })()
  }
  return () => { if (current()) sample.commit = undefined }
}

let usageFixtureWriteAttempted = false
async function runUsageFixture(action: 'seed' | 'inspect' | 'remove', input: Input) {
  assert(native.packageName === 'com.islemind.stage9' && native.mode === 'app', 'Usage fixtures require the offline isolated app')
  const startup = requireForegroundStartup()
  assert(!usageCommandActive, 'A Usage command is already active')
  // A seed written after presentation cannot represent the original startup,
  // even when a write lost its acknowledgement or reused a fixture ID.
  if (action === 'inspect') assert(!usageFixtureWriteAttempted, 'Usage inspection requires a fixture from a prior launch')
  else usageFixtureWriteAttempted = true
  const controller = new AbortController()
  usageCommandActive = true
  interruptUsageCommand = () => controller.abort()
  try {
    const { changeUsageFixture } = require('./native-usage-fixture') as typeof import('./native-usage-fixture')
    const { usagePortableSnapshotRepository } = require('../src/bootstrap/usageStatisticsRuntime') as typeof import('../src/bootstrap/usageStatisticsRuntime')
    const receipt = await changeUsageFixture(usagePortableSnapshotRepository, action, input, controller.signal)
    if (action !== 'inspect') return receipt
    assert(!controller.signal.aborted && requireForegroundStartup() === startup, 'Usage inspection was interrupted')
    return { ...receipt, startupReference: startup }
  } finally {
    interruptUsageCommand = undefined
    usageCommandActive = false
  }
}

async function preflightUsageUi(expectedRecords: number, fixtureId?: string) {
  if (fixtureId !== undefined) {
    assert(typeof fixtureId === 'string' && /^[a-f0-9]{32}$/.test(fixtureId), 'Invalid Usage fixture ID')
    const { inspectUsageFixture } = require('./native-usage-fixture') as typeof import('./native-usage-fixture')
    const { usagePortableSnapshotRepository } = require('../src/bootstrap/usageStatisticsRuntime') as typeof import('../src/bootstrap/usageStatisticsRuntime')
    const { seededAt } = inspectUsageFixture(await usagePortableSnapshotRepository.load(), { fixtureId, expectedRecords })
    return { fixtureId, seededAt }
  }
  const { createSqliteUsageRecordRepository } = require('../src/modules/diagnostics/adapters/sqliteUsageRecordRepository')
  const { createExpoSqliteDatabaseProvider } = require('../src/platform/storage/expoSqliteDatabase')
  const repository = createSqliteUsageRecordRepository(createExpoSqliteDatabaseProvider())
  const records = await repository.listAll()
  assert(records.length === expectedRecords && records.every((record: { id: string }) => record.id.startsWith('stage9-usage-')),
    'Usage observation requires a matching isolated synthetic fixture')
}

async function collectUsageUi(input: Input) {
  assert(native.mode === 'app', 'Usage UI observation requires the isolated full ExpoRoot')
  const startup = requireForegroundStartup()
  assert(typeof input.sampleId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(input.sampleId), 'A bounded Usage sample ID is required')
  assert(Number.isSafeInteger(input.expectedRecords) && input.expectedRecords > 0 && input.expectedRecords <= 10000,
    'Usage UI observation needs 1-10000 existing synthetic records')
  assert(!usageCommandActive, 'A Usage UI observation is already active')
  usageCommandActive = true
  const lifecycleGeneration = foregroundGeneration
  let samplingKey: string | undefined
  let sample: NonNullable<typeof usageSample> | undefined, timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const fixture = await preflightUsageUi(input.expectedRecords, input.fixtureId)
    assert(foregroundGeneration === lifecycleGeneration && AppState.currentState === 'active', 'Usage observation was interrupted during fixture preflight')
    const history = input.history === undefined ? undefined : requireActiveHistory(input.history, 'Usage')
    let resolve!: (value: Input) => void, reject!: (error: Error) => void
    const result = new Promise<Input>((yes, no) => { resolve = yes; reject = no })
    assert(typeof native.startUsageSampling === 'function' && typeof native.usagePresented === 'function'
      && typeof native.stopUsageSampling === 'function', 'The isolated package lacks native Usage sampling')
    interruptUsageCommand = () => reject(new Error('Usage observation was interrupted by the app lifecycle'))
    timeout = setTimeout(() => reject(new Error('Isolated Usage presentation timed out')), 30000)
    const commandId = `${input.sampleId}-${++usageSequence}`
    samplingKey = commandId
    // result can only reject before navigation; include native start in the same timeout and cancellation scope.
    const nativeStart = await Promise.race([native.startUsageSampling(commandId), result])
    assert(foregroundGeneration === lifecycleGeneration && AppState.currentState === 'active', 'Usage observation was interrupted during sampling start')
    checkSamplingStart(nativeStart, commandId, 'Usage', startup.uptimeMs, startup.pid)
    const startAtMs = performance.now()
    assert(Number.isFinite(startAtMs) && startAtMs >= 0, 'Usage observation clock must be finite and monotonic')
    sample = { id: input.sampleId as string, commandId, nativeStart, startupReference: startup,
      lifecycleGeneration, fixture, history, expectedRecords: input.expectedRecords as number, startAtMs, memoryBefore: memory(), resolve, reject }
    usageSample = sample
    const { router } = require('expo-router')
    // A distinct attempt key remounts only the staged Usage screen, including
    // after a timeout or a repeated sample ID, without growing the route stack.
    router.replace({ pathname: '/settings/usage', params: { range: 'all', view: 'overview', stage9CommandId: sample.commandId } })
    return await result
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
    if (usageSample === sample) usageSample = undefined
    interruptUsageCommand = undefined
    usageCommandActive = false
    if (samplingKey !== undefined) native.stopUsageSampling(samplingKey)
  }
}

let provider: SqliteDatabaseProvider
let repo: ProviderModelAvailabilityRepository
let runtime: ReturnType<typeof import('../src/modules/providers/providerModelAvailabilityRuntime').createProviderModelAvailabilityRuntime>
let config: Input = {}
let clock = Date.now()
let counter = 0
let commits: number[] = []
let cleanups: number[] = []
let aggregates: number[] = []
let aggregateCapture = false
let pause: Input | undefined
let commitNumber = 0
let ui: ((value: Input | undefined) => void) | undefined
let streamSequence = 0

async function inspectStreamFixtures(input: Input, signal: AbortSignal) {
  const { fixtureId, expectedRecords, seededAt } = input.usage ?? {}
  assert(!usageFixtureWriteAttempted && Number.isSafeInteger(seededAt) && seededAt > 0,
    'History streaming requires a retained Usage fixture from a prior launch')
  const { changeUsageFixture } = require('./native-usage-fixture') as typeof import('./native-usage-fixture')
  const { usagePortableSnapshotRepository } = require('../src/bootstrap/usageStatisticsRuntime') as typeof import('../src/bootstrap/usageStatisticsRuntime')
  const receipt = await changeUsageFixture(usagePortableSnapshotRepository, 'inspect', { fixtureId, expectedRecords }, signal)
  assert(!signal.aborted && receipt.state === 'verified' && receipt.seededAt === seededAt
    && 'usageRecords' in receipt && receipt.usageRecords === expectedRecords,
    'History streaming lost its retained Usage fixture')
  const { history, conversation } = activeHistory(input.history, 'History streaming')
  const { requireStreamHistoryTail } = require('./native-history-fixture') as typeof import('./native-history-fixture')
  const messageId = requireStreamHistoryTail(conversation)
  return { history, messageId, messages: conversation.messages,
    usage: { fixtureId: receipt.fixtureId, expectedRecords: receipt.usageRecords, seededAt: receipt.seededAt } }
}

async function collectStreamUi(input: Input, historyMode = false) {
  const { sampleId } = input
  const show = ui, { runId, processStartUptimeMs } = native
  assert(native.packageName === 'com.islemind.stage9' && (historyMode ? native.mode === 'app' : native.mode === 'bench' && show)
    && !__DEV__ && global.HermesInternal && typeof runId === 'string' && runId.trim() && runId !== 'manual'
    && Number.isSafeInteger(processStartUptimeMs) && processStartUptimeMs >= 0 && AppState.currentState === 'active',
  'Stream refresh requires the foreground offline benchmark')
  assert(!usageCommandActive, 'A Usage measurement is already active')
  assert(typeof sampleId === 'string' && /^stream-[0-9a-f]{32}-(?:[0-9]|[12][0-9])$/.test(sampleId), 'Invalid stream sample ID')
  const startup = historyMode ? requireForegroundStartup('History streaming') : undefined, root = startupRoot
  const controller = historyMode ? new AbortController() : undefined
  const { createStreamFixture } = require('./native-stream-fixture') as typeof import('./native-stream-fixture')
  let list: ReturnType<typeof import('./native-history-stream').mountHistoryStream> | undefined
  const fixture = createStreamFixture(() => list?.inspect().visibleIndex), commandId = sampleId + '-' + ++streamSequence
  let fail!: StreamSurface['fail'], ready!: StreamSurface['ready'], failure: Error | undefined
  const mounted = new Promise<(text: string) => void>(resolve => { ready = resolve })
  const interrupted = new Promise<never>((_, reject) => {
    fail = error => { failure ??= error; reject(failure) }
  })
  async function observe<T>(pending: Promise<T>): Promise<T> {
    const value = await Promise.race([pending, interrupted])
    if (failure) throw failure
    assert(ui === show && runId === native.runId && processStartUptimeMs === native.processStartUptimeMs
      && AppState.currentState === 'active', 'Stream measurement lost its foreground process')
    if (startup) assert(root === startupRoot && startup === requireForegroundStartup('History streaming'),
      'Stream measurement lost its startup root')
    return value
  }
  interruptStream = () => fail(new Error('Stream measurement interrupted'))
  const timer = setTimeout(() => fail(new Error('Stream presentation timed out')), 30000)
  let sampling = false
  try {
    const surface = { commandId, ready, fail } satisfies StreamSurface
    const before = controller && await observe(inspectStreamFixtures(input, controller.signal))
    global.__stage9StreamTextLayout = fixture.onTextLayout
    if (before) {
      const { mountHistoryStream } = require('./native-history-stream') as typeof import('./native-history-stream')
      list = mountHistoryStream(surface, before.history, before.messageId, before.messages)
    } else show?.({ stream: surface })
    const render = await observe(mounted)
    list?.inspect()
    // The command-scoped bridge samples the same foreground Window for both workloads.
    sampling = true
    const start = await observe<Input>(native.startUsageSampling(commandId))
    checkSamplingStart(start, commandId, 'stream', startup?.uptimeMs ?? processStartUptimeMs, startup?.pid)
    const memoryBefore = memory()
    const { streamEvents, ...work } = await observe(fixture.play(render, fail))
    list?.inspect()
    const { memorySamples, ...presented } = await observe<Input>(native.usagePresented(commandId))
    const memoryAfter = memory()
    // A native snapshot does not stop the sampler. Do not keep reading PSS
    // during the subsequent, untimed SQLite and hydrated history checks.
    native.stopUsageSampling(commandId)
    sampling = false
    checkPresentationTiming(presented, processStartUptimeMs, 'stream')
    const receipt = { schema: 'islemind.native-stream-ui-observation.v1', nativeQualified: false,
      memoryBefore, memoryAfter, memoryScope: operationHeapScope, hermes: Boolean(global.HermesInternal), dev: __DEV__,
      runId, processStartUptimeMs, sampleId, commandId, ...work, presented }
    if (!historyMode) return { ...receipt, scope: 'isolated-streaming-message-bubble',
      androidObservation: processObservation(start, presented, memorySamples, { streamEvents }) }
    assert(list && controller, 'Stream lost its history surface')
    const visible = list.inspect()
    const { history, usage } = await observe(inspectStreamFixtures(input, controller.signal))
    list.inspect() // The untimed SQLite read can yield to another owner of the same tail.
    return { ...receipt, scope: 'isolated-streaming-history-tail', startupReference: startup, history, usage, ...visible,
      androidObservation: processObservation(start, presented, memorySamples,
        { streamEvents, historyMessages: history.activeMessages, usageRecords: usage.expectedRecords }) }
  } finally {
    clearTimeout(timer)
    controller?.abort()
    fixture.dispose()
    interruptStream = undefined
    delete global.__stage9StreamTextLayout
    list?.dispose()
    if (sampling) native.stopUsageSampling(commandId)
    if (show && ui === show) show(undefined)
  }
}

let pageCommitted: ((value: Input) => void) | undefined
let pageTrace: Input[] | undefined
let pageStarted = 0
global.__stage9PagePhase = (name: string, detail: Input = {}) => {
  if (pageTrace && pageTrace.length < 256) pageTrace.push({ name, atMs: performance.now() - pageStarted, ...detail })
}
async function pageMeasure<T>(name: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now()
  try { return await work() }
  finally { global.__stage9PagePhase(name, { durationMs: performance.now() - start }) }
}
global.__stage9PageCommitted = async (detail: Input) => {
  const notify = pageCommitted; pageCommitted = undefined
  if (notify) {
    global.__stage9PagePhase('page-commit', detail)
    const presented = await pageMeasure('native-presentation', () => native.presented())
    notify({ ...detail, presented })
  }
}
const identity = (index = 0): ProviderModelScopeIdentity => ({ providerId: `stage9-provider-${index % 2}`,
  credentialSource: index < 2 ? { kind: 'primary' } : { kind: 'group', groupId: 'default' },
  protocolAdapterId: 'openai-chat', endpointVariant: 'direct' })

function instrument(executor: SqliteExecutor): SqliteExecutor {
  return {
    exec: sql => executor.exec(sql),
    async run(sql, values) {
      const value = await executor.run(sql, values)
      if (pause?.kind === 'transaction' && commitNumber === 2 && /INSERT OR IGNORE INTO provider_model_observations/.test(sql)) await paused()
      return value
    },
    async getFirst<Row extends object>(sql: string, values?: readonly SqliteValue[]) {
      const start = performance.now()
      const result = await pageMeasure('sql-get-first', () => executor.getFirst<Row>(sql, values))
      if (aggregateCapture && /SELECT COUNT\(\*\) AS total/.test(sql)) aggregates.push(performance.now() - start)
      return result
    },
    getAll: (sql, values) => pageMeasure('sql-get-all', () => executor.getAll(sql, values)),
  }
}

async function configure(input: Input) {
  assert(typeof input.database === 'string' && /^(?:stage9-[a-z0-9-]+|islemind-context)\.db$/.test(input.database), 'Only isolated fixture databases are allowed')
  const { createExpoSqliteDatabaseProvider } = require('../src/platform/storage/expoSqliteDatabase') as typeof import('../src/platform/storage/expoSqliteDatabase')
  const { createSqliteModelAvailabilityRepository } = require('../src/modules/providers/adapters/sqliteModelAvailabilityRepository') as typeof import('../src/modules/providers/adapters/sqliteModelAvailabilityRepository')
  const { createProviderModelAvailabilityRuntime } = require('../src/modules/providers/providerModelAvailabilityRuntime') as typeof import('../src/modules/providers/providerModelAvailabilityRuntime')
  config = { pageSize: 100, writeBatchSize: 100, cleanupBatchSize: 100, historyAgeMs: 7 * 86400000,
    maxHistoryRecords: 500, autoCleanup: false, ...input }
  for (const key of ['pageSize', 'writeBatchSize', 'cleanupBatchSize']) assert(Number.isInteger(config[key]) && config[key] > 0 && config[key] <= 500, `Invalid ${key}`)
  const raw = createExpoSqliteDatabaseProvider({ databaseName: input.database })
  let wrapped: SqliteDatabase | undefined
  provider = { async get() {
    if (!wrapped) {
      const db = await raw.get()
      wrapped = { ...instrument(db), transaction: work => db.transaction(tx => work(instrument(tx))) }
    }
    return wrapped
  } }
  repo = createSqliteModelAvailabilityRepository(provider, { newId: () => `s9-${Date.now()}-${++counter}`,
    now: () => clock, maxPageSize: config.maxPageSize ?? 500, maxWriteBatchSize: Math.max(config.writeBatchSize, config.cleanupBatchSize),
    maxObservationPayloadBytes: config.maxObservationPayloadBytes ?? 8192 })
  const measured = { ...repo, async commit(...args: Parameters<typeof repo.commit>) {
    commitNumber++
    const start = performance.now()
    const result = await repo.commit(...args)
    commits.push(performance.now() - start)
    if (config.autoCleanup) {
      const cleanStart = performance.now()
      await repo.cleanup({ before: Math.max(0, clock - config.historyAgeMs), maxRecords: config.maxHistoryRecords, batchSize: config.cleanupBatchSize })
      cleanups.push(performance.now() - cleanStart)
    }
    if (pause && ['between', 'background'].includes(pause.kind) && commitNumber === 1) await paused()
    return result
  } }
  runtime = createProviderModelAvailabilityRuntime({ repository: measured, now: () => clock,
    writeBatchSize: config.writeBatchSize, queryPageSize: config.pageSize,
    async refresh() { await refresh(1000) },
    async retest(input) { await probe(input.model) },
  })
  commits = []; cleanups = []; aggregates = []; commitNumber = 0
  return { config, memory: memory() }
}

function observation(key: string, modelId: string, observedAt = clock, kind = 'probe_success'): ProviderModelObservationInput {
  return { eventKey: key, modelId, observedAt, source: kind === 'model_retired' ? 'lifecycle' : kind === 'operational' ? 'discovery' : 'probe',
    outcome: kind === 'operational' ? 'failure' : 'success', evidence: kind === 'operational' ? { kind, reason: 'offline' } : { kind } as ProviderModelObservationInput['evidence'] }
}
function summary(observedAt: number) {
  return { schema: 'islemind.model-refresh-summary.v1' as const, status: 'success' as const, completeness: 'complete' as const,
    authority: 'access-authoritative' as const, coverage: 'exact-scope' as const, pagination: 'exhausted' as const,
    truncation: 'none' as const, source: 'compatible' as const, observedAt }
}
async function seed(input: Input) {
  assert(Number.isInteger(input.rows) && input.rows >= 0 && input.rows <= 20000, 'Bounded fixture required')
  await repo.clear()
  const before = memory()
  const start = performance.now()
  const id = ++counter
  let maxNormalizedBytes = 0
  for (let scopeIndex = 0; scopeIndex < 4; scopeIndex++) {
    const scope = await repo.ensureScope(identity(scopeIndex))
    const operation = await repo.beginOperation(scope.scopeId)
    let rows: ProviderModelObservationInput[] = []
    for (let index = scopeIndex; index < input.rows; index += 4) {
      const model = index === 0 ? 'retired' : `model-${String(index % (input.models ?? 1000)).padStart(5, '0')}`
      const key = `seed-${id}-${index}`
      const pad = (value: string) => input.payload === 'maximum' ? value.padEnd(512, '界') : value
      const row = observation(pad(key), pad(model), clock - (input.ageDays ? (index % (input.ageDays + 1)) * 86400000 : index % 10 * 3600000),
        index === 0 ? 'model_retired' : index % 5 === 0 ? 'operational' : 'probe_success')
      maxNormalizedBytes = Math.max(maxNormalizedBytes, new TextEncoder().encode(JSON.stringify(row)).byteLength)
      rows.push(row)
      if (rows.length === config.writeBatchSize) { await repo.commit(operation, rows); rows = [] }
    }
    if (rows.length) await repo.commit(operation, rows)
  }
  return { elapsedMs: performance.now() - start, memoryBefore: before, memoryAfter: memory(), storage: await storage(), spec: input, maxNormalizedBytes }
}
async function storage() {
  const db = await provider.get()
  const directory = new File(Paths.document, 'SQLite', config.database)
  const size = (suffix: string) => { const file = suffix ? new File(directory.uri + suffix) : directory; return file.exists ? file.size : 0 }
  return { database: config.database, dbBytes: size(''), walBytes: size('-wal'), shmBytes: size('-shm'),
    pageCount: await db.getFirst('PRAGMA page_count'), pageSize: await db.getFirst('PRAGMA page_size'),
    freePages: await db.getFirst('PRAGMA freelist_count'),
    journalMode: await db.getFirst('PRAGMA journal_mode'), synchronous: await db.getFirst('PRAGMA synchronous'),
    foreignKeys: await db.getFirst('PRAGMA foreign_keys'), autoCheckpoint: await db.getFirst('PRAGMA wal_autocheckpoint'),
    history: await db.getFirst('SELECT COUNT(*) AS count FROM provider_model_observations'),
    current: await db.getFirst('SELECT COUNT(*) AS count FROM provider_model_current'),
    maxPayload: await db.getFirst('SELECT MAX(length(CAST(detailsJson AS BLOB))) AS detailsBytes, MAX(length(CAST(eventKey AS BLOB))+COALESCE(length(CAST(modelId AS BLOB)),0)+length(CAST(detailsJson AS BLOB))) AS variableColumnBytes FROM provider_model_observations') }
}
async function integrity() {
  const db = await provider.get()
  const result = { integrity: await db.getAll('PRAGMA integrity_check'), foreignKeyViolations: await db.getAll('PRAGMA foreign_key_check') }
  assert(JSON.stringify(result.integrity) === '[{"integrity_check":"ok"}]', 'SQLite integrity failed')
  assert(result.foreignKeyViolations.length === 0, 'Foreign key violation')
  return result
}
async function queries(input: Input) {
  const rows = input.rows
  const detail: number[] = [], filtered: number[] = [], first: number[] = []
  const before = memory()
  aggregates = []; aggregateCapture = true
  try {
    for (let index = 0; index < input.repeats; index++) {
      let start = performance.now()
      const one = await runtime.port.queryHistory({ filter: {}, limit: config.pageSize })
      first.push(performance.now() - start)
      assert(one.counts.total === rows && one.items.length === Math.min(rows, config.pageSize), 'First page count mismatch')
      start = performance.now()
      await Promise.all([runtime.port.queryHistory({ filter: {}, limit: config.pageSize }),
        runtime.port.listCurrentModels({ limit: config.pageSize }),
        runtime.port.queryHistory({ filter: { outcome: 'failure' }, limit: 1 })])
      detail.push(performance.now() - start)
      const filter = { providerId: 'stage9-provider-0', credentialSource: { kind: 'group' as const, groupId: 'default' },
        source: 'probe' as const, from: Math.max(0, clock - 86400000), to: clock + 1 }
      start = performance.now()
      const page = await runtime.port.queryHistory({ filter, limit: config.pageSize })
      filtered.push(performance.now() - start)
      assert(page.items.every(row => row.providerId === filter.providerId && row.credentialSource.kind === 'group' && row.source === 'probe'), 'SQL filter mismatch')
      const specific = await runtime.port.queryHistory({ filter: { modelId: 'model-00002' }, limit: config.pageSize })
      assert(specific.items.every(row => row.modelId === 'model-00002'), 'Model filter mismatch')
    }
  } finally { aggregateCapture = false }
  return { first, detail, filtered, aggregates, memoryBefore: before, memoryAfter: memory(), config }
}
async function pagination() {
  const first = await repo.queryHistory({ filter: {}, limit: config.pageSize })
  const ids = new Set(first.items.map(row => row.id))
  let page = first
  while (page.nextCursor) {
    page = await repo.queryHistory({ filter: {}, limit: config.pageSize, cursor: page.nextCursor })
    for (const item of page.items) { assert(!ids.has(item.id), 'Cursor duplicated a record'); ids.add(item.id) }
  }
  assert(ids.size === first.counts.total, 'Cursor omitted records')
  return { count: ids.size, highWaterId: first.highWaterId, complete: true }
}
async function refresh(count: number, includeRetired = false) {
  const ids = Array.from({ length: count }, (_, index) => includeRetired && index === 0 ? 'retired' : `refresh-model-${index}`)
  return runtime.observeDiscovery(identity(), async operation => {
    if (pause) { pause.operation = operation; save(checkpointFile, { ...pause, config, clock }) }
    return { ...summary(clock), schema: 'islemind.model-discovery-result.v1', providerId: identity().providerId,
      models: [], advertisedModelIds: ids, valid: true, scope: identity(), operation }
  })
}
async function probe(model: string) {
  return runtime.observeProbe({ ...identity(), model }, async () => ({ ok: true, modelAccess: 'available', durationMs: 0,
    evidence: { classification: 'success' }, httpStatus: 200 } as any))
}
function frameSample() {
  const frames: number[] = []
  const heaps: Input[] = []
  let last = performance.now(), memoryAt = last, stopped = false
  function frame(at: number) {
    if (stopped) return
    frames.push(at - last); last = at
    if (at - memoryAt >= 250) { heaps.push({ at, ...memory() }); memoryAt = at }
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  return () => { stopped = true; return { frameIntervalsMs: frames, heapSamples: heaps } }
}
async function measureRefresh(input: Input) {
  const before = await storage()
  commits = []; cleanups = []; commitNumber = 0
  const stop = frameSample(), beforeHeap = memory()
  const start = performance.now()
  await refresh(input.models)
  const elapsedMs = performance.now() - start
  const sampled = stop()
  const after = await storage()
  return { elapsedMs, commits, cleanups, before, after, memoryBefore: beforeHeap, memoryAfter: memory(), ...sampled }
}
async function cleanup() {
  const samples: number[] = []
  const before = await storage()
  let total = 0, result
  const stop = frameSample(), start = performance.now()
  do {
    const at = performance.now()
    result = await repo.cleanup({ before: clock - config.historyAgeMs, maxRecords: config.maxHistoryRecords, batchSize: config.cleanupBatchSize })
    samples.push(performance.now() - at)
    assert(result.removed <= config.cleanupBatchSize, 'Cleanup exceeded its bounded batch')
    total += result.removed
  } while (result.hasMore)
  const elapsedMs = performance.now() - start
  const sampled = stop()
  const scope = await repo.ensureScope(identity())
  assert((await repo.getCurrent(scope.scopeId, 'retired'))?.availability === 'retired', 'Cleanup lost current retirement proof')
  const after = await storage()
  assert((after.history as any).count <= config.maxHistoryRecords, 'History still exceeds count budget')
  const expired = await (await provider.get()).getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM provider_model_observations WHERE observedAt < ?', [clock - config.historyAgeMs])
  assert(expired?.count === 0, 'Age cleanup incomplete')
  return { elapsedMs, samples, total, before, after, ...sampled, integrity: await integrity() }
}
async function paused() {
  const value = pause!
  pause = undefined
  save(statusFile, { state: 'paused', kind: value.kind, runId: native.runId, at: Date.now(),
    ...(value.kind === 'background' ? { lifecycle } : {}) })
  if (value.kind !== 'background') await new Promise(() => undefined)
  else {
    const deadline = Date.now() + 90000
    while (!releaseFile.exists || (await releaseFile.text()) !== native.runId) {
      assert(Date.now() < deadline, 'Background rendezvous timed out')
      await sleep(200)
    }
  }
}
async function arm(input: Input) {
  await repo.clear()
  const scope = await repo.ensureScope(identity())
  await repo.commit(await repo.beginOperation(scope.scopeId), [observation('prior-retired', 'retired', clock - 60000, 'model_retired'),
    observation('prior-old-only', 'old-only', clock - 60000)], summary(clock - 60000))
  commitNumber = 0
  pause = { kind: input.kind, scope, firstBatch: config.writeBatchSize, targetModels: input.models ?? 200, oldSuccessAt: clock - 60000 }
  await refresh(pause.targetModels, true)
  return { storage: await storage(), lifecycle, integrity: await integrity() }
}
async function recover(input: Input) {
  const saved = JSON.parse(await checkpointFile.text())
  await configure(saved.config)
  clock = saved.clock
  const scope = await repo.getScope(saved.scope.scopeId)
  const firstUncommitted = await repo.getCurrent(saved.scope.scopeId, `refresh-model-${saved.firstBatch}`)
  const old = await repo.getCurrent(saved.scope.scopeId, 'old-only')
  const retired = await repo.getCurrent(saved.scope.scopeId, 'retired')
  const before = await storage()
  assert(scope?.lastSuccessfulRefreshAt === saved.oldSuccessAt, 'Interrupted refresh reported a false completed success')
  assert(firstUncommitted === undefined, 'Uncommitted transaction survived process death')
  assert(old?.availability === 'available' && retired?.availability === 'retired', 'Interrupted refresh destroyed trusted proof')
  assert((before.history as any).count === 2 + saved.firstBatch, 'Wrong committed-prefix length')
  const newer = await repo.beginOperation(saved.scope.scopeId)
  assert(newer.orderToken > saved.operation.orderToken, 'Order token regressed after restart')
  const checked = await integrity()
  if (input.complete !== false) {
    clock += 1
    await refresh(saved.targetModels, true)
    assert((await repo.getCurrent(saved.scope.scopeId, 'old-only'))?.availability === 'unavailable', 'Complete authoritative absence not applied')
    assert((await repo.getCurrent(saved.scope.scopeId, 'retired'))?.availability === 'retired', 'Discovery overrode explicit retirement')
    assert((await repo.getScope(saved.scope.scopeId))?.lastSuccessfulRefreshAt === clock, 'Successful recovery not recorded')
  }
  return { interruption: saved.kind, before, after: await storage(), integrity: checked, orderAdvanced: true,
    trustedEvidencePreserved: true, falseSuccessPrevented: true, completed: input.complete !== false }
}
async function show(input: Input) {
  const { useSettingsStore } = require('../src/store/settingsStore') as typeof import('../src/store/settingsStore')
  useSettingsStore.setState({ providers: [0, 1].map(index => ({ id: `stage9-provider-${index}`, name: `Fixture ${index}`,
    type: 'custom' as const, enabled: true, models: [], baseUrl: 'https://invalid.invalid',
    credentialGroups: [{ id: 'default', name: 'Fixture group', enabled: true }] } as any)) })
  const start = performance.now()
  pageStarted = start
  pageTrace = []
  const rendered = new Promise<Input>((resolve, reject) => {
    const timeout = setTimeout(() => { pageCommitted = undefined; reject(new Error('Isolated model evidence inspector did not commit its page')) }, 15000)
    pageCommitted = value => { clearTimeout(timeout); resolve(value) }
  })
  const availability: ProviderModelAvailabilityPort = { ...runtime.port,
    queryHistory: input => pageMeasure(input.filter.outcome === 'failure' ? 'latest-failure' : 'history', () => runtime.port.queryHistory(input)),
    listCurrentModels: input => pageMeasure('current', () => runtime.port.listCurrentModels(input)),
  }
  ui?.({ key: ++counter, availability, pageSize: input.pageSize ?? config.pageSize, initialProviderId: input.providerId ?? '' })
  const result = await rendered
  const elapsedMs = performance.now() - start
  const phases = pageTrace; pageTrace = undefined
  assert(!result.failed && result.count > 0, 'Rendered model evidence fixture was empty or failed')
  return { elapsedMs, ...result, phases, memory: memory() }
}

async function payloadBoundary() {
  const previous = config
  await configure({ database: 'stage9-byte-boundary.db', writeBatchSize: 8, maxObservationPayloadBytes: 1024 })
  await repo.clear()
  const scope = await repo.ensureScope(identity())
  let rejected = false
  try { await repo.commit(await repo.beginOperation(scope.scopeId), [observation('valid', 'm'), observation('界'.repeat(512), 'm')]) }
  catch (error) { rejected = String(error).includes('byte budget') }
  assert(rejected, 'Oversized UTF-8 observation was accepted')
  assert((await repo.queryHistory({ filter: {}, limit: 1 })).counts.total === 0, 'Oversized batch was partially written')
  await configure(previous)
  return { rejected: true, atomic: true, bytesNotCharacters: true }
}

async function prepareStartup() {
  const { initializeSettingsStorePersistence } = require('../src/bootstrap/settingsStorePersistence')
  const { useSettingsStore } = require('../src/store/settingsStore')
  const { flushPersistedSettings, loadPersistedSettings } = require('../src/presentation/features/settings/settingsStorePersistenceCommand')
  initializeSettingsStorePersistence()
  await useSettingsStore.getState().load()
  // This is the isolated fixture's own ordinary preference, not a changed default
  // or a production network/security bypass. The APK still has no INTERNET grant.
  useSettingsStore.getState().updateSettings({ autoUpdateCheckEnabled: false })
  await useSettingsStore.getState().rememberPreferredModel('stage9-provider-0', 'fixture-preferred-model')
  await flushPersistedSettings()
  const stored = await loadPersistedSettings()
  assert(stored?.autoUpdateCheckEnabled === false, 'Offline startup fixture setting did not persist')
  return { autoUpdateCheckEnabled: false, lastPreferredModel: stored.lastPreferredModel }
}

let historyCommandActive = false
async function runHistoryFixture(action: 'seed' | 'inspect' | 'remove', input: Input) {
  const { runId, processStartUptimeMs } = native
  const mode = action === 'inspect' ? 'app' : 'bench'
  const generation = foregroundGeneration, root = startupRoot, bench = ui
  assert(typeof runId === 'string' && runId.trim() && runId !== 'manual' && Number.isSafeInteger(processStartUptimeMs)
    && processStartUptimeMs >= 0 && !usageCommandActive && !interruptStream, 'History requires a unique idle launch')
  const startup = action === 'inspect' ? requireForegroundStartup('History') : undefined
  function assertForeground() {
    assert(native.packageName === 'com.islemind.stage9' && native.mode === mode && !__DEV__ && global.HermesInternal
      && runId === native.runId && processStartUptimeMs === native.processStartUptimeMs && AppState.currentState === 'active'
      && generation === foregroundGeneration && (startup ? root === startupRoot && startup === rootBootstrap()?.reference : bench && bench === ui),
    'History requires the same foreground offline ' + mode)
  }
  assertForeground()
  if (startup) assert(root?.history, 'Startup did not hydrate a history fixture')
  historyCommandActive = true
  try {
    const { historyFixtureCommand } = require('./native-history-fixture') as typeof import('./native-history-fixture')
    const { conversationPersistence } = require('../src/bootstrap/conversationPersistence') as typeof import('../src/bootstrap/conversationPersistence')
    const { conversationStorePersistence } = require('../src/bootstrap/conversationStorePersistence') as typeof import('../src/bootstrap/conversationStorePersistence')
    const receipt = await historyFixtureCommand(conversationPersistence, conversationStorePersistence, action, input, root?.history, assertForeground)
    assertForeground()
    if (startup) requireActiveHistory(receipt, 'History')
    return { ...receipt, runId, processStartUptimeMs, startupReference: startup }
  } finally { historyCommandActive = false }
}

// Count completed inspection commands in this launch, not fixture writes or UI preflights.
let inspectionSequence = 0
async function command(name: string, input: Input) {
  assert(!warmStart, 'A warm start measurement is already active')
  assert(!historyCommandActive, 'A history command is already active')
  assert(!interruptStream, 'A stream measurement is already active')
  if (name === 'history-fixture-seed') return runHistoryFixture('seed', input)
  if (name === 'history-fixture-inspect') {
    return { ...await runHistoryFixture('inspect', input), inspectionSequence: ++inspectionSequence }
  }
  if (name === 'history-fixture-remove') return runHistoryFixture('remove', input)
  if (name === 'stream-ui-observe') return collectStreamUi(input)
  if (name === 'stream-history-observe') return collectStreamUi(input, true)
  if (name === 'warm-start-arm') return armWarmStart(input)
  if (name === 'usage-fixture-seed') return runUsageFixture('seed', input)
  if (name === 'usage-fixture-inspect') {
    return { ...await runUsageFixture('inspect', input), inspectionSequence: ++inspectionSequence }
  }
  if (name === 'usage-fixture-remove') return runUsageFixture('remove', input)
  if (name === 'usage-ui-observe') return collectUsageUi(input)
  if (name.startsWith('references-')) return require('./native-connection-references-evidence').nativeConnectionReferencesEvidence(name, input)
  if (name.startsWith('scene-')) return require('./native-scene-plans-evidence').nativeScenePlansEvidence(name, input)
  if (name.startsWith('tool-discovery-')) return require('./native-tool-discovery-evidence').nativeToolDiscoveryEvidence(name, input)
  if (name.startsWith('lifecycle-')) {
    const evidence = require('./native-lifecycle-evidence') as typeof import('./native-lifecycle-evidence')
    if (name === 'lifecycle-schedule-before-background') {
      const probe = await evidence.armBackgroundSchedule()
      readScheduleOnReturn = probe.readBoundary
      return probe.armed
    }
    if (name !== 'lifecycle-inspect') return evidence.nativeLifecycleEvidence(name, input)
    // A replacement root can share the original PID and launch clock.
    const startup = requireForegroundStartup('Lifecycle'), root = startupRoot, generation = foregroundGeneration
    const result = await evidence.nativeLifecycleEvidence(name, input)
    const boundary = await scheduleReturn
    assert(root === startupRoot && generation === foregroundGeneration && startup === requireForegroundStartup('Lifecycle'),
      'Lifecycle inspection was interrupted')
    return { ...result, lifecycle, scheduleReturn: boundary, restartScheduleBoundary }
  }
  if (name === 'cold-admission-profile') return require('./native-embedding-evidence').collectNativeColdAdmissionProfile(input)
  switch (name) {
    case 'configure': return configure(input)
    case 'seed': return seed(input)
    case 'queries': return queries(input)
    case 'qualification-rows': {
      assert(/^stage9-qualification-[a-f0-9]{32}\.db$/.test(config.database), 'Only qualification probe rows may be inspected')
      const db = await provider.get()
      return db.getAll('SELECT eventKey, modelId, observedAt, source, outcome, detailsJson FROM provider_model_observations ORDER BY eventKey')
    }
    case 'pagination': return pagination()
    case 'storage': return { storage: await storage(), integrity: await integrity(), memory: memory(), lifecycle }
    case 'refresh': return measureRefresh(input)
    case 'cleanup': return cleanup()
    case 'show': return show(input)
    case 'hide': ui?.(undefined); await sleep(300); return memory()
    case 'frames-start': await native.startFrames(); return { memory: memory() }
    case 'frames-stop': return { native: await native.stopFrames(), memory: memory() }
    case 'arm': return arm(input)
    case 'recover': return recover(input)
    case 'probe': await probe(input.model); return { storage: await storage() }
    case 'payload-boundary': return payloadBoundary()
    case 'prepare-startup': return prepareStartup()
    default: throw new Error(`Unknown offline qualification command: ${name}`)
  }
}
async function replyToCommand({ id, name, args, measurement }: Input) {
  // Keep the cold receipt available for a following Usage batch in this launch.
  const file = measurement === true ? measurementFile : resultFile
  try { save(file, { id, name, value: await command(name, args ?? {}) }) }
  catch (error) { save(file, { id, name, error: String(error), stack: error instanceof Error ? error.stack : undefined }) }
}
async function loop() {
  let previous = ''
  save(statusFile, { state: 'ready', runId: native.runId, mode: native.mode, processStartUptimeMs: native.processStartUptimeMs,
    package: native.packageName, hermes: Boolean(global.HermesInternal), dev: __DEV__, memory: memory() })
  while (true) {
    if (commandFile.exists) {
      let input: Input | undefined
      try { input = JSON.parse(await commandFile.text()) } catch { /* Atomic host rename normally prevents partial input. */ }
      if (input && input.id !== previous && input.runId === native.runId) {
        previous = input.id
        await replyToCommand(input)
      }
    }
    await sleep(150)
  }
}

function TestRoot() {
  const [screen, setScreen] = useState<Input>()
  useEffect(() => { ui = setScreen; void loop(); return () => { ui = undefined; interruptStream?.() } }, [])
  const { SafeAreaProvider } = require('react-native-safe-area-context')
  const { GestureHandlerRootView } = require('react-native-gesture-handler')
  const { IsleDialogProvider } = require('../src/components/ui/isle')
  const { NativeModelEvidenceScreen } = require('./NativeModelEvidenceScreen')
  const StreamScreen = screen?.stream && require('./NativeStreamEvidenceScreen').NativeStreamEvidenceScreen
  return <GestureHandlerRootView style={{ flex: 1 }}><SafeAreaProvider><IsleDialogProvider>
    <View style={{ flex: 1, backgroundColor: '#f8fafc', paddingTop: 32 }}>
      <Text style={{ color: '#111827', padding: 12 }}>IsleMind Stage 9 · isolated · offline fixtures</Text>
      {screen?.stream ? <StreamScreen key={screen.stream.commandId} surface={screen.stream} />
        : screen ? <NativeModelEvidenceScreen key={screen.key} {...screen} />
        : <Text style={{ color: '#111827', padding: 12 }}>Controlled native qualification. No provider traffic.</Text>}
    </View>
  </IsleDialogProvider></SafeAreaProvider></GestureHandlerRootView>
}
function Root() {
  useEffect(() => { if (native.mode === 'app') void loop() }, [])
  if (native.mode === 'app') {
    const { ExpoRoot } = require('expo-router')
    // @ts-expect-error Metro's require.context is intentionally not Node's require.
    const context = require.context('../app')
    return <ExpoRoot context={context} />
  }
  return <TestRoot />
}
// Only the first offline restart probe waits for SQLite. Ordinary launches and
// performance measurements mount Root directly without a preflight read.
function RestartScheduleRoot() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let mounted = true
    const evidence = require('./native-lifecycle-evidence') as typeof import('./native-lifecycle-evidence')
    void evidence.readRestartScheduleBoundary(native.restartScheduleLaunchId).then(snapshot => {
      if (!mounted || startupReceiptWritten) return
      restartScheduleBoundary = { launch: lifecycle[0], ...snapshot }
      setReady(true)
    }, error => { if (mounted) failStartup(String(error)) })
    return () => { mounted = false }
  }, [])
  return ready ? <Root /> : null
}
require('../src/i18n').initI18n('en')
registerRootComponent(native.restartScheduleLaunchId ? RestartScheduleRoot : Root)

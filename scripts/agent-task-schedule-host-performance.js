const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { summarize } = require('./provider-performance-baseline')

const SCHEMA = 'islemind.agent-task-schedule-host-performance.v10'
const REPORT_PREFIX = 'ISLEMIND_SCHEDULE_HOST_SAMPLE '
const repeats = ['once', 'daily', 'weekly']
const root = path.resolve(__dirname, '..')
const inputFiles = ['package.json', 'bun.lock', 'scripts/agent-task-schedule-host-performance.js',
  'scripts/provider-performance-baseline.js', 'scripts/offline-provider-test-guard.js',
  'src/bootstrap/agentTaskScheduleRunPort.integration.test.ts', 'src/bootstrap/agentTaskRuntime.ts',
  'src/bootstrap/conversationModelOperationRuntime.ts', 'src/core/plainDataSnapshot.ts',
  'src/modules/integrations/modelOperationCatalog.ts',
  'src/bootstrap/agentTaskScheduleRunPort.ts', 'src/modules/tasks/application/agentTaskScheduler.ts',
  'src/modules/tasks/application/agentTaskScheduleCalendar.ts',
  'src/modules/tasks/adapters/sqliteAgentTaskExecutionPlanRepository.ts',
  'src/modules/tasks/adapters/sqliteAgentTaskScheduleSchema.ts',
  'src/modules/tasks/adapters/sqliteAgentTaskScheduleStore.ts', 'src/modules/assistant-runtime/runtime.ts',
  'src/core/contentDigest.ts', 'src/core/ids.ts', 'src/modules/assistant-runtime/agentDefinition.ts',
  'src/modules/knowledge/application/contextSnapshotAssembler.ts',
  'src/modules/knowledge/adapters/sqliteContextSnapshotRepository.ts', 'src/modules/knowledge/contracts.ts',
  'src/modules/assistant-runtime/adapters/sqliteAgentDefinitionRepository.ts',
  'src/modules/assistant-runtime/adapters/sqliteAssistantRunStore.ts',
  'src/modules/conversations/adapters/sqliteConversationRepository.ts',
  'src/modules/conversations/domain/conversationAnswerVersions.ts',
  'src/modules/conversations/application/conversationScenePlan.ts',
  'src/modules/conversations/domain/conversationScenePlan.ts',
  'src/platform/storage/expoSqliteDatabase.ts']

function collectScenarios(output) {
  const scenarios = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith(REPORT_PREFIX))
    .map(line => JSON.parse(line.slice(REPORT_PREFIX.length)))
  if (scenarios.length !== repeats.length || new Set(scenarios.map(value => value.repeat)).size !== repeats.length
    || repeats.some(repeat => !scenarios.some(value => value.repeat === repeat))) throw new Error('Missing or duplicate schedule host scenarios')
  for (const scenario of scenarios) {
    if (scenario.schema !== SCHEMA || scenario.scope !== 'host-synthetic-not-android' || scenario.nativeQualified !== false
      || scenario.samples !== 30 || scenario.warmups !== 5 || scenario.retainedTerminalClaims !== 1000
      || scenario.priorRevisionClaims !== 500 || scenario.latestOrder !== 'plan-revision'
      || scenario.definitionSource !== 'sqlite' || scenario.definitionBinding !== 'revision-and-digest' || scenario.admissionDefinitionReads !== 2
      || scenario.bindingRecheck !== 'dispatch-transaction'
      || scenario.conversationSource !== 'sqlite' || scenario.conversationMessages !== 128 || scenario.conversationMessageTextLength !== 512
      || scenario.admissionConversationReads !== 1 || scenario.admissionConversationSummaryReads !== 1
      || scenario.operationPreparation !== 'session-with-empty-catalog' || scenario.operationCatalogReads !== 1
      || scenario.operationConversationMessages !== 0
      || scenario.contextPreparation !== 'assembler-with-sqlite' || scenario.admissionContextWrites !== 1
      || scenario.contextVerifiedAfterReopen !== true
      || scenario.managementSavedPlans !== 100 || scenario.managementPageSize !== 20 || scenario.managementPeerTextLength !== 1024) {
      throw new Error('Unknown schedule host measurement conditions')
    }
    for (const name of ['admission', 'settlement', 'recoveryObservation', 'interruptedReconciliation', 'planManagement']) {
      const metric = scenario.metrics?.[name], measured = summarize(metric?.latencySamplesMs)
      if (measured.count !== scenario.samples || Object.entries(measured).some(([key, value]) => metric[key] !== value)) {
        throw new Error('Schedule host statistics do not match raw samples')
      }
    }
    const { admission, settlement } = scenario.metrics
    if (settlement.latencySamplesMs.some((time, index) => time < admission.latencySamplesMs[index])) {
      throw new Error('Schedule host settlement precedes admission for the same sample')
    }
    if (!Array.isArray(scenario.memorySamples) || scenario.memorySamples.length !== scenario.samples
      || scenario.memorySamples.some(value => ['rssBefore', 'rssAfter', 'heapUsedBefore', 'heapUsedAfter']
        .some(field => !Number.isFinite(value?.[field]) || value[field] < 0))
      || scenario.maxObservedRssBytes !== Math.max(...scenario.memorySamples.flatMap(value => [value.rssBefore, value.rssAfter]))
      || scenario.maxObservedHeapUsedBytes !== Math.max(...scenario.memorySamples.flatMap(value => [value.heapUsedBefore, value.heapUsedAfter]))) {
      throw new Error('Schedule host observed memory does not match raw samples')
    }
  }
  return repeats.map(repeat => scenarios.find(value => value.repeat === repeat))
}

function fingerprints() {
  return Object.fromEntries(inputFiles.map(file => [file,
    createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex')]))
}

function runHostBenchmark() {
  require('./offline-provider-test-guard')
  const before = fingerprints()
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true })
  if (revision.error || revision.status !== 0) throw revision.error ?? new Error(revision.stderr)
  const mapper = { ...require('../package.json').jest.moduleNameMapper,
    '^animal-island-ui-rn$': require.resolve('animal-island-ui-rn'),
    '^animal-island-ui-rn/theme$': require.resolve('animal-island-ui-rn/theme') }
  const child = spawnSync(process.execPath, ['--expose-gc', '--require', './scripts/offline-provider-test-guard.js',
    './node_modules/jest/bin/jest.js', '--runInBand', '--runTestsByPath',
    'src/bootstrap/agentTaskScheduleRunPort.integration.test.ts', '--testNamePattern', 'host-only durable schedule',
    '--moduleNameMapper', JSON.stringify(mapper), '--colors=false'], {
    // This watchdog covers cold Jest/Expo startup as well as all six cohorts.
    // Each repeat still has its own 30 s Jest limit, separate from sample timings.
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 300_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, ISLEMIND_SCHEDULE_HOST_PERFORMANCE: '1', FORCE_COLOR: '0' },
  })
  if (child.error || child.status !== 0) throw child.error ?? new Error(`Schedule host benchmark failed (${child.status}):\n${child.stderr}`)
  const scenarios = collectScenarios(`${child.stdout}\n${child.stderr}`)
  if (JSON.stringify(before) !== JSON.stringify(fingerprints())) throw new Error('Schedule benchmark inputs changed during measurement')
  return { schema: SCHEMA, scope: 'host-synthetic-not-android', nativeQualified: false,
    measuredAt: new Date().toISOString(), sourceRevision: revision.stdout.trim(), inputFingerprints: before,
    environment: { platform: process.platform, arch: process.arch, osRelease: os.release(), nodeVersion: process.version,
      sqliteVersion: process.versions.sqlite, cpuModel: os.cpus()[0]?.model, cpuCount: os.cpus().length },
    conditions: { timer: 'performance.now', samples: 30, excludedWarmups: 5, retainedTerminalClaims: 1000,
      priorRevisionClaims: 500, latestOrder: 'plan-revision',
      history: '500 later deadlines on the prior revision after clock rollback; 500 results across ten other plans',
      repository: { driver: 'node:sqlite', journalMode: 'WAL', synchronous: 'FULL', fixture: 'fresh disposable database per sample' },
      definition: 'one synthetic Agent; all saved plans pin revision and digest before timing; admission includes two SQLite reads, decodes and digest verifications, the second in the dispatch transaction',
      conversation: '128 synthetic alternating messages of 512 UTF-16 code units each seeded outside timing; admission includes one full SQLite read and a metadata-only resource scope recheck in the dispatch transaction',
      preparation: 'real operation session preparation and snapshot without transcript, one synthetic empty catalog, synthetic settings and one immediate provider turn; no user data or network',
      context: 'application context assembler without retrieval, one SQLite insert before admission; the reopened run and its sole persisted context are checked outside the timers, no synthetic conversation provenance',
      admission: 'scheduler tick through the public launcher and durable Harness admission',
      settlement: 'from the same tick start through physical execution, terminal reconciliation and latest-occurrence lookup',
      recoveryObservation: 'read a previously settled occurrence after SQLite reopen',
      planManagement: { savedPlans: 100, disabledPeers: 99, peerTextCodeUnits: 1024, sources: 9, fetchedPlans: 21,
        displayedPlans: 20, latestObservations: 11,
        timing: 'separate listAll plus latest occurrences for the first displayed page, after settled recovery only; schema and recovery already warm; no UI rendering',
        population: '99 peers inserted outside all timers and after recovery memory endpoints; ten daily peers match retained history, 89 other peers mix once/daily/weekly across eight synthetic sources',
        scope: 'bounded read/decode only; no claim, start, resume, or native measurement' },
      interruptedReconciliation: 'separate fresh fixtures and warmups; Harness succeeded but claim still accepted on close; reconcile and read the result without dispatch',
      restartTiming: 'first tick and latest-occurrence lookup after SQLite reopen; reopen/coordinator creation excluded, first claim-store initialization checks included',
      recurrence: 'reopened plan revision, UTC repeat, next deadline and wakeup checked after measurement; no second period executed',
      setup: 'module load, initial migrations/history seeding and fixture cleanup excluded from initial admission/settlement; scheduling clock fixed at dueAt',
      memorySampling: 'Node/Jest process.memoryUsage before admission and after recoveryObservation on the settled path only; spies retain the initial full read and standalone writes; excludes management population and reads; endpoints, not stage memory or peaks',
      sourceIdentity: 'HEAD and listed input digests; not a complete dependency graph or whole-worktree identity',
      hostLoad: 'uncontrolled; no historical comparison, Android/Hermes/frame/thermal or native qualification' }, scenarios }
}

if (require.main === module) {
  try {
    if (process.argv.length !== 2) throw new Error('Schedule host benchmark takes no arguments and writes no report files')
    console.log(JSON.stringify(runHostBenchmark()))
  } catch (error) { console.error(error); process.exitCode = 1 }
}

module.exports = { SCHEMA, REPORT_PREFIX, collectScenarios, runHostBenchmark }

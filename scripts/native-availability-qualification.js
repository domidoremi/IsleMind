const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')

const PRODUCTION_PACKAGE = 'com.islemind.app'
const C4_ACCEPTANCE = Object.freeze({
  detailSqlP95Ms: 250, filteredSqlP95Ms: 100, aggregateP95Ms: 50,
  uiFirstPageP95Ms: 500, writeBatchP95Ms: 250, cleanupBatchP95Ms: 50,
  startupPopulatedMedianIncreaseMs: 100, additionalUsedJsHeapBytes: 16 * 1024 * 1024,
  scrollingFrameP95Ms: 33.34, scrollingFramesOver50MsFraction: .05,
  historyBoundMustHold: true, integrityAndRecoveryMustPass: true,
})

function assertC4Preservation(before, after) {
  const hash = value => createHash('sha256').update(value).digest('hex')
  const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  for (const snapshot of [before, after]) {
    assert(snapshot && snapshot.identity, 'Missing original installation identity')
    for (const field of ['userId', 'codePath', 'dataDir']) {
      assert(typeof snapshot.identity[field] === 'string' && snapshot.identity[field].trim(), `Missing original ${field}`)
    }
    assert(Array.isArray(snapshot.apks) && snapshot.apks.length > 0, 'Missing original APK hashes')
    for (const apk of snapshot.apks) {
      assert(typeof apk.path === 'string' && apk.path.trim() && sha256(apk.sha256), 'Invalid original APK hash')
    }
    assert(Array.isArray(snapshot.files) && snapshot.files.some(file => file.area === 'credential' && file.category === 'database'),
      'No original database was hashed; unreadable data is not an empty preservation snapshot')
    const paths = new Set()
    for (const file of snapshot.files) {
      assert(['credential', 'device', 'external'].includes(file.area) && sha256(file.pathSha256) && sha256(file.sha256),
        'Invalid original private-file hash')
      const key = `${file.area}/${file.pathSha256}`
      assert(!paths.has(key), 'Duplicate original private-file identity')
      paths.add(key)
    }
    assert.equal(snapshot.manifestSha256, hash(JSON.stringify(snapshot.files)), 'Private-file manifest hash mismatch')
    assert(typeof snapshot.dataDirectoryStat === 'string' && snapshot.dataDirectoryStat.trim(), 'Missing original data-directory identity')
  }
  assert.deepEqual(after.identity, before.identity, 'Original installation identity changed')
  assert.deepEqual(after.apks, before.apks, 'Original APK changed')
  assert.equal(after.dataDirectoryStat, before.dataDirectoryStat, 'Original data-directory identity changed')
  assert.deepEqual(after.files, before.files, 'Original private-file hashes changed')
  return true
}

function qualificationProfile(network = false) {
  return {
    name: network ? 'network' : 'offline',
    package: network ? 'com.islemind.stage9.network' : 'com.islemind.stage9',
    scheme: network ? 'islemind-stage9-network' : 'islemind-stage9',
    internet: network,
    buildType: 'qualification',
  }
}

function qualificationInputFingerprint(stage) {
  const fs = require('node:fs'), path = require('node:path')
  const hash = createHash('sha256')
  function visit(relative) {
    const directory = path.join(stage, relative)
    for (const name of fs.readdirSync(directory).sort()) {
      const key = path.posix.join(relative, name)
      if (key === 'stage9-build.json') continue
      const file = path.join(directory, name), stat = fs.lstatSync(file)
      if (stat.isDirectory()) visit(key)
      else {
        assert(stat.isFile(), 'Expected regular qualification source: ' + key)
        const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
        hash.update(JSON.stringify([key, digest]) + '\n')
      }
    }
  }
  visit('')
  return hash.digest('hex')
}

function instrumentQualificationStartupActivity(source) {
  const activity = 'class MainActivity : ReactActivity() {'
  const create = 'super.onCreate(null)'
  assert.equal(source.split(activity).length, 2, 'Qualification activity anchor changed')
  assert.equal(source.split(create).length, 2, 'Qualification activity creation anchor changed')
  assert(!source.includes('Stage9Environment') && !/\bfun\s+on(?:Pause|Resume)\s*\(/.test(source),
    'Qualification requires an uninstrumented activity without an existing pause handler or resume handler')
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  // React may not have registered any AppState listeners when Android pauses.
  // Remember interruptions for the process lifetime, including activity recreation.
  return source.replace(activity, [activity,
    '  override fun onResume() {',
    '    Stage9WarmStart.resume(window)',
    '    super.onResume()',
    '  }', '',
    '  override fun onPause() {',
    '    Stage9WarmStart.pause(window)',
    '    Stage9Environment.startupInterrupted = true',
    '    Stage9StartupPss.stop()',
    '    super.onPause()',
    '  }', '',
  ].join(newline)).replace(create, [
    'if (Stage9Environment.startedAt >= 0L) {',
    '      Stage9Environment.activityRecreated = true',
    '      Stage9WarmStart.stop()',
    '      Stage9Environment.startupInterrupted = true',
    '      Stage9StartupPss.stop()',
    '    }',
    '    Stage9Environment.startedAt = android.os.SystemClock.uptimeMillis()',
    '    Stage9Environment.mode = intent.getStringExtra("stage9Mode") ?: "bench"',
    '    Stage9Environment.runId = intent.getStringExtra("stage9RunId") ?: "manual"',
    '    Stage9Environment.restartScheduleLaunchId = intent.getStringExtra("stage9RestartScheduleLaunchId").orEmpty()',
    '    if (!Stage9Environment.startupInterrupted && packageName == "com.islemind.stage9" &&',
    '        Stage9Environment.mode == "app" && intent.getStringExtra("stage9StartupPss") == "1") {',
    '      Stage9Environment.startupPssRequested = true',
    '      window?.let { Stage9StartupPss.start(it) }',
    '    }',
    '    super.onCreate(null)',
  ].join(newline))
}

// Install in the disposable offline source before bootstrap. A replay can
// fail in preparation and never create an observable Harness journal entry.
function instrumentQualificationAdmittedStarts(source) {
  const runtime = 'export const agentTaskRuntime = {'
  assert.equal(source.split(runtime).length, 2, 'Qualification Agent runtime anchor changed')
  // Preparation helpers also receive scheduling options. Count only public start calls.
  const starts = source.match(/^  async start\(input: [^\r\n]+, scheduled\?: AgentTaskScheduledStartOptions\) \{$/gm)
  assert.equal(starts?.length, 1, 'Qualification Agent start anchor changed')
  const [start] = starts
  assert(source.indexOf(start) > source.indexOf(runtime), 'Expected Agent start inside the runtime')
  assert(!source.includes('stage9AdmittedStarts'), 'Expected an uninstrumented Agent runtime')
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  return source.replace(runtime, ['let stage9AdmittedStarts = 0',
    'export const readStage9AdmittedStarts = () => stage9AdmittedStarts',
    'const stage9MissingStarts: { agentId: string; at: number; appState: string | null; background: boolean;',
    '  matchesTask: boolean; runId?: string; agentRevision?: number; agentDefinitionDigest?: string; analysisOnly?: boolean }[] = []',
    'export const readStage9MissingStarts = () => [...stage9MissingStarts]', runtime].join(newline))
    .replace(start, [start, "    if (input.agentId.startsWith('local-qualification-admitted-agent-')) stage9AdmittedStarts++",
      "    const stage9Source = input.agentId.startsWith('local-qualification-source-agent-')",
      '    if (stage9Source || /^local-qualification-(?:background-|restart-)?missing-/.test(input.agentId)) stage9MissingStarts.push({',
      '      agentId: input.agentId, at: Date.now(), runId: scheduled?.runId,',
      '      ...(stage9Source && { agentDefinitionDigest: scheduled?.agentDefinitionDigest }),',
      // Only emit a verdict for the fixed offline task, never the received conversation or text.
      "      matchesTask: input.conversationId === input.agentId.replace(stage9Source ? '-agent-' : '-missing-', '-absent-chat-')",
      "        && input.text === 'Offline schedule qualification',",
      "      appState: require('react-native').AppState.currentState, background: !!input.background,",
      '      agentRevision: scheduled?.agentRevision, analysisOnly: scheduled?.analysisOnly })'].join(newline))
}

function instrumentQualificationStartupBootstrap(source) {
  const anchor = "        void safeBootstrap(st('bootstrap.stagedApkCleanup'), async () => {"
  const initial = '  const [state, setState] = useState(() => ({'
  const recovered = '        await recoverStartupRuntimeState()'
  const ready = '          ready: true,'
  assert.equal(source.split(anchor).length, 2, 'Qualification bootstrap anchor changed')
  assert(!source.includes('__stage9BootstrapReady'), 'Qualification bootstrap must start from uninstrumented source')
  for (const part of [initial, recovered, ready]) assert.equal(source.split(part).length, 2, 'Qualification bootstrap state changed')
  // The layout effect can run before or after the diagnostic callback. Pass
  // both the same per-attempt identity, never a timestamp or process-global ID.
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const callback = '        ;(globalThis as any).__stage9BootstrapReady?.(stage9Bootstrap, useChatStore.getState())'
  return source.replace(initial, initial + newline + '    stage9Bootstrap: undefined as { initialErrors: number } | undefined,')
    .replace(recovered, recovered + newline + '        const stage9Bootstrap = { initialErrors }')
    .replace(ready, ready + newline + '          stage9Bootstrap,')
    .replace(anchor, [callback, anchor].join(newline))
}

// The production hook deliberately unblocks navigation on a font error. Expose
// the outcome from that same useFonts call only in the disposable Android copy.
function instrumentQualificationStartupFonts(source) {
  const signature = 'export function useAppFontsReady(): boolean {'
  const readiness = 'return loaded || Boolean(error)'
  assert.equal(source.split(signature).length, 2, 'Qualification font hook signature changed')
  assert.equal(source.split(readiness).length, 2, 'Qualification font readiness anchor changed')
  return source.replace(signature, 'export function useAppFontsReady() {').replace(readiness,
    'return { fontsReady: loaded || Boolean(error), fontsLoaded: loaded === true && !error }')
}

function instrumentQualificationStartupRoot(source) {
  const anchor = '  const appReady = boot.ready && fontsReady'
  const fonts = '  const fontsReady = useAppFontsReady()'
  assert.equal(source.split(anchor).length, 2, 'Qualification root readiness anchor changed')
  assert(!source.includes('__stage9AppReady'), 'Qualification root must start from uninstrumented source')
  assert.equal(source.split(fonts).length, 2, 'Qualification root font anchor changed')
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  return source.replace(fonts, '  const { fontsReady, fontsLoaded } = useAppFontsReady()').replace(anchor, [anchor,
    '  useLayoutEffect(() => {',
    '    if (!appReady) return',
    '    return (globalThis as any).__stage9AppReady?.({ bootstrapReady: boot.ready, fontsReady, fontsLoaded, stage9Bootstrap: boot.stage9Bootstrap })',
    '  }, [appReady, boot.ready, fontsReady, fontsLoaded, boot.stage9Bootstrap])',
  ].join(newline))
}

// A remote no-match is different from an ADB failure. Keep the remote exit
// status in the reply and reject diagnostics instead of certifying process death.
function readAndroidPids(shell, pkg) {
  const reply = shell(`pidof ${pkg} 2>&1; echo status=$?`).trim()
  if (reply === 'status=1') return []
  const match = /^([1-9]\d*(?:[ \t]+[1-9]\d*)*)[ \t]*\r*\nstatus=0$/.exec(reply)
  assert(match, 'Invalid Android pidof response')
  const pids = match[1].split(/\s+/)
  assert(pids.every(pid => Number.isSafeInteger(Number(pid))), 'Invalid Android PID')
  return pids
}

function assertQualificationForeground(shell, pkg) {
  const resumed = shell("dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity'")
    .split(/\r?\n/).map(line => line.trim()).filter(line => /^(?:topResumedActivity|mResumedActivity)\b/.test(line))
  // Multi-window Android can keep another window resumed. An explicit top
  // record (even null) takes precedence; legacy records must agree.
  const top = resumed.filter(line => line.startsWith('topResumedActivity'))
  const foreground = top.length ? top : resumed
  assert(foreground.length && foreground.every(line => {
    const component = /^\w+\s*[:=]\s*ActivityRecord\{\S+\s+u0\s+([^\s}]+)(?:\s[^}]*)?\}$/.exec(line)?.[1]
    return component === pkg + '/.MainActivity' || component === pkg + '/' + pkg + '.MainActivity'
  }), 'Isolated MainActivity is not in front')
}

function createQualificationShell(device, pkg) {
  return function shell(text) {
    if (text.startsWith('input ')) assertQualificationForeground(shell, pkg)
    return device(['shell', text]).trim()
  }
}

function assertQualificationStartupReady(value) {
  assert(value?.startupPhase === 'root-navigation-presented' && value.bootstrapReady === true
    && value.fontsReady === true && value.fontsLoaded === true,
    'Startup needs a committed fonts-ready navigation root, not bootstrap completion alone')
  assert(value.hermes === true && value.dev === false && value.initialErrors === 0,
    'Root startup must succeed on optimized Hermes')
  assert(value.startupInterrupted === false, 'Startup must be uninterrupted through presentation')
  assert(value.clock === 'android-uptime' && Number.isSafeInteger(value.pid) && value.pid > 0,
    'Missing Android startup process and clock')
  assert([value.activityElapsedMs, value.processElapsedMs, value.uptimeMs].every(Number.isSafeInteger)
    && 0 <= value.activityElapsedMs && value.activityElapsedMs <= value.processElapsedMs && value.processElapsedMs <= value.uptimeMs,
    'Inconsistent Android root-startup timing')
  assert(Number.isFinite(value.jsElapsedMs) && value.jsElapsedMs >= 0, 'Missing JS root-startup timing')
  return true
}

function assertAppStateOwner(runId, start, current) {
  assert(typeof runId === 'string' && runId.length > 0 && Number.isSafeInteger(start) && start >= 0
    && Array.isArray(current) && current.length > 0 && current.every(event => event?.runId === runId
    && event.processStartUptimeMs === start && Number.isSafeInteger(event.at)), 'AppState launch or process changed')
}

// The previous file can survive a process restart. Compare the ordered history,
// not Date.now() values: wall-clock corrections must not imply a transition.
function assertQualificationAppStateTransition(runId, previous, current, target) {
  assert(Array.isArray(previous) && previous.length > 0 && Array.isArray(current) && current.length === previous.length + 1,
    'Expected exactly one new AppState event')
  assertAppStateOwner(runId, previous[0]?.processStartUptimeMs, current)
  assert.deepEqual(current.slice(0, previous.length), previous, 'AppState history changed')
  assert.equal(previous.at(-1).state, target === 'active' ? 'background' : 'active', 'Unexpected previous AppState')
  assert.equal(current.at(-1).state, target, 'Missing target AppState')
}

function assertQualificationLifecycleLaunch(preferences, startup, previous) {
  assert.deepEqual(preferences, { autoUpdateCheckEnabled: false, lastPreferredModel: {
    schema: 'islemind.global-model-preference.v1', providerId: 'stage9-provider-0', model: 'fixture-preferred-model',
  } }, 'Missing acknowledged offline preferences')
  assert.deepEqual(startup.fixtureSettings, preferences, 'Startup changed the acknowledged offline preferences')
  if (previous) {
    assert(startup.runId !== previous.runId && startup.pid !== previous.pid
      && startup.uptimeMs - startup.processElapsedMs > previous.uptimeMs, 'Expected a new process after restart')
  }
}

function assertQualificationLifecycleRead(startup, value, cancelledAdmission) {
  // Android may reuse the launch Intent (including its runId) for a replacement process.
  assert.deepEqual(value.observedPids, [String(startup.pid)], 'App PID changed during the lifecycle read')
  assertAppStateOwner(startup.runId, startup.uptimeMs - startup.processElapsedMs, value.lifecycle)
  assert.equal(value.lifecycle.at(-1).state, 'active', 'Lifecycle read requires the foreground app')
  if (cancelledAdmission) assert.deepEqual(value.admittedSchedule, cancelledAdmission, 'Lifecycle changed the acknowledged scheduled cancellation')
}

const lifecycleConversationId = 'local-qualification-conversation'
const lifecycleProviderId = 'local-qualification-provider', lifecycleModel = 'qualification/model'
const lifecycleText = runId => runId + '\n' + 'Durable output 繁體 日本語 😀 e\u0301\n'.repeat(8)

function assertQualificationLifecycleSeed(runId, seed) {
  assert(typeof runId === 'string' && runId.trim() && runId !== 'manual', 'Missing qualification launch ID')
  assert.deepEqual(seed?.compact, {
    previousResponseId: 'qualification-response-' + runId,
    previousFragments: [{ id: 'fragment', sourceId: 'source', sourceHash: 'qualification-hash-' + runId }],
  }, 'Missing or stale continuation for this launch')
  // Compute the expected payload here, independently of the device's write acknowledgement.
  const text = lifecycleText(runId)
  const { conversation, document } = seed
  assert(conversation?.id === lifecycleConversationId && Array.isArray(conversation.messages)
    && conversation.messages.length === 1, 'Missing qualification conversation')
  const [message] = conversation.messages
  assert(message?.id === 'local-qualification-message' && message.role === 'assistant'
    && message.status === 'cancelled' && message.content === text, 'Missing or stale conversation message for this launch')
  assert(typeof document?.id === 'string' && document.id.trim() && document.title === 'Local qualification document'
    && document.body === text, 'Missing or stale document for this launch')
}

function assertQualificationLifecycleData(seed, value) {
  assert.deepEqual(value.conversation, seed.conversation, 'Acknowledged conversation changed')
  assert.deepEqual(value.document, seed.document, 'Acknowledged document changed')
  assert.deepEqual(value.compact, seed.compact, 'Acknowledged continuation changed')
  // The resolver selects one usable response. Check the stored binding too,
  // without rejecting other launches retained in the same qualification sandbox.
  assert(Array.isArray(value.compactRows), 'Missing continuation rows')
  const rows = value.compactRows.filter(row => row.responseId === seed.compact.previousResponseId)
  assert.equal(rows.length, 1, 'Expected exactly one active continuation for this launch')
  const [row] = rows
  assert(row.status === 'active' && row.conversationId === seed.conversation.id && row.sessionId === seed.conversation.id
    && row.providerId === lifecycleProviderId && row.model === lifecycleModel
    && row.sourceMessageStartIndex === 0 && row.sourceMessageEndIndex === seed.conversation.messages.length - 1,
    'Stored continuation does not belong to the acknowledged conversation and message range')
  assert.deepEqual(JSON.parse(row.contextFragmentIdentitiesJson), seed.compact.previousFragments, 'Stored continuation fragments changed')
  assert.deepEqual(value.integrity, [{ integrity_check: 'ok' }])
  assert.deepEqual(value.foreignKeyViolations, [])
  assert.equal(value.journal.journal_mode, 'wal')
  assert.equal(value.synchronous.synchronous, 2)
  assert.equal(value.foreignKeys.foreign_keys, 1)
}

function assertSchedulePlan(runId, created, scenario) {
  const prefix = scenario === 'foreground' ? 'local-qualification-' : `local-qualification-${scenario}-`
  assert(Number.isSafeInteger(created?.requestedAt) && created.requestedAt > 0, 'Missing schedule creation time')
  const source = scenario === 'source', immediate = scenario === 'foreground' || source
  const dueAt = created.requestedAt + (immediate ? 1000 : 15000)
  if (source) assert.match(created.plan?.agentDefinitionDigest, /^[a-f0-9]{64}$/, 'Missing synthetic source Agent binding')
  assert.deepEqual(created.plan, { id: prefix + 'plan-' + runId, agentId: prefix + (source ? 'agent-' : 'missing-') + runId, agentRevision: 1,
    ...(source && { agentDefinitionDigest: created.plan.agentDefinitionDigest }),
    conversationId: prefix + 'absent-chat-' + runId, text: 'Offline schedule qualification', analysisOnly: true,
    firstDueAt: dueAt, nextDueAt: dueAt, timeZone: 'UTC', repeat: 'once', enabled: true, revision: 1 },
    'Missing or stale once plan for this launch')
  if (!immediate) {
    assert(created.claimCount === 0 && Number.isSafeInteger(created.observedAt)
      && created.requestedAt <= created.observedAt && created.observedAt < dueAt, 'Expected an unclaimed future schedule before backgrounding')
  } else {
    assert(Number.isSafeInteger(created.observedAt) && created.observedAt >= dueAt, 'Schedule result observed before it was due')
  }
  return dueAt
}

function assertScheduleResult(plan, snapshot, source = false) {
  const { id, firstDueAt: dueAt } = plan
  const claim = snapshot?.latest?.claim
  assert(/^schedule-claim-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(claim?.id)
    && /^scheduled-run-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(claim?.runId),
    'Expected the root scheduler claim and reserved run IDs')
  const occurrenceId = `schedule:v1:${id}:1:${dueAt}`
  assert.deepEqual(snapshot, {
    plan: { ...plan, nextDueAt: null }, claimCount: 1, hasRun: false, journalLength: 0,
    ...(source && { sourceBinding: { agentDefinitionDigest: plan.agentDefinitionDigest, sourceAbsent: true } }),
    latest: { claim: { id: claim.id, planId: id, occurrenceId, runId: claim.runId, revision: 2, state: 'failed' },
      occurrence: { planId: id, planRevision: 1, occurrenceId, dueAt }, reason: source ? 'conversation-unavailable' : 'agent-unavailable' },
  }, 'Expected one consumed schedule and one pre-admission failure without a Harness run')
}

function assertQualificationLifecycleSchedule(runId, created, snapshot, scenario = 'foreground') {
  assertSchedulePlan(runId, created, scenario)
  assert.deepEqual(snapshot?.latest, created.latest, 'Lifecycle changed the acknowledged claim or result')
  assertScheduleResult(created.plan, snapshot, scenario === 'source')
}

// Preparation failures leave no Harness journal. The result can be observed
// after returning even if preparation started too early or in the background.
function assertQualificationScheduleStarts(value, plans) {
  const attempts = value.missingAgentStarts, message = 'Unexpected missing Agent start attempts'
  assert(Array.isArray(attempts) && attempts.length === plans.length, message)
  const results = [value.schedule, value.sourceSchedule, value.backgroundSchedule, value.restartSchedule]
  // All plans share one SQLite claim table, even when this process
  // starts none of them. Re-reading the same identities on restart is valid.
  const claims = [...results, value.admittedSchedule].filter(Boolean).map(result => result.latest?.claim)
  for (const key of ['id', 'runId']) {
    assert.equal(new Set(claims.map(claim => claim?.[key])).size, claims.length, 'Duplicate schedule claim ' + key)
  }
  for (const [index, plan] of plans.entries()) {
    const runId = results.find(result => result?.plan?.id === plan.id)?.latest?.claim?.runId
    assert(typeof runId === 'string' && runId.length > 0, message)
    const at = attempts[index]?.at
    assert.deepEqual(attempts[index], { agentId: plan.agentId, at, runId, appState: 'active', background: false,
      ...(plan.agentDefinitionDigest && { agentDefinitionDigest: plan.agentDefinitionDigest }),
      matchesTask: true, agentRevision: plan.agentRevision, analysisOnly: plan.analysisOnly }, message)
    assert(Number.isSafeInteger(at) && at >= plan.firstDueAt, 'Agent preparation started before the schedule was due')
  }
}

// Use the scheduler's device wall clock, not the host clock or an assumed ADB
// latency. Each date sample covers an entire second, including its last ms.
async function waitForScheduleDeadline(runId, armed, hidden, { shell, sleep }, backgroundPid) {
  const stopped = backgroundPid === undefined
  const dueAt = assertSchedulePlan(runId, armed, stopped ? 'restart' : 'background')
  assert(hidden?.state === 'background' && hidden.runId === runId && Number.isSafeInteger(hidden.at)
    && hidden.at >= armed.observedAt && hidden.at < dueAt, 'The plan was not armed before backgrounding')
  const deviceTime = () => {
    const raw = shell('date +%s')
    assert(/^[1-9]\d{9}$/.test(raw), 'Invalid Android wall clock')
    assert.deepEqual(readAndroidPids(shell, 'com.islemind.stage9'), stopped ? [] : [String(backgroundPid)],
      stopped ? 'Expected the offline process to stay stopped' : 'The background process changed')
    return Number(raw) * 1000
  }
  const before = deviceTime()
  assert(before + 999 >= hidden.at && before + 999 < dueAt,
    stopped ? 'Cannot establish process death before the deadline' : 'Cannot establish background before the deadline')
  await sleep(Math.ceil(dueAt / 1000) * 1000 - before + 250)
  const after = deviceTime()
  assert(after >= dueAt, 'Cannot establish an overdue schedule before returning')
  return { before, dueAt, after, resolutionMs: 1000 }
}

function waitForStoppedSchedule(runId, armed, hidden, device) {
  return waitForScheduleDeadline(runId, armed, hidden, device)
}

async function waitForBackgroundSchedule(startup, armed, previous, hidden, device) {
  assertQualificationAppStateTransition(startup.runId, previous, hidden, 'background')
  assert(Number.isSafeInteger(startup.pid) && startup.pid > 0, 'Missing background process')
  const window = await waitForScheduleDeadline(startup.runId, armed, hidden.at(-1), device, startup.pid)
  assert.deepEqual(device.readLifecycle(), hidden, 'AppState changed before the scheduled foreground return')
  return window
}

// Both timestamps come from Date.now() in the same launch. A clock rollback
// makes the timing evidence inconclusive; equal millisecond readings are valid.
function assertScheduleStartBoundary(value, plan, boundaryAt, boundary) {
  const attempts = value.missingAgentStarts
  const attempt = Array.isArray(attempts) && attempts.find(start => start?.agentId === plan.agentId)
  assert(Number.isSafeInteger(attempt?.at) && attempt.at >= boundaryAt,
    `Agent preparation missing or timestamped before the ${boundary}`)
}

function assertQualificationBackgroundSchedule(startup, armed, hidden, value) {
  const dueAt = assertSchedulePlan(startup.runId, armed, 'background')
  assertQualificationLifecycleRead(startup, value)
  assertQualificationAppStateTransition(startup.runId, hidden, value.lifecycle, 'active')
  const event = value.lifecycle.at(-1)
  assert(event.at >= dueAt, 'Expected a return at or after the deadline')
  assert.deepEqual(value.scheduleReturn, { event, startAttempts: 0, row: {
    id: armed.plan.id, revision: 1, enabled: 1, nextDueAt: dueAt, claimCount: 0,
  } }, 'Expected an overdue plan with no claim or start attempt at the foreground boundary')
  assertScheduleStartBoundary(value, armed.plan, event.at, 'foreground return')
  assertScheduleResult(armed.plan, value.backgroundSchedule)
}

function assertRestartReconciliation(value) {
  // AppState can be unset at launch. A later foreground return could retry a
  // failed startup or wake the scheduler, masking a missed restart catch-up.
  const firstActive = value.lifecycle.findIndex(event => event.state === 'active')
  assert(firstActive >= 0 && value.lifecycle.slice(firstActive).every(event => event.state === 'active'),
    'Restart reconciliation requires an uninterrupted foreground after first activation')
  assert.deepEqual(value.restartScheduleObservation, { runId: value.lifecycle[0].runId, phase: 'idle' },
    'Expected this launch to finish root scheduler reconciliation without another deadline')
  return value.lifecycle[firstActive]
}

// Harness samples the run patch before queueing its journal write. Equal
// milliseconds are valid; a clock rollback makes the timing inconclusive.
function assertScheduleTimes(stage, ...times) {
  assert(times.every((time, index) => Number.isSafeInteger(time) && time > 0 && (!index || time >= times[index - 1])),
    'Missing or inconsistent scheduled ' + stage + ' times')
}

function assertAdmittedSchedule(launchId, snapshot) {
  assert(snapshot?.run && snapshot.latest?.claim && Array.isArray(snapshot.journal), 'Missing scheduled admission receipt')
  assert.equal(snapshot.startAttempts, 1, 'Expected one synthetic scheduled Agent start')
  const { requestedAt, preparationStartedAt, plan, latest, claimCount, run, journal } = snapshot
  const prefix = 'local-qualification-admitted-', id = prefix + 'plan-' + launchId
  assert(run.agentDefinition, 'Missing scheduled Agent definition')
  // The run stores the parsed, compact definition in the same order used to bind the plan.
  const agentDefinitionDigest = createHash('sha256').update(JSON.stringify(run.agentDefinition)).digest('hex')
  const dueAt = requestedAt + 1000, occurrenceId = `schedule:v1:${id}:1:${dueAt}`, runId = 'scheduled-run-' + launchId
  assert.deepEqual(plan, { id, agentId: prefix + 'agent-' + launchId, conversationId: prefix + 'chat-' + launchId,
    agentRevision: 1, agentDefinitionDigest, text: 'Offline schedule qualification', firstDueAt: dueAt, nextDueAt: null, enabled: true,
    revision: 1, repeat: 'once', timeZone: 'UTC', analysisOnly: true })
  assert.deepEqual(snapshot.sourceBinding, { agentId: plan.agentId, agentDefinitionDigest, conversationId: plan.conversationId,
    resourceRevision: JSON.stringify([plan.conversationId, 'none', null, 'none', null]) }, 'Missing or changed scheduled source binding')
  assert.equal(claimCount, 1)
  const { state, revision } = latest.claim
  assert(['accepted', 'running'].includes(state) && Number.isSafeInteger(revision) && revision > 0)
  assert.deepEqual(latest, { claim: { id: 'schedule-claim-' + launchId, planId: id, occurrenceId, runId, revision, state },
    occurrence: { planId: id, planRevision: 1, occurrenceId, dueAt }, reason: null })
  assert(run.id === runId && run.rootRunId === runId && !run.parentRunId && run.status === 'running'
    && run.agentDefinition.id === plan.agentId && run.agentDefinition.revision === plan.agentRevision
    && run.conversationId === plan.conversationId && run.contextSnapshotId === 'context-' + launchId
    && run.lifecycleCheckpoint?.phase === 'provider' && run.lifecycleCheckpoint.recovery === 'resumable'
    && run.cancellationRequestedAt === undefined, 'Missing the admitted Agent checkpoint')
  assert.equal(run.checkpoint?.outputText, lifecycleText(launchId))
  assert.equal(run.checkpoint.streamEventCount, 1)
  assert.deepEqual(journal.map(entry => entry.type), ['run.created', 'run.started', 'run.checkpointed', 'stream.event'])
  assertScheduleTimes('admission', requestedAt, dueAt, preparationStartedAt, snapshot.contextIdentity?.createdAt, run.createdAt, journal[0].occurredAt,
    run.startedAt, journal[1].occurredAt, journal[2].occurredAt, journal[3].occurredAt)
  assert.deepEqual(snapshot.contextIdentity, { id: run.contextSnapshotId, conversationId: plan.conversationId,
    createdAt: snapshot.contextIdentity.createdAt }, 'Missing or changed scheduled context')
  assert(run.journalSequence === journal.length && journal.every((entry, i) => entry.runId === runId && entry.sequence === i + 1))
  const checkpoint = run.lifecycleCheckpoint, binding = run.agentDefinition.modelBinding
  assert(run.providerId === lifecycleProviderId && run.model === lifecycleModel
    && binding?.providerId === run.providerId && binding.modelId === run.model
    && checkpoint.request?.conversationId === plan.conversationId && checkpoint.request.providerId === run.providerId
    && checkpoint.request.model === run.model, 'Scheduled request does not match the admitted Agent')
  assert.deepEqual(checkpoint.request.messages, [{ id: 'fixture', role: 'user', text: plan.text }])
  assert.deepEqual(journal[0].data, { conversationId: plan.conversationId, contextSnapshotId: run.contextSnapshotId, providerId: run.providerId })
  assert(checkpoint.stepIndex === 0 && checkpoint.requestHash && checkpoint.capabilityRevision, 'Missing initial request checkpoint')
  assert.deepEqual(journal[2].data, { phase: checkpoint.phase, stepIndex: checkpoint.stepIndex })
  assert.equal(journal[3].data?.eventType, 'text-delta')
  assert.equal(journal[3].data.text, run.checkpoint.outputText)
  assert.deepEqual(snapshot.requestIdentity, { runId, capturedAt: journal[0].occurredAt,
    requestHash: checkpoint.requestHash, capabilityRevision: checkpoint.capabilityRevision }, 'Missing or changed scheduled request')
}

function assertAdmittedScheduleRecovery(launchId, before, value, previous) {
  assert.notEqual(value.lifecycle[0].runId, launchId)
  assertRestartReconciliation(value)
  assert.equal(value.admittedSchedule?.startAttempts, 0, 'Expected no scheduled Agent start during recovery')
  assert.deepEqual(value.admittedSchedule.requestIdentity, before.requestIdentity, 'Restart changed the scheduled request')
  assert.deepEqual(value.admittedSchedule.sourceBinding, before.sourceBinding, 'Restart changed the scheduled source binding')
  assert.deepEqual(value.admittedSchedule.contextIdentity, before.contextIdentity, 'Restart changed the scheduled context')
  const { plan, latest, claimCount, run, journal } = value.admittedSchedule
  assert.equal(claimCount, 1)
  assert.deepEqual(plan, before.plan)
  const revision = latest.claim.revision
  assert(Number.isSafeInteger(revision) && revision > (previous ?? before).latest.claim.revision)
  assert.deepEqual(latest, { ...before.latest, claim: { ...before.latest.claim, revision, state: 'paused' } })
  const pause = journal.at(-1)
  assert.deepEqual(journal.slice(0, -1), before.journal, 'Restart changed the scheduled Agent journal')
  assert(pause.type === 'run.paused' && pause.data?.reason === 'process_restart'
    && pause.runId === before.run.id && pause.sequence === journal.length, 'Expected a single process restart pause')
  assert.deepEqual(run, { ...before.run, status: 'paused', journalSequence: pause.sequence,
    lifecycleCheckpoint: { ...before.run.lifecycleCheckpoint, waitingReason: 'process_restart' } })
  if (previous) {
    assert.deepEqual(journal, previous.journal, 'Restart rewrote a paused run')
  } else {
    // Bootstrap may recover before first activation, but a pause predating
    // this entry cannot establish that this launch recovered the run.
    assertScheduleTimes('pause', before.journal.at(-1).occurredAt, value.lifecycle[0].at, pause.occurredAt)
  }
}

function assertAdmittedScheduleCancellation(paused, saved, activeAt) {
  assert(saved?.run && saved.latest?.claim && Array.isArray(saved.journal), 'Missing scheduled cancellation receipt')
  assert.equal(saved.startAttempts, 0, 'Expected no scheduled Agent start during cancellation')
  assert.deepEqual(saved.requestIdentity, paused.requestIdentity, 'Cancellation changed the scheduled request')
  assert.deepEqual(saved.sourceBinding, paused.sourceBinding, 'Cancellation changed the scheduled source binding')
  assert.deepEqual(saved.contextIdentity, paused.contextIdentity, 'Cancellation changed the scheduled context')
  const { plan, latest, claimCount, run, journal } = saved
  assert.equal(claimCount, 1)
  assert.deepEqual(plan, paused.plan)
  const { revision } = latest.claim
  assert(Number.isSafeInteger(revision) && revision > paused.latest.claim.revision)
  assert.deepEqual(latest, { ...paused.latest, claim: { ...paused.latest.claim, revision, state: 'cancelled' } })
  assert.deepEqual(journal.slice(0, -2), paused.journal, 'Cancellation changed the paused Agent journal')
  const request = journal.at(-2), terminal = journal.at(-1)
  assert(request.type === 'run.cancellation-requested' && request.data?.reason === 'caller_requested'
    && request.runId === paused.run.id && request.sequence === journal.length - 1, 'Expected one explicit cancellation')
  assert(terminal.type === 'run.cancelled' && terminal.runId === paused.run.id && terminal.sequence === journal.length,
    'Expected one scheduled cancellation result')
  assertTerminalCheckpoint(terminal, paused.run.checkpoint)
  const { cancellationRequestedAt, completedAt } = run
  assertScheduleTimes('cancellation', paused.journal.at(-1).occurredAt, activeAt,
    cancellationRequestedAt, request.occurredAt, completedAt, terminal.occurredAt)
  assert.deepEqual(run, { ...paused.run, status: 'cancelled', journalSequence: terminal.sequence, cancellationRequestedAt, completedAt,
    lifecycleCheckpoint: { ...paused.run.lifecycleCheckpoint, phase: 'complete' } })
}

async function collectAdmittedScheduleRecovery(bench, { readPids, record, command, launchApp }) {
  const pids = readPids()
  assert(pids.length === 1 && bench.package === 'com.islemind.stage9' && bench.mode === 'bench'
    && Number.isSafeInteger(bench.processStartUptimeMs) && bench.processStartUptimeMs >= 0, 'Missing offline bench process')
  const input = { admittedScheduleLaunchId: bench.runId }
  record('admission-process', { ...input, pid: pids[0], processStartUptimeMs: bench.processStartUptimeMs })
  const admitted = record('admitted-schedule', await command('lifecycle-admit-schedule'))
  assertAdmittedSchedule(bench.runId, admitted)
  assert.deepEqual(readPids(), pids, 'Bench process changed during admission')
  const inspect = async (name, launch, previous) => {
    const snapshot = await command('lifecycle-inspect', input)
    const value = record(name, { ...snapshot, observedPids: readPids() })
    assertQualificationLifecycleRead(launch, value)
    assertAdmittedScheduleRecovery(bench.runId, admitted, value, previous)
    return value
  }
  // No edits or foreground returns between reads: only bootstrap can reconcile
  // the claim. Close this probe before starting unrelated lifecycle fixtures.
  const first = await launchApp('admitted-schedule-launch')
  assert(String(first.pid) !== pids[0] && first.uptimeMs - first.processElapsedMs > bench.processStartUptimeMs,
    'Expected a new process after bench admission')
  const paused = await inspect('recovered-admission', first)
  const startup = await launchApp('full-app-launch', first)
  const repeated = await inspect('repeat-admission', startup, paused.admittedSchedule)
  const cancelledAdmission = record('cancel-admitted-schedule', await command('lifecycle-cancel-admitted-schedule', input))
  assertAdmittedScheduleCancellation(repeated.admittedSchedule, cancelledAdmission, repeated.lifecycle.at(-1).at)
  return { startup, cancelledAdmission }
}

function assertQualificationRestartSchedule(runId, armed, value, previousResult) {
  const dueAt = assertSchedulePlan(runId, armed, 'restart')
  const launch = value.lifecycle?.[0]
  assert(launch?.runId && launch.runId !== runId && Number.isSafeInteger(launch.at) && launch.at >= dueAt,
    'Restart did not begin after the schedule was due')
  const firstActive = assertRestartReconciliation(value)
  assertQualificationScheduleStarts(value, previousResult ? [] : [armed.plan])
  if (previousResult) {
    assert.deepEqual(value.restartSchedule, previousResult, 'Restart replaced the overdue schedule result')
  } else {
    const observedAt = value.restartScheduleBoundary?.observedAt
    assert(Number.isSafeInteger(launch.processStartUptimeMs) && launch.processStartUptimeMs >= 0
      && Number.isSafeInteger(observedAt) && observedAt >= launch.at, 'Missing schedule observation before root mount')
    assert.deepEqual(value.restartScheduleBoundary, { launch, observedAt, startAttempts: 0, row: {
      id: armed.plan.id, revision: 1, enabled: 1, nextDueAt: dueAt, claimCount: 0,
    } }, 'Expected an overdue plan with no claim or start attempt in this process before root mount')
    assertScheduleStartBoundary(value, armed.plan, observedAt, 'pre-mount observation')
    assert(Number.isSafeInteger(firstActive.at) && firstActive.at >= launch.at, 'Invalid first activation time after restart')
    assertScheduleStartBoundary(value, armed.plan, firstActive.at, 'first activation')
  }
  assertScheduleResult(armed.plan, value.restartSchedule)
}

function assertTerminalCheckpoint(terminal, checkpoint) {
  // Both Harness terminal writers use JS string length (UTF-16 units),
  // including when recovery reads a checkpoint assembled from segments.
  assert.equal(terminal.data?.outputLength, checkpoint.outputText.length, 'Terminal output length differs from the acknowledged checkpoint')
  assert.equal(terminal.data?.streamEventCount, checkpoint.streamEventCount, 'Terminal stream count differs from the acknowledged checkpoint')
}

// These two isolated activities emit one text delta and never call a provider.
// Only the second is cancelled; the first must still be in flight at death.
function assertQualificationLifecycleBaseline({ runIds, started, cancelled, text }, rows) {
  const prefix = ['run.created', 'run.started', 'stream.event']
  assert.equal(rows.length, 2)
  assert.notEqual(runIds[0], runIds[1])
  assert(typeof text === 'string' && text.length > 0)
  for (const [index, { run, journal }] of rows.entries()) {
    const start = started[index], id = runIds[index]
    assert.equal(start.id, id)
    assert.equal(start.status, 'running')
    assert.equal(start.cancellationRequestedAt, undefined)
    assert.equal(start.journalSequence, prefix.length)
    assert.equal(start.checkpoint.outputText, text)
    assert.equal(start.checkpoint.streamEventCount, 1)
    assert.deepEqual(run, index === 0 ? start : cancelled, 'Acknowledged activity changed before process death')
    assert.equal(run.id, id)
    assert.deepEqual(run.checkpoint, start.checkpoint)
    assert.equal(run.journalSequence, journal.length)
    assert.deepEqual(journal.map(entry => entry.type), index === 0 ? prefix : [...prefix, 'run.cancellation-requested', 'run.cancelled'])
    // Both activities emit the same text. Check each binding against its original input.
    for (const binding of [start, run, journal[0].data]) {
      assert.equal(binding?.conversationId, lifecycleConversationId, 'Activity belongs to another conversation')
      assert.equal(binding?.responseMessageId, `${id}-message`, 'Activity belongs to another reply')
      assert.equal(binding?.contextSnapshotId, `${id}-context`, 'Activity belongs to another context')
    }
    for (const [position, entry] of journal.entries()) {
      assert.equal(entry.runId, id)
      assert.equal(entry.sequence, position + 1)
    }
    assert.equal(journal[2].data.eventType, 'text-delta')
    assert.equal(journal[2].data.text, text)
    if (index === 1) assertTerminalCheckpoint(journal.at(-1), start.checkpoint)
  }
  assert.equal(cancelled.status, 'cancelled')
  assert(Number.isSafeInteger(cancelled.cancellationRequestedAt) && Number.isSafeInteger(cancelled.completedAt))
}

function assertQualificationLifecycleRecovery(before, after) {
  assert.equal(after.length, 2)
  assert.deepEqual(after[1], before[1], 'Restart changed the acknowledged cancellation')
  assertInterruptedActivityRecovery(before[0], after[0])
}

function assertInterruptedActivityRecovery(previous, { run, journal }) {
  assert.equal(journal.length, previous.journal.length + 1)
  assert.deepEqual(journal.slice(0, -1), previous.journal, 'Restart rewrote the pre-kill journal')
  const terminal = journal.at(-1)
  assert.equal(terminal.runId, previous.run.id)
  assert.equal(terminal.sequence, journal.length)
  assert.equal(terminal.type, 'run.failed')
  assert.equal(terminal.data?.recovery, 'interrupted_after_restart')
  assertTerminalCheckpoint(terminal, previous.run.checkpoint)
  assert.equal(run.failure?.code, 'interrupted')
  assert(Number.isSafeInteger(run.completedAt))
  assert.deepEqual(run, { ...previous.run, status: 'failed', completedAt: run.completedAt,
    failure: run.failure, journalSequence: terminal.sequence }, 'Restart must only terminalize the interrupted activity')
}

function instrumentQualificationUsageScreen(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const replace = (before, after) => {
    assert.equal(source.split(before).length, 2, `Qualification Usage anchor changed: ${before}`)
    source = source.replace(before, after)
  }
  assert(!source.includes('__stage9UsageCommitted'), 'Qualification Usage screen must start from uninstrumented source')
  replace('initialOffset = 0, onNavigationStateChange }: {', 'initialOffset = 0, onNavigationStateChange, stage9CommandId }: {')
  replace('  onNavigationStateChange?: (snapshot:', `  stage9CommandId?: string${newline}  onNavigationStateChange?: (snapshot:`)
  const anchor = '  useEffect(() => { void refreshPricing() }, [refreshPricing])'
  replace(anchor, [anchor,
    '  useLayoutEffect(() => {',
    '    return (globalThis as any).__stage9UsageCommitted?.({ commandId: stage9CommandId, state: screenState, pricingState, activeTab, queryKey,',
    '      totalRecords: snapshot?.records.total, attemptCount: snapshot?.summary.requestCount,',
    '      totalRequests: snapshot?.requests.total, pageRecords: snapshot?.requests.requests.length })',
    '  }, [stage9CommandId, screenState, pricingState, activeTab, queryKey, snapshot])',
  ].join(newline))
  return source
}

function instrumentQualificationStreamText(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const anchor = '          selectable={selectionEnabled}' + newline + '          style={{'
  assert(source.split(anchor).length === 2 && !source.includes('__stage9StreamTextLayout'),
    'Expected one uninstrumented native streaming Text')
  return source.replace(anchor, '          onTextLayout={(globalThis as any).__stage9StreamTextLayout}' + newline + anchor)
}

function instrumentQualificationHistoryHome(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const start = '    <ChatWorkspace', end = '      onSettings={onSettings}' + newline + '    />'
  assert(!source.includes('HistoryHomeActive') && source.split(start).length === 2 && source.split(end).length === 2,
    'Expected one uninstrumented Home chat workspace')
  return "import { HistoryHomeActive } from '../../../scripts/native-history-stream'" + newline
    + source.replace(start, '    <HistoryHomeActive.Provider value={active}>' + newline + start)
      .replace(end, end + newline + '    </HistoryHomeActive.Provider>')
}

function instrumentQualificationHistoryStreamList(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const display = '  const { messages, groupsBySelectedId } = display'
  const load = '      onLoad={handleListLoad}', item = '        <ChatActiveMessageItem'
  assert(!source.includes('useHistoryStreamList') && [display, load, item].every(anchor => source.split(anchor).length === 2),
    'Expected one uninstrumented history list, load handler and message item')
  return "import { useHistoryStreamList } from '../../../scripts/native-history-stream'" + newline
    + source.replace(display, '  const { groupsBySelectedId } = display' + newline
      + '  const { messages, onCommitLayoutEffect, tailKey } = useHistoryStreamList(conversation.id, display.messages, listRef)')
      .replace(load, load + newline + '      onCommitLayoutEffect={onCommitLayoutEffect}')
      .replace(item, item + newline + '          key={index === messages.length - 1 ? tailKey : undefined}')
}

function instrumentQualificationUsageRoute(source) {
  const anchor = '<UsageStatisticsScreen initialFilters={initial.filters}'
  assert.equal(source.split(anchor).length, 2, 'Qualification Usage route anchor changed')
  assert(!source.includes('stage9CommandId'), 'Qualification Usage route must start from uninstrumented source')
  return source.replace(anchor, '<UsageStatisticsScreen key={typeof params.stage9CommandId === \'string\' ? params.stage9CommandId : undefined}'
    + ' stage9CommandId={typeof params.stage9CommandId === \'string\' ? params.stage9CommandId : undefined} initialFilters={initial.filters}')
}

function configureQualificationGradle(source, profile) {
  const marker = '// Isolated qualification build type'
  assert(!source.includes(marker), 'Qualification instrumentation must start from a fresh native project')
  assert(/\bbuildTypes\s*\{/.test(source), 'Missing Android buildTypes')
  assert(/\bentryFile\s*=\s*file\(/.test(source), 'Missing React Native entryFile')
  assert(source.includes(PRODUCTION_PACKAGE), 'Unexpected generated Android namespace')
  return source
    .replace(/entryFile = file\([^\n]+/, 'entryFile = file("../../scripts/native-availability-entry.tsx")')
    .replaceAll(PRODUCTION_PACKAGE, profile.package)
    .replace(/versionCode \d+/, 'versionCode 9001')
    .replace(/versionName "[^"]+"/, 'versionName "1.1.0-qualification"')
    // AGP otherwise selects Debug C++ from debuggable=true, while fallback
    // dependencies use Release RN binaries (whose debug-only symbols are absent).
    + `\n${marker}\nandroid {\n    buildTypes {\n        qualification {\n            initWith release\n            debuggable true\n            signingConfig signingConfigs.debug\n            matchingFallbacks = ['release']\n            externalNativeBuild {\n                cmake { arguments "-DCMAKE_BUILD_TYPE=RelWithDebInfo" }\n            }\n        }\n    }\n}\n`
}

function configureQualificationManifest(source, profile) {
  assert(source.includes('<application '), 'Missing Android application manifest')
  let result = source.replace(/android:allowBackup="[^"]*"/, 'android:allowBackup="false"')
    .replace('android:scheme="islemind"', `android:scheme="${profile.scheme}"`)
  const denied = ['READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'READ_MEDIA_IMAGES',
    'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO', 'ACCESS_MEDIA_LOCATION', 'CAMERA', 'RECORD_AUDIO',
    'REQUEST_INSTALL_PACKAGES', 'SYSTEM_ALERT_WINDOW', 'POST_NOTIFICATIONS', 'POST_PROMOTED_NOTIFICATIONS',
    'MODIFY_AUDIO_SETTINGS', 'VIBRATE', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'FOREGROUND_SERVICE_MEDIA_PLAYBACK']
  if (!profile.internet) denied.push('INTERNET')
  for (const name of denied) {
    result = result.replace(new RegExp(`<uses-permission\\s+android:name="android\\.permission\\.${name}"[^>]*/>`, 'g'), '')
    result = result.replace('<application ', `<uses-permission android:name="android.permission.${name}" tools:node="remove"/>\n  <application `)
  }
  if (profile.internet) {
    result = result.replace(/<uses-permission\s+android:name="android\.permission\.INTERNET"[^>]*\/>/g, '')
      .replace('<application ', '<uses-permission android:name="android.permission.INTERNET"/>\n  <application ')
  }
  return result.replace(/<uses-permission\s+android:name="com.android.alarm.permission.SET_ALARM"[^>]*\/>/g, '')
}

function assertQualificationApk({ badging, manifest, signing }, profile) {
  assert.equal(/package: name='([^']+)'/.exec(badging)?.[1], profile.package, 'Unexpected qualification package')
  assert.equal(/launchable-activity: name='([^']+)'/.exec(badging)?.[1], `${profile.package}.MainActivity`)
  assert(!manifest.includes('sharedUserId') && !manifest.includes(PRODUCTION_PACKAGE), 'Qualification APK shares production identity')
  assert.equal(badging.includes("name='android.permission.INTERNET'"), profile.internet, 'Qualification network profile mismatch')
  const manifestBoolean = (name, value) => new RegExp(`^\\s*A: (?:android:|http://schemas\\.android\\.com/apk/res/android:)${name}\\(0x[0-9a-f]+\\)=(?:${value}|\\(type 0x12\\)${value ? '0xffffffff' : '0x0'})\\s*$`, 'm').test(manifest)
  assert(manifestBoolean('allowBackup', false), 'Qualification backup must be disabled')
  assert(manifestBoolean('debuggable', true), 'Qualification APK must permit private test-file inspection')
  assert(/certificate DN:.*CN=Android Debug/.test(signing), 'Qualification APK must use only the local Android debug certificate')
  assert(/native-code: 'arm64-v8a'\s*$/.test(badging.trim()), 'Expected exactly arm64-v8a')
}

function validateQualificationProbe(receipt) {
  assert.equal(receipt.schema, 'islemind.native-availability-qualification.v1')
  const profile = qualificationProfile(receipt.profile === 'network')
  assert.equal(receipt.profile, profile.name)
  assert.equal(receipt.scope, 'isolated-storage-qualification')
  assert.equal(receipt.package, profile.package)
  assert.equal(receipt.identity.package, profile.package)
  assert.equal(receipt.identity.internet, profile.internet)
  assert.equal(receipt.identity.debuggable, true)
  assert.equal(receipt.identity.backup, false)
  assert.equal(receipt.identity.sharedUid, false)
  assert.equal(receipt.installedApkSha256, receipt.identity.sha256)
  assert.match(receipt.installedApkSha256, /^[a-f0-9]{64}$/)
  assert(receipt.uid && receipt.uid !== receipt.productionBefore.identity.userId)
  assert.deepEqual(receipt.productionAfter.identity, receipt.productionBefore.identity)
  assert.deepEqual(receipt.productionAfter.apks, receipt.productionBefore.apks)
  assert.equal(receipt.productionPrivatePreservation.verified, false)
  assert.equal(receipt.productionPrivatePreservation.status, 'not-inspected')
  assert.equal(receipt.fullC4, 'not-certified')
  assert.match(receipt.database, /^stage9-qualification-[a-f0-9]{32}\.db$/)
  assert.equal(receipt.privateFileRead.exitCode, 0)
  assert.match(receipt.privateFileRead.sha256, /^[a-f0-9]{64}$/)
  assert.equal(receipt.privateFileRead.database, receipt.database)
  assert.equal(receipt.environment.model, 'M2007J3SC')
  assert(receipt.completedAt && receipt.before && receipt.after)
  for (const value of [receipt.before, receipt.after]) {
    assert.equal(value.storage.current.count, 8)
    assert.equal(value.storage.history.count, 8)
    assert(value.storage.dbBytes > 0)
    assert.equal(value.storage.journalMode.journal_mode, 'wal')
    assert.equal(value.storage.synchronous.synchronous, 2)
    assert.equal(value.storage.foreignKeys.foreign_keys, 1)
    assert.equal(value.integrity.integrity[0].integrity_check, 'ok')
    assert.deepEqual(value.integrity.foreignKeyViolations, [])
  }
  assert.equal(receipt.reseededAfterRestart, false)
  for (const value of [receipt.before, receipt.after]) {
    assert.equal(value.storage.database, receipt.database)
    assert.equal(value.queries.config.database, receipt.database)
    assert.equal(value.queries.first.length, 1)
    assert.match(value.rowsSha256, /^[a-f0-9]{64}$/)
  }
  assert.equal(receipt.before.rowsSha256, receipt.after.rowsSha256, 'Qualification rows changed across process restart')
  return { scope: receipt.scope, passed: true, productionPrivatePreservation: receipt.productionPrivatePreservation, fullC4: receipt.fullC4 }
}

module.exports = { PRODUCTION_PACKAGE, C4_ACCEPTANCE, assertC4Preservation, qualificationProfile,
  instrumentQualificationStartupActivity, instrumentQualificationStartupBootstrap, instrumentQualificationStartupFonts, instrumentQualificationStartupRoot,
  instrumentQualificationAdmittedStarts, assertQualificationStartupReady, assertAppStateOwner, readAndroidPids,
  assertQualificationForeground, createQualificationShell,
  assertQualificationLifecycleLaunch, assertQualificationLifecycleRead, assertQualificationLifecycleSchedule, assertQualificationScheduleStarts,
  assertAdmittedSchedule, assertAdmittedScheduleRecovery, assertAdmittedScheduleCancellation, collectAdmittedScheduleRecovery,
  waitForStoppedSchedule, assertQualificationRestartSchedule, waitForBackgroundSchedule, assertQualificationBackgroundSchedule,
  assertQualificationLifecycleSeed, assertQualificationLifecycleData, assertQualificationLifecycleBaseline, assertQualificationLifecycleRecovery,
  assertQualificationAppStateTransition,
  assertInterruptedActivityRecovery,
  instrumentQualificationUsageScreen, instrumentQualificationUsageRoute, instrumentQualificationStreamText,
  instrumentQualificationHistoryHome, instrumentQualificationHistoryStreamList, qualificationInputFingerprint,
  configureQualificationGradle, configureQualificationManifest, assertQualificationApk, validateQualificationProbe }

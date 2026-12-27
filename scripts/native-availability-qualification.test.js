const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const {
  C4_ACCEPTANCE,
  assertC4Preservation,
  qualificationProfile,
  configureQualificationGradle,
  configureQualificationManifest,
  assertQualificationApk,
  validateQualificationProbe,
} = require('./native-availability-qualification')

const root = path.resolve(__dirname, '..')
const gradle = `react {
    entryFile = file("index.js")
}
android {
    namespace "com.islemind.app"
    defaultConfig { applicationId "com.islemind.app"; versionCode 125; versionName "1.1.0" }
    signingConfigs {
        release { keyAlias "fixture-release" }
    }
    buildTypes {
        release { debuggable false; signingConfig signingConfigs.release }
    }
}
`
const manifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">
  <uses-permission android:name="android.permission.INTERNET"/>
  <application android:allowBackup="true"><data android:scheme="islemind"/></application>
</manifest>`

function apkEvidence(profile) {
  return {
    badging: `package: name='${profile.package}'\nlaunchable-activity: name='${profile.package}.MainActivity'\n${profile.internet ? "uses-permission: name='android.permission.INTERNET'\n" : ''}native-code: 'arm64-v8a'`,
    manifest: 'A: android:allowBackup(0x01010280)=(type 0x12)0x0\nA: android:debuggable(0x0101000f)=(type 0x12)0xffffffff',
    signing: 'Signer #1 certificate DN: C=US, O=Android, CN=Android Debug',
  }
}

function probeReceipt(network = false) {
  const profile = qualificationProfile(network)
  const database = `stage9-qualification-${'a'.repeat(32)}.db`
  const storage = { database, current: { count: 8 }, history: { count: 8 }, dbBytes: 4096,
    journalMode: { journal_mode: 'wal' }, synchronous: { synchronous: 2 }, foreignKeys: { foreign_keys: 1 } }
  const value = { storage, integrity: { integrity: [{ integrity_check: 'ok' }], foreignKeyViolations: [] },
    queries: { first: [1], config: { database } }, rowsSha256: 'b'.repeat(64) }
  const original = { identity: { userId: '10001', versionCode: '125' }, apks: [{ sha256: 'c'.repeat(64) }] }
  return { schema: 'islemind.native-availability-qualification.v1', scope: 'isolated-storage-qualification',
    package: profile.package, profile: profile.name, database, uid: '10002',
    identity: { package: profile.package, sha256: 'd'.repeat(64), internet: profile.internet, debuggable: true, backup: false, sharedUid: false },
    installedApkSha256: 'd'.repeat(64), productionBefore: original, productionAfter: structuredClone(original),
    productionPrivatePreservation: { status: 'not-inspected', verified: false }, fullC4: 'not-certified',
    environment: { model: 'M2007J3SC' }, privateFileRead: { database, exitCode: 0, sha256: 'e'.repeat(64) },
    before: value, after: structuredClone(value), reseededAfterRestart: false, completedAt: '2026-09-18T00:00:00Z' }
}

test('qualification adds a distinct build type without changing release or signing blocks', () => {
  const result = configureQualificationGradle(gradle, qualificationProfile())
  expect(result).toContain('release { keyAlias "fixture-release" }')
  expect(result).toContain('release { debuggable false; signingConfig signingConfigs.release }')
  expect(result).toContain('qualification {\n            initWith release\n            debuggable true\n            signingConfig signingConfigs.debug')
  expect(result).toContain('cmake { arguments "-DCMAKE_BUILD_TYPE=RelWithDebInfo" }')
  expect(result).toContain("matchingFallbacks = ['release']")
  expect(result).not.toContain('debuggableVariants')
  expect(result).not.toContain('com.islemind.app')
  expect(() => configureQualificationGradle(result, qualificationProfile())).toThrow()
  expect(() => configureQualificationGradle('unknown template', qualificationProfile())).toThrow()
})

test.each([false, true])('network profile is explicit and has an independent identity: %s', network => {
  const profile = qualificationProfile(network)
  const result = configureQualificationManifest(manifest, profile)
  expect(result).toContain('android:allowBackup="false"')
  expect(result).toContain(`android:scheme="${profile.scheme}"`)
  expect(result.includes('android.permission.INTERNET" tools:node="remove"')).toBe(!network)
  expect(result.includes('android.permission.INTERNET"/>')).toBe(network)
  expect(() => assertQualificationApk(apkEvidence(profile), profile)).not.toThrow()
  expect(() => assertQualificationApk(apkEvidence(profile), qualificationProfile(!network))).toThrow()
})

test.each([
  evidence => { evidence.manifest = evidence.manifest.replace('0xffffffff', '0x0') },
  evidence => { evidence.manifest += '\nsharedUserId=10001' },
  evidence => { evidence.manifest += '\ncom.islemind.app.MainActivity' },
  evidence => { evidence.manifest = evidence.manifest.replace('0x0\n', '0xffffffff\n') },
  evidence => { evidence.signing = 'Signer #1 certificate DN: CN=Fixture Release' },
])('unsafe qualification APK is rejected', mutate => {
  const profile = qualificationProfile()
  const evidence = apkEvidence(profile)
  mutate(evidence)
  expect(() => assertQualificationApk(evidence, profile)).toThrow()
})

test('aapt2 textual manifest booleans preserve the same fail-closed checks as typed hex', () => {
  const profile = qualificationProfile()
  const evidence = apkEvidence(profile)
  evidence.manifest = 'A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false\nA: http://schemas.android.com/apk/res/android:debuggable(0x0101000f)=true'
  expect(() => assertQualificationApk(evidence, profile)).not.toThrow()
  for (const manifest of [evidence.manifest.replace('=false', '=true'), evidence.manifest.replace('=true', '=false'),
    evidence.manifest.replace('=false', '=false-extra'), evidence.manifest.replace('=false', '="false"')]) {
    expect(() => assertQualificationApk({ ...evidence, manifest }, profile)).toThrow()
  }
})

test.each([false, true])('real isolated probe evidence cannot certify production or C4: %s', network => {
  expect(validateQualificationProbe(probeReceipt(network))).toEqual({
    scope: 'isolated-storage-qualification', passed: true,
    productionPrivatePreservation: { status: 'not-inspected', verified: false }, fullC4: 'not-certified',
  })
})

test.each([
  receipt => { receipt.privateFileRead.exitCode = 1 },
  receipt => { receipt.privateFileRead.database = 'islemind-context.db' },
  receipt => { receipt.uid = receipt.productionBefore.identity.userId },
  receipt => { receipt.after.storage.history.count = 0 },
  receipt => { receipt.after.storage.synchronous.synchronous = 1 },
  receipt => { receipt.after.integrity.integrity[0].integrity_check = 'corrupt' },
  receipt => { receipt.after.rowsSha256 = 'f'.repeat(64) },
  receipt => { receipt.reseededAfterRestart = true },
  receipt => { receipt.productionAfter.apks[0].sha256 = 'f'.repeat(64) },
  receipt => { receipt.installedApkSha256 = 'f'.repeat(64) },
  receipt => { receipt.productionPrivatePreservation.verified = true },
  receipt => { receipt.fullC4 = 'passed' },
])('incomplete, misbound or false-success probe evidence is rejected', mutate => {
  const receipt = probeReceipt()
  mutate(receipt)
  expect(() => validateQualificationProbe(receipt)).toThrow()
})

test('builder never copies native signing files or assembles a release task', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/build-native-availability-apk.js'), 'utf8')
  expect(source).toContain("['app', 'src', 'assets'")
  expect(source).toContain("edit('src/theme/useAppFontsReady.ts', instrumentQualificationStartupFonts)")
  expect(source).toContain('app:assembleQualification')
  expect(source).not.toContain('app:assembleRelease')
  expect(source).not.toContain('configure-android-release')
  expect(source).not.toContain('...process.env,')
})

test('strict C4 validator still requires original private files and full measurements', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/validate-native-availability-evidence.js'), 'utf8')
  expect(source).toContain("load('final/measurements.json')")
  expect(source).toContain("load('install/preservation-before.json')")
  expect(source).toContain('assertC4Preservation(baseline, preserved)')
  expect(source).toContain("'qualification-verdict.json'")
  expect(source).toContain("'stage9-verdict.json'")
})

function preservationSnapshot() {
  const files = ['credential', 'device', 'external'].map(area =>
    ({ area, category: 'database', pathSha256: 'a'.repeat(64), sha256: 'b'.repeat(64) }))
  return { identity: { userId: '10001', codePath: '/data/app/fixture', dataDir: '/data/user/0/com.islemind.app' },
    apks: [{ path: '/data/app/fixture/base.apk', sha256: 'c'.repeat(64) }], files,
    dataDirectoryStat: '10001:10001:1234:700',
    manifestSha256: createHash('sha256').update(JSON.stringify(files)).digest('hex') }
}

test('strict C4 accepts complete unchanged preservation evidence', () => {
  const before = preservationSnapshot()
  expect(assertC4Preservation(before, structuredClone(before))).toBe(true)
})

test.each([
  ['empty private-file lists', snapshot => { snapshot.files = [] }],
  ['unhashed private files', snapshot => { snapshot.files[0].sha256 = '' }],
  ['coercible hash', snapshot => { snapshot.files[0].sha256 = [snapshot.files[0].sha256] }],
  ['cache-only files', snapshot => { snapshot.files[0].category = 'cache' }],
  ['device-only files', snapshot => { snapshot.files[0].area = 'device' }],
  ['duplicate private paths', snapshot => { snapshot.files.push({ ...snapshot.files[0] }) }],
  ['missing APK hashes', snapshot => { snapshot.apks = [] }],
  ['missing installation identity', snapshot => { delete snapshot.identity.userId }],
  ['missing directory identity', snapshot => { delete snapshot.dataDirectoryStat }],
  ['wrong manifest hash', snapshot => { snapshot.manifestSha256 = 'd'.repeat(64) }],
])('identical but incomplete C4 snapshots fail: %s', (name, mutate) => {
  const before = preservationSnapshot()
  mutate(before)
  if (name !== 'wrong manifest hash') before.manifestSha256 = createHash('sha256').update(JSON.stringify(before.files)).digest('hex')
  expect(() => assertC4Preservation(before, structuredClone(before))).toThrow()
})

test.each([
  after => { after.dataDirectoryStat = '10001:10001:4321:700' },
  after => { after.identity.userId = '10002' },
  after => { after.apks[0].sha256 = 'd'.repeat(64) },
  after => { after.files[0].sha256 = 'd'.repeat(64)
    after.manifestSha256 = createHash('sha256').update(JSON.stringify(after.files)).digest('hex') },
])('strict C4 rejects changed production data or identity', mutate => {
  const before = preservationSnapshot(), after = structuredClone(before)
  mutate(after)
  expect(() => assertC4Preservation(before, after)).toThrow()
})

const sqliteTargets = require('../package.json').scripts['test:sqlite'].split(' ').filter(arg => arg.startsWith('./src/'))
const sqliteCheck = 'real SQLite partition ran without failures/skips'
const jestCheck = 'no skipped/failed Jest tests'

function sqliteTestLog(files = sqliteTargets) {
  return [
    'bun test v1.4.2', ...files.map(name => `${name.slice(2)}:`),
    ' 60 pass', ' 0 fail', ' 100 expect() calls', `Ran 60 tests across ${files.length} files. [1.20s]`,
    'PASS scripts/native-availability-qualification.test.js', 'Tests: 1 passed, 1 total',
  ].join('\n')
}

function c4EvidenceFixture(elapsedMs = 1) {
  const samples = count => Array(count).fill(elapsedMs)
  const heap = (usedJSHeapSize = 1024) => ({ usedJSHeapSize, totalJSHeapSize: usedJSHeapSize + 1024 })
  const storage = () => ({ history: { count: 500 }, current: { count: 201 }, dbBytes: 4096, walBytes: 4096,
    journalMode: { journal_mode: 'wal' }, synchronous: { synchronous: 2 }, foreignKeys: { foreign_keys: 1 },
    autoCheckpoint: { wal_autocheckpoint: 1000 } })
  const observation = (name, value) => ({ name, value })
  const device = { model: 'M2007J3SC', serial: 'synthetic-device', fingerprint: 'synthetic-firmware',
    android: '12', sdk: '31', abi: 'arm64-v8a,armeabi-v7a' }
  const receipt = observations => ({ completedAt: '2026-12-24T00:00:00Z', apkSha256: 'd'.repeat(64),
    environmentBefore: { ...device, battery: '80%' }, environmentAfter: { ...device, battery: '75%' }, observations })
  const refresh = name => observation(name, { elapsedMs, commits: samples(1), cleanups: samples(1),
    frameIntervalsMs: samples(10), after: storage(), memoryBefore: heap(), memoryAfter: heap(), heapSamples: [heap()] })
  const final = receipt([
    observation('queries', { first: samples(30), detail: samples(30), filtered: samples(30), aggregates: samples(30),
      memoryBefore: heap(), memoryAfter: heap() }),
    observation('ui', { samples: Array.from({ length: 10 }, () => ({ elapsedMs })) }),
    refresh('refresh-while-scrolling'),
    ...Array.from({ length: 10 }, (_, index) => refresh(`refresh-${index}`)),
    ...Array.from({ length: 5 }, (_, index) => observation(`cleanup-${index}`, { elapsedMs, samples: samples(1),
      total: 1, after: storage(), integrity: { foreignKeyViolations: [] } })),
    ...['scroll-frames', 'refresh-scroll-frames'].map(name => observation(name, { native: { droppedReports: 0,
      frames: Array.from({ length: 100 }, () => ({ firstDraw: false, totalMs: elapsedMs, intendedVsyncNs: 1e9 })) } })),
    observation('payload-boundary', { atomic: true }),
    observation('maximum-payload-seed', { spec: { payload: 'maximum' }, maxNormalizedBytes: 4096, storage: storage() }),
    observation('maximum-payload-queries', { detail: samples(30), memoryBefore: heap(3072), memoryAfter: heap(3072) }),
  ])
  final.protocol = { acceptance: { ...C4_ACCEPTANCE }, uiScope: 'isolated-model-evidence-inspector' }
  const startup = receipt([0, 500, 500, 0].flatMap((rows, block) => Array.from({ length: 5 }, (_, index) => {
    const trial = block * 5 + index
    return observation(`startup-${rows}-${block}-${index}`, { runId: `launch-${trial}`,
      activityElapsedMs: elapsedMs, processElapsedMs: elapsedMs, uptimeMs: (elapsedMs + 1) * (trial + 1),
      clock: 'android-uptime', pid: 42 + trial, startupInterrupted: false,
      jsElapsedMs: elapsedMs, startupPhase: 'root-navigation-presented', bootstrapReady: true, fontsReady: true, fontsLoaded: true,
      hermes: true, dev: false, availabilityHistoryReads: [], initialErrors: 0,
      fixtureSettings: { autoUpdateCheckEnabled: false, lastPreferredModel: { model: 'fixture-preferred-model' } } })
  })))
  const runId = 'recovery-background'
  const lifecycle = [null, 'active', 'background', 'active'].map((state, at) => ({ state, at, runId, processStartUptimeMs: 70 }))
  const recovery = receipt([
    ...['between', 'transaction'].map(kind => observation(`recovery-${kind}`, { interruption: kind, completed: true, orderAdvanced: true,
      after: { database: `stage9-${kind}.db`, current: { count: 201 }, history: { count: 212 } },
      trustedEvidencePreserved: true, falseSuccessPrevented: true })),
    observation('pause-background', { state: 'paused', kind: 'background', runId, lifecycle: lifecycle.slice(0, 2) }),
    observation('actual-background', lifecycle.slice(0, 3)),
    observation('actual-foreground', { events: lifecycle }),
    observation('background-result', { lifecycle, storage: { current: { count: 201 }, history: { count: 204 } } }),
    ...Array.from({ length: 5 }, (_, index) => observation(`restart-${index}`, {
      storage: { database: 'stage9-transaction.db', current: { count: 201 }, history: { count: 212 } },
      integrity: { integrity: [{ integrity_check: 'ok' }], foreignKeyViolations: [] },
      lifecycle: [{ state: 'active', at: index, runId: `restart-fixture-${index}`, processStartUptimeMs: 71 + index }],
    })),
  ])
  return {
    'final/measurements.json': final,
    'startup-qualified/measurements.json': startup,
    'recovery/measurements.json': recovery,
    'qualified-install/device-environment.json': { ...device },
    'qualified-install/installation.json': { uid: '10002',
      identity: { sha256: 'd'.repeat(64), internet: false, backup: false, sharedUid: false } },
    // These are synthetic receipt fields, not claims that host/device gates were run.
    'gates/gates.json': Array.from({ length: 24 }, (_, index) => ({ name: `synthetic-gate-${index}`, exitCode: 0 })),
    'gates/jest.json': { success: true, wasInterrupted: false, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
      numPassedTests: 1, numTotalTests: 1, numPassedTestSuites: 1, numTotalTestSuites: 1,
      numFailedTestSuites: 0, numRuntimeErrorTestSuites: 0, numPendingTestSuites: 0 },
    'gates/test.log': sqliteTestLog(),
    'install/preservation-before.json': preservationSnapshot(),
    'preservation/preservation-final.json': preservationSnapshot(),
    'retention/measurements.json': receipt([observation('age-only-cleanup', {
      before: { history: { count: 64 } }, total: 28, after: { history: { count: 36 } }, samples: samples(1),
    })]),
    'selected-profile.json': qualificationProfile(),
  }
}

function finalObservation(inputs, name) {
  return inputs['final/measurements.json'].observations.find(item => item.name === name).value
}

function withC4Evidence(inputs, verify) {
  const temporaryRoot = fs.realpathSync(os.tmpdir())
  const prefix = 'islemind-c4-cli-'
  const directory = fs.mkdtempSync(path.join(temporaryRoot, prefix))
  try {
    for (const [name, value] of Object.entries(inputs)) {
      const target = path.join(directory, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
    }
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/validate-native-availability-evidence.js'), directory],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 })
    expect(result.error).toBeUndefined()
    const verdictPath = path.join(directory, 'stage9-verdict.json')
    const verdict = fs.existsSync(verdictPath) ? JSON.parse(fs.readFileSync(verdictPath, 'utf8')) : undefined
    verify(result, verdict)
  } finally {
    expect(fs.lstatSync(directory).isSymbolicLink()).toBe(false)
    expect(path.dirname(fs.realpathSync(directory))).toBe(temporaryRoot)
    expect(path.basename(directory).startsWith(prefix)).toBe(true)
    const pending = [directory]
    while (pending.length) {
      const current = pending.pop()
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        expect(entry.isSymbolicLink()).toBe(false)
        if (entry.isDirectory()) pending.push(path.join(current, entry.name))
      }
    }
    fs.rmSync(directory, { recursive: true, force: true })
    expect(fs.existsSync(directory)).toBe(false)
  }
}

test('C4 CLI accepts a complete positive synthetic baseline', () => {
  withC4Evidence(c4EvidenceFixture(), (result, verdict) => {
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout).passed).toBe(true)
    expect(verdict.schema).toBe('islemind.native-availability-verdict.v1')
    expect(verdict.passed).toBe(true)
    expect(verdict.checks.every(check => check.passed)).toBe(true)
    expect(verdict.checks.find(check => check.name === sqliteCheck).evidence).toMatchObject({ suites: sqliteTargets.length, passed: 60 })
    for (const name of ['scroll-frames', 'refresh-scroll-frames']) {
      expect(verdict.metrics[name]).toMatchObject({ n: 100, min: 1, p95: 1, max: 1, over50MsFraction: 0 })
    }
  })
})

function replaceDeviceFields(inputs, fields) {
  Object.assign(inputs['qualified-install/device-environment.json'], fields)
  for (const [name, receipt] of Object.entries(inputs)) {
    if (!name.endsWith('/measurements.json')) continue
    Object.assign(receipt.environmentBefore, fields)
    Object.assign(receipt.environmentAfter, fields)
  }
}

test.each([
  ['recovery on a second phone of the same model', inputs => {
    const recovery = inputs['recovery/measurements.json']
    recovery.environmentBefore.serial = recovery.environmentAfter.serial = 'other-phone'
  }],
  ['device switched during launch trials', inputs => { inputs['startup-qualified/measurements.json'].environmentAfter.serial = 'other-phone' }],
  ['different installed device', inputs => { inputs['qualified-install/device-environment.json'].serial = 'other-phone' }],
  ['missing final environment', inputs => { delete inputs['final/measurements.json'].environmentAfter }],
  ['different retention firmware', inputs => { inputs['retention/measurements.json'].environmentBefore.fingerprint = 'other-firmware' }],
  ['different ABI', inputs => { inputs['recovery/measurements.json'].environmentAfter.abi = 'armeabi-v7a' }],
  ['blank identifiers throughout', inputs => replaceDeviceFields(inputs, { serial: ' ' })],
  ['different Android version throughout', inputs => replaceDeviceFields(inputs, { android: '13', sdk: '33' })],
  ['missing ARM64 support throughout', inputs => replaceDeviceFields(inputs, { abi: 'armeabi-v7a' })],
  ['missing APK identity throughout', inputs => {
    delete inputs['qualified-install/installation.json'].identity.sha256
    for (const [name, receipt] of Object.entries(inputs)) {
      if (name.endsWith('/measurements.json')) delete receipt.apkSha256
    }
  }],
  ['incomplete retention run', inputs => { delete inputs['retention/measurements.json'].completedAt }],
])('C4 CLI rejects inconsistent device evidence: %s', (_, mutate) => {
  const inputs = c4EvidenceFixture()
  mutate(inputs)
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual(['final APK identity and authorized hardware'])
    expect(result.stdout).not.toContain('other-phone')
  })
})

const startupCheck = 'startup impact and no eager history reads'
const restartCheck = 'five restart/recovery integrity checks'
test.each([
  ['startup-qualified', 'startup-0-3-4', 'startup-0-0-4', startupCheck],
  ['startup-qualified', 'startup-500-1-0', 'startup-500-0-0', startupCheck],
  ['final', 'refresh-while-scrolling', 'refresh-0', 'refresh writes and bounded retention'],
  ['final', 'refresh-9', 'refresh-10', 'refresh writes and bounded retention'],
  ['final', 'cleanup-4', 'cleanup-0', 'bounded age/count cleanup'],
  ['recovery', 'restart-4', 'restart-5', restartCheck],
])('C4 CLI rejects %s replacing %s with %s despite unchanged totals', (suite, name, replacement, checkName) => {
  const inputs = c4EvidenceFixture()
  inputs[`${suite}/measurements.json`].observations.find(item => item.name === name).name = replacement
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual([checkName])
  })
})

test.each([
  ['repeated startup ID', startupCheck, starts => { starts[19].runId = starts[0].runId }],
  ['overlapping startup', startupCheck, starts => { starts[1].uptimeMs-- }],
  ['repeated restart ID', restartCheck, (_, runs) => { runs[4].lifecycle[0].runId = runs[0].lifecycle[0].runId }],
  ['same process as background', restartCheck, (_, runs) => { runs[0].lifecycle[0].processStartUptimeMs = 70 }],
  ['out-of-order process', restartCheck, (_, runs) => { runs[3].lifecycle[0].processStartUptimeMs = 80 }],
  ['wrong database', restartCheck, (_, runs) => { runs[1].storage.database = 'stage9-background.db' }],
  ['consistent loss since recovery', restartCheck, (_, runs) => { for (const run of runs) run.storage.history.count-- }],
  ['missing counts', restartCheck, (_, runs) => { for (const run of runs) delete run.storage.history.count }],
  ['wrong interruption', 'interrupted refresh: transaction', (_, runs, recovery) => {
    recovery.find(o => o.name === 'recovery-transaction').value.interruption = 'between'
  }],
])('C4 CLI rejects nominally complete samples with %s', (_, checkName, mutate) => {
  const inputs = c4EvidenceFixture()
  const recovery = inputs['recovery/measurements.json'].observations
  mutate(inputs['startup-qualified/measurements.json'].observations.map(o => o.value),
    recovery.filter(o => o.name.startsWith('restart-')).map(o => o.value), recovery)
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual([checkName])
  })
})

test('C4 CLI reads the exact SQLite partition from a colored Windows log in a different file order', () => {
  const inputs = c4EvidenceFixture()
  inputs['gates/test.log'] = sqliteTestLog([...sqliteTargets].reverse()).replaceAll('/', '\\')
    .replace('60 pass', '\x1b[32m60 pass\x1b[0m').replaceAll('\n', '\r\n')
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(0)
    expect(verdict.checks.find(check => check.name === sqliteCheck)).toMatchObject({ passed: true,
      evidence: { suites: sqliteTargets.length, passed: 60 } })
  })
})

test.each([
  ['historical subset', '30 pass\n0 fail\nRan 30 tests across 6 files\n'],
  ['failure ending in zero', '30 pass\n10 fail\nRan 30 tests across 6 files\n'],
  ['omitted file', sqliteTestLog(sqliteTargets.slice(1))],
  ['duplicate file', sqliteTestLog([sqliteTargets[1], ...sqliteTargets.slice(1)])],
  ['different file', sqliteTestLog(['./src/unrelated.test.ts', ...sqliteTargets.slice(1)])],
  ['mismatched file count', sqliteTestLog().replace(/across \d+ files/, 'across 6 files')],
  ['mismatched test count', sqliteTestLog().replace('60 pass', '59 pass')],
  ['incomplete run', sqliteTestLog().replaceAll('60 ', '2 ')],
  ['nonzero failures', sqliteTestLog().replace('0 fail', '10 fail')],
  ['missing failures count', sqliteTestLog().replace('0 fail', '')],
  ['conflicting pass counts', sqliteTestLog().replace('60 pass', '61 pass\n60 pass')],
  ['unfinished tests', sqliteTestLog().replace('0 fail', '1 todo\n0 fail')],
  ['skipped tests', sqliteTestLog().replace('0 fail', '2 skip\n0 fail')],
  ['additional summary', sqliteTestLog() + '\n30 pass\n0 fail\nRan 30 tests across 6 files\n'],
])('C4 CLI rejects an invalid SQLite partition: %s', (_, log) => {
  const inputs = c4EvidenceFixture()
  inputs['gates/test.log'] = log
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual([sqliteCheck])
  })
})

test.each([
  { success: false }, { wasInterrupted: true }, { numFailedTestSuites: 1, numRuntimeErrorTestSuites: 1 },
  { numPendingTestSuites: 1 }, { numTodoTests: 1 }, { numTotalTests: 2 }, { numTotalTestSuites: 2 },
])('C4 CLI rejects incomplete Jest results despite a passing test: %j', fields => {
  const inputs = c4EvidenceFixture()
  Object.assign(inputs['gates/jest.json'], fields)
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual([jestCheck])
  })
})

test.each([
  ['queries', 'memoryBefore', value => { value.memoryBefore.usedJSHeapSize = null }],
  ['queries', 'memoryAfter', value => { delete value.memoryAfter.totalJSHeapSize }],
  ['maximum-payload-queries', 'memoryBefore', value => { delete value.memoryBefore }],
  ['maximum-payload-queries', 'memoryAfter', value => { value.memoryAfter.usedJSHeapSize = null }],
  ['refresh-0', 'memoryBefore', value => { value.memoryBefore.totalJSHeapSize = 0 }],
  ['refresh-1', 'memoryAfter', value => { value.memoryAfter.usedJSHeapSize = '1024' }],
  ['refresh-2', 'heapSamples[0]', value => { value.heapSamples[0].usedJSHeapSize = -1 }],
  ['refresh-3', 'heapSamples[0]', value => { value.heapSamples[0].totalJSHeapSize = null }],
  ['refresh-while-scrolling', 'heapSamples[0]', value => {
    value.heapSamples.unshift({ usedJSHeapSize: null, totalJSHeapSize: null })
  }],
])('C4 CLI rejects an invalid Hermes sample in %s %s', (name, field, mutate) => {
  const inputs = c4EvidenceFixture()
  mutate(finalObservation(inputs, name))
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Invalid Hermes heap sample: ${name}.${field}`)
    expect(verdict).toBeUndefined()
  })
})

test.each([
  ['queries', 0, true],
  ['maximum-payload-queries', 0, true],
  ['maximum-payload-queries', 1, false],
  ['refresh-while-scrolling', 1, false],
])('C4 CLI checks the Hermes budget for %s at limit + %i bytes', (name, excess, passed) => {
  const inputs = c4EvidenceFixture()
  const operation = finalObservation(inputs, name)
  const increase = C4_ACCEPTANCE.additionalUsedJsHeapBytes + excess
  const peak = operation.memoryBefore.usedJSHeapSize + increase
  const refreshing = name.startsWith('refresh-')
  const sample = refreshing ? operation.heapSamples[0] : operation.memoryAfter
  sample.usedJSHeapSize = peak
  sample.totalJSHeapSize = peak + 1024
  finalObservation(inputs, 'refresh-0').memoryBefore.totalJSHeapSize = peak + 2048
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(passed ? 0 : 1)
    expect(verdict.passed).toBe(passed)
    expect(verdict.metrics.memory).toEqual({ operationPeakIncreaseBytes: increase,
      absoluteRefreshPeakUsedBytes: refreshing ? peak : 1024,
      heapCapacityPeakBytes: peak + 2048, sampleCount: 11 })
  })
})

test('C4 CLI still requires more than ten intermediate Hermes samples', () => {
  const inputs = c4EvidenceFixture()
  finalObservation(inputs, 'refresh-0').heapSamples = []
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual(['Hermes JS memory (not PSS)'])
    expect(verdict.metrics.memory.sampleCount).toBe(10)
  })
})

test.each([
  ['old background followed by active before HOME', values => { values['actual-background'] = values['actual-foreground'].events }],
  ['unrelated launch', values => { values['pause-background'].runId = 'another-launch' }],
  ['process replacement', values => { values['actual-foreground'].events.at(-1).processStartUptimeMs++ }],
  ['rewritten history', values => { values['actual-background'][0].at++ }],
  ['old active snapshot', values => { values['actual-foreground'].events = values['pause-background'].lifecycle }],
  ['unrelated refresh completion', values => { values['background-result'].lifecycle = values['pause-background'].lifecycle }],
])('C4 CLI rejects a background round trip with %s', (_, mutate) => {
  const inputs = c4EvidenceFixture()
  const rows = inputs['recovery/measurements.json'].observations
  const values = Object.fromEntries(rows.map(({ name, value }) => [name, structuredClone(value)]))
  mutate(values)
  for (const row of rows) row.value = values[row.name]
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('AppState')
    expect(verdict).toBeUndefined()
  })
})

test.each(['scroll-frames', 'refresh-scroll-frames'].flatMap(name => [[name, 100], [name, 1]]))(
  'C4 CLI rejects %s with %i negative non-first-draw native samples', (name, negativeCount) => {
    const inputs = c4EvidenceFixture()
    const frames = finalObservation(inputs, name).native.frames
    for (const frame of frames.slice(-negativeCount)) frame.totalMs = -0.000001
    withC4Evidence(inputs, (result, verdict) => {
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('negative native measurements')
      expect(verdict).toBeUndefined()
    })
  },
)

test.each([
  ['query latency', inputs => { finalObservation(inputs, 'queries').first[0] = -0.000001 }],
  ['refresh JS delay', inputs => { finalObservation(inputs, 'refresh-0').frameIntervalsMs[0] = -0.000001 }],
])('C4 CLI rejects a negative %s', (_name, mutate) => {
  const inputs = c4EvidenceFixture()
  mutate(inputs)
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('negative native measurements')
    expect(verdict).toBeUndefined()
  })
})

test('C4 CLI accepts zero latency for query, JS and native samples', () => {
  withC4Evidence(c4EvidenceFixture(0), (result, verdict) => {
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(verdict.passed).toBe(true)
    expect(verdict.metrics.first).toMatchObject({ n: 30, min: 0, p95: 0, max: 0 })
    expect(verdict.metrics.jsFrameIntervals).toMatchObject({ n: 110, min: 0, p95: 0, max: 0, over50MsFraction: 0 })
    for (const name of ['scroll-frames', 'refresh-scroll-frames']) {
      expect(verdict.metrics[name]).toMatchObject({ n: 100, min: 0, p95: 0, max: 0, over50MsFraction: 0 })
    }
  })
})

test.each(['scroll-frames', 'refresh-scroll-frames'].flatMap(name => [[name, 1, true], [name, 6, false]]))(
  'C4 CLI counts positive sentinel samples in %s (%i samples) without rejecting their input', (name, sentinelCount, passed) => {
    const inputs = c4EvidenceFixture()
    const sentinelMs = 9_223_372_036_854.775
    for (const frame of finalObservation(inputs, name).native.frames.slice(0, sentinelCount)) frame.totalMs = sentinelMs
    withC4Evidence(inputs, (result, verdict) => {
      expect(result.status).toBe(passed ? 0 : 1)
      expect(result.stderr).toBe('')
      expect(verdict.passed).toBe(passed)
      expect(verdict.checks.filter(check => !check.passed).map(check => check.name)).toEqual(passed ? [] : [name])
      expect(verdict.metrics[name]).toMatchObject({ n: 100, max: sentinelMs, over50MsFraction: sentinelCount / 100,
        unusableDurationSamples: sentinelCount, usableMaximumMs: 1 })
    })
  },
)

test.each([
  ['duplicate frame capture', inputs => {
    const rows = inputs['final/measurements.json'].observations
    rows.push(rows.find(item => item.name === 'scroll-frames'))
  }, 'duplicate required measurement: scroll-frames'],
  ['mixed restart processes', inputs => {
    const events = inputs['recovery/measurements.json'].observations.find(item => item.name === 'restart-1').value.lifecycle
    events.push({ ...events[0], processStartUptimeMs: 200 })
  }, 'AppState launch or process changed'],
  ['bootstrap-only startup', inputs => {
    delete inputs['startup-qualified/measurements.json'].observations[0].value.startupPhase
  }, 'Startup needs a committed fonts-ready navigation root'],
  ['fonts-pending startup', inputs => {
    inputs['startup-qualified/measurements.json'].observations[0].value.fontsReady = false
  }, 'Startup needs a committed fonts-ready navigation root'],
  ['legacy startup with no proof of font loading', inputs => {
    delete inputs['startup-qualified/measurements.json'].observations[0].value.fontsLoaded
  }, 'Startup needs a committed fonts-ready navigation root'],
  ['interrupted startup', inputs => {
    inputs['startup-qualified/measurements.json'].observations[0].value.startupInterrupted = true
  }, 'Startup must be uninterrupted'],
  ['relaxed latency budget', inputs => { inputs['final/measurements.json'].protocol.acceptance.uiFirstPageP95Ms = 999999 },
    'Receipt acceptance budgets do not match the C4 policy'],
  ['matching empty snapshots', inputs => {
    for (const name of ['install/preservation-before.json', 'preservation/preservation-final.json']) {
      inputs[name].files = []
      inputs[name].manifestSha256 = createHash('sha256').update('[]').digest('hex')
    }
  }, 'No original database was hashed'],
])('C4 CLI cannot certify invalid evidence: %s', (_name, mutate, message) => {
  const inputs = c4EvidenceFixture()
  mutate(inputs)
  withC4Evidence(inputs, (result, verdict) => {
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(message)
    expect(verdict).toBeUndefined()
  })
})

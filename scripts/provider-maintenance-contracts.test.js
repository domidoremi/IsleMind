const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const yaml = require('yaml')
const semver = require('semver')
const runner = require('./provider-compatibility-tests')
const audit = require('./dependency-advisory-audit')
const benchmark = require('./provider-performance-baseline')

const root = path.resolve(__dirname, '..')
const ledger = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/provider-maintenance-ledger.json'), 'utf8'))
// Individual advisory fixtures need an instant inside the reviewed window.
// The ledger contract separately checks overdue records against the clock.
const now = Math.max(...ledger.security.exceptions.map(value => Date.parse(value.reviewedAt))) + 60 * 60 * 1000
const directories = []
const clone = value => JSON.parse(JSON.stringify(value))

function temporary() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'islemind-maintenance-contract-'))
  directories.push(directory)
  return directory
}

afterEach(() => {
  jest.restoreAllMocks()
  for (const directory of directories.splice(0)) {
    const resolved = fs.realpathSync(directory)
    if (fs.lstatSync(directory).isSymbolicLink() || path.dirname(resolved) !== fs.realpathSync(os.tmpdir())
      || !path.basename(resolved).startsWith('islemind-maintenance-contract-')) throw new Error('Unsafe contract-fixture cleanup')
    fs.rmSync(resolved, { recursive: true, force: true })
  }
})

describe('independent offline regression runner', () => {
  test('discovers the complete safe inventory and refuses duplicate or incomplete discovery', () => {
    expect(runner.discoverFocuses()).toEqual(ledger.regression.offlineFocuses)
    expect(runner.discoverFocuses().length).toBeGreaterThanOrEqual(62)
    expect(runner.discoverFocuses()).not.toContain('provider-runtime-android')
    expect(() => runner.discoverFocuses('async function runFocused() { if (focus === "../escape") {} }')).toThrow()
    const source = fs.readFileSync(path.join(__dirname, 'provider-intelligence-tests.js'), 'utf8')
    expect(() => runner.discoverFocuses(source + "\nif (focus === 'provider-activation') {}")).toThrow(/duplicate/i)
  })

  test('continues every process and requires stdout completion plus a successful exit', () => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const execute = jest.fn()
      .mockReturnValueOnce({ status: 1, stdout: 'provider-intelligence tests passed\n', stderr: '' })
      .mockReturnValueOnce({ status: 0, stdout: '', stderr: 'provider-intelligence tests passed\n' })
      .mockReturnValueOnce({ status: 0, stdout: 'provider-intelligence tests passed\r\n', stderr: '' })
    const directory = path.join(temporary(), 'reports')
    const result = runner.run({ focuses: ['provider-first', 'provider-second', 'provider-third'], execute, reportDir: directory })
    expect(result.summary).toEqual({ total: 3, passed: 1, failed: 2 })
    expect(execute).toHaveBeenCalledTimes(3)
    expect(new Set(execute.mock.calls.map(call => call[1].at(-1))).size).toBe(3)
    expect(fs.readdirSync(directory).sort()).toEqual(['provider-first.log', 'provider-second.log', 'provider-third.log', 'results.json', 'source-fingerprints.json'])
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'results.json'))).sourceStable).toBe(true)
    expect(() => runner.run({ focuses: ['provider-fourth'], execute, reportDir: directory })).toThrow(/preserved/i)
  })

  test.each([[], ['provider-a', 'provider-a'], ['../escape'], ['provider/escape'], [null]].map(value => [value]))(
    'rejects an unsafe explicit focus array before dispatch: %j', focuses => {
      const execute = jest.fn()
      expect(() => runner.run({ focuses, execute })).toThrow()
      expect(execute).not.toHaveBeenCalled()
    })

  test('removes credentials, proxies and inherited runtime options from the child environment', () => {
    const environment = runner.isolatedEnvironment({ PATH: 'fixture-path', SystemRoot: 'fixture-system',
      OPENAI_API_KEY: 'synthetic-do-not-use', HTTP_PROXY: 'synthetic-proxy', NODE_OPTIONS: '--inspect' })
    expect(environment.PATH).toBe('fixture-path')
    expect(environment.OPENAI_API_KEY).toBeUndefined()
    expect(environment.HTTP_PROXY).toBeUndefined()
    expect(environment.NODE_OPTIONS).toContain('offline-provider-test-guard.js')
    expect(environment.NODE_OPTIONS).not.toContain('--inspect')
  })

  test('blocks default remote fetch/socket access and propagates the guard into children', () => {
    const source = `
      const assert = require('node:assert/strict');
      (async () => {
        await assert.rejects(fetch('https://provider.example.invalid'), /PROVIDER_TEST_OFFLINE/);
        assert.throws(() => require('node:net').connect({host:'provider.example.invalid',port:443}), /PROVIDER_TEST_OFFLINE/);
        const child = require('node:child_process').spawnSync(process.execPath, ['-e',
          "fetch('https://provider.example.invalid').catch(e => console.log(e.message))"],
          {encoding:'utf8', windowsHide:true});
        assert.equal(child.status, 0);
        assert.match(child.stdout, /PROVIDER_TEST_OFFLINE/);
      })().catch(e => { console.error(e); process.exitCode=1; });
    `
    const result = spawnSync(process.execPath, ['-e', source], { cwd: root, env: runner.isolatedEnvironment(),
      encoding: 'utf8', timeout: 10000, windowsHide: true })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
  })

  test('binds offline evidence to source fingerprints without dotenv or verification receipts', () => {
    const identity = runner.sourceIdentity()
    expect(identity.revision).toMatch(/^[a-f0-9]{40}$/)
    expect(identity.inputDigestSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(identity.fingerprints['src/modules/providers/providerStreamLifecycle.ts']).toMatch(/^[a-f0-9]{64}$/)
    expect(identity.inputCount).toBe(Object.keys(identity.fingerprints).length)
    expect(Object.keys(identity.fingerprints).some(file => /(^|\/)(?:\.env|node_modules|test-evidence)/.test(file))).toBe(false)
    expect(identity.fingerprints['scripts/fixtures/provider-maintenance-ledger.json']).toBeUndefined()
  })

  function sourceExecutor(directory, inventory = 'fixture.ts\0') {
    return jest.fn((_command, args) => ({ status: 0, stdout: args[0] === 'ls-files' ? inventory
      : args[1] === '--show-toplevel' ? directory : 'a'.repeat(40) }))
  }

  test('fingerprints a nonempty inventory only from its matching real Git worktree', () => {
    const directory = temporary()
    fs.writeFileSync(path.join(directory, 'fixture.ts'), 'synthetic source')
    const execute = sourceExecutor(directory, 'fixture.ts\0fixture.ts\0scripts/fixtures/provider-maintenance-ledger.json\0')
    const identity = runner.sourceIdentity({ root: directory, execute })
    expect(identity.revision).toBe('a'.repeat(40))
    expect(identity.inputCount).toBe(1)
    expect(identity.fingerprints).toEqual({ 'fixture.ts': createHash('sha256').update('synthetic source').digest('hex') })
    expect(execute.mock.calls[0][1]).toEqual(['rev-parse', '--show-toplevel'])
    expect(execute.mock.calls.every(call => call[2].cwd === fs.realpathSync(directory))).toBe(true)
  })

  test('refuses to bind a nested source snapshot to its parent Git worktree', () => {
    const directory = temporary(), nested = path.join(directory, 'snapshot')
    fs.mkdirSync(nested)
    const execute = sourceExecutor(directory)
    expect(() => runner.sourceIdentity({ root: nested, execute })).toThrow(/source root.*worktree root/i)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test.each(['', 'scripts/fixtures/provider-maintenance-ledger.json\0'])(
    'refuses an empty effective source inventory: %j', inventory => {
      const directory = temporary(), execute = sourceExecutor(directory, inventory)
      expect(() => runner.sourceIdentity({ root: directory, execute })).toThrow(/empty source inventory/i)
    })

  test.each([0, 1, 2])('rejects failure of Git source-identity command %i', failureIndex => {
    const directory = temporary(), execute = sourceExecutor(directory)
    const success = execute.getMockImplementation()
    execute.mockImplementation((...args) => execute.mock.calls.length - 1 === failureIndex
      ? { status: 1, stdout: '', stderr: 'synthetic Git failure' } : success(...args))
    expect(() => runner.sourceIdentity({ root: directory, execute })).toThrow(/Cannot bind provider regression evidence/i)
  })

  test('preserves source drift evidence without accepting green process exits as final verification', () => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const source = { revision: 'a'.repeat(40), inputDigestSha256: 'b'.repeat(64), inputCount: 1,
      fingerprints: { 'src/fixture.ts': 'c'.repeat(64) } }
    const identifySource = jest.fn().mockReturnValueOnce(source)
      .mockReturnValueOnce({ ...source, inputDigestSha256: 'd'.repeat(64) })
    const directory = path.join(temporary(), 'reports')
    const execute = jest.fn().mockReturnValue({ status: 0, stdout: 'provider-intelligence tests passed\n', stderr: '' })
    const result = runner.run({ focuses: ['provider-fixture'], execute, identifySource, reportDir: directory })
    expect(result.summary).toEqual({ total: 1, passed: 1, failed: 0 })
    expect(result.sourceStable).toBe(false)
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'results.json'))).sourceStable).toBe(false)
    expect(fs.existsSync(path.join(directory, 'source-after-drift.json'))).toBe(true)
  })
})

function reviewFixture() {
  const exception = clone(ledger.security.exceptions[0])
  const name = exception.package
  return { ledger: { security: { exceptions: [exception] } },
    inventory: { versions: { [name]: exception.versions }, consumers: { [name]: exception.expectedConsumers } },
    patches: { [`${name}@${exception.versions[0]}`]: exception.patch }, directImports: { [name]: [] }, now,
    raw: { [name]: [{ url: `https://github.com/advisories/${exception.id}`,
      severity: exception.severity, vulnerable_versions: exception.versions.map(version => `=${version}`).join(' || ') }] } }
}

describe('exact advisory review and isolation', () => {
  test('retains a visible advisory under a scoped, expiring mitigation rather than claiming a clean scan', () => {
    const fixture = reviewFixture(), result = audit.evaluateAdvisories(fixture.raw, fixture)
    expect(result.passed).toBe(true)
    const exception = fixture.ledger.security.exceptions[0]
    expect(result.reviewed).toMatchObject([{ decision: 'time-bounded-exception',
      package: exception.package, version: exception.versions[0] }])
  })

  test('verifies a named partial backport while keeping other versions explicitly unpatched', () => {
    const fixture = reviewFixture()
    const exception = fixture.ledger.security.exceptions[0]
    const version = exception.versions[0]
    exception.versions.push('0.0.1')
    exception.scope = 'unpatched-tooling-static-review'
    exception.patch.version = version
    fixture.raw[exception.package][0].vulnerable_versions = '*'
    expect(audit.evaluateAdvisories(fixture.raw, fixture).passed).toBe(true)
    exception.scope = 'mitigated-tooling-static-review'
    expect(audit.evaluateAdvisories(fixture.raw, fixture).passed).toBe(false)
    exception.scope = 'unpatched-tooling-static-review'
    exception.patch.version = '0.0.1'
    expect(audit.evaluateAdvisories(fixture.raw, fixture).passed).toBe(false)
  })

  test.each(['unknown-id', 'unknown-version', 'severity-drift', 'expired', 'patch-tampered', 'registration-missing',
    'new-consumer', 'production-import', 'owner-missing'])('fails closed for %s', problem => {
    const fixture = reviewFixture(), exception = fixture.ledger.security.exceptions[0]
    const name = exception.package, version = exception.versions[0]
    const advisory = fixture.raw[name][0]
    if (problem === 'unknown-id') advisory.url = 'https://github.com/advisories/GHSA-abcd-abcd-abcd'
    if (problem === 'unknown-version') { fixture.inventory.versions[name] = ['0.0.1']; advisory.vulnerable_versions = '*' }
    if (problem === 'severity-drift') advisory.severity = 'critical'
    if (problem === 'expired') fixture.now = Date.parse(exception.expiresAt)
    if (problem === 'patch-tampered') fixture.patches[`${name}@${version}`] = { ...exception.patch, sha256: '0'.repeat(64) }
    if (problem === 'registration-missing') fixture.patches = {}
    if (problem === 'new-consumer') fixture.inventory.consumers[name] = [...exception.expectedConsumers, 'runtime-parent@1.0.0']
    if (problem === 'production-import') fixture.directImports[name] = ['src/runtime.ts']
    if (problem === 'owner-missing') exception.owner = ''
    expect(audit.evaluateAdvisories(fixture.raw, fixture).passed).toBe(false)
  })

  test('keeps findings visible when a matching exception has malformed versions', () => {
    const fixture = reviewFixture()
    fixture.ledger.security.exceptions[0].versions = undefined

    const result = audit.evaluateAdvisories(fixture.raw, fixture)

    expect(result.passed).toBe(false)
    expect(result.reviewed).toMatchObject([{ decision: 'needs-review' }])
  })

  test.each([null, [], { error: 'network problem' }, { unknown: [] },
    { deepmerge: [{ url: 'https://example.invalid/GHSA-abcd-abcd-abcd', severity: 'low', vulnerable_versions: '*' }] }]
    .map(value => [value]))(
    'does not turn malformed registry output into success: %j', raw => {
      expect(() => audit.evaluateAdvisories(raw, reviewFixture())).toThrow()
    })

  test('checks dates and patch integrity even when the scanner no longer reports that exception', () => {
    const fixture = reviewFixture()
    fixture.now = Date.parse(fixture.ledger.security.exceptions[0].expiresAt)
    const result = audit.evaluateAdvisories(fixture.raw, fixture)
    expect(result.passed).toBe(false)
    expect(result.reviewed).toMatchObject([{ decision: 'needs-review' }])
    expect(result.reviewed[0]).not.toHaveProperty('expiresAt')
  })

  test('copies only reviewed manifests, lockfile and patches, never dotenv or lifecycle source', () => {
    const collected = audit.collectInputs(root), container = temporary()
    const directory = audit.materializeSnapshot(container, collected.inputs)
    expect(fs.readdirSync(directory).sort()).toEqual(['.npmrc', 'bun.lock', 'bunfig.toml', 'package.json', 'patches'])
    expect(fs.existsSync(path.join(directory, '.env'))).toBe(false)
    expect(fs.existsSync(path.join(directory, 'scripts'))).toBe(false)
    expect(fs.readFileSync(path.join(directory, 'bun.lock'))).toEqual(fs.readFileSync(path.join(root, 'bun.lock')))
    expect(fs.existsSync(path.join(container, 'animal-island-ui/package.json'))).toBe(true)
  })

  test('uses an empty credential-free profile and ignores inherited auth/proxy/runtime configuration', () => {
    const environment = audit.auditEnvironment(temporary(), { PATH: 'fixture-path', OPENAI_API_KEY: 'synthetic',
      NPM_TOKEN: 'synthetic', NODE_OPTIONS: '--inspect', HTTPS_PROXY: 'synthetic', HOME: 'inherited-profile' })
    expect(environment.PATH).toBe('fixture-path')
    expect(environment.HOME).not.toBe('inherited-profile')
    expect(environment.NPM_CONFIG_USERCONFIG).toContain('.npmrc')
    for (const key of ['OPENAI_API_KEY', 'NPM_TOKEN', 'NODE_OPTIONS', 'HTTPS_PROXY']) expect(environment[key]).toBeUndefined()
  })

  test('reports scanner/network failure and preserves failure evidence instead of accepting empty output', () => {
    const directory = path.join(temporary(), 'report')
    const execute = jest.fn().mockReturnValueOnce({ status: 0, stdout: ledger.toolchain.bun, stderr: '' })
      .mockReturnValueOnce({ status: 1, stdout: '{}', stderr: 'audit request failed' })
    const report = audit.runAudit({ root, reportDir: directory, execute, now })
    expect(report.passed).toBe(false)
    expect(report.issues.join(' ')).toMatch(/scanner error/i)
    expect(JSON.parse(fs.readFileSync(path.join(directory, 'report.json'))).passed).toBe(false)
    expect(() => audit.runAudit({ root, reportDir: directory, execute, now })).toThrow(/preserved/i)
    expect(execute.mock.calls[1][2].env.NODE_OPTIONS).toBeUndefined()
    expect(execute.mock.calls[1][2].cwd).not.toBe(root)
  })

  test('rejects scanner version drift before submitting an audit', () => {
    const execute = jest.fn().mockReturnValue({ status: 0, stdout: '9.9.9', stderr: '' })
    const report = audit.runAudit({ root, reportDir: path.join(temporary(), 'report'), execute, now })
    expect(report.passed).toBe(false)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  test.each([
    [0, '{}', true],
    [1, '{}', false],
    [1, '<html>not an audit</html>', false],
    [2, '{}', false],
  ])('validates scanner status %s and raw response %s together', (status, stdout, expected) => {
    const execute = jest.fn().mockReturnValueOnce({ status: 0, stdout: ledger.toolchain.bun, stderr: '' })
      .mockReturnValueOnce({ status, stdout, stderr: '' })
    const report = audit.runAudit({ root, reportDir: path.join(temporary(), 'report'), execute, now })
    expect(report.passed).toBe(expected)
  })

  test('refuses recursive cleanup of a non-audit directory', () => {
    const directory = temporary()
    expect(() => audit.removeSnapshot(directory, os.tmpdir())).toThrow(/Refusing recursive cleanup/)
    expect(fs.existsSync(directory)).toBe(true)
  })

  test('detects direct production imports while excluding test fixtures', () => {
    const directory = temporary()
    fs.mkdirSync(path.join(directory, 'src')); fs.mkdirSync(path.join(directory, 'app'))
    fs.writeFileSync(path.join(directory, 'src/runtime.ts'), "import { z } from 'zod/v4'")
    fs.writeFileSync(path.join(directory, 'src/runtime.test.ts'), "require('glob')")
    expect(audit.directProductionImports(directory, ['zod', 'glob'])).toEqual({ zod: ['src/runtime.ts'], glob: [] })
  })
})

function hostFixture() {
  const latencySamplesMs = Array(30).fill(10), memorySamples = Array.from({ length: 30 },
    () => ({ rssBefore: 10000, rssAfter: 10000, heapUsedBefore: 5000, heapUsedAfter: 5000 }))
  return { schema: benchmark.SCHEMA, scope: 'host-synthetic-not-android', nativeQualified: false,
    environment: { platform: 'fixture', nodeVersion: 'fixture' }, conditions: { samples: 30, warmups: 5 },
    scenarios: [{ id: 'fixture', scale: { events: 1000 }, latencySamplesMs, ...benchmark.summarize(latencySamplesMs),
      memorySamples, maxObservedRssBytes: 10000, maxObservedHeapUsedBytes: 5000 }] }
}

function nativeFixture() {
  return { schema: benchmark.NATIVE_SCHEMA,
    source: { revision: 'a'.repeat(40), apkSha256: 'b'.repeat(64), signingCertificateSha256: 'c'.repeat(64), inputFingerprintSha256: 'd'.repeat(64) },
    device: { serial: 'synthetic-not-a-real-device', model: 'fixture', osBuild: 'fixture', abi: 'fixture' },
    conditions: { historyMessages: 10000, usageRecords: 10000, streamEvents: 1000, refreshRateHz: 60, fontScale: 1,
      memorySampler: 'synthetic fixture; not actual device evidence', memorySampleIntervalMs: 100 },
    scenarios: benchmark.nativeScenarioIds.map(id => ({ id, latencySamplesMs: Array(30).fill(10), peakMemoryBytes: 1024 })),
    evidence: [{ path: 'raw.txt', sha256: audit.sha256('synthetic raw fixture') }] }
}

describe('performance evidence boundaries', () => {
  test('computes nearest-rank p50/p95 from at least thirty raw samples', () => {
    expect(benchmark.summarize(Array.from({ length: 30 }, (_, index) => index + 1)))
      .toMatchObject({ count: 30, p50Ms: 15, p95Ms: 29, percentileMethod: 'nearest-rank' })
    expect(() => benchmark.summarize(Array(29).fill(1))).toThrow()
    expect(() => benchmark.summarize([...Array(29).fill(1), NaN])).toThrow()
    expect(() => benchmark.workload(10001, 10000)).toThrow()
  })

  test('compares p95 and observed memory only under matching conditions', () => {
    const baseline = hostFixture(), current = clone(baseline)
    expect(benchmark.compareHostReports(current, baseline).passed).toBe(true)
    current.scenarios[0].latencySamplesMs = Array(30).fill(11.1)
    Object.assign(current.scenarios[0], benchmark.summarize(current.scenarios[0].latencySamplesMs))
    expect(benchmark.compareHostReports(current, baseline).passed).toBe(false)
    current.environment.platform = 'another-host'
    expect(() => benchmark.compareHostReports(current, baseline)).toThrow(/not comparable/)
    const reordered = clone(baseline)
    reordered.conditions = { warmups: 5, samples: 30 }
    expect(benchmark.compareHostReports(reordered, baseline).passed).toBe(true)
    const memoryRegression = clone(baseline)
    memoryRegression.scenarios[0].memorySamples.forEach(value => { value.rssAfter = 11101 })
    memoryRegression.scenarios[0].maxObservedRssBytes = 11101
    expect(benchmark.compareHostReports(memoryRegression, baseline).passed).toBe(false)
  })

  test('rejects statistics that do not match raw latency or memory measurements', () => {
    const report = hostFixture()
    report.scenarios[0].p95Ms = 1
    expect(() => benchmark.validateHostReport(report)).toThrow(/raw samples/)
    report.scenarios[0].p95Ms = 10
    report.scenarios[0].maxObservedRssBytes = 1
    expect(() => benchmark.validateHostReport(report)).toThrow(/raw samples/)
  })

  test.each(['missing-identity', 'too-few-samples', 'missing-memory', 'missing-scenario', 'escaped-evidence'])(
    'rejects incomplete native receipts: %s', problem => {
      const receipt = nativeFixture()
      if (problem === 'missing-identity') receipt.source.apkSha256 = ''
      if (problem === 'too-few-samples') receipt.scenarios[0].latencySamplesMs.pop()
      if (problem === 'missing-memory') receipt.conditions.memorySampleIntervalMs = 0
      if (problem === 'missing-scenario') receipt.scenarios.pop()
      if (problem === 'escaped-evidence') receipt.evidence[0].path = '../outside'
      expect(benchmark.validateNativeReceipt(receipt).validContract).toBe(false)
    })

  test('validates raw evidence digests without certifying a real device or release', () => {
    const directory = temporary(), receipt = nativeFixture()
    fs.writeFileSync(path.join(directory, 'raw.txt'), 'synthetic raw fixture')
    const result = benchmark.validateNativeEvidence(receipt, directory)
    expect(result.validContract).toBe(true)
    expect(result.qualification).toContain('still required')
    receipt.evidence[0].sha256 = 'e'.repeat(64)
    expect(benchmark.validateNativeEvidence(receipt, directory).validContract).toBe(false)
  })

  test('rejects duplicate and malformed native scenario/evidence entries without accepting a partial inventory', () => {
    const receipt = nativeFixture()
    receipt.scenarios[0] = null
    expect(benchmark.validateNativeReceipt(receipt).validContract).toBe(false)
    receipt.scenarios = nativeFixture().scenarios
    receipt.evidence.push(clone(receipt.evidence[0]))
    expect(benchmark.validateNativeReceipt(receipt).validContract).toBe(false)
  })

  test('runs the real host parser and Usage logic, records thirty samples and refuses evidence overwrite', () => {
    const directory = temporary(), file = path.join(directory, 'performance.json')
    const loaderGuard = path.join(directory, 'host-loader-guard.cjs')
    fs.writeFileSync(loaderGuard, `const Module = require('node:module')
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  const filename = Module._resolveFilename(request, parent, isMain)
  if (/provider-intelligence-tests|expo-speech|expo-modules-core|[\\\\/]services[\\\\/]speech\\.ts$/.test(filename)) {
    throw new Error('Host benchmark must not load unrelated native/test entry: ' + filename)
  }
  return originalLoad.apply(this, arguments)
}
`, 'utf8')
    const args = ['--expose-gc', '--require', loaderGuard,
      path.join(__dirname, 'provider-performance-baseline.js'), '--samples=30', `--report=${file}`]
    const result = spawnSync(process.execPath, args, { cwd: root, env: runner.isolatedEnvironment(),
      encoding: 'utf8', timeout: 120000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
    expect(result.error).toBeUndefined()
    if (result.status !== 0) throw new Error(result.stderr || result.stdout)
    const report = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(benchmark.validateHostReport(report).scenarios).toHaveLength(4)
    expect(report.scenarios.map(value => value.id)).toEqual(['chat-sse', 'responses-sse', 'usage-summary', 'usage-snapshot'])
    expect(report.conditions).toMatchObject({ samples: 30, warmups: 5 })
    for (const scenario of report.scenarios) {
      expect(scenario.latencySamplesMs).toHaveLength(30)
      expect(scenario.memorySamples).toHaveLength(30)
    }
    expect(Object.keys(report.inputFingerprints)).not.toContain('scripts/provider-intelligence-tests.js')
    expect(report.inputFingerprints['src/modules/providers/providerStreamParsing.ts']).toMatch(/^[a-f0-9]{64}$/)
    expect(report.inputFingerprints['src/modules/diagnostics/application/usageStatistics.ts']).toMatch(/^[a-f0-9]{64}$/)
    expect(report.nativeQualified).toBe(false)
    expect(report.conditions.memorySampling).toContain('misses in-operation peaks')
    const repeat = spawnSync(process.execPath, args, { cwd: root, env: runner.isolatedEnvironment(),
      encoding: 'utf8', timeout: 10000, windowsHide: true })
    expect(repeat.status).not.toBe(0)
    expect(repeat.stderr).toContain('preserved')
  }, 150000)
})

describe('visible maintenance and PR/manual gates', () => {
  test('retains every original audited focus and the individual disposition of all fourteen initial failures', () => {
    expect(ledger.regression.originalAuditedFocuses).toHaveLength(58)
    expect(new Set(ledger.regression.originalAuditedFocuses).size).toBe(58)
    expect(ledger.regression.originalAuditedFocuses.every(focus => runner.discoverFocuses().includes(focus))).toBe(true)
    expect(ledger.regression.originalFailureTriage).toHaveLength(14)
    expect(new Set(ledger.regression.originalFailureTriage.map(value => value.focus)).size).toBe(14)
    for (const entry of ledger.regression.originalFailureTriage) {
      expect(ledger.regression.originalAuditedFocuses).toContain(entry.focus)
      expect(entry).toMatchObject({ classification: expect.any(String), decision: expect.any(String),
        status: expect.any(String), owner: expect.any(String) })
    }
  })

  test('keeps original reviews and distinguishes upgrades, withdrawals and active mitigations', () => {
    const dispositions = ledger.security.advisoryDispositions
    const resolved = [...ledger.security.resolvedOriginalAdvisories, ...ledger.security.resolvedFollowupAdvisories]
    const ids = [...resolved, ...ledger.security.withdrawnAdvisories, ...ledger.security.notAffectedAdvisories,
      ...ledger.security.exceptions.map(value => value.id)]
    expect(dispositions.map(value => value.id).sort()).toEqual([...new Set(ids)].sort())
    expect(dispositions.filter(value => value.original)).toHaveLength(12)
    const collected = audit.collectInputs(root)
    for (const entry of dispositions) {
      expect(entry.currentVersions).toEqual(collected.inventory.versions[entry.package])
      expect(entry.lockedConsumers).toEqual(collected.inventory.consumers[entry.package])
      expect(entry.advisoryUrl).toBe(`https://github.com/advisories/${entry.id}`)
      expect(entry.regressionFiles.every(file => fs.existsSync(path.join(root, file)))).toBe(true)
      expect(entry.reachability).toEqual({ native: expect.any(String), web: expect.any(String), build: expect.any(String) })
      expect(entry.owner && entry.entryPoint && entry.limitations).toBeTruthy()
      expect(Number.isFinite(Date.parse(entry.nextReview))).toBe(true)
      if (resolved.includes(entry.id)) {
        if (entry.upgradeKind === 'coordinated-major-adapter') {
          expect(entry.status).toBe('resolved-by-coordinated-upgrade')
          expect(['css-what', 'domutils']).toContain(entry.package)
          expect(entry.regressionFiles).toContain('scripts/svg-css-compatibility.cjs')
          expect(collected.patches['react-native-svg@15.15.4'].file).toBe('patches/react-native-svg@15.15.4.patch')
        } else {
          expect(entry.status).toBe('resolved-by-compatible-upgrade')
        }
      } else if (ledger.security.notAffectedAdvisories.includes(entry.id)) {
        expect(entry.status).toBe('not-affected-upstream-range-correction')
        expect(semver.validRange(entry.upstreamAffectedRange)).toBeTruthy()
        expect(entry.currentVersions.every(version => !semver.satisfies(version, entry.upstreamAffectedRange))).toBe(true)
        expect(entry.upstreamWithdrawn).toBe(false)
        expect(entry.officialSources.length).toBeGreaterThanOrEqual(2)
        expect(entry.officialSources.every(source => source.status === 200 && /^[a-f0-9]{64}$/.test(source.sha256))).toBe(true)
      } else if (ledger.security.withdrawnAdvisories.includes(entry.id)) {
        expect(entry.status).toBe('withdrawn-upstream')
        expect(Number.isFinite(Date.parse(entry.withdrawnAt))).toBe(true)
      } else {
        const exception = ledger.security.exceptions.find(value => value.id === entry.id)
        expect(entry.affectedLockedVersions).toEqual(exception.versions)
        expect(entry.expiresAt).toBe(exception.expiresAt)
        expect(entry.scope).toBe(exception.scope)
      }
    }
  })

  test('keeps all finding/goal owners, dated sources and explicit external boundaries visible', () => {
    expect(ledger.findings.map(value => value.id)).toEqual(Array.from({ length: 8 }, (_, index) => `F0${index + 1}`))
    expect(ledger.goals.map(value => value.id)).toEqual(Array.from({ length: 9 }, (_, index) => `G${index + 1}`))
    expect([...ledger.findings, ...ledger.goals].every(value => value.owner && value.status)).toBe(true)
    expect(Object.values(ledger.boundaries).every(value => value === false)).toBe(true)
    expect(ledger.externalValidation.liveSmoke.approved).toBe(false)
    expect(ledger.externalValidation.release.qualified).toBe(false)
    expect(ledger.performance.nativeQualified).toBe(false)
    expect(ledger.performance.minimumSamples).toBeGreaterThanOrEqual(30)
    expect(ledger.sources.every(value => value.scope && Number.isFinite(Date.parse(value.reviewedAt)))).toBe(true)
    expect(fs.existsSync(path.join(root, ledger.documentation))).toBe(true)
    expect(ledger.upstreamObservations.every(value => value.status === 'live-evidence-needed'
      && ledger.sources.some(source => source.id === value.source))).toBe(true)
    expect(Number.isFinite(Date.parse(ledger.nextReview))).toBe(true)
  })

  test.each(['current clock', 'review deadline'])('marks overdue advisory exceptions for review at the %s', (scenario) => {
    const currentTime = scenario === 'review deadline'
      ? Math.max(Date.now(), Math.min(...ledger.security.exceptions.flatMap(exception =>
        [Date.parse(exception.nextReview), Date.parse(exception.expiresAt)])))
      : Date.now()
    const collected = audit.collectInputs(root)
    const overdueExceptions = ledger.security.exceptions.filter(exception =>
      Date.parse(exception.nextReview) <= currentTime || Date.parse(exception.expiresAt) <= currentTime)
    const overdueKeys = new Set(overdueExceptions.map(exception => `${exception.id}:${exception.package}`))
    const raw = Object.fromEntries(ledger.security.exceptions.reduce((packages, exception) => {
      const advisories = packages.get(exception.package) ?? []
      advisories.push({
        url: `https://github.com/advisories/${exception.id}`,
        severity: exception.severity,
        vulnerable_versions: exception.versions.map(version => `=${version}`).join(' || '),
      })
      packages.set(exception.package, advisories)
      return packages
    }, new Map()))

    // A refreshed ledger can legitimately have no overdue records today.
    // The deadline case must still exercise rejection exactly when review expires.
    if (scenario === 'review deadline') expect(overdueExceptions.length).toBeGreaterThan(0)

    const result = audit.evaluateAdvisories(raw, {
      ...collected,
      now: currentTime,
      directImports: audit.directProductionImports(root, ledger.security.exceptions.map(value => value.package)),
    })

    expect(result.passed).toBe(overdueExceptions.length === 0)
    const expectedIssues = overdueExceptions.flatMap(exception => [
      `Expired, overdue, or invalid review dates: ${exception.id}:${exception.package}`,
      ...exception.versions.map(version =>
        `Unreviewed advisory/version/severity: ${exception.id}:${exception.package}@${version}`),
    ]).sort()
    expect(result.issues.sort()).toEqual(expectedIssues)
    for (const exception of ledger.security.exceptions) {
      expect(result.reviewed).toContainEqual(expect.objectContaining({
        id: exception.id,
        package: exception.package,
        decision: overdueKeys.has(`${exception.id}:${exception.package}`) ? 'needs-review' : 'time-bounded-exception',
      }))
    }
  })

  test('uses exactly twenty current SQLite paths, not archive/filter targets', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
    const command = manifest.scripts['test:sqlite']
    const targets = command.split(' ').filter(value => value.startsWith('./src/'))
    expect(targets).toEqual(ledger.regression.sqliteTargets)
    expect(targets).toHaveLength(20)
    expect([...manifest.jest.testPathIgnorePatterns].sort()).toEqual(targets.map(value => value.slice(2).replace(/\.test\.ts$/, '\\.test\\.ts$')).sort())
    expect(targets.every(value => fs.existsSync(path.join(root, value)))).toBe(true)
    expect(command).toContain('--no-env-file')
    expect(command).toContain('--preload ./scripts/offline-provider-test-guard.js')
    expect(command).not.toMatch(/archive|--filter/)
  })

  test('dispatches Bun native tests with the SQLite flags rather than recursively running the package test script', () => {
    const directory = temporary()
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
      private: true, scripts: { test: 'echo PACKAGE_TEST_SCRIPT_SENTINEL && exit 79' },
    }))
    fs.writeFileSync(path.join(directory, 'preload.js'),
      `globalThis.ISLEMIND_PRELOAD_SENTINEL = true; require(${JSON.stringify(path.join(root, 'scripts/offline-provider-test-guard.js'))});`)
    fs.writeFileSync(path.join(directory, 'dispatch.test.js'), `
      const {test, expect} = require('bun:test');
      test('SQLite native test dispatch', async () => {
        expect(globalThis.ISLEMIND_PRELOAD_SENTINEL).toBe(true);
        await expect(fetch('https://provider.example.invalid')).rejects.toThrow('PROVIDER_TEST_OFFLINE');
      });
    `)
    const env = runner.isolatedEnvironment()
    const version = spawnSync('bun', ['--version'], { cwd: directory, env, encoding: 'utf8', timeout: 10000, windowsHide: true })
    expect(version.error).toBeUndefined()
    expect(version.status).toBe(0)
    expect(version.stdout.trim()).toBe(ledger.toolchain.bun)
    const command = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts['test:sqlite'].split(' ')
    const args = command.slice(1, command.findIndex(value => value.startsWith('./src/')))
    expect(args.indexOf('test')).toBeLessThan(args.indexOf('--preload'))
    args[args.indexOf('--preload') + 1] = path.join(directory, 'preload.js')
    const result = spawnSync('bun', [...args, './dispatch.test.js'], {
      cwd: directory, env, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect((result.stdout || '') + (result.stderr || '')).toContain('SQLite native test dispatch')
    expect((result.stdout || '') + (result.stderr || '')).not.toContain('PACKAGE_TEST_SCRIPT_SENTINEL')
  })

  test('keeps the provider transport boundary and include-type dependency graph valid without weakening their gates', () => {
    const transport = spawnSync(process.execPath, [path.join(__dirname, 'architecture-boundary-audit.js')], {
      cwd: root, env: runner.isolatedEnvironment(), encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    })
    expect(transport.error).toBeUndefined()
    expect(transport.status).toBe(0)
    const boundary = JSON.parse(transport.stdout)
    expect(boundary.checks.find(value => value.id === 'provider-transport-boundary').status).toBe('passed')
    const graph = spawnSync(process.execPath, [path.join(__dirname, 'architecture-dependency-audit.js'), '--include-type', '--gate'], {
      cwd: root, env: runner.isolatedEnvironment(), encoding: 'utf8', timeout: 15000, windowsHide: true,
    })
    expect(graph.error).toBeUndefined()
    expect(graph.status).toBe(0)
    expect(graph.stdout).toContain('cycles=0')
  })

  test('runs the live-plan self-test in standalone Node with transitive source aliases and no live credentials', () => {
    const result = spawnSync(process.execPath, [
      path.join(__dirname, 'provider-compatibility-live-smoke-plan.js'), '--self-test',
    ], { cwd: root, env: runner.isolatedEnvironment(), encoding: 'utf8', timeout: 30000, windowsHide: true })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Provider compatibility live smoke plan self-test passed')
  })

  test('wires safe PR/manual jobs and evidence uploads without scheduling or publishing', () => {
    const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/provider-maintenance.yml'), 'utf8'))
    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'workflow_dispatch'])
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(Object.keys(workflow.jobs).sort()).toEqual(['advisories', 'offline'])
    for (const job of Object.values(workflow.jobs)) {
      expect(job.steps.find(value => value.uses?.startsWith('actions/setup-node')).with['node-version']).toBe(ledger.toolchain.node)
      expect(job.steps.find(value => value.uses?.startsWith('oven-sh/setup-bun')).with['bun-version']).toBe(ledger.toolchain.bun)
      expect(job.steps.find(value => value.uses?.startsWith('actions/checkout')).with['persist-credentials']).toBe(false)
      expect(job.steps.some(value => value.uses?.startsWith('actions/upload-artifact') && value.if === 'always()')).toBe(true)
    }
    const offline = workflow.jobs.offline.steps.map(value => value.run ?? '').join('\n')
    for (const entry of ['provider-compatibility-tests.js', 'provider-stream-lifecycle-tests.js', 'test:sqlite',
      'dependency-security-tests.js', 'jest/bin/jest.js', 'provider-performance-baseline.js',
      'architecture-dependency-audit.js --include-type --gate', 'architecture-boundary-audit.js',
      'provider-compatibility-live-smoke-plan.js --self-test', 'collect-provider-runtime-android.js --self-test']) {
      expect(offline).toContain(entry)
    }
    expect(workflow.jobs.advisories.steps.map(value => value.run ?? '').join('\n')).toContain('dependency-advisory-audit.js')
    expect(JSON.stringify(workflow)).not.toMatch(/pull_request_target|"schedule"|secrets\.|publish|adb install/)
  })
})

describe('Bun lockfile inventory formats', () => {
  function lockFixture(lockfileVersion) {
    return {
      lockfileVersion, configVersion: 0,
      workspaces: { '': { dependencies: { tooling: '1.0.0' } }, '../animal-island-ui': { dependencies: { foo: '1.2.3' } } },
      packages: {
        tooling: ['tooling@1.0.0', '', { dependencies: { '@scope/helper': '^2', foo: '^1' } }, 'sha512-fixture'],
        foo: ['foo@1.2.3', '', {}, 'sha512-fixture'],
        'legacy/foo': ['foo@1.2.2', '', {}, 'sha512-fixture'],
        '@scope/helper': ['@scope/helper@2.0.0', '', {}, 'sha512-fixture'],
        'animal-island-ui-rn': ['animal-island-ui-rn@workspace:../animal-island-ui'],
      },
    }
  }

  test.each([2, 3])('retains every exact version and consumer in supported format %s', format => {
    expect(audit.inventoryFromLock(JSON.stringify(lockFixture(format)))).toEqual({
      versions: { '@scope/helper': ['2.0.0'], foo: ['1.2.2', '1.2.3'], tooling: ['1.0.0'] },
      consumers: { '@scope/helper': ['tooling@1.0.0'], foo: ['tooling@1.0.0', 'workspace:../animal-island-ui'], tooling: ['workspace:.'] },
    })
  })

  test.each([undefined, null, 0, 1, 4, '2', '3'])('rejects an unsupported or mistyped format %s', format => {
    expect(() => audit.inventoryFromLock(JSON.stringify(lockFixture(format)))).toThrow(/Unsupported or incomplete/)
  })

  test.each([2, 3])('keeps malformed packages and non-registry versions fail closed in format %s', format => {
    const malformed = lockFixture(format)
    malformed.packages.tooling = null
    expect(() => audit.inventoryFromLock(JSON.stringify(malformed))).toThrow(/Malformed locked package/)
    const nonRegistry = lockFixture(format)
    nonRegistry.packages.tooling[0] = 'tooling@file:../unreviewed'
    expect(() => audit.inventoryFromLock(JSON.stringify(nonRegistry))).toThrow(/Non-registry version needs a separate review/)
  })
})

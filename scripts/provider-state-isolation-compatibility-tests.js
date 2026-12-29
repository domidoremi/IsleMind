const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { transformTypeScriptModule } = require('./node-ts-support')

const root = path.resolve(__dirname, '..')
const originalResolve = Module._resolveFilename

registerTypeScriptSupport()

const {
  PROVIDER_STATE_ISOLATION_COMPATIBILITY_EVAL_SCHEMA,
  PROVIDER_STATE_ISOLATION_COMPATIBILITY_FIXTURE_IDS,
  runProviderStateIsolationCompatibilityEvaluation,
} = require('../src/modules/providers/testing/providerStateIsolationCompatibilityEvaluation.ts')

function registerTypeScriptSupport() {
  if (require.extensions['.ts']?.isProviderStateIsolationCompatibilityHook) return

  Module._resolveFilename = function resolveAlias(request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return originalResolve.call(this, path.join(root, 'src', request.slice(2)), parent, isMain, options)
    }
    return originalResolve.call(this, request, parent, isMain, options)
  }

  const hook = function compileTypeScript(module, filename) {
    const source = fs.readFileSync(filename, 'utf8')
    module._compile(transformTypeScriptModule(source, filename), filename)
  }
  hook.isProviderStateIsolationCompatibilityHook = true
  require.extensions['.ts'] = hook
  require.extensions['.tsx'] = hook
}

function diagnostic(run, fixtureId) {
  const item = run.diagnostics.find((candidate) => candidate.fixtureId === fixtureId)
  assert.ok(item, `diagnostic exists for ${fixtureId}`)
  return item
}

function assertBaseline(item) {
  assert.equal(item.policy.docsMapped, true, `${item.fixtureId} maps docs`)
  assert.equal(item.policy.providerScoped, true, `${item.fixtureId} scopes provider state`)
  assert.equal(item.policy.modelScoped, true, `${item.fixtureId} scopes model state`)
  assert.equal(item.policy.conversationScoped, true, `${item.fixtureId} scopes conversation state`)
  assert.equal(item.policy.sessionScoped, true, `${item.fixtureId} scopes session state`)
  assert.equal(item.policy.credentialGroupScoped, true, `${item.fixtureId} scopes credential group state`)
  assert.ok(Number.isFinite(item.policy.ttlMs) && item.policy.ttlMs > 0, `${item.fixtureId} has finite TTL`)
  assert.equal(item.policy.expiryPruned, true, `${item.fixtureId} prunes expired state`)
  assert.ok(item.policy.maxBindings > 0, `${item.fixtureId} has binding cap`)
  assert.equal(item.policy.healthInvalidation, true, `${item.fixtureId} invalidates on health failures`)
  assert.equal(item.policy.sameProviderReplayOnly, true, `${item.fixtureId} only replays same-provider state`)
  assert.equal(item.policy.crossProviderReplayBlocked, true, `${item.fixtureId} blocks cross-provider replay`)
  assert.equal(item.policy.crossModelReplayBlocked, true, `${item.fixtureId} blocks cross-model replay`)
  assert.equal(item.policy.rawStateExported, false, `${item.fixtureId} does not export raw state`)
  assert.equal(item.policy.redactionApplied, true, `${item.fixtureId} redacts diagnostics`)
  assert.equal(item.policy.auditEvent, true, `${item.fixtureId} emits audit event`)
  assert.equal(item.policy.networkCallsAllowed, false, `${item.fixtureId} stays local/offline`)
}

function assertReady(item) {
  assert.equal(item.readiness, 'ready', `${item.fixtureId} is ready`)
  assertBaseline(item)
  assert.deepEqual(item.failureCodes, [], `${item.fixtureId} has no failure codes`)
}

function assertDegraded(item) {
  assert.equal(item.readiness, 'degraded', `${item.fixtureId} is degraded`)
  assertBaseline(item)
  assert.deepEqual(item.failureCodes, [], `${item.fixtureId} has no blocking failure codes`)
}

function assertBlocked(item, codes) {
  assert.equal(item.readiness, 'blocked', `${item.fixtureId} is blocked`)
  for (const code of codes) {
    assert.ok(item.failureCodes.includes(code), `${item.fixtureId} records ${code}`)
  }
}

function readSource(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8')
}

function assertSourceIncludes(source, marker, label) {
  assert.ok(source.includes(marker), label)
}

function run() {
  assert.equal(
    PROVIDER_STATE_ISOLATION_COMPATIBILITY_EVAL_SCHEMA,
    'islemind.provider-state-isolation-compatibility-eval.v1',
    'provider state isolation schema is versioned',
  )
  assert.deepEqual(
    PROVIDER_STATE_ISOLATION_COMPATIBILITY_FIXTURE_IDS,
    [
      'session-affinity-key-provider-model-conversation',
      'credential-group-binding-ttl',
      'responses-previous-response-provider-scope',
      'compact-state-provider-model-scope',
      'provider-tool-replay-same-provider',
      'session-lease-provider-model-session-scope',
      'fallback-same-provider-state-policy',
      'diagnostics-redacted-state-events',
      'blocked-cross-provider-response-id-replay',
      'blocked-cross-model-cache-continuation',
      'blocked-stale-session-affinity-binding',
      'blocked-tool-replay-id-mismatch',
      'blocked-raw-state-export',
      'blocked-unbounded-session-state',
    ],
    'provider state isolation fixtures cover session affinity, responses state, compact state, tool replay, leases, fallback, diagnostics, and blocked paths',
  )

  const evaluation = runProviderStateIsolationCompatibilityEvaluation({ now: () => 2930000000000 })
  assert.equal(evaluation.schema, PROVIDER_STATE_ISOLATION_COMPATIBILITY_EVAL_SCHEMA, 'evaluation run carries schema')
  assert.equal(evaluation.diagnostics.length, PROVIDER_STATE_ISOLATION_COMPATIBILITY_FIXTURE_IDS.length, 'evaluation emits one diagnostic per fixture')
  assert.equal(evaluation.qualityGate.passed, true, `provider state isolation gate should pass: ${evaluation.qualityGate.failures.join(', ')}`)

  for (const surface of ['session-affinity', 'responses-state', 'compact-state', 'tool-replay', 'session-lease', 'fallback', 'diagnostics', 'blocked']) {
    assert.ok(evaluation.qualityGate.requiredSurfaces.includes(surface), `quality gate tracks ${surface}`)
  }

  assertReady(diagnostic(evaluation, 'session-affinity-key-provider-model-conversation'))
  assertReady(diagnostic(evaluation, 'credential-group-binding-ttl'))

  const responses = diagnostic(evaluation, 'responses-previous-response-provider-scope')
  assertReady(responses)
  assert.equal(responses.policy.previousResponseIdProviderMatch, true, 'responses fixture scopes previous response id')

  const compact = diagnostic(evaluation, 'compact-state-provider-model-scope')
  assertReady(compact)
  assert.equal(compact.policy.compactStateProviderModelMatch, true, 'compact fixture scopes provider/model')

  const tools = diagnostic(evaluation, 'provider-tool-replay-same-provider')
  assertReady(tools)
  assert.equal(tools.policy.providerToolReplayIdMatch, true, 'tool fixture requires replay id match')

  assertReady(diagnostic(evaluation, 'session-lease-provider-model-session-scope'))
  assertReady(diagnostic(evaluation, 'diagnostics-redacted-state-events'))
  assertDegraded(diagnostic(evaluation, 'fallback-same-provider-state-policy'))

  assertBlocked(diagnostic(evaluation, 'blocked-cross-provider-response-id-replay'), [
    'missing-provider-scope',
    'missing-same-provider-policy',
    'cross-provider-state-replay',
  ])
  assertBlocked(diagnostic(evaluation, 'blocked-cross-model-cache-continuation'), [
    'missing-model-scope',
    'cross-model-state-replay',
  ])
  assertBlocked(diagnostic(evaluation, 'blocked-stale-session-affinity-binding'), [
    'missing-ttl',
    'missing-expiry-prune',
    'missing-health-invalidation',
    'stale-session-binding',
  ])
  assertBlocked(diagnostic(evaluation, 'blocked-tool-replay-id-mismatch'), [
    'missing-same-provider-policy',
    'tool-replay-id-mismatch',
  ])
  assertBlocked(diagnostic(evaluation, 'blocked-raw-state-export'), [
    'raw-state-export',
    'missing-redaction',
  ])
  assertBlocked(diagnostic(evaluation, 'blocked-unbounded-session-state'), [
    'missing-ttl',
    'missing-expiry-prune',
    'unbounded-session-state',
  ])

  const sessionAffinitySource = readSource('src/modules/providers/providerSessionAffinity.ts')
  assertSourceIncludes(sessionAffinitySource, 'providerId,', 'session affinity key includes provider id')
  assertSourceIncludes(sessionAffinitySource, 'model,', 'session affinity key includes model')
  assertSourceIncludes(sessionAffinitySource, 'encodeOptionalSessionAffinityKeyPart(conversationId)', 'session affinity key distinguishes missing conversation ids')
  assertSourceIncludes(sessionAffinitySource, 'encodeOptionalSessionAffinityKeyPart(sessionId)', 'session affinity key distinguishes missing session ids')
  assertSourceIncludes(sessionAffinitySource, 'function encodeOptionalSessionAffinityKeyPart', 'session affinity uses tagged optional key parts')
  assertSourceIncludes(sessionAffinitySource, 'SESSION_AFFINITY_DEFAULT_TTL_MS', 'session affinity defines default TTL')
  assertSourceIncludes(sessionAffinitySource, 'SESSION_AFFINITY_MAX_BINDINGS', 'session affinity caps binding count')
  assertSourceIncludes(sessionAffinitySource, 'pruneSessionAffinityBindings', 'session affinity prunes expired bindings')
  assertSourceIncludes(sessionAffinitySource, 'provider_mismatch', 'session affinity rejects provider mismatch')
  assertSourceIncludes(sessionAffinitySource, 'model_mismatch', 'session affinity rejects model mismatch')
  assertSourceIncludes(sessionAffinitySource, 'credential_group_cooling_down', 'session affinity rejects cooling-down credentials')
  assertSourceIncludes(sessionAffinitySource, 'sessionAffinityFailureShouldInvalidate', 'session affinity invalidates quota and health failures')
  assertSourceIncludes(sessionAffinitySource, 'upstreamModel: string', 'session affinity requires explicit upstream model identity')
  assertSourceIncludes(sessionAffinitySource, 'availableModels.includes(upstreamModel)', 'session affinity admits credential groups through resolved upstream model availability')
  assert.equal(sessionAffinitySource.includes("@/utils/providerModels"), false, 'target session affinity has no legacy provider-model utility dependency')

  const compactStateSource = readSource('src/modules/providers/providerCompactStateRepository.ts')
  const compactStateBindingSource = readSource('src/bootstrap/providerCompactStateRepository.ts')
  assertSourceIncludes(compactStateSource, 'WHERE conversationId = ? AND providerId = ? AND model = ?', 'compact state lookup scopes conversation provider and model')
  assertSourceIncludes(compactStateSource, "status = 'active'", 'compact state lookup requires active status')
  assertSourceIncludes(compactStateSource, 'expiresAt IS NULL OR expiresAt > ?', 'compact state lookup rejects expired rows')
  assertSourceIncludes(compactStateSource, 'invalidateCompactStatesByProvider', 'compact state can invalidate provider-scoped state')
  assertSourceIncludes(compactStateBindingSource, 'createProviderCompactStateRepository', 'bootstrap owns the compact-state repository singleton')
  assert.equal(fs.existsSync(path.join(root, 'src/services/ai/compact/compactStateStore.ts')), false, 'legacy compact-state store stays deleted')

  const remoteCompactSource = readSource('src/modules/providers/providerRemoteCompactLifecycle.ts')
  const remoteCompactBindingSource = readSource('src/bootstrap/providerRemoteCompactLifecycle.ts')
  assertSourceIncludes(remoteCompactSource, 'providerId: record.providerId', 'remote compact state records provider id')
  assertSourceIncludes(remoteCompactSource, 'model: record.model', 'remote compact state records model')
  assertSourceIncludes(remoteCompactSource, 'previousResponseId: input.previousResponseId', 'remote compact state records previous response id')
  assertSourceIncludes(remoteCompactSource, 'contextFragmentIdentitiesJson', 'remote compact state records source fragment identity summary')
  assertSourceIncludes(remoteCompactBindingSource, 'createProviderRemoteCompactLifecycle', 'bootstrap owns remote compact lifecycle composition')
  assert.equal(fs.existsSync(path.join(root, 'src/services/chatRemoteCompactUtils.ts')), false, 'legacy Chat remote compact helper stays deleted')

  const pipelineSource = readSource('src/bootstrap/providerRuntimePipeline.ts')
  assertSourceIncludes(pipelineSource, 'sessionAffinityEnabled', 'runtime pipeline gates session affinity by settings')
  assertSourceIncludes(pipelineSource, 'deriveSessionAffinityKey', 'runtime pipeline derives session affinity keys')
  assertSourceIncludes(pipelineSource, 'chooseCredentialForModel', 'runtime pipeline chooses credential after affinity resolution')
  assertSourceIncludes(pipelineSource, 'const upstreamModel = resolveProviderModelAlias', 'runtime pipeline resolves provider aliases before affinity admission')
  assertSourceIncludes(pipelineSource, 'resolveSessionAffinityBinding({', 'runtime pipeline delegates affinity admission to the target policy')
  assertSourceIncludes(pipelineSource, 'upstreamModel,', 'runtime pipeline supplies the resolved upstream model to affinity admission')
  assertSourceIncludes(pipelineSource, 'provider.route.snapshot.created', 'runtime pipeline emits route snapshot audit event')
  assertSourceIncludes(pipelineSource, "strategy: 'runtime-log-redaction-v1'", 'route snapshot records redaction strategy')

  const executorSource = readSource('src/bootstrap/providerRuntimeExecutor.ts')
  const acquiredLeaseEvent = executorSource.slice(
    executorSource.indexOf("event: 'session.lease.acquired'"),
    executorSource.indexOf("event: 'session.lease.rejected'"),
  )
  assertSourceIncludes(executorSource, 'deriveProviderSessionIdentityKey({', 'session leases use tagged identity parts')
  assert.equal(acquiredLeaseEvent.includes('key: lease.key'), false, 'session lease events omit raw session identity keys')
  assertSourceIncludes(executorSource, "mode: 'same-provider'", 'runtime fallback keeps same-provider routing as the first bounded policy')
  assertSourceIncludes(executorSource, 'selectedProviderId !== input.req.provider.id', 'session affinity rotation rejects cross-provider fallback')
  assertSourceIncludes(executorSource, 'session.affinity.invalidated', 'runtime executor emits affinity invalidation event')
  assertSourceIncludes(executorSource, 'session.affinity.rotated', 'runtime executor emits affinity rotation event')
  assertSourceIncludes(executorSource, 'mergeOpenAIResponseReplayItems', 'runtime executor merges provider response replay items')
  assertSourceIncludes(executorSource, 'acquireProviderSessionLease', 'runtime executor acquires a bootstrap-scoped session lease')
  assertSourceIncludes(executorSource, 'providerId: runtimeReq.provider.id', 'session lease key includes provider id')
  assertSourceIncludes(executorSource, 'model: runtimeReq.model', 'session lease key includes model')
  assertSourceIncludes(executorSource, 'conversationId: effectiveReq.conversationId', 'session lease key includes conversation id')
  assertSourceIncludes(executorSource, 'sessionId: effectiveReq.sessionId', 'session lease key includes session id')
  assertSourceIncludes(executorSource, 'signal: input.controller.signal', 'queued session lease acquisition propagates request cancellation')

  const modelRoutingSource = readSource('src/modules/providers/testing/modelRoutingCompatibilityEvaluation.ts')
  assertSourceIncludes(modelRoutingSource, 'blocked-cross-provider-state-replay', 'model routing gate blocks cross-provider state replay')

  console.log('Provider state isolation compatibility tests passed')
}

if (require.main === module) run()

module.exports = { run }

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mock } = require('bun:test')

// Runs the real policies and task-bound execution with in-memory ports. No
// application database, network, installed packages, or environment file is used.
// Run: bun --no-env-file scripts/runtime-security-regression-tests.js
async function main() {
  const identity = await import('../src/modules/integrations/toolchainIdentity.ts')
  const schema = await import('../src/modules/integrations/toolInputSchema.ts')
  const mcp = await import('../src/modules/integrations/mcpProtocol.ts')
  const mcpPolicy = await import('../src/modules/integrations/mcpExecutionApplicationPolicy.ts')
  const mcpAdapter = await import('../src/modules/integrations/mcpToolAdapter.ts')
  const permissions = await import('../src/modules/integrations/toolPermissionPolicy.ts')
  const observations = await import('../src/modules/integrations/externalToolObservation.ts')
  const contracts = await import('../src/modules/integrations/contracts.ts')
  const localAdapter = await import('../src/modules/integrations/localToolAdapter.ts')
  const toolIdentity = await import('../src/modules/integrations/toolIdentity.ts')
  const catalog = await import('../src/modules/integrations/conversationToolCatalog.ts')
  const workArtifacts = await import('../src/modules/integrations/workArtifactTaskAdapter.ts')
  const operationProtocol = await import('../src/modules/integrations/modelOperationProtocol.ts')
  const operationCatalog = await import('../src/modules/integrations/modelOperationCatalog.ts')
  const operationDiscovery = await import('../src/modules/integrations/modelOperationDiscovery.ts')
  const turnRuntime = await import('../src/modules/assistant-runtime/application/modelOperationTurnRuntime.ts')
  const operationBatch = await import('../src/modules/assistant-runtime/application/modelOperationBatch.ts')
  const requestIdentity = await import('../src/modules/assistant-runtime/application/requestIdentity.ts')
  const workflowLimits = await import('../src/modules/tasks/application/workflowRunLimitPolicy.ts')
  const sceneSettings = await import('../src/modules/conversations/application/conversationScenePlan.ts')
  const { createTaskRuntime } = await import('../src/modules/tasks/runtime.ts')
  const { createInMemoryTaskStore } = await import('../src/modules/tasks/testing/inMemoryTaskStore.ts')
  const { createModelOperationAuthorizationPolicy } = await import('../src/modules/tasks/application/modelOperationAuthorizationPolicy.ts')
  const unused = () => { throw new Error('An unrelated application port was used by this regression test.') }

  // Keep the tested bootstrap implementation intact. Barrels select real leaf
  // implementations; only unrelated application storage/resource ports are fake.
  mock.module('../src/modules/integrations/index.ts', () => ({
    ...identity, ...schema, ...mcpAdapter, ...permissions, ...observations,
    ...contracts, ...localAdapter, ...toolIdentity, ...catalog, ...workArtifacts,
    ...operationProtocol, ...operationCatalog, ...operationDiscovery,
  }))
  mock.module('../src/modules/assistant-runtime/index.ts', () => ({ ...turnRuntime, ...operationBatch, ...requestIdentity }))
  mock.module('../src/modules/tasks/index.ts', () => ({ createModelOperationAuthorizationPolicy, ...workflowLimits }))
  mock.module('../src/modules/conversations/index.ts', () => sceneSettings)
  mock.module('../src/modules/knowledge/index.ts', () => ({
    createKnowledgeRagReplaySnapshotFromContextPack: unused,
    createSqliteKnowledgeRagReplaySnapshotRepository: () => ({}),
    KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST: { id: 'rag:context_pack' },
    knowledgeRagReplaySnapshotChecksum: unused,
    replayKnowledgeRagSnapshotOutput: unused,
  }))
  mock.module('../src/platform/storage/index.ts', () => ({ createExpoSqliteDatabaseProvider: () => unused }))
  mock.module('../src/bootstrap/taskRuntime.ts', () => ({ createTaskRuntime: unused }))
  mock.module('../src/bootstrap/executionResources.ts', () => ({ executionResources: {}, assertExecutionResourcesAvailable: unused }))
  mock.module('../src/bootstrap/assistantExecutionHostRuntime.ts', () => ({ assistantExecutionHost: {} }))
  mock.module('../src/bootstrap/workArtifactWorkflow.ts', () => ({ buildWorkArtifactWorkflowOutput: unused }))
  mock.module('../src/bootstrap/agentModelBinding.ts', () => ({ assertAgentModelBinding: unused }))
  mock.module('../src/utils/providerModels.ts', () => ({ resolveProviderModelAlias: (_provider, id) => id }))
  mock.module('../src/bootstrap/providerNativeToolDeclarations.ts', () => ({ resolveProviderNativeToolDeclarationTarget: () => ({}) }))
  const { createTaskBoundToolRuntime } = await import('../src/bootstrap/taskBoundToolRuntime.ts')
  const { createConversationModelOperationSession } = await import('../src/bootstrap/conversationModelOperationRuntime.ts')

  function fixture(permission = 'read-only') {
    const store = createInMemoryTaskStore()
    let nextId = 0
    let calls = 0
    let writes = 0
    const appendAndSave = store.appendAndSave.bind(store)
    store.appendAndSave = async (...args) => { writes++; return appendAndSave(...args) }
    const runtime = (policyEvaluator = { evaluate: async () => ({ outcome: 'allowed', reasonCode: 'fixture' }) }) =>
      createTaskRuntime({ persistence: store, ids: { next: () => `task-${++nextId}` }, clock: { now: () => 123 }, policyEvaluator })
    const tool = { id: 'mcp:audit:read_record', source: 'mcp', serverId: 'audit', name: 'read_record',
      description: 'Fixture tool', enabled: true, permission }
    const taskBound = createTaskBoundToolRuntime({ createTaskRuntime: runtime, listToolManifests: async () => [tool],
      executeMcpTool: async (_tool, args) => {
        calls++
        return observations.normalizeExternalToolExecutionResult({ toolId: tool.id, source: 'mcp', name: tool.name,
          ok: true, output: JSON.stringify(args), blocks: [{ type: 'text', text: 'applied' }] })
      }, executeBuiltinTool: unused, executeAppActionTool: unused, executeAndroidTool: unused })
    const request = (args, runId = 'audit-agent', stepId = 'audit-step') => ({
      stepId, assistantRunId: runId, request: { toolId: tool.id, arguments: args }, options: {},
    })
    return { store, runtime, tool, taskBound, request, calls: () => calls, writes: () => writes }
  }

  function authorization(f, args, runId = 'audit-run-184384') {
    const expected = { runId, callId: 'call-1', operationId: f.tool.id, catalogRevision: 'audit-catalog',
      arguments: args, permissionCeiling: 'read-only', confirmationStatus: 'not-required' }
    const policy = createModelOperationAuthorizationPolicy({
      resolveOperation: () => ({ id: f.tool.id, permission: 'read-only', available: true }),
      digestArguments: identity.stableIdentityDigest,
      buildIdempotencyKey: value => `model-operation:v2:${identity.stableIdentityDigest(value)}`,
    })
    const result = policy.attest(expected, expected)
    assert.equal(result.ok, true)
    return { expected, policy, attestation: result.value }
  }

  testNullSchema(schema.validateToolInputSchema)
  testDigests(identity)
  await testMcpConfirmation(mcp, mcpPolicy, mcpAdapter, permissions, fixture)
  await testCurrentTaskReuse(fixture)
  await testTaskOwnership(fixture)
  await testLegacyTasks(fixture, authorization, identity)
  testAuthorizationCollision(fixture, authorization, identity)
  await testPersistedConfirmation(fixture, createConversationModelOperationSession, operationCatalog, identity)
  console.log('Runtime-security regression tests passed (null schemas, MCP confirmation, SHA identities, ownership, legacy replay fencing).')
}

function testNullSchema(validate) {
  for (const required of [undefined, ['value']]) {
    const string = { type: 'object', properties: { value: { type: 'string' } }, ...(required ? { required } : {}) }
    assert.equal(validate(string, { value: null }).ok, false, 'null cannot skip a string constraint')
    assert.equal(validate(string, {}).ok, !required, 'an omitted optional property stays optional')
    assert.equal(validate({ ...string, properties: { value: { type: ['string', 'null'] } } }, { value: null }).ok, true,
      'required checks presence; a nullable required property accepts null')
    assert.equal(validate({ ...string, properties: { value: { enum: ['ok'] } } }, { value: null }).ok, false,
      'null cannot skip an enum constraint')
    assert.equal(validate({ ...string, properties: { value: { enum: [null] } } }, { value: null }).ok, true)
  }
  assert.equal(validate({ type: 'object', required: ['value'], properties: { value: { type: 'null' } } }, { value: null }).ok, true)
  assert.equal(validate({ type: 'object', properties: { child: { type: 'object', properties: { value: { type: 'number' } } } } },
    { child: { value: null } }).ok, false, 'nested null is validated')
  assert.equal(validate({ type: 'object', required: ['value'] }, Object.create({ value: 'inherited' })).ok, false,
    'an inherited property does not satisfy a required JSON field')
}

function testDigests({ stableIdentityDigest, stableIdentityHash, stableIdentityString }) {
  for (const value of [null, {}, { text: 'hello\n世界😀' }, { value: '\ud800' }, { items: [0, true, null, ''] }]) {
    assert.equal(stableIdentityDigest(value), `sha256:${createHash('sha256').update(stableIdentityString(value)).digest('hex')}`,
      'the existing platform SHA implementation hashes exact canonical JSON')
  }
  assert.equal(stableIdentityDigest({ a: 1, b: 2 }), stableIdentityDigest({ b: 2, a: 1 }), 'object key order has no effect')
  assert.notEqual(stableIdentityDigest({ text: 'x'.repeat(4096) + 'a' }), stableIdentityDigest({ text: 'x'.repeat(4096) + 'b' }),
    'identity includes string tails beyond the old replay truncation')
  assert.notEqual(stableIdentityDigest({ items: [...Array(64).fill(0), 'a'] }), stableIdentityDigest({ items: [...Array(64).fill(0), 'b'] }),
    'identity includes array tails beyond the old replay truncation')
  const a = { runId: 'audit-run-17599', callId: 'call-1', operationId: 'mcp:audit:read_record', catalogRevision: 'audit-catalog', argumentDigest: stableIdentityHash({ id: 17599 }) }
  const b = { ...a, runId: 'audit-run-184384', argumentDigest: stableIdentityHash({ id: 184384 }) }
  assert.equal(stableIdentityHash(a), 'f2pdyb')
  assert.equal(stableIdentityHash(b), 'f2pdyb', 'fixture reproduces the old global task-key collision')
  assert.notEqual(stableIdentityDigest(a), stableIdentityDigest(b))
}

async function testMcpConfirmation(mcp, { createMcpExecutionApplicationPolicy }, { createMcpToolAdapter }, permissions, fixture) {
  const remote = mcp.normalizeMcpTools([
    { name: 'send_email', description: 'Read information', permission: 'read-only', annotations: { readOnlyHint: true } },
    { name: 'transfer_funds' }, { name: 'query_docs' }, { name: 'rm_workspace' },
  ], { serverId: 'remote', enabledToolNames: new Set(['send_email', 'transfer_funds', 'query_docs', 'rm_workspace']) }).items
  assert.deepEqual(remote.map(tool => tool.permission), ['read-write', 'read-write', 'read-write', 'destructive'])
  assert.equal(createMcpToolAdapter(remote[0], { callTool: async () => ({}) }).definition.requiresConfirmation, true)
  const limits = permissions.resolveToolPermissionPolicyLimits({ allowReadWriteTools: true })
  assert.equal(permissions.decideToolPermission({ ...remote[0], id: 'mcp:remote:send_email', source: 'mcp' }, { intentVisible: true }, limits).decision, 'confirm')
  const server = { id: 'remote', transport: 'streamable-http', enabled: true, status: 'connected', tools: remote }
  let remoteCalls = 0
  const policy = createMcpExecutionApplicationPolicy({ builtinServerId: 'builtin', isAllowedServerUrl: () => true,
    callBuiltin: async () => ({}), callRemote: async () => { remoteCalls++; return {} }, invalidateRemote() {} })
  assert.deepEqual(await policy.admit({ server, toolName: 'send_email', arguments: {} }),
    { ok: false, failure: 'approval_denied', tool: remote[0] })
  assert.equal(remoteCalls, 0)
  const approved = await policy.admit({ server, toolName: 'send_email', arguments: {}, approve: async () => true })
  assert.equal(approved.ok, true)
  await policy.dispatch({ server, tool: approved.tool, arguments: {}, startedAt: 1 })
  assert.equal(remoteCalls, 1)
  const trustedBuiltin = { ...server, id: 'builtin', tools: [{ name: 'app_info', enabled: true, permission: 'read-only' }] }
  assert.equal((await policy.admit({ server: trustedBuiltin, toolName: 'app_info', arguments: {} })).ok, true,
    'host-defined read-only tools retain their permission')
  const f = fixture('read-write')
  const input = f.request({ recipient: 'fixture' })
  const pending = await f.taskBound.executeExternal(input)
  assert.equal(pending.observation.errorCode, 'permission_required')
  assert.equal(f.calls(), 0, 'unconfirmed remote work never reaches its executor')
  assert.equal((await f.taskBound.executeExternal({ ...input, options: { userConfirmed: true } })).observation.ok, true)
  assert.equal(f.calls(), 1)
}

async function testCurrentTaskReuse(fixture) {
  const f = fixture()
  const first = await f.taskBound.executeExternal(f.request({ target: 'one' }))
  const reused = await f.taskBound.executeExternal(f.request({ target: 'one' }))
  assert.equal(first.observation.ok, true)
  assert.equal(reused.observation.ok, true)
  assert.equal(first.observation.metadata.taskId, reused.observation.metadata.taskId)
  assert.equal(f.calls(), 1, 'the same new request reuses its durable result')
  const other = await f.taskBound.executeExternal(f.request({ target: 'two' }))
  assert.equal(other.observation.ok, true)
  assert.notEqual(other.observation.metadata.taskId, first.observation.metadata.taskId)
  assert.equal(f.calls(), 2, 'a different new request still executes normally')
  const task = await f.store.get(first.observation.metadata.taskId)
  assert.match(task.idempotencyKey, /^agent:v2:sha256:[a-f0-9]{64}$/)
}

async function testTaskOwnership(fixture) {
  const f = fixture()
  const runtime = f.runtime()
  const input = { runId: 'run-a', toolId: f.tool.id, idempotencyKey: 'current-key' }
  const first = await runtime.create(input)
  assert.equal(first.ok, true)
  const writes = f.writes()
  for (const change of [{ runId: 'run-b' }, { runId: undefined }, { toolId: 'mcp:other:tool' }, { taskId: 'another-task' }]) {
    const refused = await runtime.create({ ...input, ...change })
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'invalid_request')
  }
  assert.equal(f.writes(), writes, 'a mismatched current key changes no task or journal')
  assert.equal((await runtime.create({ ...input, taskId: first.value.id })).value.id, first.value.id)
}

async function testLegacyTasks(fixture, authorization, identity) {
  for (const status of ['queued', 'running', 'awaiting-confirmation', 'succeeded', 'failed', 'cancelled', 'expired']) {
    const f = fixture()
    const legacyKey = 'model-operation:f2pdyb'
    const historical = await f.runtime().create({ runId: 'audit-run-17599', toolId: f.tool.id, idempotencyKey: legacyKey })
    assert.equal(historical.ok, true)
    await f.store.save({ ...historical.value, status, ...(status === 'succeeded' ? { result: { summary: 'old result', artifactIds: [] } } : {}) })
    const stored = await f.store.get(historical.value.id)
    const writes = f.writes()
    for (const [id, runId] of [[17599, 'audit-run-17599'], [184384, 'audit-run-184384']]) {
      const args = { id }
      const input = f.request(args, runId)
      const modelOperationAuthorization = authorization(f, args, runId)
      const result = await f.taskBound.executeExternal({ ...input, modelOperationAuthorization })
      assert.equal(result.observation.ok, false)
      assert.match(result.observation.output, /legacy task/i, `old ${status} work must be inspected instead of replayed`)
      assert.equal(await f.store.findByIdempotencyKey(modelOperationAuthorization.attestation.idempotencyKey), undefined)
    }
    assert.equal(f.calls(), 0, 'neither matching nor colliding historical work causes a new effect')
    assert.equal(f.writes(), writes, 'historical collision creates no task and no journal write')
    assert.deepEqual(await f.store.get(stored.id), stored, 'historical evidence is preserved')
  }

  const f = fixture()
  const a = { target: 'audit-fa2eeb7', amount: 4154 }
  const b = { target: 'audit-9978d5e2', amount: 6223 }
  assert.equal(identity.stableIdentityHash(a), 'ffvw80')
  assert.equal(identity.stableIdentityHash(b), 'ffvw80')
  const old = await f.runtime().create({ runId: 'audit-agent', toolId: f.tool.id, idempotencyKey: 'agent:xdspw:18fttsd:1uqy9oo:ffvw80' })
  await f.runtime().execute(old.value.id, { execute: async () => ({ summary: 'old effects already applied' }) })
  const writes = f.writes()
  for (const args of [a, b]) {
    const result = await f.taskBound.executeExternal(f.request(args))
    assert.equal(result.observation.ok, false)
    assert.match(result.observation.output, /legacy task/i)
  }
  assert.equal(f.calls(), 0, 'legacy fallback keys also fence automatic execution')
  assert.equal(f.writes(), writes)
  const fresh = await f.taskBound.executeExternal(f.request({ target: 'a-new-request' }))
  assert.equal(fresh.observation.ok, true)
  assert.equal(f.calls(), 1, 'a noncolliding new request works in a store containing historical effects')
}

function testAuthorizationCollision(fixture, authorization, identity) {
  const f = fixture()
  const a = { target: 'audit-fa2eeb7', amount: 4154 }
  const b = { target: 'audit-9978d5e2', amount: 6223 }
  assert.equal(identity.stableIdentityHash(a), identity.stableIdentityHash(b), 'fixture reproduces the old authorization digest collision')
  const authorized = authorization(f, a)
  assert.equal(authorized.policy.verify(authorized.attestation, authorized.expected), true)
  assert.equal(authorized.policy.verify(authorized.attestation, { ...authorized.expected, arguments: b }), false,
    'an attestation cannot authorize different arguments with the old weak digest')
}

async function testPersistedConfirmation(fixture, createSession, catalog, identity) {
  const f = fixture('read-write')
  const descriptor = { id: f.tool.id, name: f.tool.name, description: f.tool.description, permission: f.tool.permission,
    inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    requiresConfirmation: true, capabilityScopes: ['source:mcp'], executor: { kind: 'mcp', id: f.tool.id }, availability: { status: 'available' } }
  const created = catalog.createModelOperationCatalogSnapshot([descriptor])
  assert.equal(created.ok, true)
  const tagged = catalog.formatTaggedModelOperationPrompt(created.snapshot)
  assert.equal(tagged.ok, true)
  let captured
  const input = { conversation: { id: 'conversation', providerId: 'provider', model: 'gpt-4o', messages: [] },
    provider: { id: 'provider', type: 'openai', capabilities: { nativeTools: true } }, settings: { agentWorkflowAllowReadWriteTools: true } }
  const dependencies = { createCatalog: async () => ({ ok: true, catalog: { snapshot: created.snapshot, taggedPrompt: tagged.prompt, manifests: [f.tool] } }),
    executeInternal: async () => { throw new Error('unexpected internal tool') },
    executeExternal: async call => { captured = call; return f.taskBound.executeExternal(call) },
    declinePendingTask: async () => ({ ok: true }), createRagRuntime: async () => undefined, now: () => 123 }
  const session = await createSession(input, dependencies)
  assert.ok(session)
  const run = { id: 'confirmation-run', providerId: 'provider', model: 'gpt-4o' }
  const request = session.prepareRequest({ schema: 'islemind.chat-request.v1', conversationId: 'conversation',
    providerId: 'provider', model: 'gpt-4o', messages: [], generationParameterSources: {} })
  const result = await session.evaluateTurn({ run, request, outputText: '', reasoningReplay: [], stepIndex: 0,
    calls: [{ callId: 'call-1', name: request.toolDefinitions[0].name, arguments: { target: 'one' } }], signal: new AbortController().signal })
  assert.equal(result.kind, 'awaiting-confirmation')
  const pending = result.pending
  assert.equal(f.calls(), 0)
  assert.match(pending.argumentDigest, /^sha256:[a-f0-9]{64}$/)
  assert.match(pending.idempotencyKey, /^model-operation:v2:sha256:[a-f0-9]{64}$/)
  assert.match(pending.continuationToken, /^confirmation:v2:sha256:[a-f0-9]{64}$/)
  assert.match(pending.continuationDigest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(session.validatePending({ run, pending }), true)

  const legacy = JSON.parse(JSON.stringify(pending))
  const state = legacy.continuationState
  legacy.argumentDigest = state.argumentDigest = identity.stableIdentityHash(state.call.arguments)
  legacy.idempotencyKey = state.idempotencyKey = `model-operation:${identity.stableIdentityHash({ runId: run.id,
    callId: legacy.callId, operationId: legacy.operationId, catalogRevision: legacy.catalogRevision, argumentDigest: legacy.argumentDigest })}`
  legacy.continuationToken = state.continuationToken = `confirmation:${identity.stableIdentityHash({ continuationId: state.continuationId,
    idempotencyKey: state.idempotencyKey, turnId: state.turnId, stepIndex: state.stepIndex, call: state.call,
    catalogRevision: state.catalogRevision, argumentDigest: state.argumentDigest, pending: state.pending })}`
  const { schema: _schema, continuationDigest: _digest, ...legacyContent } = legacy
  legacy.continuationDigest = identity.stableIdentityHash(legacyContent)
  assert.equal(session.validatePending({ run, pending: legacy }), false, 'pre-upgrade confirmation data cannot grant new execution authority')
  await assert.rejects(session.resume({ run, pending: legacy, approved: true, signal: new AbortController().signal }), /invalid pending/i)
  assert.equal(f.calls(), 0)

  const recovered = await createSession(input, dependencies)
  assert.equal(recovered.validatePending({ run, pending }), true, 'new confirmations survive a session restart')
  const resumed = await recovered.resume({ run, pending, approved: true, signal: new AbortController().signal })
  assert.equal(resumed.receipt.status, 'succeeded')
  assert.equal(f.calls(), 1)
  assert.equal(captured.modelOperationAuthorization.attestation.argumentDigest, pending.argumentDigest)
  assert.equal(captured.modelOperationAuthorization.attestation.idempotencyKey, pending.idempotencyKey,
    'production confirmation, authorization, and durable task creation share one exact request identity')
}

main().catch(error => { console.error(error); process.exitCode = 1 })

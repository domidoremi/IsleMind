const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { transformTypeScriptModule } = require('./node-ts-support')
const { runArchitectureContractSmoke } = require('./architecture-contract-smoke')

const root = path.resolve(__dirname, '..')
const originalResolve = Module._resolveFilename
const originalLoad = Module._load
const modelOperationPorts = new Map()

registerTypeScriptSupport()

const {
  KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST,
  RAG_RETRIEVAL_BENCHMARK_CASES,
  RAG_RETRIEVAL_EVAL_SCHEMA,
  RAG_RETRIEVAL_MODES,
  createConversationRagRuntime,
  createKnowledgeRagReplaySnapshotFromContextPack,
  createRagQueryPlan,
  packRagContext,
  runRagRetrievalBenchmark,
} = require('../src/modules/knowledge/index.ts')

const requiredRagCases = [
  'runWorkflow()',
  'rag:context_pack',
  'evidence_insufficient',
  'profileSource tool-request',
  'ragMode=off',
  'fallbackReasons',
  'lowConfidenceRun',
  'missingEvidenceRun',
  'offlineLowEvidenceRun',
  'RAG_RETRIEVAL_EVAL_SCHEMA',
  'baseline retrieval mode',
  'hybrid retrieval mode',
  'agentic retrieval mode',
  'empty-index',
  'missing-model',
  'corrupted-model-file',
  'provider-embedding-fallback',
  'local-embedding-fallback',
]

function registerTypeScriptSupport() {
  if (require.extensions['.ts']?.isAgentRagQualityHook) return

  Module._resolveFilename = function resolveAlias(request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return originalResolve.call(this, path.join(root, 'src', request.slice(2)), parent, isMain, options)
    }
    return originalResolve.call(this, request, parent, isMain, options)
  }

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (modelOperationPorts.has(request)) return modelOperationPorts.get(request)
    if (request === '@/services/localDataStore') {
      return {
        localDataStore: {
          logRagEvaluation: async () => {},
          listRagEvaluationLogs: async () => [],
          listIndexingJobs: async () => [],
          listEmbeddingJobs: async () => [],
          rebuildKnowledgeEmbeddings: async () => 0,
          clearRagCaches: async () => {},
        },
      }
    }
    if (request === '@/bootstrap/localModelRuntime') {
      return {
        resolveActiveLocalEmbeddingModel: async () => null,
        markLocalEmbeddingModelFailure: async () => {},
      }
    }
    if (request === '@/services/runtimeHealthLog') {
      return { logContextOperation: async () => {} }
    }
    if (request === 'expo-file-system/legacy') {
      return {
        EncodingType: { UTF8: 'utf8' },
        readAsStringAsync: async () => '',
      }
    }
    return originalLoad.call(this, request, parent, isMain)
  }

  const hook = function compileTypeScript(module, filename) {
    const source = fs.readFileSync(filename, 'utf8')
    module._compile(transformTypeScriptModule(source, filename), filename)
  }
  hook.isAgentRagQualityHook = true
  require.extensions['.ts'] = hook
  require.extensions['.tsx'] = hook
}

function makeClock() {
  let tick = 0
  return () => 1800000000000 + tick++ * 11
}

function caseByScenario(run, scenario) {
  const item = run.cases.find((candidate) => candidate.scenario === scenario)
  assert.ok(item, `benchmark includes ${scenario}`)
  return item
}

function assertModeMatrix(item) {
  for (const mode of RAG_RETRIEVAL_MODES) {
    const result = item.results[mode]
    assert.ok(result, `${item.id} includes ${mode} result`)
    assert.equal(result.mode, mode, `${item.id} ${mode} result is self-describing`)
    assert.ok(Array.isArray(result.sourceIds), `${item.id} ${mode} reports source ids`)
    assert.ok(Array.isArray(result.warningCodes), `${item.id} ${mode} reports warning codes`)
    assert.ok(Array.isArray(result.fallbackReasons), `${item.id} ${mode} reports fallback reasons`)
  }
}

async function runConversationRagRuntimeAdapterChecks() {
  assert.equal(typeof createConversationRagRuntime, 'function', 'Knowledge public API exposes the conversation RAG runtime adapter')
  assert.equal(fs.existsSync(path.join(root, 'src/modules/knowledge/application/conversationRagRuntime.ts')), true, 'the neutral conversation RAG runtime is present')
  assert.equal(fs.existsSync(path.join(root, 'src/modules/knowledge/application/agentRagRuntime.ts')), false, 'the Agent-named Knowledge RAG runtime stays deleted')
  assert.equal(fs.existsSync(path.join(root, 'src/services/agent/agentRagRuntime.ts')), false, 'covered Agent RAG service stays deleted')
  assert.equal(fs.existsSync(path.join(root, 'src/services/agent/index.ts')), false, 'the obsolete Agent service barrel stays deleted')

  const settings = Object.freeze({
    language: 'en',
    ragMode: 'agentic',
    ragProfile: 'deep',
    ragQueryRewriteEnabled: true,
    ragHydeEnabled: true,
    ragFlareEnabled: true,
    ragRaptorEnabled: true,
    ragGraphEnabled: true,
    ragCrossEncoderEnabled: true,
    ragColbertEnabled: true,
    ragLlmlinguaEnabled: true,
  })
  const memorySource = Object.freeze({ id: 'memory-1', type: 'memory', title: 'Memory', content: 'Stable remembered evidence.' })
  const memorySources = Object.freeze([memorySource])
  const controller = new AbortController()
  const retrievalCalls = []
  let tick = 0
  const runtime = createConversationRagRuntime({
    settings,
    conversationTitle: 'Factory title',
    systemPrompt: 'Factory prompt',
    memorySources,
    retrieveKnowledge: async (query, limit, options) => {
      retrievalCalls.push({ kind: 'knowledge', query, limit, signal: options?.signal })
      return [{ id: `knowledge-${retrievalCalls.length}`, type: 'knowledge', title: 'Knowledge', content: 'Retrieved source evidence.' }]
    },
    retrieveAgentic: async (query, plan, limit, options) => {
      retrievalCalls.push({ kind: 'agentic', query, limit, signal: options?.signal, profile: plan.profile, profileReason: plan.profileReason })
      return [{ id: 'agentic-1', type: 'knowledge', title: 'Agentic', content: 'Agentic source evidence.' }]
    },
    now: () => 1940000000000 + tick++ * 7,
  })
  const request = Object.freeze({
    query: 'Which evidence is available?',
    conversationTitle: 'Request title',
    systemPrompt: 'Request prompt',
    profile: 'deep',
    profileReason: 'tool-request',
    tokenBudget: 900,
    maxContextItems: 3,
  })
  const pack = await runtime.buildContextPack(request, { signal: controller.signal })
  assert.ok(pack.sources.length > 0, 'Knowledge-owned conversation RAG adapter produces a runnable context pack')
  assert.ok(retrievalCalls.some((call) => call.kind === 'knowledge'), 'conversation RAG adapter invokes knowledge retrieval')
  assert.ok(retrievalCalls.some((call) => call.kind === 'agentic'), 'conversation RAG adapter invokes agentic retrieval')
  assert.ok(retrievalCalls.every((call) => call.signal === controller.signal), 'conversation RAG adapter propagates the exact cancellation signal to every retrieval callback')
  const agenticCall = retrievalCalls.find((call) => call.kind === 'agentic')
  assert.equal(agenticCall.profile, 'deep', 'conversation RAG adapter preserves the requested profile')
  assert.equal(agenticCall.profileReason, 'tool-request', 'conversation RAG adapter preserves the requested profile reason')
  assert.equal(pack.quality.tokenBudget, 900, 'conversation RAG adapter preserves the requested token budget')
  assert.deepEqual(request, {
    query: 'Which evidence is available?',
    conversationTitle: 'Request title',
    systemPrompt: 'Request prompt',
    profile: 'deep',
    profileReason: 'tool-request',
    tokenBudget: 900,
    maxContextItems: 3,
  }, 'conversation RAG adapter does not mutate the request')
  assert.deepEqual(memorySources, [memorySource], 'conversation RAG adapter does not mutate memory sources')

  const empty = await runtime.buildContextPack({ ...request, maxContextItems: 0 })
  assert.equal(empty.contextPrompt, '')
  assert.equal(empty.citations.length, 0)
  assert.equal(empty.quality.sourceCount, 0)
  assert.equal(empty.quality.missingEvidence, true)

  const aborted = new AbortController()
  aborted.abort('cancel-rag-adapter')
  let cancelledRetrievalCalls = 0
  const cancelledRuntime = createConversationRagRuntime({
    settings,
    retrieveKnowledge: async () => {
      cancelledRetrievalCalls += 1
      return []
    },
  })
  await assert.rejects(
    () => cancelledRuntime.buildContextPack({ query: 'cancelled' }, { signal: aborted.signal }),
    (error) => error?.name === 'AbortError' && error?.message === 'RAG retrieval was cancelled.',
    'pre-aborted conversation RAG work fails with the established cancellation error',
  )
  assert.equal(cancelledRetrievalCalls, 0, 'pre-aborted conversation RAG work performs no retrieval')

  const during = new AbortController()
  const started = []
  let advancedCalls = 0
  const interrupted = createConversationRagRuntime({
    settings,
    retrieveKnowledge: async (_query, _limit, options) => {
      started.push({ signal: options.signal, afterAbort: during.signal.aborted })
      during.abort()
      await Promise.resolve()
      return [{ id: 'late', type: 'knowledge', title: 'Late', content: 'Discard this result.' }]
    },
    retrieveAgentic: async () => { advancedCalls += 1; return [] },
  })
  await assert.rejects(() => interrupted.buildContextPack(request, { signal: during.signal }), { name: 'AbortError' })
  assert.ok(started.length > 0 && started.every(call => call.signal === during.signal && !call.afterAbort))
  assert.equal(advancedCalls, 0, 'a late result after cancellation cannot launch advanced retrieval')
}

function runWorkflowRagArgumentCheck() {
  const { createWorkflowDefinitionPolicy } = require('../src/modules/tasks/application/workflowDefinitionPolicy.ts')
  const { resolveUniqueToolManifest } = require('../src/modules/integrations/toolIdentity.ts')
  const { redactSensitiveText } = require('../src/core/index.ts')
  const policy = createWorkflowDefinitionPolicy({
    clock: { now: makeClock() }, generateIdSuffix: () => 'rag', redactSensitiveText, resolveUniqueManifest: resolveUniqueToolManifest,
  })
  const { id: toolId, name, source } = KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST
  function savedRequest(identity, tokenBudget) {
    const toolRequest = { ...identity, arguments: { query: 'ferry', tokenBudget, token: 'sample', nested: { tokenBudget: 128 } } }
    const workflow = policy.create({ name: 'Notes', steps: [{ title: 'Read notes', toolRequest }] })
    return JSON.parse(policy.serialize(workflow))
  }
  for (const identity of [{ toolId, name, source }, { toolId }, { source, name }, { name }]) {
    for (const limit of [0, 128]) {
      const validated = policy.validate(savedRequest(identity, limit), [KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST])
      assert.equal(validated.ok, true)
      assert.deepEqual(validated.definition.steps[0].toolRequest.arguments, {
        query: 'ferry', tokenBudget: limit, token: '[redacted]', nested: { tokenBudget: '[redacted]' },
      })
    }
  }
  for (const identity of [{ toolId: 'other', name }, { toolId, name: 'other' }, { name, source: 'mcp' }, { name, serverId: 'other' }]) {
    assert.equal(savedRequest(identity, 128).steps[0].toolRequest.arguments.tokenBudget, '[redacted]')
  }
  for (const value of ['128', -1, { value: 128 }]) {
    assert.equal(savedRequest({ toolId }, value).steps[0].toolRequest.arguments.tokenBudget, '[redacted]')
  }
}

async function runWorkflowRagBindingCheck() {
  const { estimateTextTokens, TOKEN_ESTIMATOR_VERSION } = require('../src/core/tokenEstimation.ts')
  const { createConversationChatWorkflowRuntimePolicy } = require('../src/modules/tasks/application/conversationChatWorkflowRuntimePolicy.ts')
  const controller = new AbortController()
  let runtime
  const policy = createConversationChatWorkflowRuntimePolicy({
    clock: { now: makeClock() },
    chatEntry: { decideConversationChatWorkflowEntry(input) {
      runtime = input.ragRuntime
      return { shouldHandle: true, classification: {}, traces: [] }
    } },
    workflows: { skillPolicy: {} },
    search: { isBuiltinSearchToolRequest: () => false },
    tools: {}, trace: {},
    rag: { createRagQueryPlan: () => assert.fail('cancelled retrieval must not produce a context pack') },
  })
  policy.decideConversationChatWorkflowAssistantMessage({
    conversation: { id: 'chat', title: 'Notes', messages: [] }, settings: { knowledgeEnabled: true },
    retrieveContext: async (_conversation, draft, signal, configuration) => {
      assert.equal(draft.content, 'island notes')
      assert.equal(signal, controller.signal)
      assert.equal(configuration.provider, null)
      controller.abort()
      return { sources: [], prompt: 'Late context' }
    },
  })
  await assert.rejects(() => runtime.buildContextPack({ query: 'island notes' }, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(controller.signal.aborted, true, 'the workflow reached the context retrieval callback')

  const settings = { knowledgeEnabled: true, ragProfile: 'fast', language: 'en' }
  const query = 'island notes'
  const plan = createRagQueryPlan({ query, settings })
  const full = packRagContext(plan, ['Ferry schedule', 'Airport schedule'].map((content, i) => ({
    id: `note-${i}`, type: 'knowledge', origin: 'knowledge', title: 'Notes', content,
  })))
  let received
  policy.decideConversationChatWorkflowAssistantMessage({
    conversation: { id: 'chat', title: 'Notes', messages: [] }, settings,
    retrieveContext: async (_conversation, _draft, _signal, configuration) => {
      received = configuration
      // A pre-packed result can predate the request's tighter limit.
      return { ...full, prompt: full.contextPrompt }
    },
  })
  for (const maxContextItems of [undefined, 1, 0]) {
    const count = maxContextItems ?? 2
    const pack = await runtime.buildContextPack({ query, maxContextItems })
    const snapshot = createKnowledgeRagReplaySnapshotFromContextPack(pack, 1, { outputCharLimit: 8000 })
    assert.ok(snapshot)
    assert.deepEqual(pack.sources.map(source => source.id), ['note-0', 'note-1'].slice(0, count))
    assert.equal(snapshot.citationCount, count)
    assert.equal(snapshot.contextPrompt.includes('Airport schedule'), count === 2)
    assert.equal(snapshot.contextPrompt.includes('Ferry schedule'), count > 0)
    assert.equal(snapshot.visibleOutput.includes('Airport schedule'), count === 2)
    assert.equal(snapshot.missingEvidence, count === 0)
    assert.equal(pack.quality.sourceCount, count)
    assert.equal(pack.quality.candidateCount, 2)
    assert.equal(pack.trace.findLast(step => step.stage === 'pack').metadata.sourceCount, count)
    assert.equal(pack.trace.some(step => step.stage === 'verify' && step.metadata.sourceCount !== count), false)
    if (!count) assert.equal(snapshot.contextPrompt, '')
    if (maxContextItems !== undefined) {
      assert.equal(received.maxContextItems, count)
      assert.equal(pack.plan.contextItemBudget, count)
    } else assert.equal(pack.contextPrompt, full.contextPrompt)
  }
  const one = estimateTextTokens('[1] Notes\nFerry schedule')
  const both = estimateTextTokens(full.contextPrompt)
  for (const [tokenBudget, count] of [[0, 0], [one, 1], [both, 2], [plan.tokenBudget + 1, 2]]) {
    const request = { query, tokenBudget, profile: 'fast', profileReason: 'local schedule' }
    const pending = runtime.buildContextPack(request)
    request.tokenBudget = 9999
    request.profile = 'deep'
    request.profileReason = 'changed'
    const pack = await pending
    const snapshot = createKnowledgeRagReplaySnapshotFromContextPack(pack, 1, { outputCharLimit: 8000 })
    assert.equal(received.tokenBudget, tokenBudget)
    assert.equal(received.profile, 'fast')
    assert.equal(received.profileReason, 'local schedule')
    assert.equal(pack.plan.tokenBudget, Math.min(tokenBudget, plan.tokenBudget))
    assert.equal(pack.quality.tokenBudget, pack.plan.tokenBudget)
    assert.equal(pack.quality.estimatedContextTokens, estimateTextTokens(snapshot.contextPrompt))
    assert.equal(pack.quality.tokenEstimatorVersion, TOKEN_ESTIMATOR_VERSION)
    assert.ok(pack.quality.estimatedContextTokens <= pack.plan.tokenBudget)
    assert.equal(snapshot.citationCount, count)
    assert.equal(snapshot.visibleOutput.includes('Airport schedule'), count === 2)
    assert.equal(snapshot.visibleOutput.includes('Ferry schedule'), count > 0)
    assert.equal(snapshot.missingEvidence, count === 0)
    assert.equal(pack.trace.some(step => step.stage === 'verify' && step.metadata.tokenBudget !== pack.plan.tokenBudget), false)
    if (count === 2) assert.equal(pack.contextPrompt, full.contextPrompt)
  }
}

async function runModelOperationRagChecks() {
  const { createConversationModelOperationSession } = require('../src/bootstrap/conversationModelOperationRuntime.ts')
  const { CHAT_REQUEST_SCHEMA } = require('../src/core/index.ts')
  const discovery = new AbortController()
  const task = new AbortController()
  const retrieval = new AbortController()
  const scopeReads = [], searches = [], hitChecks = [], indexedCalls = []
  const hit = { id: 'chunk', documentId: 'doc', title: 'Island notes', content: 'Island notes archive', ordinal: 0, score: -4, retrievalRevision: 'old' }
  const newer = { ...hit, content: 'Island notes revised', retrievalRevision: 'new' }
  const indexed = kind => async () => { indexedCalls.push(kind); return [] }
  let pack
  modelOperationPorts.set('@/bootstrap/conversationToolCatalog', {
    listConversationToolManifests: async () => [KNOWLEDGE_RAG_CONTEXT_PACK_MANIFEST],
  })
  modelOperationPorts.set('@/bootstrap/taskBoundToolRuntime', {
    async executeTaskBoundTool({ request, options }) {
      pack = await options.ragRuntime.buildContextPack(request.arguments, { signal: retrieval.signal })
      return { ok: true, output: pack.contextPrompt, metadata: { taskStatus: 'succeeded' } }
    },
  })
  modelOperationPorts.set('./knowledgeRepository', {
    knowledgeRepository: {
      async listDocuments({ signal }) { scopeReads.push(signal); return [{ id: 'doc', title: hit.title }] },
      async searchFts(input) { searches.push(input); return [searches.length === 1 ? hit : newer] },
      async markFtsHits(_hits, { signal }) { hitChecks.push(signal) },
      async filterCurrentFtsHits(hits, { signal }) {
        hitChecks.push(signal)
        return hits.length === 1 ? hits : hits.filter(row => row.retrievalRevision === newer.retrievalRevision).map(row => ({ ...row }))
      },
    },
    knowledgeHybridIndex: { searchHybrid: indexed('hybrid') },
    knowledgeAgenticIndex: { search: indexed('agentic') },
    knowledgeColbertIndex: { search: indexed('colbert') },
  })
  modelOperationPorts.set('./providerRuntime', { embedProviderText: indexed('provider embedding') })
  try {
    const identity = { providerId: 'provider', model: 'gpt-4o' }
    const session = await createConversationModelOperationSession({
      conversation: { ...identity, id: 'chat', messages: [], knowledgeSources: ['doc'],
        resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' } },
      provider: { id: 'provider', type: 'openai', models: ['gpt-4o'], enabled: true, apiKey: 'fixture-only',
        capabilities: { nativeTools: true, embeddings: true } },
      settings: { language: 'en', agentWorkflowAllowReadOnlyTools: true, knowledgeEnabled: true, embeddingMode: 'provider',
        ragMode: 'agentic', ragProfile: 'deep', ragRaptorEnabled: true, ragGraphEnabled: true, ragColbertEnabled: true },
      signal: discovery.signal,
    })
    discovery.abort()
    const request = session.prepareRequest({ ...identity, schema: CHAT_REQUEST_SCHEMA, conversationId: 'chat', messages: [], generationParameterSources: {} })
    await session.evaluateTurn({
      run: { ...identity, id: 'run' }, request, outputText: '', reasoningReplay: [], stepIndex: 0, signal: task.signal,
      calls: [{ callId: 'read', name: request.toolDefinitions[0].name, arguments: { query: 'island notes' } }],
    })
    assert.equal(scopeReads.length, 1)
    assert.equal(scopeReads[0], task.signal, 'the selected-document read belongs to the active operation, not catalog discovery')
    assert.deepEqual(indexedCalls, [], 'model operations must not issue extra indexed or provider embedding requests')
    assert.ok(searches.length > 1 && searches.every(input => input.signal === retrieval.signal))
    for (const search of searches) assert.deepEqual(search.knowledgeScope, { ids: new Set(['doc']), terms: [] })
    assert.equal(hitChecks.length, searches.length * 2 + 1, 'one combined check after the per-query attribution and validation')
    assert.ok(hitChecks.every(signal => signal === retrieval.signal))
    assert.deepEqual(pack.sources.map(source => source.id), ['chunk'])
    assert.ok(pack.contextPrompt.includes(newer.content))
    assert.ok(!JSON.stringify(pack).includes(hit.content))
  } finally {
    modelOperationPorts.clear()
  }
}

async function run() {
  runWorkflowRagArgumentCheck()
  await runWorkflowRagBindingCheck()
  await runModelOperationRagChecks()
  assert.ok(requiredRagCases.includes('rag:context_pack'), 'agent RAG contract covers context pack traces')
  assert.ok(requiredRagCases.includes('evidence_insufficient'), 'agent RAG contract covers evidence repair gating')
  assert.ok(requiredRagCases.includes('fallbackReasons'), 'agent RAG contract covers fallback reason evidence')
  await runConversationRagRuntimeAdapterChecks()
  assert.equal(RAG_RETRIEVAL_EVAL_SCHEMA, 'islemind.rag-retrieval-eval.v1', 'RAG retrieval eval schema is versioned')
  assert.deepEqual(RAG_RETRIEVAL_MODES, ['baseline', 'hybrid', 'agentic'], 'RAG retrieval eval compares baseline, hybrid, and agentic modes')

  for (const scenario of ['empty-index', 'missing-model', 'corrupted-model-file', 'provider-embedding-fallback', 'local-embedding-fallback']) {
    assert.ok(RAG_RETRIEVAL_BENCHMARK_CASES.some((item) => item.scenario === scenario), `benchmark fixtures cover ${scenario}`)
  }

  const benchmark = await runRagRetrievalBenchmark({
    language: 'en',
    ragMode: 'hybrid',
    ragProfile: 'deep',
    ragQueryRewriteEnabled: true,
    ragHydeEnabled: true,
    ragFlareEnabled: true,
    ragRaptorEnabled: true,
    ragGraphEnabled: true,
    ragCrossEncoderEnabled: true,
    ragColbertEnabled: true,
    ragLlmlinguaEnabled: true,
  }, { now: makeClock() })

  assert.equal(benchmark.schema, RAG_RETRIEVAL_EVAL_SCHEMA, 'benchmark run carries the retrieval eval schema')
  assert.equal(benchmark.cases.length, RAG_RETRIEVAL_BENCHMARK_CASES.length, 'benchmark run covers every registered retrieval case')
  assert.deepEqual(benchmark.modes, RAG_RETRIEVAL_MODES, 'benchmark run uses the registered retrieval modes')
  assert.equal(benchmark.qualityGate.passed, true, `retrieval quality gate should pass: ${benchmark.qualityGate.failures.join(', ')}`)

  for (const item of benchmark.cases) assertModeMatrix(item)

  for (const item of benchmark.cases.filter((candidate) => candidate.scenario === 'none')) {
    assert.ok(item.results.hybrid.recall >= item.results.baseline.recall, `${item.id} hybrid recall should not trail baseline`)
    assert.ok(item.results.agentic.recall >= item.results.hybrid.recall, `${item.id} agentic recall should not trail hybrid`)
    assert.ok(item.results.agentic.citationCoverage > 0, `${item.id} agentic result preserves citations`)
  }

  const emptyIndex = caseByScenario(benchmark, 'empty-index')
  for (const mode of RAG_RETRIEVAL_MODES) {
    assert.equal(emptyIndex.results[mode].missingEvidence, true, `empty index is marked missing evidence for ${mode}`)
    assert.ok(emptyIndex.results[mode].warningCodes.includes('empty-index'), `empty index warning is present for ${mode}`)
  }

  for (const scenario of ['missing-model', 'corrupted-model-file', 'provider-embedding-fallback', 'local-embedding-fallback']) {
    const item = caseByScenario(benchmark, scenario)
    for (const reason of item.expectedFallbackReasons) {
      assert.ok(item.results.hybrid.fallbackReasons.includes(reason), `${scenario} hybrid records ${reason}`)
      assert.ok(item.results.agentic.fallbackReasons.includes(reason), `${scenario} agentic records ${reason}`)
    }
  }

  assert.ok(benchmark.fallbackScenarioCoverage.includes('empty-index'), 'benchmark summary records empty-index coverage')
  assert.ok(benchmark.fallbackScenarioCoverage.includes('missing-model'), 'benchmark summary records missing-model coverage')
  assert.ok(benchmark.fallbackReasons.includes('provider-embedding-unavailable'), 'benchmark summary records provider embedding fallback')
  assert.ok(benchmark.fallbackReasons.includes('local-embedding-unavailable'), 'benchmark summary records local embedding fallback')
  assert.ok(benchmark.modeSummaries.agentic.averageRecall >= benchmark.modeSummaries.baseline.averageRecall, 'agentic summary recall stays at least baseline')

  runArchitectureContractSmoke({
    label: 'Agent RAG quality',
    checkIds: ['agentic-workflow-engine-boundary', 'audit-evidence-boundary'],
  })

  console.log('Agent RAG quality tests passed')
}

if (require.main === module) {
  run().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = { run, requiredRagCases }

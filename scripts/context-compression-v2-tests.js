const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { runArchitectureContractSmoke } = require('./architecture-contract-smoke')
const { packChatMessages } = require('../src/bootstrap/contextPacking.ts')
const { decideRemoteCompact } = require('../src/bootstrap/providerRemoteCompact.ts')
const { completeTrace, sanitizeTrace } = require('../src/services/chatTraceUtils.ts')
const { createContextPackingPolicy } = require('../src/modules/assistant-runtime/index.ts')
const { estimateMessageTokens, estimateTextTokens } = require('../src/services/tokenUsage.ts')

const MODEL_SUMMARY_PROVIDER = {
  id: 'relay-no-native-compaction',
  type: 'openai-compatible',
  name: 'Relay',
  baseUrl: 'https://relay.example/v1',
  apiKey: 'sk-context-compression-00000000000000',
  models: ['relay-model'],
  enabled: true,
}

function pressuredMessages() {
  return Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: 'x'.repeat(4000),
  }))
}

function compactDecisionFor(settings) {
  return decideRemoteCompact({
    provider: MODEL_SUMMARY_PROVIDER,
    model: 'relay-model',
    messages: pressuredMessages(),
    budgetTokens: 8000,
    estimatedInputTokens: 40000,
    settings: { remoteCompactMode: 'auto', remoteCompactThreshold: 0.5, ...settings },
  })
}

// The selected-model summary path is opt-in. Without the switch a provider that has no
// native compaction must keep local structured packing and must not spend an extra request.
function assertModelSummaryStrategyIsOptIn() {
  for (const settings of [{}, { modelContextCompressionEnabled: false }]) {
    const decision = compactDecisionFor(settings)
    assert.equal(decision.enabled, true, 'context pressure still admits compaction without the switch')
    assert.equal(decision.strategy, 'local-structured-v2', 'local structured packing stays the default strategy')
  }

  const optedIn = compactDecisionFor({ modelContextCompressionEnabled: true })
  assert.equal(optedIn.enabled, true, 'opting in keeps compaction admitted')
  assert.equal(optedIn.strategy, 'application-model-summary', 'opting in selects the selected-model summary strategy')
  assert.equal(optedIn.reason, 'application_model_summary', 'the decision reason records the selected-model summary')
  assert.equal(optedIn.nativeServerCompact, false, 'the selected-model summary pre-shrinks client-side')
}

// A compaction step whose request is still in flight must render as running, otherwise the
// user sees a finished zero-duration step while the summary is still being generated.
function assertRunningCompactionTraceSurvivesSanitization() {
  const startedAt = 1_700_000_000_000
  const running = sanitizeTrace({
    id: 'compact-1',
    type: 'system',
    title: 'compact',
    status: 'running',
    startedAt,
  })
  assert.equal(running.status, 'running', 'an in-flight compaction step stays running')
  assert.equal(running.completedAt, undefined, 'an in-flight compaction step has no completion time')

  const settled = sanitizeTrace(completeTrace({
    id: 'compact-1',
    type: 'system',
    title: 'compact',
    status: 'running',
    startedAt,
  }))
  assert.equal(settled.status, 'done', 'a settled compaction step reports done')
  assert.ok(settled.completedAt, 'a settled compaction step carries a completion time')

  const planningSource = fs.readFileSync(
    path.join(__dirname, '../src/modules/assistant-runtime/application/assistantConversationRequestPlanningRuntime.ts'),
    'utf8',
  )
  assert.match(
    planningSource,
    /recordRunning\(input, \{\s*id: summaryTraceId,/,
    'the compaction step is recorded as running before the summary request starts',
  )
  assert.doesNotMatch(
    planningSource,
    /id: `\$\{summaryTraceId\}-(done|fallback)`/,
    'the terminal compaction record reuses the running step id instead of opening a second step',
  )
}

function assertFinalTrimmedHistoryCoverage(policy) {
  const constraint = '必须保留付款币种为人民币'
  const messages = [
    ...Array.from({ length: 8 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `earlier-${index} ${'ordinary history detail '.repeat(40)}`,
    })),
    { role: 'assistant', content: `${constraint}。${'账单要求继续核对。'.repeat(60)}` },
    { role: 'user', content: `current-request ${'ordinary final detail '.repeat(40)} latest-tail` },
  ]
  const snapshot = JSON.stringify(messages)
  for (const contextPrompt of ['', '参'.repeat(385)]) {
    const packed = policy.packChatMessages({ messages, contextPrompt, modelContextWindow: 1200, maxOutputTokens: 256 })
    assert.equal(packed.messages.length, 1, 'summary framing leaves only the latest message in this pressured history')
    assert.equal(packed.trimmedCount, 9, 'all messages removed after reserving summary framing are counted')
    assert.equal(packed.compressionMetadata.sourceMessageCount + packed.compressionMetadata.keptMessageCount, messages.length,
      'the final summary source and retained message counts cover the complete history')
    assert.deepEqual(packed.compressionMetadata.sourceRoleCounts, { user: 4, assistant: 5 }, 'summary role counts cover the final trimmed history')
    assert.deepEqual(packed.compressionMetadata.keptRoleCounts, { user: 1, assistant: 0 }, 'retained role counts match the final request')
    assert.ok(packed.contextPrompt.includes(constraint), 'a newly trimmed constraint enters the actual summary payload')
    assert.ok(packed.messages[0].content.includes('current-request') && packed.messages[0].content.endsWith('latest-tail'),
      'the retained current request keeps its beginning and end even under a tight budget')
    assert.ok(packed.compressionMetadata.summaryTokens <= packed.compressionMetadata.summaryTokenBudget, 'the regenerated summary stays inside its stable allocation')
    assert.ok(packed.estimatedInputTokens <= packed.budgetTokens, 'summary framing and retained content share the complete message budget')
    assert.ok(packed.fixedTokens + packed.estimatedInputTokens <= packed.modelBudgetTokens, 'tight packing also respects the complete model budget')
    if (!contextPrompt) {
      assert.equal(packed.messages[0].content, messages.at(-1).content, 'the latest request is unchanged when it fits beside the regenerated summary')
      assert.equal(packed.compressionMetadata.sourceTokens, estimateMessageTokens(messages.slice(0, -1)), 'source tokens include every final trimmed message')
      assert.equal(packed.truncatedSingleMessage, false, 'a fitting latest request does not claim single-message truncation')
    } else {
      assert.equal(packed.budgetTokens, 256, 'the tight fixture exercises the minimum message allocation')
      assert.equal(packed.truncatedSingleMessage, true, 'tight packing discloses truncation of the retained request')
    }
  }
  assert.equal(JSON.stringify(messages), snapshot, 'reassigning summary sources does not mutate caller history')
}

function assertPackingBudgetBoundaries(policy) {
  for (const length of [419, 420, 421]) {
    const content = 'm'.repeat(length)
    const packed = policy.packChatMessages({
      messages: [{ role: 'user', content }],
      contextPrompt: 'c'.repeat(320),
      modelContextWindow: 1200,
      maxOutputTokens: 100,
    })
    assert.equal(packed.budgetTokens, 420, 'the boundary fixture exposes its exact message allocation')
    assert.equal(packed.compressionTriggered, length > 420, 'compression starts only above the message allocation')
    assert.equal(packed.truncatedSingleMessage, length > 420, 'only the oversized single request is truncated')
    assert.equal(packed.trimmedCount, 0, 'single-request packing does not manufacture historical summary sources')
    assert.equal(packed.contextPrompt, 'c'.repeat(320), 'single-request packing adds no history summary framing')
    assert.ok(packed.fixedTokens + packed.estimatedInputTokens <= packed.modelBudgetTokens, 'single-request packing stays inside its complete allocation')
    if (length <= 420) assert.equal(packed.messages[0].content, content, 'requests at or below the allocation are preserved exactly')
  }

  const packed = policy.packChatMessages({
    messages: Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'm'.repeat(100) })),
    contextPrompt: 'c'.repeat(484),
    modelContextWindow: 1200,
    maxOutputTokens: 100,
  })
  assert.equal(packed.budgetTokens, 256, 'the framing fixture exercises the minimum message allocation')
  assert.equal(packed.trimmedCount + packed.messages.length, 12, 'tight summary allocation accounts for all source messages')
  assert.ok(packed.fixedTokens + packed.estimatedInputTokens <= packed.modelBudgetTokens, 'complete summary framing and a single retained request fit together')
}

function run() {
  const semanticMessages = [
    { role: 'user', content: `用户约束: 必须保留本地压缩回退。${'constraint detail '.repeat(60)}` },
    { role: 'assistant', content: `已确认决策: 采用 structured-v2。${'decision detail '.repeat(60)}` },
    { role: 'user', content: `失败与风险: 验证可能 timeout。${'risk detail '.repeat(60)}` },
    { role: 'assistant', content: `待办与下一步: 运行测试并检查 src/services/contextPacker.ts。${'action detail '.repeat(60)}` },
    { role: 'user', content: `重要引用: docs/architecture/architecture.md scripts/context-compression-v2-tests.js。${'reference detail '.repeat(50)}` },
    ...Array.from({ length: 9 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `recent retained message ${index} ${'recent detail '.repeat(70)}`,
    })),
  ]
  const localPacked = packChatMessages({
    messages: semanticMessages,
    contextPrompt: 'retrieved context',
    modelContextWindow: 2600,
    maxOutputTokens: 256,
  })
  const remoteProbe = packChatMessages({
    messages: semanticMessages,
    contextPrompt: 'retrieved context',
    modelContextWindow: 2600,
    maxOutputTokens: 256,
    localCompression: false,
  })

  assert.equal(localPacked.compressionMetadata.schemaVersion, 2, 'local compression exposes metadata schema v2')
  assert.equal(localPacked.compressionMetadata.strategy, 'structured-v2', 'local compression uses the structured-v2 strategy')
  for (const heading of ['用户约束', '已确认决策', '失败与风险', '待办与下一步', '重要引用']) {
    assert.ok(localPacked.contextPrompt.includes(heading), `budget compaction preserves the ${heading} section`)
  }
  assert.ok(localPacked.contextPrompt.includes('src/services/contextPacker.ts'), 'budget compaction preserves a stable source reference')
  assert.ok(localPacked.compressionMetadata.summarySectionCount >= 5, 'local compression reports semantic section coverage')
  assert.ok(localPacked.compressionMetadata.summaryTokens <= localPacked.compressionMetadata.summaryTokenBudget, 'local compression stays inside its summary budget')
  assert.equal(remoteProbe.trimmedCount, 0, 'remote compact probe keeps untrimmed history')
  assert.equal(remoteProbe.compressionTriggered, false, 'remote compact probe bypasses local compression')

  const reserveCalls = []
  const targetPolicy = createContextPackingPolicy({
    estimateMessageTokens,
    estimateTextTokens,
    estimateReasoningReserve(input) {
      reserveCalls.push(input)
      return 0
    },
  })
  const targetPacked = targetPolicy.packChatMessages({
    messages: semanticMessages,
    contextPrompt: 'retrieved context',
    modelContextWindow: 2600,
    maxOutputTokens: 256,
  })
  assert.deepEqual(targetPacked, localPacked, 'bootstrap preserves exact target packing output')
  assert.deepEqual(reserveCalls, [{
    reasoningEffort: undefined,
    provider: undefined,
    providerType: undefined,
    model: undefined,
  }], 'target packing delegates one exact reasoning-reserve input')

  const frozenMessages = Object.freeze([
    Object.freeze({ role: 'user', content: 'fallback must not win', responseText: '' }),
    Object.freeze({ role: 'assistant', content: 'ignored error', status: 'error' }),
    Object.freeze({ role: 'assistant', content: 'ignored cancellation', status: 'cancelled' }),
    Object.freeze({
      role: 'user',
      content: '',
      attachments: Object.freeze([Object.freeze({
        id: 'attachment-1',
        type: 'text',
        uri: 'file:///fixture.txt',
        name: 'fixture.txt',
        mimeType: 'text/plain',
        size: 128,
      })]),
    }),
  ])
  const frozenSnapshot = JSON.stringify(frozenMessages)
  const filtered = targetPolicy.packChatMessages({
    messages: frozenMessages,
    modelContextWindow: 4096,
    maxOutputTokens: 128,
  })
  assert.deepEqual(filtered.messages, [{ role: 'user', content: '' }], 'packing keeps attachment-only input while responseText precedence and terminal filtering stay exact')
  assert.equal(JSON.stringify(frozenMessages), frozenSnapshot, 'packing does not mutate frozen caller messages or attachments')
  assert.deepEqual(
    targetPolicy.packChatMessages({ messages: semanticMessages, contextPrompt: 'retrieved context', modelContextWindow: 2600, maxOutputTokens: 256 }),
    targetPacked,
    'repeated packing is deterministic',
  )
  assertFinalTrimmedHistoryCoverage(targetPolicy)

  const accountingPolicy = createContextPackingPolicy({
    estimateTextTokens: (text) => text.length,
    estimateMessageTokens: (messages) => messages.reduce((total, message) => total + message.content.length, 0),
    estimateReasoningReserve: () => 0,
  })
  const accountingContext = 'c'.repeat(300)
  const accountingPacked = accountingPolicy.packChatMessages({
    messages: Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: 'm'.repeat(100),
    })),
    contextPrompt: accountingContext,
    systemPrompt: 's'.repeat(20),
    modelContextWindow: 1200,
    maxOutputTokens: 100,
  })
  const summaryPrompt = accountingPacked.contextPrompt.slice(accountingContext.length + 2)
  assert.ok(summaryPrompt.startsWith('历史摘要\n'), 'compressed context keeps a separately attributable history summary')
  assert.equal(
    accountingPacked.estimatedInputTokens,
    accountingPacked.messageTokens + summaryPrompt.length,
    'compressed input accounting charges the base context only through fixedTokens',
  )
  assert.ok(
    accountingPacked.fixedTokens + accountingPacked.estimatedInputTokens <= accountingPacked.modelBudgetTokens,
    'compressed input accounting stays inside the complete model budget',
  )
  assertPackingBudgetBoundaries(accountingPolicy)

  const reservedPolicy = createContextPackingPolicy({
    estimateMessageTokens,
    estimateTextTokens,
    estimateReasoningReserve: () => 1024,
  })
  const reserved = reservedPolicy.packChatMessages({
    messages: [{ role: 'user', content: 'reasoning reserve probe' }],
    modelContextWindow: 4096,
    maxOutputTokens: 256,
  })
  assert.equal(reserved.reasoningReserveTokens, 1024, 'target packing uses the injected reasoning reserve exactly')
  assert.equal(reserved.reservedOutputTokens, 1280, 'target packing adds output and reasoning reserves exactly once')
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', 'src', 'services', 'contextPacker.ts')),
    false,
    'retired context-packer facade must stay deleted',
  )

  runArchitectureContractSmoke({
    label: 'Context compression v2',
    checkIds: ['context-pipeline-boundary'],
  })

  assertModelSummaryStrategyIsOptIn()
  assertRunningCompactionTraceSurvivesSanitization()

  console.log('Context compression v2 tests passed')
}

if (require.main === module) run()

module.exports = { run }

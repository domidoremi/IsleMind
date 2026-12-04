import { checkFinalProviderRequestCapacity, isProviderContextOverflow, prepareFinalProviderRequestCapacity } from './providerContextCapacity'
import { executeHttpSseChat, executeProviderRuntimeChat, type HttpSseExecutionInput, type ProviderRuntimeChatExecutionInput, type RuntimeFallbackPlan } from './providerRuntimeExecutor'
import { assistantRunBudgetStore } from './assistantRunGovernance'
import { recordProviderUsageAttempt } from './usageStatisticsRuntime'
import { executionResources } from './executionResources'
import { providerRemoteCompactLifecycle } from './providerRemoteCompactLifecycle'
import { recordProviderRuntimeFailure } from './providerRuntimeHealth'
import { providerRequestSerializer, resolveExplicitDashScopeOutputReservation } from './providerRequestBinding'
import { planChatContext } from './contextPlanning'
import { applyProviderPreset } from './providerRegistry'
import { resolveProxyPolicy } from './providerProxyPolicy'
import { buildProviderFallbackCandidates } from './providerFallbackCandidates'
import { getModelConfig, mergeModelConfig } from '@/types/modelCatalog'
import { CHAT_REQUEST_SCHEMA, freezeChatRequest } from '@/core'
import type { AIProvider } from '@/types/providerContracts'
import { buildAnthropicAttachmentPart, buildGoogleAttachmentPart, buildOpenAIChatAttachmentPart, buildOpenAIResponsesAttachmentPart,
  MAX_PROVIDER_REQUEST_CODE_UNITS,
  createProviderRouteAssemblyPolicy, evaluateProviderPayloadRules, mapOpenAICompatibleModels, providerCompatibilityCapabilityCanBeSentForProvider,
  type ProviderExecutionTarget, type ProviderRuntimeChatRequest } from '@/modules/providers'
import * as packing from '@/modules/assistant-runtime'

// Public-barrel re-exports are getters. Preserve the real implementation while
// exposing configurable properties for the compression call-count assertions.
jest.mock('@/modules/assistant-runtime', () => {
  const actual = jest.requireActual('@/modules/assistant-runtime')
  return { ...actual, summarizeContextPackingHistory: jest.fn(actual.summarizeContextPackingHistory) }
})
import { parseProviderChatCompletionJson, parseProviderStreamEvent } from './providerResponsePolicies'

jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: { settle: jest.fn(async () => undefined) } }))
jest.mock('./usageStatisticsRuntime', () => ({ recordProviderUsageAttempt: jest.fn(async () => undefined) }))
jest.mock('./providerHealthRepository', () => ({ loadProviderHealthSnapshot: async () => ({ records: [] }) }))
jest.mock('./providerRuntimeHealth', () => ({
  ...jest.requireActual('./providerRuntimeHealth'),
  resolveProviderRuntimeHealthView: async () => undefined,
  recordProviderRuntimeSuccess: jest.fn(),
  recordProviderRuntimeFailure: jest.fn(async (input) => ({ trigger: input.status === 503 ? 'server_error' : 'unknown', retryable: false, source: 'status', evidence: {} })),
}))
jest.mock('./providerRemoteCompactLifecycle', () => ({ providerRemoteCompactLifecycle: { getCompactionGuardState: jest.fn(() => ({ autoDisabled: false })) } }))
jest.mock('@/platform/native/runtimeLog', () => ({ appendRuntimeLog: jest.fn() }))
jest.mock('@/services/runtimeEvents', () => ({ emitRuntimeEvent: jest.fn() }))
jest.mock('./providerRetryRuntime', () => ({ ...jest.requireActual('./providerRetryRuntime'), delayProviderRetry: async () => undefined }))
jest.mock('./providerResponsePolicies', () => ({ ...jest.requireActual('./providerResponsePolicies'),
  parseProviderNonStreamingResponse: async () => ({ text: 'answer', traces: [], usage: { source: 'provider', inputTokens: 20, outputTokens: 10, totalTokens: 30 } }),
}))

const routes = createProviderRouteAssemblyPolicy({ compatibilityCapabilityCanBeSent: providerCompatibilityCapabilityCanBeSentForProvider })
let nextProvider = 0
function provider(window = 6000): AIProvider {
  return { id: `capacity-test-${nextProvider++}`, name: 'Capacity', type: 'openai-compatible', enabled: true,
    baseUrl: 'https://example.invalid/v1', apiKey: 'test-only', apiKeySource: { kind: 'primary' }, models: ['capacity-model'],
    modelConfigs: mapOpenAICompatibleModels({ data: [{ id: 'capacity-model', context_window: window,
      max_output_tokens: 512, supported_parameters: ['tools'] }] }, 'openai-compatible'),
  }
}
function history() {
  return [
    ...Array.from({ length: 12 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const,
      content: `Older fact ${index}; must retain the confirmed project constraint. ${'older details '.repeat(350)}` })),
    ...Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, content: `Recent note ${index}` })),
    { role: 'user' as const, content: '  Current task: preserve this exact user request.\n' },
  ]
}
function request(window = 6000): ProviderRuntimeChatRequest {
  return { provider: provider(window), model: 'capacity-model', messages: history(), generationParameterSources: {}, maxTokens: 100 }
}
function body(req: ProviderRuntimeChatRequest) { return { messages: [{ role: 'system', content: 'Authoritative instructions' }, ...req.messages], max_tokens: 100 } }
function fixture(window = 6000) {
  const req = request(window)
  const targets: ProviderExecutionTarget[] = []
  req.onExecutionTarget = async (target) => { targets.push(target) }
  req.settings = { upstreamMaxRetries: 0 }
  const wire = jest.fn(async () => new Response('{}', { status: 200 }))
  const fallbackWire = jest.fn(async () => new Response('{}', { status: 200 }))
  const onDone = jest.fn()
  const onError = jest.fn()
  const decisions: RuntimeFallbackPlan[] = []
  const input: HttpSseExecutionInput = { req, url: 'https://example.invalid/v1/chat/completions', headers: {},
    body: JSON.stringify(body(req)), stream: false, controller: new AbortController(),
    resolveRoute: providerRequestSerializer.serialize, onChunk: jest.fn(), onDone, onError, onTrace: jest.fn(),
    transport: { assembleRoute: routes.assemble, resolveEndpoint: routes.resolveEndpoint, endpointHost: () => 'example.invalid',
      toWebSocketUrl: (url) => url.replace('https:', 'wss:'), requestStream: wire, request: fallbackWire, readResponseText: async (response) => response.text() },
    buildFallbackCandidates: buildProviderFallbackCandidates, fallbackEffects: { logDecision: async (_req, plan) => { decisions.push(plan) }, recordRouteFailure: async () => undefined, recordRouteSuccess: async () => undefined },
  }
  return { input, targets, wire, fallbackWire, onDone, onError, decisions }
}
const overflow = () => new Response('{"error":{"code":"context_length_exceeded","message":"maximum context length exceeded"}}', { status: 400 })

test('manual deployment bounds constrain both admission and uncapped output reservations', () => {
  const req = request(6000)
  req.provider.modelDeploymentOverrides = { schema: 'islemind.provider-model-deployments.v1', models: {
    'capacity-model': { contextWindow: 2000, maxOutputTokens: 128 },
  } }
  const result = checkFinalProviderRequestCapacity({ ...req, body: { messages: [{ role: 'user', content: 'hello' }] } })
  expect(result.reservedOutputTokens).toBe(128)
  expect(result.limit).toBeLessThanOrEqual(2000)
  expect(() => checkFinalProviderRequestCapacity({ ...req, body: body(req) })).toThrow('context_capacity')
})
beforeEach(() => { jest.clearAllMocks(); jest.mocked(providerRemoteCompactLifecycle.getCompactionGuardState).mockReturnValue({ autoDisabled: false } as ReturnType<typeof providerRemoteCompactLifecycle.getCompactionGuardState>) })
afterEach(() => { jest.restoreAllMocks(); expect(executionResources.retainedTextBytes).toBe(0) })

test('an uncapped wire request reserves the model maximum, never the app default', () => {
  const req = request(1000)
  const body = { messages: [{ role: 'user', content: 'hello' }] }
  expect(checkFinalProviderRequestCapacity({ ...req, body }).reservedOutputTokens).toBe(512)
  req.provider.modelConfigs![0].defaultMaxTokens = 100
  req.provider.modelConfigs![0].maxOutputTokens = 900
  expect(checkFinalProviderRequestCapacity({ ...req, body }).reservedOutputTokens).toBe(512)
  req.provider.modelConfigs![0].outputTokenLimit = { tokens: 900, source: 'provider' }
  expect(() => checkFinalProviderRequestCapacity({ ...req, body })).toThrow('context_capacity')
  delete req.provider.modelConfigs![0].outputTokenLimit
  expect(() => checkFinalProviderRequestCapacity({ ...req, body })).toThrow('invalid_capacity')
  expect(checkFinalProviderRequestCapacity({ ...req, body: { ...body, max_tokens: 100 } }).reservedOutputTokens).toBe(100)
})

test.each(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])(
  'uncapped %s reserves the exact documented 384K maximum, not a rounded display value', (model) => {
    const req = request()
    req.model = model
    req.provider.presetId = 'deepseek'
    req.provider.baseUrl = 'https://api.deepseek.com'
    expect(checkFinalProviderRequestCapacity({ ...req, body: { messages: [] } }).reservedOutputTokens).toBe(393216)
    expect(getModelConfig(model, req.provider.type).outputTokenLimit).toEqual({ tokens: 393216, source: 'catalog' })
  },
)

test.each(['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'])(
  'uncapped official %s reserves the upstream default while explicit output can exceed it', (model) => {
    const req = request()
    req.model = model
    req.provider.presetId = 'moonshot'
    req.provider.baseUrl = 'https://api.moonshot.ai/v1'
    req.provider.modelConfigs = []
    const uncapped = { messages: [{ role: 'user', content: 'hello' }] }
    expect(checkFinalProviderRequestCapacity({ ...req, body: uncapped }).reservedOutputTokens).toBe(131072)
    expect(checkFinalProviderRequestCapacity({ ...req, body: { ...uncapped, max_completion_tokens: 262144 } }).reservedOutputTokens).toBe(262144)
    expect(() => checkFinalProviderRequestCapacity({ ...req, body: { ...uncapped, max_completion_tokens: 1048576 } })).toThrow('context_capacity')
  },
)

test.each(['gemini-4-carbon', 'gemini-4-argon', 'gemini-4-neon', 'gemini-4-hydrogen'])(
  '%s uncapped admission uses the REST hop limit even if discovery advertises 1M long decode', model => {
    const req = request()
    req.model = model
    req.provider = { ...req.provider, type: 'google', modelConfigs: [{
      ...getModelConfig(model, 'google'), source: 'remote', maxOutputTokens: 1048576,
      outputTokenLimit: { tokens: 1048576, source: 'provider' },
    }] }
    const body = { contents: [{ role: 'user', parts: [{ text: 'Hello.' }] }] }
    expect(checkFinalProviderRequestCapacity({ ...req, body }).reservedOutputTokens).toBe(65536)
    expect(checkFinalProviderRequestCapacity({ ...req, body: { ...body, generationConfig: { maxOutputTokens: 32768 } } }).reservedOutputTokens).toBe(32768)
    expect(() => checkFinalProviderRequestCapacity({ ...req, body: { ...body, generationConfig: { maxOutputTokens: 1048576 } } })).toThrow('context_capacity')
  },
)

test.each([
  { presetId: 'custom-endpoint' as const, baseUrl: 'https://relay.example.test/v1' },
  { presetId: 'custom-endpoint' as const, baseUrl: 'https://api.moonshot.ai.example.test/v1' },
  { presetId: 'siliconflow' as const, baseUrl: 'https://api.siliconflow.cn/v1' },
])('does not apply Moonshot output defaults to a different contract ($baseUrl)', (contract) => {
  const req = request()
  req.model = 'kimi-k3.1-pro'
  req.provider = { ...req.provider, ...contract, name: 'Moonshot Kimi', modelConfigs: [] }
  expect(() => checkFinalProviderRequestCapacity({ ...req, body: { messages: [] } })).toThrow('context_capacity')
})

test.each(['https://api.moonshot.ai/v1', 'https://api.moonshot.cn/v1'])(
  'recognizes the documented output default on the official endpoint %s', (baseUrl) => {
    const req = request()
    req.model = 'kimi-k3.1-pro'
    req.provider = { ...req.provider, presetId: 'custom-endpoint', baseUrl, modelConfigs: [] }
    expect(checkFinalProviderRequestCapacity({ ...req, body: { messages: [] } }).reservedOutputTokens).toBe(131072)
  },
)

test.each(['qwen3.8-27b', 'qwen3.7-max', 'glm-5.2'])(
  'DashScope %s legacy answer caps reserve the separately bounded thinking output', (model) => {
    const req = request(100_000)
    req.model = model
    req.provider.presetId = 'dashscope'
    req.provider.baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const body = { messages: [], max_tokens: 100, enable_thinking: true, thinking_budget: 500 }
    expect(checkFinalProviderRequestCapacity({ ...req, body }).reservedOutputTokens).toBe(600)
  },
)

test('DashScope combined caps include the documented ten-token tolerance without double counting thinking', () => {
  const req = request(100_000)
  req.model = 'qwen3.8-max'
  req.provider.presetId = 'dashscope'
  const body = { messages: [], max_completion_tokens: 100, enable_thinking: true, thinking_budget: 500 }
  expect(checkFinalProviderRequestCapacity({ ...req, body }).reservedOutputTokens).toBe(110)
})

test('an explicit DashScope combined cap preserves long plain chat history that fits the final request', () => {
  const model = 'qwen3.7-max'
  const requestedModel = 'long-chat'
  const dashscope = applyProviderPreset({
    ...provider(), baseUrl: undefined,
    models: [model], modelConfigs: [], modelAliases: [{ alias: requestedModel, model }],
  }, 'dashscope')
  const canonical = freezeChatRequest({
    schema: CHAT_REQUEST_SCHEMA, conversationId: 'long-dashscope-chat', providerId: dashscope.id,
    model: requestedModel, reasoningEffort: 'high', maxTokens: 8192,
    generationParameterSources: { maxTokens: 'explicit' },
    messages: [
      // 46,750 CJK characters per message, below the 50,000-character composer limit.
      ...Array.from({ length: 12 }, (_, index) => ({ id: `history-${index}`, role: index % 2 ? 'assistant' : 'user',
        text: `${index}: ${'\u5408\u6210\u8bb0\u5f55\u3002'.repeat(9350)}` })),
      { id: 'latest', role: 'user', text: 'Compare the earlier synthetic notes.' },
    ],
  })
  const messages = canonical.messages.flatMap(({ role, text }) => role === 'user' || role === 'assistant' ? [{ role, content: text }] : [])
  const { maxTokens, reasoningEffort, generationParameterSources } = canonical
  const request = { provider: dashscope, model, requestedModel, maxTokens, reasoningEffort, generationParameterSources }
  const planningInput = {
    ...request, messages, modelContextWindow: getModelConfig(model, dashscope.type, dashscope).contextWindow,
    maxOutputTokens: 8192, settings: { remoteCompactMode: 'off' as const },
  }
  const reservedOutputTokens = resolveExplicitDashScopeOutputReservation(request)
  const plan = planChatContext({ ...planningInput, reservedOutputTokens })
  const { body, decision } = providerRequestSerializer.serialize({ ...request, stream: true, messages: plan.messages })
  const capacity = checkFinalProviderRequestCapacity({ ...request, body })

  expect(decision.blocked).toBe(false)
  expect(evaluateProviderPayloadRules({ body, messages: plan.messages, mode: 'block' }).blocked).toBe(false)
  expect(body.model).toBe(model)
  expect(body.max_completion_tokens).toBe(8192)
  expect(plan.packed.reservedOutputTokens).toBe(capacity.reservedOutputTokens)
  expect(plan.packed.compressionTriggered).toBe(false)
  expect(body.messages).toHaveLength(messages.length)
  expect(body.messages).toEqual(messages)
  expect(planChatContext(planningInput).packed.compressionTriggered).toBe(true)
})

test.each([
  ['relay', 'https://relay.example.test/compatible-mode/v1'],
  ['lookalike', 'https://dashscope.aliyuncs.com.example.test/compatible-mode/v1'],
  ['untrusted transport', 'http://dashscope.aliyuncs.com/compatible-mode/v1'],
  ['different path', 'https://dashscope.aliyuncs.com/v1'],
] as const)('does not reduce the planning reservation for a DashScope preset on a %s endpoint', (_label, baseUrl) => {
  const req = { ...request(), model: 'qwen3.7-max', maxTokens: 8192, generationParameterSources: { maxTokens: 'explicit' as const } }
  req.provider = { ...req.provider, presetId: 'dashscope', baseUrl }
  expect(providerRequestSerializer.serialize(req).body.max_completion_tokens).toBe(8192)
  expect(resolveExplicitDashScopeOutputReservation(req)).toBeUndefined()
})

test.each([
  ['provider-default', 'qwen3.7-max', 'dashscope'],
  ['explicit', 'qwen3.8-27b', 'dashscope'],
  ['explicit', 'qwen3.7-max', 'custom-endpoint'],
] as const)('keeps conservative planning for %s on %s with the %s preset', (maxTokensSource, model, presetId) => {
  const req = { ...request(), model, maxTokens: 8192, generationParameterSources: { maxTokens: maxTokensSource } }
  req.provider = { ...req.provider, presetId,
    baseUrl: presetId === 'dashscope' ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : 'https://relay.example.test/v1' }
  const { body } = providerRequestSerializer.serialize(req)
  expect(typeof body.max_tokens).toBe(maxTokensSource === 'explicit' ? 'number' : 'undefined')
  expect(body.max_completion_tokens).toBeUndefined()
  expect(resolveExplicitDashScopeOutputReservation(req)).toBeUndefined()
})

test('reserves the hardened combined cap on a normalized official endpoint', () => {
  const req = { ...request(), model: 'qwen4-max', reasoningEffort: 'none' as const, maxTokens: 262144,
    generationParameterSources: { maxTokens: 'explicit' as const } }
  req.provider = { ...req.provider, presetId: 'custom-endpoint',
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions/' }
  const { body } = providerRequestSerializer.serialize(req)
  expect(body.max_completion_tokens).toBe(131072)
  expect(resolveExplicitDashScopeOutputReservation(req)).toBe(131082)
})

const officialDashScopeBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const officialDashScopeChatUrl = `${officialDashScopeBaseUrl}/chat/completions`

test.each([
  ['off', 'https://relay.example.test/gateway', officialDashScopeChatUrl, 8202],
  ['system-detected', undefined, officialDashScopeChatUrl, 8202],
  ['custom-base-url', 'https://relay.example.test/gateway', 'https://relay.example.test/gateway/compatible-mode/v1/chat/completions', undefined],
  ['custom-base-url', 'https://dashscope.aliyuncs.com/gateway', 'https://dashscope.aliyuncs.com/gateway/compatible-mode/v1/chat/completions', undefined],
] as const)('uses the effective chat endpoint with proxy mode %s and address %s', (proxyMode, proxyBaseUrl, effectiveUrl, reservation) => {
  const req: ProviderRuntimeChatRequest = {
    ...request(), provider: { ...provider(), presetId: 'dashscope', baseUrl: officialDashScopeBaseUrl },
    model: 'qwen3.7-max', maxTokens: 8192, generationParameterSources: { maxTokens: 'explicit' },
    settings: { proxyMode, proxyBaseUrl },
  }
  expect(resolveProxyPolicy({ ...req, url: officialDashScopeChatUrl }).effectiveUrl).toBe(effectiveUrl)
  expect(providerRequestSerializer.serialize(req).body.max_completion_tokens).toBe(8192)
  expect(resolveExplicitDashScopeOutputReservation(req)).toBe(reservation)
})

test('DashScope thinking reservation rejects a legacy answer cap that otherwise appears to fit', () => {
  const req = request(700)
  req.model = 'qwen3.8-27b'
  req.provider.presetId = 'dashscope'
  req.provider.modelConfigs = mapOpenAICompatibleModels({ data: [{
    id: req.model, context_window: 700, max_output_tokens: 512,
  }] }, 'openai-compatible')
  const body = { messages: [], max_tokens: 100, enable_thinking: true, thinking_budget: 500 }
  expect(() => checkFinalProviderRequestCapacity({ ...req, body })).toThrow('context_capacity')
  expect(checkFinalProviderRequestCapacity({
    ...req, body: { ...body, enable_thinking: false },
  }).reservedOutputTokens).toBe(100)
})

test('DashScope combined-cap tolerance also participates in final context admission', () => {
  const req = request(1000)
  req.model = 'qwen3.8-max'
  req.provider.presetId = 'dashscope'
  req.provider.modelConfigs = mapOpenAICompatibleModels({ data: [{
    id: req.model, context_window: 1000, max_output_tokens: 512,
  }] }, 'openai-compatible')
  const measured = checkFinalProviderRequestCapacity({ ...req, body: { messages: [], max_completion_tokens: 100 } })
  const capWithoutTolerance = measured.limit - measured.rawInputTokens
  expect(() => checkFinalProviderRequestCapacity({
    ...req, body: { messages: [], max_completion_tokens: capWithoutTolerance },
  })).toThrow('context_capacity')
})

test.each(['glm-5.3', 'deepseek-v4-pro'])(
  'DashScope %s legacy caps already include thinking, including ignored GLM thinking_budget', (model) => {
    const req = request(100_000)
    req.model = model
    req.provider.presetId = 'dashscope'
    expect(checkFinalProviderRequestCapacity({ ...req, body: { messages: [], max_tokens: 100, thinking_budget: 500 } }).reservedOutputTokens).toBe(100)
  },
)

test('DashScope cannot treat unbounded default or mandatory thinking as an answer-only cap', () => {
  const req = request(100_000)
  req.provider.presetId = 'dashscope'
  for (const model of ['qwen3.8-27b', 'qwen3.8-2.4t-a95b', 'qwen3.7-max-preview']) {
    req.model = model
    expect(() => checkFinalProviderRequestCapacity({ ...req, body: { messages: [], max_tokens: 100 } })).toThrow('reasoning_estimate_unavailable')
  }
  req.model = 'qwen3.8-27b'
  expect(checkFinalProviderRequestCapacity({ ...req, body: { messages: [], max_tokens: 100, enable_thinking: false } }).reservedOutputTokens).toBe(100)
  req.model = 'qwen3.8-2.4t-a95b'
  expect(() => checkFinalProviderRequestCapacity({ ...req, body: { messages: [], max_tokens: 100, enable_thinking: false } })).toThrow('reasoning_estimate_unavailable')
})

test.each(['id-only discovery', 'legacy remote', 'remerged legacy remote'])(
  '%s cannot turn inferred output defaults into an uncapped bound', (source) => {
    const req = request()
    const model = req.model = 'custom-no-output-metadata'
    const legacy = { ...getModelConfig(model, 'openai-compatible'), source: 'remote' as const }
    req.provider.modelConfigs = source === 'id-only discovery'
      ? mapOpenAICompatibleModels({ data: [{ id: model }] }, 'openai-compatible')
      : [source === 'legacy remote' ? legacy : mergeModelConfig(model, 'openai-compatible', legacy)]
    expect(req.provider.modelConfigs[0]).toMatchObject({ source: 'remote', maxOutputTokens: 4096 })
    const body = { messages: [{ role: 'user', content: 'hello' }] }
    expect(() => checkFinalProviderRequestCapacity({ ...req, body })).toThrow('invalid_capacity')
    expect(checkFinalProviderRequestCapacity({ ...req, body: { ...body, max_tokens: 100 } }).reservedOutputTokens).toBe(100)
  },
)

test('catalog evidence survives id-only discovery and legacy rows without trusting their display limits', () => {
  const req = request()
  req.model = 'gpt-4o'
  const legacy = { ...getModelConfig(req.model), maxOutputTokens: 1, source: 'remote' as const }
  delete legacy.outputTokenLimit
  for (const modelConfigs of [[], [legacy], mapOpenAICompatibleModels({ data: [{ id: req.model }] }, 'openai-compatible')]) {
    req.provider.modelConfigs = modelConfigs
    expect(checkFinalProviderRequestCapacity({ ...req, body: { messages: [] } }).reservedOutputTokens).toBe(16384)
  }
})

test('uncapped admission preserves the raw provider limit across inferred context clamping and persistence', () => {
  const req = request()
  req.provider.modelConfigs = mapOpenAICompatibleModels({ data: [{ id: req.model, max_output_tokens: 60_000 }] }, 'openai-compatible')
  const persisted = JSON.parse(JSON.stringify(req.provider.modelConfigs[0]))
  req.provider.modelConfigs = [mergeModelConfig(req.model, 'openai-compatible', { ...persisted, contextWindow: 60_000 })]
  expect(req.provider.modelConfigs[0].maxOutputTokens).toBe(32768)
  expect(() => checkFinalProviderRequestCapacity({ ...req, body: { messages: [] } })).toThrow('context_capacity')
  expect(checkFinalProviderRequestCapacity({ ...req, body: { messages: [], max_tokens: 100 } }).reservedOutputTokens).toBe(100)
})

test.each([
  { output: undefined, error: 'invalid_capacity' },
  { output: 900, error: 'context_capacity' },
  { output: 512, error: undefined },
])('parameter correction removing the wire cap rechecks provider evidence ($output)', async ({ output, error }) => {
  const f = fixture(1000)
  f.input.req.model = 'custom-no-output-metadata'
  f.input.req.provider.modelConfigs = mapOpenAICompatibleModels({ data: [{ id: f.input.req.model,
    context_window: 1000, max_output_tokens: output }] }, 'openai-compatible')
  f.input.req.messages = [{ role: 'user', content: 'hello' }]
  f.input.body = JSON.stringify(body(f.input.req))
  f.wire.mockImplementationOnce(async () => new Response('unsupported parameter: max_tokens', { status: 400 }))
  if (error) {
    await expect(executeHttpSseChat(f.input)).rejects.toThrow(error)
    expect(f.wire).toHaveBeenCalledTimes(1)
    expect(f.targets).toHaveLength(1)
    expect(f.onDone).not.toHaveBeenCalled()
  } else {
    await executeHttpSseChat(f.input)
    expect(f.wire).toHaveBeenCalledTimes(2)
    expect(f.targets.map((target) => target.tokenEstimate?.outputTokens)).toEqual([100, 512])
    const corrected = JSON.parse((f.wire.mock.calls as unknown as [string, RequestInit][])[1][1].body as string)
    expect(corrected.max_tokens).toBeUndefined()
    expect(f.onDone).toHaveBeenCalledTimes(1)
  }
  expect(assistantRunBudgetStore.settle).toHaveBeenCalledTimes(error ? 1 : 2)
  expect(f.fallbackWire).not.toHaveBeenCalled()
})

test.each(['json', 'buffered', 'stream'] as const)('cancel during final usage persistence cannot publish %s completion', async (mode) => {
  const f = fixture(60_000)
  f.input.stream = mode !== 'json'
  const data = 'data: {"model":"reported-deployment","choices":[{"delta":{"content":"answer"}}]}\n\n'
    + 'data: {"usage":{"prompt_tokens":20,"completion_tokens":10,"total_tokens":30}}\n\ndata: [DONE]\n\n'
  if (mode === 'buffered') f.wire.mockImplementation(async () => ({ ok: true, status: 200,
    headers: new Headers(), body: null, text: async () => data }) as Response)
  if (mode === 'stream') f.wire.mockImplementation(async () => new Response(data, { status: 200 }))
  let release!: () => void
  let entered!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const persisting = new Promise<void>((resolve) => { entered = resolve })
  await jest.mocked(assistantRunBudgetStore.settle).withImplementation(async (receipt) => {
    if (!receipt.settled) return
    entered()
    await pending
  }, async () => {
    const execution = executeHttpSseChat(f.input)
    const rejected = expect(execution).rejects.toThrow('cancel during usage persistence')
    await persisting
    f.input.controller.abort(new Error('cancel during usage persistence'))
    release()
    await rejected
  })
  expect(f.onDone).not.toHaveBeenCalled()
  expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(f.wire).toHaveBeenCalledTimes(1)
  expect(recordProviderUsageAttempt).toHaveBeenCalledTimes(1)
  expect(recordProviderUsageAttempt).toHaveBeenCalledWith(expect.objectContaining({
    status: 'cancelled', errorCode: 'cancelled', statusCode: 200,
    usage: { source: 'provider', inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    ...(mode !== 'json' ? { reportedExecution: { model: 'reported-deployment', source: 'response.model' } } : {}),
  }))
})

test('local recovery rechecks the rebuilt envelope before its sole observed wire attempt', async () => {
  const f = fixture()
  await executeHttpSseChat(f.input)
  expect(f.wire).toHaveBeenCalledTimes(1)
  const sent = JSON.parse((f.wire.mock.calls as unknown as [string, RequestInit][])[0][1].body as string)
  expect(sent.messages[0]).toEqual(body(f.input.req).messages[0])
  expect(sent.messages.at(-1)).toEqual(f.input.req.messages.at(-1))
  expect(sent.messages.length).toBeLessThan(f.input.req.messages.length)
  expect(checkFinalProviderRequestCapacity({ ...f.input.req, body: sent }).limit).toBe(5100)
  expect(f.targets).toHaveLength(1)
  expect(f.targets[0].tokenEstimate!.inputTokens + f.targets[0].tokenEstimate!.outputTokens).toBeLessThanOrEqual(5100)
  expect(f.onDone).toHaveBeenCalledTimes(1)
})

test('an irreducible assembled tool schema stops before attribution, budget reservation or transport', async () => {
  const f = fixture()
  f.input.body = JSON.stringify({ ...body(f.input.req), tools: [{ description: 'tool schema '.repeat(5000) }] })
  const summarize = jest.spyOn(packing, 'summarizeContextPackingHistory')
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  f.input.body = JSON.stringify(body(f.input.req))
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(summarize).toHaveBeenCalledTimes(1)
  expect(f.targets).toHaveLength(0)
  expect(f.wire).not.toHaveBeenCalled()
  expect(assistantRunBudgetStore.settle).not.toHaveBeenCalled()
  expect(recordProviderRuntimeFailure).not.toHaveBeenCalled()
})

test.each(['google', 'openai-chat', 'openai-responses', 'anthropic', 'perplexity'] as const)(
  'unmeasured %s PDF stops before transport, accounting or any compression repair', async protocol => {
    const f = fixture(128_000)
    const attachment = { type: 'pdf' as const, name: 'synthetic.pdf', mimeType: 'application/pdf', base64: 'JVBERi0xLjQKJUVPRgo=' }
    const part = protocol === 'google' ? buildGoogleAttachmentPart(attachment)
      : protocol === 'anthropic' ? buildAnthropicAttachmentPart(attachment)
      : protocol === 'openai-responses' ? buildOpenAIResponsesAttachmentPart(attachment)
      : buildOpenAIChatAttachmentPart(protocol === 'perplexity' ? { ...attachment, base64: 'https://files.example.invalid/synthetic.pdf' } : attachment,
        protocol === 'perplexity' ? 'url' : 'inline')
    const envelope = protocol === 'google' ? { contents: [{ role: 'user', parts: [part] }], generationConfig: { maxOutputTokens: 100 } }
      : protocol === 'openai-responses' ? { input: [{ role: 'user', content: [part] }], max_output_tokens: 100 }
      : { messages: [{ role: 'user', content: [part] }], max_tokens: 100 }
    f.input.body = JSON.stringify(envelope)
    await expect(executeHttpSseChat(f.input)).rejects.toThrow('media_estimate_unavailable')
    expect(f.targets).toHaveLength(0)
    expect(f.wire).not.toHaveBeenCalled()
    expect(f.fallbackWire).not.toHaveBeenCalled()
    expect(f.onDone).not.toHaveBeenCalled()
    expect(f.decisions).toHaveLength(0)
    expect(assistantRunBudgetStore.settle).not.toHaveBeenCalled()
    expect(recordProviderRuntimeFailure).not.toHaveBeenCalled()
    expect(packing.summarizeContextPackingHistory).not.toHaveBeenCalled()
  },
)

test.each([{ modelContextCompressionEnabled: false }, { localCompressionAllowed: false }, { privacyMode: 'strict-remote' }])(
  'disabled or privacy-blocked compression never disables final admission (%j)', async (settings) => {
    const f = fixture(); f.input.req.settings = settings
    const summarize = jest.spyOn(packing, 'summarizeContextPackingHistory')
    await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
    expect(f.wire).not.toHaveBeenCalled(); expect(summarize).not.toHaveBeenCalled()
  },
)

test('a session auto-compaction circuit breaker also fails closed at final admission', () => {
  const req = request(); req.conversationId = 'guard-disabled'
  jest.mocked(providerRemoteCompactLifecycle.getCompactionGuardState).mockReturnValue({ autoDisabled: true } as ReturnType<typeof providerRemoteCompactLifecycle.getCompactionGuardState>)
  expect(() => prepareFinalProviderRequestCapacity({ req, body: body(req), signal: new AbortController().signal })).toThrow('context_capacity')
})

test.each(['messages', 'input', 'contents'] as const)('keeps current user, tool IDs, tool results and signed state exact for %s', (key) => {
  const req = request(100_000)
  req.provider = { ...req.provider, type: key === 'contents' ? 'google' : key === 'input' ? 'openai' : 'anthropic' }
  const plain = history().map((message) => key === 'contents'
    ? { role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] }
    : key === 'input' ? { role: message.role, content: [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: message.content }] }
    : { role: message.role, content: [{ type: 'text', text: message.content }] })
  const protocol = key === 'contents' ? [
    { role: 'model', parts: [{ functionCall: { id: 'server-id', name: 'write', args: {} }, thoughtSignature: 'exact-signature' }] },
    { role: 'user', parts: [{ functionResponse: { id: 'server-id', name: 'write', response: { ok: true } } }] },
  ] : key === 'input' ? [
    { type: 'reasoning', id: 'rs-id', encrypted_content: 'opaque-replay' },
    { type: 'function_call', id: 'fc-id', call_id: 'call-id', name: 'write', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-id', output: 'already done' },
  ] : [
    { role: 'assistant', content: [{ type: 'thinking', thinking: ' exact\n ', signature: 'exact-signature' }, { type: 'tool_use', id: 'call-id', name: 'write', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-id', content: 'already done' }] },
  ]
  const input = { [key]: [...plain, ...protocol], max_tokens: 100 }
  const recovered = prepareFinalProviderRequestCapacity({ req, body: input, signal: new AbortController().signal, trigger: 'server_overflow' })
  expect(recovered.compressed).toBe(true)
  const output = recovered.body[key] as unknown[]
  expect(output.slice(-protocol.length - 1)).toEqual([plain.at(-1), ...protocol])
  for (const entry of protocol) expect(output).toContain(entry)
})

test('never truncates an oversized current user turn or detaches opaque server history', () => {
  const req = request()
  const hugeCurrent = { role: 'user', content: 'current user constraint '.repeat(3000) }
  for (const envelope of [{ messages: [hugeCurrent], max_tokens: 100 }, { ...body(req), previous_response_id: 'opaque-previous' }]) {
    expect(() => prepareFinalProviderRequestCapacity({ req, body: envelope, signal: new AbortController().signal })).toThrow('context_capacity')
  }
  expect(hugeCurrent.content.length).toBe('current user constraint '.length * 3000)
})

test('an explicit server limit constrains the recovered request before its next wire attempt', async () => {
  const f = fixture(60_000)
  f.wire.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'context_length_exceeded',
    message: 'maximum context length is 6000 tokens.' } }), { status: 400 }))
  await executeHttpSseChat(f.input)
  expect(f.wire).toHaveBeenCalledTimes(2)
  expect(f.targets).toHaveLength(2)
  const first = f.targets[0].tokenEstimate!, recovered = f.targets[1].tokenEstimate!
  expect(first.inputTokens + first.outputTokens).toBeGreaterThan(5100)
  expect(recovered.inputTokens + recovered.outputTokens).toBeLessThanOrEqual(5100)
  expect(f.onDone).toHaveBeenCalledTimes(1)
})

test('repeated server overflow spends at most one recompression request, regardless of maxRetries', async () => {
  const f = fixture(60_000); f.input.req.settings = { upstreamMaxRetries: 5 }
  f.wire.mockImplementation(async () => overflow())
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(2)
  expect(f.targets).toHaveLength(2)
  expect(new Set(f.targets.map((target) => target.attemptId)).size).toBe(2)
  expect(assistantRunBudgetStore.settle).toHaveBeenCalledTimes(2)
  expect(f.fallbackWire).not.toHaveBeenCalled(); expect(f.onDone).not.toHaveBeenCalled()
})

test('server overflow with compression disabled cannot enter generic retries or route fallback', async () => {
  const f = fixture(60_000); f.input.req.settings = { upstreamMaxRetries: 5, modelContextCompressionEnabled: false }
  f.wire.mockImplementation(async () => overflow())
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).not.toHaveBeenCalled()
})

function addSmallerFallback(f: ReturnType<typeof fixture>, window: number) {
  f.input.req.failoverPolicy = { mode: 'same-provider', maxCostTier: 'unknown' }
  f.input.req.provider.models.push('capacity-small')
  f.input.req.provider.modelConfigs!.push({ ...f.input.req.provider.modelConfigs![0], id: 'capacity-small', contextWindow: window })
  f.wire.mockImplementation(async () => new Response('upstream unavailable', { status: 503 }))
}

test('a smaller fallback goes through its own fully assembled capacity gate and counted attempt', async () => {
  const f = fixture(60_000); addSmallerFallback(f, 6000)
  await executeHttpSseChat(f.input)
  expect(f.decisions[0]?.decision).toMatchObject({ eligible: true, selected: { model: 'capacity-small' } })
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).toHaveBeenCalledTimes(1)
  expect(f.targets.map((target) => target.model)).toEqual(['capacity-model', 'capacity-small'])
  const sent = JSON.parse((f.fallbackWire.mock.calls as unknown as [string, RequestInit][])[0][1].body as string)
  expect(checkFinalProviderRequestCapacity({ provider: f.input.req.provider, model: 'capacity-small', body: sent }).limit).toBe(5100)
  expect(sent.messages.at(-1)).toEqual(f.input.req.messages.at(-1))
})

test('an irreducible smaller fallback pauses without sending it or replaying the original attempt', async () => {
  const f = fixture(60_000); addSmallerFallback(f, 6000)
  f.input.req.messages = [{ role: 'user', content: 'current user constraint '.repeat(3000) }]
  f.input.body = JSON.stringify(body(f.input.req))
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(f.targets).toHaveLength(1)
})

test('server overflow on the selected fallback shares the one-recompression budget', async () => {
  const f = fixture(100_000); addSmallerFallback(f, 60_000)
  f.fallbackWire.mockImplementation(async () => overflow())
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).toHaveBeenCalledTimes(2)
  expect(new Set(f.targets.map((target) => target.attemptId)).size).toBe(3)
})

test('disabling cached local compression cannot detach opaque continuation on a route change', async () => {
  const f = fixture(60_000); addSmallerFallback(f, 6000)
  f.input.req.settings = { upstreamMaxRetries: 0, modelContextCompressionEnabled: false }
  f.input.req.remoteCompactEligible = true
  f.input.req.previousResponseId = 'opaque-prior-response'
  f.input.req.remoteCompactFallback = { messages: [{ role: 'user', content: 'current request' }], contextPrompt: 'prepared history summary' }
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(f.input.req.previousResponseId).toBe('opaque-prior-response')
})

function nativeCompactFixture(mode: 'required' | 'auto') {
  const f = fixture(60_000)
  const req = f.input.req
  req.provider = applyProviderPreset({ ...req.provider, models: ['gpt-5', 'gpt-4o'],
    modelConfigs: [
      { ...req.provider.modelConfigs![0], id: 'gpt-5', preferredEndpoint: 'responses' },
      { ...req.provider.modelConfigs![0], id: 'gpt-4o', preferredEndpoint: 'chat-completions' },
    ] }, 'openai')
  req.model = 'gpt-5'
  req.settings = { ...req.settings, remoteCompactMode: mode }
  req.remoteCompactEligible = true
  req.previousResponseId = 'opaque-primary-response'
  req.remoteCompactFallback = { messages: [{ role: 'user', content: 'Current request only' }], contextPrompt: 'Prepared bounded history' }
  f.input.url = 'https://example.invalid/v1/responses'
  const initialBody = providerRequestSerializer.serialize(req).body
  expect(initialBody).toMatchObject({ previous_response_id: req.previousResponseId, context_management: expect.any(Array) })
  f.input.body = JSON.stringify(initialBody)
  return f
}

test.each(['required', 'auto'] as const)('%s native compaction may not be weakened or replay opaque state on route fallback', async mode => {
  const f = nativeCompactFixture(mode)
  f.input.req.failoverPolicy = { mode: 'same-provider', maxCostTier: 'unknown' }
  f.wire.mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
  await executeHttpSseChat(f.input)
  if (mode === 'required') {
    expect(f.decisions[0]?.decision).toMatchObject({ eligible: false })
    expect(f.decisions[0]?.decision.selected).toBeUndefined()
    expect(f.onError).toHaveBeenCalledTimes(1)
    expect(f.fallbackWire).not.toHaveBeenCalled()
    expect(f.onDone).not.toHaveBeenCalled()
  } else {
    expect(f.decisions[0]?.decision.selected?.model).toBe('gpt-4o')
    expect(f.fallbackWire).toHaveBeenCalledTimes(1)
    const [[, options]] = f.fallbackWire.mock.calls as unknown as [string, RequestInit][]
    expect(options.body).toContain('Prepared bounded history')
    expect(options.body).not.toContain('opaque-primary-response')
    expect(JSON.parse(options.body as string)).not.toHaveProperty('context_management')
    expect(f.onDone).toHaveBeenCalledTimes(1)
  }
  expect(f.wire).toHaveBeenCalledTimes(1)
})

test.each(['required', 'auto'] as const)('%s native compaction only asks for a usable cross-provider fallback', async mode => {
  const f = nativeCompactFixture(mode)
  const req = f.input.req
  req.fallbackProviders = [{
    ...req.provider, id: 'capacity-backup', name: 'Synthetic backup', models: ['gpt-4o'],
  }]
  req.provider = { ...req.provider, models: ['gpt-5'], modelConfigs: req.provider.modelConfigs?.filter(config => config.id === 'gpt-5') }
  req.failoverPolicy = { mode: 'ask-before-cross-provider', maxCostTier: 'unknown' }
  req.confirmFallback = jest.fn(async () => true)
  f.wire.mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
  await executeHttpSseChat(f.input)

  expect(f.wire).toHaveBeenCalledTimes(1)
  if (mode === 'required') {
    expect(req.confirmFallback).not.toHaveBeenCalled()
    expect(f.fallbackWire).not.toHaveBeenCalled()
    expect(f.targets.map(target => target.providerId)).toEqual([req.provider.id])
    expect(f.onError).toHaveBeenCalledTimes(1)
  } else {
    expect(req.confirmFallback).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'capacity-backup' }), expect.anything())
    expect(f.fallbackWire).toHaveBeenCalledTimes(1)
    expect(f.targets.map(target => target.providerId)).toEqual([req.provider.id, 'capacity-backup'])
    const [[, options]] = f.fallbackWire.mock.calls as unknown as [string, RequestInit][]
    expect(JSON.parse(options.body as string)).not.toHaveProperty('previous_response_id')
    expect(f.onDone).toHaveBeenCalledTimes(1)
  }
})

test.each(['required', 'auto'] as const)('%s native compaction after a native rejection respects the local fallback policy', async mode => {
  const f = nativeCompactFixture(mode)
  f.wire.mockResolvedValueOnce(new Response('unsupported context_management', { status: 400 }))
  await executeHttpSseChat(f.input)
  if (mode === 'required') {
    expect(f.wire).toHaveBeenCalledTimes(1)
    expect(f.fallbackWire).not.toHaveBeenCalled()
    expect(f.onError).toHaveBeenCalledTimes(1)
    expect(f.onDone).not.toHaveBeenCalled()
  } else {
    expect(f.wire).toHaveBeenCalledTimes(2)
    const [, [, options]] = f.wire.mock.calls as unknown as [string, RequestInit][]
    expect(options.body).toContain('Prepared bounded history')
    expect(options.body).not.toContain('opaque-primary-response')
    expect(JSON.parse(options.body as string)).not.toHaveProperty('context_management')
    expect(f.onDone).toHaveBeenCalledTimes(1)
  }
})

test('required native compaction does not replace native history with a local overflow summary', async () => {
  const f = nativeCompactFixture('required')
  f.input.req.previousResponseId = undefined
  f.input.body = JSON.stringify(providerRequestSerializer.serialize(f.input.req).body)
  f.wire.mockResolvedValueOnce(overflow())
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(1)
  expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(f.onDone).not.toHaveBeenCalled()
})

test('required native compaction can retry without changing the route or its continuation', async () => {
  const f = nativeCompactFixture('required')
  f.input.req.settings = { ...f.input.req.settings, upstreamMaxRetries: 1 }
  f.wire.mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
  await executeHttpSseChat(f.input)
  expect(f.wire).toHaveBeenCalledTimes(2)
  const [[firstUrl, first], [secondUrl, second]] = f.wire.mock.calls as unknown as [string, RequestInit][]
  expect(secondUrl).toBe(firstUrl)
  expect(second.body).toBe(first.body)
  expect(second.body).toBe(f.input.body)
  expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(f.onDone).toHaveBeenCalledTimes(1)
})

test.each(['wire error', 'parsed provider error'] as const)(
  'WebSocket overflow is bounded and each exact response.create envelope is admitted and settled (%s)', async origin => {
  const f = fixture(60_000); f.input.req.settings = { transportMode: 'websocket' }
  const rawBody = { input: f.input.req.messages, max_output_tokens: 100, stream: true }
  const run = jest.fn(async () => {
    if (origin === 'wire error') throw new Error('context_length_exceeded')
    parseProviderStreamEvent({ type: 'error', code: 'context_length_exceeded' }, 'openai', { protocol: 'openai-responses' })
  })
  const input = { ...f.input, pipeline: { runtimeReq: f.input.req, effectiveReq: f.input.req, stream: true,
    transportSelection: { transport: 'responses_websocket' }, headers: {}, rawBody, proxyPolicy: { effectiveUrl: f.input.url },
    preparedHttpRequest: { url: f.input.url, headers: {}, body: JSON.stringify(rawBody) } },
    responsesWebSocketTransport: { run },
  } as unknown as ProviderRuntimeChatExecutionInput
  await executeProviderRuntimeChat(input)
  expect(run).toHaveBeenCalledTimes(2)
  for (const [wireInput] of run.mock.calls as unknown as [{ body: Record<string, unknown> }][]) {
    expect(wireInput.body.type).toBe('response.create'); expect(wireInput.body.stream).toBeUndefined()
    expect(() => checkFinalProviderRequestCapacity({ ...f.input.req, body: wireInput.body })).not.toThrow()
  }
  expect(f.targets).toHaveLength(2)
  expect(assistantRunBudgetStore.settle).toHaveBeenCalledTimes(2)
  expect(f.onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'context_capacity' }))
  expect(f.wire).not.toHaveBeenCalled()
})

test.each(['media_estimate_unavailable', 'request_too_large'] as const)(
  'WebSocket object bodies cannot bypass media admission (%s)', async code => {
    const f = fixture(128_000)
    f.input.req.provider.type = 'openai'
    f.input.req.model = 'gpt-4o'
    f.input.req.settings = { transportMode: 'websocket' }
    const part = code === 'media_estimate_unavailable'
      ? buildOpenAIResponsesAttachmentPart({ type: 'pdf', name: 'synthetic.pdf', mimeType: 'application/pdf', base64: 'JVBERi0xLjQKJUVPRgo=' })
      : buildOpenAIResponsesAttachmentPart({ type: 'image', name: 'synthetic.png', mimeType: 'image/png', base64: 'a'.repeat(MAX_PROVIDER_REQUEST_CODE_UNITS + 1) })
    const rawBody = { input: [{ role: 'user', content: [part] }], max_output_tokens: 100, stream: true }
    const run = jest.fn()
    const input = { ...f.input, pipeline: { runtimeReq: f.input.req, effectiveReq: f.input.req, stream: true,
      transportSelection: { transport: 'responses_websocket' }, headers: {}, rawBody, proxyPolicy: { effectiveUrl: f.input.url },
      preparedHttpRequest: { url: f.input.url, headers: {}, body: '{}' } },
      responsesWebSocketTransport: { run },
    } as unknown as ProviderRuntimeChatExecutionInput
    await executeProviderRuntimeChat(input)
    expect(f.onError).toHaveBeenCalledWith(expect.objectContaining({ code }))
    expect(f.targets).toHaveLength(0)
    expect(run).not.toHaveBeenCalled()
    expect(f.wire).not.toHaveBeenCalled()
    expect(f.fallbackWire).not.toHaveBeenCalled()
    expect(f.onDone).not.toHaveBeenCalled()
    expect(assistantRunBudgetStore.settle).not.toHaveBeenCalled()
    expect(recordProviderRuntimeFailure).not.toHaveBeenCalled()
    expect(packing.summarizeContextPackingHistory).not.toHaveBeenCalled()
  },
)

test('does not confuse output-parameter errors with a context overflow', () => {
  expect(isProviderContextOverflow(400, 'max_tokens must be at most 4096')).toBe(false)
  expect(isProviderContextOverflow(400, 'unknown parameter: context_window')).toBe(false)
  expect(isProviderContextOverflow(401, 'context_length_exceeded')).toBe(false)
})

test.each(['admitted', 'budget-denied', 'malformed'] as const)(
  'inline PCM audio reaches actual-attempt admission before transport: %s', async scenario => {
    jest.spyOn(require('./providerResponsePolicies'), 'parseProviderNonStreamingResponse')
      .mockImplementation(jest.requireActual('./providerResponsePolicies').parseProviderNonStreamingResponse)
    const f = fixture(128_000)
    f.input.req.provider.type = 'google'
    f.input.req.model = 'gemini-3.8-flash'
    // A one-second 16-bit mono WAV; no file, microphone or external model call.
    const wav = Buffer.alloc(16044)
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28)
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40)
    const data = scenario === 'malformed' ? wav.subarray(0, 44) : wav
    f.input.body = JSON.stringify({ contents: [{ role: 'user', parts: [
      { text: 'Transcribe this synthetic audio.' },
      buildGoogleAttachmentPart({ type: 'document', name: 'synthetic.wav', mimeType: 'audio/wav', base64: data.toString('base64') }),
    ] }], generationConfig: { maxOutputTokens: 100 } })
    const admission = jest.fn(async (target: ProviderExecutionTarget) => {
      expect(f.wire).not.toHaveBeenCalled()
      expect(target.tokenEstimate!.inputTokens).toBeGreaterThanOrEqual(64)
      expect(target.tokenEstimate!.outputTokens).toBe(100)
      if (scenario === 'budget-denied') throw new Error('synthetic budget exhausted')
    })
    f.input.req.onExecutionTarget = admission
    f.wire.mockImplementation(async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Synthetic response' }] } }],
      usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 4, totalTokenCount: 84 },
    }), { status: 200 }))
    if (scenario === 'admitted') await executeHttpSseChat(f.input)
    else await expect(executeHttpSseChat(f.input)).rejects.toThrow(scenario === 'malformed'
      ? 'media_estimate_unavailable' : 'Could not record the actual provider execution target')
    expect(admission).toHaveBeenCalledTimes(scenario === 'malformed' ? 0 : 1)
    expect(f.wire).toHaveBeenCalledTimes(scenario === 'admitted' ? 1 : 0)
    expect(f.fallbackWire).not.toHaveBeenCalled()
    if (scenario === 'admitted') {
      expect(f.onError).not.toHaveBeenCalled()
      expect(assistantRunBudgetStore.settle).toHaveBeenCalledWith(expect.objectContaining({
        settled: true, complete: true, usage: expect.objectContaining({ inputTokens: 80, outputTokens: 4 }),
      }))
    } else {
      expect(f.onDone).not.toHaveBeenCalled()
      if (scenario === 'budget-denied') {
        // Probe the same owner after observer entry; an absent reservation is a store no-op.
        expect(assistantRunBudgetStore.settle).toHaveBeenCalledTimes(1)
        expect(assistantRunBudgetStore.settle).toHaveBeenCalledWith({
          attemptId: admission.mock.calls[0][0].attemptId, sequence: 0, settled: true, complete: false, usage: undefined,
        })
      } else expect(assistantRunBudgetStore.settle).not.toHaveBeenCalled()
      expect(packing.summarizeContextPackingHistory).not.toHaveBeenCalled()
    }
  },
)

test('HTTP 200 JSON and buffered SSE overflow errors cannot masquerade as empty output', async () => {
  const f = fixture(60_000); f.input.stream = true
  f.wire.mockImplementation(async () => new Response('data: {"error":{"code":"context_length_exceeded"}}\n\n', { status: 200 }))
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(() => parseProviderChatCompletionJson({ error: { message: 'prompt is too long' } }, f.input.req)).toThrow('context_capacity')
  expect(parseProviderChatCompletionJson({ choices: [{ message: { content: 'The literal context_length_exceeded is just text.' } }] }, f.input.req).text).toContain('just text')
})

test('an in-band overflow after visible streaming output never repeats a provider or tool turn', async () => {
  const f = fixture(60_000); f.input.stream = true
  const events = [
    'data: {"choices":[{"delta":{"content":"visible partial"}}]}\n\n',
    'data: {"type":"response.failed","response":{"error":{"code":"context_length_exceeded"}}}\n\n',
  ]
  const reader = { read: jest.fn(async () => ({ done: false, value: new TextEncoder().encode(events.shift()!) })), cancel: jest.fn(async () => undefined) }
  f.wire.mockImplementation(async () => ({ ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => reader } }) as unknown as Response)
  await expect(executeHttpSseChat(f.input)).rejects.toThrow('context_capacity')
  expect(f.input.onChunk).toHaveBeenCalledWith('visible partial')
  expect(f.wire).toHaveBeenCalledTimes(1); expect(f.fallbackWire).not.toHaveBeenCalled(); expect(f.onDone).not.toHaveBeenCalled()
  expect(reader.cancel).toHaveBeenCalledTimes(1)
})

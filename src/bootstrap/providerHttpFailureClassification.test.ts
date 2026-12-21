import {
  executeHttpSseChat,
  fetchChatStreamWithRetry,
  rectifyOpenAICompatibleRequestBody,
  type HttpSseExecutionInput,
} from './providerRuntimeExecutor'
import { assistantRunBudgetStore } from './assistantRunGovernance'
import { executionResources } from './executionResources'
import { buildProviderFallbackCandidates } from './providerFallbackCandidates'
import { recordProviderRuntimeFailure } from './providerRuntimeHealth'
import { deferred } from './testing/providerAdmissionStoreFixture'
import { recordProviderUsageAttempt } from './usageStatisticsRuntime'
import { getModelConfig } from '@/types/modelCatalog'
import { safeProviderResponseText, type ProviderExecutionTarget, type ProviderRuntimeChatRequest } from '@/modules/providers'

jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: { settle: jest.fn(async () => undefined) } }))
jest.mock('./usageStatisticsRuntime', () => ({ recordProviderUsageAttempt: jest.fn(async () => undefined) }))
jest.mock('./providerHealthRepository', () => ({ loadProviderHealthSnapshot: async () => ({ records: [] }) }))
jest.mock('./providerRuntimeHealth', () => ({
  ...jest.requireActual('./providerRuntimeHealth'),
  recordProviderRuntimeFailure: jest.fn(async () => ({ trigger: 'unknown', retryable: false, source: 'status', evidence: {} })),
  recordProviderRuntimeSuccess: jest.fn(async () => undefined),
}))
jest.mock('@/platform/native/runtimeLog', () => ({ appendRuntimeLog: jest.fn() }))
jest.mock('@/services/runtimeEvents', () => ({ emitRuntimeEvent: jest.fn() }))

const genericFailure = JSON.stringify({ error: { message: 'Owned inert provider failure', type: 'invalid_request_error' } })
const selectiveFailure = JSON.stringify({ error: { message: 'Unsupported parameter: top_p', type: 'invalid_request_error' } })
let nextProvider = 0

function fixture(enabled: boolean | undefined = true) {
  const targets: ProviderExecutionTarget[] = []
  const req: ProviderRuntimeChatRequest = {
    provider: {
      id: `http-failure-${nextProvider++}`, name: 'Owned failure', type: 'openai-compatible',
      enabled: true, baseUrl: 'https://example.invalid/v1', apiKey: 'test-only',
      apiKeySource: { kind: 'primary' }, models: ['owned-model'],
      modelConfigs: [{
        ...getModelConfig('owned-model', 'openai-compatible'), source: 'remote',
        contextWindow: 32768, maxOutputTokens: 4096, outputTokenLimit: undefined,
      }],
    },
    model: 'owned-model', messages: [{ role: 'user', content: 'hello' }], generationParameterSources: {},
    settings: { upstreamMaxRetries: 0, requestRectificationEnabled: enabled, modelContextCompressionEnabled: false },
    allowFallback: false, onExecutionTarget: async target => { targets.push(target) },
  }
  const body = JSON.stringify({ model: req.model, messages: req.messages, max_tokens: 2048, top_p: 0.8, stream: false })
  const wire = jest.fn(async () => new Response(genericFailure, { status: 400 }))
  const fallbackWire = jest.fn(async () => new Response('{}', { status: 200 }))
  const onError = jest.fn()
  const onDone = jest.fn()
  const input = {
    req, body, url: 'https://example.invalid/v1/chat/completions', headers: {},
    stream: false, controller: new AbortController(), resolveRoute: jest.fn(),
    transport: { requestStream: wire, request: fallbackWire, readResponseText: (response: Response) => response.text(),
      endpointHost: () => 'example.invalid' },
    onChunk: jest.fn(), onError, onDone, onTrace: jest.fn(), buildFallbackCandidates: buildProviderFallbackCandidates,
    fallbackEffects: { logDecision: jest.fn(), recordRouteFailure: jest.fn(), recordRouteSuccess: jest.fn() },
  } as unknown as HttpSseExecutionInput
  return { input, targets, wire, fallbackWire, onError, onDone }
}

function correction(errorText: string, enabled: boolean | undefined = true) {
  const { input } = fixture(enabled)
  return { req: input.req, body: input.body, status: 400, errorText, rectified: false }
}

beforeEach(() => jest.clearAllMocks())
afterEach(() => expect(executionResources.retainedTextBytes).toBe(0))

test('explicitly disabled compatible rectification never revises a rejected request', () => {
  expect(rectifyOpenAICompatibleRequestBody(correction(selectiveFailure, false))).toBeUndefined()
})

test.each([
  genericFailure,
  'invalid_request_error',
  'invalid request',
  'bad request',
])('generic HTTP category alone is not structural correction evidence: %s', errorText => {
  expect(rectifyOpenAICompatibleRequestBody(correction(errorText))).toBeUndefined()
})

test.each([true, undefined])('field-specific correction retains accepted output controls (enabled=%s)', enabled => {
  const input = correction(selectiveFailure, enabled)
  input.req.settings = { ...input.req.settings, requestRectificationEnabled: enabled }
  const result = rectifyOpenAICompatibleRequestBody(input)!
  expect(result.body).toEqual({ model: input.req.model, messages: input.req.messages, max_tokens: 2048, stream: false })
  expect(result.removedFields).toEqual(['top_p'])
})

test('echoed request metadata cannot supply rejected-field evidence', () => {
  const input = correction(JSON.stringify({ error: { message: 'Unsupported parameter: top_p', type: 'invalid_request_error' },
    request: { max_tokens: 2048, tools: [], response_format: { type: 'json_schema' } } }))
  const result = rectifyOpenAICompatibleRequestBody(input)!
  expect(result.failedFields).toEqual(['top_p'])
  expect(result.body.max_tokens).toBe(2048)
})

test.each([
  JSON.stringify({ error: { message: 'Owned inert provider failure', type: 'invalid_request_error' }, request: { schema: 'unsupported' } }),
  '<html>invalid request: unsupported schema</html>',
  JSON.stringify({ error: { message: 'Permission denied for unsupported tools' } }),
])('non-structural or denied errors do not authorize request reduction: %s', errorText => {
  expect(rectifyOpenAICompatibleRequestBody(correction(errorText))).toBeUndefined()
})

test.each([false, true])('generic HTTP400 reaches terminal error, not a capacity pause (enabled=%s)', async enabled => {
  const f = fixture(enabled)
  await executeHttpSseChat(f.input)
  expect(f.wire).toHaveBeenCalledTimes(1)
  expect(f.targets).toHaveLength(1)
  expect(f.onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: 'invalid_request' }))
  expect(f.onDone).not.toHaveBeenCalled()
  expect(f.fallbackWire).not.toHaveBeenCalled()
  expect(assistantRunBudgetStore.settle).toHaveBeenCalledWith(expect.objectContaining({ settled: true, complete: false }))
})

test('disabled correction returns the original HTTP error without another paid attempt', async () => {
  const f = fixture(false)
  f.wire.mockImplementation(async () => new Response(selectiveFailure, { status: 400 }))
  const response = await fetchChatStreamWithRetry(f.input)
  expect(response.status).toBe(400)
  expect(await response.text()).toBe(selectiveFailure)
  expect(f.wire).toHaveBeenCalledTimes(1)
  expect(f.targets).toHaveLength(1)
})

test.each([
  ['openai-compatible', 429, 'rate_limited'], ['anthropic-compatible', 429, 'rate_limited'],
  ['openai-compatible', 503, 'upstream_error'], ['anthropic-compatible', 503, 'upstream_error'],
] as const)(
  'settles a long %s HTTP %s without replaying or waiting on a timer',
  async (wireProtocol, status, errorCode) => {
    jest.useFakeTimers()
    try {
      const { input, wire, targets, fallbackWire, onError, onDone } = fixture()
      input.req.provider.wireProtocol = wireProtocol
      input.req.settings = { ...input.req.settings, upstreamMaxRetries: 1 }
      wire.mockResolvedValueOnce(new Response('synthetic upstream failure', { status, headers: { 'Retry-After': '120' } }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'unexpected replay' } }],
          content: [{ type: 'text', text: 'unexpected replay' }] }), { status: 200 }))
      const outcome = executeHttpSseChat(input)
      await jest.advanceTimersByTimeAsync(0)
      const errorsBeforeInlineDelay = onError.mock.calls.length
      // Also complete the old timer so the regression fails on dispatch rather than hanging.
      await jest.advanceTimersByTimeAsync(30_000)
      await outcome
      expect(wire).toHaveBeenCalledTimes(1)
      expect(targets).toHaveLength(1)
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ chatErrorCode: errorCode }))
      expect(errorsBeforeInlineDelay).toBe(1)
      expect(fallbackWire).not.toHaveBeenCalled()
      expect(onDone).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  },
)

test.each([['30', 30_000], [undefined, 500]] as const)(
  'retries a short or absent Retry-After (%s) and completes once',
  async (retryAfter, waitMs) => {
    jest.useFakeTimers()
    try {
      const { input, wire, targets, onDone, onError } = fixture()
      input.req.settings = { ...input.req.settings, upstreamMaxRetries: 1 }
      wire.mockResolvedValueOnce(new Response('rate limited', {
        status: 429, ...(retryAfter ? { headers: { 'Retry-After': retryAfter } } : {}),
      })).mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'reply' } }] }), { status: 200 }))
      const outcome = executeHttpSseChat(input)
      await jest.advanceTimersByTimeAsync(retryAfter ? waitMs - 1 : 0)
      expect(wire).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(retryAfter ? 1 : waitMs)
      await outcome
      expect(wire).toHaveBeenCalledTimes(2)
      expect(targets).toHaveLength(2)
      expect(onError).not.toHaveBeenCalled()
      expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'reply' }))
    } finally {
      jest.useRealTimers()
    }
  },
)

test.each([
  ['openai-compatible', 400], ['openai-compatible', 503], ['anthropic-compatible', 503],
] as const)('stops a %s HTTP %s with a stalled error body and no Retry-After', async (wireProtocol, status) => {
  const { input, wire, targets, fallbackWire, onError, onDone } = fixture()
  input.req.provider.wireProtocol = wireProtocol
  const readStarted = deferred<void>()
  const text = deferred<string>()
  const response = new Response(null, { status })
  jest.spyOn(response, 'text').mockImplementation(() => {
    readStarted.resolve()
    return text.promise
  })
  wire.mockResolvedValueOnce(response)
  const outcome = executeHttpSseChat(input).then(() => undefined, (error: unknown) => error)
  try {
    await Promise.race([readStarted.promise, outcome.then(() => {
      throw new Error('Request completed without reading the error body')
    })])
    input.controller.abort()
    expect(await Promise.race([outcome, new Promise(resolve => setImmediate(() => resolve('pending')))]))
      .toMatchObject({ name: 'AbortError' })
  } finally {
    input.controller.abort()
    text.resolve(selectiveFailure)
    await outcome
  }

  expect(wire).toHaveBeenCalledTimes(1)
  expect(targets).toHaveLength(1)
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
  expect(onDone).not.toHaveBeenCalled()
  expect(recordProviderRuntimeFailure).not.toHaveBeenCalled()
  expect(recordProviderUsageAttempt).toHaveBeenCalledTimes(1)
  expect(recordProviderUsageAttempt).toHaveBeenCalledWith(expect.objectContaining({
    attemptIdentity: targets[0].attemptId, attemptReason: 'initial', status: 'failed', statusCode: status,
  }))
})

test('stopping a non-streaming reply releases its stalled reader without replay', async () => {
  const { input, wire, fallbackWire, onError, onDone } = fixture()
  const reading = deferred<void>()
  const cancel = jest.fn()
  const body = new ReadableStream<Uint8Array>({ pull() { reading.resolve() }, cancel }, { highWaterMark: 0 })
  const response = new Response(null, { status: 200 })
  Object.defineProperty(response, 'body', { value: body })
  wire.mockResolvedValueOnce(response)
  input.transport.readResponseText = safeProviderResponseText
  const outcome = executeHttpSseChat(input).then(() => undefined, (error: unknown) => error)
  await Promise.race([reading.promise, outcome.then(() => { throw new Error('Reply was not read') })])
  input.controller.abort()
  expect(await outcome).toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(body.locked).toBe(false)
  expect(wire).toHaveBeenCalledTimes(1)
  expect(fallbackWire).not.toHaveBeenCalled()
  expect(onDone).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
})

test('stopping during a 429 retry delay prevents replay and retains the recorded attempt', async () => {
  jest.useFakeTimers()
  try {
    const { input, wire, fallbackWire, targets, onDone, onError } = fixture()
    input.req.settings = { ...input.req.settings, upstreamMaxRetries: 1 }
    wire.mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'Retry-After': '30' } }))
    const outcome = executeHttpSseChat(input).then(() => undefined, error => error)
    await jest.advanceTimersByTimeAsync(1_000)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(recordProviderUsageAttempt).toHaveBeenCalledTimes(1)
    expect(recordProviderRuntimeFailure).toHaveBeenCalledWith(expect.objectContaining({ status: 429, retryAfterMs: 30_000 }))
    input.controller.abort()
    expect(await outcome).toMatchObject({ name: 'AbortError' })
    await jest.advanceTimersByTimeAsync(30_000)
    expect(wire).toHaveBeenCalledTimes(1)
    expect(targets).toHaveLength(1)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(recordProviderRuntimeFailure).toHaveBeenCalledTimes(1)
    expect(recordProviderUsageAttempt).toHaveBeenCalledTimes(1)
    expect(recordProviderUsageAttempt).toHaveBeenCalledWith(expect.objectContaining({
      attemptIdentity: targets[0].attemptId, status: 'limited', statusCode: 429,
    }))
  } finally {
    jest.useRealTimers()
  }
})

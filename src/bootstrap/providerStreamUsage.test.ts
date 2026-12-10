import type { ProviderUsage } from '@/modules/providers/providerUsage'
import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

type StreamEvent = Record<string, unknown> | '[DONE]'
interface StreamUsageScenario {
  name: string
  provider: NonNullable<Parameters<typeof prepareStoreExecution>[2]>
  events: StreamEvent[]
  tokens: Omit<ProviderUsage, 'source'>
}

function anthropicEvents(initialUsage: Record<string, number>, outputSnapshots: number[]): StreamEvent[] {
  return [
    { type: 'message_start', message: { usage: initialUsage } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Measured answer' } },
    ...outputSnapshots.map((outputTokens, index) => ({
      type: 'message_delta',
      delta: index === outputSnapshots.length - 1 ? { stop_reason: 'end_turn' } : {},
      usage: { output_tokens: outputTokens },
    })),
    { type: 'message_stop' },
  ]
}

const scenarios: StreamUsageScenario[] = [
  {
    name: 'Anthropic input survives an output-only usage delta',
    provider: { type: 'anthropic', presetId: 'anthropic', model: 'claude-sonnet-5-5' },
    events: anthropicEvents({ input_tokens: 12, output_tokens: 1 }, [7]),
    tokens: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
  },
  {
    name: 'Anthropic cache counts survive cumulative output snapshots',
    provider: { type: 'anthropic', presetId: 'anthropic', model: 'claude-sonnet-5-5' },
    events: anthropicEvents({ input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 }, [3, 7]),
    tokens: { inputTokens: 19, outputTokens: 7, totalTokens: 26, cacheReadInputTokens: 4, cacheCreationInputTokens: 3, cachedInputTokens: 7 },
  },
  {
    name: 'Anthropic explicit zero usage remains measured',
    provider: { type: 'anthropic', presetId: 'anthropic', model: 'claude-sonnet-5-5' },
    events: anthropicEvents({ input_tokens: 0, output_tokens: 0 }, [0]),
    tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  },
  {
    name: 'OpenAI retains an explicit total',
    provider: { type: 'openai', presetId: 'openai', model: 'gpt-4o' },
    events: [
      { choices: [{ index: 0, delta: { content: 'Measured answer' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 23 } },
      '[DONE]',
    ],
    tokens: { inputTokens: 12, outputTokens: 7, totalTokens: 23 },
  },
  {
    name: 'Google retains its reasoning total and cache subset',
    provider: { type: 'google', presetId: 'google', model: 'gemini-3.8-flash', baseUrl: 'https://example.invalid/v1beta' },
    events: [{
      candidates: [{ content: { parts: [{ text: 'Measured answer' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7, thoughtsTokenCount: 4, cachedContentTokenCount: 4, totalTokenCount: 23 },
    }],
    tokens: { inputTokens: 12, outputTokens: 7, totalTokens: 23, cacheReadInputTokens: 4, cachedInputTokens: 4, reasoningTokens: 4 },
  },
]

const cases = scenarios.flatMap(scenario => ['reader', 'buffered'].map(mode => ({ ...scenario, mode })))

it.each(cases)('$name ($mode)', async ({ name, provider, events, tokens, mode }) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, input, wire, fallbackWire } = await prepareStoreExecution(fixture, 'primary', provider)
    expect(req.provider.type).toBe(provider.type)
    const reference = { kind: 'request' as const, id: `${name}-${mode}` }
    req.stream = true
    req.usageContext = {
      source: 'chat',
      execution: { schema: 'islemind.request-execution.v1', logicalRequestId: reference.id, requestStartedAt: Date.now() },
    }
    input.stream = true
    input.url = fixture.providers.getProviderApiEndpoint(req.provider)
    input.body = JSON.stringify(fixture.requestBinding.buildProviderProtocolRequestBody(req))
    const raw = events.map(event => `data: ${event === '[DONE]' ? event : JSON.stringify(event)}\n\n`).join('')
    const response = new Response(raw, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })
    if (mode === 'buffered') Object.defineProperty(response, 'body', { value: null })
    wire.mockResolvedValueOnce(response)

    await fixture.executor.executeHttpSseChat(input)

    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(input.onError).not.toHaveBeenCalled()
    expect(input.onChunk).toHaveBeenCalledWith('Measured answer')
    expect(input.onDone).toHaveBeenCalledTimes(1)
    expect(input.onDone).toHaveBeenCalledWith(expect.objectContaining({ usage: { ...tokens, source: 'provider' } }))
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const detail = await usage.loadUsageExecutionDetail(reference)
    expect(detail?.attempts).toMatchObject([{ status: 'success', measurementSource: 'provider', tokens }])
    expect(detail?.summary).toMatchObject({ ...tokens, tokenSampleCount: 1 })
  } finally {
    await fixture.close()
  }
})

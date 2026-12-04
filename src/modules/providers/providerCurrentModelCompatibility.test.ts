import { buildProviderProtocolRequestBody } from '@/bootstrap/providerRequestBinding'
import { buildProviderNativeToolDeclarations } from '@/bootstrap/providerNativeToolDeclarations'
import { resolveProviderCapabilityManifest, resolveProviderRequestConformance } from '@/bootstrap/providerConformance'
import type { AIProvider } from '@/types/providerContracts'
import { getReasoningEffortOptions, isGeminiThinkingLevelModel, isGeminiThinkingModel, modelSupportsSamplingControls } from '@/utils/modelReasoning'
import { getModelConfig } from '@/types/modelCatalog'

const gemini4Models = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-argon']
const google: AIProvider = {
  id: 'google-current', type: 'google', name: 'Google', apiKey: 'test-key', models: gemini4Models, enabled: true,
}

const moonshot: AIProvider = {
  id: 'moonshot-current',
  presetId: 'moonshot' as const,
  type: 'openai-compatible' as const,
  name: 'Moonshot',
  apiKey: 'test-key',
  models: ['kimi-k3'],
  enabled: true,
  capabilities: {
    chat: true,
    streaming: true,
    modelList: true,
    vision: true,
    files: true,
    audioInput: false,
    audioTranscription: false,
    speech: false,
    nativeSearch: false,
    reasoningEffort: true,
    topP: false,
  },
}

const anthropic: AIProvider = {
  id: 'anthropic-current', type: 'anthropic', name: 'Anthropic',
  apiKey: 'test-key', models: ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5-1'], enabled: true,
}

const anthropicRequest = {
  provider: anthropic,
  messages: [{ role: 'user' as const, content: 'Return JSON.' }],
  maxTokens: 16384,
  generationParameterSources: { maxTokens: 'explicit' as const },
  stream: false,
}

describe('current model request compatibility', () => {
  it.each([
    ['low', 'low'], ['medium', 'high'], ['high', 'high'], ['xhigh', 'high'], ['max', 'max'],
  ] as const)('sends the documented DeepSeek effort mapping %s → %s', (effort, expected) => {
    const provider: AIProvider = {
      id: 'deepseek-current', presetId: 'deepseek', type: 'openai-compatible', name: 'DeepSeek',
      apiKey: 'test-key', models: ['deepseek-flash'], enabled: true,
    }
    const body = buildProviderProtocolRequestBody({
      provider, model: 'deepseek-flash', reasoningEffort: effort,
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi', reasoningContent: 'Previous turn reasoning without a tool call.' },
        { role: 'user', content: 'Look up a value' },
      ],
      providerToolDeclarations: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
      temperature: 0.7, topP: 0.9,
      generationParameterSources: { temperature: 'explicit', topP: 'explicit' }, stream: true,
    })
    expect(body.thinking).toEqual({ type: 'enabled' })
    expect(body.reasoning_effort).toBe(expected)
    expect(body.temperature).toBeUndefined()
    expect(body.top_p).toBeUndefined()
    expect(body.messages).toContainEqual(expect.objectContaining({
      role: 'assistant', reasoning_content: 'Previous turn reasoning without a tool call.',
    }))
  })

  it.each(['gpt-6-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-sol'])(
    '%s uses Responses tool calls and omits unsupported sampling controls', (model) => {
    const provider: AIProvider = {
      id: 'openai-current', type: 'openai', name: 'OpenAI',
      apiKey: 'test-key', models: [model], enabled: true,
    }
    const declarations = buildProviderNativeToolDeclarations({
      target: 'openai-responses',
      manifests: [{
        id: 'lookup', source: 'builtin', name: 'lookup', description: 'Look up a value.',
        permission: 'read-only', enabled: true, inputSchema: { type: 'object', properties: {} },
      }],
    })
    const body = buildProviderProtocolRequestBody({
      provider, model,
      messages: [{ role: 'user', content: 'Look up a value.' }],
      reasoningEffort: 'high', temperature: 0.7, topP: 0.9, maxTokens: 8192,
      generationParameterSources: { temperature: 'explicit', topP: 'explicit', maxTokens: 'explicit' },
      providerToolDeclarations: declarations.tools,
      stream: true,
    })
    expect(body.input).toBeDefined()
    expect(body.messages).toBeUndefined()
    expect(body.reasoning).toMatchObject({ effort: 'high' })
    expect(body.temperature).toBeUndefined()
    expect(body.top_p).toBeUndefined()
    expect(body.tools).toEqual([expect.objectContaining({
      type: 'function', name: declarations.toolNameMap[0].providerName,
    })])
    expect(resolveProviderCapabilityManifest({ provider, model }).reasoning.requestShape).toBe('openai-responses-reasoning')
  })

  it.each(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-sol'])('%s sends explicit thinking off when supported', (model) => {
    const body = buildProviderProtocolRequestBody({
      provider: { id: 'openai-off', type: 'openai', name: 'OpenAI', apiKey: '', models: [model], enabled: true },
      model, reasoningEffort: 'none', messages: [], stream: false, generationParameterSources: {},
    })
    expect(body.reasoning).toMatchObject({ effort: 'none' })
  })

  it.each([['high', 'high'], ['minimal', 'low']] as const)(
    'maps Gemini 3.8 Flash %s to a documented thinkingLevel (%s)',
    (effort, expected) => {
      const provider: AIProvider = {
        id: 'google-current', type: 'google', name: 'Google',
        apiKey: 'test-key', models: ['gemini-3.8-flash'], enabled: true,
      }
      const body = buildProviderProtocolRequestBody({
        provider, model: 'gemini-3.8-flash', reasoningEffort: effort,
        messages: [{ role: 'user', content: 'Hello.' }], stream: true,
        generationParameterSources: {},
      })
      // Google rejects minimal on 3.8; saved selections from older Flash models
      // must use the lowest documented level instead of an invalid wire value.
      expect(body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: expected } })
    },
  )

  it.each(gemini4Models)('%s sends documented thinking levels and omits deprecated sampling controls', model => {
    const supportsXhigh = model === 'gemini-4-neon' || model === 'gemini-4-hydrogen'
    expect(getReasoningEffortOptions(google, model)).toEqual(supportsXhigh
      ? ['low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'])
    expect(isGeminiThinkingModel(google, model)).toBe(true)
    expect(isGeminiThinkingLevelModel(model)).toBe(true)
    expect(modelSupportsSamplingControls(google, model)).toBe(false)

    for (const reasoningEffort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const expected = reasoningEffort === 'none' || reasoningEffort === 'minimal' ? 'low'
        : reasoningEffort === 'max' || reasoningEffort === 'xhigh' ? supportsXhigh ? 'xhigh' : 'high'
          : reasoningEffort
      const request = {
        provider: google, model, reasoningEffort, messages: [{ role: 'user' as const, content: 'Hello.' }],
        temperature: 0.7, topP: 0.9, topK: 20, stream: true,
        generationParameterSources: { temperature: 'explicit' as const, topP: 'explicit' as const, topK: 'explicit' as const },
      }
      const body = buildProviderProtocolRequestBody(request)
      expect(body.generationConfig).toEqual({ thinkingConfig: {
        thinkingLevel: expected,
        ...(['none', 'minimal'].includes(reasoningEffort) ? {} : { includeThoughts: true }),
      } })
      expect(resolveProviderRequestConformance(request, body).reasoning).toMatchObject({
        requestShape: 'gemini-thinking-level', providerValue: expected,
      })
    }
  })

  it.each(gemini4Models)('%s clamps output to its streaming and non-streaming REST limits', model => {
    for (const stream of [true, false]) {
      const body = buildProviderProtocolRequestBody({
        provider: google, model, stream, messages: [], maxTokens: 262144,
        generationParameterSources: { maxTokens: 'explicit' },
      })
      const cap = !stream && ['gemini-4-carbon', 'gemini-4-argon'].includes(model) ? 32768 : 65536
      expect(body.generationConfig).toMatchObject({ maxOutputTokens: cap })
    }
  })

  it('updates stale Gemini 3.7 controls to match its current 3.8 replacement', () => {
    const model = 'gemini-3.7-flash'
    const provider: AIProvider = { ...google, modelConfigs: [{
      ...getModelConfig(model, 'google'), verifiedAt: '2026-08-26', deprecated: false,
      reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
    }] }
    expect(getReasoningEffortOptions(provider, model)).toEqual(['low', 'medium', 'high'])
    const body = buildProviderProtocolRequestBody({
      provider, model, messages: [], stream: true, reasoningEffort: 'minimal', generationParameterSources: {},
    })
    expect(body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'low' } })
  })

  it.each(gemini4Models)('%s retains tool declarations, structured output and signed history', model => {
    const googleContentParts = [{ text: 'Earlier answer', thoughtSignature: 'synthetic-signature' }]
    const tools = [{ functionDeclarations: [{ name: 'lookup', description: 'Look up a value.', parameters: { type: 'object', properties: {} } }] }]
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
    const body = buildProviderProtocolRequestBody({
      provider: google, model, stream: false, generationParameterSources: {}, providerToolDeclarations: tools,
      messages: [{ role: 'assistant', content: 'Earlier answer', googleContentParts }, { role: 'user', content: 'Return JSON.' }],
      structuredOutput: { type: 'json_schema', schema },
    })
    expect(body.contents).toContainEqual({ role: 'model', parts: googleContentParts })
    expect(body.tools).toEqual(tools)
    expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseSchema: schema })
    expect((body.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined()
  })

  it.each(['claude-opus-4-6', 'claude-sonnet-4-6'])('%s preserves 128K explicit output and normalizes legacy xhigh without sending it', (model) => {
    const body = buildProviderProtocolRequestBody({
      ...anthropicRequest, model, maxTokens: 128000, reasoningEffort: 'max',
    })
    expect(body.max_tokens).toBe(128000)
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'max' })

    // Older saved conversations used xhigh as an alias for max on these models.
    const legacy = buildProviderProtocolRequestBody({ ...anthropicRequest, model, reasoningEffort: 'xhigh' })
    expect(legacy.output_config).toEqual({ effort: 'max' })
  })

  it.each(['claude-opus-5', 'claude-sonnet-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'])('%s uses adaptive thinking and preserves xhigh', (model) => {
    const body = buildProviderProtocolRequestBody({ ...anthropicRequest, model, reasoningEffort: 'xhigh' })
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'xhigh' })
    expect(body.temperature).toBeUndefined()
    expect(body.top_p).toBeUndefined()
    expect(resolveProviderRequestConformance({ ...anthropicRequest, model, reasoningEffort: 'xhigh' }, body).reasoning).toMatchObject({
      requestShape: 'anthropic-adaptive', providerValue: 'xhigh',
    })
  })

  it.each(['claude-opus-5', 'claude-sonnet-5'])('%s explicitly disables default thinking for none', (model) => {
    const body = buildProviderProtocolRequestBody({ ...anthropicRequest, model, reasoningEffort: 'none' })
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.output_config).toBeUndefined()
    const defaultBody = buildProviderProtocolRequestBody({ ...anthropicRequest, model })
    expect(defaultBody.thinking).toBeUndefined()
  })

  it('preserves legacy budgets and always-on Fable thinking', () => {
    const legacy = buildProviderProtocolRequestBody({ ...anthropicRequest, model: 'claude-sonnet-4-5', reasoningEffort: 'high' })
    expect(legacy.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 })
    const fable = buildProviderProtocolRequestBody({ ...anthropicRequest, model: 'claude-fable-5-1', reasoningEffort: 'xhigh' })
    expect(fable.thinking).toBeUndefined()
    expect(fable.output_config).toEqual({ effort: 'xhigh' })
  })

  it.each(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'])(
    '%s never receives disabled thinking from a saved off selection', (model) => {
      const body = buildProviderProtocolRequestBody({ ...anthropicRequest, model, reasoningEffort: 'none' })
      expect(body.thinking).toBeUndefined()
      expect(body.output_config).toBeUndefined()
      expect(body.temperature).toBeUndefined()
    },
  )

  it('can explicitly disable Haiku 5.5 thinking without an incompatible high effort', () => {
    const body = buildProviderProtocolRequestBody({ ...anthropicRequest, model: 'claude-haiku-5-5', reasoningEffort: 'none' })
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.output_config).toBeUndefined()
  })

  it.each(['claude-fable-5-1', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'])('%s uses native JSON output without forced tools or overwriting effort', (model) => {
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }
    const body = buildProviderProtocolRequestBody({
      ...anthropicRequest, model, reasoningEffort: 'high',
      structuredOutput: { type: 'json_schema', schema, strict: true },
    })
    expect(body.tool_choice).toBeUndefined()
    expect(body.tools).toBeUndefined()
    expect(body.output_config).toEqual({ effort: 'high', format: { type: 'json_schema', schema } })
    const manifest = resolveProviderCapabilityManifest({ provider: anthropic, model })
    expect(manifest.structuredOutput).toMatchObject({ documentedRequestShape: 'anthropic-output-config', appRequestControl: true, strictJsonSchema: true, jsonObjectMode: false })
  })

  it('rejects schema-free Claude 5 JSON mode locally rather than silently dropping structured output', () => {
    expect(() => buildProviderProtocolRequestBody({
      ...anthropicRequest, model: 'claude-fable-5-1', structuredOutput: { type: 'json_object' },
    })).toThrow('explicit JSON schema')
    expect(() => buildProviderProtocolRequestBody({
      ...anthropicRequest, model: 'claude-fable-5-1', structuredOutput: { type: 'json_schema' },
    })).toThrow('explicit JSON schema')
  })

  it('preserves ordinary tools alongside native JSON output and keeps legacy tool-schema output', () => {
    const tool = { name: 'lookup', description: 'Look up a value', input_schema: { type: 'object', properties: {} } }
    const body = buildProviderProtocolRequestBody({
      ...anthropicRequest, model: 'claude-fable-5-1', providerToolDeclarations: [tool],
      structuredOutput: { type: 'json_schema', schema: { type: 'object', properties: {}, additionalProperties: false } },
    })
    expect(body.tools).toEqual([tool])
    expect(body.tool_choice).toBeUndefined()
    const legacy = buildProviderProtocolRequestBody({
      ...anthropicRequest, model: 'claude-sonnet-4-5', structuredOutput: { type: 'json_object' },
    })
    expect(legacy.tool_choice).toEqual({ type: 'tool', name: 'islemind_structured_output' })
    expect(legacy.output_config).toBeUndefined()
  })

  it.each(['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'])('%s uses reasoning_effort and preserves thinking without sending K2 parameters', (model) => {
    const manifest = resolveProviderCapabilityManifest({
      provider: moonshot,
      model,
      reasoningEffort: 'high',
    })
    expect(manifest.reasoning.requestShape).toBe('openai-reasoning-effort')

    const body = buildProviderProtocolRequestBody({
      provider: moonshot,
      model,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'answer', reasoningContent: 'thought' },
      ],
      reasoningEffort: 'high',
      temperature: 0.7, topP: 0.8,
      maxTokens: 128,
      generationParameterSources: { maxTokens: 'explicit', temperature: 'explicit', topP: 'explicit' },
      stream: false,
    })

    expect(body.reasoning_effort).toBe('high')
    expect(body.thinking).toBeUndefined()
    expect(body.temperature).toBeUndefined()
    expect(body.top_p).toBeUndefined()
    expect((body.messages as Array<Record<string, unknown>>)[1].reasoning_content).toBe('thought')
  })

  it.each(['low', 'medium', 'high', 'xhigh', 'max', 'none'] as const)(
    'MiniMax M3.1 accepts %s safely across both API protocols', (reasoningEffort) => {
      const provider: AIProvider = {
        id: 'minimax-current', type: 'openai-compatible', presetId: 'minimax', name: 'MiniMax',
        apiKey: 'test-key', models: ['MiniMax-M3.1-Flash'], enabled: true,
      }
      const request = {
        provider, model: 'MiniMax-M3.1-Flash', reasoningEffort,
        messages: [{ role: 'assistant' as const, content: 'Answer', reasoningContent: 'Opaque thinking' }],
        temperature: 0.3, topP: 0.8, generationParameterSources: { temperature: 'explicit' as const, topP: 'explicit' as const }, stream: false,
      }
      const body = buildProviderProtocolRequestBody(request)
      expect(body.reasoning_effort).toBe(reasoningEffort === 'none' ? undefined : reasoningEffort)
      expect(body.thinking).toBeUndefined()
      expect(body.reasoning_split).toBe(true)
      expect(body.temperature).toBeUndefined()
      expect(body.top_p).toBeUndefined()
      expect((body.messages as Array<Record<string, unknown>>)[0].reasoning_content).toBe('Opaque thinking')
      expect(resolveProviderCapabilityManifest(request).reasoning.requestShape).toBe('openai-reasoning-effort')

      const anthropicInput = { ...request, provider: { ...provider, wireProtocol: 'anthropic-compatible' as const } }
      const anthropicBody = buildProviderProtocolRequestBody(anthropicInput)
      expect(anthropicBody.output_config).toEqual(reasoningEffort === 'none' ? undefined : { effort: reasoningEffort })
      expect(anthropicBody.thinking).toBeUndefined()
      expect(anthropicBody.reasoning_effort).toBeUndefined()
      expect(anthropicBody.temperature).toBeUndefined()
      expect(anthropicBody.top_p).toBeUndefined()
      if (reasoningEffort !== 'none') {
        expect(resolveProviderRequestConformance(anthropicInput, anthropicBody).reasoning).toMatchObject({
          requestShape: 'anthropic-output-config-effort', providerValue: reasoningEffort,
        })
      }
    },
  )

  it.each(['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'])(
    '%s accepts explicit output limits above the provider default', (model) => {
      const body = buildProviderProtocolRequestBody({
        provider: moonshot, model, messages: [], maxTokens: 262144,
        generationParameterSources: { maxTokens: 'explicit' }, stream: false,
      })
      expect(body.max_completion_tokens).toBe(262144)
    },
  )

  it('uses Responses and preserves Grok 4.7 xhigh in both the request and capability diagnostics', () => {
    const provider: AIProvider = {
      id: 'xai-current', presetId: 'xai', type: 'openai-compatible', name: 'xAI',
      apiKey: 'test-key', models: ['grok-4.7'], enabled: true,
    }
    const request = {
      provider, model: 'grok-4.7', reasoningEffort: 'xhigh' as const,
      messages: [], stream: false, maxTokens: 262144,
      generationParameterSources: { maxTokens: 'explicit' as const },
    }
    const body = buildProviderProtocolRequestBody(request)
    expect(body.input).toBeDefined()
    expect(body.reasoning).toMatchObject({ effort: 'xhigh' })
    expect(body.max_output_tokens).toBe(262144)
    expect(resolveProviderRequestConformance(request, body).reasoning).toMatchObject({
      requestShape: 'xai-reasoning-effort', providerValue: 'xhigh',
    })
  })

  it('omits advanced fields for an unknown official model and preserves them for a catalog model', () => {
    const provider: AIProvider = {
      id: 'openai-capability-gate',
      type: 'openai',
      name: 'OpenAI',
      apiKey: 'test-key',
      models: ['unknown-future-model', 'gpt-5.5'],
      enabled: true,
    }
    const requestShape = {
      provider,
      messages: [{ role: 'user' as const, content: 'Return JSON.' }],
      providerToolDeclarations: [{
        type: 'function',
        function: {
          name: 'lookup',
          description: 'Look up a value.',
          parameters: { type: 'object', properties: {} },
        },
      }],
      structuredOutput: {
        type: 'json_schema' as const,
        name: 'result',
        schema: { type: 'object' },
        strict: true,
      },
      stream: false,
      generationParameterSources: {},
    }

    const unknownBody = buildProviderProtocolRequestBody({
      ...requestShape,
      model: 'unknown-future-model',
    })
    expect(unknownBody.tools).toBeUndefined()
    expect(unknownBody.response_format).toBeUndefined()

    const catalogBody = buildProviderProtocolRequestBody({
      ...requestShape,
      model: 'gpt-5.5',
    })
    expect(catalogBody.tools).toBeDefined()
    expect(catalogBody.text).toBeDefined()
  })
})

import type { AIProvider } from '@/types/providerContracts'
import { buildProviderProtocolRequestBody } from './providerRequestBinding'
import { DEFAULT_PROVIDER_CAPABILITIES } from '@/modules/providers'
import { resolveProviderRequestConformance } from './providerConformance'

const provider: AIProvider = { id: 'mimo-current-request', name: 'MiMo fixture', type: 'xiaomi-mimo', presetId: 'xiaomi-mimo',
  baseUrl: 'https://api.xiaomimimo.com/v1', wireProtocol: 'openai-compatible', apiKey: 'synthetic-only', models: [], enabled: true,
  capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, nativeSearch: true, nativeTools: true, reasoningEffort: true, vision: true } }

describe.each(['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'])('%s request integration', model => {
  const request = { provider, model, messages: [{ role: 'user' as const, content: 'Local fixture' }], stream: false,
    maxTokens: 1024, temperature: 0.4, topP: 0.8, generationParameterSources: { maxTokens: 'explicit' as const, temperature: 'explicit' as const, topP: 'explicit' as const } }

  it('uses explicit off, custom sampling and the combined output field', () => {
    const body = buildProviderProtocolRequestBody({ ...request, reasoningEffort: 'none' })
    expect(body).toMatchObject({ model, thinking: { type: 'disabled' }, max_completion_tokens: 1024, temperature: 0.4, top_p: 0.8 })
    expect(body.max_tokens).toBeUndefined()
  })

  it('retains the existing live-evidence guard for explicit high thinking', () => {
    const input = { ...request, reasoningEffort: 'high' as const, generationParameterSources: { maxTokens: 'explicit' as const } }, body = buildProviderProtocolRequestBody(input)
    expect(body.thinking).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.temperature).toBeUndefined()
    expect(body.top_p).toBeUndefined()
    expect(resolveProviderRequestConformance(input, body).reasoningResolution.downgradeReason).toBe('provider_parameter_guard')
  })

  it('includes native search beside custom tools and replays the original tool reasoning', () => {
    const body = buildProviderProtocolRequestBody({ ...request, reasoningEffort: 'none', webSearchMode: 'native',
      providerToolDeclarations: [{ type: 'function', function: { name: 'inspect_source', description: 'Local fixture', parameters: { type: 'object', properties: {} } } }],
      messages: [
        { role: 'user', content: 'Read the local fixture' },
        { role: 'assistant', content: '', reasoningContent: '  opaque tool reasoning\n', toolCalls: [{ id: 'fixture-call', name: 'inspect_source', arguments: {}, rawArguments: '{}' }] },
        { role: 'tool', toolCallId: 'fixture-call', name: 'inspect_source', content: 'Local result' },
      ],
    })
    expect(body.tools).toEqual([{ type: 'web_search', max_keyword: 3, force_search: true, limit: 1 },
      { type: 'function', function: { name: 'inspect_source', description: 'Local fixture', parameters: { type: 'object', properties: {} } } }])
    expect(body.tool_choice).toBe('auto')
    expect((body.messages as Record<string, unknown>[])[1].reasoning_content).toBe('  opaque tool reasoning\n')
  })
})

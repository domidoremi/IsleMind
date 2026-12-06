import { DEFAULT_MODELS, getModelConfig, mergeModelConfig } from './modelCatalog'

describe('current provider model catalog', () => {
  it('keeps catalog output bounds separate from clamped display defaults', () => {
    for (const model of DEFAULT_MODELS) {
      expect(model.outputTokenLimit).toEqual({ tokens: model.maxOutputTokens, source: 'catalog' })
    }
    const merged = mergeModelConfig('gpt-4o', 'openai-compatible', { contextWindow: 1000, maxOutputTokens: 500 })
    expect(merged.maxOutputTokens).toBe(500)
    expect(merged.outputTokenLimit).toEqual({ tokens: 16384, source: 'catalog' })
  })

  it('does not promote legacy or inferred limits when merging unknown models repeatedly', () => {
    let config = mergeModelConfig('custom-no-output-metadata', 'openai-compatible', { maxOutputTokens: 4096, source: 'remote' })
    for (let count = 0; count < 3; count++) {
      config = mergeModelConfig(config.id, config.provider, JSON.parse(JSON.stringify(config)))
      expect(config.outputTokenLimit).toBeUndefined()
    }
  })

  it.each([
    ['exact ID before normalized ID', '  GROK-4.20-MULTI-AGENT-XHIGH  ', undefined, 'Grok 4.20 Multi-Agent XHigh'],
    ['first normalized ID before display name', 'vendor/grok-4.20-multi-agent-xhigh', 'glm_ocr', 'Vendor / Grok 4.20 Multi-Agent'],
    ['normalized display name before decorated alias', 'grok-4.3-latest', 'glm_ocr', 'GLM OCR'],
    ['longest decorated alias', 'grok-4-20-0309-reasoning-console-beta', undefined, 'Grok 4.20 0309 Reasoning Console'],
    ['exact alias before a longer decorated alias', 'grok-4-20-0309-reasoning-console-beta', 'glm.ocr', 'GLM OCR'],
    ['catalog order for equal scores', 'gpt-6.1-terra-console', 'gpt-6.2-astra-console', 'GPT-6.2 Astra'],
    ['nondeprecated model for equal scores', 'gpt-5-mini-console', 'glm-4-long-console', 'GLM-4 Long'],
  ] as const)('preserves catalog match precedence: %s', (_rule, id, modelName, name) => {
    expect(getModelConfig(id, undefined, [], modelName)).toMatchObject({ id, name, source: 'built-in' })
  })

  it('does not treat an arbitrary suffix as a catalog alias', () => {
    expect(getModelConfig('glm-ocr-vendor-private')).toMatchObject({ source: 'inferred' })
  })

  it.each(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'])(
    '%s exposes the current documented DeepSeek effort levels', (id) => {
      // https://api-docs.deepseek.com/guides/thinking_mode/
      expect(getModelConfig(id, 'openai-compatible').reasoningEfforts).toEqual(['none', 'low', 'high', 'max'])
    },
  )

  it.each(['claude-opus-4-6', 'claude-sonnet-4-6'])('%s offers only documented effort levels and synchronous output limits', (id) => {
    // https://platform.claude.com/docs/en/build-with-claude/effort
    // The 4.6 model pages specify 128K sync output, not the 300K batch-only beta.
    expect(getModelConfig(id, 'anthropic')).toMatchObject({
      maxOutputTokens: 128000,
      defaultMaxTokens: 8192,
      reasoningEfforts: ['none', 'low', 'medium', 'high', 'max'],
      deprecated: false,
    })
  })

  it('offers explicit thinking off only for Claude 5 models that allow it', () => {
    for (const id of ['claude-opus-5', 'claude-sonnet-5']) {
      expect(getModelConfig(id, 'anthropic').reasoningEfforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    }
    expect(getModelConfig('claude-fable-5-1', 'anthropic').reasoningEfforts).not.toContain('none')
    for (const id of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5']) {
      expect(getModelConfig(id, 'anthropic').reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    }
    expect(getModelConfig('claude-haiku-5-5', 'anthropic').reasoningEfforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
  })

  it.each(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'])(
    '%s uses the API context limit and excludes unsupported thinking off', (id) => {
      expect(getModelConfig(id, 'openai')).toMatchObject({
        contextWindow: 1050000, maxOutputTokens: 128000, supportsVision: true,
        preferredEndpoint: 'responses', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      })
    },
  )

  it.each(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-sol'])(
    '%s retains documented thinking off', (id) => {
      expect(getModelConfig(id, 'openai').reasoningEfforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
    },
  )

  it.each([
    ['gemini-4-carbon', ['low', 'medium', 'high']],
    ['gemini-4-argon', ['low', 'medium', 'high']],
    ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
  ] as const)('%s records the shared context and output cap supported by the REST adapter', (id, efforts) => {
    // https://aistudio.google.com/docs/long-decode?generate-content=true
    // 1M output needs a continuation loop; the current adapter sends one hop.
    const config = getModelConfig(id, 'google')
    expect(config).toMatchObject({
      contextWindow: 1048576, maxOutputTokens: 65536, maxTemperature: 0,
      supportsVision: true, supportsFiles: true, supportsTools: true,
      reasoningMode: 'gemini-thinking-level', reasoningEfforts: efforts,
      source: 'built-in', deprecated: false, verifiedAt: '2026-11-26',
    })
    expect(DEFAULT_MODELS.find(model => model.id === id)).toBeDefined()
  })

  it('records the current Gemini image model and official lifecycle changes', () => {
    expect(getModelConfig('gemini-nano-banana-2.1', 'google')).toMatchObject({
      contextWindow: 131072, maxOutputTokens: 32768, chatCompatible: false, deprecated: false,
    })
    for (const [id, replacement] of [
      ['gemini-3.5-flash', 'gemini-3.6-flash'], ['gemini-3.7-flash', 'gemini-3.8-flash'],
      ['gemini-2.5-pro', 'gemini-3.8-flash'], ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
    ]) {
      expect(getModelConfig(id, 'google')).toMatchObject({
        deprecated: true, deprecatedReason: expect.stringContaining(replacement),
      })
    }
    expect(getModelConfig('gemini-3.7-flash', 'google').reasoningEfforts).toEqual(['low', 'medium', 'high'])
    expect(getModelConfig('gemini-2.5-flash-lite', 'google').deprecated).toBe(false)
  })

  it('records current Qwen, Kimi, MiniMax and Grok limits and effort controls', () => {
    expect(getModelConfig('qwen4-max')).toMatchObject({
      contextWindow: 1000000, maxOutputTokens: 262144, supportsVision: true,
      reasoningMode: 'openai-effort', reasoningEfforts: ['none', 'low', 'high', 'xhigh'],
    })
    expect(getModelConfig('qwen3.8-max').maxOutputTokens).toBe(131072)
    for (const id of ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed']) {
      expect(getModelConfig(id)).toMatchObject({
        contextWindow: 1048576, maxOutputTokens: 1048576, supportsVision: true,
        reasoningMode: 'openai-effort', reasoningEfforts: ['low', 'high', 'max'],
      })
    }
    expect(getModelConfig('MiniMax-M3.1-Flash')).toMatchObject({
      contextWindow: 1000000, maxOutputTokens: 524288, defaultMaxTokens: 131072,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
    expect(getModelConfig('grok-4.7')).toMatchObject({
      contextWindow: 500000, maxOutputTokens: 500000, supportsVision: true, preferredEndpoint: 'responses',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    })
  })

  it('keeps the old DeepSeek Flash alias deprecated but exposes its current vision capability', () => {
    expect(getModelConfig('deepseek-v4-flash', 'openai-compatible')).toMatchObject({
      deprecated: true, supportsVision: true, contextWindow: 1000000, maxOutputTokens: 393216,
    })
    expect(getModelConfig('deepseek-v4-pro', 'openai-compatible')).toMatchObject({ deprecated: false, supportsVision: false })
  })

  it('contains the current official flagship entries', () => {
    expect(getModelConfig('gpt-6-astra', 'openai')).toMatchObject({
      contextWindow: 1050000,
      maxOutputTokens: 128000,
      preferredEndpoint: 'responses',
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    })
    expect(getModelConfig('gpt-5.6-sol', 'openai')).toMatchObject({
      contextWindow: 1050000,
      maxOutputTokens: 128000,
      preferredEndpoint: 'responses',
    })
    expect(getModelConfig('claude-fable-5-1', 'anthropic')).toMatchObject({
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      reasoningMode: 'anthropic-thinking',
      supportsVision: true,
    })
    expect(getModelConfig('gemini-3.8-flash', 'google')).toMatchObject({
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      reasoningMode: 'gemini-thinking-level',
      reasoningEfforts: ['low', 'medium', 'high'],
    })
    expect(getModelConfig('deepseek-flash', 'openai-compatible')).toMatchObject({
      contextWindow: 1000000,
      maxOutputTokens: 393216,
      supportsVision: true,
      reasoningMode: 'deepseek-thinking',
    })
    expect(getModelConfig('claude-opus-5', 'anthropic')).toMatchObject({
      contextWindow: 1000000,
      maxOutputTokens: 128000,
      supportsVision: true,
    })
    expect(getModelConfig('gemini-3.6-flash', 'google')).toMatchObject({
      contextWindow: 1048576,
      supportsTools: true,
    })
    expect(getModelConfig('deepseek-v4-flash-vision-exp', 'openai-compatible')).toMatchObject({
      supportsVision: true,
      deprecated: true,
    })
    expect(getModelConfig('kimi-k3', 'openai-compatible')).toMatchObject({
      contextWindow: 1048576,
      reasoningMode: 'openai-effort',
      reasoningEfforts: ['low', 'high', 'max'],
    })
    expect(getModelConfig('grok-4.6', 'openai-compatible')).toMatchObject({
      contextWindow: 500000,
      supportsVision: true,
    })
    expect(getModelConfig('gemma-4-31b', 'openai-compatible')).toMatchObject({
      contextWindow: 131000,
      maxOutputTokens: 40000,
      supportsVision: true,
    })
    expect(getModelConfig('gpt-5.6-cyber', 'openai')).toMatchObject({
      contextWindow: 400000,
      maxOutputTokens: 128000,
      preferredEndpoint: 'responses',
    })
    expect(getModelConfig('gemini-3.7-flash', 'google')).toMatchObject({
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      supportsVision: true,
    })
    expect(getModelConfig('gemini-3.1-flash-lite', 'google')).toMatchObject({
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      reasoningMode: 'gemini-thinking-level',
    })
    expect(getModelConfig('gemini-3.1-flash-image', 'google')).toMatchObject({
      contextWindow: 131072,
      maxOutputTokens: 32768,
      chatCompatible: false,
    })
    expect(getModelConfig('gemini-2.0-flash', 'google')).toMatchObject({
      deprecated: true,
    })
    expect(getModelConfig('grok-code-fast-1', 'openai-compatible')).toMatchObject({
      contextWindow: 256000,
      reasoningMode: 'xai-reasoning-effort',
    })
    expect(getModelConfig('command-a-03-2025', 'openai-compatible')).toMatchObject({
      contextWindow: 256000,
      supportsVision: false,
    })
    expect(getModelConfig('glm-4.6v', 'openai-compatible')).toMatchObject({
      contextWindow: 128000,
      maxOutputTokens: 32000,
      supportsVision: true,
    })
    expect(getModelConfig('command-a-translate-08-2025', 'openai-compatible')).toMatchObject({
      contextWindow: 8192,
      maxOutputTokens: 8192,
    })
  })

  it('keeps retired compatibility IDs visible but deprecated', () => {
    expect(getModelConfig('claude-opus-4-5', 'anthropic')).toMatchObject({ deprecated: true, deprecatedReason: expect.stringContaining('2027-01-22') })
    expect(getModelConfig('claude-sonnet-4-5-20250929', 'anthropic')).toMatchObject({ deprecated: true, deprecatedReason: expect.stringContaining('2026-11-30') })
    expect(getModelConfig('deepseek-chat', 'openai-compatible').deprecated).toBe(true)
    expect(getModelConfig('kimi-k2-turbo-preview', 'openai-compatible').deprecated).toBe(true)
    expect(getModelConfig('mimo-v2-flash', 'xiaomi-mimo').deprecated).toBe(true)
    expect(getModelConfig('kimi-k2.5', 'openai-compatible').deprecated).toBe(true)
    expect(getModelConfig('moonshot-v1-128k', 'openai-compatible').deprecated).toBe(true)
    expect(getModelConfig('deepseek-v4-flash', 'openai-compatible').deprecated).toBe(true)
  })
})

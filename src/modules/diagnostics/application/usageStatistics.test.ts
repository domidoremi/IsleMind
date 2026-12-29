import type { UsagePricingEntry, UsageRecord, UsageRecordRepository, UsageTokenCounts } from '../contracts'
import { calculateUsageCost, isBuiltInUsagePricingEndpoint, resolveUsagePricingEntry } from './usagePricing'
import { createUsageStatisticsService, summarizeUsageRecords } from './usageStatistics'
import { DEFAULT_USAGE_PRICING_ENTRIES } from './usagePricingCatalog'
import { extractUsage } from '@/modules/providers'

function usageRecord(overrides: Partial<UsageRecord>): UsageRecord {
  return {
    schema: 'islemind.usage-record.v1',
    id: 'usage-record',
    occurredAt: 1,
    completedAt: 2,
    providerId: 'provider',
    providerName: 'Provider',
    requestedModel: 'model',
    upstreamModel: 'model',
    operationSource: 'chat',
    dataSource: 'live-provider',
    measurementSource: 'provider',
    status: 'failed',
    durationMs: 1,
    attempt: 0,
    attemptReason: 'initial',
    tokens: {},
    costProvenance: 'unavailable',
    ...overrides,
  }
}

it.each([
  ['openai', 'https://api.openai.com/v1', true],
  ['anthropic', 'https://api.anthropic.com/v1', true],
  ['google', 'https://generativelanguage.googleapis.com/v1beta', true],
  ['openai', 'https://relay.invalid/v1', false],
  ['openai', 'https://api.openai.com.relay.invalid/v1', false],
  ['openai', 'http://api.openai.com/v1', false],
  ['openai', 'https://api.openai.com:8443/v1', false],
  ['openai-compatible', 'https://api.openai.com/v1', false],
])('scopes %s built-in estimates to its official billing endpoint', (type, baseUrl, expected) => {
  expect(isBuiltInUsagePricingEndpoint(type as string, baseUrl as string)).toBe(expected)
})

it('requires manual relay pricing even when the relay uses a native provider type', async () => {
  const append = jest.fn().mockResolvedValue(true)
  const listPricingEntries = jest.fn().mockResolvedValue([])
  const service = createUsageStatisticsService({ append, listPricingEntries } as unknown as UsageRecordRepository, {
    builtInPricing: DEFAULT_USAGE_PRICING_ENTRIES,
  })
  const record = usageRecord({
    providerId: 'relay', providerType: 'openai', upstreamModel: 'gpt-5-mini',
    occurredAt: Date.parse('2026-10-31T12:00:00+08:00'),
    tokens: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
  })
  await service.record(record, { allowBuiltInPricing: false })
  expect(append.mock.calls[0]?.[0]).toMatchObject({ costProvenance: 'unavailable' })
  expect(append.mock.calls[0]?.[0].totalCostNanodollars).toBeUndefined()
  const manual = { ...DEFAULT_USAGE_PRICING_ENTRIES.find(entry => entry.id === 'openai:gpt-5-mini')!,
    id: 'relay-manual', source: 'manual' as const, providerId: 'relay' }
  listPricingEntries.mockResolvedValue([manual])
  await service.record(record, { allowBuiltInPricing: false })
  expect(append.mock.calls[1]?.[0]).toMatchObject({
    totalCostNanodollars: 2_250_000_000, pricing: { source: 'manual' },
  })
})

it('retains measured usage without a guessed cost when custom pricing is unreadable', async () => {
  const pricingFailure = new Error('custom pricing read failed')
  const listPricingEntries = jest.fn().mockRejectedValue(pricingFailure)
  const stored: UsageRecord[] = []
  const service = createUsageStatisticsService({
    async append(record: UsageRecord) { stored.push(record); return true },
    async listAll() { return stored },
    async listRollups() { return [] },
    listPricingEntries,
  } as unknown as UsageRecordRepository, { builtInPricing: DEFAULT_USAGE_PRICING_ENTRIES })
  const occurredAt = Date.parse('2026-10-31T12:00:00+08:00')
  const record = usageRecord({
    providerType: 'openai', upstreamModel: 'gpt-5-mini', occurredAt, completedAt: occurredAt + 1,
    status: 'success', tokens: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
  })

  await expect(service.record(record)).resolves.toBe(true)
  expect(stored).toEqual([record])
  const { summary } = await service.snapshot()
  expect(summary).toMatchObject({ requestCount: 1, totalTokens: 2_000_000, tokenSampleCount: 1, costSampleCount: 0, unknownCostCount: 1 })
  expect(summary.totalCostNanodollars).toBeUndefined()
  await expect(service.listPricingEntries()).rejects.toBe(pricingFailure)

  listPricingEntries.mockResolvedValue([])
  await expect(service.record({ ...record, id: 'after-recovery' })).resolves.toBe(true)
  expect(stored[1]).toMatchObject({ costProvenance: 'price-table-estimate', pricing: { source: 'built-in' }, totalCostNanodollars: 2_250_000_000 })
})

it('records and summarizes explicit zero provider usage as a priced zero while absent usage stays unknown', async () => {
  const stored: UsageRecord[] = []
  const service = createUsageStatisticsService({
    async append(record: UsageRecord) { stored.push(record); return true },
    async listAll() { return stored },
    async listRollups() { return [] },
    async listPricingEntries() { return [] },
  } as unknown as UsageRecordRepository, { builtInPricing: DEFAULT_USAGE_PRICING_ENTRIES })
  const occurredAt = Date.parse('2026-10-31T12:00:00+08:00')
  const usage = extractUsage({ usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }, 'openai')
  expect(usage).toMatchObject({ inputTokens: 0, outputTokens: 0, totalTokens: 0, source: 'provider' })
  const record = usageRecord({
    id: 'explicit-zero', providerType: 'openai', upstreamModel: 'gpt-5', occurredAt, completedAt: occurredAt + 1,
    status: 'success', measurementSource: usage?.source ?? 'unavailable',
    tokens: { inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, totalTokens: usage?.totalTokens },
  })

  await expect(service.record(record)).resolves.toBe(true)
  const pricing = DEFAULT_USAGE_PRICING_ENTRIES.find(entry => entry.id === 'openai:gpt-5')!
  expect(stored[0]).toMatchObject({
    totalCostNanodollars: 0, costProvenance: 'price-table-estimate',
    pricing: { entryId: pricing.id, version: pricing.version, source: pricing.source, rates: pricing.rates },
  })
  const measured = await service.snapshot()
  expect(measured.summary).toMatchObject({
    requestCount: 1, totalTokens: 0, tokenSampleCount: 1, costSampleCount: 1, unknownCostCount: 0,
    totalCostNanodollars: 0, estimatedCostNanodollars: 0,
  })

  const absent = extractUsage({}, 'openai')
  expect(absent).toBeUndefined()
  await service.record({ ...record, id: 'absent-usage', measurementSource: 'unavailable', tokens: absent ?? {} })
  expect(stored[1]).toMatchObject({ costProvenance: 'unavailable' })
  expect(stored[1]?.totalCostNanodollars).toBeUndefined()
  expect(stored[1]?.pricing).toBeUndefined()
  expect((await service.snapshot()).summary).toMatchObject({
    requestCount: 2, totalTokens: 0, tokenSampleCount: 1, costSampleCount: 1, unknownCostCount: 1, totalCostNanodollars: 0,
  })
})

it('still reports a rejected append after a pricing read fails', async () => {
  const appendFailure = new Error('usage append failed')
  const append = jest.fn().mockRejectedValue(appendFailure)
  const listPricingEntries = jest.fn().mockRejectedValue(new Error('custom pricing read failed'))
  const recorded = jest.fn()
  const service = createUsageStatisticsService({ append, listPricingEntries } as unknown as UsageRecordRepository, { recorded })
  const record = usageRecord({ id: 'failed-append' })

  await expect(service.record(record)).rejects.toBe(appendFailure)
  expect(append).toHaveBeenCalledTimes(1)
  expect(append).toHaveBeenCalledWith(record)
  expect(recorded).not.toHaveBeenCalled()
})

describe('usage statistics retry attribution', () => {
  it('counts retry attempts instead of summing retry ordinals', () => {
    const summary = summarizeUsageRecords([
      usageRecord({ id: 'initial', attempt: 0, attemptReason: 'initial', retryCount: 0 }),
      usageRecord({ id: 'retry-1', attempt: 1, attemptReason: 'retry', retryCount: 1 }),
      usageRecord({ id: 'retry-2', attempt: 2, attemptReason: 'retry', retryCount: 2 }),
    ], [])

    expect(summary.retryCount).toBe(2)
  })
})

describe('cache hit measurement coverage', () => {
  it.each([
    { label: 'missing cache reads', tokens: [{ inputTokens: 100, cacheReadInputTokens: 20 }, { inputTokens: 900 }], totals: { inputTokens: 1_000, cacheReadInputTokens: 20 } },
    { label: 'missing input counts', tokens: [{ inputTokens: 100, cacheReadInputTokens: 20 }, { cacheReadInputTokens: 80 }], totals: { inputTokens: 100, cacheReadInputTokens: 100 } },
    { label: 'disjoint measurements', tokens: [{ inputTokens: 100 }, { cacheReadInputTokens: 50 }], totals: { inputTokens: 100, cacheReadInputTokens: 50 } },
    { label: 'an unmeasured attempt', tokens: [{ inputTokens: 100, cacheReadInputTokens: 20 }, {}], totals: { inputTokens: 100, cacheReadInputTokens: 20 } },
  ])('retains known totals without inferring a cache hit rate from $label', ({ tokens, totals }) => {
    const records = tokens.map((tokens, index) => usageRecord({ id: 'cache-' + index, tokens }))
    const summary = summarizeUsageRecords(records)

    expect(summary).toMatchObject({ requestCount: records.length, ...totals })
    expect(summary.cacheHitRate).toBeUndefined()
  })

  it('weights complete cache measurements by input tokens and retains legacy cache-read conversion', () => {
    const summary = summarizeUsageRecords([
      usageRecord({ id: 'read', tokens: { inputTokens: 100, cacheReadInputTokens: 20 } }),
      usageRecord({ id: 'legacy', tokens: { inputTokens: 300, cachedInputTokens: 120, cacheCreationInputTokens: 30 } }),
      usageRecord({ id: 'explicit-zero', tokens: { inputTokens: 0, cacheReadInputTokens: 0 } }),
    ])

    expect(summary).toMatchObject({ inputTokens: 400, cacheReadInputTokens: 110, cachedInputTokens: 140 })
    expect(summary.cacheHitRate).toBeCloseTo(110 / 400)
  })

  it.each([
    { tokens: { inputTokens: 100, cacheReadInputTokens: 0 }, expected: 0 },
    { tokens: { inputTokens: 0, cacheReadInputTokens: 0 }, expected: undefined },
    { tokens: { inputTokens: 100, cacheReadInputTokens: 120 }, expected: undefined },
  ])('does not invent a nonfinite or out-of-range rate from $tokens', ({ tokens, expected }) => {
    expect(summarizeUsageRecords([usageRecord({ tokens })]).cacheHitRate).toBe(expected)
  })
})

describe('usage pricing', () => {
  const directOpenAiPrice: UsagePricingEntry = {
    id: 'openai:gpt-5',
    providerType: 'openai',
    modelPattern: 'gpt-5*',
    displayName: 'GPT-5',
    version: 'test',
    effectiveFrom: 0,
    source: 'built-in',
    rates: {
      inputNanodollarsPerMillionTokens: 1_000_000_000,
      outputNanodollarsPerMillionTokens: 2_000_000_000,
      cacheReadNanodollarsPerMillionTokens: 100_000_000,
      cacheCreationNanodollarsPerMillionTokens: 1_250_000_000,
      reasoningNanodollarsPerMillionTokens: 3_000_000_000,
      reasoningBilling: 'separate',
    },
  }

  it.each<[string, UsageTokenCounts]>([
    ['input and output only', { inputTokens: 0, outputTokens: 0 }],
    ['all token counts', {
      inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0,
    }],
  ])('prices complete explicit zero usage with %s', (_label, tokens) => {
    expect(calculateUsageCost(tokens, directOpenAiPrice)).toEqual({
      totalCostNanodollars: 0,
      provenance: 'price-table-estimate',
      pricing: {
        entryId: directOpenAiPrice.id, version: directOpenAiPrice.version,
        source: directOpenAiPrice.source, rates: directOpenAiPrice.rates,
      },
    })
  })

  it.each<[string, UsageTokenCounts]>([
    ['absent usage', {}],
    ['input-only zero', { inputTokens: 0 }],
    ['output-only zero', { outputTokens: 0 }],
    ['total-only zero', { totalTokens: 0 }],
    ['nonfinite input', { inputTokens: Number.NaN, outputTokens: 0 }],
    ['negative output', { inputTokens: 0, outputTokens: -1 }],
    ['fractional input', { inputTokens: 0.5, outputTokens: 0 }],
    ['unsafe output', { inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER + 1 }],
    ['contradictory total', { inputTokens: 0, outputTokens: 0, totalTokens: 1 }],
    ['invalid cache read', { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: Number.NaN }],
    ['invalid cache creation', { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: -1 }],
    ['invalid compatibility cache', { inputTokens: 0, outputTokens: 0, cachedInputTokens: Number.POSITIVE_INFINITY }],
    ['invalid reasoning', { inputTokens: 0, outputTokens: 0, reasoningTokens: 0.5 }],
  ])('keeps %s from becoming a priced zero', (_label, tokens) => {
    expect(calculateUsageCost(tokens, directOpenAiPrice)).toEqual({ provenance: 'unavailable' })
  })

  it('requires valid pricing even for complete explicit zero usage', () => {
    const tokens = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    expect(calculateUsageCost(tokens, undefined)).toEqual({ provenance: 'unavailable' })
    const invalidPricing = {
      ...directOpenAiPrice,
      rates: { ...directOpenAiPrice.rates, inputNanodollarsPerMillionTokens: Number.NaN },
    }
    expect(calculateUsageCost(tokens, invalidPricing)).toEqual({ provenance: 'unavailable' })
  })

  it('does not apply direct-provider pricing to an aggregator with the same model id', () => {
    expect(resolveUsagePricingEntry(
      [directOpenAiPrice],
      'provider-instance',
      'gpt-5.2',
      1,
      'openai-compatible',
    )).toBeUndefined()
    expect(resolveUsagePricingEntry(
      [directOpenAiPrice],
      'provider-instance',
      'gpt-5.2',
      1,
      'openai',
    )?.id).toBe(directOpenAiPrice.id)
  })

  it.each<[string, string, boolean]>([
    ['gpt-5.2', 'gpt-5.2', true],
    ['gpt-5.2', 'gpt-5x2', false],
    ['gpt-[5]+(mini)?*', 'gpt-[5]+(mini)?-preview', true],
    ['gpt-[5]+(mini)?*', 'gpt-55mini-preview', false],
    ['gpt-*', 'gpt-5-mini', true],
    ['*-mini', 'gpt-5-mini', true],
    ['gpt-*-mini', 'gpt-5-mini', true],
    ['gpt-**mini***', 'gpt-mini', true],
    ['*gpt*mini*', 'gpt-5-mini-preview', true],
    ['gpt-*-mini', 'gpt-5-mini-extra', false],
    ['gpt-*mini', 'other-mini', false],
    ['gpt-*mini', 'provider/GPT-5-mini-2025-08-07:latest', true],
    ['gpt-*🧠', 'gpt-mini🧠', true],
    ['gpt-*', 'gpt-\nmini', false],
    ['gpt-*\nmini', 'gpt-\nmini', true],
  ])('matches pricing pattern %s against %s as %s', (modelPattern, model, matches) => {
    const entry = { ...directOpenAiPrice, modelPattern }
    expect(resolveUsagePricingEntry([entry], 'direct', model, 1, 'openai'))
      .toBe(matches ? entry : undefined)
  })

  it('resolves long repeated-wildcard pricing patterns without backtracking', () => {
    const entry = { ...directOpenAiPrice, modelPattern: `gpt-${'*a'.repeat(80)}z` }
    const model = `gpt-${'a'.repeat(200)}`

    expect(resolveUsagePricingEntry([entry], 'direct', model, 1, 'openai')).toBeUndefined()
    expect(resolveUsagePricingEntry([entry], 'direct', `${model}z`, 1, 'openai')).toBe(entry)
  })

  it('prices uncached, cached, cache-write, and separately billed reasoning tokens once', () => {
    expect(calculateUsageCost({
      inputTokens: 1_000,
      outputTokens: 500,
      cacheReadInputTokens: 400,
      cacheCreationInputTokens: 100,
      reasoningTokens: 200,
    }, directOpenAiPrice)).toMatchObject({
      totalCostNanodollars: 1_865_000,
      provenance: 'price-table-estimate',
    })
  })

  it('charges reasoning tokens that a provider reports outside outputTokens', () => {
    const additionalReasoningPrice: UsagePricingEntry = {
      ...directOpenAiPrice,
      id: 'google:reasoning-output',
      rates: {
        ...directOpenAiPrice.rates,
        reasoningBilling: 'additional-to-output',
      },
    }
    expect(calculateUsageCost({
      inputTokens: 1_000,
      outputTokens: 500,
      reasoningTokens: 200,
    }, additionalReasoningPrice)).toMatchObject({
      totalCostNanodollars: 2_600_000,
      provenance: 'price-table-estimate',
    })
  })
})

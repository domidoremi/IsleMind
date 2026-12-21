import { loadContextCapacity } from './contextCapacityRuntime'
import { ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA } from '@/modules/assistant-runtime'
import type { AssistantContextPlanReceipt } from '@/modules/assistant-runtime'
import type { UsageRecord } from '@/modules/diagnostics'

const mockReadReceipt = jest.fn()
const mockReadUsage = jest.fn()
jest.mock('@/modules/assistant-runtime', () => ({
  ...jest.requireActual('@/modules/assistant-runtime'),
  createSqliteAssistantRunPersistence: () => ({ getLatestContextReceipt: (...args: unknown[]) => mockReadReceipt(...args) }),
}))
jest.mock('@/platform/storage', () => ({ createExpoSqliteDatabaseProvider: () => ({}) }))
jest.mock('./usageStatisticsRuntime', () => ({
  loadAssistantRunUsageAttempts: (...args: unknown[]) => mockReadUsage(...args),
}))

const receipt: AssistantContextPlanReceipt = {
  schema: ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA, providerId: 'connection', model: 'model',
  budget: { modelContextWindow: 4096, requestBudgetTokens: 2000, contextPromptTokens: 0, estimatedInputTokens: 200, fixedTokens: 100, messageTokens: 200, includedFragmentTokens: 300, originalFragmentTokens: 300, totalTokenCap: 2100, activeContextTokens: 300, tokensUntilCompaction: 1700 },
  compression: { triggered: false, strategy: 'none', triggerReason: 'disabled_or_unneeded', sourceMessageCount: 0, keptMessageCount: 0, sourceTokens: 0, compressedTokens: 0, estimatedSavedTokens: 0, compressionRatio: 0, summaryTokens: 0, summarySectionCount: 0 },
  sourceManifest: [], failureCodes: [],
}
const usage: UsageRecord = {
  schema: 'islemind.usage-record.v1', id: 'attempt', providerId: 'connection', providerName: 'Connection',
  requestedModel: 'model', upstreamModel: 'model', runId: 'run', conversationId: 'chat',
  occurredAt: 100, completedAt: 200, operationSource: 'chat', dataSource: 'live-provider',
  measurementSource: 'provider', status: 'success', durationMs: 100, attempt: 0, attemptReason: 'initial',
  tokens: { inputTokens: 321, outputTokens: 50 }, costProvenance: 'unavailable',
}
beforeEach(() => {
  mockReadReceipt.mockReset().mockResolvedValue({ runId: 'run', capturedAt: 100, receipt })
  mockReadUsage.mockReset().mockResolvedValue({ records: [usage], truncated: false })
})

it('keeps provider-reported input separate from the local plan estimate', async () => {
  const { signal } = new AbortController()
  const result = await loadContextCapacity('chat', signal)
  expect(mockReadReceipt).toHaveBeenCalledWith('chat', signal)
  expect(result.kind).toBe('ready')
  if (result.kind !== 'ready') throw new Error('Expected a plan')
  expect(result.view.usedTokens).toBe(300)
  expect(result.reportedInput).toEqual({ attemptId: 'attempt', tokens: 321, recordedAt: 200 })
  expect(mockReadUsage).toHaveBeenCalledWith('run', 'connection', signal)
})

it('does not read usage for an abandoned receipt even if storage ignores abort', async () => {
  const controller = new AbortController()
  const reason = new Error('closed')
  const loading = loadContextCapacity('chat', controller.signal)
  controller.abort(reason)
  await expect(loading).rejects.toBe(reason)
  expect(mockReadUsage).not.toHaveBeenCalled()
  await expect(loadContextCapacity('chat', controller.signal)).rejects.toBe(reason)
  expect(mockReadReceipt).toHaveBeenCalledTimes(1)
})

it('preserves cancellation instead of treating it as unavailable optional usage', async () => {
  const controller = new AbortController()
  const reason = new Error('switched conversation')
  mockReadUsage.mockImplementationOnce(async () => {
    controller.abort(reason)
    throw new Error('usage interrupted')
  })
  await expect(loadContextCapacity('chat', controller.signal)).rejects.toBe(reason)
})

it.each([
  { runId: 'other-run' }, { conversationId: 'other-chat' }, { providerId: 'other-connection' },
  { upstreamModel: 'other-model' }, { operationSource: 'tool-continuation' }, { status: 'failed' }, { occurredAt: 99 },
  { measurementSource: 'estimated' }, { dataSource: 'legacy-message' }, { tokens: {} },
  { tokens: { inputTokens: NaN } }, { tokens: { inputTokens: -1 } },
] as Partial<UsageRecord>[])('leaves missing or mismatched counters unknown: %j', async override => {
  mockReadUsage.mockResolvedValue({ records: [{ ...usage, ...override }], truncated: false })
  const result = await loadContextCapacity('chat')
  expect(result.kind).toBe('ready')
  if (result.kind !== 'ready') throw new Error('Expected a plan')
  expect(result.reportedInput).toBeUndefined()
})

it('accepts an explicit zero, but does not choose one of several matching attempts', async () => {
  mockReadUsage.mockResolvedValue({ records: [{ ...usage, tokens: { inputTokens: 0 } }], truncated: false })
  expect(await loadContextCapacity('chat')).toMatchObject({ reportedInput: { tokens: 0 } })
  mockReadUsage.mockResolvedValue({ records: [usage, { ...usage, id: 'ambiguous' }], truncated: false })
  const result = await loadContextCapacity('chat')
  if (result.kind !== 'ready') throw new Error('Expected a plan')
  expect(result.reportedInput).toBeUndefined()
})

it.each(['rectification', 'retry', 'fallback'] as const)('does not attach a later %s counter to the first request snapshot', async attemptReason => {
  mockReadUsage.mockResolvedValue({ truncated: false, records: [
    { ...usage, status: 'failed', tokens: {}, measurementSource: 'unavailable' },
    { ...usage, id: 'after-first', occurredAt: 201, completedAt: 250, attempt: 1, attemptReason,
      tokens: { inputTokens: 48 } },
  ] })
  const result = await loadContextCapacity('chat')
  expect(result).toMatchObject({ kind: 'ready', view: { usedTokens: 300 } })
  expect(result).not.toHaveProperty('reportedInput')
})

it('does not choose a later initial counter when a resumed run recorded another first attempt', async () => {
  mockReadUsage.mockResolvedValue({ truncated: false, records: [
    { ...usage, status: 'failed', tokens: {}, measurementSource: 'unavailable' },
    { ...usage, id: 'after-resume', occurredAt: 201, completedAt: 250, tokens: { inputTokens: 48 } },
  ] })
  expect(await loadContextCapacity('chat')).not.toHaveProperty('reportedInput')
})

it('keeps the initial Chat counter when the same run separately recorded a model summary', async () => {
  mockReadUsage.mockResolvedValue({ truncated: false, records: [
    { ...usage, id: 'summary', operationSource: 'context', occurredAt: 50, completedAt: 100, tokens: { inputTokens: 79 } },
    usage,
  ] })
  expect(await loadContextCapacity('chat')).toMatchObject({ reportedInput: { attemptId: usage.id, tokens: 321 } })
})

it('keeps the plan visible when optional usage storage fails', async () => {
  mockReadUsage.mockRejectedValue(new Error('unavailable'))
  expect(await loadContextCapacity('chat')).toMatchObject({ kind: 'ready', view: { model: 'model' } })
})

it('does not choose a counter from a truncated run ledger', async () => {
  mockReadUsage.mockResolvedValue({ records: [usage], truncated: true })
  const result = await loadContextCapacity('chat')
  if (result.kind !== 'ready') throw new Error('Expected a plan')
  expect(result.reportedInput).toBeUndefined()
})

it('skips storage for empty identity and usage reads for missing or unreadable receipts', async () => {
  expect(await loadContextCapacity('')).toEqual({ kind: 'empty' })
  expect(mockReadReceipt).not.toHaveBeenCalled()
  mockReadReceipt.mockResolvedValue(undefined)
  expect(await loadContextCapacity('chat')).toEqual({ kind: 'empty' })
  expect(mockReadUsage).not.toHaveBeenCalled()
  mockReadReceipt.mockRejectedValue(new Error('receipt failed'))
  expect(await loadContextCapacity('chat')).toEqual({ kind: 'unreadable' })
})

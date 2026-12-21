import type { Conversation, Message } from '@/types/chatContracts'

let mockConversations: Conversation[] = []
const mockImport = jest.fn(async () => undefined)
const mockRecord = jest.fn(async () => true)
const mockDetail = jest.fn(async () => undefined)
const mockRunAttempts = jest.fn(async () => ({ records: [], truncated: false }))
const mockSnapshot = jest.fn(async () => ({ records: { records: [] } }))
const mockLoadConversations = jest.fn(async () => mockConversations)
const mockLoadConversationTitles = jest.fn(async (_ids: readonly string[]) => new Map([['older', 'Older chat']]))
jest.mock('@/modules/diagnostics', () => ({ ...jest.requireActual('@/modules/diagnostics'),
  createSqliteUsageRecordRepository: () => ({ reconcileLegacyImport: async () => false, importOnce: mockImport }),
  createSqliteUsagePortableSnapshotRepository: () => ({}),
  createUsageStatisticsService: () => ({
    record: mockRecord, detail: mockDetail, runAttempts: mockRunAttempts, snapshot: mockSnapshot, runRetention: async () => undefined,
  }),
}))
jest.mock('@/platform/storage', () => ({ createExpoSqliteDatabaseProvider: () => ({}) }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {
  loadReplacementSnapshot: () => mockLoadConversations(),
  loadConversationTitles: (ids: readonly string[]) => mockLoadConversationTitles(ids),
} }))
jest.mock('./responseUsageReceipts', () => ({ responseUsageReceipts: { record: jest.fn() } }))

beforeEach(() => { jest.resetModules(); jest.clearAllMocks(); mockConversations = [] })

it.each(['context', 'detail'])('stops a cancelled %s lookup without interrupting the pending usage write', async kind => {
  const runtime = await import('./usageStatisticsRuntime')
  const held = Promise.withResolvers<boolean>()
  mockRecord.mockReturnValueOnce(held.promise)
  const writing = runtime.recordProviderUsageAttempt({ provider: { id: 'p', name: 'P', type: 'openai' }, upstreamModel: 'model',
    operationSource: 'chat', status: 'failed', startedAt: 10, completedAt: 30, attempt: 0, attemptReason: 'initial' })
  const controller = new AbortController()
  const reason = new Error('chat closed')
  const reference = { kind: 'attempt', id: 'one' } as const
  const lookup = (signal: AbortSignal) => kind === 'context'
    ? runtime.loadAssistantRunUsageAttempts('r', 'p', signal)
    : runtime.loadUsageExecutionDetail(reference, signal)
  const read = lookup(controller.signal).catch(error => error)
  try {
    // Let the shared legacy import finish so only the admitted write is holding this read.
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockRunAttempts).not.toHaveBeenCalled()
    expect(mockDetail).not.toHaveBeenCalled()
    controller.abort(reason)
    expect(await Promise.race([read, new Promise<void>(resolve => setImmediate(resolve))])).toBe(reason)
  } finally {
    held.resolve(true)
    await writing
    await read
  }
  expect(mockRunAttempts).not.toHaveBeenCalled()
  expect(mockDetail).not.toHaveBeenCalled()
  const { signal } = new AbortController()
  await lookup(signal)
  if (kind === 'context') expect(mockRunAttempts).toHaveBeenCalledWith('r', 'p', signal)
  else expect(mockDetail).toHaveBeenCalledWith(reference, signal)
})

it('does not start legacy import when the detail page closed before its module loaded', async () => {
  const runtime = await import('./usageStatisticsRuntime')
  const reason = new Error('already closed')
  const controller = new AbortController()
  controller.abort(reason)
  await expect(runtime.loadUsageExecutionDetail({ kind: 'attempt', id: 'a' }, controller.signal)).rejects.toBe(reason)
  expect(mockLoadConversations).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockDetail).not.toHaveBeenCalled()
})

it('releases a closed detail page without interrupting another reader of the same import', async () => {
  const runtime = await import('./usageStatisticsRuntime')
  const held = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<void>()
  mockImport.mockImplementationOnce(() => { started.resolve(); return held.promise })
  const controller = new AbortController()
  const reason = new Error('detail closed')
  const active = new AbortController()
  const next = { kind: 'response', id: 'next' } as const
  const abandoned = runtime.loadUsageExecutionDetail({ kind: 'request', id: 'old' }, controller.signal).catch(error => error)
  const keep = runtime.loadUsageExecutionDetail(next, active.signal)
  try {
    await started.promise
    controller.abort(reason)
    expect(await Promise.race([abandoned, new Promise<void>(resolve => setImmediate(resolve))])).toBe(reason)
    expect(mockDetail).not.toHaveBeenCalled()
  } finally {
    held.resolve(undefined)
    await Promise.all([abandoned, keep])
  }
  expect(mockImport).toHaveBeenCalledTimes(1)
  expect(mockDetail.mock.calls).toEqual([[next, active.signal]])
})

it('looks up usage titles by exact IDs without running legacy accounting or loading messages', async () => {
  const runtime = await import('./usageStatisticsRuntime')
  expect(await runtime.loadUsageConversationTitles(['older', 'missing'])).toEqual(new Map([['older', 'Older chat']]))
  expect(mockLoadConversationTitles).toHaveBeenCalledWith(['older', 'missing'])
  expect(mockLoadConversations).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockSnapshot).not.toHaveBeenCalled()
})

it('imports genuine legacy usage while excluding modern unsent, stopped and measured responses after reload', async () => {
  const base: Message = { id: 'legacy', role: 'assistant', content: 'answer', status: 'done', timestamp: 10, durationMs: 20,
    usage: { source: 'provider', inputTokens: 10, outputTokens: 4 } }
  const messages: Message[] = [base,
    { ...base, id: 'legacy-failed', status: 'error', usage: undefined },
    { ...base, id: 'modern-admission', status: 'error', content: 'No available model', usage: undefined, usageAccounting: 'provider-attempts' },
    { ...base, id: 'modern-cancelled', status: 'cancelled', content: '', usage: undefined, usageAccounting: 'provider-attempts' },
    { ...base, id: 'modern-measured', usageAccounting: 'provider-attempts' },
    { ...base, id: 'linked', usageExecution: { schema: 'islemind.message-usage-reference.v1', responseExecutionId: 'r', requestIds: ['q'] } },
  ]
  mockConversations = JSON.parse(JSON.stringify([{ id: 'conversation', messages }]))
  const runtime = await import('./usageStatisticsRuntime')
  await runtime.loadUsageStatistics()
  expect(mockImport).toHaveBeenCalledTimes(1)
  const [migration, records] = mockImport.mock.calls[0] as unknown as [string, Array<{ id: string; measurementSource: string }>]
  expect(migration).toBe('legacy-conversation-messages:v1')
  expect(records.map(r => r.id)).toEqual(['legacy-message:conversation:legacy', 'legacy-message:conversation:legacy-failed'])
  expect(records[0].measurementSource).toBe('provider')
  expect(records[1].measurementSource).toBe('unavailable')
  await runtime.loadUsageStatistics()
  expect(mockImport).toHaveBeenCalledTimes(1)
})

it.each(['failed', 'cancelled'] as const)('keeps an actual %s transport attempt without manufacturing token usage', async status => {
  const runtime = await import('./usageStatisticsRuntime')
  await runtime.recordProviderUsageAttempt({ provider: { id: 'p', name: 'P', type: 'openai' }, upstreamModel: 'model',
    operationSource: 'chat', status, startedAt: 10, completedAt: 30, attempt: 0, attemptReason: 'initial' })
  expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ status, dataSource: 'live-provider',
    measurementSource: 'unavailable', tokens: {}, durationMs: 20 }), expect.anything())
})

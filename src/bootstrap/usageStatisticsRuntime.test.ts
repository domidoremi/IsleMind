import type { Conversation, Message } from '@/types/chatContracts'

let mockConversations: Conversation[] = []
const mockImport = jest.fn(async () => undefined)
const mockRecord = jest.fn(async () => true)
const mockRunAttempts = jest.fn(async () => ({ records: [], truncated: false }))
const mockSnapshot = jest.fn(async () => ({ records: { records: [] } }))
const mockLoadConversations = jest.fn(async () => mockConversations)
const mockLoadConversationTitles = jest.fn(async (_ids: readonly string[]) => new Map([['older', 'Older chat']]))
jest.mock('@/modules/diagnostics', () => ({ ...jest.requireActual('@/modules/diagnostics'),
  createSqliteUsageRecordRepository: () => ({ reconcileLegacyImport: async () => false, importOnce: mockImport }),
  createSqliteUsagePortableSnapshotRepository: () => ({}),
  createUsageStatisticsService: () => ({ record: mockRecord, runAttempts: mockRunAttempts, snapshot: mockSnapshot, runRetention: async () => undefined }),
}))
jest.mock('@/platform/storage', () => ({ createExpoSqliteDatabaseProvider: () => ({}) }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {
  loadReplacementSnapshot: () => mockLoadConversations(),
  loadConversationTitles: (ids: readonly string[]) => mockLoadConversationTitles(ids),
} }))
jest.mock('./responseUsageReceipts', () => ({ responseUsageReceipts: { record: jest.fn() } }))

beforeEach(() => { jest.resetModules(); jest.clearAllMocks(); mockConversations = [] })

it('stops a cancelled context lookup without interrupting the pending usage write', async () => {
  const runtime = await import('./usageStatisticsRuntime')
  const held = Promise.withResolvers<boolean>()
  mockRecord.mockReturnValueOnce(held.promise)
  const writing = runtime.recordProviderUsageAttempt({ provider: { id: 'p', name: 'P', type: 'openai' }, upstreamModel: 'model',
    operationSource: 'chat', status: 'failed', startedAt: 10, completedAt: 30, attempt: 0, attemptReason: 'initial' })
  const controller = new AbortController()
  const reason = new Error('chat closed')
  const read = runtime.loadAssistantRunUsageAttempts('r', 'p', controller.signal).catch(error => error)
  controller.abort(reason)
  try {
    expect(await Promise.race([read, new Promise<void>(resolve => setImmediate(resolve))])).toBe(reason)
  } finally {
    held.resolve(true)
    await writing
    await read
  }
  expect(mockRunAttempts).not.toHaveBeenCalled()
  const { signal } = new AbortController()
  await runtime.loadAssistantRunUsageAttempts('r', 'p', signal)
  expect(mockRunAttempts).toHaveBeenCalledWith('r', 'p', signal)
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

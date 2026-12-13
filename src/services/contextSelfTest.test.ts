import { runContextSelfTest } from './contextSelfTest'
import { BuiltInCapabilityPolicyError, SEARCH_DIAGNOSTIC_QUERY } from '@/modules/integrations'
import type { Settings } from '@/types/settingsContracts'
import type { KnowledgeDocumentImportOptions } from '@/bootstrap/knowledgeDocumentImportRuntime'
import {
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, KNOWLEDGE_MEMORY_RECORD_SCHEMA,
  KnowledgeRepositoryConflictError, type KnowledgeDocumentRecord, type KnowledgeMemoryRecord, type KnowledgeMemoryWrite,
} from '@/modules/knowledge/contracts'

// All persistence, retrieval, import and remote ports are isolated mocks.
const mockImport = jest.fn(), mockFts = jest.fn(), mockHybrid = jest.fn(), mockAgentic = jest.fn()
const mockExtract = jest.fn(), mockContext = jest.fn(), mockWeb = jest.fn(), mockJobs = jest.fn()
const mockSaveMemory = jest.fn(), mockSearchMemory = jest.fn()
const mockDeleteDocument = jest.fn(), mockDeleteMemory = jest.fn()
const mockListDocuments = jest.fn(), mockListMemories = jest.fn()
let mockDocuments: KnowledgeDocumentRecord[] = [], mockMemories: KnowledgeMemoryRecord[] = []
jest.mock('@/bootstrap/knowledgeDocumentImportRuntime', () => ({ importKnowledgePlainText: (...args: unknown[]) => mockImport(...args) }))
jest.mock('@/bootstrap/knowledgeRepository', () => ({
  deleteKnowledgeDocumentRecords: (...args: unknown[]) => mockDeleteDocument(...args),
  knowledgeHybridIndex: { listEmbeddingJobs: (...args: unknown[]) => mockJobs(...args) },
  knowledgeRepository: {
    listDocuments: (...args: unknown[]) => mockListDocuments(...args),
    listMemories: (...args: unknown[]) => mockListMemories(...args),
    saveMemory: (...args: unknown[]) => mockSaveMemory(...args),
    searchMemories: (...args: unknown[]) => mockSearchMemory(...args),
    deleteMemory: (...args: unknown[]) => mockDeleteMemory(...args),
  },
}))
jest.mock('@/bootstrap/knowledgeRetrievalRuntime', () => ({
  searchKnowledgeFts: (...args: unknown[]) => mockFts(...args),
  searchKnowledgeWithFallback: (...args: unknown[]) => mockHybrid(...args),
  searchAgenticKnowledgeWithScope: (...args: unknown[]) => mockAgentic(...args),
}))
jest.mock('@/bootstrap/knowledgeMemoryExtraction', () => ({ extractConversationMemories: (...args: unknown[]) => mockExtract(...args) }))
jest.mock('@/bootstrap/knowledgeContextRuntime', () => ({ retrieveConversationKnowledgeContext: (...args: unknown[]) => mockContext(...args) }))
jest.mock('@/bootstrap/webSearchProviderRuntime', () => ({
  searchExternalWeb: (...args: unknown[]) => mockWeb(...args),
}))
jest.mock('@/bootstrap/ragEvaluationRepository', () => ({ ragEvaluationRepository: {} }))
jest.mock('@/bootstrap/providerModelAccess', () => ({ getPolicyPreferredProviderModel: () => 'mock-model' }))
jest.mock('@/modules/knowledge', () => ({
  ...jest.requireActual('@/modules/knowledge/domain/knowledgeMutationGuard'),
  ...jest.requireActual('@/modules/knowledge/domain/knowledgeScope'),
  ...jest.requireActual('@/modules/knowledge/domain/knowledgeSelfTest'),
  KnowledgeHybridIndexCancelledError: jest.requireActual('@/modules/knowledge/adapters/sqliteKnowledgeHybridIndex').KnowledgeHybridIndexCancelledError,
}))

function input(controller = new AbortController()) {
  return {
    settings: { embeddingMode: 'local', memoryEnabled: false, knowledgeEnabled: false, searchProvider: 'off' } as Settings,
    primaryProvider: null, getTavilyApiKey: jest.fn(async (): Promise<string | null> => null),
    t: (key: string) => key, onStep: jest.fn(), signal: controller.signal,
  }
}
function document(title: string): KnowledgeDocumentRecord {
  return { schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'owned-document', title, mimeType: 'text/plain',
    size: 16, chunkCount: 1, status: 'ready', createdAt: 1, updatedAt: 1 }
}
function preparedDocument(title: string, options: KnowledgeDocumentImportOptions) {
  const record = { ...document(title), contentHash: 'owned-hash' }
  options.onDocumentPrepared?.({ id: record.id, contentHash: record.contentHash, createdAt: record.createdAt })
  return record
}
function memory(value: KnowledgeMemoryWrite): KnowledgeMemoryRecord {
  return { schema: KNOWLEDGE_MEMORY_RECORD_SCHEMA, id: 'owned-memory',
    scope: { kind: 'user', id: 'local-user' }, sensitivity: 'normal',
    sourceMessageIds: [], createdAt: 1, updatedAt: 1, ...value }
}
beforeEach(() => {
  jest.resetAllMocks()
  mockDocuments = []; mockMemories = []
  mockListDocuments.mockImplementation(async () => mockDocuments)
  mockListMemories.mockImplementation(async () => mockMemories)
  mockImport.mockImplementation(async (title, _text, _provider, options) => {
    mockDocuments = [preparedDocument(title, options)]
    return { ok: true, message: 'Mock import' }
  })
  mockSaveMemory.mockImplementation(async (value: KnowledgeMemoryWrite) => {
    const record = memory(value); mockMemories = [record]; return record
  })
  for (const method of [mockFts, mockHybrid, mockAgentic, mockExtract, mockSearchMemory, mockJobs]) method.mockResolvedValue([])
  mockWeb.mockResolvedValue({ ok: false, code: 'no_results', sources: [], message: 'search.noResults' })
  mockContext.mockResolvedValue({ sources: [] })
  mockDeleteDocument.mockImplementation(async () => { mockDocuments = [] })
  mockDeleteMemory.mockImplementation(async (id: string) => { mockMemories = mockMemories.filter(item => item.id !== id) })
})

it('rejects a pre-cancelled self-test before admitting any port', async () => {
  const controller = new AbortController(); controller.abort()
  await expect(runContextSelfTest(input(controller))).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockListDocuments).not.toHaveBeenCalled()
  expect(mockImport).not.toHaveBeenCalled()
})

it('stops after cancelled baseline reads even if both repository ports return successfully', async () => {
  const controller = new AbortController()
  mockListDocuments.mockImplementationOnce(async () => { controller.abort(); return [] })
  await expect(runContextSelfTest(input(controller))).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockImport).not.toHaveBeenCalled()
  expect(mockSaveMemory).not.toHaveBeenCalled()
})

it.each(['import', 'fts', 'hybrid', 'agentic', 'memory-search', 'extract', 'context', 'credentials', 'jobs'] as const)(
  'retires later self-test ports after cancelled %s settlement and still cleans owned artifacts',
  async stage => {
    const controller = new AbortController(), options = input(controller)
    options.settings.memoryEnabled = stage === 'extract' || stage === 'context'
    if (stage === 'credentials') options.settings = { ...options.settings, webSearchEnabled: true, searchProvider: 'tavily' }
    const ports: jest.Mock[] = [mockImport, mockFts, mockHybrid, mockAgentic, mockSearchMemory, mockExtract, mockContext, options.getTavilyApiKey, mockJobs]
    const selected = ports[['import', 'fts', 'hybrid', 'agentic', 'memory-search', 'extract', 'context', 'credentials', 'jobs'].indexOf(stage)]
    selected.mockImplementationOnce(async (...args: any[]) => {
      if (stage === 'import') mockDocuments = [preparedDocument(args[0], args[3])]
      controller.abort()
      if (stage === 'import') return { ok: true, message: 'Persisted before cancel' }
      if (stage === 'context') return { sources: [] }
      return stage === 'credentials' ? null : []
    })
    await expect(runContextSelfTest(options)).rejects.toMatchObject({ name: 'AbortError' })
    const later = ports.slice(ports.indexOf(selected) + 1)
    for (const port of later) expect(port).not.toHaveBeenCalled()
    expect(mockWeb).not.toHaveBeenCalled()
    expect(mockDocuments).toEqual([])
    expect(mockMemories).toEqual([])
    expect(options.onStep).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'contextPanel.selfTest.cleanup' }))
  },
)

it('cleans a manual memory acknowledged after cancellation without admitting retrieval', async () => {
  const controller = new AbortController(), options = input(controller)
  mockSaveMemory.mockImplementationOnce(async (value: KnowledgeMemoryWrite) => {
    const record = memory(value); mockMemories = [record]; controller.abort(); return record
  })
  await expect(runContextSelfTest(options)).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockSearchMemory).not.toHaveBeenCalled()
  expect(mockDeleteMemory).toHaveBeenCalledWith('owned-memory', expect.objectContaining({
    expectedMemory: expect.objectContaining({ id: 'owned-memory' }), signal: expect.any(AbortSignal),
  }))
})

it('captures settings and cancellation options before delayed import settlement', async () => {
  const options = input()
  let finish!: () => void
  mockImport.mockImplementationOnce((title, _text, _provider, options) => new Promise(resolve => {
    finish = () => { mockDocuments = [preparedDocument(title, options)]; resolve({ ok: true, message: 'Mock import' }) }
  }))
  const pending = runContextSelfTest(options)
  await Promise.resolve(); await Promise.resolve()
  options.settings.memoryEnabled = true
  options.settings.embeddingMode = 'provider'
  options.settings.searchProvider = 'tavily'
  finish()
  await pending
  expect(mockHybrid.mock.calls[0][0].embeddingMode).toBe('local')
  expect(mockExtract).not.toHaveBeenCalled()
  expect(mockWeb).not.toHaveBeenCalled()
})

it('passes one detached operation configuration through import, extraction, conversation retrieval and web admission', async () => {
  const options = input()
  options.settings = { ...options.settings, memoryEnabled: true, knowledgeEnabled: true, webSearchEnabled: true,
    searchProvider: 'tavily', localEmbeddingModelId: 'reviewed-local', proxyBaseUrl: 'https://reviewed.invalid' }
  options.getTavilyApiKey.mockResolvedValue('synthetic-reviewed-key')
  let finish!: () => void
  mockImport.mockImplementationOnce((title, _text, _provider, options) => new Promise(resolve => {
    finish = () => { mockDocuments = [preparedDocument(title, options)]; resolve({ ok: true, message: 'Mock import' }) }
  }))
  const pending = runContextSelfTest(options)
  await Promise.resolve(); await Promise.resolve()
  options.settings.memoryEnabled = false; options.settings.knowledgeEnabled = false
  options.settings.searchProvider = 'off'; options.settings.localEmbeddingModelId = 'changed-live'
  finish()
  await pending
  const reviewed = expect.objectContaining({ memoryEnabled: true, knowledgeEnabled: true,
    searchProvider: 'tavily', localEmbeddingModelId: 'reviewed-local' })
  expect(mockImport.mock.calls[0][3]).toMatchObject({ settings: reviewed, waitForProviderUpgrades: true, selfTest: true })
  expect(mockExtract.mock.calls[0][5]).toMatchObject({ settings: reviewed })
  expect(mockContext.mock.calls[0][3]).toMatchObject({ settings: reviewed, provider: null })
  expect(mockWeb.mock.calls[0][2]).toMatchObject({
    settings: reviewed, configuration: { provider: 'tavily', apiKey: 'synthetic-reviewed-key' },
  })
  expect(options.getTavilyApiKey).toHaveBeenCalledTimes(1)
})

it.each([
  [false, 'tavily', 'webSearchOff'],
  [true, 'native', 'nativeSearchSkip'],
] as const)('skips credentials and requests for enabled=%s and provider=%s', async (webSearchEnabled, searchProvider, detail) => {
  const options = input()
  options.settings = { ...options.settings, webSearchEnabled, searchProvider }
  const result = await runContextSelfTest(options)
  expect(options.getTavilyApiKey).not.toHaveBeenCalled()
  expect(mockWeb).not.toHaveBeenCalled()
  expect(result.steps).toContainEqual({ name: 'settings.webSearch', status: 'warn', detail: `contextPanel.selfTest.${detail}` })
})

it('can search with the selected service even when the Tavily store is unavailable', async () => {
  const options = input()
  options.settings = { ...options.settings, webSearchEnabled: true, searchProvider: 'islemind' }
  options.getTavilyApiKey.mockRejectedValueOnce(new Error('Unavailable'))
  mockWeb.mockResolvedValueOnce({ ok: true, sources: [{ title: 'First result' }] })
  const result = await runContextSelfTest(options)
  expect(options.getTavilyApiKey).not.toHaveBeenCalled()
  expect(mockWeb).toHaveBeenCalledWith(SEARCH_DIAGNOSTIC_QUERY, 3, { signal: options.signal, settings: options.settings })
  expect(result.steps).toContainEqual({ name: 'contextPanel.selfTest.webAdapter', status: 'ok', detail: 'contextPanel.selfTest.webHitFirst' })
})

it.each([
  ['google', 'search.failure.configuration_required'],
  ['bing', 'search.bingEndpointRequired'],
] as const)('reports missing %s configuration separately from successful empty searches', async (searchProvider, message) => {
  const options = input()
  options.settings = { ...options.settings, webSearchEnabled: true, searchProvider }
  mockWeb.mockResolvedValueOnce({ ok: false, code: 'missing_credentials', sources: [], message })
  const result = await runContextSelfTest(options)
  expect(result.steps).toContainEqual({ name: 'contextPanel.selfTest.webAdapter', status: 'warn', detail: message })
  expect(options.getTavilyApiKey).not.toHaveBeenCalled()
})

it('reports a successful empty search as a miss', async () => {
  const options = input()
  options.settings = { ...options.settings, webSearchEnabled: true, searchProvider: 'custom' }
  const result = await runContextSelfTest(options)
  expect(result.steps).toContainEqual({ name: 'contextPanel.selfTest.webAdapter', status: 'fail', detail: 'contextPanel.selfTest.webNoResults' })
})

it('retains a localized search failure without attributing it to Tavily or skipping later diagnostics', async () => {
  const options = input()
  options.settings = { ...options.settings, webSearchEnabled: true, searchProvider: 'custom' }
  mockWeb.mockRejectedValueOnce(new BuiltInCapabilityPolicyError('timed_out', 'search.failure.timed_out'))
  const result = await runContextSelfTest(options)
  expect(result.steps).toContainEqual({ name: 'contextPanel.selfTest.webAdapter', status: 'fail', detail: 'search.failure.timed_out' })
  expect(mockJobs).toHaveBeenCalledTimes(1)
  expect(mockDocuments).toEqual([])
  expect(mockMemories).toEqual([])
})

it.each(['missing', 'unavailable'] as const)('does not dispatch a search when the Tavily key is %s', async state => {
  const options = input()
  options.settings = { ...options.settings, webSearchEnabled: true, searchProvider: 'tavily' }
  if (state === 'missing') options.getTavilyApiKey.mockResolvedValueOnce('   ')
  else options.getTavilyApiKey.mockRejectedValueOnce(new Error('Internal storage detail'))
  const result = await runContextSelfTest(options)
  expect(result.steps).toContainEqual({
    name: 'contextPanel.selfTest.tavilySearch', status: state === 'missing' ? 'warn' : 'fail',
    detail: state === 'missing' ? 'contextPanel.selfTest.tavilyMissingKey' : 'contextPanel.selfTest.webFailed',
  })
  expect(mockWeb).not.toHaveBeenCalled()
  expect(mockJobs).toHaveBeenCalledTimes(1)
})

it.each([
  { statuses: ['error'], status: 'warn', running: 0, failed: 1 },
  { statuses: ['running'], status: 'warn', running: 1, failed: 0 },
  { statuses: ['done', 'running', 'error', 'error'], status: 'warn', running: 1, failed: 2 },
  { statuses: ['done', 'cancelled'], status: 'ok', running: 0, failed: 0 },
  { statuses: [], status: 'ok', running: 0, failed: 0 },
])('reports $status for recent embedding jobs $statuses', async ({ statuses, status, running, failed }) => {
  const t = jest.fn((key: string) => key)
  mockJobs.mockResolvedValueOnce(statuses.map(job => ({ status: job })))
  const result = await runContextSelfTest({ ...input(), t })
  expect(result.steps.find(step => step.name === 'contextPanel.selfTest.embeddingFallback')?.status).toBe(status)
  expect(t).toHaveBeenCalledWith('contextPanel.selfTest.embeddingJobs', { total: statuses.length, running, failed })
})

it('passes the self-test signal to the recent embedding job read', async () => {
  const options = input()
  await runContextSelfTest(options)
  expect(mockJobs).toHaveBeenCalledWith(20, { signal: options.signal })
})

it.each(['owned-document', 'other'] as const)('only counts knowledge hits from this import when the index returns %s', async documentId => {
  const options = input()
  options.settings.knowledgeEnabled = true
  const hit = () => ({ type: 'knowledge', documentId, content: mockDocuments[0].title })
  for (const port of [mockFts, mockHybrid, mockAgentic]) port.mockImplementationOnce(async () => [hit()])
  mockContext.mockImplementationOnce(async () => ({ sources: [hit()] }))
  const result = await runContextSelfTest(options)
  const scope = { ids: new Set(['owned-document']), terms: [] }
  expect(mockFts.mock.calls[0][2].knowledgeScope).toEqual(scope)
  expect(mockHybrid.mock.calls[0][0].knowledgeScope).toEqual(scope)
  expect(mockAgentic.mock.calls[0][0].knowledgeScope).toEqual(scope)
  expect(mockContext.mock.calls[0][0]).toMatchObject({
    knowledgeSources: ['owned-document'], resourceScopeOverride: { knowledge: 'selected' },
  })
  expect(mockContext.mock.calls[0][3].recordRagEvaluation).toBe(false)
  for (const name of ['knowledgeFts', 'knowledgeHybrid', 'knowledgeAgentic', 'chatContext']) {
    expect(result.steps.find(step => step.name === `contextPanel.selfTest.${name}`)?.status)
      .toBe(documentId === 'owned-document' ? 'ok' : 'fail')
  }
})

it('uses an empty document selection when the import cannot provide a document', async () => {
  const options = input()
  options.settings.knowledgeEnabled = true
  mockImport.mockResolvedValueOnce({ ok: false, message: 'No document' })
  await runContextSelfTest(options)
  const scope = { ids: new Set(), terms: [] }
  expect(mockFts.mock.calls[0][2].knowledgeScope).toEqual(scope)
  expect(mockHybrid.mock.calls[0][0].knowledgeScope).toEqual(scope)
  expect(mockAgentic.mock.calls[0][0].knowledgeScope).toEqual(scope)
  expect(mockContext.mock.calls[0][0]).toMatchObject({
    knowledgeSources: [], resourceScopeOverride: { knowledge: 'selected' },
  })
})

it('confines both memory checks and chat retrieval to the same temporary conversation', async () => {
  const options = input()
  options.settings.memoryEnabled = true
  mockExtract.mockImplementationOnce(async (conversationId, [message]) => {
    mockMemories.push(memory({ id: 'extracted', content: message.content, status: 'pending', sourceKind: 'deterministic',
      scope: { kind: 'conversation', id: conversationId }, conversationId, sourceMessageIds: [message.id] }))
    return [message.content]
  })
  mockSearchMemory.mockImplementation(async () => mockMemories)
  mockContext.mockImplementationOnce(async () => ({ sources: [{ ...mockMemories[0], type: 'memory' }] }))
  const result = await runContextSelfTest(options)
  const conversationId = mockContext.mock.calls[0][0].id
  const scope = { kind: 'conversation', id: conversationId }
  expect(mockSaveMemory.mock.calls[0][0]).toMatchObject({ scope, conversationId })
  expect(mockSearchMemory.mock.calls.map(([search]) => search.scopes)).toEqual([[scope], [scope]])
  expect(mockExtract.mock.calls[0][0]).toBe(conversationId)
  expect(mockExtract.mock.calls[0][5].conversationMemoryOnly).toBe(true)
  expect(mockContext.mock.calls[0][3].conversationMemoryOnly).toBe(true)
  for (const name of ['memoryWriteSearch', 'autoMemory', 'chatContext']) {
    expect(result.steps.find(step => step.name === `contextPanel.selfTest.${name}`)?.status).toBe('ok')
  }
})

it('guards cleanup document and memory snapshots rather than deleting a replacement record', async () => {
  const options = input()
  mockDeleteDocument.mockImplementationOnce(async (_id: string, operation: any) => {
    expect(operation.expectedDocument).toEqual(mockDocuments[0])
    mockDocuments = [{ ...mockDocuments[0], title: 'Unreviewed replacement' }]
    throw new KnowledgeRepositoryConflictError()
  })
  mockDeleteMemory.mockImplementationOnce(async (_id: string, operation: any) => {
    expect(operation.expectedMemory).toEqual(mockMemories[0])
    mockMemories = [{ ...mockMemories[0], content: 'Unreviewed replacement' }]
    throw new KnowledgeRepositoryConflictError()
  })
  const result = await runContextSelfTest(options)
  expect(result.steps.find(step => step.name === 'contextPanel.selfTest.cleanup')?.status).toBe('fail')
  expect(mockDocuments[0].title).toBe('Unreviewed replacement')
  expect(mockMemories[0].content).toBe('Unreviewed replacement')
})

it('never deletes an unrelated new memory merely because it contains a diagnostic marker', async () => {
  mockJobs.mockImplementationOnce(async () => {
    mockMemories.push({ ...mockMemories[0], id: 'unrelated', sourceKind: 'imported' })
    return []
  })
  await runContextSelfTest(input())
  expect(mockDeleteMemory).toHaveBeenCalledTimes(1)
  expect(mockDeleteMemory.mock.calls[0][0]).toBe('owned-memory')
})

it('waits for cleanup settlement after cancellation and surfaces a failed cleanup instead of silently resolving', async () => {
  const controller = new AbortController()
  mockFts.mockImplementationOnce(async () => { controller.abort(); return [] })
  let finish!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  mockDeleteDocument.mockImplementationOnce(() => {
    entered()
    return new Promise((_resolve, reject) => { finish = () => reject(new Error('Mock cleanup unavailable')) })
  })
  let settled = false
  const result = runContextSelfTest(input(controller)).then(() => { settled = true }, error => { settled = true; return error })
  await started
  expect(settled).toBe(false)
  finish()
  expect(await result).toMatchObject({ name: 'ContextSelfTestCleanupError' })
})

it('uses distinct diagnostic identities for consecutive self-tests within one clock tick', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(100)
  try {
    await runContextSelfTest(input()); await runContextSelfTest(input())
    expect(mockImport.mock.calls[0][0]).not.toBe(mockImport.mock.calls[1][0])
  } finally { now.mockRestore() }
})

it('does not admit later ports when a progress observer cancels immediately after an acknowledged import', async () => {
  const controller = new AbortController(), options = input(controller)
  options.onStep.mockImplementationOnce(() => { controller.abort() })
  await expect(runContextSelfTest(options)).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockFts).not.toHaveBeenCalled()
  expect(mockDocuments).toEqual([])
})

it('preserves both an operation failure and cleanup failure without treating cleanup as successful', async () => {
  const failure = new Error('Mock retrieval unavailable'), cleanup = new Error('Mock cleanup unavailable')
  mockFts.mockRejectedValueOnce(failure)
  mockDeleteDocument.mockRejectedValueOnce(cleanup)
  await expect(runContextSelfTest(input())).rejects.toMatchObject({
    name: 'ContextSelfTestCleanupError', originalError: failure, cleanupFailures: [cleanup],
  })
})

it.each(['documents', 'memories'] as const)('cleans accessible artifacts when listing %s fails during cleanup', async kind => {
  mockJobs.mockImplementationOnce(async () => {
    const list = kind === 'documents' ? mockListDocuments : mockListMemories
    list.mockRejectedValueOnce(new Error('Mock list unavailable'))
    return []
  })
  const result = await runContextSelfTest(input())
  expect(result.steps.find(step => step.name === 'contextPanel.selfTest.cleanup')?.status).toBe('fail')
  expect(mockDeleteDocument.mock.calls.map(([id]) => id)).toEqual(kind === 'documents' ? [] : ['owned-document'])
  expect(mockDeleteMemory.mock.calls.map(([id]) => id)).toEqual(kind === 'memories' ? [] : ['owned-memory'])
})

it('retains both cleanup read errors alongside the original failure', async () => {
  const failure = new Error('Mock jobs unavailable')
  const documents = new Error('Mock documents unavailable'), memories = new Error('Mock memories unavailable')
  mockJobs.mockImplementationOnce(async () => {
    mockListDocuments.mockRejectedValueOnce(documents)
    mockListMemories.mockRejectedValueOnce(memories)
    throw failure
  })
  await expect(runContextSelfTest(input())).rejects.toMatchObject({
    name: 'ContextSelfTestCleanupError', originalError: failure, cleanupFailures: [documents, memories],
  })
  expect(mockDeleteDocument).not.toHaveBeenCalled()
  expect(mockDeleteMemory).not.toHaveBeenCalled()
})

it('cleans a partly persisted import failure and preserves the original failure', async () => {
  const failure = new Error('Mock index unavailable')
  mockImport.mockImplementationOnce(async (title, _text, _provider, options) => {
    mockDocuments = [preparedDocument(title, options)]
    throw failure
  })
  await expect(runContextSelfTest(input())).rejects.toBe(failure)
  expect(mockDocuments).toEqual([])
  expect(mockFts).not.toHaveBeenCalled()
})

it.each(['success', 'index failure'] as const)('retains a same-title document from another import after %s', async outcome => {
  const failure = new Error('Mock index unavailable')
  mockImport.mockImplementationOnce(async (title, _text, _provider, options) => {
    const owned = preparedDocument(title, options)
    mockDocuments = [owned, { ...owned, id: 'unrelated' }]
    if (outcome === 'index failure') throw failure
    return { ok: true, message: 'Mock import' }
  })
  mockDeleteDocument.mockImplementation(async (id: string) => { mockDocuments = mockDocuments.filter(item => item.id !== id) })
  const pending = runContextSelfTest(input())
  if (outcome === 'index failure') await expect(pending).rejects.toBe(failure)
  else await pending
  expect(mockDeleteDocument.mock.calls.map(([id]) => id)).toEqual(['owned-document'])
  expect(mockDocuments.map(item => item.id)).toEqual(['unrelated'])
})

it.each([{ contentHash: 'replacement' }, { createdAt: 2 }])('keeps a same-title replacement already present at cleanup with %j', async changes => {
  mockJobs.mockImplementationOnce(async () => {
    mockDocuments = [{ ...mockDocuments[0], ...changes }]
    return []
  })
  await runContextSelfTest(input())
  expect(mockDeleteDocument).not.toHaveBeenCalled()
  expect(mockDocuments[0]).toMatchObject(changes)
})

it('leaves a same-title document alone when import failed before preparing a write', async () => {
  const failure = new Error('Mock repository unavailable')
  mockImport.mockImplementationOnce(async (title: string) => {
    mockDocuments = [document(title)]
    throw failure
  })
  await expect(runContextSelfTest(input())).rejects.toBe(failure)
  expect(mockDeleteDocument).not.toHaveBeenCalled()
})

it('retains existing records and unrelated new documents throughout scoped self-test cleanup', async () => {
  const retained = document('User library')
  retained.id = 'existing'
  mockDocuments = [retained]
  mockImport.mockImplementationOnce(async (title, _text, _provider, options) => {
    mockDocuments = [retained, preparedDocument(title, options), { ...retained, id: 'unseen', title: 'Unseen import' }]
    return { ok: true, message: 'Mock import' }
  })
  mockDeleteDocument.mockImplementation(async (id: string) => { mockDocuments = mockDocuments.filter(item => item.id !== id) })
  await runContextSelfTest(input())
  expect(mockDocuments.map(item => item.id)).toEqual(['existing', 'unseen'])
  expect(mockDeleteDocument).toHaveBeenCalledTimes(1)
})

it('does not proceed to job diagnostics when a web adapter returns after cancellation', async () => {
  const controller = new AbortController(), options = input(controller)
  options.settings.webSearchEnabled = true
  options.settings.searchProvider = 'tavily'
  options.getTavilyApiKey.mockResolvedValue('fixture-only')
  mockWeb.mockImplementationOnce(async () => { controller.abort(); return { ok: false, code: 'no_results', sources: [] } })
  await expect(runContextSelfTest(options)).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockJobs).not.toHaveBeenCalled()
  expect(mockDocuments).toEqual([])
  expect(mockMemories).toEqual([])
})

it('retains the original cancellation signal when a caller replaces input during pending import', async () => {
  const controller = new AbortController(), options = input(controller)
  let finish!: () => void
  mockImport.mockImplementationOnce((title, _text, _provider, options) => new Promise(resolve => {
    finish = () => { mockDocuments = [preparedDocument(title, options)]; resolve({ ok: true, message: 'Mock import' }) }
  }))
  const pending = runContextSelfTest(options)
  await Promise.resolve(); await Promise.resolve()
  controller.abort()
  options.signal = new AbortController().signal
  finish()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockFts).not.toHaveBeenCalled()
  expect(mockDocuments).toEqual([])
})

it('keeps unrelated copies of a manual memory when saving fails after persistence', async () => {
  const failure = new Error('Mock acknowledgement failure')
  mockSaveMemory.mockImplementationOnce(async (value: KnowledgeMemoryWrite) => {
    const owned = memory(value)
    mockMemories = [owned,
      { ...owned, id: 'reviewed', lastConfirmedAt: 0 },
      { ...owned, id: 'linked', sourceMessageIds: ['other'] },
      { ...owned, id: 'user', scope: { kind: 'user', id: 'local-user' } },
      { ...owned, id: 'other-chat', conversationId: 'another' },
      { ...owned, id: 'other-scope', scope: { kind: 'conversation', id: 'another' } }]
    throw failure
  })
  await expect(runContextSelfTest(input())).rejects.toBe(failure)
  expect(mockMemories.map(item => item.id)).toEqual(['reviewed', 'linked', 'user', 'other-chat', 'other-scope'])
})

it('removes only pending extractions from the self-test message even when other records share the marker', async () => {
  const options = input()
  options.settings.memoryEnabled = true
  mockMemories = [memory({ id: 'existing', content: 'Earlier fact', status: 'pending', sourceKind: 'model' })]
  mockExtract.mockImplementationOnce(async (conversationId, [message]) => {
    const candidate = memory({ id: 'extracted', content: message.content, status: 'pending', sourceKind: 'deterministic',
      scope: { kind: 'conversation', id: conversationId }, conversationId, sourceMessageIds: [message.id] })
    mockMemories.push(candidate,
      { ...candidate, id: 'existing' },
      { ...candidate, id: 'different-conversation', conversationId: 'user-chat' },
      { ...candidate, id: 'different-scope', scope: { kind: 'user', id: 'local-user' } },
      { ...candidate, id: 'different-message', sourceMessageIds: ['other'] },
      { ...candidate, id: 'merged', sourceMessageIds: [message.id, 'other'] },
      { ...candidate, id: 'confirmed', status: 'active', lastConfirmedAt: 2 })
    return []
  })
  await runContextSelfTest(options)
  expect(mockDeleteMemory.mock.calls.map(args => args[0])).toEqual(['owned-memory', 'extracted'])
})

it.each(['success', 'cancelled', 'failed'] as const)('cleans a model paraphrase without the marker after extraction is %s', async outcome => {
  const controller = new AbortController(), options = input(controller)
  options.settings.memoryEnabled = true
  const failure = new Error('Mock partial extraction')
  mockExtract.mockImplementationOnce(async (conversationId, [message]) => {
    const candidate = memory({ id: 'paraphrase', content: 'The user likes quiet rivers.', status: 'pending', sourceKind: 'model',
      scope: { kind: 'conversation', id: conversationId }, conversationId, sourceMessageIds: [message.id] })
    mockMemories.push(candidate)
    if (outcome === 'failed') throw failure
    if (outcome === 'cancelled') controller.abort()
    return [candidate.content]
  })
  const pending = runContextSelfTest(options)
  if (outcome === 'failed') await expect(pending).rejects.toBe(failure)
  else if (outcome === 'cancelled') await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  else {
    const result = await pending
    expect(result.steps.find(step => step.name === 'contextPanel.selfTest.autoMemory')?.status).toBe('fail')
  }
  expect(mockMemories).toEqual([])
})

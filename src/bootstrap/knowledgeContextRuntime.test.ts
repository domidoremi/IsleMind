import {
  retrieveConversationFlareContext,
  retrieveConversationKnowledgeContext,
  retrieveConversationKnowledgeContextInLocalJob,
} from './knowledgeContextRuntime'
import { createExecutionResources } from '@/modules/tasks'
import type { Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { estimateTextTokens } from '@/core'

const mockListDocuments = jest.fn(), mockListMemories = jest.fn(), mockSearchMemories = jest.fn()
const mockSearchKnowledge = jest.fn(), mockRag = jest.fn(), mockHydrate = jest.fn(), mockRunLocal = jest.fn()
const mockFilterLocalContext = jest.fn()
const mockLogEvaluation = jest.fn(), mockLogContext = jest.fn()
let mockSettings: Settings, mockProviders: AIProvider[]
jest.mock('@/bootstrap/knowledgeRepository', () => ({
  knowledgeRepository: {
    listDocuments: (...args: unknown[]) => mockListDocuments(...args),
    listMemories: (...args: unknown[]) => mockListMemories(...args),
    searchMemories: (...args: unknown[]) => mockSearchMemories(...args),
  },
}))
jest.mock('@/bootstrap/knowledgeRetrievalRuntime', () => ({
  filterCurrentKnowledgeFtsSources: jest.fn(),
  filterCurrentLocalContextSources: (...args: unknown[]) => mockFilterLocalContext(...args),
  searchKnowledgeWithFallback: (...args: unknown[]) => mockSearchKnowledge(...args),
}))
jest.mock('@/bootstrap/ragEvaluationRepository', () => ({
  ragEvaluationRepository: { log: (...args: unknown[]) => mockLogEvaluation(...args) },
}))
jest.mock('@/services/runtimeHealthLog', () => ({ logContextOperation: (...args: unknown[]) => mockLogContext(...args) }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('@/types/modelCatalog', () => ({ getModelConfig: () => ({ contextWindow: 4096, maxOutputTokens: 1024 }) }))
jest.mock('@/utils/providerModels', () => ({ resolveProviderModelAlias: (_provider: unknown, model: string) => model }))
jest.mock('@/modules/providers', () => jest.requireActual('@/modules/providers/providerConfigurationMutation'))
jest.mock('@/modules/knowledge', () => ({
  ...jest.requireActual('@/modules/knowledge/application/knowledgeRetrievalUseCase'),
  ...jest.requireActual('@/modules/knowledge/domain/knowledgeScope'),
  ...jest.requireActual('@/modules/knowledge/domain/memoryScope'),
  buildCompressedContextPrompt: jest.requireActual('@/modules/knowledge/application/ragOrchestration').buildCompressedContextPrompt,
  buildFlareContextPrompt: () => '',
  buildKnowledgeScope: (sources: unknown) => ({ sources }),
  runAgenticRag: (...args: unknown[]) => mockRag(...args),
}))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      settings: mockSettings, providers: mockProviders,
      hydrateProviderKey: (...args: unknown[]) => mockHydrate(...args),
    }),
  },
}))
jest.mock('./executionResources', () => ({
  executionResources: { runLocal: (...args: unknown[]) => mockRunLocal(...args) },
}))

const conversation = (): Conversation => ({
  id: 'reviewed-chat', title: 'Reviewed title', providerId: 'reviewed-provider', model: 'reviewed-model',
  systemPrompt: 'Private instructions', maxTokens: 512, temperature: 0.7, messages: [],
  createdAt: 1, updatedAt: 1, knowledgeSources: ['reviewed-document'],
} as unknown as Conversation)
const message = (): Message => ({
  id: 'reviewed-message', role: 'user', content: 'Reviewed question', status: 'done', timestamp: 1,
})
const provider = (): AIProvider => ({
  id: 'reviewed-provider', apiKey: 'synthetic-reviewed-key', baseUrl: 'https://reviewed.invalid/v1',
} as AIProvider)
function deferred<T>() {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>(yes => { resolve = yes }), resolve: (value: T) => resolve(value) }
}

beforeEach(() => {
  jest.resetAllMocks()
  mockSettings = { knowledgeEnabled: true, memoryEnabled: true, ragMode: 'hybrid', embeddingMode: 'local' } as Settings
  mockProviders = [provider()]
  mockListDocuments.mockResolvedValue([])
  mockListMemories.mockResolvedValue([])
  mockSearchMemories.mockResolvedValue([])
  mockFilterLocalContext.mockImplementation(async (sources: unknown[]) => new Set(sources))
  mockSearchKnowledge.mockResolvedValue([])
  mockLogEvaluation.mockResolvedValue(undefined)
  mockLogContext.mockResolvedValue(undefined)
  mockHydrate.mockResolvedValue(provider())
  mockRunLocal.mockImplementation(async (_signal, work) => work())
  mockRag.mockImplementation(async input => {
    await input.retrieveKnowledge(input.query, 3, { signal: input.signal })
    return { sources: [], contextPrompt: '', trace: [], plan: {}, quality: { latencyMs: 0 } }
  })
})

it('captures default settings and conversation provenance before a queued local job starts', async () => {
  const gate = deferred<void>()
  mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  const reviewed = conversation(), draft = message()
  const pending = retrieveConversationKnowledgeContext(reviewed, draft)
  mockSettings.knowledgeEnabled = false; mockSettings.memoryEnabled = false
  reviewed.title = 'Changed title'; reviewed.systemPrompt = 'Changed instructions'
  draft.content = 'Changed question'
  reviewed.knowledgeSources = ['changed-document'] as unknown as Conversation['knowledgeSources']
  gate.resolve()
  await pending
  expect(mockRag).toHaveBeenCalledWith(expect.objectContaining({
    query: 'Reviewed question\nReviewed title', conversationTitle: 'Reviewed title',
    systemPrompt: 'Private instructions', settings: expect.objectContaining({ knowledgeEnabled: true, memoryEnabled: true }),
  }))
  expect(mockSearchKnowledge.mock.calls[0][0].knowledgeScope).toEqual({ sources: ['reviewed-document'] })
  expect(mockSearchMemories).toHaveBeenCalledTimes(1)
  expect(mockSearchMemories.mock.calls[0][0].scopes).toEqual([
    { kind: 'user', id: 'local-user' }, { kind: 'conversation', id: 'reviewed-chat' },
  ])
  expect(mockLogEvaluation).toHaveBeenCalledTimes(1)
  expect(mockLogEvaluation).toHaveBeenCalledWith(expect.objectContaining({ query: 'Reviewed question\nReviewed title' }))
})

it.each(['main', 'local job', 'flare'] as const)('does not traverse conversation history or draft attachments for %s retrieval', async path => {
  const chat = conversation(), draft = message()
  const history = jest.fn(() => [message()])
  const attachments = jest.fn(() => [])
  Object.defineProperty(chat, 'messages', { enumerable: true, get: history })
  Object.defineProperty(draft, 'attachments', { enumerable: true, get: attachments })
  if (path === 'flare') await retrieveConversationFlareContext({ conversation: chat, query: draft.content, followupQuery: 'Followup' })
  else {
    const retrieve = path === 'main' ? retrieveConversationKnowledgeContext : retrieveConversationKnowledgeContextInLocalJob
    await retrieve(chat, draft, undefined, { provider: null })
  }
  expect(mockSearchKnowledge).toHaveBeenCalledTimes(1)
  expect(history).not.toHaveBeenCalled()
  expect(attachments).not.toHaveBeenCalled()
})

it.each(['main', 'flare'] as const)('detaches legacy skill document choices before the %s queue waits', async path => {
  const chat = conversation(), gate = deferred<void>()
  chat.knowledgeSources = undefined
  chat.skillSnapshot = { skillIds: ['skill'], names: ['Skill'], systemPrompt: '', variables: {}, knowledgeSources: ['skill-source'] }
  mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  const pending = path === 'main' ? retrieveConversationKnowledgeContext(chat, message())
    : retrieveConversationFlareContext({ conversation: chat, query: 'Query', followupQuery: 'Followup' })
  chat.skillSnapshot.knowledgeSources?.splice(0, 1, 'other')
  gate.resolve()
  await pending
  expect(mockSearchKnowledge.mock.calls[0][0].knowledgeScope).toEqual({ sources: ['skill-source'] })
})

it('records the eight visible sources separately from all candidates when the search limit is higher', async () => {
  mockSettings = { ...mockSettings, knowledgeTopK: 12, ragProfile: 'fast', ragMode: 'fts' }
  mockRag.mockImplementationOnce(jest.requireActual('@/modules/knowledge/application/ragOrchestration').runAgenticRag)
  mockSearchKnowledge.mockResolvedValue(Array.from({ length: 10 }, (_, i) => ({
    id: `chunk-${i}`, type: 'knowledge', title: 'Notes', content: `Reviewed note ${i}`,
  })))
  const result = await retrieveConversationKnowledgeContext(conversation(), message())
  expect(result.sources).toHaveLength(8)
  expect(result.quality).toMatchObject({ sourceCount: 8, candidateCount: 10 })
  expect(result.prompt.match(/Reviewed note [0-9]/g)?.sort()).toEqual(result.sources.map(source => source.content).sort())
  expect(mockLogEvaluation).toHaveBeenCalledWith(expect.objectContaining({ sourceCount: 8, quality: result.quality }))
})

it('returns the retrieved sources without logging when evaluation history was disabled before queueing', async () => {
  const gate = deferred<void>()
  mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  const source = { id: 'temporary', type: 'knowledge', content: 'Temporary document' }
  mockRag.mockResolvedValueOnce({ sources: [source], contextPrompt: 'Retrieved context', quality: {} })
  const options = { recordRagEvaluation: false }
  const pending = retrieveConversationKnowledgeContext(conversation(), message(), undefined, options)
  options.recordRagEvaluation = true
  gate.resolve()
  await expect(pending).resolves.toMatchObject({ sources: [source], prompt: 'Retrieved context' })
  expect(mockRag).toHaveBeenCalledTimes(1)
  expect(mockLogEvaluation).not.toHaveBeenCalled()
})

it('keeps conversation-only memory retrieval scoped while waiting for a local job', async () => {
  const gate = deferred<void>()
  mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  const reviewed = conversation(), options = { conversationMemoryOnly: true }
  const pending = retrieveConversationKnowledgeContext(reviewed, message(), undefined, options)
  reviewed.id = 'changed-chat'
  options.conversationMemoryOnly = false
  gate.resolve()
  await pending
  expect(mockSearchMemories.mock.calls[0][0].scopes).toEqual([{ kind: 'conversation', id: 'reviewed-chat' }])
})

it('detaches explicitly admitted settings and provider before local repository initialization', async () => {
  const gate = deferred<[]>()
  mockListDocuments.mockReturnValueOnce(gate.promise)
  const settings = { ...mockSettings, localEmbeddingModelId: 'reviewed-local' }, admitted = provider()
  const options = { settings, provider: admitted, tokenBudget: 128 }
  const pending = retrieveConversationKnowledgeContextInLocalJob(conversation(), message(), undefined, options)
  options.tokenBudget = 2048
  settings.knowledgeEnabled = false; settings.localEmbeddingModelId = 'changed-local'
  admitted.apiKey = 'synthetic-changed-key'; admitted.baseUrl = 'https://changed.invalid/v1'
  gate.resolve([])
  await pending
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockRag.mock.calls[0][0].tokenBudget).toBe(128)
  expect(mockRag.mock.calls[0][0].settings).toMatchObject({ knowledgeEnabled: true, localEmbeddingModelId: 'reviewed-local' })
  expect(mockSearchKnowledge.mock.calls[0][0]).toMatchObject({
    ragMode: 'fts', provider: { apiKey: 'synthetic-reviewed-key', baseUrl: 'https://reviewed.invalid/v1' },
  })
})

it.each([['fast', 'deep'], ['deep', 'offline']] as const)(
  'uses the requested profile instead of %s for the actual local %s searches', async (configured, profile) => {
    mockSettings.ragProfile = configured
    mockSettings.ragHydeEnabled = true
    mockRag.mockImplementationOnce(jest.requireActual('@/modules/knowledge/application/ragOrchestration').runAgenticRag)
    const options = { provider: null, profile, profileReason: 'local schedule' }
    const pending = retrieveConversationKnowledgeContextInLocalJob(conversation(), message(), undefined, options)
    options.profile = 'deep'
    options.profileReason = 'changed'
    const result = await pending
    expect(result.plan).toMatchObject({ profile, profileSource: 'tool-request', profileReason: 'local schedule' })
    if (profile === 'deep') expect(mockSearchKnowledge.mock.calls.length).toBeGreaterThan(1)
    else expect(mockSearchKnowledge).toHaveBeenCalledTimes(1)
    for (const [search] of mockSearchKnowledge.mock.calls) expect(search).toMatchObject({ ragMode: 'fts', provider: undefined })
    expect(mockHydrate).not.toHaveBeenCalled()
  },
)

it('treats an explicit null provider as local retrieval without live credential hydration', async () => {
  await retrieveConversationKnowledgeContext(conversation(), message(), undefined, { settings: mockSettings, provider: null })
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockSearchKnowledge.mock.calls[0][0].provider).toBeUndefined()
  expect(mockSearchKnowledge.mock.calls[0][0].ragMode).toBe('fts')
  expect(mockRag.mock.calls[0][0].filterCurrentKnowledge).toEqual(expect.any(Function))
})

it('passes the captured provider catalog and original signal to default credential admission', async () => {
  const gate = deferred<void>(), controller = new AbortController()
  mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  const pending = retrieveConversationKnowledgeContext(conversation(), message(), controller.signal)
  mockProviders[0].baseUrl = 'https://changed.invalid/v1'
  gate.resolve()
  await pending
  expect(mockHydrate).toHaveBeenCalledWith('reviewed-provider', expect.objectContaining({
    signal: controller.signal, providers: [expect.objectContaining({ baseUrl: 'https://reviewed.invalid/v1' })],
  }))
})

it.each(['chat', 'local job'] as const)('skips repository and queue access for disabled retrieval in a %s', async path => {
  mockSettings.knowledgeEnabled = false; mockSettings.memoryEnabled = false
  const retrieve = path === 'chat' ? retrieveConversationKnowledgeContext : retrieveConversationKnowledgeContextInLocalJob
  const pending = retrieve(conversation(), message())
  mockSettings.knowledgeEnabled = true; mockSettings.memoryEnabled = true
  await expect(pending).resolves.toEqual({ sources: [], prompt: '' })
  expect(mockRunLocal).not.toHaveBeenCalled()
  expect(mockListMemories).not.toHaveBeenCalled()
  expect(mockListDocuments).not.toHaveBeenCalled()
  expect(mockRag).not.toHaveBeenCalled()
  expect(mockSearchMemories).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

it('keeps knowledge retrieval independent of disabled memory storage', async () => {
  mockSettings.memoryEnabled = false
  mockListMemories.mockRejectedValueOnce(new Error('Unused memory storage unavailable'))
  const signal = new AbortController().signal
  await retrieveConversationKnowledgeContext(conversation(), message(), signal, { provider: null })
  expect(mockListMemories).not.toHaveBeenCalled()
  expect(mockSearchMemories).not.toHaveBeenCalled()
  expect(mockListDocuments).toHaveBeenCalledWith({ signal })
  expect(mockSearchKnowledge).toHaveBeenCalledTimes(1)
})

it.each(['off', 'none', 'empty selection'] as const)('keeps memory search independent of document storage with knowledge %s', async mode => {
  const chat = conversation()
  if (mode === 'off') mockSettings.ragMode = 'off'
  else {
    chat.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: mode === 'none' ? 'none' : 'selected' }
    if (mode === 'empty selection') chat.knowledgeSources = []
  }
  mockListDocuments.mockRejectedValueOnce(new Error('Unused document storage unavailable'))
  mockSearchMemories.mockResolvedValueOnce([{ id: 'memory', status: 'active', content: 'Compact output', sourceKind: 'manual' }])
  const signal = new AbortController().signal
  const result = await retrieveConversationKnowledgeContext(chat, message(), signal)
  expect(result.sources).toMatchObject([{ id: 'memory', type: 'memory' }])
  expect(mockFilterLocalContext).toHaveBeenCalledWith(result.sources, expect.any(Map), { signal })
  expect(mockListMemories).toHaveBeenCalledWith({ signal })
  expect(mockListDocuments).not.toHaveBeenCalled()
  expect(mockSearchKnowledge).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

it.each([0, 1])('keeps the captured %i-item limit for a memory-only prompt', async maxContextItems => {
  mockSettings.knowledgeEnabled = false
  mockSearchMemories.mockResolvedValueOnce(['Ferry schedule', 'Airport schedule'].map((content, i) => ({
    id: `memory-${i}`, status: 'active', content, sourceKind: 'manual',
  })))
  const options = { maxContextItems }
  const pending = retrieveConversationKnowledgeContextInLocalJob(conversation(), message(), undefined, options)
  options.maxContextItems = 8
  const result = await pending
  expect(result.sources).toHaveLength(maxContextItems)
  expect(result.prompt).not.toContain('Airport schedule')
  if (maxContextItems) expect(result.prompt).toContain('Ferry schedule')
  else expect(result.prompt).toBe('')
})

it('counts the memory-only instructions and labels and skips a memory that cannot fit', async () => {
  mockSettings.knowledgeEnabled = false
  const retrieve = (tokenBudget?: number) => retrieveConversationKnowledgeContextInLocalJob(
    conversation(), message(), undefined, { tokenBudget, maxContextItems: 1 },
  )
  const small = { id: 'small', status: 'active', content: '渡轮中午出发。', sourceKind: 'manual' }
  mockSearchMemories.mockResolvedValueOnce([small])
  const single = await retrieve()
  expect(single.prompt).toContain(small.content)
  const budget = estimateTextTokens(single.prompt)
  mockSearchMemories.mockResolvedValue([{ ...small, id: 'large', content: '天气预报'.repeat(50) }, small])
  await expect(retrieve(budget)).resolves.toEqual(single)
  await expect(retrieve(budget - 1)).resolves.toEqual({ sources: [], prompt: '' })
  await expect(retrieve(0)).resolves.toEqual({ sources: [], prompt: '' })
})

it('omits a revoked memory when it was the only source', async () => {
  mockSettings.knowledgeEnabled = false
  mockSearchMemories.mockResolvedValueOnce([{ id: 'memory', status: 'active', content: 'Old preference', sourceKind: 'manual' }])
  mockFilterLocalContext.mockResolvedValueOnce(new Set())
  await expect(retrieveConversationKnowledgeContext(conversation(), message())).resolves.toEqual({ sources: [], prompt: '' })
  expect(mockSearchMemories).toHaveBeenCalledTimes(1)
  expect(mockSearchKnowledge).not.toHaveBeenCalled()
})

it('discards late memory-only results after cancellation during the final read', async () => {
  mockSettings.knowledgeEnabled = false
  mockSearchMemories.mockResolvedValueOnce([{ id: 'memory', status: 'active', content: 'Old preference', sourceKind: 'manual' }])
  const caller = new AbortController(), admitted = deferred<void>(), finish = deferred<void>()
  mockFilterLocalContext.mockImplementationOnce(async (hits: unknown[]) => {
    admitted.resolve()
    await finish.promise
    return new Set(hits)
  })
  const pending = retrieveConversationKnowledgeContext(conversation(), message(), caller.signal)
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await admitted.promise
  caller.abort()
  finish.resolve()
  await rejected
  expect(mockSearchMemories).toHaveBeenCalledTimes(1)
})

it('still stops before search if an enabled repository fails to initialize', async () => {
  mockListDocuments.mockRejectedValueOnce(new Error('Document storage unavailable'))
  await expect(retrieveConversationKnowledgeContext(conversation(), message())).resolves.toEqual({ sources: [], prompt: '' })
  expect(mockSearchMemories).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockRag).not.toHaveBeenCalled()
})

it.each(['memory failure', 'document failure', 'cancellation'] as const)(
  'retains the local permit until both initialization reads settle after %s', async mode => {
    const resources = createExecutionResources(), controller = new AbortController(), gate = deferred<void>()
    mockRunLocal.mockImplementationOnce(resources.runLocal)
    const [failed, slow] = mode === 'memory failure' ? [mockListMemories, mockListDocuments] : [mockListDocuments, mockListMemories]
    const failure = new Error('Read failed')
    failed.mockImplementationOnce(async () => {
      if (mode === 'cancellation') controller.abort()
      throw failure
    })
    slow.mockImplementationOnce(async () => { await gate.promise; return [] })
    const pending = retrieveConversationKnowledgeContext(conversation(), message(), controller.signal)
    const settled = jest.fn(), nextWork = jest.fn(async () => undefined)
    void pending.then(settled, settled)
    const next = resources.runLocal(new AbortController().signal, nextWork)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(slow).toHaveBeenCalledWith({ signal: controller.signal })
      expect(failed).toHaveBeenCalledWith({ signal: controller.signal })
      expect(nextWork).not.toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
      expect(mockLogContext).not.toHaveBeenCalled()
      gate.resolve()
      if (mode === 'cancellation') {
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        expect(mockLogContext).not.toHaveBeenCalled()
      } else {
        await expect(pending).resolves.toEqual({ sources: [], prompt: '' })
        expect(mockLogContext).toHaveBeenCalledWith(expect.objectContaining({ phase: 'initialize', error: failure }))
      }
      await next
      expect(nextWork).toHaveBeenCalledTimes(1)
      expect(mockSearchMemories).not.toHaveBeenCalled()
      expect(mockHydrate).not.toHaveBeenCalled()
      expect(mockRag).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await Promise.allSettled([pending, next])
    }
  },
)

it('releases the local permit on cancellation while only initialization diagnostics remain', async () => {
  const resources = createExecutionResources(), controller = new AbortController(), gate = deferred<void>()
  mockRunLocal.mockImplementationOnce(resources.runLocal)
  mockListMemories.mockRejectedValueOnce(new Error('Read failed'))
  mockLogContext.mockImplementationOnce(async () => { await gate.promise; throw new Error('Late log failure') })
  const pending = retrieveConversationKnowledgeContext(conversation(), message(), controller.signal)
  const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  const nextWork = jest.fn(async () => undefined)
  const next = resources.runLocal(new AbortController().signal, nextWork)
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockLogContext).toHaveBeenCalledTimes(1)
    expect(nextWork).not.toHaveBeenCalled()
    controller.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(nextWork).toHaveBeenCalledTimes(1)
    await cancelled
    expect(mockHydrate).not.toHaveBeenCalled()
    expect(mockRag).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
    await Promise.allSettled([cancelled, next])
  }
})

it('rejects pre-cancelled retrieval before local queue or repository admission', async () => {
  const controller = new AbortController(); controller.abort()
  await expect(retrieveConversationKnowledgeContext(conversation(), message(), controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' })
  expect(mockRunLocal).not.toHaveBeenCalled()
  expect(mockListDocuments).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

it.each(['queued', 'initializing'] as const)('does not admit retrieval after cancellation while %s work settles', async stage => {
  const gate = deferred<void>(), controller = new AbortController()
  if (stage === 'queued') mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  else mockListDocuments.mockImplementationOnce(async () => { await gate.promise; return [] })
  const pending = retrieveConversationKnowledgeContext(conversation(), message(), controller.signal)
  const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  controller.abort()
  gate.resolve()
  await check
  expect(mockRag).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

it('keeps deep retrieval local-only even with a captured embedding-capable provider', async () => {
  await retrieveConversationKnowledgeContext(conversation(), message(), undefined, {
    settings: { ...mockSettings, ragMode: 'hybrid', embeddingMode: 'provider', ragProfile: 'deep' } as Settings,
    provider: { ...provider(), capabilities: { embeddings: true } } as AIProvider,
  })
  expect(mockSearchKnowledge.mock.calls[0][0].ragMode).toBe('fts')
})

it('captures FLARE query, scope, exclusions and settings before its local queue waits', async () => {
  const gate = deferred<void>()
  mockRunLocal.mockImplementationOnce(async (_signal, work) => { await gate.promise; return work() })
  mockSearchKnowledge.mockResolvedValue([{ id: 'source', chunkId: 'excluded', type: 'knowledge', content: 'Local source' }])
  const input = {
    conversation: conversation(), query: 'Original query', followupQuery: 'Reviewed followup',
    excludeChunkIds: ['excluded'], settings: { ...mockSettings, localEmbeddingModelId: 'reviewed-local' },
  }
  const pending = retrieveConversationFlareContext(input)
  input.followupQuery = 'Changed followup'; input.excludeChunkIds.length = 0
  input.conversation.knowledgeSources = ['changed-document'] as unknown as Conversation['knowledgeSources']
  input.settings.localEmbeddingModelId = 'changed-local'
  gate.resolve()
  expect((await pending).sources).toEqual([])
  expect(mockSearchKnowledge).toHaveBeenCalledWith(expect.objectContaining({
    query: 'Reviewed followup', localEmbeddingModelId: 'reviewed-local', ragMode: 'fts',
    knowledgeScope: { sources: ['reviewed-document'] },
  }))
  expect(mockHydrate).not.toHaveBeenCalled()
})

it.each([1, 4])('finds %s new FLARE sources beyond the already-cited top results', async available => {
  const cited = Array.from({ length: 4 }, (_, index) => ({
    id: `cited-${index}`, chunkId: `cited-${index}`, type: 'knowledge', content: `Cited note ${index}`,
  }))
  const supplemental = Array.from({ length: available }, (_, index) => ({
    id: `new-${index}`, chunkId: `new-${index}`, type: 'knowledge', content: `New note ${index}`,
  }))
  const ranked = [...cited, ...supplemental]
  mockSearchKnowledge.mockImplementation(async ({ limit }: { limit: number }) => ranked.slice(0, limit))
  const controller = new AbortController()
  const result = await retrieveConversationFlareContext({
    conversation: conversation(), query: 'Query', followupQuery: 'Followup', limit: 4,
    excludeChunkIds: [...cited.map(source => source.chunkId), cited[0].chunkId], signal: controller.signal,
  })
  expect(result.sources).toEqual(supplemental)
  expect(result.quality).toMatchObject({ sourceCount: available, candidateCount: ranked.length, missingEvidence: false })
  expect(result.trace[0].status).toBe('done')
  expect(mockSearchKnowledge).toHaveBeenCalledTimes(1)
  expect(mockSearchKnowledge).toHaveBeenCalledWith(expect.objectContaining({
    limit: 8, ragMode: 'fts', signal: controller.signal, knowledgeScope: { sources: ['reviewed-document'] },
  }))
  expect(mockHydrate).not.toHaveBeenCalled()
})

it('keeps the FLARE output limit when the follow-up ranking contains none of the cited chunks', async () => {
  const ranked = Array.from({ length: 6 }, (_, index) => ({
    id: `new-${index}`, chunkId: `new-${index}`, type: 'knowledge', content: `New note ${index}`,
  }))
  mockSearchKnowledge.mockImplementation(async ({ limit }: { limit: number }) => ranked.slice(0, limit))
  const result = await retrieveConversationFlareContext({
    conversation: conversation(), query: 'Query', followupQuery: 'Followup', limit: 2,
    excludeChunkIds: ['old-0', 'old-1', 'old-2'],
  })
  expect(result.sources).toEqual(ranked.slice(0, 2))
  expect(result.quality).toMatchObject({ sourceCount: 2, candidateCount: 5 })
})

it('retains the original FLARE cancellation signal when a caller replaces it during local search', async () => {
  const gate = deferred<[]>(), controller = new AbortController()
  mockSearchKnowledge.mockReturnValueOnce(gate.promise)
  const input = { conversation: conversation(), query: 'Query', followupQuery: 'Followup', signal: controller.signal }
  const pending = retrieveConversationFlareContext(input)
  const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  input.signal = new AbortController().signal; controller.abort()
  gate.resolve([])
  await check
})

it.each(['main', 'flare'] as const)('resolves selected knowledge to exact document IDs in the %s path', async path => {
  const selected = { ...conversation(), knowledgeSources: ['Exact legacy title'],
    resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1' as const, knowledge: 'selected' as const } }
  mockListDocuments.mockResolvedValue([{ id: 'document-exact', title: 'Exact legacy title' },
    { id: 'document-other', title: 'Prefix Exact legacy title appendix' }])
  if (path === 'main') await retrieveConversationKnowledgeContext(selected, message(), undefined, { provider: null })
  else await retrieveConversationFlareContext({ conversation: selected, query: 'Query', followupQuery: 'Followup' })
  expect(mockSearchKnowledge.mock.calls[0][0].knowledgeScope).toEqual({ ids: new Set(['document-exact']), terms: [] })
})

it.each([true, false])('resolves exact document IDs with one catalog read (memory enabled: %s)', async memoryEnabled => {
  mockSettings.memoryEnabled = memoryEnabled
  const selected = conversation()
  selected.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }
  mockListDocuments.mockResolvedValue([{ id: 'reviewed-document', title: 'Reviewed document' }])
  await retrieveConversationKnowledgeContext(selected, message(), undefined, { provider: null })
  expect(mockListDocuments).toHaveBeenCalledTimes(1)
  expect(mockSearchKnowledge.mock.calls[0][0].knowledgeScope).toEqual({ ids: new Set(['reviewed-document']), terms: [] })
})

it('does not resolve a reviewed legacy title to a different document after memory search', async () => {
  const selected = conversation()
  selected.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }
  selected.knowledgeSources = ['Legacy title']
  mockListDocuments.mockResolvedValueOnce([{ id: 'original', title: 'Legacy title' }])
  mockSearchMemories.mockImplementationOnce(async () => {
    mockListDocuments.mockResolvedValueOnce([{ id: 'replacement', title: 'Legacy title' }])
    return []
  })
  await expect(retrieveConversationKnowledgeContext(selected, message())).resolves.toEqual({ sources: [], prompt: '' })
  expect(mockListDocuments).toHaveBeenCalledTimes(2)
  expect(mockSearchKnowledge).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

it('preserves directly selected IDs if another title becomes ambiguous during memory search', async () => {
  const chat = conversation()
  chat.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }
  chat.knowledgeSources = ['first', 'Legacy title']
  const initial = [{ id: 'first', title: 'First' }, { id: 'second', title: 'Legacy title' }]
  mockListDocuments.mockResolvedValueOnce(initial).mockResolvedValueOnce([...initial, { id: 'third', title: 'Legacy title' }])
  await retrieveConversationKnowledgeContext(chat, message())
  expect(mockSearchKnowledge.mock.calls[0][0].knowledgeScope).toEqual({ ids: new Set(['first']), terms: [] })
})

it('rejects cancellation during the second legacy title lookup before credential hydration', async () => {
  const chat = conversation(), controller = new AbortController()
  chat.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }
  chat.knowledgeSources = ['Legacy title']
  const catalog = [{ id: 'document', title: 'Legacy title' }]
  mockListDocuments.mockResolvedValueOnce(catalog).mockImplementationOnce(async () => { controller.abort(); return catalog })
  await expect(retrieveConversationKnowledgeContext(chat, message(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockListDocuments).toHaveBeenLastCalledWith({ signal: controller.signal })
  expect(mockSearchKnowledge).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

it.each(['main', 'flare'] as const)('keeps explicit knowledge-none closed in the %s path without credential admission', async path => {
  const selected = { ...conversation(), resourceScopeOverride: {
    schema: 'islemind.conversation-resource-scope.v1' as const, knowledge: 'none' as const } }
  if (path === 'main') await retrieveConversationKnowledgeContext(selected, message())
  else await retrieveConversationFlareContext({ conversation: selected, query: 'Query', followupQuery: 'Followup' })
  expect(mockListDocuments).not.toHaveBeenCalled()
  expect(mockSearchKnowledge).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockRag).not.toHaveBeenCalled()
})

it('skips the catalog for an empty FLARE selection', async () => {
  const chat = conversation()
  chat.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }
  chat.knowledgeSources = []
  const result = await retrieveConversationFlareContext({ conversation: chat, query: 'Query', followupQuery: 'Followup' })
  expect(result).toEqual({ sources: [], prompt: '', trace: [] })
  expect(mockListDocuments).not.toHaveBeenCalled()
  expect(mockRunLocal).not.toHaveBeenCalled()
})

it.each(['main', 'flare'] as const)('rejects cancellation during exact metadata resolution before admitting the %s search', async path => {
  const selected = { ...conversation(), resourceScopeOverride: {
    schema: 'islemind.conversation-resource-scope.v1' as const, knowledge: 'selected' as const } }
  const gate = deferred<{ id: string; title: string }[]>(), controller = new AbortController()
  mockListDocuments.mockImplementationOnce(async () => { controller.abort(); return gate.promise })
  const pending = path === 'main'
    ? retrieveConversationKnowledgeContext(selected, message(), controller.signal)
    : retrieveConversationFlareContext({ conversation: selected, query: 'Query', followupQuery: 'Followup', signal: controller.signal })
  const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  gate.resolve([{ id: 'reviewed-document', title: 'Reviewed document' }])
  await check
  expect(mockSearchKnowledge).not.toHaveBeenCalled()
  expect(mockHydrate).not.toHaveBeenCalled()
})

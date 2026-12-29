import { filterCurrentKnowledgeFtsSources, searchAgenticKnowledgeWithScope, searchKnowledgeWithFallback } from './knowledgeRetrievalRuntime'
import {
  buildExactKnowledgeScope,
  runAgenticRag,
  type KnowledgeAgenticSearchHit,
  type KnowledgeColbertSearchHit,
  type KnowledgeColbertSearchInput,
  type KnowledgeFtsSearchHit,
  type KnowledgeFtsSearchInput,
  type KnowledgeHybridSearchHit,
  type KnowledgeHybridSearchRequest,
  type KnowledgeRepositoryOperationOptions,
  type SqliteKnowledgeAgenticSearchInput,
} from '@/modules/knowledge'
import { createExecutionResources } from '@/modules/tasks'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { createAssistantConversationKnowledgeContextRuntime } from '@/modules/assistant-runtime'

const mockColbertSearch = jest.fn<Promise<readonly KnowledgeColbertSearchHit[]>, [KnowledgeColbertSearchInput]>()
const mockAgenticSearch = jest.fn<Promise<readonly KnowledgeAgenticSearchHit[]>, [SqliteKnowledgeAgenticSearchInput]>()
const mockFtsSearch = jest.fn<Promise<readonly KnowledgeFtsSearchHit[]>, [KnowledgeFtsSearchInput]>()
const mockFilterCurrentFtsHits = jest.fn<Promise<readonly KnowledgeFtsSearchHit[]>, [readonly KnowledgeFtsSearchHit[], KnowledgeRepositoryOperationOptions?]>()
const mockHybridSearch = jest.fn<Promise<readonly KnowledgeHybridSearchHit[]>, [KnowledgeHybridSearchRequest<AIProvider>]>()
const mockMarkFtsHits = jest.fn(), mockLog = jest.fn()

jest.mock('@/modules/knowledge', () => ({
  ...jest.requireActual('@/modules/knowledge/adapters/indexedKnowledgeSearch'),
  ...jest.requireActual('@/modules/knowledge/application/knowledgeRetrievalUseCase'),
  ...jest.requireActual('@/modules/knowledge/application/ragOrchestration'),
  ...jest.requireActual('@/modules/knowledge/domain/knowledgeMutationGuard'),
  ...jest.requireActual('@/modules/knowledge/domain/knowledgeScope'),
  ...jest.requireActual('@/modules/knowledge/domain/retrievalReranking'),
}))
jest.mock('./knowledgeRepository', () => ({
  knowledgeColbertIndex: { search: (...args: [KnowledgeColbertSearchInput]) => mockColbertSearch(...args) },
  knowledgeAgenticIndex: { search: (...args: [SqliteKnowledgeAgenticSearchInput]) => mockAgenticSearch(...args) },
  knowledgeHybridIndex: { searchHybrid: (input: KnowledgeHybridSearchRequest<AIProvider>) => mockHybridSearch(input) },
  knowledgeRepository: {
    searchFts: (input: KnowledgeFtsSearchInput) => mockFtsSearch(input),
    markFtsHits: (...args: unknown[]) => mockMarkFtsHits(...args),
    filterCurrentFtsHits: (hits: readonly KnowledgeFtsSearchHit[], options?: KnowledgeRepositoryOperationOptions) => mockFilterCurrentFtsHits(hits, options),
  },
}))
jest.mock('@/services/runtimeHealthLog', () => ({
  logContextOperation: (...args: unknown[]) => mockLog(...args),
}))
jest.mock('@/modules/assistant-runtime', () => (
  jest.requireActual('@/modules/assistant-runtime/application/assistantConversationKnowledgeContextRuntime')
))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  return { promise: new Promise<T>((yes, no) => { resolve = yes; reject = no }), resolve, reject }
}

function checkCancellation(signal: AbortSignal | undefined) {
  if (signal?.aborted) {
    const error = new Error('Index search was cancelled.')
    error.name = 'AbortError'
    throw error
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  mockColbertSearch.mockResolvedValue([])
  mockAgenticSearch.mockResolvedValue([])
  mockFtsSearch.mockResolvedValue([])
  mockFilterCurrentFtsHits.mockImplementation(async hits => hits)
  mockHybridSearch.mockResolvedValue([])
})
afterEach(() => jest.restoreAllMocks())

const ftsHit: KnowledgeFtsSearchHit = {
  id: 'fts-chunk', retrievalRevision: 'source-1', documentId: 'fts-document',
  title: 'Island notes', content: 'Island notes archive', ordinal: 0,
  rawPath: '/island-notes.txt', score: -4,
}
const ftsInput = { query: 'island notes', limit: 3, ragMode: 'fts' as const, embeddingMode: 'local' as const }

it.each(['primary', 'fallback'] as const)('does not return an FTS hit revoked during attribution on the %s path', async path => {
  const caller = new AbortController()
  mockFtsSearch.mockResolvedValue([ftsHit])
  mockHybridSearch.mockRejectedValueOnce(new Error('Hybrid unavailable'))
  mockMarkFtsHits.mockImplementationOnce(async () => { mockFilterCurrentFtsHits.mockResolvedValueOnce([]) })

  const results = await searchKnowledgeWithFallback({
    ...ftsInput, ragMode: path === 'primary' ? 'fts' : 'hybrid', signal: caller.signal,
  })

  expect(results).toEqual([])
  expect(mockFilterCurrentFtsHits).toHaveBeenCalledWith([ftsHit], { signal: caller.signal })
  expect(mockFtsSearch).toHaveBeenCalledTimes(1)
})

it('retains FTS ranking, scores, and provenance while filtering revoked selected hits', async () => {
  const weak = { ...ftsHit, id: 'weak-chunk', ordinal: 1, score: -1 }
  mockFtsSearch.mockResolvedValue([weak, ftsHit])
  mockFilterCurrentFtsHits.mockResolvedValueOnce([weak])
  const results = await searchKnowledgeWithFallback({ ...ftsInput, limit: 2 })

  expect(results).toEqual([expect.objectContaining({
    id: weak.id, chunkId: weak.id, documentId: weak.documentId, chunkIndex: 1,
    title: weak.title, content: weak.content, excerpt: weak.content, sourceUri: weak.rawPath,
    ftsScore: -1, score: expect.any(Number), similarityScore: expect.any(Number),
  })])
  expect(results[0]).not.toHaveProperty('retrievalRevision')
  expect(mockMarkFtsHits).toHaveBeenCalledWith([weak, ftsHit], { signal: undefined })
  expect(mockFilterCurrentFtsHits).toHaveBeenCalledWith([weak, ftsHit], { signal: undefined })
})

function buildFtsPack(signal: AbortSignal, query = 'Ferry notes?') {
  return runAgenticRag({
    query, conversationTitle: 'Harbor', signal,
    settings: { language: 'en', ragProfile: 'balanced', ragHydeEnabled: false } as Settings,
    memorySources: [{ id: 'memory', type: 'memory', title: 'Preference', content: 'Prefer morning ferries.' }],
    retrieveKnowledge: (variant, limit, options) => searchKnowledgeWithFallback({ ...ftsInput, query: variant, limit, signal: options?.signal }),
    filterCurrentKnowledge: filterCurrentKnowledgeFtsSources,
  })
}

it.each(['revision', 'path'] as const)('discards the old %s before deduplicating same-ID FTS hits', async change => {
  const caller = new AbortController()
  const newer = change === 'revision' ? { ...ftsHit, retrievalRevision: 'source-2' } : { ...ftsHit, rawPath: '/updated.txt' }
  mockFtsSearch.mockResolvedValueOnce([ftsHit]).mockResolvedValueOnce([newer])
  mockFilterCurrentFtsHits.mockImplementation(async hits => hits.length === 1 ? hits : [{ ...newer }])
  const pack = await buildFtsPack(caller.signal)

  expect(mockFilterCurrentFtsHits).toHaveBeenLastCalledWith([ftsHit, newer], { signal: caller.signal })
  expect(mockMarkFtsHits).toHaveBeenCalledTimes(2)
  expect(pack.sources.filter(source => source.type === 'knowledge')).toEqual([
    expect.objectContaining({ id: ftsHit.id, sourceUri: newer.rawPath, queryVariant: 'Harbor: Ferry notes?' }),
  ])
  expect(JSON.stringify(pack)).not.toContain('retrievalRevision')
})

it.each(['revoked', 'read failure'] as const)('keeps memory but excludes unconfirmed knowledge after fan-in: %s', async change => {
  mockFtsSearch.mockResolvedValueOnce([ftsHit])
  mockFilterCurrentFtsHits.mockResolvedValueOnce([ftsHit]).mockResolvedValueOnce([])
  if (change === 'read failure') {
    mockFilterCurrentFtsHits.mockRejectedValueOnce(new Error('storage unavailable'))
    mockLog.mockRejectedValueOnce(new Error('log unavailable'))
  } else mockFilterCurrentFtsHits.mockResolvedValueOnce([])
  const pack = await buildFtsPack(new AbortController().signal)

  expect(pack.sources.map(source => source.id)).toEqual(['memory'])
  expect(JSON.stringify(pack)).not.toContain(ftsHit.content)
  expect(pack.retrievalStats).toMatchObject({ knowledgeCandidates: 0, memoryCandidates: 1 })
  expect(pack.quality).toMatchObject({ sourceCount: 1, candidateCount: 1 })
  expect(mockFtsSearch).toHaveBeenCalledTimes(2)
  expect(mockLog).toHaveBeenCalledTimes(change === 'read failure' ? 1 : 0)
})

it('does not revalidate a single FTS branch or empty batches a second time', async () => {
  mockFtsSearch.mockResolvedValueOnce([ftsHit])
  const caller = new AbortController()
  expect((await buildFtsPack(caller.signal, 'Ferry notes')).sources).toHaveLength(2)
  expect(mockFilterCurrentFtsHits).toHaveBeenCalledTimes(1)
  expect((await buildFtsPack(caller.signal)).sources).toHaveLength(1)
  expect(mockFilterCurrentFtsHits).toHaveBeenCalledTimes(3)
})

it('waits for the combined FTS check and rejects late results after cancellation', async () => {
  const caller = new AbortController(), gate = deferred<void>()
  mockFtsSearch.mockResolvedValue([ftsHit])
  mockFilterCurrentFtsHits.mockImplementation(async hits => {
    if (hits.length > 1) await gate.promise
    return hits
  })
  const pending = buildFtsPack(caller.signal)
  try {
    await new Promise(resolve => setImmediate(resolve))
    expect(mockFilterCurrentFtsHits).toHaveBeenCalledTimes(3)
    caller.abort()
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(mockLog).not.toHaveBeenCalled()
  } finally { gate.resolve(); await Promise.allSettled([pending]) }
})

it('attributes and validates only the FTS candidates selected by the ranker', async () => {
  const weak = { ...ftsHit, id: 'weak-chunk', ordinal: 1, score: -1 }
  mockFtsSearch.mockResolvedValue([weak, ftsHit])
  const results = await searchKnowledgeWithFallback({ ...ftsInput, limit: 1 })

  expect(results.map(hit => hit.id)).toEqual([ftsHit.id])
  expect(mockMarkFtsHits).toHaveBeenCalledWith([ftsHit], { signal: undefined })
  expect(mockFilterCurrentFtsHits).toHaveBeenCalledWith([ftsHit], { signal: undefined })
})

it('preserves ranker order when storage retains all FTS candidates in their original order', async () => {
  const weak = { ...ftsHit, id: 'weak-chunk', ordinal: 1, score: -1 }
  mockFtsSearch.mockResolvedValue([weak, ftsHit])
  const results = await searchKnowledgeWithFallback({ ...ftsInput, limit: 2 })
  expect(results.map(hit => hit.id)).toEqual([ftsHit.id, weak.id])
})

it('rejects cancellation during final FTS source validation without starting fallback', async () => {
  const caller = new AbortController(), started = deferred<void>(), gate = deferred<void>()
  mockFtsSearch.mockResolvedValue([ftsHit])
  mockFilterCurrentFtsHits.mockImplementationOnce(async () => { started.resolve(); await gate.promise; return [ftsHit] })
  const pending = searchKnowledgeWithFallback({ ...ftsInput, signal: caller.signal })
  try {
    await started.promise
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    caller.abort()
    gate.resolve()
    await cancelled
    expect(mockFtsSearch).toHaveBeenCalledTimes(1)
    expect(mockLog).not.toHaveBeenCalled()
  } finally { gate.resolve(); await Promise.allSettled([pending]) }
})

it.each(['on entry', 'while waiting'] as const)('releases the local permit when FTS failure logging is cancelled %s', async timing => {
  const resources = createExecutionResources(), caller = new AbortController()
  const started = deferred<void>(), logging = deferred<void>()
  mockFtsSearch.mockRejectedValueOnce(new Error('FTS unavailable'))
  mockLog.mockImplementationOnce(() => {
    if (timing === 'on entry') caller.abort()
    started.resolve()
    return logging.promise
  })
  const search = resources.runLocal(caller.signal, () => searchKnowledgeWithFallback({ ...ftsInput, signal: caller.signal }))
  const outcome = Promise.allSettled([search])
  await started.promise
  const nextWork = jest.fn(async () => undefined)
  const next = resources.runLocal(new AbortController().signal, nextWork)
  try {
    if (timing === 'while waiting') {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(mockFtsSearch).toHaveBeenCalledTimes(1)
      expect(nextWork).not.toHaveBeenCalled()
      caller.abort()
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(nextWork).toHaveBeenCalledTimes(1)
    await expect(outcome).resolves.toMatchObject([{ status: 'rejected', reason: { name: 'AbortError' } }])
    expect(mockFtsSearch).toHaveBeenCalledTimes(1)
  } finally {
    logging.reject(new Error('Late log failure'))
    await Promise.allSettled([search, next])
  }
})

it('waits for diagnostics before FTS retry and removes listeners after both failed and successful logging', async () => {
  const caller = new AbortController(), started = deferred<void>(), logging = deferred<void>()
  const added = jest.spyOn(caller.signal, 'addEventListener')
  const removed = jest.spyOn(caller.signal, 'removeEventListener')
  mockFtsSearch.mockRejectedValueOnce(new Error('FTS unavailable')).mockResolvedValueOnce([ftsHit])
  mockLog.mockImplementationOnce(() => { started.resolve(); return logging.promise })
  const search = searchKnowledgeWithFallback({ ...ftsInput, signal: caller.signal })
  try {
    await started.promise
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockFtsSearch).toHaveBeenCalledTimes(1)
    logging.reject(new Error('Log unavailable'))
    await expect(search).resolves.toMatchObject([{ id: ftsHit.id }])
    expect(mockLog.mock.calls.map(([event]) => event.detail)).toEqual(['fts_search_failed', 'fts_fallback_applied'])
    for (const [event, listener] of added.mock.calls) {
      if (event === 'abort') expect(removed).toHaveBeenCalledWith('abort', listener)
    }
  } finally { logging.resolve(); await Promise.allSettled([search]) }
})

it('does not return unvalidated FTS sources when final validation fails on both attempts', async () => {
  const failure = new Error('Canonical read failed')
  mockFtsSearch.mockResolvedValue([ftsHit])
  mockFilterCurrentFtsHits.mockRejectedValue(failure)
  await expect(searchKnowledgeWithFallback(ftsInput)).rejects.toBe(failure)
  expect(mockFtsSearch).toHaveBeenCalledTimes(2)
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ detail: 'fts_search_failed', error: failure }))
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ detail: 'fts_fallback_failed', error: failure }))
})

it.each(['miss', 'failure'] as const)('distinguishes a retrieval %s in the ordinary conversation trace', async outcome => {
  const failure = new Error('Canonical read failed')
  if (outcome === 'failure') {
    mockFtsSearch.mockResolvedValue([ftsHit])
    mockFilterCurrentFtsHits.mockRejectedValue(failure)
  }
  const recordTrace = jest.fn()
  const runtime = createAssistantConversationKnowledgeContextRuntime({
    async retrieve() {
      return { sources: await searchKnowledgeWithFallback(ftsInput), prompt: '' }
    },
    createEmptyContext: () => ({ sources: [], prompt: '' }),
    isCancellation: (_error: unknown, signal: AbortSignal) => signal.aborted,
    now: () => 1,
    traceId: (prefix: string) => prefix,
    buildTrace: (value: unknown) => value,
    completeTrace: (value: unknown) => value,
    recordTrace,
    translate: (key: string) => key,
  })

  const result = await runtime.resolveContext({
    conversationId: 'conversation', assistantMessageId: 'response',
    conversation: {}, userMessage: { content: 'island notes' },
    settings: { knowledgeEnabled: true }, signal: new AbortController().signal,
  })

  expect(recordTrace.mock.calls.map(([entry]) => entry.trace.status))
    .toEqual(['running', outcome === 'failure' ? 'error' : 'done'])
  if (outcome === 'failure') {
    expect(result).toEqual({ kind: 'failed', reason: 'retrieval_failed', context: { sources: [], prompt: '' } })
    expect(recordTrace.mock.calls.at(-1)?.[0].trace.content).toBe(failure.message)
  } else {
    expect(result).toMatchObject({ kind: 'ready', counts: { sourceCount: 0 } })
    expect(recordTrace.mock.calls.at(-1)?.[0].trace.content).toBe('chatRunner.trace.contextNoHits')
  }
})

it.each(['resolves', 'rejects'] as const)('releases a cancelled local retrieval while its diagnostic later %s', async completion => {
  const caller = new AbortController(), started = deferred<void>(), diagnostic = deferred<void>()
  const resources = createExecutionResources()
  const addListener = jest.spyOn(caller.signal, 'addEventListener')
  const removeListener = jest.spyOn(caller.signal, 'removeEventListener')
  mockFtsSearch.mockRejectedValueOnce(new Error('FTS read failed'))
  mockLog.mockImplementationOnce(() => { started.resolve(); return diagnostic.promise })
  const pending = resources.runLocal(caller.signal, () => searchKnowledgeWithFallback({ ...ftsInput, signal: caller.signal }))
  let following: Promise<void> | undefined
  let entered = false
  try {
    await started.promise
    following = resources.runLocal(new AbortController().signal, async () => { entered = true })
    const outcome = pending.then(() => undefined, error => error)
    caller.abort()
    expect(await Promise.race([
      outcome, new Promise(resolve => setImmediate(() => resolve('still waiting for diagnostics'))),
    ])).toMatchObject({ name: 'AbortError' })
    await following
    expect(entered).toBe(true)
    expect(mockFtsSearch).toHaveBeenCalledTimes(1)
    expect(mockLog).toHaveBeenCalledTimes(1)
    const listener = addListener.mock.calls.find(([type]) => type === 'abort')![1]
    expect(removeListener).toHaveBeenCalledWith('abort', listener)
  } finally {
    if (completion === 'resolves') diagnostic.resolve()
    else diagnostic.reject(new Error('Late diagnostic failure'))
    await Promise.allSettled([pending, following])
  }
  expect(mockFtsSearch).toHaveBeenCalledTimes(1)
  expect(mockHybridSearch).not.toHaveBeenCalled()
})

it('passes the exact selection to both indexes before ranking and still filters returned results', async () => {
  const knowledgeScope = buildExactKnowledgeScope(['selected'])
  mockAgenticSearch.mockResolvedValueOnce([{
    id: 'unrelated', type: 'knowledge', documentId: 'other', title: 'Selected notes',
    content: 'selected notes', excerpt: 'selected notes', score: 0.8, retrievalMode: 'vector', sourceReason: 'raptor-summary',
  }])
  const results = await searchAgenticKnowledgeWithScope({
    query: 'selected notes', limit: 3, techniques: ['raptor', 'graphrag', 'colbert'], knowledgeScope,
  })
  expect(mockColbertSearch).toHaveBeenCalledWith(expect.objectContaining({ knowledgeScope }))
  expect(mockAgenticSearch).toHaveBeenCalledWith(expect.objectContaining({ knowledgeScope }))
  expect(results).toEqual([])
  expect(mockLog).not.toHaveBeenCalled()
})

it('cancels blocked Agentic work after ColBERT fails without aborting the caller or replacing the diagnostic', async () => {
  const caller = new AbortController(), blockedRead = deferred<void>()
  const addListener = jest.spyOn(caller.signal, 'addEventListener')
  const removeListener = jest.spyOn(caller.signal, 'removeEventListener')
  const started = deferred<SqliteKnowledgeAgenticSearchInput>()
  const colbert = deferred<readonly KnowledgeColbertSearchHit[]>()
  const onEmbeddingResolved = jest.fn(), readGraph = jest.fn()
  const failure = new Error('ColBERT read failed')
  mockColbertSearch.mockReturnValueOnce(colbert.promise)
  mockAgenticSearch.mockImplementationOnce(async input => {
    started.resolve(input)
    await blockedRead.promise
    checkCancellation(input.signal)
    input.onEmbeddingResolved?.({ source: 'local-hash', reason: 'agentic_local_hash' })
    readGraph()
    await mockMarkFtsHits()
    return []
  })

  const search = searchAgenticKnowledgeWithScope({
    query: 'scoped notes', limit: 4, techniques: ['colbert', 'raptor', 'graphrag'],
    signal: caller.signal, onEmbeddingResolved,
  })
  const sibling = await started.promise
  colbert.reject(failure)
  const results = await search
  const abortedBeforeRelease = sibling.signal?.aborted
  blockedRead.resolve()
  await Promise.allSettled([mockAgenticSearch.mock.results[0].value])

  expect(results).toEqual([])
  expect(abortedBeforeRelease).toBe(true)
  expect(caller.signal.aborted).toBe(false)
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({
    status: 'error', detail: 'agentic_search_failed', reason: 'empty_result_fallback', error: failure,
  }))
  for (const [event, listener] of addListener.mock.calls) {
    if (event === 'abort') expect(removeListener).toHaveBeenCalledWith('abort', listener)
  }
  expect(onEmbeddingResolved).not.toHaveBeenCalled()
  expect(readGraph).not.toHaveBeenCalled()
  expect(mockMarkFtsHits).not.toHaveBeenCalled()
})

it('cancels blocked ColBERT work after Agentic fails even without a caller signal', async () => {
  const blockedRead = deferred<void>(), started = deferred<KnowledgeColbertSearchInput>()
  const agentic = deferred<readonly KnowledgeAgenticSearchHit[]>()
  const readRemainingChunks = jest.fn(), failure = new Error('GraphRAG read failed')
  mockAgenticSearch.mockReturnValueOnce(agentic.promise)
  mockColbertSearch.mockImplementationOnce(async input => {
    started.resolve(input)
    await blockedRead.promise
    checkCancellation(input.signal)
    readRemainingChunks()
    return []
  })

  const search = searchAgenticKnowledgeWithScope({ query: 'scoped notes', limit: 4, techniques: ['colbert', 'graphrag'] })
  const sibling = await started.promise
  agentic.reject(failure)
  const results = await search
  const abortedBeforeRelease = sibling.signal?.aborted
  blockedRead.resolve()
  await Promise.allSettled([mockColbertSearch.mock.results[0].value])

  expect(results).toEqual([])
  expect(abortedBeforeRelease).toBe(true)
  expect(readRemainingChunks).not.toHaveBeenCalled()
  expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ error: failure, detail: 'agentic_search_failed' }))
})

it('forwards caller cancellation to both blocked indexes and rejects without reporting an index failure', async () => {
  const caller = new AbortController(), blockedRead = deferred<void>()
  const colbertStarted = deferred<KnowledgeColbertSearchInput>(), agenticStarted = deferred<SqliteKnowledgeAgenticSearchInput>()
  const onEmbeddingResolved = jest.fn(), cancellation = new Error('Caller stopped retrieval')
  mockColbertSearch.mockImplementationOnce(async input => {
    colbertStarted.resolve(input)
    await blockedRead.promise
    checkCancellation(input.signal)
    return []
  })
  mockAgenticSearch.mockImplementationOnce(async input => {
    agenticStarted.resolve(input)
    await blockedRead.promise
    checkCancellation(input.signal)
    input.onEmbeddingResolved?.({ source: 'local-hash' })
    await mockMarkFtsHits()
    return []
  })

  const search = searchAgenticKnowledgeWithScope({
    query: 'scoped notes', limit: 4, techniques: ['colbert', 'raptor'], signal: caller.signal, onEmbeddingResolved,
  })
  const [colbert, agentic] = await Promise.all([colbertStarted.promise, agenticStarted.promise])
  const cancelled = expect(search).rejects.toMatchObject({ name: 'AbortError' })
  caller.abort(cancellation)
  blockedRead.resolve()
  await cancelled
  await Promise.allSettled([mockColbertSearch.mock.results[0].value, mockAgenticSearch.mock.results[0].value])

  expect(colbert.signal?.aborted).toBe(true)
  expect(agentic.signal?.aborted).toBe(true)
  expect(colbert.signal?.reason).toBe(cancellation)
  expect(agentic.signal?.reason).toBe(cancellation)
  expect(onEmbeddingResolved).not.toHaveBeenCalled()
  expect(mockMarkFtsHits).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
})

it('returns both successful indexes and releases cancellation listeners before later caller cancellation', async () => {
  const caller = new AbortController()
  const addListener = jest.spyOn(caller.signal, 'addEventListener')
  const removeListener = jest.spyOn(caller.signal, 'removeEventListener')
  mockColbertSearch.mockResolvedValueOnce([{
    id: 'colbert-chunk', chunkId: 'colbert-chunk', documentId: 'document', type: 'knowledge',
    title: 'Scoped notes', content: 'scoped notes', excerpt: 'scoped notes', ordinal: 0,
    createdAt: 1, rawPath: '/notes.txt', score: 0.8, similarityScore: 0.8,
    retrievalMode: 'hybrid', retrievalStage: 'colbert-lite', sourceReason: 'colbert-token-maxsim',
  }])
  mockAgenticSearch.mockResolvedValueOnce([{
    id: 'graph-chunk', chunkId: 'graph-chunk', documentId: 'document', type: 'knowledge',
    title: 'Scoped notes', content: 'scoped notes', excerpt: 'scoped notes', sourceUri: 'file:///notes.txt',
    score: 0.7, retrievalMode: 'hybrid', retrievalStage: 'graphrag', sourceReason: 'graphrag-entity',
  }])

  const results = await searchAgenticKnowledgeWithScope({
    query: 'scoped notes', limit: 4, techniques: ['colbert', 'graphrag'], signal: caller.signal,
  })

  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'colbert-chunk', sourceUri: '/notes.txt' }),
    expect.objectContaining({ id: 'graph-chunk', sourceUri: 'file:///notes.txt' }),
  ]))
  expect(results).toHaveLength(2)
  for (const [event, listener] of addListener.mock.calls) {
    if (event === 'abort') expect(removeListener).toHaveBeenCalledWith('abort', listener)
  }
  caller.abort()
  expect(mockColbertSearch.mock.calls[0][0].signal?.aborted).toBe(false)
  expect(mockAgenticSearch.mock.calls[0][0].signal?.aborted).toBe(false)
  expect(mockLog).not.toHaveBeenCalled()
})

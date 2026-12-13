import { searchAgenticKnowledgeWithScope } from './knowledgeRetrievalRuntime'
import { buildExactKnowledgeScope } from '@/modules/knowledge/domain/knowledgeScope'
import type {
  KnowledgeColbertSearchHit,
  KnowledgeColbertSearchInput,
} from '@/modules/knowledge/adapters/sqliteKnowledgeColbertIndex'
import type {
  KnowledgeAgenticSearchHit,
  SqliteKnowledgeAgenticSearchInput,
} from '@/modules/knowledge/adapters/sqliteKnowledgeAgenticIndex'

const mockColbertSearch = jest.fn<Promise<readonly KnowledgeColbertSearchHit[]>, [KnowledgeColbertSearchInput]>()
const mockAgenticSearch = jest.fn<Promise<readonly KnowledgeAgenticSearchHit[]>, [SqliteKnowledgeAgenticSearchInput]>()
const mockMarkFtsHits = jest.fn(), mockLog = jest.fn()

jest.mock('@/modules/knowledge', () => ({
  ...jest.requireActual('@/modules/knowledge/adapters/indexedKnowledgeSearch'),
  ...jest.requireActual('@/modules/knowledge/application/knowledgeRetrievalUseCase'),
  ...jest.requireActual('@/modules/knowledge/domain/retrievalReranking'),
}))
jest.mock('./knowledgeRepository', () => ({
  knowledgeColbertIndex: { search: (...args: [KnowledgeColbertSearchInput]) => mockColbertSearch(...args) },
  knowledgeAgenticIndex: { search: (...args: [SqliteKnowledgeAgenticSearchInput]) => mockAgenticSearch(...args) },
  knowledgeHybridIndex: {},
  knowledgeRepository: { markFtsHits: (...args: unknown[]) => mockMarkFtsHits(...args) },
}))
jest.mock('@/services/runtimeHealthLog', () => ({
  logContextOperation: (...args: unknown[]) => mockLog(...args),
}))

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
})
afterEach(() => jest.restoreAllMocks())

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

import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { applySqliteMigrations } from '@/platform/storage'
import type {
  KnowledgeChunkHitReference,
  KnowledgeFtsSearchHit,
  KnowledgeFtsSearchInput,
  KnowledgeRepositoryOperationOptions,
} from '../contracts'
import { createKnowledgeQueryEmbeddingUseCase } from '../application/knowledgeQueryEmbedding'
import { createKnowledgeRetrievalUseCase } from '../application/knowledgeRetrievalUseCase'
import {
  createSqliteKnowledgeHybridIndex,
  KnowledgeHybridIndexCancelledError,
} from './sqliteKnowledgeHybridIndex'

jest.mock('@/core', () => ({ systemClock: { now: () => 1 } }))
jest.mock('@/platform/storage', () => ({ applySqliteMigrations: jest.fn(async () => undefined) }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flushWork = () => new Promise<void>(resolve => setImmediate(resolve))
const embedding = { embedding: [1, 0], model: 'fixture-model' }
const chunk = {
  id: 'chunk-1', retrievalRevision: 'revision-1', documentId: 'document-1',
  title: 'Island notes', content: 'Island memory', ordinal: 0, chunkIndex: 0,
  createdAt: 1, embeddingJson: 'broken', source: 'provider', model: embedding.model,
}
const inventory = { upperId: chunk.id, hasOnnx: 0, hasProvider: 1 }
type Provider = { id: string }

function fixture() {
  const controller = new AbortController()
  const input = {
    query: 'island memory', limit: 4, embeddingMode: 'provider' as const,
    provider: { id: 'fixture-provider' }, signal: controller.signal,
  }
  const readInventory = jest.fn(async () => inventory)
  const readRows = jest.fn(async (_sql: string, _parameters?: readonly SqliteValue[]): Promise<readonly Record<string, unknown>[]> => [chunk])
  const run = jest.fn(async (_sql: string, _parameters?: readonly SqliteValue[]) => ({ changes: 1, lastInsertRowId: 1 }))
  const database: SqliteDatabase = {
    async exec() {},
    run,
    async getFirst<Row extends object>(sql: string) {
      if (sql.includes('MAX(c.id)')) return await readInventory() as Row
      if (sql.includes('SELECT id FROM knowledge_chunks')) return { id: chunk.id } as Row
      throw new Error(`Unexpected single-row query: ${sql}`)
    },
    async getAll<Row extends object>(sql: string, parameters?: readonly SqliteValue[]) {
      return await readRows(sql, parameters) as readonly Row[]
    },
    async transaction<Value>(work: (transaction: SqliteExecutor) => Promise<Value>) { return work(database) },
  }
  const unused = () => { throw new Error('Unexpected repository operation.') }
  const repository = {
    loadSnapshot: unused, prepareReplacementSnapshot: unused, saveDocument: unused,
    listChunks: unused, deleteDocument: unused, clearDocuments: unused,
    updateDocumentStatus: unused, replaceSnapshot: unused,
    listDocuments: jest.fn(async () => []),
    searchFts: jest.fn(async (_input: KnowledgeFtsSearchInput): Promise<readonly KnowledgeFtsSearchHit[]> => []),
    markFtsHits: jest.fn(async (_hits: readonly KnowledgeChunkHitReference[], _options?: KnowledgeRepositoryOperationOptions) => undefined),
  }
  const embedWithProvider = jest.fn(async (_input: { query: string; provider: Provider; signal?: AbortSignal }) => embedding)
  const queryEmbedding = createKnowledgeQueryEmbeddingUseCase<Provider>({
    async embedWithOnnx() { return null },
    embedWithProvider,
    async notifyProviderUnsupported() {},
  })
  const getDatabase = jest.fn(async () => database)
  const index = createSqliteKnowledgeHybridIndex({ get: getDatabase }, {
    repository, queryEmbedding, cacheTtlMs: 0,
    resolveProviderEmbeddingState: () => ({ configured: true, supportsEmbeddings: true }),
  })
  return { controller, input, readInventory, readRows, run, repository, embedWithProvider, getDatabase, index }
}

it.each(['inventory', 'embedding', 'page'] as const)(
  'stops a delayed vector %s after FTS fallback without waiting for uninterruptible work',
  async stage => {
    const f = fixture()
    const started = deferred<void>()
    const gate = deferred<void>()
    const fts = deferred<readonly KnowledgeFtsSearchHit[]>()
    const onEmbeddingResolved = jest.fn()
    const failure = new Error('FTS read failed')
    f.repository.searchFts.mockReturnValueOnce(fts.promise)
    if (stage === 'inventory') {
      f.readInventory.mockImplementationOnce(async () => { started.resolve(); await gate.promise; return inventory })
    } else if (stage === 'embedding') {
      f.embedWithProvider.mockImplementationOnce(async () => { started.resolve(); await gate.promise; return embedding })
    } else {
      f.readRows.mockImplementationOnce(async () => { started.resolve(); await gate.promise; return [chunk] })
    }
    const fallback = jest.fn(async () => [{ id: 'fallback', title: 'FTS fallback' }])
    const report = jest.fn()
    const retrieval = createKnowledgeRetrievalUseCase<{ id: string; title: string }, Provider>({
      searchFts: fallback, report,
      indexedSearch: { searchHybrid: f.index.searchHybrid, async searchAgentic() { return [] } },
    })
    const search = retrieval.searchWithFallback({ ...f.input, ragMode: 'hybrid', onEmbeddingResolved })
    try {
      await started.promise
      fts.reject(failure)
      await expect(search).resolves.toEqual([{ id: 'fallback', title: 'FTS fallback' }])
      const branchSignal = f.repository.searchFts.mock.calls[0][0].signal
      expect(branchSignal).not.toBe(f.controller.signal)
      expect(branchSignal?.aborted).toBe(true)
      expect(branchSignal?.reason).toBe(failure)
      expect(f.controller.signal.aborted).toBe(false)
      expect(fallback).toHaveBeenCalledWith(f.input.query, f.input.limit, { signal: f.controller.signal, knowledgeScope: undefined })
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ detail: 'hybrid_search_failed', error: failure }))

      gate.resolve()
      await flushWork()
      expect(f.embedWithProvider).toHaveBeenCalledTimes(stage === 'inventory' ? 0 : 1)
      expect(onEmbeddingResolved).toHaveBeenCalledTimes(stage === 'page' ? 1 : 0)
      expect(f.readRows).toHaveBeenCalledTimes(stage === 'page' ? 1 : 0)
      expect(f.run).not.toHaveBeenCalled()
      expect(f.repository.markFtsHits).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      fts.resolve([])
      await Promise.allSettled([search])
    }
  },
)

it('preserves a vector failure and cancels an uninterruptible FTS read', async () => {
  const f = fixture()
  const fts = deferred<readonly KnowledgeFtsSearchHit[]>()
  const failure = new Error('Vector inventory failed')
  f.repository.searchFts.mockReturnValueOnce(fts.promise)
  f.readInventory.mockRejectedValueOnce(failure)
  const search = f.index.searchHybrid(f.input)
  try {
    await expect(search).rejects.toBe(failure)
    const branchSignal = f.repository.searchFts.mock.calls[0][0].signal
    expect(branchSignal?.aborted).toBe(true)
    expect(branchSignal?.reason).toBe(failure)
    expect(f.controller.signal.aborted).toBe(false)
    fts.reject(new Error('Late FTS failure'))
    await flushWork()
    expect(f.embedWithProvider).not.toHaveBeenCalled()
    expect(f.repository.markFtsHits).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
  } finally {
    fts.resolve([])
    await Promise.allSettled([search])
  }
})

it('handles a synchronously throwing FTS port without leaving its vector sibling active', async () => {
  const f = fixture()
  const gate = deferred<typeof inventory>()
  const failure = new Error('Synchronous FTS failure')
  f.readInventory.mockReturnValueOnce(gate.promise)
  f.repository.searchFts.mockImplementationOnce(() => { throw failure })
  const search = f.index.searchHybrid(f.input)
  try {
    await expect(search).rejects.toBe(failure)
    expect(f.repository.searchFts.mock.calls[0][0].signal?.reason).toBe(failure)
    expect(f.controller.signal.aborted).toBe(false)
    gate.resolve(inventory)
    await flushWork()
    expect(f.embedWithProvider).not.toHaveBeenCalled()
    expect(f.readRows).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
  } finally {
    gate.resolve(inventory)
    await Promise.allSettled([search])
  }
})

it.each(['before-call', 'during-inventory-start'] as const)('handles cancellation %s without unhandled read rejection', async timing => {
  const f = fixture()
  const reason = new Error('Caller cancelled')
  if (timing === 'before-call') {
    f.controller.abort(reason)
  } else {
    f.readInventory.mockImplementationOnce(async () => {
      f.controller.abort(reason)
      throw new Error('Already-dispatched inventory failed')
    })
  }
  await expect(f.index.searchHybrid(f.input)).rejects.toBeInstanceOf(KnowledgeHybridIndexCancelledError)
  await flushWork()
  expect(f.repository.listDocuments).toHaveBeenCalledTimes(timing === 'before-call' ? 0 : 1)
  expect(f.repository.searchFts).not.toHaveBeenCalled()
  expect(f.embedWithProvider).not.toHaveBeenCalled()
  expect(f.readRows).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
})

it('forwards caller cancellation and its reason to both branches and releases its listener', async () => {
  const f = fixture()
  const started = deferred<void>()
  const gate = deferred<void>()
  const fts = deferred<readonly KnowledgeFtsSearchHit[]>()
  const add = jest.spyOn(f.controller.signal, 'addEventListener')
  const remove = jest.spyOn(f.controller.signal, 'removeEventListener')
  f.repository.searchFts.mockReturnValueOnce(fts.promise)
  f.readInventory.mockImplementationOnce(async () => { started.resolve(); await gate.promise; return inventory })
  const search = f.index.searchHybrid(f.input)
  try {
    await started.promise
    const reason = new Error('Caller stopped retrieval')
    f.controller.abort(reason)
    await expect(search).rejects.toBeInstanceOf(KnowledgeHybridIndexCancelledError)
    const branchSignal = f.repository.searchFts.mock.calls[0][0].signal
    expect(branchSignal?.reason).toBe(reason)
    expect(branchSignal?.aborted).toBe(true)
    expect(add).toHaveBeenCalledTimes(2)
    for (const [, listener] of add.mock.calls) {
      expect(remove).toHaveBeenCalledWith('abort', listener)
    }
    gate.resolve()
    fts.resolve([])
    await flushWork()
    expect(f.embedWithProvider).not.toHaveBeenCalled()
    expect(f.readRows).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
  } finally {
    gate.resolve()
    fts.resolve([])
    await Promise.allSettled([search])
  }
})

it('keeps successful embedding callbacks and hit attribution and removes the caller link', async () => {
  const f = fixture()
  const onEmbeddingResolved = jest.fn()
  f.readRows.mockResolvedValue([{ ...chunk, embeddingJson: '[1,0]' }])
  const result = await f.index.searchHybrid({ ...f.input, onEmbeddingResolved })
  expect(result).toEqual([expect.objectContaining({ id: chunk.id, vectorScore: 1 })])
  expect(onEmbeddingResolved).toHaveBeenCalledTimes(1)
  expect(onEmbeddingResolved).toHaveBeenCalledWith({ source: 'provider' })
  const branchSignal = f.repository.searchFts.mock.calls[0][0].signal
  expect(f.embedWithProvider.mock.calls[0][0].signal).toBe(branchSignal)
  expect(f.repository.markFtsHits).toHaveBeenCalledWith(
    [{ id: chunk.id, retrievalRevision: chunk.retrievalRevision }], { signal: f.controller.signal },
  )
  f.controller.abort(new Error('Unrelated later cancellation'))
  expect(branchSignal?.aborted).toBe(false)
  expect(f.run).not.toHaveBeenCalled()
})

it('isolates a failed query from a concurrent query sharing the caller signal and initialization', async () => {
  const f = fixture()
  const failedFts = deferred<readonly KnowledgeFtsSearchHit[]>()
  const failedStarted = deferred<AbortSignal | undefined>()
  const healthyStarted = deferred<AbortSignal | undefined>()
  const failedGate = deferred<void>()
  const healthyGate = deferred<void>()
  const failedNotice = jest.fn()
  const healthyNotice = jest.fn()
  f.repository.searchFts.mockImplementation(async input => input.query === 'failed' ? failedFts.promise : [])
  f.readRows.mockResolvedValue([{ ...chunk, embeddingJson: '[1,0]' }])
  f.embedWithProvider.mockImplementation(async input => {
    if (input.query === 'failed') {
      failedStarted.resolve(input.signal)
      await failedGate.promise
    } else {
      healthyStarted.resolve(input.signal)
      await healthyGate.promise
    }
    return embedding
  })
  const failed = f.index.searchHybrid({ ...f.input, query: 'failed', onEmbeddingResolved: failedNotice })
  const healthy = f.index.searchHybrid({ ...f.input, query: 'healthy', onEmbeddingResolved: healthyNotice })
  try {
    const [failedSignal, healthySignal] = await Promise.all([failedStarted.promise, healthyStarted.promise])
    const failure = new Error('Only one FTS query failed')
    failedFts.reject(failure)
    await expect(failed).rejects.toBe(failure)
    expect(failedSignal?.aborted).toBe(true)
    expect(failedSignal?.reason).toBe(failure)
    expect(healthySignal?.aborted).toBe(false)
    expect(f.controller.signal.aborted).toBe(false)
    expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)

    healthyGate.resolve()
    await expect(healthy).resolves.toEqual([expect.objectContaining({ id: chunk.id, vectorScore: 1 })])
    const completedReads = [...f.readRows.mock.calls]
    failedGate.resolve()
    await flushWork()
    expect(failedNotice).not.toHaveBeenCalled()
    expect(healthyNotice).toHaveBeenCalledTimes(1)
    expect(f.repository.markFtsHits).toHaveBeenCalledTimes(1)
    expect(f.readRows.mock.calls).toEqual(completedReads)
    expect(f.run).not.toHaveBeenCalled()
  } finally {
    failedFts.resolve([])
    failedGate.resolve()
    healthyGate.resolve()
    await Promise.allSettled([failed, healthy])
  }
})

it('keeps shared initialization available when its first caller cancels', async () => {
  const f = fixture()
  const started = deferred<void>()
  const gate = deferred<void>()
  const healthyCaller = new AbortController()
  f.repository.listDocuments.mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return []
  })
  f.readRows.mockResolvedValue([{ ...chunk, embeddingJson: '[1,0]' }])
  const cancelled = f.index.searchHybrid(f.input)
  const healthy = f.index.searchHybrid({ ...f.input, signal: healthyCaller.signal })
  const results = Promise.allSettled([cancelled, healthy])
  try {
    await started.promise
    f.controller.abort(new Error('First caller cancelled during initialization'))
    await expect(cancelled).rejects.toBeInstanceOf(KnowledgeHybridIndexCancelledError)
    expect(f.repository.searchFts).not.toHaveBeenCalled()
    expect(f.getDatabase).not.toHaveBeenCalled()
    gate.resolve()
    await expect(healthy).resolves.toEqual([expect.objectContaining({ id: chunk.id, vectorScore: 1 })])
    expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
    expect(healthyCaller.signal.aborted).toBe(false)
    expect(f.repository.searchFts).toHaveBeenCalledTimes(1)
  } finally {
    gate.resolve()
    await results
  }
})

it('retains completed initialization when a caller cancels while acquiring it', async () => {
  const f = fixture()
  const cancelledCaller = new AbortController()
  f.readRows.mockResolvedValue([{ ...chunk, embeddingJson: '[1,0]' }])
  await f.index.searchHybrid(f.input)

  const cancelled = f.index.searchHybrid({ ...f.input, signal: cancelledCaller.signal })
  cancelledCaller.abort(new Error('Caller cancelled while acquiring the ready database'))
  await expect(cancelled).rejects.toBeInstanceOf(KnowledgeHybridIndexCancelledError)
  await expect(f.index.searchHybrid(f.input)).resolves.toEqual([expect.objectContaining({ id: chunk.id, vectorScore: 1 })])
  expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
  expect(f.repository.searchFts).toHaveBeenCalledTimes(2)
})

it.each(['repository', 'provider', 'migrations'] as const)(
  'consumes a late shared %s failure after all callers cancel and retries initialization',
  async stage => {
    const f = fixture()
    const started = deferred<void>()
    const gate = deferred<void>()
    const otherCaller = new AbortController()
    const failure = new Error(`Shared ${stage} initialization failed`)
    const failInitialization = async () => {
      started.resolve()
      await gate.promise
      throw failure
    }
    if (stage === 'repository') {
      f.repository.listDocuments.mockImplementationOnce(failInitialization)
    } else if (stage === 'provider') {
      f.getDatabase.mockImplementationOnce(failInitialization)
    } else {
      jest.mocked(applySqliteMigrations).mockImplementationOnce(failInitialization)
    }
    f.readRows.mockResolvedValue([{ ...chunk, embeddingJson: '[1,0]' }])
    const first = f.index.searchHybrid(f.input)
    const other = f.index.searchHybrid({ ...f.input, signal: otherCaller.signal })
    const results = Promise.allSettled([first, other])
    try {
      await started.promise
      f.controller.abort(new Error('First caller stopped'))
      otherCaller.abort(new Error('Other caller stopped'))
      await expect(first).rejects.toBeInstanceOf(KnowledgeHybridIndexCancelledError)
      await expect(other).rejects.toBeInstanceOf(KnowledgeHybridIndexCancelledError)
      expect(f.repository.searchFts).not.toHaveBeenCalled()

      gate.resolve()
      await flushWork()
      expect(f.repository.searchFts).not.toHaveBeenCalled()
      expect(f.embedWithProvider).not.toHaveBeenCalled()
      expect(f.readRows).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()

      await expect(f.index.searchHybrid({ ...f.input, signal: new AbortController().signal }))
        .resolves.toEqual([expect.objectContaining({ id: chunk.id, vectorScore: 1 })])
      expect(f.repository.listDocuments).toHaveBeenCalledTimes(2)
      expect(f.getDatabase).toHaveBeenCalledTimes(stage === 'repository' ? 1 : 2)
    } finally {
      gate.resolve()
      await results
      jest.mocked(applySqliteMigrations).mockReset().mockResolvedValue(undefined)
    }
  },
)

it('preserves a shared initialization failure for active callers and permits a signal-free retry', async () => {
  const f = fixture()
  const gate = deferred<void>()
  const otherCaller = new AbortController()
  const failure = new Error('Canonical repository initialization failed')
  f.repository.listDocuments.mockImplementationOnce(async () => { await gate.promise; throw failure })
  const first = f.index.searchHybrid(f.input)
  const other = f.index.searchHybrid({ ...f.input, signal: otherCaller.signal })
  const results = Promise.allSettled([first, other])
  gate.resolve()
  await expect(first).rejects.toBe(failure)
  await expect(other).rejects.toBe(failure)
  await results
  expect(f.controller.signal.aborted).toBe(false)
  expect(otherCaller.signal.aborted).toBe(false)
  expect(f.repository.searchFts).not.toHaveBeenCalled()

  await expect(f.index.clearCache()).resolves.toBeUndefined()
  await expect(f.index.clearCache()).resolves.toBeUndefined()
  expect(f.repository.listDocuments).toHaveBeenCalledTimes(2)
  expect(f.getDatabase).toHaveBeenCalledTimes(1)
  expect(f.run).toHaveBeenCalledTimes(2)
})

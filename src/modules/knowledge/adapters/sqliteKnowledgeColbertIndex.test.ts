import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { applySqliteMigrations } from '@/platform/storage'
import {
  createSqliteKnowledgeColbertIndex,
  KnowledgeColbertIndexCancelledError,
} from './sqliteKnowledgeColbertIndex'

jest.mock('@/core', () => ({ systemClock: { now: () => 1 } }))
jest.mock('@/platform/storage', () => ({ applySqliteMigrations: jest.fn(async () => undefined) }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

const flushWork = () => new Promise<void>(resolve => setImmediate(resolve))
const chunk = {
  id: 'chunk-1', documentId: 'document-1', title: 'Island notes',
  content: 'Island memory', ordinal: 0, chunkIndex: 0, createdAt: 1,
}

function fixture() {
  const controller = new AbortController()
  const input = { query: 'island memory', limit: 4, signal: controller.signal }
  const readCandidates = jest.fn(async (): Promise<readonly Record<string, unknown>[]> => [
    { chunkId: chunk.id, matched: 2 },
  ])
  const readHits = jest.fn(async (): Promise<readonly Record<string, unknown>[]> => [chunk])
  const run = jest.fn(async (_sql: string, _parameters?: readonly SqliteValue[]) => ({ changes: 1, lastInsertRowId: 1 }))
  const database: SqliteDatabase = {
    async exec() {},
    run,
    async getFirst<Row extends object>(sql: string) {
      if (sql.includes('FROM knowledge_colbert_index_state')) return { revision: 'current-index' } as unknown as Row
      throw new Error(`Unexpected single-row query: ${sql}`)
    },
    async getAll<Row extends object>(sql: string) {
      if (sql.includes('WHERE rebuildRequired = 1')) return []
      if (sql.includes('FROM colbert_embeddings')) return await readCandidates() as readonly Row[]
      if (sql.includes('FROM knowledge_chunks')) return await readHits() as readonly Row[]
      throw new Error(`Unexpected query: ${sql}`)
    },
    async transaction<Value>(work: (transaction: SqliteExecutor) => Promise<Value>) { return work(database) },
  }
  const unused = () => { throw new Error('Unexpected repository operation.') }
  const repository = {
    loadSnapshot: unused, prepareReplacementSnapshot: unused, saveDocument: unused,
    listChunks: unused, deleteDocument: unused, clearDocuments: unused,
    updateDocumentStatus: unused, replaceSnapshot: unused,
    listDocuments: jest.fn(async () => []),
  }
  const getDatabase = jest.fn(async () => database)
  const index = createSqliteKnowledgeColbertIndex({ get: getDatabase }, { repository })
  return { controller, input, readCandidates, readHits, run, repository, database, getDatabase, index }
}

it('keeps shared initialization available when its first caller cancels', async () => {
  const f = fixture()
  const started = deferred<void>()
  const gate = deferred<void>()
  const healthyCaller = new AbortController()
  const cancelledAdd = jest.spyOn(f.controller.signal, 'addEventListener')
  const cancelledRemove = jest.spyOn(f.controller.signal, 'removeEventListener')
  const healthyAdd = jest.spyOn(healthyCaller.signal, 'addEventListener')
  const healthyRemove = jest.spyOn(healthyCaller.signal, 'removeEventListener')
  f.getDatabase.mockImplementationOnce(async () => {
    started.resolve()
    await gate.promise
    return f.database
  })
  const cancelled = f.index.search(f.input)
  const healthy = f.index.search({ ...f.input, signal: healthyCaller.signal })
  const results = Promise.allSettled([cancelled, healthy])
  try {
    await started.promise
    f.controller.abort(new Error('First caller cancelled during initialization'))
    await expect(cancelled).rejects.toBeInstanceOf(KnowledgeColbertIndexCancelledError)
    expect(f.readCandidates).not.toHaveBeenCalled()
    expect(cancelledAdd).toHaveBeenCalledTimes(1)
    expect(cancelledRemove).toHaveBeenCalledWith('abort', cancelledAdd.mock.calls[0][1])
    expect(healthyRemove).not.toHaveBeenCalled()

    gate.resolve()
    await expect(healthy).resolves.toEqual([expect.objectContaining({ id: chunk.id, score: 1 })])
    expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
    expect(f.getDatabase).toHaveBeenCalledTimes(1)
    expect(healthyCaller.signal.aborted).toBe(false)
    expect(f.readCandidates).toHaveBeenCalledTimes(1)
    expect(healthyAdd).toHaveBeenCalledTimes(1)
    expect(healthyRemove).toHaveBeenCalledWith('abort', healthyAdd.mock.calls[0][1])
  } finally {
    gate.resolve()
    await results
  }
})

it('retains completed initialization when a caller cancels while acquiring it', async () => {
  const f = fixture()
  const cancelledCaller = new AbortController()
  await f.index.search(f.input)

  const cancelled = f.index.search({ ...f.input, signal: cancelledCaller.signal })
  cancelledCaller.abort(new Error('Caller cancelled while acquiring the ready database'))
  await expect(cancelled).rejects.toBeInstanceOf(KnowledgeColbertIndexCancelledError)
  await expect(f.index.search(f.input)).resolves.toEqual([expect.objectContaining({ id: chunk.id, score: 1 })])
  expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
  expect(f.readCandidates).toHaveBeenCalledTimes(2)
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
    const first = f.index.search(f.input)
    const other = f.index.search({ ...f.input, signal: otherCaller.signal })
    const results = Promise.allSettled([first, other])
    try {
      await started.promise
      f.controller.abort(new Error('First caller stopped'))
      otherCaller.abort(new Error('Other caller stopped'))
      await expect(first).rejects.toBeInstanceOf(KnowledgeColbertIndexCancelledError)
      await expect(other).rejects.toBeInstanceOf(KnowledgeColbertIndexCancelledError)
      expect(f.readCandidates).not.toHaveBeenCalled()

      gate.resolve()
      await flushWork()
      expect(f.readCandidates).not.toHaveBeenCalled()
      expect(f.readHits).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()

      await expect(f.index.search({ ...f.input, signal: new AbortController().signal }))
        .resolves.toEqual([expect.objectContaining({ id: chunk.id, score: 1 })])
      expect(f.repository.listDocuments).toHaveBeenCalledTimes(2)
      expect(f.getDatabase).toHaveBeenCalledTimes(stage === 'repository' ? 1 : 2)
    } finally {
      gate.resolve()
      await results
      jest.mocked(applySqliteMigrations).mockReset().mockResolvedValue(undefined)
    }
  },
)

it.each(['repository', 'provider', 'migrations'] as const)(
  'preserves a shared %s failure for active callers and permits a signal-free retry',
  async stage => {
    const f = fixture()
    const gate = deferred<void>()
    const otherCaller = new AbortController()
    const add = jest.spyOn(f.controller.signal, 'addEventListener')
    const remove = jest.spyOn(f.controller.signal, 'removeEventListener')
    const otherAdd = jest.spyOn(otherCaller.signal, 'addEventListener')
    const otherRemove = jest.spyOn(otherCaller.signal, 'removeEventListener')
    const failure = new Error(`Shared ${stage} initialization failed`)
    const failInitialization = async () => { await gate.promise; throw failure }
    if (stage === 'repository') {
      f.repository.listDocuments.mockImplementationOnce(failInitialization)
    } else if (stage === 'provider') {
      f.getDatabase.mockImplementationOnce(failInitialization)
    } else {
      jest.mocked(applySqliteMigrations).mockImplementationOnce(failInitialization)
    }
    const first = f.index.search(f.input)
    const other = f.index.search({ ...f.input, signal: otherCaller.signal })
    const results = Promise.allSettled([first, other])
    try {
      gate.resolve()
      await expect(first).rejects.toBe(failure)
      await expect(other).rejects.toBe(failure)
      expect(f.controller.signal.aborted).toBe(false)
      expect(otherCaller.signal.aborted).toBe(false)
      expect(add).toHaveBeenCalledTimes(1)
      expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1])
      expect(otherAdd).toHaveBeenCalledTimes(1)
      expect(otherRemove).toHaveBeenCalledWith('abort', otherAdd.mock.calls[0][1])
      expect(f.readCandidates).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()

      await expect(f.index.clear()).resolves.toBeUndefined()
      await expect(f.index.clear()).resolves.toBeUndefined()
      expect(f.repository.listDocuments).toHaveBeenCalledTimes(2)
      expect(f.getDatabase).toHaveBeenCalledTimes(stage === 'repository' ? 1 : 2)
      expect(f.run).toHaveBeenCalledTimes(8)
    } finally {
      gate.resolve()
      await results
      jest.mocked(applySqliteMigrations).mockReset().mockResolvedValue(undefined)
    }
  },
)

it('rejects an already-cancelled caller before starting initialization', async () => {
  const f = fixture()
  f.controller.abort(new Error('Caller already stopped'))
  await expect(f.index.search(f.input)).rejects.toBeInstanceOf(KnowledgeColbertIndexCancelledError)
  expect(f.repository.listDocuments).not.toHaveBeenCalled()
  expect(f.getDatabase).not.toHaveBeenCalled()
  expect(f.readCandidates).not.toHaveBeenCalled()
})

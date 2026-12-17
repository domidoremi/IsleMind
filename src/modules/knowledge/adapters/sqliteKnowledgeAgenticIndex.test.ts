import { applySqliteMigrations, type SqliteDatabase, type SqliteExecutor } from '@/platform/storage'
import type {
  KnowledgeChunkHitReference,
  KnowledgeDocumentRecord,
  KnowledgeRepositoryOperationOptions,
} from '../contracts'
import {
  createSqliteKnowledgeAgenticIndex,
  KnowledgeAgenticIndexCancelledError,
} from './sqliteKnowledgeAgenticIndex'

jest.mock('@/core', () => ({ systemClock: { now: () => 1 } }))
jest.mock('@/platform/storage', () => ({ applySqliteMigrations: jest.fn(async () => undefined) }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flushWork = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture() {
  const readRows = jest.fn(async (_sql: string): Promise<readonly Record<string, unknown>[]> => [])
  const run = jest.fn(async () => ({ changes: 1, lastInsertRowId: 1 }))
  const database: SqliteDatabase = {
    async exec() {},
    run,
    async getFirst<Row extends object>(sql: string) {
      if (sql.includes('FROM knowledge_agentic_index_state')) return { revision: 'source-revision' } as unknown as Row
      throw new Error('Unexpected single-row query.')
    },
    async getAll<Row extends object>(sql: string) {
      if (sql.includes('WHERE rebuildRequired = 1')) return []
      return await readRows(sql) as readonly Row[]
    },
    async transaction<Value>(work: (transaction: SqliteExecutor) => Promise<Value>) { return work(database) },
  }
  const unused = () => { throw new Error('Unexpected repository operation.') }
  const repository = {
    loadSnapshot: unused, prepareReplacementSnapshot: unused, saveDocument: unused,
    listChunks: unused, deleteDocument: unused, clearDocuments: unused,
    updateDocumentStatus: unused, replaceSnapshot: unused,
    listDocuments: jest.fn(async (_options?: KnowledgeRepositoryOperationOptions): Promise<readonly KnowledgeDocumentRecord[]> => []),
    markFtsHits: jest.fn(async (_hits: readonly KnowledgeChunkHitReference[], _options?: KnowledgeRepositoryOperationOptions) => undefined),
  }
  const getDatabase = jest.fn(async () => database)
  const index = createSqliteKnowledgeAgenticIndex({ get: getDatabase }, { repository })
  const onEmbeddingResolved = jest.fn()
  const search = (signal?: AbortSignal) => index.search({
    query: 'Island memory', limit: 4, techniques: ['raptor'], signal, onEmbeddingResolved,
  })
  return { readRows, run, database, repository, getDatabase, index, search, onEmbeddingResolved }
}

beforeEach(() => {
  jest.mocked(applySqliteMigrations).mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  jest.restoreAllMocks()
})

it('keeps a signal-free job reader healthy when the first search cancels during shared initialization', async () => {
  const f = fixture()
  const gate = deferred<readonly KnowledgeDocumentRecord[]>()
  f.repository.listDocuments.mockReturnValueOnce(gate.promise)
  const controller = new AbortController()
  const cancelled = f.search(controller.signal)
  const healthy = f.index.listJobs()
  const results = Promise.allSettled([cancelled, healthy])
  const settled = jest.fn()
  void cancelled.then(settled, settled)
  try {
    controller.abort(new Error('Search stopped'))
    await flushWork()
    expect(settled).toHaveBeenCalledWith(expect.any(KnowledgeAgenticIndexCancelledError))
    await expect(cancelled).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)
    expect(f.getDatabase).not.toHaveBeenCalled()
    expect(f.readRows).not.toHaveBeenCalled()
    expect(f.onEmbeddingResolved).not.toHaveBeenCalled()
    gate.resolve([])
    await expect(healthy).resolves.toEqual([])
    expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
    expect(f.repository.listDocuments).toHaveBeenCalledWith()
    expect(f.getDatabase).toHaveBeenCalledTimes(1)
    expect(applySqliteMigrations).toHaveBeenCalledTimes(1)
    expect(f.repository.markFtsHits).not.toHaveBeenCalled()
  } finally {
    gate.resolve([])
    await results
  }
})

it('retains successful initialization when a waiting search cancels before its continuation', async () => {
  const f = fixture()
  await expect(f.index.listJobs()).resolves.toEqual([])
  const controller = new AbortController()
  const cancelled = f.search(controller.signal)
  controller.abort(new Error('Search stopped while acquiring the cached database'))
  await expect(cancelled).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)

  await expect(f.index.listJobs()).resolves.toEqual([])
  expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
  expect(f.getDatabase).toHaveBeenCalledTimes(1)
  expect(applySqliteMigrations).toHaveBeenCalledTimes(1)
  expect(f.readRows).toHaveBeenCalledTimes(2)
  expect(f.repository.markFtsHits).not.toHaveBeenCalled()
  expect(f.onEmbeddingResolved).not.toHaveBeenCalled()
})

it('cancels a later caller promptly without interrupting the first caller or invalidating its initialization', async () => {
  const f = fixture()
  const gate = deferred<readonly KnowledgeDocumentRecord[]>()
  f.repository.listDocuments.mockReturnValueOnce(gate.promise)
  const controller = new AbortController()
  const healthy = f.index.listJobs()
  const cancelled = f.search(controller.signal)
  const results = Promise.allSettled([healthy, cancelled])
  const settled = jest.fn()
  void cancelled.then(settled, settled)
  try {
    controller.abort(new Error('Later caller stopped'))
    await flushWork()
    expect(settled).toHaveBeenCalledWith(expect.any(KnowledgeAgenticIndexCancelledError))
    await expect(cancelled).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)
    expect(f.getDatabase).not.toHaveBeenCalled()
    expect(f.readRows).not.toHaveBeenCalled()

    gate.resolve([])
    await expect(healthy).resolves.toEqual([])
    await expect(f.index.listJobs()).resolves.toEqual([])
    expect(f.repository.listDocuments).toHaveBeenCalledTimes(1)
    expect(f.repository.listDocuments).toHaveBeenCalledWith()
    expect(f.getDatabase).toHaveBeenCalledTimes(1)
    expect(applySqliteMigrations).toHaveBeenCalledTimes(1)
    expect(f.repository.markFtsHits).not.toHaveBeenCalled()
    expect(f.onEmbeddingResolved).not.toHaveBeenCalled()
  } finally {
    gate.resolve([])
    await results
  }
})

it.each(['repository', 'provider', 'migrations'] as const)(
  'preserves a shared %s failure for active callers and permits a cached signal-free retry',
  async stage => {
    const f = fixture()
    const gate = deferred<void>()
    const started = deferred<void>()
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
    const controller = new AbortController()
    const first = f.search(controller.signal)
    const other = f.index.listJobs()
    const results = Promise.allSettled([first, other])
    try {
      await started.promise
      gate.resolve()
      await expect(first).rejects.toBe(failure)
      await expect(other).rejects.toBe(failure)
      expect(controller.signal.aborted).toBe(false)
      expect(f.readRows).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()
      expect(f.repository.markFtsHits).not.toHaveBeenCalled()
      expect(f.onEmbeddingResolved).not.toHaveBeenCalled()

      await expect(f.index.listJobs()).resolves.toEqual([])
      await expect(f.index.listJobs()).resolves.toEqual([])
      expect(f.repository.listDocuments).toHaveBeenCalledTimes(2)
      expect(f.getDatabase).toHaveBeenCalledTimes(stage === 'repository' ? 1 : 2)
      expect(applySqliteMigrations).toHaveBeenCalledTimes(stage === 'migrations' ? 2 : 1)
    } finally {
      gate.resolve()
      await results
    }
  },
)

it.each(['repository', 'provider', 'migrations'] as const)(
  'consumes a late shared %s rejection after all callers cancel and retries initialization',
  async stage => {
    const f = fixture()
    const gate = deferred<void>()
    const started = deferred<void>()
    const failure = new Error(`Shared ${stage} initialization failed after cancellation`)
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
    const firstController = new AbortController()
    const otherController = new AbortController()
    const first = f.search(firstController.signal)
    const other = f.index.listJobs(30, { signal: otherController.signal })
    const results = Promise.allSettled([first, other])
    const settled = jest.fn()
    void results.then(settled)
    try {
      await started.promise
      firstController.abort(new Error('Search stopped'))
      otherController.abort(new Error('Job reader stopped'))
      await flushWork()
      expect(settled).toHaveBeenCalledTimes(1)
      await expect(first).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)
      await expect(other).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)

      gate.resolve()
      await flushWork()
      expect(f.readRows).not.toHaveBeenCalled()
      expect(f.run).not.toHaveBeenCalled()
      expect(f.repository.markFtsHits).not.toHaveBeenCalled()
      expect(f.onEmbeddingResolved).not.toHaveBeenCalled()

      await expect(f.index.listJobs()).resolves.toEqual([])
      await expect(f.index.listJobs()).resolves.toEqual([])
      expect(f.repository.listDocuments).toHaveBeenCalledTimes(2)
      expect(f.getDatabase).toHaveBeenCalledTimes(stage === 'repository' ? 1 : 2)
      expect(applySqliteMigrations).toHaveBeenCalledTimes(stage === 'migrations' ? 2 : 1)
    } finally {
      gate.resolve()
      await results
      await flushWork()
    }
  },
)

it.each(['success', 'failure', 'cancel'] as const)(
  'releases the caller abort listener on initialization %s',
  async outcome => {
    const f = fixture()
    const gate = deferred<readonly KnowledgeDocumentRecord[]>()
    f.repository.listDocuments.mockReturnValueOnce(gate.promise)
    const controller = new AbortController()
    const add = jest.spyOn(controller.signal, 'addEventListener')
    const remove = jest.spyOn(controller.signal, 'removeEventListener')
    const failure = new Error('Repository initialization failed')
    const request = f.search(controller.signal)
    const results = Promise.allSettled([request])
    const settled = jest.fn()
    void results.then(settled)
    try {
      if (outcome === 'cancel') {
        controller.abort(new Error('Search stopped'))
      } else if (outcome === 'failure') {
        gate.reject(failure)
      } else {
        gate.resolve([])
      }
      await flushWork()
      expect(settled).toHaveBeenCalledTimes(1)
      if (outcome === 'cancel') {
        await expect(request).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)
      } else if (outcome === 'failure') {
        await expect(request).rejects.toBe(failure)
      } else {
        await expect(request).resolves.toEqual([])
      }
      expect(add).toHaveBeenCalledTimes(1)
      expect(add.mock.calls[0][0]).toBe('abort')
      expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1])
      expect(remove).toHaveBeenCalledTimes(1)
    } finally {
      gate.resolve([])
      await results
      await flushWork()
    }
  },
)

it.each(['before-call', 'during-initialization-start'] as const)(
  'handles cancellation %s without an unhandled initialization rejection',
  async timing => {
    const f = fixture()
    const controller = new AbortController()
    if (timing === 'before-call') {
      controller.abort(new Error('Search already stopped'))
    } else {
      f.repository.listDocuments.mockImplementationOnce(async () => {
        controller.abort(new Error('Search stopped during repository initialization'))
        throw new Error('Already dispatched initialization failed')
      })
    }
    await expect(f.search(controller.signal)).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)
    await flushWork()
    expect(f.repository.listDocuments).toHaveBeenCalledTimes(timing === 'before-call' ? 0 : 1)
    expect(f.getDatabase).not.toHaveBeenCalled()
    expect(applySqliteMigrations).not.toHaveBeenCalled()
    expect(f.readRows).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
    expect(f.repository.markFtsHits).not.toHaveBeenCalled()
    expect(f.onEmbeddingResolved).not.toHaveBeenCalled()
  },
)

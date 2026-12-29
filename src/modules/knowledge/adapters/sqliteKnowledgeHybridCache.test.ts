import { expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { KNOWLEDGE_CHUNK_RECORD_SCHEMA, KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, type KnowledgeChunkRecord, type KnowledgeDocumentRecord } from '../contracts'
import type { KnowledgeQueryEmbeddingUseCase } from '../application/knowledgeQueryEmbedding'
import { createLocalKnowledgeEmbedding } from '../domain/localVectorIndex'
import { KNOWLEDGE_LOCAL_HASH_MODEL_ID } from '../domain/embeddingPersistencePolicy'
import { createSqliteKnowledgeRepository } from './sqliteKnowledgeRepository'
import { createSqliteKnowledgeHybridIndex } from './sqliteKnowledgeHybridIndex'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}

async function fixture(cacheTtlMs?: number) {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  native.exec('PRAGMA foreign_keys = ON')
  let queue: Promise<unknown> = Promise.resolve()
  const transaction: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, parameters = []) {
      const result = native.query(sql).run(...parameters)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, parameters: readonly SqliteValue[] = []) {
      return native.query(sql).get(...parameters) as Row | null
    },
    async getAll<Row extends object>(sql: string, parameters: readonly SqliteValue[] = []) {
      return native.query(sql).all(...parameters) as Row[]
    },
  }
  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    const pending = queue.catch(() => undefined).then(work)
    queue = pending
    return pending
  }
  const database: SqliteDatabase = {
    exec: sql => enqueue(() => transaction.exec(sql)),
    run: (sql, parameters) => enqueue(() => transaction.run(sql, parameters)),
    getFirst: (sql, parameters) => enqueue(() => transaction.getFirst(sql, parameters)),
    getAll: (sql, parameters) => enqueue(() => transaction.getAll(sql, parameters)),
    transaction: work => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const result = await work(transaction); native.exec('COMMIT'); return result }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }),
  }
  const storage: SqliteDatabaseProvider = { get: async () => database }
  let now = 10_000
  const clock = { now: () => now }
  const signal = new AbortController().signal
  let sequence = 0
  const repository = createSqliteKnowledgeRepository(storage, { clock, ids: { next: prefix => `${prefix}-${++sequence}` } })
  let embeddingCalls = 0
  let beforeEmbedding: (() => Promise<void>) | undefined
  let afterFts: (() => void) | undefined
  let afterCacheRead: (() => Promise<void>) | undefined
  let afterMarkHits: (() => Promise<void>) | undefined
  let afterCacheWrite: (() => Promise<void>) | undefined
  const queryEmbedding: KnowledgeQueryEmbeddingUseCase<never> = {
    async resolve(input) {
      embeddingCalls += 1
      await beforeEmbedding?.()
      return { embedding: createLocalKnowledgeEmbedding(input.query), source: 'local', model: KNOWLEDGE_LOCAL_HASH_MODEL_ID }
    },
  }
  const index = createSqliteKnowledgeHybridIndex<never>({ get: async () => ({
    ...database,
    async getFirst<Row extends object>(sql: string, parameters?: readonly SqliteValue[]) {
      const row = await database.getFirst<Row>(sql, parameters)
      if (sql.includes('FROM rag_query_cache')) await afterCacheRead?.()
      return row
    },
    async transaction(work) {
      let wroteCache = false
      const result = await database.transaction(transaction => work({
        ...transaction,
        async run(sql, parameters) {
          const result = await transaction.run(sql, parameters)
          if (sql.includes('INSERT OR REPLACE INTO rag_query_cache')) wroteCache = true
          return result
        },
      }))
      if (wroteCache) await afterCacheWrite?.()
      return result
    },
  }) }, {
    clock, queryEmbedding, cacheTtlMs,
    repository: {
      ...repository,
      async searchFts(input) { const hits = await repository.searchFts(input); afterFts?.(); return hits },
      async markFtsHits(...args) { await repository.markFtsHits(...args); await afterMarkHits?.() },
    },
  })
  const otherIndex = createSqliteKnowledgeHybridIndex<never>(storage, { repository, queryEmbedding, clock })
  async function save(id: string) {
    const document: KnowledgeDocumentRecord = {
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: 'Island memory', mimeType: 'text/plain',
      size: 32, chunkCount: 1, status: 'ready', createdAt: 10_000, updatedAt: 10_000,
    }
    const chunk: KnowledgeChunkRecord = {
      schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `${id}-chunk`, documentId: id, title: document.title,
      content: 'Island memory archive', ordinal: 0, chunkIndex: 0, embeddingProvider: 'hash', createdAt: 10_000,
    }
    await repository.saveDocument(document, [chunk])
    await otherIndex.synchronizeEmbeddings([chunk], { embeddingMode: 'local', localEmbeddingModelSource: 'none', signal })
  }
  await save('a')
  const input = { query: 'island memory', limit: 4, embeddingMode: 'local' as const, signal }
  return {
    index, otherIndex, repository, database, native, input, save,
    advanceTime: (ms: number) => { now += ms },
    createIndex: (provider: SqliteDatabaseProvider = storage) => createSqliteKnowledgeHybridIndex<never>(provider, { repository, queryEmbedding, clock }),
    embeddingCalls: () => embeddingCalls,
    cacheCount: () => native.query('SELECT COUNT(*) AS count FROM rag_query_cache').get().count as number,
    beforeEmbedding: (hook?: typeof beforeEmbedding) => { beforeEmbedding = hook },
    afterFts: (hook?: typeof afterFts) => { afterFts = hook },
    afterCacheRead: (hook?: typeof afterCacheRead) => { afterCacheRead = hook },
    afterMarkHits: (hook?: typeof afterMarkHits) => { afterMarkHits = hook },
    afterCacheWrite: (hook?: typeof afterCacheWrite) => { afterCacheWrite = hook },
    close: () => native.close(),
  }
}

it.each(['miss', 'hit', 'disabled'] as const)(
  'discards sources changed during hit attribution on a cache %s',
  async cache => {
    for (const change of ['deletion', 'not-ready', 'same-id-replacement', 'document-provenance'] as const) {
      const f = await fixture(cache === 'disabled' ? 0 : undefined)
      try {
        if (cache === 'hit') await f.index.searchHybrid(f.input)
        f.afterMarkHits(async () => {
          f.afterMarkHits()
          if (change === 'deletion') await f.repository.deleteDocument('a')
          else if (change === 'not-ready') await f.repository.updateDocumentStatus('a', 'error')
          else if (change === 'same-id-replacement') await f.save('a')
          else await f.database.run('UPDATE knowledge_documents SET sourceUri = ? WHERE id = ?', ['content://knowledge/current', 'a'])
        })
        const results = await f.index.searchHybrid(f.input)
        const removed = change === 'deletion' || change === 'not-ready'
        if (cache === 'hit' && !removed) {
          expect(results).toHaveLength(1)
          if (change === 'document-provenance') expect(results[0].sourceUri).toBe('content://knowledge/current')
          expect(f.embeddingCalls()).toBe(2)
        } else expect(results).toEqual([])
        const fresh = await f.index.searchHybrid(f.input)
        expect(fresh).toHaveLength(removed ? 0 : 1)
      } finally { f.close() }
    }
  },
)

it('evicts expired queries on a new cache write and reuses unexpired results', async () => {
  const f = await fixture(100)
  try {
    const second = { ...f.input, query: 'island' }
    const third = { ...f.input, query: 'memory' }
    expect(await f.index.searchHybrid(f.input)).toHaveLength(1)
    f.advanceTime(50)
    const cached = await f.index.searchHybrid(second)
    expect(cached).toHaveLength(1)
    expect(f.cacheCount()).toBe(2)

    f.advanceTime(50)
    expect(await f.index.searchHybrid(third)).toHaveLength(1)
    expect(await f.database.getAll('SELECT query FROM rag_query_cache ORDER BY createdAt')).toEqual([
      { query: second.query }, { query: third.query },
    ])
    expect(await f.index.searchHybrid(second)).toEqual(cached)
    expect(f.embeddingCalls()).toBe(3)
  } finally { f.close() }
})

it('keeps a concurrent refresh when a reader of the expired entry fails to recompute', async () => {
  const f = await fixture(100)
  try {
    const results = await f.index.searchHybrid(f.input)
    f.advanceTime(100)
    const failure = new Error('failed to refresh embedding')
    f.afterCacheRead(async () => {
      f.afterCacheRead()
      await f.otherIndex.searchHybrid(f.input)
      f.beforeEmbedding(async () => { throw failure })
    })
    await expect(f.index.searchHybrid(f.input)).rejects.toBe(failure)
    f.beforeEmbedding()
    expect(await f.otherIndex.searchHybrid(f.input)).toEqual(results)
    expect(f.embeddingCalls()).toBe(3)
  } finally { f.close() }
})

it('does not return a source deleted after its cache write commits', async () => {
  const f = await fixture()
  try {
    f.afterCacheWrite(async () => { f.afterCacheWrite(); await f.repository.deleteDocument('a') })
    expect(await f.index.searchHybrid(f.input)).toEqual([])
    expect(f.cacheCount()).toBe(0)
  } finally { f.close() }
})

it('refreshes a cache invalidated by a new source during hit attribution', async () => {
  const f = await fixture()
  try {
    await f.index.searchHybrid(f.input)
    f.afterMarkHits(async () => { f.afterMarkHits(); await f.save('z') })
    const fresh = await f.index.searchHybrid(f.input)
    expect(fresh.map(hit => hit.id).sort()).toEqual(['a-chunk', 'z-chunk'])
    expect(f.embeddingCalls()).toBe(2)
    expect(await f.index.searchHybrid(f.input)).toEqual(fresh)
    expect(f.embeddingCalls()).toBe(2)
  } finally { f.close() }
})

it.each(['new-source', 'empty-cache-clear', 'embedding-clear', 'document-embedding-clear', 'empty-synchronization'] as const)(
  'does not refill a cache invalidated by %s while query embedding was pending',
  async change => {
    const f = await fixture()
    const started = deferred()
    const ftsReady = deferred()
    const gate = deferred()
    f.beforeEmbedding(async () => { started.resolve(); await gate.promise })
    f.afterFts(ftsReady.resolve)
    const pending = f.index.searchHybrid(f.input)
    try {
      await Promise.all([started.promise, ftsReady.promise])
      expect(f.cacheCount()).toBe(0)
      if (change === 'new-source') await f.save('z')
      else if (change === 'empty-cache-clear') await f.otherIndex.clearCache()
      else if (change === 'embedding-clear') await f.otherIndex.clearEmbeddings()
      else if (change === 'document-embedding-clear') await f.otherIndex.deleteDocumentEmbeddings('a')
      else await f.otherIndex.synchronizeEmbeddings([], { embeddingMode: 'local', localEmbeddingModelSource: 'none', signal: f.input.signal })
      gate.resolve()
      expect((await pending).map(hit => hit.id)).toEqual(['a-chunk'])
      const cacheAfterOldQuery = f.cacheCount()
      f.beforeEmbedding()
      f.afterFts()
      const fresh = await f.index.searchHybrid(f.input)
      expect(fresh.map(hit => hit.id).sort()).toEqual(change === 'new-source' ? ['a-chunk', 'z-chunk'] : ['a-chunk'])
      expect(cacheAfterOldQuery).toBe(0)
      expect(f.embeddingCalls()).toBe(2)
      expect(f.cacheCount()).toBe(1)
      expect(await f.index.searchHybrid(f.input)).toEqual(fresh)
      expect(f.embeddingCalls()).toBe(2)
    } finally {
      gate.resolve()
      await Promise.allSettled([pending])
      f.close()
    }
  },
)

it('rejects a cache row read before another owner adds a source', async () => {
  const f = await fixture()
  try {
    expect((await f.index.searchHybrid(f.input)).map(hit => hit.id)).toEqual(['a-chunk'])
    expect(f.cacheCount()).toBe(1)
    f.afterCacheRead(async () => { f.afterCacheRead(); await f.save('z') })
    const fresh = await f.index.searchHybrid(f.input)
    expect(fresh.map(hit => hit.id).sort()).toEqual(['a-chunk', 'z-chunk'])
    expect(f.embeddingCalls()).toBe(2)
    expect(await f.index.searchHybrid(f.input)).toEqual(fresh)
    expect(f.embeddingCalls()).toBe(2)
  } finally { f.close() }
})

it('invalidates cached results at both local rebuild and provider upgrade commit without a standalone clear', async () => {
  const f = await fixture()
  try {
    const { chunks } = await f.repository.loadSnapshot()
    const { signal } = f.input
    await f.index.searchHybrid(f.input)
    expect(f.cacheCount()).toBe(1)
    await f.otherIndex.synchronizeEmbeddings(chunks, { embeddingMode: 'local', localEmbeddingModelSource: 'none', signal })
    expect(f.cacheCount()).toBe(0)
    // A search may repopulate the cache before the provider finishes.
    await f.index.searchHybrid(f.input)
    expect(f.cacheCount()).toBe(1)
    const upgrade = createSqliteKnowledgeHybridIndex<string>({ get: async () => f.database }, {
      repository: f.repository,
      queryEmbedding: { async resolve() { throw new Error('Unexpected query') } },
      resolveProviderEmbeddingState: () => ({ configured: true, supportsEmbeddings: true }),
      embedWithProvider: async () => ({ embedding: [1, 0], model: 'fixture' }),
    })
    expect(await upgrade.upgradeProviderEmbeddings(chunks, { provider: 'fixture', signal }))
      .toMatchObject({ attempted: 1, succeeded: 1 })
    expect(f.cacheCount()).toBe(0)
  } finally { f.close() }
})

it('invalidates vector updates and read repairs while retaining reuse after the repaired query', async () => {
  const f = await fixture()
  try {
    await f.index.searchHybrid(f.input)
    expect(f.cacheCount()).toBe(1)
    await f.database.run('UPDATE chunk_embeddings SET embeddingJson = ? WHERE chunkId = ?', ['broken', 'a-chunk'])
    expect(f.cacheCount()).toBe(0)
    expect((await f.index.searchHybrid(f.input)).map(hit => hit.id)).toEqual(['a-chunk'])
    expect(f.cacheCount()).toBe(0)
    const repaired = await f.otherIndex.searchHybrid(f.input)
    expect(f.cacheCount()).toBe(1)
    expect(await f.index.searchHybrid(f.input)).toEqual(repaired)
    expect(f.embeddingCalls()).toBe(3)
  } finally { f.close() }
})

it('rolls back invalidation with its source mutation and keeps a valid cache reusable', async () => {
  const f = await fixture()
  try {
    const cached = await f.index.searchHybrid(f.input)
    const state = await f.database.getFirst('SELECT * FROM knowledge_hybrid_cache_state')
    await expect(f.database.transaction(async transaction => {
      await transaction.run('DELETE FROM knowledge_chunks WHERE id = ?', ['a-chunk'])
      throw new Error('rollback source deletion')
    })).rejects.toThrow('rollback source deletion')
    expect(await f.database.getFirst('SELECT * FROM knowledge_hybrid_cache_state')).toEqual(state)
    expect(f.cacheCount()).toBe(1)
    expect(await f.otherIndex.searchHybrid(f.input)).toEqual(cached)
    expect(f.embeddingCalls()).toBe(1)
  } finally { f.close() }
})

it.each(['chunk-title', 'document-provenance'] as const)(
  'invalidates %s changes with recursive triggers disabled',
  async change => {
    const f = await fixture()
    try {
      await f.database.exec('PRAGMA recursive_triggers = OFF')
      await f.index.searchHybrid(f.input)
      const state = await f.database.getFirst('SELECT * FROM knowledge_hybrid_cache_state')
      if (change === 'chunk-title') await f.database.run('UPDATE knowledge_chunks SET title = ? WHERE id = ?', ['Renamed notes', 'a-chunk'])
      else await f.database.run('UPDATE knowledge_documents SET sourceUri = ? WHERE id = ?', ['content://knowledge/current', 'a'])
      expect(await f.database.getFirst('SELECT * FROM knowledge_hybrid_cache_state')).not.toEqual(state)
      expect(f.cacheCount()).toBe(0)
      const fresh = await f.index.searchHybrid(f.input)
      expect(fresh[0]).toMatchObject(change === 'chunk-title' ? { title: 'Renamed notes' } : { sourceUri: 'content://knowledge/current' })
      expect(await f.otherIndex.searchHybrid(f.input)).toEqual(fresh)
      expect(f.embeddingCalls()).toBe(2)
    } finally { f.close() }
  },
)

it('only embeds ready candidates and expires partial results when another document becomes ready', async () => {
  const f = await fixture()
  try {
    await f.repository.updateDocumentStatus('a', 'extracting')
    expect(await f.index.searchHybrid(f.input)).toEqual([])
    expect(f.embeddingCalls()).toBe(0)
    await f.save('b')
    const partial = await f.index.searchHybrid(f.input)
    expect(partial.map(hit => hit.documentId)).toEqual(['b'])
    await f.repository.updateDocumentStatus('a', 'error')
    await f.repository.updateDocumentStatus('b', 'ready')
    expect(await f.otherIndex.searchHybrid(f.input)).toEqual(partial)
    expect(f.embeddingCalls()).toBe(1)
    await f.repository.updateDocumentStatus('a', 'ready')
    expect(f.cacheCount()).toBe(0)
    const complete = await f.otherIndex.searchHybrid(f.input)
    expect(complete.map(hit => hit.documentId).sort()).toEqual(['a', 'b'])
    expect(f.embeddingCalls()).toBe(2)
  } finally { f.close() }
})

it('invalidates pre-readiness caches on upgrade and keeps the new cache on reopen', async () => {
  const f = await fixture()
  try {
    const cached = await f.index.searchHybrid(f.input)
    expect(f.cacheCount()).toBe(1)
    await f.database.exec('DROP TRIGGER IF EXISTS knowledge_hybrid_cache_state_readiness')
    await f.database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version >= ?', ['knowledge-hybrid-index', 5])
    expect(await f.createIndex().searchHybrid(f.input)).toEqual(cached)
    expect(f.embeddingCalls()).toBe(2)
    expect(await f.createIndex().searchHybrid(f.input)).toEqual(cached)
    expect(f.embeddingCalls()).toBe(2)
    await f.repository.updateDocumentStatus('a', 'error')
    expect(f.cacheCount()).toBe(0)
  } finally { f.close() }
})

it('upgrades a version 3 index atomically and retries without changing canonical sources', async () => {
  const f = await fixture()
  try {
    const cached = await f.index.searchHybrid(f.input)
    const snapshot = await f.repository.loadSnapshot()
    const triggers = await f.database.getAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_hybrid_cache_%'",
    )
    for (const { name } of triggers) await f.database.exec(`DROP TRIGGER ${name}`)
    await f.database.exec('DROP TABLE knowledge_hybrid_cache_state')
    await f.database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version >= ?', ['knowledge-hybrid-index', 4])
    let fail = true
    const failure = new Error('cache revision migration failed')
    const migrating = f.createIndex({ get: async () => ({
      ...f.database,
      transaction: work => f.database.transaction(transaction => work({
        ...transaction,
        async exec(sql) {
          await transaction.exec(sql)
          if (fail && sql.includes('CREATE TRIGGER knowledge_hybrid_cache_embedding_update')) throw failure
        },
      })),
    }) })
    await expect(migrating.searchHybrid(f.input)).rejects.toBe(failure)
    expect(f.cacheCount()).toBe(1)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'knowledge_hybrid_cache_state'")).toBeNull()
    expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_hybrid_cache_%'")).toEqual([])
    expect(await f.database.getFirst('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-hybrid-index', 4])).toBeNull()
    expect(await f.repository.loadSnapshot()).toEqual(snapshot)
    fail = false
    expect(await migrating.searchHybrid(f.input)).toEqual(cached)
    expect(f.embeddingCalls()).toBe(2)
    const state = await f.database.getFirst('SELECT * FROM knowledge_hybrid_cache_state')
    expect(await f.createIndex().searchHybrid(f.input)).toEqual(cached)
    expect(await f.database.getFirst('SELECT * FROM knowledge_hybrid_cache_state')).toEqual(state)
    expect(f.embeddingCalls()).toBe(2)
    expect(await f.database.getFirst('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' })
  } finally { f.close() }
})

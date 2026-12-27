import { expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import {
  KNOWLEDGE_CHUNK_RECORD_SCHEMA, KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, KnowledgeRepositoryConflictError,
  type KnowledgeChunkRecord, type KnowledgeDocumentRecord,
} from '../contracts'
import { createSqliteKnowledgeRepository } from './sqliteKnowledgeRepository'
import { createSqliteKnowledgeColbertIndex, KnowledgeColbertIndexCancelledError } from './sqliteKnowledgeColbertIndex'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}

async function fixture() {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  native.exec('PRAGMA foreign_keys = ON')
  let queue: Promise<unknown> = Promise.resolve()
  const executor: SqliteExecutor = {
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
    exec: sql => enqueue(() => executor.exec(sql)),
    run: (sql, parameters) => enqueue(() => executor.run(sql, parameters)),
    getFirst: (sql, parameters) => enqueue(() => executor.getFirst(sql, parameters)),
    getAll: (sql, parameters) => enqueue(() => executor.getAll(sql, parameters)),
    transaction: work => enqueue(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const result = await work(executor); native.exec('COMMIT'); return result }
      catch (error) { native.exec('ROLLBACK'); throw error }
    }),
  }
  const storage: SqliteDatabaseProvider = { get: async () => database }
  const clock = { now: () => 10_000 }
  let sequence = 0
  const repository = createSqliteKnowledgeRepository(storage, { clock, ids: { next: prefix => `${prefix}-${++sequence}` } })
  let beforeOpen: (() => Promise<void>) | undefined
  let afterRead: ((sql: string) => Promise<void>) | undefined
  const index = createSqliteKnowledgeColbertIndex({ get: async () => {
    await beforeOpen?.()
    return {
      ...database,
      async getAll<Row extends object>(sql: string, parameters?: readonly SqliteValue[]) {
        const rows = await database.getAll<Row>(sql, parameters)
        await afterRead?.(sql)
        return rows
      },
    }
  } }, { repository, clock })
  const otherIndex = createSqliteKnowledgeColbertIndex(storage, { repository, clock })
  async function save(content = 'Island memory archive', id = 'a') {
    const document: KnowledgeDocumentRecord = {
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: 'Island memory', mimeType: 'text/plain',
      size: content.length, chunkCount: 1, status: 'ready', createdAt: 10_000, updatedAt: 10_000,
    }
    const chunks: KnowledgeChunkRecord[] = [{
      schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `${id}-chunk`, documentId: id, title: document.title,
      content, ordinal: 0, chunkIndex: 0, createdAt: 10_000,
    }]
    await repository.saveDocument(document, chunks)
    return chunks
  }
  const chunks = await save()
  const input = { query: 'island memory', limit: 4 }
  async function useLegacyIndexSchema() {
    const triggers = await database.getAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_colbert_%'",
    )
    for (const { name } of triggers) {
      if (!/^knowledge_colbert_[a-z_]+$/.test(name)) throw new Error('Unexpected trigger name')
      await database.exec(`DROP TRIGGER ${name}`)
    }
    await database.exec('DROP TABLE knowledge_colbert_index_state')
    await database.exec('DROP TABLE knowledge_colbert_document_state')
    await database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version >= ?', ['knowledge-colbert-index', 2])
  }
  return {
    database, native, repository, index, otherIndex, chunks, save, input, storage, clock, useLegacyIndexSchema,
    beforeOpen: (hook?: typeof beforeOpen) => { beforeOpen = hook },
    afterRead: (hook?: typeof afterRead) => { afterRead = hook },
    createIndex: (provider: SqliteDatabaseProvider = storage) => createSqliteKnowledgeColbertIndex(provider, { repository, clock }),
    counts: () => ({
      tokens: native.query('SELECT COUNT(*) AS count FROM colbert_embeddings').get().count as number,
      jobs: native.query("SELECT COUNT(*) AS count FROM indexing_jobs WHERE kind = 'colbert-lite'").get().count as number,
    }),
    close: () => native.close(),
  }
}

it('excludes non-ready documents before the ColBERT candidate limit without deleting their indexes', async () => {
  const f = await fixture()
  try {
    // Fill all 24 candidate slots with stronger matches than the one ready document.
    const chunks = [...f.chunks]
    for (let i = 1; i < 24; i++) chunks.push(...await f.save('Island memory archive', 'pending-' + i))
    await f.index.synchronize([...chunks, ...await f.save('Island archive', 'b')])
    const counts = f.counts()
    const search = () => f.index.search({ ...f.input, limit: 1 })
    const first = await search()
    expect(first).toHaveLength(1)
    expect(first[0]?.documentId).not.toBe('b')
    for (const status of ['extracting', 'error'] as const) {
      await f.database.run('UPDATE knowledge_documents SET status = ? WHERE id <> ?', [status, 'b'])
      expect((await search()).map(hit => hit.documentId)).toEqual(['b'])
    }
    await f.repository.updateDocumentStatus('a', 'ready')
    expect((await search()).map(hit => hit.documentId)).toEqual(['a'])
    expect(f.counts()).toEqual(counts)
  } finally { f.close() }
})

it('invalidates ColBERT content read across a readiness change but not a repeated ready write', async () => {
  const f = await fixture()
  try {
    await f.otherIndex.synchronize(f.chunks)
    await f.database.exec('DROP TRIGGER knowledge_colbert_index_state_readiness')
    await f.database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-colbert-index', 3])
    const hits = await f.index.search(f.input)
    expect(hits).toHaveLength(1)
    for (const change of [false, true]) {
      f.afterRead(async sql => {
        if (!sql.includes('FROM knowledge_chunks AS c')) return
        f.afterRead()
        if (change) await f.repository.updateDocumentStatus('a', 'error')
        await f.repository.updateDocumentStatus('a', 'ready')
      })
      expect(await f.index.search(f.input)).toEqual(change ? [] : hits)
    }
    expect(await f.index.search(f.input)).toEqual(hits)
  } finally { f.close() }
})

it.each(['replacement', 'deletion'] as const)(
  'rejects stale synchronization after source %s during initialization',
  async change => {
    const f = await fixture()
    const started = deferred(), gate = deferred()
    f.beforeOpen(async () => { started.resolve(); await gate.promise })
    const pending = f.index.synchronize(f.chunks)
    const settled = Promise.allSettled([pending])
    try {
      await started.promise
      if (change === 'replacement') await f.save('Replacement travel notes')
      else await f.repository.deleteDocument('a')
      gate.resolve()
      await expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
      expect(f.counts()).toEqual({ tokens: 0, jobs: 0 })
      expect(await f.index.search(f.input)).toEqual([])
    } finally { gate.resolve(); await settled; f.close() }
  },
)

it('does not apply a previous candidate score to a same-ID replacement', async () => {
  const f = await fixture()
  await f.index.synchronize(f.chunks)
  const started = deferred(), gate = deferred()
  f.afterRead(async sql => {
    if (!sql.includes('FROM colbert_embeddings')) return
    f.afterRead()
    started.resolve()
    await gate.promise
  })
  const pending = f.index.search(f.input)
  try {
    await started.promise
    await f.otherIndex.synchronize(await f.save('Replacement travel notes'))
    gate.resolve()
    expect(await pending).toEqual([])
    expect(await f.index.search(f.input)).toEqual([])
    expect((await f.index.search({ ...f.input, query: 'travel' }))[0]?.content).toBe('Replacement travel notes')
  } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
})

it.each(['deletion', 'clear'] as const)(
  'drops content already read before %s',
  async change => {
    const f = await fixture()
    await f.index.synchronize(f.chunks)
    expect((await f.index.search(f.input)).length).toBe(1)
    const started = deferred(), gate = deferred()
    f.afterRead(async sql => {
      if (!sql.includes('FROM knowledge_chunks AS c')) return
      f.afterRead()
      started.resolve()
      await gate.promise
    })
    const pending = f.index.search(f.input)
    try {
      await started.promise
      if (change === 'deletion') await f.repository.deleteDocument('a')
      else await f.otherIndex.clear()
      gate.resolve()
      expect(await pending).toEqual([])
      expect(f.counts()).toEqual({ tokens: 0, jobs: 0 })
    } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
  },
)

it('retains the input snapshot and rejects incomplete canonical chunk sets', async () => {
  const f = await fixture()
  const started = deferred(), gate = deferred()
  f.beforeOpen(async () => { started.resolve(); await gate.promise })
  const pending = f.index.synchronize(f.chunks)
  try {
    await started.promise
    f.chunks[0].content = 'Mutated caller text'
    f.chunks.push({ ...f.chunks[0], id: 'unexpected-chunk' })
    gate.resolve()
    expect(await pending).toMatchObject({ documentCount: 1, chunkCount: 1 })
    expect((await f.index.search(f.input))[0]?.content).toBe('Island memory archive')
    const current = await f.repository.listChunks('a')
    const [document] = await f.repository.listDocuments()
    await f.repository.saveDocument({ ...document, chunkCount: 2 }, [current[0], { ...current[0], id: 'a-extra', ordinal: 1, chunkIndex: 1 }])
    await expect(f.index.synchronize(current)).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    expect(f.counts()).toEqual({ tokens: 0, jobs: 0 })
  } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
})

it.each(['replacement', 'clear', 'document-clear'] as const)(
  'rejects %s after canonical validation but before synchronization commits',
  async change => {
    const f = await fixture()
    await f.index.synchronize(f.chunks)
    const started = deferred(), gate = deferred()
    const guarded = createSqliteKnowledgeColbertIndex(f.storage, { clock: f.clock, repository: {
      ...f.repository,
      async listChunks(...args) {
        const chunks = await f.repository.listChunks(...args)
        started.resolve()
        await gate.promise
        return chunks
      },
    } })
    const pending = guarded.synchronize(f.chunks)
    const settled = Promise.allSettled([pending])
    try {
      await started.promise
      if (change === 'replacement') await f.save('Replacement travel notes')
      else if (change === 'clear') await f.otherIndex.clear()
      else await f.otherIndex.deleteDocument('a')
      gate.resolve()
      await expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
      expect(f.counts()).toEqual({ tokens: 0, jobs: 0 })
      expect((await f.repository.listChunks()).length).toBe(1)
    } finally { gate.resolve(); await settled; f.close() }
  },
)

it.each(['same-document', 'different-documents'] as const)(
  'admits healthy concurrent synchronization for %s',
  async mode => {
    const f = await fixture()
    const secondChunks = mode === 'same-document' ? f.chunks : await f.save('Other island memory', 'b')
    const started = deferred(), gate = deferred()
    let reads = 0
    const repository = { ...f.repository, async listChunks(...args: Parameters<typeof f.repository.listChunks>) {
      const chunks = await f.repository.listChunks(...args)
      if (++reads === 2) started.resolve()
      await gate.promise
      return chunks
    } }
    const first = createSqliteKnowledgeColbertIndex(f.storage, { repository, clock: f.clock })
    const second = createSqliteKnowledgeColbertIndex(f.storage, { repository, clock: f.clock })
    await first.search(f.input)
    await second.search(f.input)
    const pending = [first.synchronize(f.chunks), second.synchronize(secondChunks)]
    const settled = Promise.allSettled(pending)
    try {
      await started.promise
      gate.resolve()
      const outcomes = await settled
      expect(outcomes.map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
      const ids = new Set(['a', secondChunks[0].documentId])
      expect(new Set((await first.search(f.input)).map(hit => hit.documentId))).toEqual(ids)
      expect(await f.database.getAll("SELECT status FROM indexing_jobs WHERE kind = 'colbert-lite'")).toEqual(Array(ids.size).fill({ status: 'done' }))
    } finally { gate.resolve(); await settled; f.close() }
  },
)

it.each(['chunk-title', 'document-provenance'] as const)(
  'invalidates %s with recursive triggers off and preserves unrelated indexes',
  async change => {
    const f = await fixture()
    try {
      await f.index.synchronize([...f.chunks, ...await f.save('Other island memory', 'b')])
      await f.database.exec('PRAGMA recursive_triggers = OFF')
      await f.database.run("INSERT INTO indexing_jobs (id, documentId, kind, status, createdAt, updatedAt) VALUES ('other-kind', 'a', 'raptor-lite', 'done', 1, 1)")
      if (change === 'chunk-title') await f.database.run('UPDATE knowledge_chunks SET title = ? WHERE id = ?', ['Renamed notes', 'a-chunk'])
      else await f.database.run('UPDATE knowledge_documents SET sourceUri = ? WHERE id = ?', ['content://knowledge/current', 'a'])
      expect((await f.index.search(f.input)).map(hit => hit.documentId)).toEqual(['b'])
      expect(await f.database.getFirst("SELECT status FROM indexing_jobs WHERE id = 'other-kind'")).toEqual({ status: 'done' })
      await f.index.synchronize(await f.repository.listChunks('a'))
      expect(new Set((await f.index.search(f.input)).map(hit => hit.documentId))).toEqual(new Set(['a', 'b']))
    } finally { f.close() }
  },
)

it('cleans after canonical deletion and makes repeated derived deletion harmless', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize([...f.chunks, ...await f.save('Other island memory', 'b')])
    await f.repository.deleteDocument('a')
    await f.index.deleteDocument('a')
    await f.index.deleteDocument('a')
    expect((await f.index.search(f.input)).map(hit => hit.documentId)).toEqual(['b'])
    expect(await f.database.getAll('SELECT DISTINCT chunkId FROM colbert_embeddings')).toEqual([{ chunkId: 'b-chunk' }])
    expect(await f.database.getAll("SELECT documentId FROM indexing_jobs WHERE kind = 'colbert-lite'")).toEqual([{ documentId: 'b' }])
  } finally { f.close() }
})

it('preserves evidence across derived bookkeeping and rolls back source invalidation atomically', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    const hits = await f.index.search(f.input)
    const state = await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')
    const documents = await f.database.getAll('SELECT * FROM knowledge_colbert_document_state')
    await f.database.run('UPDATE knowledge_chunks SET summaryNodeId = ?, embeddingProvider = ?, lastHitAt = ? WHERE id = ?', ['summary-a', 'hash', 30_000, 'a-chunk'])
    await f.repository.updateDocumentStatus('a', 'ready')
    expect(await f.index.search(f.input)).toEqual(hits)
    expect(await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')).toEqual(state)
    expect(await f.database.getAll('SELECT * FROM knowledge_colbert_document_state')).toEqual(documents)
    await expect(f.database.transaction(async transaction => {
      await transaction.run('DELETE FROM knowledge_chunks WHERE id = ?', ['a-chunk'])
      throw new Error('rollback source mutation')
    })).rejects.toThrow('rollback source mutation')
    expect(await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')).toEqual(state)
    expect(await f.database.getAll('SELECT * FROM knowledge_colbert_document_state')).toEqual(documents)
    expect(await f.index.search(f.input)).toEqual(hits)
  } finally { f.close() }
})

it.each(['failure', 'cancellation'] as const)(
  'rolls back index data and revisions after synchronization %s',
  async outcome => {
    const f = await fixture()
    try {
      await f.index.synchronize(f.chunks)
      const hits = await f.index.search(f.input)
      const state = await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')
      const documents = await f.database.getAll('SELECT * FROM knowledge_colbert_document_state')
      const controller = new AbortController()
      const failure = new Error('Token write failed')
      const guarded = f.createIndex({ get: async () => ({
        ...f.database,
        transaction: work => f.database.transaction(transaction => work({
          ...transaction,
          async run(sql, parameters) {
            const result = await transaction.run(sql, parameters)
            if (sql.includes('INSERT OR REPLACE INTO colbert_embeddings')) {
              if (outcome === 'cancellation') controller.abort()
              else throw failure
            }
            return result
          },
        })),
      }) })
      const pending = guarded.synchronize(f.chunks, { signal: controller.signal })
      if (outcome === 'cancellation') await expect(pending).rejects.toBeInstanceOf(KnowledgeColbertIndexCancelledError)
      else await expect(pending).rejects.toBe(failure)
      expect(await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')).toEqual(state)
      expect(await f.database.getAll('SELECT * FROM knowledge_colbert_document_state')).toEqual(documents)
      expect(await f.index.search(f.input)).toEqual(hits)
      expect(await f.database.getAll("SELECT status FROM indexing_jobs WHERE kind = 'colbert-lite'")).toEqual([{ status: 'done' }])
    } finally { f.close() }
  },
)

it('migrates legacy tokens atomically and rebuilds from canonical chunks on retry', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    const snapshot = await f.repository.loadSnapshot()
    const sourceRevisions = await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')
    const counts = f.counts()
    await f.useLegacyIndexSchema()
    await f.database.run("INSERT INTO indexing_jobs (id, documentId, kind, status, createdAt, updatedAt) VALUES ('other-kind', 'a', 'raptor-lite', 'done', 1, 1)")
    let fail = true
    const failure = new Error('ColBERT source migration failed')
    const migrating = f.createIndex({ get: async () => ({
      ...f.database,
      transaction: work => f.database.transaction(transaction => work({
        ...transaction,
        async exec(sql) {
          await transaction.exec(sql)
          if (fail && sql.includes('CREATE TRIGGER knowledge_colbert_document_update')) throw failure
        },
      })),
    }) })
    await expect(migrating.search(f.input)).rejects.toBe(failure)
    expect(f.counts()).toEqual(counts)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'knowledge_colbert_index_state'")).toBeNull()
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'knowledge_colbert_document_state'")).toBeNull()
    expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_colbert_%'")).toEqual([])
    expect(await f.database.getFirst('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-colbert-index', 2])).toBeNull()
    expect(await f.repository.loadSnapshot()).toEqual(snapshot)
    fail = false
    expect((await migrating.search(f.input))[0]?.content).toBe(f.chunks[0].content)
    expect(f.counts()).toEqual(counts)
    expect(await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')).toEqual(sourceRevisions)
    expect(await f.repository.loadSnapshot()).toEqual(snapshot)
    expect(await f.database.getFirst("SELECT status FROM indexing_jobs WHERE id = 'other-kind'")).toEqual({ status: 'done' })
    const state = await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')
    expect((await f.createIndex().search(f.input)).length).toBe(1)
    expect(await f.database.getFirst('SELECT * FROM knowledge_colbert_index_state')).toEqual(state)
    expect(await f.database.getFirst('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' })
  } finally { f.close() }
})

it.each(['unchanged', 'replacement', 'replacement-recursive'] as const)(
  'resumes legacy recovery with %s sources after a rebuild failure', async change => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    await f.useLegacyIndexSchema()
    await f.database.exec(`PRAGMA recursive_triggers = ${change === 'replacement-recursive' ? 'ON' : 'OFF'}`)
    const failure = new Error('Legacy rebuild interrupted')
    const interrupted = f.createIndex({ get: async () => ({
      ...f.database,
      transaction: work => f.database.transaction(transaction => work({
        ...transaction,
        async run(sql, parameters) {
          if (sql.includes('INSERT OR REPLACE INTO colbert_embeddings')) throw failure
          return transaction.run(sql, parameters)
        },
      })),
    }) })
    await expect(interrupted.search(f.input)).rejects.toBe(failure)
    expect(await f.database.getFirst('SELECT rebuildRequired FROM knowledge_colbert_document_state WHERE documentId = ?', ['a'])).toEqual({ rebuildRequired: 1 })
    expect(f.counts()).toEqual({ tokens: 0, jobs: 0 })
    const chunks = change === 'unchanged' ? f.chunks : await f.save('Replacement travel notes')
    expect((await f.createIndex().search({ ...f.input, query: change === 'unchanged' ? f.input.query : 'travel' }))[0]?.content).toBe(chunks[0].content)
    expect(await f.database.getFirst('SELECT rebuildRequired FROM knowledge_colbert_document_state WHERE documentId = ?', ['a'])).toEqual({ rebuildRequired: 0 })
    expect(await f.database.getAll("SELECT status FROM indexing_jobs WHERE kind = 'colbert-lite'")).toEqual([{ status: 'done' }])
  } finally { f.close() }
})

it.each(['clear', 'document-clear', 'source-deletion'] as const)(
  'honors %s while legacy recovery is waiting for source chunks',
  async change => {
    const f = await fixture()
    await f.index.synchronize(f.chunks)
    await f.useLegacyIndexSchema()
    const started = deferred(), gate = deferred()
    const migrating = createSqliteKnowledgeColbertIndex(f.storage, { clock: f.clock, repository: {
      ...f.repository,
      async listChunks(...args) {
        const chunks = await f.repository.listChunks(...args)
        started.resolve()
        await gate.promise
        return chunks
      },
    } })
    const pending = migrating.search(f.input)
    try {
      await started.promise
      if (change === 'clear') await f.index.clear()
      else if (change === 'document-clear') await f.index.deleteDocument('a')
      else await f.repository.deleteDocument('a')
      gate.resolve()
      expect(await pending).toEqual([])
      expect(await f.createIndex().search(f.input)).toEqual([])
      expect(await f.database.getFirst('SELECT rebuildRequired FROM knowledge_colbert_document_state WHERE documentId = ?', ['a']))
        .toEqual(change === 'source-deletion' ? null : { rebuildRequired: 0 })
      expect(f.counts()).toEqual({ tokens: 0, jobs: 0 })
    } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
  },
)

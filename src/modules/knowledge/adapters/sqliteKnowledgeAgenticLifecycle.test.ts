import { expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteDatabaseProvider, SqliteExecutor, SqliteValue } from '@/platform/storage'
import {
  KNOWLEDGE_CHUNK_RECORD_SCHEMA, KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, KnowledgeRepositoryConflictError,
  type KnowledgeChunkRecord, type KnowledgeDocumentRecord,
} from '../contracts'
import { createSqliteKnowledgeRepository } from './sqliteKnowledgeRepository'
import { createSqliteKnowledgeAgenticIndex, KnowledgeAgenticIndexCancelledError, type KnowledgeAgenticTechnique } from './sqliteKnowledgeAgenticIndex'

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
  let afterRead: ((sql: string, rows: readonly object[]) => Promise<void>) | undefined
  const index = createSqliteKnowledgeAgenticIndex({ get: async () => {
    await beforeOpen?.()
    return {
      ...database,
      async getAll<Row extends object>(sql: string, parameters?: readonly SqliteValue[]) {
        const rows = await database.getAll<Row>(sql, parameters)
        await afterRead?.(sql, rows)
        return rows
      },
    }
  } }, { repository, clock })
  const otherIndex = createSqliteKnowledgeAgenticIndex(storage, { repository, clock })
  async function save(content = 'Island memory archive', id = 'a') {
    const document: KnowledgeDocumentRecord = {
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: 'Island memory', mimeType: 'text/plain',
      size: content.length, chunkCount: 1, status: 'ready', createdAt: 10_000, updatedAt: 10_000,
    }
    const chunks: KnowledgeChunkRecord[] = [{
      schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `${id}-chunk`, documentId: id, title: document.title,
      content, ordinal: 0, chunkIndex: 0, qualityScore: 0.8, entities: ['Island', 'Memory'],
      relations: ['Island->Memory:contains'], createdAt: 10_000,
    }]
    await repository.saveDocument(document, chunks)
    return chunks
  }
  const chunks = await save()
  const search = (technique: KnowledgeAgenticTechnique = 'raptor') => index.search({
    query: 'Island memory', limit: 4, techniques: [technique],
  })
  async function useLegacyIndexSchema() {
    const triggers = await database.getAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_agentic_%'",
    )
    for (const { name } of triggers) {
      if (!/^knowledge_agentic_[a-z_]+$/.test(name)) throw new Error('Unexpected trigger name')
      await database.exec(`DROP TRIGGER ${name}`)
    }
    await database.exec('DROP TABLE knowledge_agentic_index_state')
    await database.exec('DROP TABLE knowledge_agentic_document_state')
    await database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version >= ?', ['knowledge-agentic-index', 2])
  }
  async function useVersionThreeSchema() {
    await database.exec('DROP TRIGGER knowledge_agentic_index_state_readiness')
    await database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-agentic-index', 4])
  }
  async function useVersionTwoSourceTriggers() {
    await useVersionThreeSchema()
    const triggers = await database.getAll<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_agentic_%'",
    )
    for (const { name, sql } of triggers) {
      if (!/^knowledge_agentic_[a-z_]+$/.test(name)) throw new Error('Unexpected trigger name')
      const legacySql = sql
        .replace('INSERT INTO knowledge_agentic_document_state', 'INSERT OR IGNORE INTO knowledge_agentic_document_state')
        .replace('AND NOT EXISTS (SELECT 1 FROM knowledge_agentic_document_state WHERE documentId = knowledge_documents.id)', '')
      if (sql === legacySql) throw new Error('Source trigger fixture was not downgraded')
      await database.exec(`DROP TRIGGER ${name}`)
      await database.exec(legacySql)
    }
    await database.run('DELETE FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-agentic-index', 3])
  }
  return {
    database, native, repository, index, otherIndex, chunks, save, search, storage, clock,
    useLegacyIndexSchema, useVersionTwoSourceTriggers, useVersionThreeSchema,
    beforeOpen: (hook?: typeof beforeOpen) => { beforeOpen = hook },
    afterRead: (hook?: typeof afterRead) => { afterRead = hook },
    createIndex: (provider: SqliteDatabaseProvider = storage) => createSqliteKnowledgeAgenticIndex(provider, { repository, clock }),
    counts: () => ({
      entities: native.query('SELECT COUNT(*) AS count FROM graph_entities').get().count as number,
      relations: native.query('SELECT COUNT(*) AS count FROM graph_relations').get().count as number,
      summaries: native.query('SELECT COUNT(*) AS count FROM raptor_nodes').get().count as number,
      jobs: native.query("SELECT COUNT(*) AS count FROM indexing_jobs WHERE kind IN ('raptor-lite', 'graphrag-lite')").get().count as number,
    }),
    close: () => native.close(),
  }
}

it.each(['raptor', 'graphrag'] as const)(
  'limits %s candidates to ready documents without deleting their indexes',
  async technique => {
    const f = await fixture()
    try {
      await f.index.synchronize([...f.chunks, ...await f.save('Other island memory', 'b')])
      const counts = f.counts()
      const ids = async () => new Set((await f.search(technique)).map(hit => hit.documentId))
      expect(await ids()).toEqual(new Set(['a', 'b']))
      f.afterRead(async (sql, rows) => {
        if (!/FROM (raptor_nodes|graph_entities|graph_relations) AS /.test(sql)) return
        for (const row of rows) expect(row).toMatchObject({ documentId: 'b' })
      })
      for (const status of ['extracting', 'error'] as const) {
        await f.repository.updateDocumentStatus('a', status)
        expect(await ids()).toEqual(new Set(['b']))
      }
      f.afterRead()
      await f.repository.updateDocumentStatus('a', 'ready')
      expect(await ids()).toEqual(new Set(['a', 'b']))
      expect(f.counts()).toEqual(counts)
    } finally { f.close() }
  },
)

it.each(['raptor', 'graphrag'] as const)(
  'invalidates %s content read across a readiness change but not a repeated ready write',
  async technique => {
    const f = await fixture()
    try {
      await f.otherIndex.synchronize(f.chunks)
      await f.useVersionThreeSchema()
      const hits = await f.search(technique)
      expect(hits.length).toBeGreaterThan(0)
      for (const change of [false, true]) {
        f.afterRead(async sql => {
          if (!sql.includes(technique === 'raptor' ? 'FROM raptor_nodes AS node' : 'FROM knowledge_chunks AS chunk')) return
          f.afterRead()
          if (change) await f.repository.updateDocumentStatus('a', 'error')
          await f.repository.updateDocumentStatus('a', 'ready')
        })
        expect(await f.search(technique)).toEqual(change ? [] : hits)
      }
      expect(await f.search(technique)).toEqual(hits)
    } finally { f.close() }
  },
)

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
      expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
      expect((await f.repository.listChunks()).every(chunk => chunk.summaryNodeId === undefined)).toBe(true)
      expect(await f.search()).toEqual([])
    } finally { gate.resolve(); await settled; f.close() }
  },
)

it.each(['raptor', 'graphrag'] as const)(
  'drops %s evidence read before the source was deleted',
  async technique => {
    const f = await fixture()
    await f.index.synchronize(f.chunks)
    expect((await f.search(technique)).length).toBeGreaterThan(0)
    const started = deferred(), gate = deferred()
    f.afterRead(async sql => {
      if (!sql.includes(technique === 'raptor' ? 'FROM raptor_nodes AS node' : 'FROM knowledge_chunks AS chunk')) return
      f.afterRead()
      started.resolve()
      await gate.promise
    })
    const pending = f.search(technique)
    try {
      await started.promise
      await f.repository.deleteDocument('a')
      gate.resolve()
      expect(await pending).toEqual([])
      expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
    } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
  },
)

it.each(['raptor', 'graphrag'] as const)(
  'drops %s evidence after replacement, reindexing, or clearing by another owner',
  async technique => {
    const f = await fixture()
    try {
      for (const change of ['replacement', 'reindex', 'clear'] as const) {
        const chunks = await f.save()
        await f.index.synchronize(chunks)
        const started = deferred(), gate = deferred()
        f.afterRead(async sql => {
          if (!sql.includes(technique === 'raptor' ? 'FROM raptor_nodes AS node' : 'FROM graph_entities AS entity')) return
          f.afterRead()
          started.resolve()
          await gate.promise
        })
        const pending = f.search(technique)
        try {
          await started.promise
          if (change === 'clear') await f.otherIndex.clear()
          else await f.otherIndex.synchronize(change === 'replacement' ? await f.save('Replacement travel notes') : chunks)
          gate.resolve()
          expect(await pending).toEqual([])
          if (change !== 'clear') expect((await f.search(technique)).length).toBeGreaterThan(0)
        } finally { gate.resolve(); await Promise.allSettled([pending]) }
      }
    } finally { f.close() }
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
    f.chunks[0].entities = ['Mutated']
    f.chunks[0].relations = ['Mutated->Caller:owns']
    f.chunks.push({ ...f.chunks[0], id: 'unexpected-chunk' })
    gate.resolve()
    expect(await pending).toMatchObject({ documentCount: 1, chunkCount: 1, graphEntityCount: 2, raptorNodeCount: 1 })
    expect((await f.search())[0]?.content).toContain('Island memory archive')
    expect(f.native.query('SELECT name FROM graph_entities ORDER BY name').all()).toEqual([{ name: 'Island' }, { name: 'Memory' }])
    const current = await f.repository.listChunks('a')
    const [document] = await f.repository.listDocuments()
    await f.repository.saveDocument({ ...document, chunkCount: 2 }, [current[0], { ...current[0], id: 'a-extra', ordinal: 1, chunkIndex: 1 }])
    await expect(f.index.synchronize(current)).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
  } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
})

it('rejects a source replacement after canonical validation but before transaction admission', async () => {
  const f = await fixture()
  const started = deferred(), gate = deferred()
  const guarded = createSqliteKnowledgeAgenticIndex(f.storage, { clock: f.clock, repository: {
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
    await f.save('Replacement travel notes')
    gate.resolve()
    await expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
    expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
  } finally { gate.resolve(); await settled; f.close() }
})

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
    const first = createSqliteKnowledgeAgenticIndex(f.storage, { repository, clock: f.clock })
    const second = createSqliteKnowledgeAgenticIndex(f.storage, { repository, clock: f.clock })
    await first.listJobs()
    await second.listJobs()
    const pending = [first.synchronize(f.chunks), second.synchronize(secondChunks)]
    const settled = Promise.allSettled(pending)
    try {
      await started.promise
      gate.resolve()
      const outcomes = await settled
      expect(outcomes.map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
      const ids = new Set(['a', secondChunks[0].documentId])
      expect(new Set((await f.search()).map(hit => hit.documentId))).toEqual(ids)
      expect((await first.listJobs()).map(job => job.status)).toEqual(Array(ids.size * 2).fill('done'))
    } finally { gate.resolve(); await settled; f.close() }
  },
)

it.each(['clear', 'document-clear'] as const)(
  'rejects synchronization admitted before an explicit %s',
  async change => {
    const f = await fixture()
    const started = deferred(), gate = deferred()
    await f.index.synchronize(f.chunks)
    const guarded = createSqliteKnowledgeAgenticIndex(f.storage, { clock: f.clock, repository: {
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
      if (change === 'clear') await f.otherIndex.clear()
      else await f.otherIndex.deleteDocument('a')
      gate.resolve()
      await expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryConflictError)
      expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
      expect((await f.repository.listChunks()).length).toBe(1)
    } finally { gate.resolve(); await settled; f.close() }
  },
)

it.each(['failure', 'cancellation'] as const)(
  'does not persist obsolete %s jobs after rollback',
  async outcome => {
    const f = await fixture()
    try {
      for (const change of ['deletion', 'replacement', 'newer-sync'] as const) {
        const chunks = await f.save()
        const started = deferred(), gate = deferred()
        const controller = new AbortController()
        const failure = new Error('Graph write failed')
        let failWrite = true, terminal = false
        const guarded = f.createIndex({ get: async () => ({
          ...f.database,
          async transaction(work) {
            if (terminal) { started.resolve(); await gate.promise }
            return f.database.transaction(transaction => work({
              ...transaction,
              async run(sql, parameters) {
                const result = await transaction.run(sql, parameters)
                if (failWrite && sql.includes('INSERT OR REPLACE INTO graph_entities')) {
                  failWrite = false
                  terminal = true
                  if (outcome === 'cancellation') controller.abort()
                  else throw failure
                }
                return result
              },
            }))
          },
        }) })
        const pending = guarded.synchronize(chunks, { signal: controller.signal })
        const settled = Promise.allSettled([pending])
        try {
          await started.promise
          if (change === 'deletion') await f.repository.deleteDocument('a')
          else if (change === 'replacement') await f.save('Replacement travel notes')
          else await f.otherIndex.synchronize(chunks)
          gate.resolve()
          if (outcome === 'cancellation') await expect(pending).rejects.toBeInstanceOf(KnowledgeAgenticIndexCancelledError)
          else await expect(pending).rejects.toBe(failure)
          if (change === 'newer-sync') {
            expect((await f.otherIndex.listJobs()).map(job => job.status)).toEqual(['done', 'done'])
            expect((await f.search()).length).toBeGreaterThan(0)
          } else expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
        } finally { gate.resolve(); await settled }
      }
    } finally { f.close() }
  },
)

it.each(['chunk-title', 'document-provenance'] as const)(
  'invalidates %s while preserving unrelated documents and index jobs',
  async change => {
    const f = await fixture()
    try {
      await f.index.synchronize([...f.chunks, ...await f.save('Other island memory', 'b')])
      await f.database.exec('PRAGMA recursive_triggers = OFF')
      await f.database.run("INSERT INTO indexing_jobs (id, documentId, kind, status, createdAt, updatedAt) VALUES ('other-kind', 'a', 'colbert-lite', 'done', 1, 1)")
      if (change === 'chunk-title') await f.database.run('UPDATE knowledge_chunks SET title = ? WHERE id = ?', ['Renamed notes', 'a-chunk'])
      else await f.database.run('UPDATE knowledge_documents SET sourceUri = ? WHERE id = ?', ['content://knowledge/current', 'a'])
      expect((await f.search()).every(hit => hit.documentId === 'b')).toBe(true)
      expect((await f.repository.listChunks('a'))[0].summaryNodeId).toBeUndefined()
      expect((await f.repository.listChunks('b'))[0].summaryNodeId).toBeDefined()
      expect(await f.database.getFirst("SELECT status FROM indexing_jobs WHERE id = 'other-kind'")).toEqual({ status: 'done' })
      await f.index.synchronize(await f.repository.listChunks('a'))
      expect(new Set((await f.search()).map(hit => hit.documentId))).toEqual(new Set(['a', 'b']))
    } finally { f.close() }
  },
)

it('keeps valid evidence across hit bookkeeping and rolls back source invalidation atomically', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    const results = await f.search()
    const state = await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')
    const documents = await f.database.getAll('SELECT * FROM knowledge_agentic_document_state')
    await f.database.run('UPDATE knowledge_chunks SET embeddingProvider = ?, lastHitAt = ? WHERE id = ?', ['hash', 30_000, 'a-chunk'])
    await f.repository.updateDocumentStatus('a', 'ready')
    expect(await f.search()).toEqual(results)
    expect(await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')).toEqual(state)
    expect(await f.database.getAll('SELECT * FROM knowledge_agentic_document_state')).toEqual(documents)
    await expect(f.database.transaction(async transaction => {
      await transaction.run('DELETE FROM knowledge_chunks WHERE id = ?', ['a-chunk'])
      throw new Error('rollback source mutation')
    })).rejects.toThrow('rollback source mutation')
    expect(await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')).toEqual(state)
    expect(await f.database.getAll('SELECT * FROM knowledge_agentic_document_state')).toEqual(documents)
    expect(await f.search()).toEqual(results)
    expect(f.counts()).toEqual({ entities: 2, relations: 1, summaries: 1, jobs: 2 })
  } finally { f.close() }
})

it.each(['raptor', 'graphrag'] as const)(
  'rechecks %s provenance after asynchronous hit accounting',
  async technique => {
    const f = await fixture()
    try {
      await f.index.synchronize(f.chunks)
      const guarded = createSqliteKnowledgeAgenticIndex(f.storage, { clock: f.clock, repository: {
        ...f.repository,
        async markFtsHits(...args) {
          await f.repository.markFtsHits(...args)
          await f.repository.deleteDocument('a')
        },
      } })
      expect(await guarded.search({ query: 'Island memory', limit: 4, techniques: [technique] })).toEqual([])
    } finally { f.close() }
  },
)

it('preserves the snapshot write contract while invalidating its previous derived evidence', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    const before = await f.repository.loadSnapshot()
    const target = { ...before, chunks: before.chunks.map(chunk => ({ ...chunk, content: 'Replacement travel notes' })) }
    await f.repository.replaceSnapshot(target, { expectedSnapshots: [before] })
    expect(await f.repository.loadSnapshot()).toEqual(target)
    expect(await f.search()).toEqual([])
    expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
    await f.index.synchronize(await f.repository.listChunks())
    expect((await f.search())[0]?.content).toContain('Replacement travel notes')
  } finally { f.close() }
})

it('upgrades a legacy index atomically, retries after migration failure, and preserves canonical source revisions', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    const snapshot = await f.repository.loadSnapshot()
    const sourceRevisions = await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')
    const counts = f.counts()
    await f.useLegacyIndexSchema()
    await f.database.run("INSERT INTO indexing_jobs (id, documentId, kind, status, createdAt, updatedAt) VALUES ('other-kind', 'a', 'colbert-lite', 'done', 1, 1)")
    let fail = true
    const failure = new Error('Agentic source migration failed')
    const migrating = f.createIndex({ get: async () => ({
      ...f.database,
      transaction: work => f.database.transaction(transaction => work({
        ...transaction,
        async exec(sql) {
          await transaction.exec(sql)
          if (fail && sql.includes('CREATE TRIGGER knowledge_agentic_document_update')) throw failure
        },
      })),
    }) })
    const input = { query: 'Island memory', limit: 4, techniques: ['raptor'] as const }
    await expect(migrating.search(input)).rejects.toBe(failure)
    expect(f.counts()).toEqual(counts)
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'knowledge_agentic_index_state'")).toBeNull()
    expect(await f.database.getFirst("SELECT name FROM sqlite_master WHERE name = 'knowledge_agentic_document_state'")).toBeNull()
    expect(await f.database.getAll("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_agentic_%'")).toEqual([])
    expect(await f.database.getFirst('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-agentic-index', 2])).toBeNull()
    expect(await f.repository.loadSnapshot()).toEqual(snapshot)
    fail = false
    expect((await migrating.search(input)).length).toBeGreaterThan(0)
    expect(f.counts()).toEqual(counts)
    expect(await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')).toEqual(sourceRevisions)
    expect(await f.repository.loadSnapshot()).toEqual(snapshot)
    expect(await f.database.getFirst("SELECT status FROM indexing_jobs WHERE id = 'other-kind'")).toEqual({ status: 'done' })
    await migrating.synchronize(f.chunks)
    expect((await migrating.search(input)).length).toBeGreaterThan(0)
    const state = await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')
    await f.createIndex().listJobs()
    expect(await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')).toEqual(state)
    expect(await f.database.getFirst('PRAGMA integrity_check')).toEqual({ integrity_check: 'ok' })
  } finally { f.close() }
})

it.each(['unchanged', 'replacement', 'replacement-recursive'] as const)(
  'resumes legacy recovery with %s sources after a rebuild failure', async change => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    const sourceRevisions = await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')
    await f.useLegacyIndexSchema()
    await f.database.exec(`PRAGMA recursive_triggers = ${change === 'replacement-recursive' ? 'ON' : 'OFF'}`)
    const failure = new Error('Legacy rebuild interrupted')
    const interrupted = f.createIndex({ get: async () => ({
      ...f.database,
      transaction: work => f.database.transaction(transaction => work({
        ...transaction,
        async run(sql, parameters) {
          if (sql.includes('INSERT OR REPLACE INTO graph_entities')) throw failure
          return transaction.run(sql, parameters)
        },
      })),
    }) })
    const input = { query: 'Island memory', limit: 4, techniques: ['raptor', 'graphrag'] as const }
    await expect(interrupted.search(input)).rejects.toBe(failure)
    expect(await f.database.getFirst('SELECT rebuildRequired FROM knowledge_agentic_document_state WHERE documentId = ?', ['a'])).toEqual({ rebuildRequired: 1 })
    expect(f.counts()).toMatchObject({ entities: 0, relations: 0, summaries: 0 })
    if (change !== 'unchanged') await f.save('Replacement travel notes')
    const resumed = f.createIndex()
    const hits = await resumed.search(input)
    expect(hits.length).toBeGreaterThan(0)
    if (change !== 'unchanged') expect(hits.some(hit => hit.content.includes('Replacement travel notes'))).toBe(true)
    expect(await f.database.getFirst('SELECT rebuildRequired FROM knowledge_agentic_document_state WHERE documentId = ?', ['a'])).toEqual({ rebuildRequired: 0 })
    if (change === 'unchanged') expect(await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')).toEqual(sourceRevisions)
    expect((await resumed.listJobs()).map(job => job.status)).toEqual(['done', 'done'])
  } finally { f.close() }
})

it('upgrades existing version-two source triggers atomically without resetting valid index data', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    await f.useVersionTwoSourceTriggers()
    const before = await f.database.getAll("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_agentic_%' ORDER BY name")
    const state = await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')
    const sourceRevisions = await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')
    const counts = f.counts()
    let fail = true
    const failure = new Error('Source trigger upgrade interrupted')
    const migrating = f.createIndex({ get: async () => ({
      ...f.database,
      transaction: work => f.database.transaction(transaction => work({
        ...transaction,
        async exec(sql) {
          await transaction.exec(sql)
          if (fail && sql.includes('CREATE TRIGGER knowledge_agentic_document_update')) throw failure
        },
      })),
    }) })
    const input = { query: 'Island memory', limit: 4, techniques: ['raptor'] as const }
    await expect(migrating.search(input)).rejects.toBe(failure)
    expect(await f.database.getAll("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'knowledge_agentic_%' ORDER BY name")).toEqual(before)
    expect(await f.database.getFirst('SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?', ['knowledge-agentic-index', 3])).toBeNull()
    expect(await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')).toEqual(state)
    expect(f.counts()).toEqual(counts)
    fail = false
    expect((await migrating.search(input)).length).toBeGreaterThan(0)
    expect(await f.database.getFirst('SELECT * FROM knowledge_agentic_index_state')).toEqual(state)
    expect(await f.database.getAll('SELECT id, retrievalRevision FROM knowledge_chunks')).toEqual(sourceRevisions)
    expect(f.counts()).toEqual(counts)
    await f.database.run('UPDATE knowledge_agentic_document_state SET rebuildRequired = 1 WHERE documentId = ?', ['a'])
    await f.save('Replacement travel notes')
    expect((await f.createIndex().search({ ...input, query: 'travel' }))[0]?.content).toContain('Replacement travel notes')
  } finally { f.close() }
})

it('can replace source records before lazy version-two index trigger upgrades', async () => {
  const f = await fixture()
  try {
    await f.index.synchronize(f.chunks)
    await f.useVersionTwoSourceTriggers()
    await f.database.run('UPDATE knowledge_agentic_document_state SET rebuildRequired = 1 WHERE documentId = ?', ['a'])
    await f.save('Replacement travel notes')
    expect((await f.createIndex().search({ query: 'travel', limit: 4, techniques: ['raptor'] }))[0]?.content).toContain('Replacement travel notes')
  } finally { f.close() }
})

it.each(['clear', 'document-clear'] as const)(
  'honors %s while legacy recovery is waiting for source chunks',
  async change => {
    const f = await fixture()
    await f.index.synchronize(f.chunks)
    await f.useLegacyIndexSchema()
    const started = deferred(), gate = deferred()
    const migrating = createSqliteKnowledgeAgenticIndex(f.storage, { clock: f.clock, repository: {
      ...f.repository,
      async listChunks(...args) {
        const chunks = await f.repository.listChunks(...args)
        started.resolve()
        await gate.promise
        return chunks
      },
    } })
    const input = { query: 'Island memory', limit: 4, techniques: ['raptor'] as const }
    const pending = migrating.search(input)
    try {
      await started.promise
      if (change === 'clear') await f.index.clear()
      else await f.index.deleteDocument('a')
      gate.resolve()
      expect(await pending).toEqual([])
      expect(await f.createIndex().search(input)).toEqual([])
      expect(await f.database.getFirst('SELECT rebuildRequired FROM knowledge_agentic_document_state WHERE documentId = ?', ['a'])).toEqual({ rebuildRequired: 0 })
      expect(f.counts()).toEqual({ entities: 0, relations: 0, summaries: 0, jobs: 0 })
    } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
  },
)

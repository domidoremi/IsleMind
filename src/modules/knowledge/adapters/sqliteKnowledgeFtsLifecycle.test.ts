import { expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { selectiveKnowledgeRestoreTargets } from '../application/portableKnowledgeSnapshot'
import {
  KNOWLEDGE_CHUNK_RECORD_SCHEMA, KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  type KnowledgeChunkRecord, type KnowledgeDocumentRecord, type KnowledgeFtsSearchHit,
  type KnowledgeRepositoryOperationOptions,
} from '../contracts'
import { createSqliteKnowledgeRepository, KnowledgeRepositoryCancelledError, KnowledgeRepositoryDataError } from './sqliteKnowledgeRepository'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(yes => { resolve = yes })
  return { promise, resolve }
}

async function fixture(chunkCount = 1) {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  let queue: Promise<unknown> = Promise.resolve()
  let beforeOpen: (() => Promise<void>) | undefined
  let afterRead: (() => Promise<void>) | undefined
  let afterCommit: (() => void) | undefined
  let inTransaction = false
  let opens = 0
  const reads: { parameterCount: number; inTransaction: boolean }[] = []
  const transactions: ('commit' | 'rollback')[] = []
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
      const rows = native.query(sql).all(...parameters) as Row[]
      reads.push({ parameterCount: parameters.length, inTransaction })
      await afterRead?.()
      return rows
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
      inTransaction = true
      let result
      try {
        result = await work(executor)
        native.exec('COMMIT')
        transactions.push('commit')
      } catch (error) {
        native.exec('ROLLBACK')
        transactions.push('rollback')
        throw error
      } finally { inTransaction = false }
      afterCommit?.()
      return result
    }),
  }
  const repository = createSqliteKnowledgeRepository({ get: async () => {
    opens += 1
    await beforeOpen?.()
    return database
  } }, { clock: { now: () => 10_000 } })
  async function save(id = 'a', count = 1) {
    const document: KnowledgeDocumentRecord = {
      schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: 'Island memory', mimeType: 'text/plain',
      size: count * 21, chunkCount: count, status: 'ready', sourceUri: `file:///${id}.txt`, rawPath: `${id}.txt`,
      createdAt: 10_000, updatedAt: 10_000,
    }
    const chunks: KnowledgeChunkRecord[] = Array.from({ length: count }, (_, ordinal) => ({
      schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `${id}-chunk-${ordinal}`, documentId: id, title: document.title,
      content: 'Island memory archive', ordinal, chunkIndex: ordinal, createdAt: 10_000,
    }))
    await repository.saveDocument(document, chunks)
  }
  await save('a', chunkCount)
  await save('b')
  const search = () => repository.searchFts({ query: 'Island memory', limit: chunkCount + 1 })
  const hits = await search()
  reads.length = 0
  transactions.length = 0
  return {
    repository, database, native, hits, save, search, reads, transactions,
    opens: () => opens,
    beforeOpen: (hook?: typeof beforeOpen) => { beforeOpen = hook },
    afterRead: (hook?: typeof afterRead) => { afterRead = hook },
    afterCommit: (hook?: typeof afterCommit) => { afterCommit = hook },
    close: () => native.close(),
  }
}

function importSource(id: string, parts: string[], overrides: Partial<KnowledgeDocumentRecord> = {}) {
  const document: KnowledgeDocumentRecord = {
    schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: 'Meeting notes', mimeType: 'text/plain',
    size: 60, chunkCount: parts.length, status: 'ready', contentHash: 'source-marker',
    sourceUri: 'Meeting notes', createdAt: 100, updatedAt: 100, ...overrides,
  }
  const chunks = parts.map((content, ordinal): KnowledgeChunkRecord => ({
    schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `${id}:${ordinal}`, documentId: id, title: document.title, ordinal, content, createdAt: 100,
  }))
  return { document, chunks }
}

it('serializes identical imports and leaves the original document, chunks and search entries untouched', async () => {
  const f = await fixture()
  try {
    const parts = Array.from({ length: 151 }, (_, index) => `Field observations ${index}`)
    const first = importSource('first', parts, { status: 'extracting' })
    const next = importSource('next', parts, { createdAt: 500 })
    const options = { reuseIdentical: true }
    const saved = await Promise.all([
      f.repository.saveDocument(first.document, first.chunks, options),
      f.repository.saveDocument(next.document, next.chunks, options),
    ])
    expect(saved).toEqual([undefined, { existing: first.document }])
    await f.repository.updateDocumentStatus(first.document.id, 'ready')
    const reopened = createSqliteKnowledgeRepository({ get: async () => f.database })
    const original = await reopened.loadSnapshot()
    const changes = () => f.native.query('SELECT total_changes() AS count').get().count
    const before = changes()
    const ready = original.documents.find(item => item.id === 'first')!
    expect(await reopened.saveDocument(next.document, next.chunks, options)).toEqual({ existing: ready })
    expect(changes()).toBe(before)
    expect(await reopened.loadSnapshot()).toEqual(original)
    expect(await reopened.listChunks('next')).toEqual([])
    expect(f.native.query("SELECT COUNT(*) AS count FROM knowledge_fts WHERE documentId = 'first'").get().count).toBe(parts.length)
    const revised = importSource('last-page-edit', [...parts.slice(0, -1), 'Updated last observation'])
    expect(await reopened.saveDocument(revised.document, revised.chunks, options)).toBeUndefined()
    expect(await reopened.listChunks(revised.document.id)).toEqual(revised.chunks)
  } finally { f.close() }
})

it('compares ordered text, not just a content marker, and never substitutes diagnostic data or overwrites another source', async () => {
  const f = await fixture()
  try {
    const parts = ['North bay', 'West river']
    const options = { reuseIdentical: true }
    const probe = importSource('knowledge-self-test-1', parts)
    const edited = importSource('edited', [parts[0], 'Revised'])
    const swapped = importSource('swapped', [...parts].reverse())
    const named = importSource('named', parts, { title: 'Other title' })
    const linked = importSource('linked', parts, { sourceUri: 'https://example.org/notes' })
    const local = importSource('local', parts, { rawPath: 'archive/notes.txt' })
    const original = importSource('original', parts)
    for (const { document, chunks } of [probe, edited, swapped, named, linked, local, original]) {
      expect(await f.repository.saveDocument(document, chunks, options)).toBeUndefined()
    }
    const damaged = importSource('damaged', parts, { updatedAt: 1_000 })
    await f.repository.saveDocument(damaged.document, damaged.chunks)
    await f.database.run('DELETE FROM knowledge_chunks WHERE id = ?', ['damaged:1'])
    const failed = importSource('failed', parts, { status: 'error', updatedAt: 2_000 })
    await f.repository.saveDocument(failed.document, failed.chunks)
    const next = importSource('another', parts)
    const before = await f.repository.loadSnapshot()
    expect(await f.repository.saveDocument(next.document, next.chunks, options)).toEqual({ existing: original.document })
    const reusedId = importSource('original', ['New content'])
    await expect(f.repository.saveDocument(reusedId.document, reusedId.chunks, options)).rejects.toMatchObject({ name: 'KnowledgeRepositoryConflictError' })
    expect(await f.repository.loadSnapshot()).toEqual(before)
    // Authorized snapshot/recovery writes retain their exact ID semantics.
    await f.repository.saveDocument(next.document, next.chunks)
    expect(await f.repository.listChunks('another')).toHaveLength(2)
  } finally { f.close() }
})

it('does not acknowledge a duplicate or create a second copy after the comparison is cancelled', async () => {
  const f = await fixture()
  try {
    const original = importSource('kept', ['Source text'])
    const another = importSource('cancelled', ['Source text'])
    await f.repository.saveDocument(original.document, original.chunks)
    const controller = new AbortController()
    f.afterRead(async () => { controller.abort() })
    await expect(f.repository.saveDocument(another.document, another.chunks, {
      signal: controller.signal, reuseIdentical: true,
    })).rejects.toBeInstanceOf(KnowledgeRepositoryCancelledError)
    f.afterRead()
    expect(await f.repository.listChunks('cancelled')).toEqual([])
    expect(await f.repository.listChunks('kept')).toEqual(original.chunks)
  } finally { f.close() }
})

it('reviews all old chunks and document metadata, even for a replacement without chunks', async () => {
  const f = await fixture(2)
  try {
    const revision = (documentIds: string[]) => f.repository.loadRestoreRevision({
      selective: { documentIds, chunkOwners: new Map(), memories: [], reviewedAt: 1_000 },
    })
    const opens = f.opens()
    const empty = await revision([])
    expect(f.opens()).toBe(opens)
    const initial = await revision(['a'])
    await f.save('b', 2)
    await f.repository.markFtsHits(f.hits)
    expect(await revision(['a'])).toBe(initial)
    await f.database.run('UPDATE knowledge_documents SET title = ? WHERE id = ?', ['Renamed', 'a'])
    const renamed = await revision(['a'])
    expect(renamed).not.toBe(initial)
    await f.database.run('UPDATE knowledge_chunks SET content = ? WHERE id = ?', ['New text', 'a-chunk-1'])
    expect(await revision(['a'])).not.toBe(renamed)
    expect(await revision([])).toBe(empty)
  } finally { f.close() }
})

it('checks normalized incoming chunk IDs against other documents without tracking their unrelated changes', async () => {
  const f = await fixture()
  try {
    const selective = selectiveKnowledgeRestoreTargets({
      documents: [{ id: ' a ', title: 'Notes', mimeType: 'text/plain', size: 12, chunkCount: 1,
        status: 'ready', createdAt: 1, updatedAt: 1 }],
      chunks: [{ id: ' new   chunk ', documentId: ' a ', title: 'Notes', content: 'Restored', ordinal: 0, createdAt: 1 }],
    }, 1_000)
    const review = () => f.repository.loadRestoreRevision({ selective })
    const initial = await review()
    await f.save('b', 2)
    expect(await review()).toBe(initial)
    await f.database.run('UPDATE knowledge_chunks SET id = ? WHERE id = ?', ['new chunk', 'b-chunk-1'])
    await expect(review()).rejects.toThrow('another document')
  } finally { f.close() }
})

it.each(['new IDs', 'reused ID', 'no chunks'] as const)(
  'replaces a selected document and all its old searchable text with %s', async mode => {
    const f = await fixture(2)
    try {
      const before = await f.repository.loadSnapshot()
      const document = before.documents.find(item => item.id === 'a')
      const first = before.chunks.find(item => item.id === 'a-chunk-0')
      if (!document || !first) throw new Error('Missing local document fixture')
      const chunks = mode === 'no chunks' ? [] : [{ ...first,
        id: mode === 'new IDs' ? 'replacement' : first.id, content: 'Updated transcript',
      }]
      const replacement = { ...document, chunkCount: chunks.length }
      const target = f.repository.prepareReplacementSnapshot({ memories: [], documents: [replacement], chunks }, before)
      await f.repository.replaceSnapshot(target, { expectedSnapshots: [before] })

      expect(await f.repository.readLocalSource({ type: 'knowledge', documentId: 'a' }))
        .toEqual({ type: 'knowledge', document: replacement, chunks })
      expect(await f.repository.listChunks('b')).toEqual(before.chunks.filter(item => item.documentId === 'b'))
      const search = async (query: string) => (await f.repository.searchFts({ query, limit: 10 })).map(hit => hit.id)
      expect(await search('archive')).toEqual(['b-chunk-0'])
      expect(await search('transcript')).toEqual(chunks.map(chunk => chunk.id))
    } finally { f.close() }
  },
)

it.each(['different owner', 'missing chunk', 'missing document'] as const)(
  'rejects a conflicting selective document restore before changing SQLite: %s', async conflict => {
    const f = await fixture()
    try {
      const before = await f.repository.loadSnapshot()
      const document = before.documents.find(item => item.id === 'a')
      const chunk = before.chunks.find(item => item.documentId === 'a')
      if (!document || !chunk) throw new Error('Missing local document fixture')
      const incoming = { ...chunk, id: conflict === 'different owner' ? 'b-chunk-0' : chunk.id, content: 'Changed' }
      expect(() => f.repository.prepareReplacementSnapshot({
        memories: [], documents: conflict === 'missing document' ? [] : [document],
        chunks: conflict === 'missing chunk' ? [] : [incoming],
      }, before)).toThrow(KnowledgeRepositoryDataError)
      expect(await f.repository.loadSnapshot()).toEqual(before)
      expect(await f.search()).toEqual(f.hits)
    } finally { f.close() }
  },
)

it('retains order, duplicate scores, and candidates after repeated hit attribution at the same clock', async () => {
  const f = await fixture()
  try {
    const a = f.hits.find(hit => hit.documentId === 'a')!
    const b = f.hits.find(hit => hit.documentId === 'b')!
    const selected = [{ ...b, score: 0.25 }, { ...a, score: -4.2 }, { ...b, score: 42 }]
    await f.repository.markFtsHits(selected)
    await f.repository.markFtsHits(selected)
    expect(await f.repository.filterCurrentFtsHits(selected)).toEqual(selected)
    expect(f.native.query('SELECT lastHitAt FROM knowledge_chunks ORDER BY id').all()).toEqual([
      { lastHitAt: 10_000 }, { lastHitAt: 10_000 },
    ])
    expect(f.reads).toEqual([{ parameterCount: 2, inTransaction: true }])
    expect(f.transactions).toEqual(['commit', 'commit', 'commit'])
  } finally { f.close() }
})

it.each(['document deletion', 'chunk deletion', 'orphaned chunk', 'same-text replacement'] as const)(
  'drops stale evidence after %s while retaining an unchanged source',
  async change => {
    const f = await fixture()
    try {
      const a = f.hits.find(hit => hit.documentId === 'a')!
      const b = f.hits.find(hit => hit.documentId === 'b')!
      if (change === 'document deletion') await f.repository.deleteDocument('a')
      else if (change === 'chunk deletion') await f.database.run('DELETE FROM knowledge_chunks WHERE id = ?', [a.id])
      else if (change === 'orphaned chunk') await f.database.run('DELETE FROM knowledge_documents WHERE id = ?', [a.documentId])
      else {
        await f.save()
        const replacement = (await f.search()).find(hit => hit.id === a.id)!
        expect(replacement).toEqual({ ...a, retrievalRevision: expect.any(String) })
        expect(replacement.retrievalRevision).not.toBe(a.retrievalRevision)
      }
      expect(await f.repository.filterCurrentFtsHits([a, b])).toEqual([b])
    } finally { f.close() }
  },
)

it.each(['sourceUri', 'rawPath'] as const)(
  'drops changed document %s even when the chunk revision is unchanged',
  async field => {
    const f = await fixture()
    try {
      const a = f.hits.find(hit => hit.documentId === 'a')!
      const b = f.hits.find(hit => hit.documentId === 'b')!
      await f.database.run(`UPDATE knowledge_documents SET ${field} = ? WHERE id = ?`, ['replacement-path', a.documentId])
      expect(f.native.query('SELECT retrievalRevision FROM knowledge_chunks WHERE id = ?').get(a.id))
        .toEqual({ retrievalRevision: a.retrievalRevision })
      expect(await f.repository.filterCurrentFtsHits([a, b])).toEqual([b])
    } finally { f.close() }
  },
)

it('compares all returned source fields while leaving scores owned by the caller', async () => {
  const f = await fixture()
  try {
    const hit = f.hits[0]
    const changed: KnowledgeFtsSearchHit[] = [
      { ...hit, id: 'missing-chunk' },
      { ...hit, retrievalRevision: 'different-revision' },
      { ...hit, documentId: 'different-document' },
      { ...hit, title: 'Different title' },
      { ...hit, content: 'Different content' },
      { ...hit, ordinal: hit.ordinal + 1 },
      { ...hit, chunkIndex: undefined },
      { ...hit, sourceUri: undefined },
      { ...hit, rawPath: undefined },
    ]
    const rescored = { ...hit, score: 123 }
    expect(await f.repository.filterCurrentFtsHits([...changed, rescored])).toEqual([rescored])
  } finally { f.close() }
})

it('captures candidate fields, ordering, scores, and the signal before opening storage', async () => {
  const f = await fixture()
  const started = deferred(), gate = deferred()
  const selected = f.hits.map(hit => ({ ...hit }))
  const expected = selected.map(hit => ({ ...hit }))
  const options: KnowledgeRepositoryOperationOptions = { signal: new AbortController().signal }
  f.beforeOpen(async () => { started.resolve(); await gate.promise })
  const pending = f.repository.filterCurrentFtsHits(selected, options)
  try {
    await started.promise
    selected[0].title = 'Mutated title'
    selected[0].score = 999
    selected.reverse()
    selected.pop()
    const replacement = new AbortController()
    replacement.abort()
    options.signal = replacement.signal
    gate.resolve()
    expect(await pending).toEqual(expected)
  } finally { gate.resolve(); await Promise.allSettled([pending]); f.close() }
})

it('skips storage for empty input and rejects an already cancelled request', async () => {
  const f = await fixture()
  try {
    const opens = f.opens()
    expect(await f.repository.filterCurrentFtsHits([])).toEqual([])
    const controller = new AbortController()
    controller.abort()
    await expect(f.repository.filterCurrentFtsHits([], { signal: controller.signal }))
      .rejects.toBeInstanceOf(KnowledgeRepositoryCancelledError)
    await expect(f.repository.filterCurrentFtsHits(f.hits, { signal: controller.signal }))
      .rejects.toBeInstanceOf(KnowledgeRepositoryCancelledError)
    expect(f.opens()).toBe(opens)
    expect(f.reads).toEqual([])
    expect(f.transactions).toEqual([])
  } finally { f.close() }
})

it('rejects cancellation while opening storage using the captured signal', async () => {
  const f = await fixture()
  const started = deferred(), gate = deferred()
  const controller = new AbortController()
  const options: KnowledgeRepositoryOperationOptions = { signal: controller.signal }
  f.beforeOpen(async () => { started.resolve(); await gate.promise })
  const pending = f.repository.filterCurrentFtsHits(f.hits, options)
  const settled = Promise.allSettled([pending])
  try {
    await started.promise
    controller.abort()
    options.signal = undefined
    gate.resolve()
    await expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryCancelledError)
    expect(f.reads).toEqual([])
  } finally { gate.resolve(); await settled; f.close() }
})

it('rejects cancellation before transaction admission without reading canonical rows', async () => {
  const f = await fixture()
  const started = deferred(), gate = deferred()
  const blocker = f.database.transaction(async () => { started.resolve(); await gate.promise })
  await started.promise
  const controller = new AbortController()
  const opened = deferred()
  f.beforeOpen(async () => { opened.resolve() })
  const pending = f.repository.filterCurrentFtsHits(f.hits, { signal: controller.signal })
  const settled = Promise.allSettled([pending])
  try {
    await opened.promise
    // Let the initialized repository enqueue its transaction behind the blocker.
    await Promise.resolve()
    await Promise.resolve()
    controller.abort()
    gate.resolve()
    await expect(pending).rejects.toBeInstanceOf(KnowledgeRepositoryCancelledError)
    expect(f.reads).toEqual([])
  } finally { gate.resolve(); await Promise.allSettled([blocker, settled]); f.close() }
})

it.each(['read', 'commit'] as const)(
  'rejects cancellation after the final canonical %s',
  async boundary => {
    const f = await fixture()
    const controller = new AbortController()
    if (boundary === 'read') f.afterRead(async () => { controller.abort() })
    else f.afterCommit(() => { controller.abort() })
    try {
      await expect(f.repository.filterCurrentFtsHits(f.hits, { signal: controller.signal }))
        .rejects.toBeInstanceOf(KnowledgeRepositoryCancelledError)
      expect(f.transactions).toEqual([boundary === 'read' ? 'rollback' : 'commit'])
    } finally { f.close() }
  },
)

it('keeps bounded batches in one transaction ahead of a queued source change', async () => {
  const f = await fixture(1_001)
  const started = deferred(), gate = deferred()
  f.afterRead(async () => { f.afterRead(); started.resolve(); await gate.promise })
  const pending = f.repository.filterCurrentFtsHits(f.hits)
  let update: Promise<unknown> = Promise.resolve()
  try {
    await started.promise
    let updated = false
    update = f.database.run('UPDATE knowledge_documents SET sourceUri = ?', ['new-source'])
      .then(() => { updated = true })
    await Promise.resolve()
    expect(updated).toBe(false)
    gate.resolve()
    expect(await pending).toEqual(f.hits)
    await update
    expect(f.reads.length).toBeGreaterThan(1)
    expect(f.reads.every(read => read.inTransaction && read.parameterCount <= 999)).toBe(true)
    expect(f.transactions).toEqual(['commit'])
    expect(await f.repository.filterCurrentFtsHits(f.hits)).toEqual([])
  } finally { gate.resolve(); await Promise.allSettled([pending, update]); f.close() }
})

it('propagates storage failures and leaves the owner queue usable', async () => {
  const f = await fixture()
  const failure = new Error('Canonical read failed')
  f.afterRead(async () => { throw failure })
  try {
    await expect(f.repository.filterCurrentFtsHits(f.hits)).rejects.toBe(failure)
    expect(f.transactions).toEqual(['rollback'])
    f.afterRead()
    expect(await f.repository.filterCurrentFtsHits(f.hits)).toEqual(f.hits)
  } finally { f.close() }
})

// Run with Bun against owned in-memory SQLite only. No device or provider access.
const assert = require('node:assert/strict')
const { Database } = require('bun:sqlite')
const { createSqliteKnowledgeAgenticIndex } = require('../src/modules/knowledge/adapters/sqliteKnowledgeAgenticIndex.ts')
const { createSqliteKnowledgeColbertIndex } = require('../src/modules/knowledge/adapters/sqliteKnowledgeColbertIndex.ts')
const { createSqliteKnowledgeHybridIndex } = require('../src/modules/knowledge/adapters/sqliteKnowledgeHybridIndex.ts')
const { buildExactKnowledgeScope, buildKnowledgeScope } = require('../src/modules/knowledge/domain/knowledgeScope.ts')
const { createLocalKnowledgeEmbedding } = require('../src/modules/knowledge/domain/localVectorIndex.ts')
const {
  createSqliteKnowledgeRepository,
} = require('../src/modules/knowledge/adapters/sqliteKnowledgeRepository.ts')
const { createKnowledgeDocumentImporter } = require('../src/modules/knowledge/application/knowledgeDocumentImporter.ts')
const { createMemoryCandidatePersistenceUseCase } = require('../src/modules/knowledge/application/memoryCandidatePersistence.ts')
const { createMemoryExtractionUseCase } = require('../src/modules/knowledge/application/memoryExtraction.ts')
const { createPortableKnowledgeSnapshotService } = require('../src/modules/knowledge/application/portableKnowledgeSnapshot.ts')
const {
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  KNOWLEDGE_CHUNK_RECORD_SCHEMA,
  LOCAL_USER_MEMORY_SCOPE_ID,
} = require('../src/modules/knowledge/contracts.ts')

function fixture() {
  const native = new Database(':memory:')
  let afterRun
  const executor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const result = native.query(sql).run(...values)
      if (afterRun) afterRun(sql)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst(sql, values = []) { return native.query(sql).get(...values) },
    async getAll(sql, values = []) { return native.query(sql).all(...values) },
  }
  let tail = Promise.resolve()
  const database = {
    ...executor,
    transaction(work) {
      const result = tail.then(async () => {
        native.exec('BEGIN IMMEDIATE')
        try {
          const value = await work(executor)
          native.exec('COMMIT')
          return value
        } catch (error) {
          native.exec('ROLLBACK')
          throw error
        }
      })
      tail = result.then(() => undefined, () => undefined)
      return result
    },
  }
  const provider = { get: async () => database }
  const repository = createSqliteKnowledgeRepository(
    provider,
    { clock: { now: () => 100 } },
  )
  return { native, repository, provider, database, setAfterRun: callback => { afterRun = callback } }
}

async function holdTransactions(database) {
  let release
  let enter
  const ready = new Promise(resolve => { enter = resolve })
  const pending = database.transaction(async () => {
    enter()
    await new Promise(resolve => { release = resolve })
  })
  await ready
  return async () => { release(); await pending }
}

const memory = (id, overrides = {}) => ({
  id, content: `Reviewed memory ${id}`, status: 'pending', sourceKind: 'manual',
  createdAt: 100, updatedAt: 100, ...overrides,
})
const document = (id, overrides = {}) => ({
  schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: `Reviewed document ${id}`,
  mimeType: 'text/plain', size: 16, chunkCount: 1, status: 'ready',
  contentHash: `hash-${id}`, createdAt: 100, updatedAt: 100, ...overrides,
})
const chunk = id => ({
  schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: `chunk-${id}`, documentId: id,
  title: `Reviewed document ${id}`, content: `Searchable text ${id}`, ordinal: 0, createdAt: 100,
})
const conflict = { name: 'KnowledgeRepositoryConflictError' }
const cases = []
function check(name, work) { cases.push({ name, work }) }

function importDocument(repository, synchronize, options = { signal: new AbortController().signal }) {
  return createKnowledgeDocumentImporter({
    repository, index: { synchronize }, clock: { now: () => 100 },
    ids: { next: prefix => `${prefix}-import` },
  }).import({ title: 'Notes', mimeType: 'text/plain', size: 5, text: 'Notes' }, options)
}

function restoreChunk(repository, record) {
  return createPortableKnowledgeSnapshotService({
    repository, replaceSnapshot: repository.replaceSnapshot,
    clock: { now: () => 100 }, fallbackChunkTitle: () => 'Notes',
  }).importSnapshot({ memories: [], documents: [document(record.documentId)], chunks: [record] })
}

const exactHeading = '甲'.repeat(510) + '🟦'
const left = 'A'.repeat(256)
const right = 'B'.repeat(254)
for (const [name, content, expected] of [
  ['headings', `## ${exactHeading}\n## ${exactHeading}尾`, { headingPath: ['Notes', exactHeading, '甲'.repeat(510) + '…'] }],
  ['entities', `Alpha ${'X'.repeat(513)} Beta Gamma ${'Y'.repeat(512)}`, {
    entities: ['Alpha', 'Beta', 'Gamma', 'Y'.repeat(512)], relations: ['Beta->Gamma'],
  }],
  ['relations', `${left} ${right} ${'C'.repeat(257)} Delta`, {
    entities: [left, right, 'C'.repeat(257), 'Delta'], relations: [`${left}->${right}`, `${'C'.repeat(257)}->Delta`],
  }],
]) {
  check(`import preserves text and bounds derived ${name}`, async ({ repository }) => {
    const result = await createKnowledgeDocumentImporter({ repository, index: { synchronize: async () => {} } })
      .import({ title: 'Notes', mimeType: 'text/plain', size: content.length, text: content }, { signal: new AbortController().signal })
    assert.equal((await repository.listDocuments())[0].status, 'ready')
    const [saved] = await repository.listChunks(result.documentId)
    assert.equal(saved.content, content)
    for (const [field, value] of Object.entries(expected)) assert.deepEqual(saved[field], value)
  })

  check(`legacy restore preserves text and bounds missing ${name}`, async ({ repository }) => {
    await restoreChunk(repository, { ...chunk('legacy'), title: 'Notes', content })
    const [restored] = await repository.listChunks('legacy')
    assert.equal(restored.content, content)
    for (const [field, value] of Object.entries(expected)) assert.deepEqual(restored[field], value)
  })
}

check('restore still rejects explicit oversized metadata before replacing existing documents', async ({ repository }) => {
  const original = document('original')
  await repository.saveDocument(original, [chunk(original.id)])
  for (const field of ['headingPath', 'entities', 'relations']) {
    await assert.rejects(restoreChunk(repository, { ...chunk('legacy'), [field]: ['x'.repeat(513)] }), {
      name: 'KnowledgeRepositoryDataError',
    })
  }
  assert.deepEqual(await repository.listDocuments(), [original])
})

for (const [name, content, expectedEntities] of [
  ['a filtered identifier', 'X'.repeat(513), []],
  ['a gap between entities', `Alpha ${'X'.repeat(513)} Beta`, ['Alpha', 'Beta']],
]) {
  check(`graph indexing respects empty metadata after import of ${name}`, async ({ repository, provider, native }) => {
    const graph = createSqliteKnowledgeAgenticIndex(provider, { repository })
    await createKnowledgeDocumentImporter({
      repository, index: { synchronize: async (_document, chunks, options) => { await graph.synchronize(chunks, options) } },
    }).import({ title: 'Notes', mimeType: 'text/plain', size: content.length, text: content }, { signal: new AbortController().signal })
    assert.deepEqual(native.query('SELECT name FROM graph_entities ORDER BY name').all().map(row => row.name), expectedEntities)
    assert.equal(native.query('SELECT count(*) AS count FROM graph_relations').get().count, 0)
  })
}

check('graph indexing still derives missing entities and relations for legacy rows', async ({ repository, provider }) => {
  const graph = createSqliteKnowledgeAgenticIndex(provider, { repository })
  await repository.saveDocument(document('legacy'), [{ ...chunk('legacy'), content: 'Alpha Beta' }])
  const result = await graph.synchronize(await repository.listChunks('legacy'))
  assert.equal(result.graphEntityCount, 2)
  assert.equal(result.graphRelationCount, 1)
})

for (const [name, metadata, match] of [
  ['entity quality', { entities: ['Alpha Station'], relations: [], qualityScore: 1 }, 'alpha'],
  ['relation frequency', { entities: ['Alpha', 'Beta'], relations: ['Alpha->Beta:orbits'], qualityScore: 0 }, 'orbits'],
  ['entity quality without tokenizer support', { entities: ['Остров'], relations: [], qualityScore: 1 }, 'ОСТРОВ'],
]) {
  check(`graph search cannot record a hit based on ${name} alone`, async ({ repository, provider }) => {
    const graph = createSqliteKnowledgeAgenticIndex(provider, { repository })
    const record = { ...chunk('graph'), content: 'Alpha Station orbits Beta. Остров.', ...metadata }
    await repository.saveDocument(document('graph'), [record])
    await graph.synchronize([record])
    const search = query => graph.search({ query, limit: 4, techniques: ['graphrag'] })
    const misses = await search('Telescope')
    const [untouched] = await repository.listChunks('graph')
    assert.deepEqual({ hits: misses.map(hit => hit.id), lastHitAt: untouched.lastHitAt }, { hits: [], lastHitAt: undefined })
    assert.deepEqual((await search(match)).map(hit => hit.chunkId), [record.id])
    assert.equal((await repository.listChunks('graph'))[0].lastHitAt, 100)
  })
}

for (const technique of ['graphrag', 'raptor', 'colbert']) {
  check(`${technique} scopes candidates before limiting results and recording hits`, async ({ repository, provider }) => {
    const index = technique === 'colbert'
      ? createSqliteKnowledgeColbertIndex(provider, { repository })
      : createSqliteKnowledgeAgenticIndex(provider, { repository })
    const selected = { ...chunk('selected'), content: 'Aurora Station', entities: ['Aurora Station'], relations: [] }
    // Fill ColBERT's initial candidate window with stronger matches from another document.
    const others = Array.from({ length: technique === 'colbert' ? 24 : 1 }, (_, ordinal) => ({
      ...chunk('other'), id: `other-${ordinal}`, ordinal, title: 'Unselected',
      content: 'Aurora Lantern', entities: ['Aurora Lantern'], relations: [],
    }))
    await repository.saveDocument(document('selected'), [selected])
    await repository.saveDocument(document('other', { title: 'Unselected', chunkCount: others.length }), others)
    await index.synchronize([selected, ...others])
    const search = async knowledgeScope => {
      const hits = await index.search({
        query: 'Aurora Lantern', limit: 1, knowledgeScope,
        ...(technique === 'colbert' ? {} : { techniques: [technique] }),
      })
      return hits.map(hit => hit.documentId)
    }

    assert.deepEqual(await search(buildExactKnowledgeScope(['selected'])), ['selected'])
    assert.deepEqual(await search(buildKnowledgeScope(['Reviewed document'])), ['selected'])
    assert.deepEqual(await search(buildExactKnowledgeScope([])), [])
    assert.ok((await repository.listChunks('other')).every(saved => saved.lastHitAt === undefined))
    assert.equal((await repository.listChunks('selected'))[0].lastHitAt, technique === 'graphrag' ? 100 : undefined)
    assert.deepEqual(await search(), ['other'])
  })
}

for (const technique of ['fts', 'hybrid', 'graphrag', 'raptor', 'colbert']) {
  check(`${technique} keeps self-test documents out of ordinary retrieval`, async ({ repository, provider, native }) => {
    const selected = 'knowledge-self-test-1', other = 'knowledge-self-test-2'
    const title = 'Self test notes', query = 'Aurora Lantern'
    const chunks = [selected, other, 'ordinary'].map(id => ({
      ...chunk(id), title, content: query, entities: [query], relations: [],
    }))
    for (const record of chunks) await repository.saveDocument(document(record.documentId, { title }), [record])

    let search = input => repository.searchFts(input)
    if (technique === 'hybrid') {
      const hybrid = createSqliteKnowledgeHybridIndex(provider, {
        repository,
        queryEmbedding: { resolve: async ({ query }) => ({ source: 'local-hash', embedding: createLocalKnowledgeEmbedding(query) }) },
      })
      await hybrid.synchronizeEmbeddings(chunks, { embeddingMode: 'local' })
      search = input => hybrid.searchHybrid({ ...input, embeddingMode: 'local' })
    } else if (technique !== 'fts') {
      const index = technique === 'colbert'
        ? createSqliteKnowledgeColbertIndex(provider, { repository })
        : createSqliteKnowledgeAgenticIndex(provider, { repository })
      await index.synchronize(chunks)
      search = input => index.search({ ...input, ...(technique === 'colbert' ? {} : { techniques: [technique] }) })
    }
    const ids = async knowledgeScope => [...new Set((await search({ query, limit: 10, knowledgeScope })).map(hit => hit.documentId))]
    const ordinary = await ids()
    if (technique === 'hybrid') {
      const cached = native.query('SELECT resultJson FROM rag_query_cache WHERE query = ?').get(query)
      assert.deepEqual(JSON.parse(cached.resultJson).map(hit => hit.documentId), ['ordinary'])
    }
    assert.deepEqual(ordinary, ['ordinary'])
    assert.deepEqual(await ids(buildKnowledgeScope([title])), ['ordinary'])
    assert.deepEqual(await ids(buildExactKnowledgeScope([selected])), [selected])
    assert.deepEqual(await ids(), ['ordinary'])
    assert.equal((await repository.listChunks(other))[0].lastHitAt, undefined)
  })
}

async function indexRaptorDocument({ repository, provider }) {
  const index = createSqliteKnowledgeAgenticIndex(provider, { repository })
  const chunks = Array.from({ length: 5 }, (_, ordinal) => ({
    ...chunk('raptor'), id: `raptor-source-${ordinal}`, ordinal, title: 'Harbor',
    content: ordinal === 1 || ordinal === 4 ? 'Alpha Beta' : 'Alpha',
  }))
  await repository.saveDocument(document('raptor', { title: 'Harbor', chunkCount: chunks.length }), chunks)
  assert.equal((await index.synchronize(chunks)).raptorNodeCount, 3)
  return query => index.search({ query, limit: 4, techniques: ['raptor'] })
}

check('a higher RAPTOR level cannot qualify a summary with no lexical or vector match', async context => {
  const search = await indexRaptorDocument(context)
  assert.deepEqual((await search('Telescope')).map(hit => hit.id), [])
  const matches = await search('Alpha')
  assert.equal(matches.length, 3)
  assert.equal(matches[0].id, 'raptor-raptor-root')
  assert.ok((await context.repository.listChunks('raptor')).every(saved => saved.lastHitAt === undefined))
})

check('RAPTOR cites a specific passage only for a summary of one original chunk', async context => {
  const search = await indexRaptorDocument(context)
  const matches = await search('Beta')
  assert.deepEqual(Object.fromEntries(matches.map(hit => [hit.id, hit.chunkId])), {
    'raptor-raptor-root': undefined,
    'raptor-raptor-l1-0': undefined,
    'raptor-raptor-l1-1': 'raptor-source-4',
  })
  for (const hit of matches) {
    const source = await context.repository.readLocalSource({ type: hit.type, documentId: hit.documentId })
    assert.ok(source.chunks.some(chunk => (!hit.chunkId || chunk.id === hit.chunkId) && chunk.content.includes('Beta')))
  }
})

check('a previously stored long index error remains readable and can be cleared on recovery', async ({ repository, native }) => {
  const original = document('previous')
  await repository.saveDocument(original, [chunk(original.id)])
  const message = 'x'.repeat(1_201)
  native.query('UPDATE knowledge_documents SET status = ?, error = ? WHERE id = ?').run('error', message, original.id)
  const [failed] = await repository.listDocuments()
  assert.deepEqual(failed, { ...original, status: 'error', error: message })
  await repository.updateDocumentStatus(original.id, 'ready', undefined, { expectedDocument: failed })
  assert.deepEqual(await repository.listDocuments(), [original])
})

for (const length of [2_048, 2_049]) {
  check(`an index failure of length ${length} leaves the import recoverable in lists and snapshots`, async ({ repository }) => {
    const failure = new Error('x'.repeat(2_046) + '🟦' + (length === 2_049 ? '!' : ''))
    await assert.rejects(importDocument(repository, async () => { throw failure }), error => error === failure)
    const [failed] = await repository.listDocuments()
    assert.equal(failed.status, 'error')
    assert.equal(failed.error, length === 2_048 ? failure.message : 'x'.repeat(2_046) + '…')
    const snapshot = await repository.loadSnapshot()
    assert.deepEqual(snapshot.documents, [failed])
    assert.equal(snapshot.chunks[0].content, 'Notes')
    await assert.rejects(repository.updateDocumentStatus(failed.id, 'error', 'x'.repeat(2_049)), {
      name: 'KnowledgeRepositoryDataError',
    })
    assert.deepEqual(await repository.listDocuments(), [failed])
  })
}

check('an import can finish after its index updates derived metadata', async ({ repository, native }) => {
  const result = await importDocument(repository, async document => {
    native.query('UPDATE knowledge_chunks SET embeddingProvider = ?, summaryNodeId = ? WHERE documentId = ?')
      .run('onnx', 'summary', document.id)
  })
  assert.equal((await repository.listDocuments())[0].status, 'ready')
  assert.equal((await repository.listChunks(result.documentId))[0].summaryNodeId, 'summary')
})

check('an import does not report success after the indexed document was removed', async ({ repository }) => {
  await assert.rejects(importDocument(repository, document => repository.deleteDocument(document.id)), conflict)
  assert.deepEqual(await repository.listDocuments(), [])
})

check('cancellation as the document commits skips indexing and leaves a recoverable record', async ({ repository }) => {
  const controller = new AbortController()
  const options = { signal: controller.signal }
  let started = false
  const pending = importDocument({
    ...repository,
    async saveDocument(...args) {
      await repository.saveDocument(...args)
      controller.abort()
      options.signal = new AbortController().signal
    },
  }, async () => { started = true }, options)
  await assert.rejects(pending, { name: 'KnowledgeDocumentImportCancelledError' })
  assert.equal(started, false)
  assert.equal((await repository.listDocuments())[0].status, 'error')
})

for (const outcome of ['success', 'failure']) {
  check(`late index ${outcome} leaves replacement chunks and their pending status alone`, async ({ repository }) => {
    const failure = new Error('Old index failed')
    const pending = importDocument(repository, async (_document, chunks) => {
      const [stored] = await repository.listDocuments()
      await repository.saveDocument(stored, [{ ...chunks[0], content: 'Updated notes' }])
      if (outcome === 'failure') throw failure
    })
    await assert.rejects(pending, outcome === 'failure' ? error => error === failure : conflict)
    const [retained] = await repository.listDocuments()
    assert.equal(retained.status, 'extracting')
    assert.equal(retained.error, undefined)
    assert.equal((await repository.listChunks(retained.id))[0].content, 'Updated notes')
  })
}

check('a failure from an earlier index attempt cannot undo a completed recovery', async ({ repository }) => {
  const failure = new Error('Old index failed')
  await assert.rejects(importDocument(repository, async document => {
    await repository.updateDocumentStatus(document.id, 'ready')
    throw failure
  }), error => error === failure)
  const [retained] = await repository.listDocuments()
  assert.equal(retained.status, 'ready')
  assert.equal(retained.error, undefined)
})

check('status recovery acknowledges the indexed source and clears its old failure without replacing chunks', async ({ repository, native }) => {
  const reviewed = document('recover', { status: 'error', error: 'Indexing interrupted' })
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const chunks = await repository.listChunks(reviewed.id)
  await repository.updateDocumentStatus(reviewed.id, 'ready', undefined, {
    expectedDocument: reviewed, expectedChunks: chunks,
  })
  const { error: _oldError, ...recovered } = reviewed
  assert.deepEqual((await repository.listDocuments())[0], { ...recovered, status: 'ready' })
  assert.deepEqual(await repository.listChunks(reviewed.id), chunks)
  assert.equal(native.query('SELECT count(*) AS count FROM knowledge_fts WHERE documentId = ?').get(reviewed.id).count, 1)
})

check('status recovery rejects changed and missing reviewed documents', async ({ repository }) => {
  const reviewed = document('recover', { status: 'error' })
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const replacement = { ...reviewed, title: 'Unreviewed replacement' }
  await repository.saveDocument(replacement, [chunk(reviewed.id)])
  await assert.rejects(repository.updateDocumentStatus(reviewed.id, 'ready', undefined, {
    expectedDocument: reviewed,
  }), conflict)
  assert.deepEqual((await repository.listDocuments())[0], replacement)
  await repository.deleteDocument(reviewed.id)
  await assert.rejects(repository.updateDocumentStatus(reviewed.id, 'ready', undefined, {
    expectedDocument: reviewed,
  }), conflict)
  assert.deepEqual(await repository.listDocuments(), [])
})

check('status recovery rejects same-tick chunk replacements despite unchanged document metadata', async ({ repository }) => {
  const reviewed = document('recover', { status: 'error' })
  const original = chunk(reviewed.id)
  await repository.saveDocument(reviewed, [original])
  const expectedChunks = await repository.listChunks(reviewed.id)
  await repository.saveDocument(reviewed, [{ ...original, content: 'Unreviewed content' }])
  await assert.rejects(repository.updateDocumentStatus(reviewed.id, 'ready', undefined, {
    expectedDocument: reviewed, expectedChunks,
  }), conflict)
  assert.equal((await repository.listDocuments())[0].status, 'error')
  assert.equal((await repository.listChunks(reviewed.id))[0].content, 'Unreviewed content')
})

check('status recovery allows index-derived provenance and retrieval timestamps to change', async ({ repository, native }) => {
  const reviewed = document('recover', { status: 'error' })
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const expectedChunks = await repository.listChunks(reviewed.id)
  native.query('UPDATE knowledge_chunks SET embeddingProvider = ?, summaryNodeId = ?, lastHitAt = ? WHERE documentId = ?')
    .run('hash', 'rebuilt-summary', 101, reviewed.id)
  await repository.updateDocumentStatus(reviewed.id, 'ready', undefined, {
    expectedDocument: reviewed, expectedChunks,
  })
  assert.equal((await repository.listDocuments())[0].status, 'ready')
  assert.equal((await repository.listChunks(reviewed.id))[0].summaryNodeId, 'rebuilt-summary')
})

check('status recovery detaches reviewed chunks before waiting for transaction admission', async ({ repository, database }) => {
  const reviewed = document('recover', { status: 'error' })
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const expectedDocument = { ...reviewed }, expectedChunks = await repository.listChunks(reviewed.id)
  const release = await holdTransactions(database)
  const pending = repository.updateDocumentStatus(reviewed.id, 'ready', undefined, { expectedDocument, expectedChunks })
  expectedDocument.title = 'Caller mutation'
  expectedChunks[0].content = 'Caller mutation'
  await release()
  await pending
  assert.equal((await repository.listDocuments())[0].status, 'ready')
  assert.equal((await repository.listChunks(reviewed.id))[0].content, chunk(reviewed.id).content)
})

check('status recovery uses the original cancelled signal after queued transaction admission', async ({ repository, database }) => {
  const reviewed = document('recover', { status: 'error' })
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const release = await holdTransactions(database)
  const controller = new AbortController(), options = { expectedDocument: reviewed, signal: controller.signal }
  const pending = repository.updateDocumentStatus(reviewed.id, 'ready', undefined, options)
  controller.abort()
  options.signal = new AbortController().signal
  const rejected = assert.rejects(pending, { name: 'KnowledgeRepositoryCancelledError' })
  await release()
  await rejected
  assert.equal((await repository.listDocuments())[0].status, 'error')
})

check('cancelled status acknowledgement rolls back the persisted update', async ({ repository, setAfterRun }) => {
  const reviewed = document('recover', { status: 'error' })
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const controller = new AbortController()
  setAfterRun(sql => { if (sql.startsWith('UPDATE knowledge_documents SET status')) controller.abort() })
  await assert.rejects(repository.updateDocumentStatus(reviewed.id, 'ready', undefined, {
    expectedDocument: reviewed, signal: controller.signal,
  }), { name: 'KnowledgeRepositoryCancelledError' })
  assert.equal((await repository.listDocuments())[0].status, 'error')
})

check('repeated extraction queues the next preference without touching previous review decisions', async ({ repository }) => {
  const extraction = createMemoryExtractionUseCase(createMemoryCandidatePersistenceUseCase(repository))
  const input = {
    conversationId: 'ordinary', memoryEnabled: true, sourceDetails: { deterministic: 'rules', model: 'model' },
    messages: ['简洁回答', '逐项解释', '短段落', '举例说明', '中英对照', '先给结论'].map((value, index) => ({
      id: `turn-${index}`, role: 'user', status: 'done', content: `我喜欢${value}。`,
    })),
  }
  const first = await extraction.extract({ ...input, messages: input.messages.slice(0, 5) })
  assert.equal(first.length, 5)
  const [accepted, rejected] = await repository.listMemories()
  await repository.updateMemoryStatus(accepted.id, 'active', { expectedMemory: accepted, expectedActiveMemory: null })
  await repository.updateMemoryStatus(rejected.id, 'disabled', { expectedMemory: rejected })
  const before = await repository.listMemories()
  assert.deepEqual(await extraction.extract(input), ['用户偏好：先给结论'])
  assert.deepEqual(await extraction.extract(input), [])
  const after = await repository.listMemories()
  const added = after.find(item => item.content === '用户偏好：先给结论')
  assert.equal(added.status, 'pending')
  assert.deepEqual(added.sourceMessageIds, ['turn-5'])
  assert.deepEqual(after.filter(item => item.id !== added.id), before)
})

check('simultaneous replies in different chats queue a shared preference only once', async ({ repository }) => {
  const extraction = createMemoryExtractionUseCase(createMemoryCandidatePersistenceUseCase(repository))
  const extract = conversationId => extraction.extract({
    conversationId, memoryEnabled: true, sourceDetails: { deterministic: 'rules', model: 'model' },
    messages: [{ id: `turn-${conversationId}`, role: 'user', status: 'done', content: '我喜欢表格对比。' }],
  })
  const added = await Promise.all([extract('first'), extract('second')])
  assert.deepEqual(added.flat(), ['用户偏好：表格对比'])
  const records = await repository.listMemories()
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'pending')
  assert.deepEqual(records[0].sourceMessageIds, [`turn-${records[0].conversationId}`])
})

check('self-test memory extraction and search preserve identical user memories and their hit times', async ({ repository }) => {
  const extraction = createMemoryExtractionUseCase(createMemoryCandidatePersistenceUseCase(repository))
  const input = {
    memoryEnabled: true, sourceDetails: { deterministic: 'rules', model: 'model' },
    messages: [{ id: 'original', role: 'user', status: 'done', content: 'My trail is velvet-river.' }],
  }
  const original = await extraction.extract({ ...input, conversationId: 'ordinary' })
  assert.equal(original.length, 1)
  const manual = { status: 'active', content: 'Preferred route: velvet-river' }
  await repository.saveMemory(memory('ordinary-manual', manual))
  const before = await repository.listMemories()
  const user = { kind: 'user', id: LOCAL_USER_MEMORY_SCOPE_ID }
  for (const record of before) assert.deepEqual(record.scope, user)

  const scope = { kind: 'conversation', id: 'self-test' }
  const sources = ['first', 'second']
  assert.deepEqual(await extraction.extract({
    ...input, conversationId: scope.id, conversationMemoryOnly: true,
    messages: sources.map(id => ({ ...input.messages[0], id })),
  }), original)
  await repository.saveMemory(memory('self-test-manual', { ...manual, scope }))
  const hits = await repository.searchMemories({
    query: 'velvet-river', limit: 5, statuses: ['pending', 'active'], scopes: [scope],
  })
  assert.equal(hits.length, 2)
  assert.ok(hits.some(hit => hit.id === 'self-test-manual'))
  assert.deepEqual(hits.find(hit => hit.content === original[0])?.sourceMessageIds, sources)
  const after = await repository.listMemories()
  assert.deepEqual(after.filter(record => record.scope.kind === 'user'), before)
  for (const hit of hits) assert.equal(after.find(record => record.id === hit.id)?.lastHitAt, 100)
})

check('activation refuses same-ID content changes even within the same clock tick', async ({ repository }) => {
  const reviewed = await repository.saveMemory(memory('changed'))
  const changed = await repository.saveMemory({ ...reviewed, content: 'Unreviewed replacement' })
  await assert.rejects(repository.updateMemoryStatus(reviewed.id, 'active', {
    expectedMemory: reviewed, expectedActiveMemory: null,
  }), conflict)
  assert.deepEqual((await repository.listMemories())[0], changed)
})

check('activation refuses a disappeared reviewed target instead of reporting a successful no-op', async ({ repository }) => {
  const reviewed = await repository.saveMemory(memory('removed'))
  await repository.deleteMemory(reviewed.id)
  await assert.rejects(repository.updateMemoryStatus(reviewed.id, 'active', {
    expectedMemory: reviewed, expectedActiveMemory: null,
  }), conflict)
  assert.deepEqual(await repository.listMemories(), [])
})

check('rejection refuses a replacement record with the same ID', async ({ repository }) => {
  const reviewed = await repository.saveMemory(memory('replaced'))
  await repository.deleteMemory(reviewed.id)
  const replacement = await repository.saveMemory(memory(reviewed.id, {
    content: 'New record', scope: { kind: 'conversation', id: 'new-scope' },
    conversationId: 'new-scope', sourceKind: 'imported',
  }))
  await assert.rejects(repository.deleteMemory(reviewed.id, { expectedMemory: reviewed }), conflict)
  assert.deepEqual((await repository.listMemories())[0], replacement)
})

check('activation cannot supersede an active logical fact that appeared after review', async ({ repository }) => {
  const fact = { subject: 'User', key: 'color', value: 'Amber' }
  const reviewed = await repository.saveMemory(memory('candidate', fact))
  const unseen = await repository.saveMemory(memory('unseen-active', {
    ...fact, value: 'Blue', content: 'Use blue', status: 'active',
  }))
  await assert.rejects(repository.updateMemoryStatus(reviewed.id, 'active', {
    expectedMemory: reviewed, expectedActiveMemory: null,
  }), conflict)
  const records = await repository.listMemories()
  assert.equal(records.find(item => item.id === reviewed.id).status, 'pending')
  assert.deepEqual(records.find(item => item.id === unseen.id), unseen)
})

check('activation compares the reviewed conflicting fact as well as the candidate', async ({ repository }) => {
  const fact = { subject: 'User', key: 'color' }
  const active = await repository.saveMemory(memory('active', { ...fact, value: 'Blue', status: 'active' }))
  const reviewed = await repository.saveMemory(memory('candidate', { ...fact, value: 'Amber' }))
  const changedActive = await repository.saveMemory({ ...active, sourceDetail: 'Changed provenance' })
  await assert.rejects(repository.updateMemoryStatus(reviewed.id, 'active', {
    expectedMemory: reviewed, expectedActiveMemory: active,
  }), conflict)
  assert.deepEqual((await repository.listMemories()).find(item => item.id === active.id), changedActive)
})

check('confirmed memory clear removes only the displayed snapshot, not new unseen records', async ({ repository, native }) => {
  const reviewed = await repository.saveMemory(memory('reviewed'))
  const unseen = await repository.saveMemory(memory('unseen'))
  await repository.clearMemories({ expectedMemories: [reviewed] })
  assert.deepEqual(await repository.listMemories(), [unseen])
  assert.equal(native.query('SELECT count(*) AS count FROM memory_fts WHERE id = ?').get(unseen.id).count, 1)
})

check('a stale memory clear rolls back all selected canonical and FTS records', async ({ repository, native }) => {
  const first = await repository.saveMemory(memory('first'))
  const second = await repository.saveMemory(memory('second'))
  const changed = await repository.saveMemory({ ...second, content: 'Changed second' })
  await assert.rejects(repository.clearMemories({ expectedMemories: [first, second] }), conflict)
  const records = await repository.listMemories()
  assert.deepEqual(records.find(item => item.id === first.id), first)
  assert.deepEqual(records.find(item => item.id === second.id), changed)
  assert.equal(native.query('SELECT count(*) AS count FROM memory_fts').get().count, 2)
})

check('document deletion refuses changed source identity and retains canonical chunks and FTS', async ({ repository, native }) => {
  const reviewed = document('changed')
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const changed = { ...reviewed, contentHash: 'unreviewed-source', title: 'Changed document' }
  await repository.saveDocument(changed, [chunk(reviewed.id)])
  await assert.rejects(repository.deleteDocument(reviewed.id, { expectedDocument: reviewed }), conflict)
  assert.deepEqual(await repository.listDocuments(), [changed])
  assert.equal((await repository.listChunks(reviewed.id)).length, 1)
  assert.equal(native.query('SELECT count(*) AS count FROM knowledge_fts').get().count, 1)
})

check('confirmed document clear preserves new unseen documents and their indexes', async ({ repository, native }) => {
  const reviewed = document('reviewed')
  const unseen = document('unseen')
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  await repository.saveDocument(unseen, [chunk(unseen.id)])
  await repository.clearDocuments({ expectedDocuments: [reviewed] })
  assert.deepEqual(await repository.listDocuments(), [unseen])
  assert.deepEqual((await repository.listChunks()).map(item => item.documentId), [unseen.id])
  assert.equal(native.query('SELECT count(*) AS count FROM knowledge_fts').get().count, 1)
})

check('a stale document clear rolls back every selected document, chunk and FTS record', async ({ repository, native }) => {
  const first = document('first')
  const second = document('second')
  await repository.saveDocument(first, [chunk(first.id)])
  await repository.saveDocument(second, [chunk(second.id)])
  await repository.saveDocument({ ...second, title: 'Changed second' }, [chunk(second.id)])
  await assert.rejects(repository.clearDocuments({ expectedDocuments: [first, second] }), conflict)
  assert.equal((await repository.listDocuments()).length, 2)
  assert.equal((await repository.listChunks()).length, 2)
  assert.equal(native.query('SELECT count(*) AS count FROM knowledge_fts').get().count, 2)
})

check('explicit empty confirmations never fall through to a full clear', async ({ repository }) => {
  const retained = await repository.saveMemory(memory('retained'))
  const retainedDocument = document('retained')
  await repository.saveDocument(retainedDocument, [chunk(retainedDocument.id)])
  await repository.clearMemories({ expectedMemories: [] })
  await repository.clearDocuments({ expectedDocuments: [] })
  assert.deepEqual(await repository.listMemories(), [retained])
  assert.deepEqual(await repository.listDocuments(), [retainedDocument])
})

check('unchanged review supports activation, reopen, disabling and explicit rejection', async ({ repository, provider }) => {
  const reviewed = await repository.saveMemory(memory('unchanged'))
  await repository.updateMemoryStatus(reviewed.id, 'active', { expectedMemory: reviewed, expectedActiveMemory: null })
  const reopened = createSqliteKnowledgeRepository(provider, { clock: { now: () => 101 } })
  const active = (await reopened.listMemories())[0]
  assert.equal(active.status, 'active')
  assert.equal(active.lastConfirmedAt, 100)
  await reopened.updateMemoryStatus(active.id, 'disabled', { expectedMemory: active })
  const disabled = (await reopened.listMemories())[0]
  assert.equal(disabled.status, 'disabled')
  await reopened.deleteMemory(disabled.id, { expectedMemory: disabled })
  assert.deepEqual(await reopened.listMemories(), [])
})

check('explicit review of both logical facts authorizes supersession and persists truthful provenance', async ({ repository, native }) => {
  const fact = { subject: 'User', key: 'color' }
  const active = await repository.saveMemory(memory('active', { ...fact, value: 'Blue', status: 'active' }))
  const reviewed = await repository.saveMemory(memory('candidate', { ...fact, value: 'Amber' }))
  await repository.updateMemoryStatus(reviewed.id, 'active', { expectedMemory: reviewed, expectedActiveMemory: active })
  const records = await repository.listMemories()
  assert.equal(records.find(item => item.id === active.id).status, 'superseded')
  const confirmed = records.find(item => item.id === reviewed.id)
  assert.equal(confirmed.status, 'active')
  assert.equal(confirmed.supersedesId, active.id)
  assert.equal(confirmed.conflictWithId, undefined)
  assert.equal(native.query('SELECT count(*) AS count FROM memory_fts').get().count, 2)
})

check('competing writes with the same confirmation snapshot cannot both succeed', async ({ repository }) => {
  const reviewed = await repository.saveMemory(memory('competing'))
  const options = { expectedMemory: reviewed, expectedActiveMemory: null }
  const results = await Promise.allSettled([
    repository.updateMemoryStatus(reviewed.id, 'active', options),
    repository.updateMemoryStatus(reviewed.id, 'disabled', options),
  ])
  assert.deepEqual(results.map(item => item.status), ['fulfilled', 'rejected'])
  assert.equal(results[1].reason.name, conflict.name)
  assert.equal((await repository.listMemories())[0].status, 'active')
})

check('omitting the reviewed active-fact snapshot never implicitly authorizes supersession', async ({ repository }) => {
  const fact = { subject: 'User', key: 'color' }
  const active = await repository.saveMemory(memory('active', { ...fact, value: 'Blue', status: 'active' }))
  const reviewed = await repository.saveMemory(memory('candidate', { ...fact, value: 'Amber' }))
  await assert.rejects(repository.updateMemoryStatus(reviewed.id, 'active', { expectedMemory: reviewed }), conflict)
  assert.deepEqual((await repository.listMemories()).find(item => item.id === active.id), active)
})

check('a confirmation snapshot cannot authorize a different target ID', async ({ repository }) => {
  const reviewed = await repository.saveMemory(memory('reviewed'))
  const other = await repository.saveMemory(memory('other'))
  await assert.rejects(repository.deleteMemory(other.id, { expectedMemory: reviewed }), conflict)
  assert.equal((await repository.listMemories()).length, 2)
  const reviewedDocument = document('reviewed')
  const otherDocument = document('other')
  await repository.saveDocument(reviewedDocument, [chunk(reviewedDocument.id)])
  await repository.saveDocument(otherDocument, [chunk(otherDocument.id)])
  await assert.rejects(repository.deleteDocument(otherDocument.id, { expectedDocument: reviewedDocument }), conflict)
  assert.equal((await repository.listDocuments()).length, 2)
})

check('cancellation before a confirmed mutation leaves every record intact', async ({ repository }) => {
  const reviewed = await repository.saveMemory(memory('cancelled'))
  const reviewedDocument = document('cancelled')
  await repository.saveDocument(reviewedDocument, [chunk(reviewedDocument.id)])
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(repository.clearMemories({ expectedMemories: [reviewed], signal: controller.signal }), { name: 'KnowledgeRepositoryCancelledError' })
  await assert.rejects(repository.clearDocuments({ expectedDocuments: [reviewedDocument], signal: controller.signal }), { name: 'KnowledgeRepositoryCancelledError' })
  assert.deepEqual(await repository.listMemories(), [reviewed])
  assert.deepEqual(await repository.listDocuments(), [reviewedDocument])
})

check('cancellation after memory FTS deletion rolls back the entire confirmed clear', async ({ repository, native, setAfterRun }) => {
  const reviewed = await repository.saveMemory(memory('cancelled'))
  const controller = new AbortController()
  setAfterRun(sql => { if (sql.startsWith('DELETE FROM memory_fts')) controller.abort() })
  await assert.rejects(repository.clearMemories({
    expectedMemories: [reviewed], signal: controller.signal,
  }), { name: 'KnowledgeRepositoryCancelledError' })
  setAfterRun(undefined)
  assert.deepEqual(await repository.listMemories(), [reviewed])
  assert.equal(native.query('SELECT count(*) AS count FROM memory_fts').get().count, 1)
})

check('cancellation after document FTS deletion rolls back documents, chunks and search records', async ({ repository, native, setAfterRun }) => {
  const reviewed = document('cancelled')
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const controller = new AbortController()
  setAfterRun(sql => { if (sql.startsWith('DELETE FROM knowledge_fts')) controller.abort() })
  await assert.rejects(repository.clearDocuments({
    expectedDocuments: [reviewed], signal: controller.signal,
  }), { name: 'KnowledgeRepositoryCancelledError' })
  setAfterRun(undefined)
  assert.deepEqual(await repository.listDocuments(), [reviewed])
  assert.equal((await repository.listChunks()).length, 1)
  assert.equal(native.query('SELECT count(*) AS count FROM knowledge_fts').get().count, 1)
})

for (const action of ['activate', 'delete']) {
  check(`queued memory ${action} retains the original reviewed record despite caller mutation`, async ({ repository, native, database }) => {
    const reviewed = await repository.saveMemory(memory('reviewed'))
    const release = await holdTransactions(database)
    const options = { expectedMemory: reviewed, expectedActiveMemory: null }
    const pending = action === 'activate'
      ? repository.updateMemoryStatus(reviewed.id, 'active', options)
      : repository.deleteMemory(reviewed.id, options)
    native.query('UPDATE memories SET content = ? WHERE id = ?').run('Unreviewed replacement', reviewed.id)
    reviewed.content = 'Unreviewed replacement'
    await release()
    await assert.rejects(pending, conflict)
    const retained = (await repository.listMemories())[0]
    assert.equal(retained.content, 'Unreviewed replacement')
    assert.equal(retained.status, 'pending')
  })
}

check('queued activation retains the originally reviewed active fact and its provenance', async ({ repository, native, database }) => {
  const fact = { subject: 'User', key: 'color' }
  const active = await repository.saveMemory(memory('active', { ...fact, value: 'Blue', status: 'active', sourceMessageIds: ['shown-source'] }))
  const reviewed = await repository.saveMemory(memory('candidate', { ...fact, value: 'Amber' }))
  const release = await holdTransactions(database)
  const pending = repository.updateMemoryStatus(reviewed.id, 'active', { expectedMemory: reviewed, expectedActiveMemory: active })
  native.query('UPDATE memories SET sourceMessageIdsJson = ? WHERE id = ?').run(JSON.stringify(['unreviewed-source']), active.id)
  active.sourceMessageIds[0] = 'unreviewed-source'
  await release()
  await assert.rejects(pending, conflict)
  assert.equal((await repository.listMemories()).find(item => item.id === active.id).status, 'active')
})

check('queued memory clear cannot expand its displayed collection through caller mutation', async ({ repository, database }) => {
  const reviewed = await repository.saveMemory(memory('reviewed'))
  const unseen = await repository.saveMemory(memory('unseen'))
  const release = await holdTransactions(database)
  const expectedMemories = [reviewed]
  const pending = repository.clearMemories({ expectedMemories })
  expectedMemories.push(unseen)
  await release()
  await pending
  assert.deepEqual(await repository.listMemories(), [unseen])
})

check('queued document deletion retains the original reviewed title despite caller mutation', async ({ repository, native, database }) => {
  const reviewed = document('reviewed')
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  const release = await holdTransactions(database)
  const pending = repository.deleteDocument(reviewed.id, { expectedDocument: reviewed })
  native.query('UPDATE knowledge_documents SET title = ? WHERE id = ?').run('Unreviewed title', reviewed.id)
  reviewed.title = 'Unreviewed title'
  await release()
  await assert.rejects(pending, conflict)
  assert.equal((await repository.listDocuments())[0].title, 'Unreviewed title')
  assert.equal((await repository.listChunks())[0].documentId, reviewed.id)
})

check('queued document clear cannot expand its displayed collection through caller mutation', async ({ repository, database }) => {
  const reviewed = document('reviewed')
  const unseen = document('unseen')
  await repository.saveDocument(reviewed, [chunk(reviewed.id)])
  await repository.saveDocument(unseen, [chunk(unseen.id)])
  const release = await holdTransactions(database)
  const expectedDocuments = [reviewed]
  const pending = repository.clearDocuments({ expectedDocuments })
  expectedDocuments.push(unseen)
  await release()
  await pending
  assert.deepEqual(await repository.listDocuments(), [unseen])
  assert.equal((await repository.listChunks())[0].documentId, unseen.id)
})

check('queued mutations retain the original cancellation signal if the caller replaces its options', async ({ repository, database }) => {
  const reviewed = await repository.saveMemory(memory('reviewed'))
  const controller = new AbortController()
  const release = await holdTransactions(database)
  const transaction = database.transaction.bind(database)
  let queued
  const admitted = new Promise(resolve => { queued = resolve })
  database.transaction = work => {
    const result = transaction(work)
    queued()
    return result
  }
  const options = { expectedMemories: [reviewed], signal: controller.signal }
  const pending = repository.clearMemories(options)
  await admitted
  controller.abort()
  options.signal = new AbortController().signal
  await release()
  await assert.rejects(pending, { name: 'KnowledgeRepositoryCancelledError' })
  assert.deepEqual(await repository.listMemories(), [reviewed])
})

async function run() {
  let failures = 0
  for (const { name, work } of cases) {
    const value = fixture()
    try {
      await work(value)
      console.log(`PASS ${name}`)
    } catch (error) {
      failures++
      console.error(`FAIL ${name}\n${error.stack}`)
    } finally {
      value.native.close()
    }
  }
  console.log(JSON.stringify({
    capturedAt: new Date().toISOString(), category: 'host in-memory SQLite regression',
    cases: cases.length, passed: cases.length - failures, failed: failures,
    actualSupplierAttempts: 0, deviceOperations: 0,
  }))
  if (failures) process.exitCode = 1
}

run().catch(error => { console.error(error); process.exitCode = 1 })

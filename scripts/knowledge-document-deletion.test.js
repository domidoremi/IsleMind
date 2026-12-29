// Exercise the actual app binding on a disposable host SQLite database.
const { lifecycleSqliteFixture } = require('./native-lifecycle-sqlite-fixture')
const { KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, KNOWLEDGE_CHUNK_RECORD_SCHEMA } = require('../src/modules/knowledge/contracts')

let mockFixture, binding
jest.mock('@/platform/storage', () => ({
  ...jest.requireActual('@/platform/storage'),
  createExpoSqliteDatabaseProvider: () => mockFixture.provider,
}))
jest.mock('@/modules/providers', () => jest.requireActual('@/modules/providers/providerConfigurationMutation'))

const query = 'Aurora Lantern'

beforeEach(() => {
  mockFixture = lifecycleSqliteFixture()
  jest.isolateModules(() => { binding = require('../src/bootstrap/knowledgeRepository') })
})
afterEach(() => mockFixture.native.close())

async function seed(id) {
  const document = { schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id, title: id, mimeType: 'text/plain',
    size: query.length, chunkCount: 1, status: 'ready', createdAt: 1, updatedAt: 1 }
  const chunk = { schema: KNOWLEDGE_CHUNK_RECORD_SCHEMA, id: 'chunk-' + id, documentId: id, title: id,
    content: query, entities: [query], ordinal: 0, createdAt: 1 }
  await binding.knowledgeRepository.saveDocument(document, [chunk])
  await binding.synchronizeKnowledgeChunkIndexes([chunk], { embeddingMode: 'local', localEmbeddingModelSource: 'none' })
  mockFixture.native.prepare(
    "INSERT INTO embedding_jobs(id, chunkId, status, source, updatedAt) VALUES (?, ?, 'pending', 'provider', 1)",
  ).run('job-' + id, chunk.id)
  return document
}

// Each fixture document owns one chunk. A restart can observe any committed state.
function coverage() {
  return [
    'SELECT count(*) AS n FROM knowledge_documents',
    'SELECT count(*) AS n FROM knowledge_chunks',
    'SELECT count(*) AS n FROM knowledge_fts',
    'SELECT count(DISTINCT chunkId) AS n FROM chunk_embeddings',
    'SELECT count(DISTINCT chunkId) AS n FROM embedding_jobs',
    'SELECT count(DISTINCT chunkId) AS n FROM colbert_embeddings',
    'SELECT count(DISTINCT documentId) AS n FROM raptor_nodes',
    'SELECT count(DISTINCT documentId) AS n FROM graph_entities',
    'SELECT count(*) AS n FROM knowledge_colbert_document_state',
    'SELECT count(*) AS n FROM knowledge_agentic_document_state',
  ].map(sql => mockFixture.native.prepare(sql).get().n)
}

it.each(['single', 'selected', 'all'])('never commits a partial %s deletion', async mode => {
  const first = await seed('first'), second = await seed('second')
  const before = coverage()
  expect(before).toEqual(before.map(() => 2))
  const db = await mockFixture.provider.get()
  const { transaction } = db
  const commits = []
  db.transaction = async work => {
    const result = await transaction(work)
    commits.push(coverage())
    return result
  }
  if (mode === 'single') await binding.deleteKnowledgeDocumentRecords(first.id, { expectedDocument: first })
  else await binding.clearKnowledgeRecords(mode === 'all' ? {} : { expectedDocuments: [first] })
  const remaining = mode === 'all' ? [] : [second.id]
  expect(coverage()).toEqual(before.map(() => remaining.length))
  expect(commits.length).toBeGreaterThan(0)
  for (const committed of commits) expect(committed).toEqual(before.map(() => committed[0]))
  expect((await binding.knowledgeRepository.listDocuments()).map(doc => doc.id)).toEqual(remaining)
  for (const index of [binding.knowledgeColbertIndex, binding.knowledgeAgenticIndex]) {
    const hits = await index.search({ query, limit: 5, techniques: ['raptor'] })
    expect(hits.map(hit => hit.documentId)).toEqual(remaining)
  }
})

it.each(['cancel', 'failure'])('rolls back a batch on %s after chunk removal without replacing the original vectors', async mode => {
  const expectedDocuments = [await seed('one'), await seed('two')]
  const vectors = () => mockFixture.native.prepare('SELECT * FROM chunk_embeddings ORDER BY chunkId').all()
  const originalVectors = vectors()
  const before = coverage()
  const revision = () => mockFixture.native.prepare('SELECT revision FROM knowledge_hybrid_cache_state').get().revision
  const original = revision()
  const controller = new AbortController()
  if (mode === 'cancel') {
    const db = await mockFixture.provider.get()
    const { run } = db
    db.run = async (sql, args) => {
      const result = await run(sql, args)
      if (sql.startsWith('DELETE FROM knowledge_chunks')) controller.abort()
      return result
    }
  } else {
    mockFixture.native.exec(`CREATE TRIGGER fail_last BEFORE DELETE ON knowledge_documents WHEN OLD.id = 'two'
      BEGIN SELECT RAISE(ABORT, 'last delete failed'); END;`)
  }
  await expect(binding.clearKnowledgeRecords({ expectedDocuments, signal: controller.signal }))
    .rejects.toThrow(mode === 'cancel' ? /cancelled/ : /last delete failed/)
  expect(coverage()).toEqual(before)
  expect(revision()).toBe(original)
  expect(vectors()).toEqual(originalVectors)
})

it.each([
  'knowledge_hybrid_source_delete', 'knowledge_hybrid_cache_source_delete',
  'knowledge_colbert_chunk_delete', 'knowledge_colbert_document_delete',
  'knowledge_agentic_chunk_delete', 'knowledge_agentic_document_delete',
])(
  'preserves the document if a recorded migration is missing %s', async trigger => {
    const document = await seed('intact')
    const before = coverage()
    mockFixture.native.exec('DROP TRIGGER ' + trigger)
    await expect(binding.deleteKnowledgeDocumentRecords(document.id, { expectedDocument: document }))
      .rejects.toThrow(/deletion triggers/)
    expect(coverage()).toEqual(before)
  },
)

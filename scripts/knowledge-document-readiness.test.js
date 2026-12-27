const { lifecycleSqliteFixture } = require('./native-lifecycle-sqlite-fixture')
const { createKnowledgeDocumentImporter } = require('../src/modules/knowledge/application/knowledgeDocumentImporter')
const { buildExactKnowledgeScope, buildKnowledgeScope } = require('../src/modules/knowledge/domain/knowledgeScope')

let mockFixture, binding
jest.mock('@/platform/storage', () => ({
  ...jest.requireActual('@/platform/storage'),
  createExpoSqliteDatabaseProvider: () => mockFixture.provider,
}))
jest.mock('@/modules/providers', () => jest.requireActual('@/modules/providers/providerConfigurationMutation'))

beforeEach(() => {
  mockFixture = lifecycleSqliteFixture()
  jest.isolateModules(() => { binding = require('../src/bootstrap/knowledgeRepository') })
})
afterEach(() => mockFixture.native.close())

const indexing = { embeddingMode: 'local', localEmbeddingModelSource: 'none' }
const text = 'Orchid notes from the island garden.'
const file = { title: 'Review notes.md', text, size: text.length, mimeType: 'text/markdown' }
const search = { query: 'orchid', limit: 5 }

async function expectMatches(ids, knowledgeScope) {
  const input = { ...search, knowledgeScope }
  for (const hits of [
    await binding.knowledgeRepository.searchFts(input),
    await binding.knowledgeHybridIndex.searchHybrid({ ...input, ...indexing }),
    await binding.knowledgeColbertIndex.search(input),
    await binding.knowledgeAgenticIndex.search({ ...input, techniques: ['raptor'] }),
  ]) expect(hits.map(hit => hit.documentId)).toEqual(ids)
}

it('keeps a cancelled import recoverable but only retrieves the successful retry', async () => {
  const repository = binding.knowledgeRepository
  const first = new AbortController()
  let pending
  const importer = createKnowledgeDocumentImporter({
    repository,
    index: {
      async synchronize(document, chunks, { signal }) {
        await binding.synchronizeKnowledgeChunkIndexes(chunks, indexing, signal)
        if (signal === first.signal) {
          pending = await repository.searchFts(search)
          first.abort()
        }
      },
    },
  })
  await expect(importer.import(file, { signal: first.signal })).rejects.toThrow(/cancelled/)
  const [failed] = await repository.listDocuments()
  expect(failed.status).toBe('error')
  expect(pending).toEqual([])
  await expectMatches([])
  await expectMatches([], buildExactKnowledgeScope([failed.id]))
  const retry = await importer.import(file, { signal: new AbortController().signal })
  expect(await repository.listDocuments()).toHaveLength(2)
  await expectMatches([retry.documentId])
  await expectMatches([retry.documentId], buildKnowledgeScope([file.title]))
  await expectMatches([], buildExactKnowledgeScope([failed.id]))
})

it.each(['fts5', 'plain'])('rechecks %s visibility before attributing and returning hits', async mode => {
  const db = await mockFixture.provider.get()
  if (mode === 'plain') {
    const { getFirst } = db
    db.getFirst = async (sql, args) => sql.includes('sqlite_compileoption_used') ? { enabled: 0 } : getFirst(sql, args)
  }
  const repository = binding.knowledgeRepository
  const { documentId } = await createKnowledgeDocumentImporter({ repository })
    .import(file, { signal: new AbortController().signal })
  const hits = await repository.searchFts(search)
  expect(hits).toHaveLength(1)
  await repository.updateDocumentStatus(documentId, 'extracting')
  await repository.markFtsHits(hits)
  expect(await db.getFirst('SELECT lastHitAt FROM knowledge_chunks')).toEqual({ lastHitAt: null })
  expect(await repository.filterCurrentFtsHits(hits)).toEqual([])
  expect(await repository.searchFts(search)).toEqual([])
  await repository.updateDocumentStatus(documentId, 'ready')
  expect(await repository.searchFts(search)).toEqual(hits)
})

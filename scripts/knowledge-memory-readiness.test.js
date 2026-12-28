const { lifecycleSqliteFixture } = require('./native-lifecycle-sqlite-fixture')
const { createSqliteKnowledgeRepository } = require('../src/modules/knowledge/adapters/sqliteKnowledgeRepository')
const { createKnowledgeDocumentImporter } = require('../src/modules/knowledge/application/knowledgeDocumentImporter')

const scope = { kind: 'conversation', id: 'travel-chat' }
const search = { query: 'orchid', limit: 6, statuses: ['active'], scopes: [scope] }
const memory = { status: 'active', scope, sourceKind: 'manual', createdAt: 1, updatedAt: 1 }
const text = 'Orchid notes from the island garden.'
let fixture, repository, now

beforeEach(() => {
  now = 100
  fixture = lifecycleSqliteFixture()
  repository = createSqliteKnowledgeRepository(fixture.provider, { clock: { now: () => now } })
})
afterEach(() => fixture.native.close())

it.each(['fts5', 'plain'])('revalidates only the original %s hits, preserving independent sources and rank', async mode => {
  const db = await fixture.provider.get()
  if (mode === 'plain') {
    const { getFirst } = db
    db.getFirst = async (sql, args) => sql.includes('sqlite_compileoption_used') ? { enabled: 0 } : getFirst(sql, args)
  }
  await repository.saveMemory({ ...memory, id: 'kept', content: 'Orchid seeds' })
  await repository.saveMemory({ ...memory, id: 'replaced', content: 'Orchid shade' })
  await repository.saveMemory({ ...memory, id: 'expired', content: 'Orchid watering', validUntil: 103 })
  await repository.saveMemory({ ...memory, id: 'disabled', content: 'Orchid planting' })
  await repository.saveMemory({ ...memory, id: 'other-chat', scope: { ...scope, id: 'unrelated' }, content: 'Orchid care' })
  const memoryHits = await repository.searchMemories(search)
  expect(new Set(memoryHits.map(hit => hit.id))).toEqual(new Set(['kept', 'replaced', 'expired', 'disabled']))
  expect(memoryHits[0]).not.toHaveProperty('retrievalRevision')
  const abort = new AbortController()
  const { documentId } = await createKnowledgeDocumentImporter({ repository })
    .import({ title: 'Garden', text, size: text.length, mimeType: 'text/plain' }, { signal: abort.signal })
  const ftsHits = await repository.searchFts(search)
  expect(ftsHits.map(hit => hit.documentId)).toEqual([documentId])

  now++
  await repository.searchMemories(search) // lastHitAt alone does not invalidate a hit
  await repository.deleteMemory('replaced')
  await repository.saveMemory({ ...memory, id: 'replaced', content: 'Orchid shade' }) // same ID, text and timestamps
  await repository.updateMemoryStatus('disabled', 'disabled')
  now = 103
  await expect(repository.filterCurrentContextHits({ memoryHits, ftsHits })).resolves.toEqual({
    memoryHits: memoryHits.filter(hit => hit.id === 'kept'), ftsHits,
  })
  expect(fixture.native.prepare('SELECT lastHitAt FROM memories WHERE id = ?').get('kept').lastHitAt).toBe(101)
  expect(fixture.native.prepare('SELECT lastHitAt FROM memories WHERE id = ?').get('replaced').lastHitAt).toBeNull()
  await repository.updateDocumentStatus(documentId, 'error')
  await expect(repository.filterCurrentContextHits({ memoryHits, ftsHits })).resolves.toEqual({
    memoryHits: memoryHits.filter(hit => hit.id === 'kept'), ftsHits: [],
  })
  const forged = { ...memoryHits.find(hit => hit.id === 'kept') }
  await expect(repository.filterCurrentContextHits({ memoryHits: [forged], ftsHits: [] }))
    .resolves.toEqual({ memoryHits: [], ftsHits: [] })
  abort.abort()
  await expect(repository.filterCurrentContextHits({ memoryHits, ftsHits, signal: abort.signal })).rejects.toThrow(/cancelled/)
})

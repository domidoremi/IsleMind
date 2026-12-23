import {
  KNOWLEDGE_DOCUMENT_RECORD_SCHEMA,
  KNOWLEDGE_MEMORY_RECORD_SCHEMA,
  type KnowledgeDocumentRecord,
  type KnowledgeMemoryRecord,
} from '@/modules/knowledge'
import { filterAndSortMemories, filterAndSortKnowledgeDocuments } from './contextAssetFilters'

it('retains canonical snapshot types and object references through settings filters', () => {
  const reviewed = {
    schema: KNOWLEDGE_MEMORY_RECORD_SCHEMA, id: 'reviewed', content: 'Reviewed fact', status: 'pending',
    scope: { kind: 'user', id: 'local-user' }, sensitivity: 'normal', sourceKind: 'manual',
    sourceMessageIds: ['source'], createdAt: 1, updatedAt: 1,
  } satisfies KnowledgeMemoryRecord
  const selected = filterAndSortMemories([reviewed], {
    statusFocus: 'pending', reviewFocus: 'manual', filter: 'Reviewed', sortMode: 'updated',
  })[0]
  const scopedId: string = selected.scope.id
  expect(scopedId).toBe('local-user')
  expect(selected).toBe(reviewed)
  const reviewedDocument = {
    schema: KNOWLEDGE_DOCUMENT_RECORD_SCHEMA, id: 'reviewed', title: 'Reviewed document',
    mimeType: 'text/plain', size: 16, chunkCount: 1, status: 'ready', createdAt: 1, updatedAt: 1,
  } satisfies KnowledgeDocumentRecord
  const selectedDocument = filterAndSortKnowledgeDocuments([reviewedDocument], {
    statusFocus: 'ready', filter: 'Reviewed', sortMode: 'updated',
  })[0]
  const schema: typeof KNOWLEDGE_DOCUMENT_RECORD_SCHEMA = selectedDocument.schema
  expect(schema).toBe(KNOWLEDGE_DOCUMENT_RECORD_SCHEMA)
  expect(selectedDocument).toBe(reviewedDocument)
})

it('matches knowledge by its displayed KB size without treating small files as empty', () => {
  const documents = [0, 1, 87, 511, 512, 1023, 1024, 1535, 1536, 10240].map(size => ({
    id: String(size), title: 'Notes', mimeType: 'text/plain', size, chunkCount: 7,
    status: 'ready' as const, createdAt: 1, updatedAt: 1,
  }))
  const sizes = (filter: string, statusFocus: 'ready' | 'error' = 'ready') =>
    filterAndSortKnowledgeDocuments(documents, { filter, statusFocus, sortMode: 'updated' }).map(doc => doc.size)

  expect(sizes('0 KB')).toEqual([0])
  expect(sizes('  <1 kb  ')).toEqual([1, 87, 511, 512, 1023])
  expect(sizes('1 KB')).toEqual([1024, 1535])
  expect(sizes('2 KB')).toEqual([1536])
  expect(sizes('2')).toEqual([1536])
  expect(sizes('<1 KB', 'error')).toEqual([])
})

it.each([0, 0.004])('matches memories whose displayed confidence rounds to zero (%s)', confidence => {
  const base = {
    schema: KNOWLEDGE_MEMORY_RECORD_SCHEMA, content: 'Reviewed fact', status: 'pending',
    scope: { kind: 'user', id: 'local-user' }, sensitivity: 'normal', sourceKind: 'manual',
    sourceMessageIds: ['source'], createdAt: 1, updatedAt: 1,
  } as const
  const zero = { ...base, id: 'zero', confidence } satisfies KnowledgeMemoryRecord
  const other = { ...base, id: 'other', confidence: 0.23 } satisfies KnowledgeMemoryRecord
  const unknown = { ...base, id: 'unknown' } satisfies KnowledgeMemoryRecord
  const options = { statusFocus: 'all', reviewFocus: 'all', sortMode: 'updated' } as const
  expect(filterAndSortMemories([zero, other, unknown], { ...options, filter: '0' })).toEqual([zero])
  expect(filterAndSortMemories([zero, other, unknown], { ...options, filter: '23' })).toEqual([other])
})

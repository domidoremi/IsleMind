import type { DocumentSummary } from '@/modules/documents'
import { buildDocumentCatalogRows, createDocumentSummarySelector } from './documentLibraryPresentation'

const documents: DocumentSummary[] = [
  { id: 'b', title: 'Beta', updatedAt: 10, createdAt: 1 },
  { id: 'a', title: 'Alpha', updatedAt: 20, createdAt: 1 },
  { id: 'c', title: 'Another idea', updatedAt: 20, createdAt: 1 },
]

it('sorts summaries by recency with a deterministic title tie-breaker without mutating storage order', () => {
  expect(createDocumentSummarySelector(documents, 'updated', 'en')('').map(row => row.id)).toEqual(['a', 'c', 'b'])
  expect(documents.map(row => row.id)).toEqual(['b', 'a', 'c'])
})

it('keeps title order when successive queries narrow, replace, or clear the matches', () => {
  const select = createDocumentSummarySelector(documents, 'title', 'en')
  expect(select('  A  ').map(row => row.id)).toEqual(['a', 'c', 'b'])
  expect(select('idea').map(row => row.id)).toEqual(['c'])
  expect(select('beta').map(row => row.id)).toEqual(['b'])
  expect(select(' ').map(row => row.id)).toEqual(['a', 'c', 'b'])
  expect(select('idea').map(row => row.id)).toEqual(['c'])
})

it('does not read titles for search until a nonempty query and reuses them for subsequent queries', () => {
  const readTitle = jest.fn(() => 'Ｆｕｌｌｗｉｄｔｈ')
  const counted = { ...documents[0] }
  Object.defineProperty(counted, 'title', { get: readTitle })
  const values = [counted, documents[1]]
  const select = createDocumentSummarySelector(values, 'updated', 'en')

  // Different timestamps determine the browse order without comparing titles.
  expect(select('　').map(row => row.id)).toEqual(['a', 'b'])
  expect(readTitle).not.toHaveBeenCalled()
  expect(select('fullwidth').map(row => row.id)).toEqual(['b'])
  expect(select('width').map(row => row.id)).toEqual(['b'])
  expect(readTitle).toHaveBeenCalledTimes(1)
})

it('breaks identical titles and timestamps by identity', () => {
  const rows = [{ ...documents[0], id: 'z' }, { ...documents[0], id: 'x' }]
  expect(createDocumentSummarySelector(rows, 'title', 'en')('').map(row => row.id)).toEqual(['x', 'z'])
})

it('groups recent summary rows by local-day boundaries and preserves their order', () => {
  const now = new Date(2026, 10, 2, 12).getTime()
  const values = [
    { ...documents[0], updatedAt: new Date(2026, 10, 2, 0).getTime() },
    { ...documents[1], updatedAt: new Date(2026, 9, 27, 0).getTime() },
    { ...documents[2], updatedAt: new Date(2026, 9, 26, 23, 59).getTime() },
  ]
  const rows = buildDocumentCatalogRows(values, 'updated', 'en', now)
  expect(rows.filter(row => row.kind === 'heading').map(row => row.labelKey)).toEqual([
    'taskWorkspace.catalog.today', 'taskWorkspace.catalog.week', 'taskWorkspace.catalog.earlier',
  ])
  expect(rows.filter(row => row.kind === 'document').map(row => row.document)).toEqual(values)
  expect(rows.filter(row => row.kind === 'document')[0].document).toBe(values[0])
})

it.each([
  { updatedAt: 0, expectedGroup: 'earlier' },
  { updatedAt: 8_640_000_000_000_000, expectedGroup: 'today' },
  { updatedAt: 8_640_000_000_000_001, expectedGroup: 'unknownTime' },
  { updatedAt: Number.MAX_SAFE_INTEGER, expectedGroup: 'unknownTime' },
])('groups accepted document time $updatedAt without describing an unrepresentable date as today', ({ updatedAt, expectedGroup }) => {
  const document = { ...documents[0], updatedAt }
  const original = JSON.stringify(document)
  const rows = buildDocumentCatalogRows([document], 'updated', 'en', new Date(2026, 11, 8, 12).getTime())
  expect(rows[0]).toEqual(expect.objectContaining({ kind: 'heading', labelKey: `taskWorkspace.catalog.${expectedGroup}` }))
  expect(rows[1]).toEqual({ kind: 'document', id: `document:${document.id}`, document })
  expect(JSON.stringify(document)).toBe(original)
})

it('keeps keys unique for mixed-script headings and document identifiers', () => {
  const values = ['# note', 'Alpha', 'idea', 'Report', '! idea'].map((title, index) => ({
    ...documents[0], id: index === 1 ? 'group:#' : String(index), title,
  }))
  const rows = buildDocumentCatalogRows(values, 'title', 'en', 0)
  expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
  expect(rows.filter(row => row.kind === 'document').map(row => row.document.title)).toEqual(values.map(row => row.title))
  expect(rows.filter(row => row.kind === 'heading').map(row => row.labelKey ?? row.label)).toEqual([
    'taskWorkspace.catalog.otherTitles', 'A', 'I', 'R', 'taskWorkspace.catalog.otherTitles',
  ])
})

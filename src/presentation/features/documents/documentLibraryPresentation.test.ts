import type { DocumentSummary } from '@/modules/documents'
import { buildDocumentCatalogRows, createDocumentSummarySelector, documentMarkdownFilename } from './documentLibraryPresentation'

it.each([
  [' 旅行/計画: café.MD ', '旅行-計画-café.md'],
  ['  ', 'document.md'], ['.../\\...', 'document.md'], ['.md', 'document.md'],
  ['NUL.txt', '_NUL.txt.md'], ['com1.md', '_com1.md'],
  ['a'.repeat(79) + '𠀀尾', 'a'.repeat(79) + '.md'],
])('suggests a portable Markdown filename for %p', (title, filename) => {
  expect(documentMarkdownFilename(title)).toBe(filename)
})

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

it.each(['zh-CN', 'ja', 'en'])('keeps compatible initials together without reordering the %s catalog', language => {
  const titles = ['Alpha', 'ＡＰＩ', 'Aster', 'Åland', 'East', 'école', 'E\u0301tude', 'Ｅxample', '２０２６', '24号']
  const values = titles.map((title, index) => ({ ...documents[0], id: String(index), title }))
  const select = createDocumentSummarySelector(values, 'title', language)
  const expected = [...values].sort((a, b) => a.title.localeCompare(b.title, language))
  const rows = buildDocumentCatalogRows(select(''), 'title', language, 0)
  expect(rows.filter(row => row.kind === 'heading').map(row => row.label)).toEqual(['2', 'A', 'E'])
  expect(rows.filter(row => row.kind === 'document').map(row => row.document)).toEqual(expected)
  expect(values.map(value => value.title)).toEqual(titles)
  expect(select('api').map(value => value.title)).toEqual(['ＡＰＩ'])
})

it('shares kana headings across width, voicing and script while keeping symbols separate', () => {
  const titles = ['📝', 'あした', 'アプリ', 'かいぎ', 'がいど', 'カレンダー', 'ｶﾞﾗｽ', 'ﾃｽﾄ']
  const values = titles.map((title, index) => ({ ...documents[0], id: String(index), title }))
  const rows = buildDocumentCatalogRows(values, 'title', 'ja', 0)
  expect(rows.filter(row => row.kind === 'heading').map(row => row.labelKey ?? row.label)).toEqual([
    'taskWorkspace.catalog.otherTitles', 'あ', 'か', 'て',
  ])
})

it('uses the visible Han range instead of a heading per document and never splits the same initial', () => {
  const titles = ['𠮷野', ...Array.from({ length: 20 }, (_, i) => '计划 ' + i), '预算', '中文', 'A']
  const values = titles.map((title, index) => ({ ...documents[0], id: String(index), title }))
  const rows = buildDocumentCatalogRows(values, 'title', 'zh-CN', 0)
  expect(rows.filter(row => row.kind === 'heading').map(row => row.label)).toEqual(['𠮷 … 计', '预 … 中', 'A'])
  expect(rows.filter(row => row.kind === 'document').map(row => row.document)).toEqual(values)
  expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
})

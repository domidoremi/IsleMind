import type { KnowledgeChunkRecord } from '@/modules/knowledge'
import { createSearchScheduler } from '@/utils/searchScheduler'
import { firstSectionHighlight, matchSections, normalizeSectionSearch } from './knowledgeSectionSearch'

const section: KnowledgeChunkRecord = { schema: 'islemind.knowledge-chunk-record.v1', documentId: 'doc', title: 'Shared title',
  id: 'one', ordinal: 0, createdAt: 1, headingPath: ['Part 1', 'Notes'], content: 'First line\n\tsecond line' }

it('searches the displayed path and content separately without reordering, duplicating or rewriting rows', async () => {
  const second = { ...section, id: 'two', headingPath: [], content: 'Notes and notes' }
  const chunks = [second, section, { ...section, id: 'three', headingPath: [], content: 'Other' }]
  const search = (text: string) => createSearchScheduler(new AbortController().signal).scan(matchSections(chunks, normalizeSectionSearch(text)))
  expect(await search('  ')).toBe(chunks)
  expect(await search('part １ / Notes')).toEqual([section])
  expect(await search('line   second')).toEqual([section])
  expect(await search('notes first')).toEqual([])
  expect(await search('Shared title')).toEqual([])
  const hits = await search('ＮＯＴＥＳ')
  expect(hits).toHaveLength(2)
  expect(hits?.[0]).toBe(second)
  expect(hits?.[1]).toBe(section)
})

it('stops an in-flight multi-slice scan without publishing partial matches', async () => {
  const controller = new AbortController()
  const chunks = Array.from({ length: 1400 }, () => section)
  const run = createSearchScheduler(controller.signal).scan(matchSections(chunks, 'line'))
  controller.abort()
  expect(await run).toBeUndefined()
})

it.each([
  ['  İ\t\r\n Café！', 'cafe\u0301', 'Café'],
  ['\u3000Ｈi\n\t  Cafe\u0301 yes Café', 'hi café', 'Ｈi\n\t  Cafe\u0301'],
  ['🤝中文👩🏿‍💻合作', '💻', '👩🏿‍💻'],
  ['1. oﬃce', 'fi', 'ﬃ'],
  ['初期 ΟΣΑ', 'ος', 'ΟΣ'],
  ['字'.repeat(1590) + '最終章', '終章', '終章'],
])('maps normalized case %# back to the original selected text', (text, query, expected) => {
  const range = firstSectionHighlight(text, normalizeSectionSearch(query))
  expect(range && text.slice(range.start, range.end)).toBe(expected)
})

it('does not mark an empty or absent query', () => {
  expect(firstSectionHighlight('abc', '')).toBeUndefined()
  expect(firstSectionHighlight('abc', 'z')).toBeUndefined()
})

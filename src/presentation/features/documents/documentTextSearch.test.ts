import { findDocumentText } from './documentTextSearch'

it.each(['', 'absent', 'a query longer than the body'])('reports no results for %j', query => {
  expect(findDocumentText('abc', query)).toEqual({ count: 0, ordinal: 0, match: null })
})

it('finds case-insensitive literal matches rather than regular expressions', () => {
  const text = 'a.b [A] aXb [a] . * + ? ^ $ { } ( ) | [ ] \\'
  expect(findDocumentText(text, 'a.b')).toEqual({ count: 1, ordinal: 1, match: { start: 0, end: 3 } })
  expect(findDocumentText(text, '[a]')).toEqual({ count: 2, ordinal: 1, match: { start: 4, end: 7 } })
  for (const query of ['*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\']) {
    const result = findDocumentText(text, query)
    expect(result.count).toBeGreaterThan(0)
    expect(text.slice(result.match!.start, result.match!.end)).toBe(query)
  }
})

it('uses original UTF-16 offsets for Chinese, Japanese, emoji, and case folds', () => {
  const text = '🏝️ 中文 かな 🙂 İ ABC 𠮷 abc'
  for (const query of ['中文', 'かな', '🙂', '𠮷']) {
    const result = findDocumentText(text, query)
    expect(result).toEqual({ count: 1, ordinal: 1, match: { start: text.indexOf(query), end: text.indexOf(query) + query.length } })
  }
  const result = findDocumentText(text, 'abc')
  expect(result).toEqual({ count: 2, ordinal: 1, match: { start: text.indexOf('ABC'), end: text.indexOf('ABC') + 3 } })
  expect(findDocumentText('K k K', 'k').count).toBe(3)
  expect(findDocumentText('𐐀 𐐨', '𐐨')).toEqual({ count: 2, ordinal: 1, match: { start: 0, end: 2 } })
})

it('counts non-overlapping occurrences and cycles forward at the last occurrence', () => {
  expect(findDocumentText('aaaaa', 'aa')).toEqual({ count: 2, ordinal: 1, match: { start: 0, end: 2 } })
  expect(findDocumentText('abc ABC abc', 'abc', { from: 1 })).toEqual({ count: 3, ordinal: 2, match: { start: 4, end: 7 } })
  expect(findDocumentText('abc ABC abc', 'abc', { from: 8 })).toEqual({ count: 3, ordinal: 3, match: { start: 8, end: 11 } })
  expect(findDocumentText('abc ABC abc', 'abc', { from: 9 })).toEqual({ count: 3, ordinal: 1, match: { start: 0, end: 3 } })
})

it('selects at or before the previous offset and wraps before the beginning', () => {
  const text = 'abc ABC abc'
  expect(findDocumentText(text, 'abc', { direction: 'previous', from: 7 })).toEqual({ count: 3, ordinal: 2, match: { start: 4, end: 7 } })
  expect(findDocumentText(text, 'abc', { direction: 'previous', from: 0 })).toEqual({ count: 3, ordinal: 1, match: { start: 0, end: 3 } })
  expect(findDocumentText(text, 'abc', { direction: 'previous', from: -1 })).toEqual({ count: 3, ordinal: 3, match: { start: 8, end: 11 } })
})

it('searches a million-character dense document without retaining a match array', () => {
  const body = 'a'.repeat(1_000_000)
  expect(findDocumentText(body, 'A', { from: 999_999 })).toEqual({ count: 1_000_000, ordinal: 1_000_000, match: { start: 999_999, end: 1_000_000 } })
  expect(findDocumentText(body, 'A', { direction: 'previous', from: -1 })).toEqual({ count: 1_000_000, ordinal: 1_000_000, match: { start: 999_999, end: 1_000_000 } })
})

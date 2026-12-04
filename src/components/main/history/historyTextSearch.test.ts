import { normalizeSearchText } from '@/utils/text'
import { scanHistoryTextMatch, type HistoryTextSource } from './historyTextSearch'

const CHUNK_SIZE = 8 * 1024

function scan(source: HistoryTextSource | undefined, query: string) {
  const normalized = normalizeSearchText(query)
  const steps = scanHistoryTextMatch(source, normalized)
  let count = 0
  let result = steps.next()
  while (!result.done) {
    count++
    result = steps.next()
  }
  return { match: result.value, count }
}

function expectNormalizedMatch(source: string, query: string) {
  const normalized = normalizeSearchText(source)
  const needle = normalizeSearchText(query)
  const offset = normalized.indexOf(needle)
  const { match } = scan(source, query)
  if (offset < 0) expect(match).toBeUndefined()
  else expect(match).toMatchObject({ offset, exact: normalized === needle })
  return match
}

function textWithHiddenGap(left: string, hidden: string, right: string, onSlice?: (end: number) => void): HistoryTextSource {
  const raw = left + hidden + right
  const gap = left.length
  const length = gap + right.length
  return {
    length,
    slice(start, end) {
      onSlice?.(end)
      return raw.slice(start, Math.min(end, gap)) + raw.slice(Math.max(start, gap) + hidden.length, end + hidden.length)
    },
    charCodeAt(index) {
      if (index < 0 || index >= length) return NaN
      return raw.charCodeAt(index < gap ? index : index + hidden.length)
    },
  }
}

it('searches real middle text and never joins the beginning and end into a fabricated match', () => {
  const source = `Start ${'a'.repeat(3 * CHUNK_SIZE)} Middle ${'b'.repeat(3 * CHUNK_SIZE)} End`
  expect(scan(source, 'start ... end').match).toBeUndefined()
  expect(scan(undefined, 'middle').match).toBeUndefined()
  expect(scan(source, '   ').match).toBeUndefined()
  const result = expectNormalizedMatch(source, 'middle')
  expect(result?.preview).toContain(' Middle ')
  expect(result!.preview.indexOf('Middle')).toBeLessThanOrEqual(25)
  expect(result?.preview.startsWith('...')).toBe(true)
  expect(result?.preview.endsWith('...')).toBe(true)
})

it('matches CJK and punctuation across chunks without adding separators or splitting emoji', () => {
  const source = `${'a'.repeat(CHUNK_SIZE - 3)}预算\u{1f600}\u3000\t\r\n総会 100%_完`
  expect(expectNormalizedMatch(source, '预算\u{1f600} 総会 100%_完')?.preview).toContain('预算\u{1f600} 総会 100%_完')
  expectNormalizedMatch(source, '会 100%_完')
  expectNormalizedMatch(source, '会 100 xyz完')
  const acrossWhitespace = `预算${'\u3000'.repeat(CHUNK_SIZE * 2)}総会`
  expect(scan(acrossWhitespace, '预算 総会').match).toEqual({ offset: 0, exact: true, preview: '预算 総会' })
})

it('matches across an omitted interval with logical Unicode offsets and an intact boundary emoji', () => {
  const left = `İ${'a'.repeat(CHUNK_SIZE - 4)}预算\uD83D`
  const right = '\uDE00\u3000総会'
  const source = textWithHiddenGap(left, '<think>hidden wording</think>', right)

  expect(scan(source, '预算\u{1f600} 総会').match).toMatchObject({
    offset: CHUNK_SIZE - 2, exact: false, preview: expect.stringContaining('预算\u{1f600} 総会'),
  })
  expect(scan(source, 'hidden wording').match).toBeUndefined()
})

it('reports normalized offsets for lowercase expansions while preserving the display case', () => {
  expect(scan('  İ ÉTÉ İX  ', 'été i\u0307x').match).toEqual({ offset: 3, exact: false, preview: 'İ ÉTÉ İX' })
  expect(scan('İ', '\u0307').match).toEqual({ offset: 1, exact: false, preview: 'İ' })
  expect(scan('İ', 'i').match).toEqual({ offset: 0, exact: false, preview: 'İ' })
  expect(scan('  İ  ', 'i\u0307').match).toEqual({ offset: 0, exact: true, preview: 'İ' })
  const source = `${'İ'.repeat(CHUNK_SIZE * 2)} ABC abc`
  const hit = expectNormalizedMatch(source, 'abc')
  expect(hit?.preview).toContain(' ABC abc')
})

it('preserves contextual Greek sigma over chunk boundaries and yields during distant lookahead', () => {
  const longMarks = '\u0301'.repeat(CHUNK_SIZE * 2)
  const endingSigma = `${' '.repeat(CHUNK_SIZE - 1)}Α${longMarks}Σ${longMarks}!`
  expect(expectNormalizedMatch(endingSigma, 'ς\u0301')?.preview).toContain('Σ\u0301')
  expectNormalizedMatch(endingSigma, 'σ\u0301')

  const interiorSigma = `${' '.repeat(CHUNK_SIZE - 2)}ΑΣ${longMarks}Β`
  const iterator = scanHistoryTextMatch(interiorSigma, 'ασ')
  expect(iterator.next().done).toBe(false)
  expect(iterator.next().done).toBe(false)
  expect(iterator.next().done).toBe(false)
  expect(expectNormalizedMatch(interiorSigma, 'ασ')?.preview).toContain('ΑΣ\u0301')
  expectNormalizedMatch(interiorSigma, 'ας')

  expectNormalizedMatch(`${'x'.repeat(CHUNK_SIZE - 2)}A'Σ'A`, 'σ')
  expectNormalizedMatch(`${'x'.repeat(CHUNK_SIZE - 1)}1Σ\u0301`, 'σ')
})

it('yields during distant sigma lookahead on a logical text source', () => {
  const sliceEnds: number[] = []
  const source = textWithHiddenGap(`${' '.repeat(CHUNK_SIZE - 2)}ΑΣ`, '<think>!</think>', `${'\u0301'.repeat(CHUNK_SIZE * 2)}Β`,
    end => sliceEnds.push(end))
  const iterator = scanHistoryTextMatch(source, 'ασ')

  expect(iterator.next().done).toBe(false)
  expect(iterator.next().done).toBe(false)
  expect(Math.max(...sliceEnds)).toBeLessThan(source.length)
  expect(scan(source, 'ασ').match).toMatchObject({ offset: 0, exact: false, preview: expect.stringContaining('ΑΣ\u0301') })
  expect(scan(source, 'ας').match).toBeUndefined()
})

it('yields throughout a very long all-whitespace source and stops once a non-exact preview is known', () => {
  const source = ' '.repeat(4 * 1024 * 1024)
  const absent = scan(source, 'target')
  expect(absent.match).toBeUndefined()
  expect(absent.count).toBeGreaterThan(400)
  expect(scan(`a ${'z'.repeat(CHUNK_SIZE * 15)}`, 'a')).toEqual({
    match: { offset: 0, exact: false, preview: `a ${'z'.repeat(71)}...` }, count: 0,
  })
  const projected = textWithHiddenGap('a ', '<think>hidden</think>', 'z'.repeat(CHUNK_SIZE * 15))
  expect(scan(projected, 'a')).toEqual({
    match: { offset: 0, exact: false, preview: `a ${'z'.repeat(71)}...` }, count: 0,
  })
  expect(scan(`target${source}`, 'Target').match).toEqual({ offset: 0, exact: true, preview: 'target' })
})

it('caps long previews, preserves real context and does not cut surrogate pairs', () => {
  const query = '日\u{1f600}'.repeat(CHUNK_SIZE)
  const exact = scan(`  ${query}\u3000`, query).match
  expect(exact).toMatchObject({ offset: 0, exact: true })
  const match = expectNormalizedMatch(`prefix ${query} tail`, query)
  for (const result of [exact, match]) {
    expect(result!.preview.length).toBeLessThanOrEqual(240)
    expect(result!.preview.endsWith('...')).toBe(true)
    expect(result!.preview).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  }
})

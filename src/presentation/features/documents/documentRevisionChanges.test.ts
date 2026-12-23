import { describeRevisionChange, documentRevisionChanges } from './documentRevisionChanges'

function compare(before: string, proposed: string) {
  return documentRevisionChanges(before, proposed).map(describeRevisionChange)
}

it('keeps changed blocks in reading order through repeated anchors, insertion and deletion', () => {
  const before = 'Start\nA\n—\nB\n—\nC\nEnd'
  const proposed = 'Start\n—\nB\nextra\n—\nD\nEnd'
  expect(compare(before, proposed)).toEqual([
    { prefix: 'Start\n', before: 'A\n', proposed: '', suffix: '—\n' },
    { prefix: 'B\n', before: '', proposed: 'extra\n', suffix: '—\n' },
    { prefix: '—\n', before: 'C', proposed: 'D', suffix: '\nEnd' },
  ])
})

it('preserves blank lines, original endings and whitespace-only edits', () => {
  expect(compare('', '')).toEqual([])
  expect(compare('A\r\n\r\nB', 'A\r\n\r\nB')).toEqual([])
  expect(compare('A\r\nB', 'A\nB')).toEqual([{ prefix: 'A', before: '\r\n', proposed: '\n', suffix: 'B' }])
  expect(compare('A\nB', 'A\n\nB')).toEqual([{ prefix: 'A\n', before: '', proposed: '\n', suffix: 'B' }])
  expect(compare('', '内容')).toEqual([{ prefix: '', before: '', proposed: '内容', suffix: '' }])
  expect(compare('A ', 'A')).toEqual([{ prefix: 'A', before: ' ', proposed: '', suffix: '' }])
})

it('does not split shared grapheme prefixes, emoji, or clipped context', () => {
  const prefix = '👩🏽‍🔬'.repeat(50), suffix = 'a\u0308'.repeat(50)
  const [change] = compare(prefix + '👩🏽‍🚒' + suffix, prefix + '👩🏽‍🎓' + suffix)
  expect(change.before).toBe('👩🏽‍🚒')
  expect(change.proposed).toBe('👩🏽‍🎓')
  expect(change.prefix).toMatch(/^…(?:👩🏽‍🔬)+$/u)
  expect(change.suffix).toMatch(/^(?:a\u0308)+…$/u)
  expect(compare('cafe\u0301', 'cafe')).toEqual([{ prefix: 'caf', before: 'e\u0301', proposed: 'e', suffix: '' }])
})

it('keeps both exact versions when a large rewrite exceeds the line-alignment budget', () => {
  const before = 'A\n'.repeat(12_000), proposed = 'B\n'.repeat(12_000)
  expect(documentRevisionChanges(before, proposed)).toEqual([{ before, proposed }])
  expect(compare('line\n'.repeat(4_000) + '甲', 'line\n'.repeat(4_000) + '乙'))
    .toEqual([{ prefix: 'line\n', before: '甲', proposed: '乙', suffix: '' }])
})

it('locates small edits in a long captured answer without expanding a whole line into graphemes', () => {
  const head = '说明'.repeat(240_000), tail = 'notes'.repeat(100_000)
  const changes = documentRevisionChanges(head + '👩🏽‍🚒' + tail, head + '👩🏽‍🎓' + tail)
  expect(changes).toHaveLength(1)
  expect(changes[0].before.length).toBeLessThan(500)
  expect(describeRevisionChange(changes[0])).toMatchObject({ before: '👩🏽‍🚒', proposed: '👩🏽‍🎓' })
  const repeated = '👩🏽‍🔬'.repeat(20_000)
  expect(compare(repeated + repeated, repeated + 'X' + repeated)).toEqual([
    expect.objectContaining({ before: '', proposed: 'X' }),
  ])
})

it('pages very large rewrites and insertions without dropping text or splitting a grapheme or CRLF', () => {
  const before = '👩🏽‍🔬'.repeat(9000)
  const proposed = 'a\u0308\r\n'.repeat(9000)
  const changes = documentRevisionChanges(before, proposed)
  expect(changes.length).toBeGreaterThan(2)
  expect(changes.map(item => item.before).join('')).toBe(before)
  expect(changes.map(item => item.proposed).join('')).toBe(proposed)
  for (const page of changes) {
    expect(page.before.length).toBeLessThan(10_000)
    expect(page.before).toMatch(/^(?:👩🏽‍🔬)*$/u)
    expect(page.proposed).toMatch(/^(?:a\u0308|\r\n)*$/u)
  }
  expect(documentRevisionChanges('', proposed).map(item => item.proposed).join('')).toBe(proposed)
  const flags = '🇯🇵'.repeat(7000)
  const inserted = documentRevisionChanges('', flags)
  expect(inserted.map(item => item.proposed).join('')).toBe(flags)
  for (const page of inserted) expect(page.proposed).toMatch(/^(?:🇯🇵)+$/u)
})

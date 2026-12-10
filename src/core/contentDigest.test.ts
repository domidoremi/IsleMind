import { createHash } from 'node:crypto'

import { canonicalizeContent, sha256Hex, stableContentHash } from './contentDigest'

it.each([
  ['empty text', ''],
  ['ASCII', 'abc'],
  ['CJK text', '中文かな한글'],
  ['valid surrogate pairs', 'A🙂𠮷B'],
  ['trailing high surrogate', 'text\ud83d'],
  ['leading low surrogate', '\ude42text'],
  ['high surrogate before ASCII', '\ud800A'],
  ['reversed surrogate pair', '\udc00\ud800'],
  ['repeated high surrogate before a valid pair', '\ud83d\ud83d\ude42'],
  ['extra low surrogate after a valid pair', '\ud83d\ude42\ude42'],
  ['surrogate beside the replacement character', '\ud800\ufffd'],
  ['55-byte input', 'a'.repeat(55)],
  ['56-byte input', 'a'.repeat(56)],
  ['63-byte input', 'a'.repeat(63)],
  ['64-byte input', 'a'.repeat(64)],
  ['65-byte input', 'a'.repeat(65)],
  ['replacement spanning a block boundary', 'a'.repeat(63) + '\ud800'],
])('hashes %s using standard UTF-8 encoding', (_label, text) => {
  expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
})

it('hashes canonical content and its namespace using the same UTF-8 encoding', () => {
  const text = '  Ａ\r\n🙂\ud800  '
  const namespace = 'context\udc00'
  const expected = createHash('sha256').update(`${namespace}:\n${canonicalizeContent(text)}`, 'utf8').digest('hex')

  expect(stableContentHash(text, namespace)).toBe(`sha256-v1-${expected}`)
})

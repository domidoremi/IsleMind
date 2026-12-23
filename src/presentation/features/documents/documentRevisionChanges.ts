import { isExtendedPictographic } from 'unicode-segmenter/emoji'
import { collectGraphemes, splitGraphemes } from 'unicode-segmenter/grapheme'

// Bound the alignment table even for a revision made entirely of short lines.
const MAX_ALIGNMENT_CELLS = 256 * 1024
const CONTEXT = 36
const MAX_ALIGNED_TEXT = 24_000
const PAGE_SIZE = 4096

function lines(text: string) {
  return text.match(/[^\r\n]+(?:\r\n?|\n)?|\r\n?|\n/g) ?? []
}

function differingRange(left: readonly string[] | string, right: readonly string[] | string) {
  const equal = typeof left === 'string' && typeof right === 'string'
    ? (i: number, j: number) => left.charCodeAt(i) === right.charCodeAt(j)
    : (i: number, j: number) => left[i] === right[j]
  let start = 0, endLeft = left.length, endRight = right.length
  while (start < endLeft && equal(start, start)) start++
  while (endLeft > start && endRight > start && equal(endLeft - 1, endRight - 1)) {
    endLeft--
    endRight--
  }
  return { start, endLeft, endRight }
}

// Trim only at known grapheme breaks. Keep extra context or use the segmenter
// where a joiner, combining mark, flag or other sequence could cross the cut.
const simple = /[ -~ぁ-ゖァ-ヺ一-鿿]/
function simpleBreak(text: string, index: number) {
  if (text[index - 1] === '\n' || (simple.test(text[index - 1]) && simple.test(text[index]))) return true
  if (!isExtendedPictographic(text.codePointAt(index) ?? 0)) return false
  const previous = text.charCodeAt(index - 1)
  const from = index - (previous >= 0xdc00 && previous <= 0xdfff ? 2 : 1)
  return isExtendedPictographic(text.codePointAt(from) ?? 0)
}

function pages(text: string) {
  const result: string[] = []
  let from = 0
  while (from + PAGE_SIZE < text.length) {
    let end = from + PAGE_SIZE
    while (end > from && !simpleBreak(text, end)) end--
    if (end === from) {
      for (const cluster of splitGraphemes(text.slice(from))) {
        end += cluster.length
        if (end >= from + PAGE_SIZE) break
      }
    }
    result.push(text.slice(from, end))
    from = end
  }
  if (from < text.length) result.push(text.slice(from))
  return result
}

/** Captured answers can span a million characters. Never split a whole long document into lines or graphemes. */
export function documentRevisionChanges(before: string, proposed: string) {
  if (before === proposed) return []
  if (Math.max(before.length, proposed.length) > MAX_ALIGNED_TEXT) {
    const { start, endLeft } = differingRange(before, proposed)
    let from = Math.max(0, start - CONTEXT * 2)
    let tail = Math.max(0, before.length - endLeft - CONTEXT * 2)
    while (from && !simpleBreak(before, from)) from--
    while (tail && !simpleBreak(before, before.length - tail)) tail--
    before = before.slice(from, before.length - tail)
    proposed = proposed.slice(from, proposed.length - tail)
    if (Math.max(before.length, proposed.length) > MAX_ALIGNED_TEXT) {
      const left = pages(before), right = pages(proposed)
      return Array.from({ length: Math.max(left.length, right.length) }, (_, i) => ({
        before: left[i] ?? '', proposed: right[i] ?? '',
      })).filter(change => change.before !== change.proposed)
    }
  }
  const left = lines(before), right = lines(proposed)
  const { start, endLeft, endRight } = differingRange(left, right)
  const changes: { before: string; proposed: string }[] = []
  let fromLeft = start, fromRight = start
  function flush(i: number, j: number) {
    if (i !== fromLeft || j !== fromRight) changes.push({
      before: left.slice(Math.max(0, fromLeft - 1), i + 1).join(''),
      proposed: right.slice(Math.max(0, fromRight - 1), j + 1).join(''),
    })
    fromLeft = i + 1
    fromRight = j + 1
  }

  // Align unchanged lines by longest common subsequence. Large rewrites stay
  // together as a single block; no text is dropped to meet the work budget.
  const width = endRight - start + 1
  const cells = (endLeft - start + 1) * width
  if (cells <= MAX_ALIGNMENT_CELLS && endLeft > start && endRight > start) {
    const lengths = new Uint16Array(cells)
    for (let i = endLeft - 1; i >= start; i--) {
      for (let j = endRight - 1; j >= start; j--) {
        const pos = (i - start) * width + j - start
        lengths[pos] = left[i] === right[j] ? lengths[pos + width + 1] + 1 : Math.max(lengths[pos + width], lengths[pos + 1])
      }
    }
    let i = start, j = start
    while (i < endLeft && j < endRight) {
      const pos = (i - start) * width + j - start
      if (left[i] === right[j]) {
        flush(i, j)
        i++
        j++
      } else if (lengths[pos + width] >= lengths[pos + 1]) i++
      else j++
    }
  }
  flush(endLeft, endRight)
  return changes
}

/** Trim only unchanged context, never part of a combined emoji or an accented character. */
export function describeRevisionChange(change: { before: string; proposed: string }) {
  const left = collectGraphemes(change.before), right = collectGraphemes(change.proposed)
  const { start, endLeft, endRight } = differingRange(left, right)
  return {
    prefix: (start > CONTEXT ? '…' : '') + left.slice(Math.max(0, start - CONTEXT), start).join(''),
    before: left.slice(start, endLeft).join(''),
    proposed: right.slice(start, endRight).join(''),
    suffix: left.slice(endLeft, endLeft + CONTEXT).join('') + (left.length - endLeft > CONTEXT ? '…' : ''),
  }
}

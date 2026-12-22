import { collectGraphemes } from 'unicode-segmenter/grapheme'

// Bound the alignment table even for a revision made entirely of short lines.
const MAX_ALIGNMENT_CELLS = 256 * 1024
const CONTEXT = 36

function lines(text: string) {
  return text.match(/[^\r\n]+(?:\r\n?|\n)?|\r\n?|\n/g) ?? []
}

function differingRange(left: readonly string[], right: readonly string[]) {
  let start = 0, endLeft = left.length, endRight = right.length
  while (start < endLeft && left[start] === right[start]) start++
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft--
    endRight--
  }
  return { start, endLeft, endRight }
}

/** Each page covers a changed block with one shared line on either side for orientation. */
export function documentRevisionChanges(before: string, proposed: string) {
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

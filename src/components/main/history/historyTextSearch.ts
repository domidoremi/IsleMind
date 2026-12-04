export type HistoryTextMatch = { offset: number; exact: boolean; preview: string }

/** A logical text view with the same UTF-16 indexing as a JavaScript string. */
export interface HistoryTextSource {
  readonly length: number
  slice(start: number, end: number): string
  charCodeAt(index: number): number
}

const CHUNK_SIZE = 8 * 1024
const CONTEXT = 72
const LEADING_CONTEXT = 20
const PREVIEW_LIMIT = 240
const ELLIPSIS = '...'
const FIRST_SIGNIFICANT = /[^\p{Case_Ignorable}]/u
const CASE_IGNORABLE = /\p{Case_Ignorable}/u
const CASED = /\p{Cased}/u

type TextChunk = { folded: string; display: string }

/** Search the same text as normalizeSearchText, without copying or scanning a whole message in one step. */
export function* scanHistoryTextMatch(source: HistoryTextSource | undefined, normalizedQuery: string): Generator<void, HistoryTextMatch | undefined> {
  if (!source || !normalizedQuery || normalizedQuery.length > 2 * source.length) return undefined

  let folded = ''
  let display = ''
  let windowOffset = 0
  let at = -1
  let rawStart = 0
  let rawEnd = 0

  const chunks = normalizedChunks(source)
  for (const chunk of chunks) {
    if (!chunk) {
      yield
      continue
    }
    const previousLength = folded.length
    folded += chunk.folded
    display += chunk.display

    if (at < 0) {
      at = folded.indexOf(normalizedQuery, Math.max(0, previousLength - normalizedQuery.length + 1))
      if (at < 0) {
        const drop = Math.max(0, folded.length - normalizedQuery.length + 1 - CONTEXT)
        if (drop > 0) {
          const boundary = displayPosition(display, drop)
          const split = splitsSurrogate(display, boundary.index)
          const rawDrop = boundary.index - Number(split)
          const foldedDrop = boundary.foldedIndex - Number(split)
          display = display.slice(rawDrop)
          folded = folded.slice(foldedDrop)
          windowOffset += foldedDrop
        }
        continue
      }
      rawStart = displayPosition(display, at).index
      rawEnd = displayPosition(display, at + normalizedQuery.length, true).index
    }

    const start = previewStart(display, rawStart)
    const prefixLength = windowOffset || start ? ELLIPSIS.length : 0
    const end = Math.min(rawEnd + CONTEXT, start + PREVIEW_LIMIT - prefixLength)
    if (display.length > end && (windowOffset + at > 0 || folded.length > normalizedQuery.length)) {
      return { offset: windowOffset + at, exact: false, preview: formatPreview(display, start, end, prefixLength > 0) }
    }
  }

  if (at < 0) return undefined
  const start = previewStart(display, rawStart)
  const hasPrefix = windowOffset > 0 || start > 0
  const end = Math.min(display.length, rawEnd + CONTEXT, start + PREVIEW_LIMIT - (hasPrefix ? ELLIPSIS.length : 0))
  return {
    offset: windowOffset + at,
    exact: windowOffset + at === 0 && at + normalizedQuery.length === folded.length,
    preview: formatPreview(display, start, end, hasPrefix),
  }
}

function* normalizedChunks(source: HistoryTextSource): Generator<TextChunk | undefined> {
  let seenText = false
  let pendingSpace = false
  let leftCased = false
  for (let start = 0; start < source.length;) {
    const end = chunkEnd(source, start)
    const raw = source.slice(start, end)
    const last = lastSignificant(raw)
    let lower: string
    if (!raw.includes('\u03A3')) {
      lower = raw.toLowerCase()
    } else {
      // Final sigma is the context-sensitive default lowercase mapping. Supply
      // the cased status just outside this slice using non-ignorable sentinels.
      const rightCased = last === '\u03A3' && (yield* followingCased(source, end))
      lower = `${leftCased ? 'A' : ' '}${raw}${rightCased ? 'A' : ' '}`.toLowerCase().slice(1, -1)
    }
    if (last) leftCased = CASED.test(last)

    const compact = lower.replace(/\s+/g, ' ')
    const folded = compact.trim()
    if (folded) {
      const gap = seenText && (pendingSpace || compact.startsWith(' ')) ? ' ' : ''
      const display = raw === lower ? folded : raw.replace(/\s+/g, ' ').trim()
      yield { folded: gap + folded, display: gap + display }
      seenText = true
    }
    pendingSpace = compact.endsWith(' ')
    if (end < source.length) yield
    start = end
  }
}

function* followingCased(source: HistoryTextSource, start: number): Generator<undefined, boolean> {
  while (start < source.length) {
    const end = chunkEnd(source, start)
    const first = FIRST_SIGNIFICANT.exec(source.slice(start, end))?.[0]
    // A single contextual lookahead can span many slices of combining marks.
    yield undefined
    if (first) return CASED.test(first)
    start = end
  }
  return false
}

function lastSignificant(text: string): string | undefined {
  for (let end = text.length; end > 0;) {
    const start = end - (splitsSurrogate(text, end - 1) ? 2 : 1)
    const character = text.slice(start, end)
    if (!CASE_IGNORABLE.test(character)) return character
    end = start
  }
  return undefined
}

function chunkEnd(source: HistoryTextSource, start: number): number {
  const end = Math.min(source.length, start + CHUNK_SIZE)
  return end - Number(splitsSurrogate(source, end))
}

function splitsSurrogate(text: HistoryTextSource, index: number): boolean {
  const high = text.charCodeAt(index - 1)
  const low = text.charCodeAt(index)
  return high >= 0xD800 && high <= 0xDBFF && low >= 0xDC00 && low <= 0xDFFF
}

function displayPosition(display: string, foldedIndex: number, roundUp = false): { index: number; foldedIndex: number } {
  // U+0130 (I with dot above) is the only expanding default lowercase mapping.
  let expansion = 0
  for (let index = display.indexOf('\u0130'); index >= 0 && index + expansion < foldedIndex; index = display.indexOf('\u0130', index + 1)) {
    if (index + expansion + 1 === foldedIndex) {
      return { index: index + Number(roundUp), foldedIndex: foldedIndex + (roundUp ? 1 : -1) }
    }
    expansion++
  }
  return { index: foldedIndex - expansion, foldedIndex }
}

function previewStart(display: string, matchStart: number): number {
  // Bring the hit into the first line of the two-line history preview.
  const start = Math.max(0, matchStart - LEADING_CONTEXT)
  return start - Number(splitsSurrogate(display, start))
}

function formatPreview(display: string, start: number, end: number, hasPrefix: boolean): string {
  const prefix = hasPrefix ? ELLIPSIS : ''
  const suffix = end < display.length ? ELLIPSIS : ''
  const limit = Math.min(end, start + PREVIEW_LIMIT - prefix.length - suffix.length)
  const safeEnd = limit - Number(splitsSurrogate(display, limit))
  return prefix + display.slice(start, safeEnd).trim() + suffix
}

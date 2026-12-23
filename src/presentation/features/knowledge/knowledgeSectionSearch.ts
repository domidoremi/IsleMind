import { splitGraphemes } from 'unicode-segmenter/grapheme'
import type { KnowledgeChunkRecord } from '@/modules/knowledge'
import { normalizeSearchText } from '@/utils/text'

export function normalizeSectionSearch(text: string) {
  // A prefix may end in a final sigma even when the full word does not.
  return normalizeSearchText(text.normalize('NFKC')).replace(/ς/g, 'σ')
}

export function sectionHeading(chunk: KnowledgeChunkRecord) {
  return chunk.headingPath?.join(' / ') ?? ''
}

/** Yield between saved sections. Keep references in reading order, not a second copy of the document. */
export function* matchSections(chunks: readonly KnowledgeChunkRecord[], needle: string) {
  if (!needle) return chunks
  const matches: KnowledgeChunkRecord[] = []
  for (const chunk of chunks) {
    if (normalizeSectionSearch(sectionHeading(chunk)).includes(needle) || normalizeSectionSearch(chunk.content).includes(needle)) {
      matches.push(chunk)
    }
    yield
  }
  return matches
}

/** Only visible rows need the first hit mapped back to complete, unmodified graphemes. */
export function firstSectionHighlight(text: string, needle: string) {
  if (!needle) return
  const index = normalizeSectionSearch(text).indexOf(needle)
  if (index < 0) return

  let start = -1
  let offset = 0
  let folded = 0
  let space = true
  for (const cluster of splitGraphemes(text)) {
    for (const char of cluster.normalize('NFKC').toLowerCase()) {
      const whitespace = /\s/.test(char)
      if (!whitespace || !space) folded += char.length
      space = whitespace
    }
    if (start < 0 && folded > index) start = offset
    offset += cluster.length
    if (folded >= index + needle.length) return { start, end: offset }
  }
}

import { normalizeKnowledgeLineEndings } from './knowledgeText'

export const DEFAULT_TARGET_CHUNK_LENGTH = 1_200
export const MAX_CHUNK_LENGTH = 1_600
const OVERLAP_SENTENCES = 2

export interface SentenceChunk {
  content: string
  sentenceStart: number
  sentenceEnd: number
}

/** Keep source separators and punctuation so rejoining segments preserves the text. */
export function segmentKnowledgeSentences(text: string): string[] {
  const Segmenter = (Intl as typeof Intl & { Segmenter?: new (
    locale?: string,
    options?: Record<string, string>,
  ) => { segment: (input: string) => Iterable<{ segment: string }> } }).Segmenter
  if (Segmenter) {
    try {
      const result = Array.from(new Segmenter(undefined, { granularity: 'sentence' }).segment(text), item => item.segment)
      if (result.length) return result
    } catch {}
  }
  return text.match(/[^。！？!?;；\n]+[。！？!?;；]*|[。！？!?;；]+|\n+/g) ?? [text]
}

/** Keep sentence ranges aligned across import and retrieval. Overlap must leave room for new text. */
export function splitTextIntoSentenceChunks(text: string, targetLength = DEFAULT_TARGET_CHUNK_LENGTH): SentenceChunk[] {
  const normalized = normalizeKnowledgeLineEndings(text).trim()
  if (!normalized) return []
  const sentences = segmentKnowledgeSentences(normalized)
  const chunks: SentenceChunk[] = []
  const limit = targetLength < MAX_CHUNK_LENGTH ? targetLength : MAX_CHUNK_LENGTH
  let start = 0
  let length = 0
  const flush = (end: number) => {
    const content = sentences.slice(start, end).join('').trim()
    if (content) chunks.push({ content, sentenceStart: start, sentenceEnd: end - 1 })
  }

  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index]
    if (sentence.length > MAX_CHUNK_LENGTH) {
      flush(index)
      for (let offset = 0; offset < sentence.length;) {
        let end = Math.min(offset + MAX_CHUNK_LENGTH, sentence.length)
        // A boundary on the first UTF-16 unit of a pair must move before it.
        if ((sentence.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1
        const content = sentence.slice(offset, end).trim()
        if (content) chunks.push({ content, sentenceStart: index, sentenceEnd: index })
        offset = end
      }
      start = index + 1
      length = 0
      continue
    }
    if (index > start && length + sentence.length > limit) {
      flush(index)
      const overlapStart = index - start > OVERLAP_SENTENCES ? index - OVERLAP_SENTENCES : index
      start = index
      length = 0
      while (start > overlapStart && sentences[start - 1].length + length + sentence.length <= limit) {
        start -= 1
        length += sentences[start].length
      }
    }
    length += sentence.length
  }
  flush(sentences.length)
  return chunks
}

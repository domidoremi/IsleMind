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

export type DocumentTextMatch = { start: number; end: number }

/** Literal, case-insensitive search using TextInput's UTF-16 selection offsets. */
export function findDocumentText(body: string, query: string, options?: { from?: number; direction?: 'next' | 'previous' }): {
  count: number
  ordinal: number
  match: DocumentTextMatch | null
} {
  if (!query || query.length > body.length) return { count: 0, ordinal: 0, match: null }
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const from = options?.from ?? 0
  const previous = options?.direction === 'previous'
  let count = 0
  let firstStart = -1, firstEnd = 0
  let lastStart = -1, lastEnd = 0
  let selectedStart = -1, selectedEnd = 0
  let ordinal = 0
  let found: RegExpExecArray | null
  // Count all matches but retain only the current and wrap-around candidates.
  while ((found = pattern.exec(body))) {
    count++
    if (firstStart === -1) { firstStart = found.index; firstEnd = pattern.lastIndex }
    lastStart = found.index
    lastEnd = pattern.lastIndex
    if (previous ? found.index <= from : selectedStart === -1 && found.index >= from) {
      selectedStart = found.index
      selectedEnd = pattern.lastIndex
      ordinal = count
    }
  }
  if (!count) return { count: 0, ordinal: 0, match: null }
  return selectedStart !== -1 ? { count, ordinal, match: { start: selectedStart, end: selectedEnd } }
    : { count, ordinal: previous ? count : 1, match: { start: previous ? lastStart : firstStart, end: previous ? lastEnd : firstEnd } }
}

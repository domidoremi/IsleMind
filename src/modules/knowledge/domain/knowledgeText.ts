export function normalizeKnowledgeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Fit derived text to the storage limit without splitting a UTF-16 surrogate pair. */
export function truncateKnowledgeText(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
}

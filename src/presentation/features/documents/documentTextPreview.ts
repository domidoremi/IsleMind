/** Keep the preview within its limit without splitting a supplementary Unicode character. */
export function documentTextPreview(text: string, limit: number): string {
  const precedingCodePoint = text.codePointAt(limit - 1)
  const end = precedingCodePoint !== undefined && precedingCodePoint > 0xffff ? limit - 1 : limit
  return text.slice(0, end)
}

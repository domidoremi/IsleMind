/** Keeps the UTF-16 limit without cutting a valid surrogate pair in half. */
export function sliceContextTextPrefix(text: string, end: number): string {
  const previous = text.charCodeAt(end - 1)
  const next = text.charCodeAt(end)
  const splitsPair = previous >= 0xd800 && previous <= 0xdbff
    && next >= 0xdc00 && next <= 0xdfff
  return text.slice(0, splitsPair ? end - 1 : end)
}

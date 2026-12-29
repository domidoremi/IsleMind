/** Both model editors accept plain decimals. Expand small validated numbers without rounding them. */
export function formatModelOverrideDraft(value: number | boolean | string): string {
  const text = String(value)
  if (typeof value !== 'number' || !text.includes('e-')) return text
  const [digits, places] = text.split('e-')
  return '0.' + '0'.repeat(Number(places) - 1) + digits.replace('.', '')
}

export function documentDateLabel(value: number, language: string, format: 'date' | 'date-time' = 'date-time'): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '—'
  return format === 'date' ? date.toLocaleDateString(language) : date.toLocaleString(language)
}

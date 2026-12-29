/** Return an input-ready local minute, or an empty value for an unrepresentable date. */
export function formatAgentTaskScheduleLocalTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return ''
  const date = new Date(timestamp)
  const year = date.getFullYear()
  if (!Number.isFinite(date.getTime()) || year < 1 || year > 9999) return ''

  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(year).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Accept only an exact, real local minute strictly after the supplied current time. */
export function parseAgentTaskScheduleLocalTime(value: string, now: number): number | null {
  if (!Number.isFinite(now) || typeof value !== 'string' || value.length !== 16) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59) return null

  // ISO local datetime parsing preserves years below 100 without the numeric constructor's remapping.
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:00`)
  const timestamp = date.getTime()
  // Date normalizes invalid calendar dates and daylight-saving gaps; reject that normalization.
  const exact = (candidate: Date) => candidate.getFullYear() === year && candidate.getMonth() + 1 === month
    && candidate.getDate() === day && candidate.getHours() === hour && candidate.getMinutes() === minute
    && candidate.getSeconds() === 0
  if (!exact(date)) return null
  if (timestamp > now) return timestamp

  // Date picks the earlier copy during a fold. For a new plan the later one
  // may still be ahead. Check the actual offset change, not a fixed hour.
  const nextOffset = new Date(timestamp + 86_400_000).getTimezoneOffset()
  const later = timestamp + (nextOffset - date.getTimezoneOffset()) * 60_000
  return later > now && exact(new Date(later)) ? later : null
}

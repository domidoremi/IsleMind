export type AgentTaskScheduleRepeat = 'once' | 'daily' | 'weekly'

export interface AgentTaskScheduleCalendar {
  readonly firstDueAt: number
  readonly dueAt: number
  readonly repeat: AgentTaskScheduleRepeat
  readonly timeZone: string
}

const DAY_MS = 86_400_000
const TIME_LIMIT = Date.UTC(10000, 0, 1)
type WallClock = (instant: number) => number

function assertTime(value: number, name: string, allowZero = false): void {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value >= TIME_LIMIT) {
    throw new RangeError(`${name} must be an integer timestamp within the supported range.`)
  }
}

// Adjacent plans usually share a zone. Keep just one formatter, never a UTC
// offset: dates in the same batch can fall on opposite sides of a DST change.
let lastZone: { timeZone: string; wallClock: WallClock } | undefined

/** Express the captured zone's Gregorian fields on a UTC calendar, not the host calendar. */
function wallClockFor(timeZone: string): WallClock {
  if (typeof timeZone !== 'string' || !timeZone || timeZone !== timeZone.trim() || /^[+-]/.test(timeZone)) {
    throw new RangeError('A supported IANA time zone is required.')
  }
  if (lastZone?.timeZone === timeZone) return lastZone.wallClock
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
  } catch {
    throw new RangeError('A supported IANA time zone is required.')
  }
  const wallClock: WallClock = instant => {
    const fields: Record<string, string> = {}
    for (const part of formatter.formatToParts(instant)) fields[part.type] = part.value
    const hour = Number(fields.hour)
    const wall = Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day),
      hour, Number(fields.minute), Number(fields.second), ((instant % 1000) + 1000) % 1000)
    if (!Number.isFinite(wall) || hour < 0 || hour > 23) {
      throw new RangeError('The runtime cannot represent the scheduled wall-clock time.')
    }
    return wall
  }
  lastZone = { timeZone, wallClock }
  return wallClock
}

/** Earlier instant for overlaps; move forward by the gap for nonexistent local times. */
function resolveWallTime(wall: number, wallClock: WallClock): number {
  // Read both sides of the local date, including IANA's whole-day date-line gaps.
  const offsets = new Set<number>()
  for (const days of [-2, -1, 0, 1, 2]) {
    const probe = wall + days * DAY_MS
    const offset = wallClock(probe) - probe
    if (Math.abs(offset) > DAY_MS) throw new RangeError('The time-zone offset exceeds the supported range.')
    offsets.add(offset)
  }
  let exact: number | undefined
  let shifted: { instant: number; distance: number } | undefined
  for (const offset of offsets) {
    const instant = wall - offset
    const distance = wallClock(instant) - wall
    if (distance === 0) exact = exact === undefined ? instant : Math.min(exact, instant)
    else if (distance > 0 && distance <= DAY_MS
      && (!shifted || distance < shifted.distance || distance === shifted.distance && instant < shifted.instant)) {
      shifted = { instant, distance }
    }
  }
  if (exact !== undefined) return exact
  if (shifted) return shifted.instant
  throw new RangeError('The runtime cannot resolve the scheduled wall-clock time.')
}

/** Consume one occurrence and skip missed dates without backfilling or replaying.
 * firstDueAt's actual wall-clock fields remain the anchor after later DST gaps.
 * Named-zone rules come from the runtime's Intl time-zone database.
 */
export function nextAgentTaskScheduleTime(schedule: AgentTaskScheduleCalendar, now: number): number | null {
  assertTime(schedule.firstDueAt, 'firstDueAt')
  assertTime(schedule.dueAt, 'dueAt')
  assertTime(now, 'now', true)
  if (schedule.dueAt < schedule.firstDueAt) throw new RangeError('dueAt cannot precede firstDueAt.')
  if (!['once', 'daily', 'weekly'].includes(schedule.repeat)) throw new TypeError('Unsupported scheduled task repeat.')
  const wallClock = wallClockFor(schedule.timeZone)
  if (schedule.repeat === 'once') return null

  const anchor = wallClock(schedule.firstDueAt)
  const firstDay = Math.floor(anchor / DAY_MS)
  const timeOfDay = anchor - firstDay * DAY_MS
  const threshold = Math.max(schedule.dueAt, now)
  const thresholdDay = Math.floor(wallClock(threshold) / DAY_MS)
  const days = schedule.repeat === 'weekly' ? 7 : 1
  // Jump directly to the current calendar phase. A neighboring date handles a
  // gap shifted into the next date; four checks also cover a duplicate instant.
  const firstIndex = Math.max(1, Math.floor((thresholdDay - firstDay) / days) - 1)
  for (let index = firstIndex; index < firstIndex + 4; index++) {
    const candidate = resolveWallTime((firstDay + index * days) * DAY_MS + timeOfDay, wallClock)
    if (candidate <= threshold) continue
    if (candidate >= TIME_LIMIT) break
    return candidate
  }
  throw new RangeError('No next scheduled time exists within the supported range.')
}

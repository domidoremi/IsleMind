import { nextAgentTaskScheduleTime, type AgentTaskScheduleCalendar } from './agentTaskScheduleCalendar'

const instant = (value: string) => Date.parse(value)
function schedule(first: string, repeat: AgentTaskScheduleCalendar['repeat'] = 'daily', timeZone = 'UTC'): AgentTaskScheduleCalendar {
  const firstDueAt = instant(first)
  return { firstDueAt, dueAt: firstDueAt, repeat, timeZone }
}
function next(value: AgentTaskScheduleCalendar, now = value.dueAt) {
  return nextAgentTaskScheduleTime(value, now)
}

test('consumes once without inventing another occurrence', () => {
  expect(next(schedule('2027-01-31T12:15:00Z', 'once'), 0)).toBeNull()
})

test.each([
  ['2027-01-31T12:15:30.123Z', '2027-02-01T12:15:30.123Z'],
  ['2027-12-31T12:15:00Z', '2028-01-01T12:15:00Z'],
  ['2027-02-28T12:15:00Z', '2027-03-01T12:15:00Z'],
  ['2028-02-28T12:15:00Z', '2028-02-29T12:15:00Z'],
  ['2028-02-29T12:15:00Z', '2028-03-01T12:15:00Z'],
])('advances daily across calendar boundaries: %s', (first, expected) => {
  expect(next(schedule(first))).toBe(instant(expected))
})

test('weekly dates retain the original weekday across the year boundary', () => {
  expect(next(schedule('2026-12-28T21:55:00Z', 'weekly'))).toBe(instant('2027-01-04T21:55:00Z'))
})

test('missed weekly occurrences skip directly to the original phase, strictly after now', () => {
  const value = schedule('2027-01-04T12:15:00Z', 'weekly')
  expect(next(value, instant('2027-02-02T10:00:00Z'))).toBe(instant('2027-02-08T12:15:00Z'))
  expect(next(value, instant('2027-02-08T12:15:00Z'))).toBe(instant('2027-02-15T12:15:00Z'))
})

test('a clock rollback cannot return an already consumed occurrence', () => {
  const value = { ...schedule('2027-01-31T12:15:00Z'), dueAt: instant('2027-02-04T12:15:00Z') }
  expect(next(value, instant('2027-02-01T08:00:00Z'))).toBe(instant('2027-02-05T12:15:00Z'))
})

test('a New York spring gap moves forward without shifting the following daily anchor', () => {
  const value = schedule('2027-03-13T07:30:00Z', 'daily', 'America/New_York')
  const gap = next(value)!
  expect(gap).toBe(instant('2027-03-14T07:30:00Z')) // 03:30 instead of nonexistent 02:30.
  expect(next({ ...value, dueAt: gap })).toBe(instant('2027-03-15T06:30:00Z'))
})

test('a weekly spring gap retains the original time and week phase afterward', () => {
  const value = schedule('2027-03-07T07:30:00Z', 'weekly', 'America/New_York')
  const gap = next(value)!
  expect(gap).toBe(instant('2027-03-14T07:30:00Z'))
  expect(next({ ...value, dueAt: gap })).toBe(instant('2027-03-21T06:30:00Z'))
})

test('a New York overlap chooses its earliest instant and never schedules the second copy', () => {
  const value = schedule('2027-11-06T05:30:00Z', 'daily', 'America/New_York')
  const overlap = next(value)!
  expect(overlap).toBe(instant('2027-11-07T05:30:00Z'))
  expect(next({ ...value, dueAt: overlap })).toBe(instant('2027-11-08T06:30:00Z'))
  expect(next(value, instant('2027-11-07T06:15:00Z'))).toBe(instant('2027-11-08T06:30:00Z'))
})

test('a thirty-minute gap in Lord Howe shifts only the affected occurrence', () => {
  const value = schedule('2027-10-01T15:45:00Z', 'daily', 'Australia/Lord_Howe')
  const gap = next(value)!
  expect(gap).toBe(instant('2027-10-02T15:45:00Z')) // 02:15 becomes 02:45.
  expect(next({ ...value, dueAt: gap })).toBe(instant('2027-10-03T15:15:00Z'))
})

test('a thirty-minute overlap in Lord Howe chooses the earlier instant', () => {
  const value = schedule('2027-04-02T14:45:00Z', 'daily', 'Australia/Lord_Howe')
  const overlap = next(value)!
  expect(overlap).toBe(instant('2027-04-03T14:45:00Z'))
  expect(next({ ...value, dueAt: overlap })).toBe(instant('2027-04-04T15:15:00Z'))
})

test('a whole-day date-line gap does not emit the same actual instant twice', () => {
  const value = schedule('2011-12-29T20:00:00Z', 'daily', 'Pacific/Apia')
  const skippedDate = next(value)!
  expect(skippedDate).toBe(instant('2011-12-30T20:00:00Z')) // December 31, 10:00 after the skipped December 30.
  expect(next({ ...value, dueAt: skippedDate })).toBe(instant('2011-12-31T20:00:00Z'))
})

test('a fixed-offset named zone keeps its calendar date and fractional seconds', () => {
  const value = schedule('2027-01-31T23:45:00.987Z', 'daily', 'Asia/Kathmandu')
  expect(next(value)).toBe(instant('2027-02-01T23:45:00.987Z'))
})

test('captured zones remain independent of a changing host default zone', () => {
  const original = Intl.DateTimeFormat
  let hostZone = 'Asia/Tokyo'
  const formatter = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation((locales, options) =>
    new original(locales, { ...options, timeZone: options?.timeZone ?? hostZone }))
  try {
    const value = schedule('2027-03-13T07:30:00Z', 'daily', 'America/New_York')
    const first = next(value)
    hostZone = 'Europe/London'
    expect(next(value)).toBe(first)
    expect(first).toBe(instant('2027-03-14T07:30:00Z'))
    expect(formatter.mock.calls.every(([, options]) => options?.timeZone === 'America/New_York')).toBe(true)
  } finally { formatter.mockRestore() }
})

test('a mixed due batch shares one zone formatter but resolves the offset for each date', () => {
  const original = Intl.DateTimeFormat
  const formatter = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation((locales, options) => new original(locales, options))
  try {
    const value = schedule('2027-03-13T07:30:00Z', 'daily', 'America/Toronto')
    const gap = next(value)!
    expect(gap).toBe(instant('2027-03-14T07:30:00Z'))
    expect(next({ ...value, repeat: 'once' })).toBeNull()
    expect(next({ ...value, dueAt: gap })).toBe(instant('2027-03-15T06:30:00Z'))
    expect(next({ ...value, repeat: 'weekly' })).toBe(instant('2027-03-20T06:30:00Z'))
    expect(formatter.mock.calls.filter(([, options]) => options?.timeZone === value.timeZone)).toHaveLength(1)
    expect(next({ ...value, dueAt: gap, timeZone: 'UTC' })).toBe(instant('2027-03-15T07:30:00Z'))
    expect(next({ ...value, dueAt: gap })).toBe(instant('2027-03-15T06:30:00Z'))
  } finally { formatter.mockRestore() }
})

test('a century of missed daily dates uses bounded Intl work instead of scanning each occurrence', () => {
  const formatter = jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
  try {
    expect(next(schedule('2000-02-29T06:00:00Z'), instant('2099-03-01T07:00:00Z')))
      .toBe(instant('2099-03-02T06:00:00Z'))
    expect(formatter.mock.calls.length).toBeLessThanOrEqual(34)
  } finally { formatter.mockRestore() }
})

test.each(['firstDueAt', 'dueAt', 'now'] as const)('rejects invalid %s timestamps', field => {
  const value = schedule('2027-01-31T12:15:00Z')
  for (const invalid of [NaN, Infinity, -1, 0.5, Date.UTC(10000, 0, 1), Number.MAX_SAFE_INTEGER]) {
    const candidate = field === 'now' ? value : { ...value, [field]: invalid }
    expect(() => next(candidate, field === 'now' ? invalid : value.dueAt)).toThrow(RangeError)
  }
  if (field !== 'now') expect(() => next({ ...value, [field]: 0 })).toThrow(RangeError)
})

test.each(['', ' ', 'Missing/Time_Zone', '+01:00', ' UTC ', undefined])('rejects missing or invalid captured time zones: %s', timeZone => {
  const value = { ...schedule('2027-01-31T12:15:00Z', 'once'), timeZone: timeZone as string }
  expect(() => next(value)).toThrow('IANA time zone')
})

test('rejects unknown repeats and an occurrence preceding its anchor', () => {
  const value = schedule('2027-01-31T12:15:00Z')
  expect(() => next({ ...value, repeat: 'monthly' as AgentTaskScheduleCalendar['repeat'] })).toThrow(TypeError)
  expect(() => next({ ...value, dueAt: value.firstDueAt - 1 })).toThrow('precede firstDueAt')
})

test('range exhaustion is an error, never the once-only null sentinel', () => {
  expect(() => next(schedule('9999-12-31T12:15:00Z'))).toThrow('No next scheduled time')
  expect(next(schedule('9999-12-31T12:15:00Z', 'once'))).toBeNull()
})

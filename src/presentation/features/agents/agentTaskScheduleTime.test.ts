import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { formatAgentTaskScheduleLocalTime, parseAgentTaskScheduleLocalTime } from './agentTaskScheduleTime'

const distantPast = -8_640_000_000_000_000

function inTimeZone(timeZone: string, script: string): unknown {
  const modulePath = join(__dirname, 'agentTaskScheduleTime.ts')
  const output = execFileSync(process.execPath, ['--experimental-strip-types', '--eval', `
    const { formatAgentTaskScheduleLocalTime, parseAgentTaskScheduleLocalTime } = require(${JSON.stringify(modulePath)})
    const distantPast = ${distantPast}
    ${script}
  `], {
    env: { ...process.env, TZ: timeZone },
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  return JSON.parse(output)
}

it('formats a zero-padded local minute without seconds or milliseconds', () => {
  const timestamp = new Date(2028, 0, 2, 3, 4, 56, 789).getTime()
  expect(formatAgentTaskScheduleLocalTime(timestamp)).toBe('2028-01-02 03:04')
})

it.each([
  NaN,
  Infinity,
  -Infinity,
  8_640_000_000_000_001,
  -8_640_000_000_000_001,
  new Date('0000-01-02T03:04:00').getTime(),
  new Date(10_000, 0, 2, 3, 4).getTime(),
])('returns an empty form value for an unrepresentable timestamp: %s', timestamp => {
  expect(formatAgentTaskScheduleLocalTime(timestamp)).toBe('')
})

it.each(['2028-01-02 03:04', '2028-01-02T03:04'])('parses the exact local datetime %s', value => {
  const timestamp = new Date(2028, 0, 2, 3, 4).getTime()
  expect(parseAgentTaskScheduleLocalTime(value, timestamp - 1)).toBe(timestamp)
})

it.each([
  '2027-01-31 03:04',
  '2027-04-30 03:04',
  '2028-02-29 03:04',
  '2000-02-29 03:04',
  '2028-12-31 23:59',
  '2028-01-01 00:00',
])('accepts a real calendar boundary: %s', value => {
  expect(parseAgentTaskScheduleLocalTime(value, distantPast)).toBe(new Date(`${value.replace(' ', 'T')}:00`).getTime())
})

it.each([
  '0000-01-02 03:04',
  '2028-00-02 03:04',
  '2028-13-02 03:04',
  '2028-01-00 03:04',
  '2028-01-32 03:04',
  '2028-04-31 03:04',
  '2027-02-29 03:04',
  '1900-02-29 03:04',
  '2100-02-29 03:04',
  '2028-02-30 03:04',
  '2028-01-02 24:00',
  '2028-01-02 25:04',
  '2028-01-02 03:60',
])('rejects an invalid calendar date or clock time: %s', value => {
  expect(parseAgentTaskScheduleLocalTime(value, distantPast)).toBeNull()
})

it.each([
  '',
  '2028-01-02',
  '2028-1-02 03:04',
  '2028-01-2 03:04',
  '2028-01-02 3:04',
  '2028-01-02 03:4',
  '028-01-02 03:04',
  '10000-01-02 03:04',
  '2028/01/02 03:04',
  '2028-01-02t03:04',
  '2028-01-02\t03:04',
  '2028-01-02 03:04:00',
  '2028-01-02T03:04Z',
  '2028-01-02T03:04+00:00',
  ' 2028-01-02 03:04',
  '2028-01-02 03:04 ',
  '2028-01-02 03:04\n',
  '2028-01-02 03:04\r',
])('rejects input outside the exact two supported formats: %j', value => {
  expect(parseAgentTaskScheduleLocalTime(value, distantPast)).toBeNull()
})

it.each([NaN, Infinity, -Infinity])('rejects a nonfinite current time: %s', now => {
  expect(parseAgentTaskScheduleLocalTime('2028-01-02 03:04', now)).toBeNull()
})

it('requires the parsed minute to be strictly after now', () => {
  const timestamp = new Date(2028, 0, 2, 3, 4).getTime()
  expect(parseAgentTaskScheduleLocalTime('2028-01-02 03:04', timestamp)).toBeNull()
  expect(parseAgentTaskScheduleLocalTime('2028-01-02 03:04', timestamp + 1)).toBeNull()
  expect(parseAgentTaskScheduleLocalTime('2028-01-02 03:04', timestamp - 1)).toBe(timestamp)
})

it.each([
  '2028-01-02T03:04:56.789',
  '2028-02-29T23:59:59.999',
  '2027-12-31T23:59:00.000',
])('roundtrips a local timestamp to minute precision: %s', value => {
  const timestamp = new Date(value).getTime()
  const minute = new Date(timestamp)
  minute.setSeconds(0, 0)
  expect(parseAgentTaskScheduleLocalTime(formatAgentTaskScheduleLocalTime(timestamp), distantPast)).toBe(minute.getTime())
})

it('preserves four-digit early years without the numeric Date constructor remapping', () => {
  expect(inTimeZone('UTC', `
    console.log(JSON.stringify(['0001-01-02 03:04', '0099-01-02 03:04'].map(value => {
      const timestamp = parseAgentTaskScheduleLocalTime(value, distantPast)
      return { value: formatAgentTaskScheduleLocalTime(timestamp), year: new Date(timestamp).getFullYear() }
    })))
  `)).toEqual([
    { value: '0001-01-02 03:04', year: 1 },
    { value: '0099-01-02 03:04', year: 99 },
  ])
}, 15_000)

it('rejects a nonexistent DST minute while accepting the surrounding local minutes', () => {
  expect(inTimeZone('America/New_York', `
    console.log(JSON.stringify({
      beforeOffset: new Date('2027-03-14T01:30:00').getTimezoneOffset(),
      afterOffset: new Date('2027-03-14T03:30:00').getTimezoneOffset(),
      missing: parseAgentTaskScheduleLocalTime('2027-03-14 02:30', distantPast),
      before: parseAgentTaskScheduleLocalTime('2027-03-14 01:30', distantPast),
      after: parseAgentTaskScheduleLocalTime('2027-03-14 03:30', distantPast),
    }))
  `)).toEqual({
    beforeOffset: 300,
    afterOffset: 240,
    missing: null,
    before: Date.parse('2027-03-14T06:30:00Z'),
    after: Date.parse('2027-03-14T07:30:00Z'),
  })
}, 15_000)

it('accepts and roundtrips a representable minute during a DST fold', () => {
  expect(inTimeZone('America/New_York', `
    const timestamp = parseAgentTaskScheduleLocalTime('2027-11-07 01:30', distantPast)
    console.log(JSON.stringify({
      beforeOffset: new Date('2027-11-07T00:30:00').getTimezoneOffset(),
      afterOffset: new Date('2027-11-07T02:30:00').getTimezoneOffset(),
      finite: Number.isFinite(timestamp),
      formatted: formatAgentTaskScheduleLocalTime(timestamp),
      roundtrip: parseAgentTaskScheduleLocalTime(formatAgentTaskScheduleLocalTime(timestamp), distantPast) === timestamp,
    }))
  `)).toEqual({ beforeOffset: 240, afterOffset: 300, finite: true, formatted: '2027-11-07 01:30', roundtrip: true })
}, 15_000)

it.each([
  ['America/New_York', '2027-11-07 01:30', '2027-11-07T05:30Z', '2027-11-07T06:30Z'],
  ['Australia/Lord_Howe', '2027-04-04T01:45', '2027-04-03T14:45Z', '2027-04-03T15:15Z'],
])('selects the first still-future copy of a repeated local minute in %s', (zone, value, early, late) => {
  const first = Date.parse(early), second = Date.parse(late)
  expect(inTimeZone(zone, `
    const times = [${first} - 1, ${first}, ${second} - 1, ${second}, ${second} + 1]
    console.log(JSON.stringify(times.map(now => parseAgentTaskScheduleLocalTime(${JSON.stringify(value)}, now))))
  `)).toEqual([first, second, second, null, null])
}, 15_000)

it('does not move a past minute outside the repeated hour forward by the offset change', () => {
  expect(inTimeZone('America/New_York', `
    console.log(JSON.stringify(parseAgentTaskScheduleLocalTime('2027-11-07 00:30', Date.parse('2027-11-07T04:45Z'))))
  `)).toBeNull()
}, 15_000)

it('rejects a local calendar day skipped by a timezone transition', () => {
  expect(inTimeZone('Pacific/Apia', `
    console.log(JSON.stringify({
      beforeOffset: new Date('2011-12-29T10:00:00').getTimezoneOffset(),
      afterOffset: new Date('2011-12-31T10:00:00').getTimezoneOffset(),
      missing: parseAgentTaskScheduleLocalTime('2011-12-30 10:00', distantPast),
      before: formatAgentTaskScheduleLocalTime(parseAgentTaskScheduleLocalTime('2011-12-29 10:00', distantPast)),
      after: formatAgentTaskScheduleLocalTime(parseAgentTaskScheduleLocalTime('2011-12-31 10:00', distantPast)),
    }))
  `)).toEqual({
    beforeOffset: 600,
    afterOffset: -840,
    missing: null,
    before: '2011-12-29 10:00',
    after: '2011-12-31 10:00',
  })
}, 15_000)

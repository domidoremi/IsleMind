import { parseProviderRetryAfterMs } from './providerProbe'

describe('provider Retry-After', () => {
  const now = Date.UTC(2026, 11, 2, 0, 0, 0)

  it.each(['-1', '+1', '1/2', '2027-01-01', 'Wed, 31 Feb 2027 00:00:00 GMT'])(
    'ignores an invalid delay or HTTP date (%s)', value => {
      expect(parseProviderRetryAfterMs(value, now)).toBeUndefined()
    },
  )

  it.each(['Wed, 02 Dec 2026 00:02:00 GMT', 'Wednesday, 02-Dec-26 00:02:00 GMT', 'Wed Dec  2 00:02:00 2026'])(
    'reads an HTTP date in UTC (%s)', value => {
      expect(parseProviderRetryAfterMs(value, now)).toBe(120_000)
    },
  )

  it.each([['0', 0], [' 1.25 ', 1_250], ['9999999', 86_400_000], ['Wed, 02 Dec 2026 00:00:00 GMT', 0]] as const)(
    'preserves existing numeric and deadline bounds (%s)', (value, expected) => {
      expect(parseProviderRetryAfterMs(value, now)).toBe(expected)
    },
  )
})

import { buildUsageRecordFilter, DEFAULT_USAGE_FILTERS, parseUsageRoute, usageRouteSnapshot } from './usageNavigation'
import type { UsageRouteParams } from './usageNavigation'

const cutoff = 1_700_000_000_000
const later = cutoff + 5 * 60 * 1000

const march = Date.UTC(2028, 2, 1)
const afternoon = Date.UTC(2028, 2, 1, 16, 30)

it.each([
  ['today-utc', afternoon, march, afternoon],
  ['yesterday-utc', afternoon, Date.UTC(2028, 1, 29), march],
  ['this-month-utc', Date.UTC(2028, 2, 31, 23, 59), march, Date.UTC(2028, 2, 31, 23, 59)],
  ['last-month-utc', afternoon, Date.UTC(2028, 1, 1), march],
  ['last-month-utc', Date.UTC(2029, 0, 15), Date.UTC(2028, 11, 1), Date.UTC(2029, 0, 1)],
  ['today-utc', march, march, march],
  ['this-month-utc', march, march, march],
] as const)('keeps the UTC calendar interval for %s at %i even on returning in a later month', (range, now, startAt, endAt) => {
  const initial = parseUsageRoute({ range, status: 'failed', view: 'requests', offset: '100' })
  const filter = buildUsageRecordFilter(initial.filters, now)
  expect(initial.filters.dateRange).toBe(range)
  expect(filter).toEqual({ startAt, endAt, includeEstimated: false, statuses: ['failed'] })
  const restored = parseUsageRoute(usageRouteSnapshot(initial.filters, initial.view, initial.offset, filter))
  expect(restored).toMatchObject({ filters: { dateRange: range }, view: 'requests', offset: 100 })
  expect(buildUsageRecordFilter(restored.filters, Date.UTC(2030, 0, 1))).toEqual(filter)
})

it.each([
  { startAt: String(Date.UTC(2028, 1, 2)), endAt: String(march) },
  { startAt: String(Date.UTC(2028, 1, 1)), endAt: String(march + 1) },
  { startAt: String(march), endAt: String(march) },
  { startAt: '0', endAt: '0' },
  { startAt: '0', endAt: String(Number.MAX_SAFE_INTEGER) },
  { startAt: ['0', '1'], endAt: String(march) },
  { endAt: String(march) },
])('does not label a malformed or partial window as a full UTC month: %j', params => {
  const { filters } = parseUsageRoute({ range: 'last-month-utc', ...params })
  expect(buildUsageRecordFilter(filters, Date.UTC(2028, 3, 8))).toEqual({
    startAt: march, endAt: Date.UTC(2028, 3, 1), includeEstimated: false,
  })
})

it.each([
  ['all', undefined],
  ['7d', cutoff - 7 * 24 * 60 * 60 * 1000],
] as const)('restores the %s failed-request filter and second page from a detail link', (range, startAt) => {
  const selected = parseUsageRoute({ range, providerId: 'backup', status: 'failed', view: 'requests', offset: '100' })
  const filter = buildUsageRecordFilter(selected.filters, cutoff)

  const detailParams = { ...usageRouteSnapshot(selected.filters, selected.view, selected.offset, filter), id: 'request-101', returnTo: 'usage' }
  const restored = parseUsageRoute(detailParams)

  expect(restored).toMatchObject({ filters: { dateRange: range, provider: 'backup', status: 'failed' }, view: 'requests', offset: 100 })
  expect(buildUsageRecordFilter(restored.filters, later)).toEqual({
    ...(startAt === undefined ? {} : { startAt }),
    endAt: cutoff,
    providerIds: ['backup'],
    statuses: ['failed'],
    includeEstimated: false,
  })
})

it.each<[string, UsageRouteParams]>([
  ['missing cutoff', {}],
  ['lower bound only', { startAt: '1' }],
  ['invalid cutoff', { endAt: 'invalid' }],
  ['unsafe cutoff', { endAt: '9007199254740992' }],
  ['repeated cutoff', { endAt: ['1', '2'] }],
  ['invalid lower bound with valid cutoff', { startAt: 'invalid', endAt: '10' }],
  ['repeated lower bound with valid cutoff', { startAt: ['1', '2'], endAt: '10' }],
  ['reversed window', { startAt: '10', endAt: '1' }],
])('ignores an all-time window with %s', (_case, params) => {
  const { filters } = parseUsageRoute({ range: 'all', ...params })
  expect(buildUsageRecordFilter(filters, later)).toEqual({ endAt: later, includeEstimated: false })
})

it('does not treat an end-only bounded range or a detail link without usage params as an anchored window', () => {
  const { filters } = parseUsageRoute({ range: '7d', endAt: String(cutoff) })
  expect(buildUsageRecordFilter(filters, later)).toEqual({ startAt: later - 7 * 24 * 60 * 60 * 1000, endAt: later, includeEstimated: false })
  expect(parseUsageRoute({ id: 'request-101' })).toEqual({ filters: DEFAULT_USAGE_FILTERS, view: 'overview', offset: 0 })
})

it.each<[UsageRouteParams, string | undefined]>([
  [{ model: 'retired/model' }, 'retired/model'],
  [{ model: 'all' }, undefined],
  [{ modelId: 'all', model: 'retired/model' }, 'all'],
  [{ modelId: ['all', 'retired/model'] }, undefined],
  [{ modelId: ' invalid ' }, undefined],
])('preserves legacy model links and selects valid exact model IDs in %j', (params, model) => {
  const selected = parseUsageRoute(params)
  const filter = buildUsageRecordFilter(selected.filters, cutoff)
  expect(filter.models).toEqual(model === undefined ? undefined : [model])
  const snapshot = usageRouteSnapshot(selected.filters, selected.view, selected.offset, filter)
  expect(snapshot.modelId).toBe(model)
  expect(parseUsageRoute(snapshot).filters.model).toBe(model)
})

it('keeps an exact connection ID of all through the usage filter and detail return link', () => {
  const selected = parseUsageRoute({ providerId: 'all', view: 'requests' })
  const filter = buildUsageRecordFilter(selected.filters, cutoff)

  expect(filter.providerIds).toEqual(['all'])
  const snapshot = usageRouteSnapshot(selected.filters, selected.view, selected.offset, filter)
  expect(snapshot.providerId).toBe('all')
  expect(buildUsageRecordFilter(parseUsageRoute(snapshot).filters, later)).toEqual(filter)
})

it.each<UsageRouteParams>([
  {}, { providerId: ['all', 'backup'] }, { providerId: ' invalid ' }, { providerId: '' },
])('keeps absent or invalid connection links unfiltered in %j', params => {
  const selected = parseUsageRoute(params)
  const filter = buildUsageRecordFilter(selected.filters, cutoff)

  expect(filter.providerIds).toBeUndefined()
  expect(usageRouteSnapshot(selected.filters, selected.view, selected.offset, filter).providerId).toBeUndefined()
})

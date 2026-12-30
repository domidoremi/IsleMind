import { isUsageLinkIdentity } from '@/core'
import type { UsageDetailReference, UsageOperationSource, UsageRecordFilter, UsageRecordStatus } from '@/modules/diagnostics'
import type { UsageStatisticsFilters, UsageStatisticsTab } from '@/components/settings/UsageStatisticsContent'

export type UsageRouteParams = Record<string, string | string[] | undefined>
export type ProviderDetailTab = 'connection' | 'models' | 'usage' | 'advanced'

export const USAGE_STATUSES: UsageRecordStatus[] = ['success', 'failed', 'cancelled', 'limited', 'partial']
export const USAGE_SOURCES: UsageOperationSource[] = ['chat', 'agent', 'tavern', 'tool-continuation', 'memory', 'context', 'knowledge', 'embedding', 'transcription', 'speech', 'media', 'other']
export const DEFAULT_USAGE_FILTERS: UsageStatisticsFilters = {
  dateRange: '30d', provider: undefined, model: undefined, status: 'all', requestSource: 'all', includeEstimates: false,
}

const DAY_MS = 24 * 60 * 60 * 1000
const USAGE_CALENDAR_RANGES = ['today-utc', 'yesterday-utc', 'this-month-utc', 'last-month-utc'] as const
type UsageCalendarRange = typeof USAGE_CALENDAR_RANGES[number]

export function isUsageCalendarRange(value: string | undefined): value is UsageCalendarRange {
  return USAGE_CALENDAR_RANGES.some(range => range === value)
}

// Older records are stored as whole UTC days. Keep calendar boundaries aligned
// with those days so adjacent completed periods cannot count the same rollup.
function calendarWindow(range: UsageCalendarRange, now: number) {
  const today = Math.floor(now / DAY_MS) * DAY_MS
  if (range === 'today-utc') return { startAt: today, endAt: now }
  if (range === 'yesterday-utc') return { startAt: Math.max(0, today - DAY_MS), endAt: today }
  const date = new Date(now)
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  const first = Date.UTC(year, month, 1)
  return range === 'this-month-utc' ? { startAt: first, endAt: now }
    : { startAt: Math.max(0, Date.UTC(year, month - 1, 1)), endAt: first }
}

export function routeValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.length === 1 ? value[0] : undefined : value
}

export function usageRouteIdentity(value: string | string[] | undefined): string | undefined {
  const id = routeValue(value)
  return isUsageLinkIdentity(id) ? id : undefined
}

export function providerDetailTab(value: string | string[] | undefined): ProviderDetailTab | undefined {
  const tab = routeValue(value)
  return tab === 'connection' || tab === 'models' || tab === 'usage' || tab === 'advanced' ? tab : undefined
}

export function parseUsageDetailReference(params: UsageRouteParams): UsageDetailReference | undefined {
  const id = usageRouteIdentity(params.id)
  const kind = params.kind === undefined ? 'request' : routeValue(params.kind)
  return id && (kind === 'request' || kind === 'response' || kind === 'attempt') ? { kind, id } : undefined
}

export function parseUsageRoute(params: UsageRouteParams): { filters: UsageStatisticsFilters; view: UsageStatisticsTab; offset: number } {
  const dateRange = routeValue(params.range)
  const status = routeValue(params.status)
  const source = routeValue(params.source)
  const view = routeValue(params.view)
  const legacyModel = usageRouteIdentity(params.model)
  const startAt = timestamp(params.startAt)
  const endAt = timestamp(params.endAt)
  const calendar = isUsageCalendarRange(dateRange)
  const expected = calendar && endAt !== undefined && Number.isFinite(new Date(endAt).getTime())
    ? calendarWindow(dateRange, endAt) : undefined
  // An in-progress day or month can be empty at exactly midnight. A completed
  // period must be nonempty, including when a link has been clamped to epoch 0.
  const validWindow = startAt !== undefined && endAt !== undefined &&
    (startAt < endAt || dateRange === 'today-utc' || dateRange === 'this-month-utc') &&
    (!calendar || (expected?.startAt === startAt && expected.endAt === endAt))
  const validAllTimeCutoff = dateRange === 'all' && params.startAt === undefined && endAt !== undefined
  const offset = Number(routeValue(params.offset) ?? 0)
  return {
    filters: {
      ...DEFAULT_USAGE_FILTERS,
      dateRange: dateRange && (calendar || ['24h', '7d', '30d', '90d', 'all'].includes(dateRange)) ? dateRange : '30d',
      provider: usageRouteIdentity(params.providerId),
      model: usageRouteIdentity(params.modelId) ?? (legacyModel === 'all' ? undefined : legacyModel),
      status: status && USAGE_STATUSES.includes(status as UsageRecordStatus) ? status : 'all',
      requestSource: source && USAGE_SOURCES.includes(source as UsageOperationSource) ? source : 'all',
      includeEstimates: routeValue(params.estimates) === 'true',
      ...(usageRouteIdentity(params.conversationId) ? { conversation: usageRouteIdentity(params.conversationId) } : {}),
      ...(validWindow ? { startAt, endAt } : validAllTimeCutoff ? { endAt } : {}),
    },
    view: view === 'overview' || view === 'conversations' || view === 'requests' ? view : 'overview',
    offset: Number.isSafeInteger(offset) && offset >= 0 && offset <= 1_000_000 ? offset : 0,
  }
}

export function buildUsageRecordFilter(filters: UsageStatisticsFilters, now = Date.now()): UsageRecordFilter {
  const calendar = isUsageCalendarRange(filters.dateRange) ? calendarWindow(filters.dateRange, filters.endAt ?? now) : undefined
  const days = filters.dateRange === '24h' ? 1 : filters.dateRange === '7d' ? 7
    : filters.dateRange === '30d' ? 30 : filters.dateRange === '90d' ? 90 : undefined
  const startAt = calendar?.startAt ?? filters.startAt ?? (days === undefined ? undefined : Math.max(0, now - days * DAY_MS))
  const endAt = calendar?.endAt ?? filters.endAt ?? now
  return {
    ...(startAt === undefined ? {} : { startAt }),
    endAt,
    ...(filters.provider === undefined ? {} : { providerIds: [filters.provider] }),
    ...(filters.model === undefined ? {} : { models: [filters.model] }),
    ...(filters.status === 'all' ? {} : { statuses: [filters.status as UsageRecordStatus] }),
    ...(filters.requestSource === 'all' ? {} : { operationSources: [filters.requestSource as UsageOperationSource] }),
    ...(filters.conversation ? { conversationIds: [filters.conversation] } : {}),
    includeEstimated: filters.includeEstimates,
  }
}

export function usageRouteSnapshot(filters: UsageStatisticsFilters, view: UsageStatisticsTab, offset: number, range: UsageRecordFilter) {
  return {
    range: filters.dateRange,
    view,
    providerId: filters.provider,
    modelId: filters.model,
    conversationId: filters.conversation,
    status: filters.status === 'all' ? undefined : filters.status,
    source: filters.requestSource === 'all' ? undefined : filters.requestSource,
    estimates: filters.includeEstimates ? 'true' : undefined,
    startAt: range.startAt === undefined ? undefined : String(range.startAt),
    endAt: range.endAt === undefined ? undefined : String(range.endAt),
    offset: offset ? String(offset) : undefined,
  }
}

/** Expo's local param hook also decodes values set through setParams. */
export function encodeUsageRouteSnapshot(snapshot: ReturnType<typeof usageRouteSnapshot>) {
  const encode = (value: string | undefined) => value === undefined ? undefined : encodeURIComponent(value)
  return { ...snapshot, providerId: encode(snapshot.providerId), modelId: encode(snapshot.modelId), conversationId: encode(snapshot.conversationId) }
}

function timestamp(value: string | string[] | undefined): number | undefined {
  const text = routeValue(value)
  if (!text || !/^\d{1,16}$/u.test(text)) return undefined
  const number = Number(text)
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined
}

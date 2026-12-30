import { throwIfAborted } from '@/core'
import type {
  UsageGroupSummary,
  UsageDailyRollup,
  UsageRecord,
  UsageRecordFilter,
  UsageRecordPage,
  UsageRecordPageRequest,
  UsageRequestPage,
  UsageRequestSummary,
  UsageStatisticsService,
  UsageStatisticsSnapshot,
  UsageStatisticsSummary,
  UsageTrendPoint,
  UsagePricingEntry,
  UsageRecordRepository,
} from '../contracts'
import { calculateUsageCost, resolveUsagePricingEntry } from './usagePricing'
import { pageUsageRecords } from './usageRecordPage'
import { deduplicateUsageAttempts, knownUsageTotal, summarizeUsageRecords, usageRouteSwitchAttempts } from './usageSummary'
import { prepareUsageRequestPages, projectUsageConversations, projectUsageRequests } from './usageRequests'

export const DEFAULT_USAGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
const USAGE_REQUEST_BATCH_SIZE = 100
const MAX_RETAINED_USAGE_ROWS = 20_000
const USAGE_DAY_MS = 24 * 60 * 60 * 1000

interface UsageStatisticsProjection {
  rawRecords: readonly UsageRecord[]
  requestPages: ReturnType<typeof prepareUsageRequestPages>
  routeBatchByRequest: ReadonlyMap<string, number>
  matchingSwitches: ReadonlyMap<string, number>
  statistics: Omit<UsageStatisticsSnapshot, 'records' | 'requests'>
}

export function createUsageStatisticsService(
  repository: UsageRecordRepository,
  options: { retentionMs?: number; builtInPricing?: readonly UsagePricingEntry[]; recorded?: (record: UsageRecord) => void } = {},
): UsageStatisticsService {
  const retentionMs = options.retentionMs ?? DEFAULT_USAGE_RETENTION_MS
  const builtInPricing = options.builtInPricing ?? []
  let retained: { key: string; revision: string; projection: UsageStatisticsProjection } | undefined
  async function append(record: UsageRecord): Promise<boolean> {
    const inserted = await repository.append(record)
    if (inserted) options.recorded?.(record)
    return inserted
  }
  return {
    async record(record, pricingPolicy = {}) {
      if (record.costProvenance !== 'unavailable' || record.dataSource === 'legacy-message') {
        return append(record)
      }
      let manualPricing: readonly UsagePricingEntry[]
      try {
        manualPricing = await repository.listPricingEntries()
      } catch {
        // An unreadable manual override could supersede the built-in price.
        return append(record)
      }
      const pricing = resolveUsagePricingEntry(
        [...(pricingPolicy.allowBuiltInPricing === false ? [] : builtInPricing), ...manualPricing],
        record.providerId,
        record.pricingModel ?? record.upstreamModel,
        record.occurredAt,
        record.providerType,
      )
      const cost = calculateUsageCost(record.tokens, pricing)
      return append({
        ...record,
        ...(cost.totalCostNanodollars === undefined ? {} : { totalCostNanodollars: cost.totalCostNanodollars }),
        costProvenance: cost.provenance,
        ...(cost.pricing ? { pricing: cost.pricing } : {}),
      })
    },
    async snapshot(request = {}) {
      const filter = request.filter
      const now = Date.now()
      const dailyTrends = (filter?.endAt ?? now) - (filter?.startAt ?? now - USAGE_DAY_MS) > 2 * USAGE_DAY_MS
      const key = JSON.stringify([filter, dailyTrends])
      const completeSource = hasCompleteUsageRoutes(filter)
      const limit = Math.max(1, Math.min(100, Math.floor(request.limit ?? 50)))
      const offset = Math.max(0, Math.floor(request.offset ?? 0))
      let revision = await repository.readSnapshotRevision?.()
      const cached = retained
      if (cached?.key === key && cached.revision === revision) {
        const projection = cached.projection
        const records = pageUsageRecords(projection.rawRecords, request)
        const page = projection.requestPages.readPage(offset, limit)
        const pageIds = completeSource ? [] : readPageRequestIds(page)
        if (!pageIds.length) return buildUsageStatisticsSnapshot(projection, records, page)
        const complete = projectVisibleUsageRoutes(
          await repository.listAll({ logicalRequestIds: pageIds, includeEstimated: true }), projection.routeBatchByRequest,
        )
        revision = await repository.readSnapshotRevision?.()
        // A write during the page read invalidates the aggregates as well.
        if (cached.revision === revision) return buildUsageStatisticsSnapshot(projection, records, page, complete)
      }
      retained = undefined
      const { projection, records, page, complete, rowCount } = await readUsageStatisticsProjection(
        repository, request, offset, limit, dailyTrends, completeSource,
      )
      if (rowCount <= MAX_RETAINED_USAGE_ROWS && revision !== undefined && revision === await repository.readSnapshotRevision?.()) {
        retained = { key, revision, projection }
      }
      return buildUsageStatisticsSnapshot(projection, records, page, complete)
    },
    async detail(reference, signal) {
      throwIfAborted(signal)
      const result = await repository.findExecution(reference, signal)
      throwIfAborted(signal)
      if (!result.records.length) return undefined
      return {
        reference,
        requests: projectUsageRequests(result.records),
        attempts: deduplicateUsageAttempts(result.records),
        summary: summarizeUsageRecords(result.records),
        truncated: result.truncated,
      }
    },
    runAttempts: (runId, providerId, signal) => repository.findRunAttempts(runId, providerId, signal),
    recentProviders: ids => repository.latestByProvider(ids),
    async listPricingEntries() {
      return [...builtInPricing, ...await repository.listPricingEntries()]
    },
    savePricingEntry: (entry, expectedRevision) => repository.savePricingEntry(entry, expectedRevision),
    deletePricingEntry: (id, expectedRevision) => repository.deletePricingEntry(id, expectedRevision),
    async export(filter, format) {
      const [rawRecords, rollups] = await Promise.all([
        repository.listAll(filter),
        repository.listRollups(filter),
      ])
      const records = deduplicateUsageAttempts(rawRecords)
      const routeSwitchIds = await readUsageRouteSwitchIds(records, hasCompleteUsageRoutes(filter) ? undefined : ids =>
        repository.listAll({ logicalRequestIds: ids, includeEstimated: true }))
      return format === 'json'
        ? JSON.stringify({
            schema: 'islemind.usage-statistics-export.v1',
            records,
            dailyRollups: rollups,
            confirmedRouteSwitchRecordIds: records.filter(record => routeSwitchIds.has(record.id)).map(record => record.id),
          }, null, 2)
        : usageRecordsToCsv(records, rollups, routeSwitchIds)
    },
    // Keep the cutoff UTC day intact; a daily rollup cannot preserve a partial-day window.
    runRetention: (now = Date.now()) => repository.compactBefore(Math.floor((now - retentionMs) / USAGE_DAY_MS) * USAGE_DAY_MS),
    clear: legacyImportMarkerId => repository.clear(legacyImportMarkerId),
  }
}

async function readUsageStatisticsProjection(
  repository: UsageRecordRepository,
  request: UsageRecordPageRequest,
  offset: number,
  limit: number,
  dailyTrends: boolean,
  completeSource: boolean,
) {
  const [rawRecords, rollups] = await Promise.all([repository.listAll(request.filter), repository.listRollups(request.filter)])
  const { startAt, endAt } = request.filter ?? {}
  const partialArchiveDay = rollups.some(({ dayStart }) =>
    (startAt !== undefined && dayStart < startAt) || (endAt !== undefined && dayStart + USAGE_DAY_MS > endAt))
  const recordPage = pageUsageRecords(rawRecords, request)
  const records = deduplicateUsageAttempts(rawRecords)
  const requestPages = prepareUsageRequestPages(records)
  const page = requestPages.readPage(offset, limit)
  const pageIds = new Set(readPageRequestIds(page))
  const routeBatchByRequest = new Map<string, number>()
  const complete: UsageRequestSummary[] | undefined = completeSource ? undefined : []
  let routeBatch = 0
  const [latest, routeSwitchIds] = await Promise.all([
    readLatestUsageRequests(repository, requestPages.logicalRequestIds),
    readUsageRouteSwitchIds(records, complete === undefined ? undefined : async ids => {
      const fullBatch = await repository.listAll({ logicalRequestIds: ids, includeEstimated: true })
      for (const id of ids) routeBatchByRequest.set(id, routeBatch)
      routeBatch += 1
      complete.push(...projectUsageRequests(fullBatch.filter(
        record => record.execution && pageIds.has(record.execution.logicalRequestId),
      )))
      return fullBatch
    }),
  ])
  const matchingSwitches = new Map<string, number>()
  for (const record of records) {
    const id = record.execution?.logicalRequestId
    if (id !== undefined && routeSwitchIds.has(record.id)) matchingSwitches.set(id, (matchingSwitches.get(id) ?? 0) + 1)
  }
  const projection: UsageStatisticsProjection = {
    rawRecords, requestPages, routeBatchByRequest, matchingSwitches,
    statistics: {
      summary: summarizeUsageRecords(records, rollups, routeSwitchIds),
      ...(partialArchiveDay ? { partialArchiveDay } : {}),
      requestOutcomes: {
        requestCount: latest.length,
        successCount: latest.filter(value => value.status === 'success').length,
        failedCount: latest.filter(value => value.status === 'failed').length,
        cancelledCount: latest.filter(value => value.status === 'cancelled').length,
        limitedCount: latest.filter(value => value.status === 'limited').length,
        partialCount: latest.filter(value => value.status === 'partial').length,
      },
      trends: groupUsageTrends(records, rollups, dailyTrends, routeSwitchIds),
      providers: groupUsageRecords(records, rollups, routeSwitchIds, (value) => [value.providerId, value.providerName]),
      models: groupUsageRecords(records, rollups, routeSwitchIds, (value) => [value.upstreamModel, value.upstreamModel]),
      conversations: projectUsageConversations(records, routeSwitchIds),
    },
  }
  return { projection, records: recordPage, page, complete, rowCount: rawRecords.length + rollups.length }
}

function projectVisibleUsageRoutes(
  records: readonly UsageRecord[], routeBatchByRequest: ReadonlyMap<string, number>,
): UsageRequestSummary[] {
  // Restored requests can share attempt identities. Keep the original deduplication batches.
  const batches = new Map<number, UsageRecord[]>()
  for (const record of records) {
    const index = record.execution && routeBatchByRequest.get(record.execution.logicalRequestId)
    if (index === undefined) continue
    const batch = batches.get(index)
    if (batch) batch.push(record)
    else batches.set(index, [record])
  }
  return [...batches.values()].flatMap(projectUsageRequests)
}

function readPageRequestIds(page: UsageRequestPage): string[] {
  return page.requests.flatMap(value => value.reference.kind === 'request' ? [value.reference.id] : [])
}

function buildUsageStatisticsSnapshot(
  projection: UsageStatisticsProjection,
  records: UsageRecordPage,
  page: UsageRequestPage,
  complete?: readonly UsageRequestSummary[],
): UsageStatisticsSnapshot {
  if (complete === undefined) return { ...projection.statistics, records, requests: page }
  const byId = new Map(complete.map(value => [value.reference.id, value]))
  return {
    ...projection.statistics,
    records,
    requests: {
      ...page,
      requests: page.requests.map(value => {
        if (value.reference.kind !== 'request') return value
        const failoverCount = projection.matchingSwitches.get(value.reference.id) ?? 0
        return { ...value, failoverCount, ...byId.get(value.reference.id), summary: { ...value.summary, failoverCount } }
      }),
    },
  }
}

function hasCompleteUsageRoutes(filter: UsageRecordFilter | undefined): boolean {
  // Even the default filter excludes estimates. Any other condition can hide part of a route.
  return filter?.includeEstimated === true && Object.keys(filter).every(key => key === 'includeEstimated')
}

async function readLatestUsageRequests(repository: UsageRecordRepository, requestIds: readonly string[]): Promise<UsageRecord[]> {
  const latest: UsageRecord[] = []
  for (let index = 0; index < requestIds.length; index += USAGE_REQUEST_BATCH_SIZE) {
    latest.push(...await repository.latestByRequest(requestIds.slice(index, index + USAGE_REQUEST_BATCH_SIZE)))
  }
  return latest
}

/** Establish switches on complete routes, then attribute them only to attempts that match the filter. */
async function readUsageRouteSwitchIds(
  records: readonly UsageRecord[],
  readCompleteBatch?: (requestIds: readonly string[]) => Promise<readonly UsageRecord[]>,
): Promise<ReadonlySet<string>> {
  if (!readCompleteBatch) return new Set(usageRouteSwitchAttempts(records).map(value => value.id))
  const matchingIds = new Set(records.map(value => value.id))
  const requestIds = [...new Set(records.flatMap(value => value.execution ? [value.execution.logicalRequestId] : []))]
  const switches = new Set(usageRouteSwitchAttempts(records.filter(value => !value.execution)).map(value => value.id))
  for (let index = 0; index < requestIds.length; index += USAGE_REQUEST_BATCH_SIZE) {
    const batch = await readCompleteBatch(requestIds.slice(index, index + USAGE_REQUEST_BATCH_SIZE))
    for (const record of usageRouteSwitchAttempts(deduplicateUsageAttempts(batch))) {
      if (matchingIds.has(record.id)) switches.add(record.id)
    }
  }
  return switches
}

export { summarizeUsageRecords } from './usageSummary'

function groupUsageRecords(
  records: readonly UsageRecord[],
  rollups: readonly UsageDailyRollup[],
  routeSwitchIds: ReadonlySet<string>,
  keyFor: (value: UsageRecord | UsageDailyRollup) => readonly [string, string],
): UsageGroupSummary[] {
  const grouped = new Map<string, { label: string; records: UsageRecord[]; rollups: UsageDailyRollup[] }>()
  for (const record of records) {
    const [key, label] = keyFor(record)
    const group = grouped.get(key) ?? { label, records: [], rollups: [] }
    group.records.push(record)
    grouped.set(key, group)
  }
  for (const rollup of rollups) {
    const [key, label] = keyFor(rollup)
    const group = grouped.get(key) ?? { label, records: [], rollups: [] }
    group.rollups.push(rollup)
    grouped.set(key, group)
  }
  return [...grouped.entries()]
    .map(([key, group]) => ({ key, label: group.label, ...summarizeUsageRecords(group.records, group.rollups, routeSwitchIds) }))
    .sort((left, right) => right.requestCount - left.requestCount || left.label.localeCompare(right.label))
}

function groupUsageTrends(
  records: readonly UsageRecord[],
  rollups: readonly UsageDailyRollup[],
  daily: boolean,
  routeSwitchIds: ReadonlySet<string>,
): UsageTrendPoint[] {
  const bucketMs = rollups.length || daily ? USAGE_DAY_MS : 60 * 60 * 1000
  const grouped = new Map<number, { records: UsageRecord[]; rollups: UsageDailyRollup[] }>()
  for (const record of records) {
    const bucketStart = Math.floor((record.execution?.requestStartedAt ?? record.occurredAt) / bucketMs) * bucketMs
    const group = grouped.get(bucketStart) ?? { records: [], rollups: [] }
    group.records.push(record)
    grouped.set(bucketStart, group)
  }
  for (const rollup of rollups) {
    const bucketStart = Math.floor(rollup.dayStart / bucketMs) * bucketMs
    const group = grouped.get(bucketStart) ?? { records: [], rollups: [] }
    group.rollups.push(rollup)
    grouped.set(bucketStart, group)
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left - right)
    .map(([bucketStart, group]) => ({ bucketStart, ...summarizeUsageRecords(group.records, group.rollups, routeSwitchIds) }))
}

function usageRecordsToCsv(
  records: readonly UsageRecord[],
  rollups: readonly UsageDailyRollup[],
  routeSwitchIds: ReadonlySet<string>,
): string {
  const headers = [
    'record_type', 'request_count', 'time', 'provider', 'model', 'input_tokens', 'output_tokens', 'cache_creation_tokens',
    'cache_read_tokens', 'reasoning_tokens', 'duration_ms', 'first_token_ms', 'cost_usd',
    'status', 'status_code', 'source', 'data_source', 'original_provider', 'original_model',
    'actual_provider', 'actual_model', 'retry_count', 'failover_count', 'attempt_identity', 'attempt_reason',
    'logical_request_id', 'response_execution_id', 'parent_request_id', 'conversation_id', 'message_id',
    'reported_model', 'reported_model_source', 'cost_provenance', 'pricing_version',
    'total_tokens', 'measurement_source', 'token_samples', 'cost_samples', 'unknown_cost_count',
    'supplier_cost_usd', 'price_table_cost_usd', 'unclassified_cost_usd',
  ]
  const rows = records.map((record) => [
    'attempt',
    1,
    csvTimestamp(record.occurredAt),
    record.providerName,
    record.upstreamModel,
    record.tokens.inputTokens,
    record.tokens.outputTokens,
    record.tokens.cacheCreationInputTokens,
    cacheReadTokens(record),
    record.tokens.reasoningTokens,
    record.durationMs,
    record.firstTokenMs,
    typeof record.totalCostNanodollars === 'number' ? record.totalCostNanodollars / 1_000_000_000 : undefined,
    record.status,
    record.statusCode,
    record.operationSource,
    record.dataSource,
    record.originalProviderId ?? record.providerId,
    record.originalModel ?? record.requestedModel,
    record.actualProviderId ?? record.providerId,
    record.actualModel ?? record.upstreamModel,
    record.retryCount ?? (record.attemptReason === 'retry' || record.attemptReason === 'rectification' ? record.attempt : 0),
    Number(routeSwitchIds.has(record.id)),
    record.attemptIdentity,
    record.attemptReason,
    record.execution?.logicalRequestId,
    record.execution?.responseExecutionId,
    record.execution?.parentRequestId,
    record.conversationId,
    record.execution?.messageId,
    record.reportedExecution?.model,
    record.reportedExecution?.source,
    record.costProvenance,
    record.pricing?.version,
    knownUsageTotal(record.tokens),
    record.measurementSource,
    Number(knownUsageTotal(record.tokens) !== undefined),
    Number(record.totalCostNanodollars !== undefined),
    Number(record.totalCostNanodollars === undefined),
    record.costProvenance === 'supplier-known' && record.totalCostNanodollars !== undefined ? record.totalCostNanodollars / 1_000_000_000 : undefined,
    record.costProvenance === 'price-table-estimate' && record.totalCostNanodollars !== undefined ? record.totalCostNanodollars / 1_000_000_000 : undefined,
    record.costProvenance === 'unavailable' && record.totalCostNanodollars !== undefined ? record.totalCostNanodollars / 1_000_000_000 : undefined,
  ].map(csvCell).join(','))
  const rollupRows = rollups.map((rollup) => [
    'daily_rollup',
    rollup.requestCount,
    csvTimestamp(rollup.dayStart),
    rollup.providerName,
    rollup.upstreamModel,
    rollup.measurements?.tokens.inputTokens,
    rollup.measurements?.tokens.outputTokens,
    rollup.measurements?.tokens.cacheCreationInputTokens,
    rollup.measurements?.tokens.cacheReadInputTokens,
    rollup.measurements?.tokens.reasoningTokens,
    rollup.durationSampleCount ? rollup.durationMsTotal / rollup.durationSampleCount : undefined,
    rollup.firstTokenSampleCount ? rollup.firstTokenMsTotal / rollup.firstTokenSampleCount : undefined,
    rollup.costSampleCount ? rollup.totalCostNanodollars / 1_000_000_000 : undefined,
    rollup.status,
    undefined,
    rollup.operationSource,
    rollup.dataSource,
    undefined,
    undefined,
    rollup.providerId,
    rollup.upstreamModel,
    rollup.retryCount,
    rollup.failoverCount,
    undefined,
    undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    rollup.measurements?.tokens.totalTokens,
    rollup.measurementSource,
    rollup.measurements?.tokenSampleCounts.totalTokens,
    rollup.costSampleCount,
    Math.max(0, rollup.requestCount - rollup.costSampleCount),
    rollup.measurements?.supplierCostNanodollars === undefined ? undefined : rollup.measurements.supplierCostNanodollars / 1_000_000_000,
    rollup.measurements?.estimatedCostNanodollars === undefined ? undefined : rollup.measurements.estimatedCostNanodollars / 1_000_000_000,
    rollup.measurements ? rollup.measurements.unclassifiedCostNanodollars === undefined ? undefined : rollup.measurements.unclassifiedCostNanodollars / 1_000_000_000
      : rollup.costSampleCount ? rollup.totalCostNanodollars / 1_000_000_000 : undefined,
  ].map(csvCell).join(','))
  return [headers.join(','), ...rows, ...rollupRows].join('\n')
}

function cacheReadTokens(record: UsageRecord): number | undefined {
  if (record.tokens.cacheReadInputTokens !== undefined) return record.tokens.cacheReadInputTokens
  if (record.tokens.cachedInputTokens === undefined) return undefined
  return Math.max(
    0,
    record.tokens.cachedInputTokens - (record.tokens.cacheCreationInputTokens ?? 0),
  )
}

function csvTimestamp(value: number): string | number {
  const date = new Date(value)
  // Preserve accepted millisecond metadata even when Date cannot represent it.
  return Number.isFinite(date.getTime()) ? date.toISOString() : value
}

function csvCell(value: unknown): string {
  if (value === undefined || value === null) return ''
  // A spreadsheet must treat provider/model names as text, including formula-like names.
  const raw = String(value)
  const text = typeof value === 'string' && /^[\s]*[=+\-@]/u.test(raw) ? `'${raw}` : raw
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

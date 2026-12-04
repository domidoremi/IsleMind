import type { UsageConversationSummary, UsageRecord, UsageRequestPage, UsageRequestSummary } from '../contracts'
import { compareUsageAttempts } from './usageAttemptOrder'
import { deduplicateUsageAttempts, summarizeUsageRecords } from './usageSummary'

type RequestGroup = { first: UsageRecord; attempts: UsageRecord[] }

/** Group only explicit request identities. Correlation IDs may identify a whole conversation. */
export function projectUsageRequests(input: readonly UsageRecord[]): UsageRequestSummary[] {
  return orderUsageRequestGroups(input).map(group => projectRequest(group.attempts))
}

export function projectUsageRequestPage(
  input: readonly UsageRecord[], offset: number, limit: number,
): { page: UsageRequestPage; logicalRequestIds: string[] } {
  const projection = prepareUsageRequestPages(input)
  return { page: projection.readPage(offset, limit), logicalRequestIds: projection.logicalRequestIds }
}

export function prepareUsageRequestPages(input: readonly UsageRecord[]) {
  const groups = orderUsageRequestGroups(input)
  return {
    logicalRequestIds: groups.flatMap(({ first }) => first.execution ? [first.execution.logicalRequestId] : []),
    readPage(offset: number, limit: number): UsageRequestPage {
      const visible = groups.slice(offset, offset + limit)
      return { requests: visible.map(group => projectRequest(group.attempts)), total: groups.length, hasMore: offset + visible.length < groups.length }
    },
  }
}

function requestId(first: UsageRecord): string {
  return first.execution?.logicalRequestId ?? first.id
}

function requestStartedAt(first: UsageRecord): number {
  return first.execution?.requestStartedAt ?? first.occurredAt
}

function orderUsageRequestGroups(input: readonly UsageRecord[]): RequestGroup[] {
  const grouped = new Map<string, RequestGroup>()
  for (const record of deduplicateUsageAttempts(input)) {
    const key = `${record.execution ? 'request' : 'attempt'}:${requestId(record)}`
    const group = grouped.get(key)
    if (group) {
      group.attempts.push(record)
      if (compareUsageAttempts(record, group.first) < 0) group.first = record
    } else grouped.set(key, { first: record, attempts: [record] })
  }
  return [...grouped.values()].sort(({ first: left }, { first: right }) =>
    requestStartedAt(right) - requestStartedAt(left) || requestId(left).localeCompare(requestId(right)))
}

export function projectUsageConversations(
  records: readonly UsageRecord[], routeSwitchIds?: ReadonlySet<string>,
): UsageConversationSummary[] {
  const grouped = new Map<string, UsageRecord[]>()
  for (const record of records) {
    if (!record.conversationId) continue
    const group = grouped.get(record.conversationId) ?? []
    group.push(record)
    grouped.set(record.conversationId, group)
  }
  return [...grouped.entries()].map(([conversationId, group]) => ({
    conversationId,
    lastOccurredAt: group.reduce((latest, record) => Math.max(latest, record.execution?.requestStartedAt ?? record.occurredAt), 0),
    ...summarizeUsageRecords(group, [], routeSwitchIds),
  })).sort((left, right) => right.lastOccurredAt - left.lastOccurredAt)
}

function projectRequest(group: UsageRecord[]): UsageRequestSummary {
  const attempts = [...group].sort(compareUsageAttempts)
  const first = attempts[0]!
  const last = attempts[attempts.length - 1]!
  const execution = first.execution
  const startedAt = execution?.requestStartedAt
  const completedAt = attempts.reduce((latest, record) => Math.max(latest, record.completedAt), 0)
  const firstVisibleAt = attempts.reduce<number | undefined>((earliest, record) => {
    if (record.firstTokenMs === undefined) return earliest
    const at = record.occurredAt + record.firstTokenMs
    return earliest === undefined ? at : Math.min(earliest, at)
  }, undefined)
  const summary = summarizeUsageRecords(attempts)
  return {
    reference: { kind: execution ? 'request' : 'attempt', id: requestId(first) },
    occurredAt: requestStartedAt(first),
    completedAt,
    ...(first.conversationId ? { conversationId: first.conversationId } : {}),
    ...(execution?.messageId ? { messageId: execution.messageId } : {}),
    ...(execution?.responseExecutionId ? { responseExecutionId: execution.responseExecutionId } : {}),
    ...(execution?.parentRequestId ? { parentRequestId: execution.parentRequestId } : {}),
    originalProviderId: first.originalProviderId ?? first.providerId,
    originalModel: first.originalModel ?? first.requestedModel,
    providerId: last.providerId,
    providerName: last.providerName,
    requestedModel: last.upstreamModel,
    ...(last.reportedExecution ? { reportedExecution: last.reportedExecution } : {}),
    status: last.status,
    operationSource: first.operationSource,
    attemptCount: attempts.length,
    retryCount: attempts.filter(record => record.attemptReason === 'retry' || record.attemptReason === 'rectification').length,
    failoverCount: summary.failoverCount,
    ...(startedAt === undefined ? {} : { durationMs: Math.max(0, completedAt - startedAt) }),
    ...(startedAt === undefined || firstVisibleAt === undefined ? {} : { firstVisibleTextMs: Math.max(0, firstVisibleAt - startedAt) }),
    summary,
  }
}

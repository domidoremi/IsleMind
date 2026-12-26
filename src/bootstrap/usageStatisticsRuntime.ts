import {
  DEFAULT_USAGE_PRICING_ENTRIES,
  LEGACY_CONVERSATION_USAGE_IMPORT,
  USAGE_RECORD_SCHEMA,
  createSqliteUsagePortableSnapshotRepository,
  createSqliteUsageRecordRepository,
  createUsageStatisticsService,
  isBuiltInUsagePricingEndpoint,
  resolveUsageRouteAttribution,
  type UsageAttemptReason,
  type UsageOperationSource,
  type UsagePricingEntry,
  type UsagePortableSnapshotRepository,
  type UsageRecordFilter,
  type UsageRecordPageRequest,
  type UsageRecord,
  type UsageRecordStatus,
  type UsageStatisticsSnapshot,
  type UsageDetailReference,
} from '@/modules/diagnostics'
import { isUsageLinkIdentity, sha256Hex, throwIfAborted, type ReportedProviderExecution, type UsageExecutionReference } from '@/core'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'
import type { MessageUsage } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { getProviderEffectiveBaseUrl } from '@/types/providerBaseUrls'
import { conversationPersistence } from '@/bootstrap/conversationPersistence'
import { responseUsageReceipts } from './responseUsageReceipts'
import { notifyUsageStatisticsInvalidated } from './usageStatisticsInvalidation'

const usageRecordRepository = createSqliteUsageRecordRepository(createExpoSqliteDatabaseProvider())
const durableUsageSnapshots = createSqliteUsagePortableSnapshotRepository(
  createExpoSqliteDatabaseProvider(),
)
export const usageStatisticsService = createUsageStatisticsService(usageRecordRepository, {
  builtInPricing: DEFAULT_USAGE_PRICING_ENTRIES,
  recorded: responseUsageReceipts.record,
})

let recordSequence = 0
let legacyImportPromise: Promise<void> | undefined
let legacyImportGeneration = 0
let legacyImportWrite: Promise<boolean> | undefined
let usageReplacement: Promise<void> | undefined
let lastRetentionAt = 0
const pendingUsageWrites = new Set<Promise<boolean>>()

export const usagePortableSnapshotRepository: UsagePortableSnapshotRepository = {
  load: durableUsageSnapshots.load,
  async replace(snapshot, options) {
    const previous = usageReplacement
    let release!: () => void
    const latest = new Promise<void>(resolve => { release = resolve })
    usageReplacement = latest
    try {
      // Drain only an admitted write. A scan must not hold up a restore, and
      // its result is stale once replacement commits.
      await previous
      await legacyImportWrite?.catch(() => undefined)
      await durableUsageSnapshots.replace(snapshot, options)
      legacyImportGeneration += 1
      legacyImportPromise = undefined
    } finally {
      if (usageReplacement === latest) usageReplacement = undefined
      release()
    }
  },
}

export interface ProviderUsageAttemptInput {
  provider: Pick<AIProvider, 'id' | 'name' | 'type' | 'baseUrl' | 'credentialMode' | 'tokenPlanRegion' | 'wireProtocol'>
  credentialGroupId?: string
  requestedModel?: string
  upstreamModel: string
  pricingModel?: string
  operationSource: UsageOperationSource
  status: UsageRecordStatus
  statusCode?: number
  errorCode?: string
  isStreaming?: boolean
  startedAt: number
  completedAt?: number
  firstTokenAt?: number
  attempt: number
  attemptReason: UsageAttemptReason
  correlationId?: string
  conversationId?: string
  runId?: string
  usage?: MessageUsage
  /** Original route before a retry/fallback; omitted for the ordinary path. */
  originalProviderId?: string
  originalModel?: string
  retryCount?: number
  failoverCount?: number
  attemptIdentity?: string
  execution?: UsageExecutionReference
  reportedExecution?: ReportedProviderExecution
}

export function recordProviderUsageAttempt(input: ProviderUsageAttemptInput): Promise<boolean> {
  const write = persistProviderUsageAttempt(input)
  pendingUsageWrites.add(write)
  void write.finally(() => pendingUsageWrites.delete(write))
  return write
}

async function persistProviderUsageAttempt(input: ProviderUsageAttemptInput): Promise<boolean> {
  const completedAt = input.completedAt ?? Date.now()
  const usage = input.usage
  try {
    const recordId = nextUsageRecordId(input.provider.id, input.startedAt)
    const providerId = bounded(input.provider.id, 120) || 'unknown-provider'
    const upstreamModel = bounded(input.upstreamModel, 240) || 'unknown-model'
    const plan = input.execution?.routingPlan
    const originalProviderId = (plan?.mode === 'group' ? plan.selectedProviderId : plan?.primaryProviderId) ?? input.originalProviderId
    const originalModel = (plan?.mode === 'group' ? plan.selectedModel : plan?.primaryModel) ?? input.originalModel
    const comparableModel = plan?.mode === 'group' ? upstreamModel : input.requestedModel ?? upstreamModel
    const routeChanged = (originalProviderId !== undefined && originalProviderId !== providerId)
      || (originalModel !== undefined && originalModel !== comparableModel)
    const attribution = resolveUsageRouteAttribution({
      actualProviderId: providerId,
      actualModel: upstreamModel,
      originalProviderId,
      originalModel,
      attempt: input.attempt,
      attemptReason: input.attemptReason,
      retryCount: input.retryCount,
      // A fallback attempt can recover on the same provider, model, and key.
      failoverCount: input.failoverCount ?? Number(routeChanged),
      attemptIdentity: input.attemptIdentity ?? recordId,
    })
    return await usageStatisticsService.record({
      schema: USAGE_RECORD_SCHEMA,
      id: recordId,
      occurredAt: input.startedAt,
      completedAt,
      providerId,
      providerType: bounded(input.provider.type, 64),
      providerName: bounded(input.provider.name, 120),
      ...(isUsageLinkIdentity(input.credentialGroupId) ? { credentialGroupId: input.credentialGroupId } : {}),
      requestedModel: bounded(input.requestedModel ?? upstreamModel, 240) || upstreamModel,
      upstreamModel,
      originalProviderId: attribution.originalProviderId,
      originalModel: attribution.originalModel,
      actualProviderId: attribution.actualProviderId,
      actualModel: attribution.actualModel,
      retryCount: attribution.retryCount,
      failoverCount: attribution.failoverCount,
      attemptIdentity: attribution.attemptIdentity,
      ...(input.execution ? { execution: input.execution } : {}),
      ...(input.reportedExecution ? { reportedExecution: input.reportedExecution } : {}),
      ...(input.pricingModel ? { pricingModel: bounded(input.pricingModel, 240) } : {}),
      operationSource: input.operationSource,
      dataSource: usage?.source === 'estimated' ? 'estimated' : 'live-provider',
      measurementSource: usage?.source ?? 'unavailable',
      status: input.status,
      ...(input.statusCode === undefined ? {} : { statusCode: input.statusCode }),
      ...(input.errorCode ? { errorCode: sanitizeErrorCode(input.errorCode) } : {}),
      ...(input.isStreaming === undefined ? {} : { isStreaming: input.isStreaming }),
      durationMs: Math.max(0, completedAt - input.startedAt),
      ...(input.firstTokenAt === undefined ? {} : { firstTokenMs: Math.max(0, input.firstTokenAt - input.startedAt) }),
      attempt: Math.max(0, Math.floor(input.attempt)),
      attemptReason: input.attemptReason,
      ...(input.correlationId ? { correlationId: bounded(input.correlationId, 160) } : {}),
      ...(isUsageLinkIdentity(input.conversationId) ? { conversationId: input.conversationId } : {}),
      ...(input.runId ? { runId: bounded(input.runId, 160) } : {}),
      tokens: usage ? {
        ...(finiteCount(usage.inputTokens) === undefined ? {} : { inputTokens: finiteCount(usage.inputTokens) }),
        ...(finiteCount(usage.outputTokens) === undefined ? {} : { outputTokens: finiteCount(usage.outputTokens) }),
        ...(finiteCount(usage.totalTokens) === undefined ? {} : { totalTokens: finiteCount(usage.totalTokens) }),
        ...(finiteCount(usage.cacheCreationInputTokens) === undefined ? {} : { cacheCreationInputTokens: finiteCount(usage.cacheCreationInputTokens) }),
        ...(finiteCount(usage.cacheReadInputTokens) === undefined ? {} : { cacheReadInputTokens: finiteCount(usage.cacheReadInputTokens) }),
        ...(finiteCount(usage.cachedInputTokens) === undefined ? {} : { cachedInputTokens: finiteCount(usage.cachedInputTokens) }),
        ...(finiteCount(usage.reasoningTokens) === undefined ? {} : { reasoningTokens: finiteCount(usage.reasoningTokens) }),
      } : {},
      costProvenance: 'unavailable',
    }, {
      allowBuiltInPricing: isBuiltInUsagePricingEndpoint(input.provider.type, getProviderEffectiveBaseUrl(input.provider)),
    })
  } catch {
    return false
  }
}

export async function loadUsageStatistics(
  request: UsageRecordPageRequest = {},
): Promise<UsageStatisticsSnapshot> {
  await waitForUsageRecords()
  await runUsageRetentionIfDue()
  return usageStatisticsService.snapshot(request)
}

export function loadUsageConversationTitles(conversationIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  return conversationPersistence.loadConversationTitles(conversationIds)
}

export async function loadUsageExecutionDetail(reference: UsageDetailReference, signal?: AbortSignal) {
  await waitForUsageRecords({ signal })
  throwIfAborted(signal)
  return usageStatisticsService.detail(reference, signal)
}

export async function loadAssistantRunUsageAttempts(runId: string, providerId: string, signal?: AbortSignal) {
  throwIfAborted(signal)
  await waitForUsageRead(Promise.allSettled([...pendingUsageWrites]), signal)
  throwIfAborted(signal)
  return usageStatisticsService.runAttempts(runId, providerId, signal)
}

export async function loadRecentProviderUsage(providerIds: readonly string[]): Promise<readonly UsageRecord[]> {
  await Promise.allSettled([...pendingUsageWrites])
  const records: UsageRecord[] = []
  for (let offset = 0; offset < providerIds.length; offset += 100) {
    records.push(...await usageStatisticsService.recentProviders(providerIds.slice(offset, offset + 100)))
  }
  return records
}

export async function exportUsageStatistics(filter: UsageRecordFilter | undefined, format: 'csv' | 'json'): Promise<string> {
  await waitForUsageRecords()
  return usageStatisticsService.export(filter, format)
}

export const loadUsagePortableSnapshotForExport: UsagePortableSnapshotRepository['load'] = async ({ signal } = {}) => {
  await waitForUsageRecords({ requireLegacyImport: true, signal })
  throwIfAborted(signal)
  return durableUsageSnapshots.load({ signal })
}

/** Abandon the read, not the writes or legacy import it depends on. */
async function waitForUsageRead(ready: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) { await ready; return }
  let abort: (() => void) | undefined
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => {
      try { throwIfAborted(signal) } catch (error) { reject(error) }
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
  try { await Promise.race([ready, cancelled]) }
  finally { if (abort) signal.removeEventListener('abort', abort) }
}

export function listUsagePricingEntries() {
  return usageStatisticsService.listPricingEntries()
}

export function saveUsagePricingEntry(entry: UsagePricingEntry, expectedRevision?: string): Promise<void> {
  return usageStatisticsService.savePricingEntry(entry, expectedRevision)
}

export function deleteUsagePricingEntry(id: string, expectedRevision?: string): Promise<void> {
  return usageStatisticsService.deletePricingEntry(id, expectedRevision)
}

let pendingUsageClear: Promise<void> | undefined

export function clearUsageStatistics(): Promise<void> {
  pendingUsageClear ??= performUsageClear().finally(() => { pendingUsageClear = undefined })
  return pendingUsageClear
}

async function performUsageClear(): Promise<void> {
  await Promise.allSettled([...pendingUsageWrites])
  await usageStatisticsService.clear(LEGACY_CONVERSATION_USAGE_IMPORT)
  legacyImportGeneration += 1
  legacyImportPromise = Promise.resolve()
  responseUsageReceipts.clear()
  notifyUsageStatisticsInvalidated()
}

async function waitForUsageRecords({ requireLegacyImport = false, signal }: {
  requireLegacyImport?: boolean
  signal?: AbortSignal
} = {}): Promise<void> {
  throwIfAborted(signal)
  const legacyImport = ensureLegacyUsageImported()
  // A selective backup may be the only copy of usage from legacy conversations.
  await waitForUsageRead(requireLegacyImport ? legacyImport : legacyImport.catch(() => undefined), signal)
  throwIfAborted(signal)
  await waitForUsageRead(Promise.allSettled([...pendingUsageWrites]), signal)
}

export function ensureLegacyUsageImported(): Promise<void> {
  if (usageReplacement) return usageReplacement.then(ensureLegacyUsageImported)
  if (!legacyImportPromise) {
    const attempt = importLegacyUsage(legacyImportGeneration)
    legacyImportPromise = attempt
    void attempt.catch(() => {
      // A successful clear may already have sealed the import in this process.
      if (legacyImportPromise === attempt) legacyImportPromise = undefined
    })
  }
  return legacyImportPromise
}

async function importLegacyUsage(generation: number): Promise<void> {
  // A completed import or a restored v1 history must not depend on chat readability.
  const completed = await trackLegacyImportWrite(usageRecordRepository.reconcileLegacyImport())
  while (usageReplacement) await usageReplacement
  if (completed || generation !== legacyImportGeneration) return
  const conversations = await conversationPersistence.loadReplacementSnapshot()
  while (usageReplacement) await usageReplacement
  if (generation !== legacyImportGeneration) return
  const records: UsageRecord[] = []
  for (const conversation of conversations) {
    for (const message of conversation.messages ?? []) {
      if (message.role !== 'assistant' || message.usageAccounting === 'provider-attempts'
        || message.usageExecution || (!message.usage && message.durationMs === undefined)) continue
      const completedAt = message.completedAt ?? message.timestamp
      const startedAt = message.startedAt ?? Math.max(message.timestamp, completedAt - (message.durationMs ?? 0))
      const status: UsageRecordStatus = message.status === 'done'
        ? 'success'
        : message.status === 'cancelled'
          ? 'cancelled'
            : message.status === 'error'
              ? 'failed'
              : 'partial'
      const legacyTokens = message.usage ? {
        ...(finiteCount(message.usage.inputTokens) === undefined ? {} : { inputTokens: finiteCount(message.usage.inputTokens) }),
        ...(finiteCount(message.usage.outputTokens) === undefined ? {} : { outputTokens: finiteCount(message.usage.outputTokens) }),
        ...(finiteCount(message.usage.totalTokens) === undefined ? {} : { totalTokens: finiteCount(message.usage.totalTokens) }),
        ...(finiteCount(message.usage.cacheCreationInputTokens) === undefined ? {} : { cacheCreationInputTokens: finiteCount(message.usage.cacheCreationInputTokens) }),
        ...(finiteCount(message.usage.cacheReadInputTokens) === undefined ? {} : { cacheReadInputTokens: finiteCount(message.usage.cacheReadInputTokens) }),
        ...(finiteCount(message.usage.cachedInputTokens) === undefined ? {} : { cachedInputTokens: finiteCount(message.usage.cachedInputTokens) }),
        ...(finiteCount(message.usage.reasoningTokens) === undefined ? {} : { reasoningTokens: finiteCount(message.usage.reasoningTokens) }),
      } : {}
      records.push({
        schema: USAGE_RECORD_SCHEMA,
        id: legacyUsageRecordId(conversation.id, message.id),
        occurredAt: startedAt,
        completedAt,
        providerId: bounded(message.providerId ?? 'unknown', 120),
        providerName: bounded(message.providerId ?? 'unknown', 120),
        requestedModel: bounded(message.model ?? 'unknown', 240),
        upstreamModel: bounded(message.model ?? 'unknown', 240),
        operationSource: 'chat' as const,
        dataSource: 'legacy-message',
        measurementSource: message.usage?.source ?? 'unavailable',
        status,
        ...(message.errorCode ? { errorCode: sanitizeErrorCode(message.errorCode) } : {}),
        durationMs: Math.max(0, completedAt - startedAt),
        attempt: 0,
        attemptReason: 'initial',
        ...(isUsageLinkIdentity(conversation.id) ? { conversationId: conversation.id } : {}),
        tokens: legacyTokens,
        costProvenance: 'unavailable',
      })
    }
  }
  await trackLegacyImportWrite(usageRecordRepository.importOnce(LEGACY_CONVERSATION_USAGE_IMPORT, records))
}

async function trackLegacyImportWrite(write: Promise<boolean>): Promise<boolean> {
  legacyImportWrite = write
  try {
    return await write
  } finally {
    if (legacyImportWrite === write) legacyImportWrite = undefined
  }
}

function legacyUsageRecordId(conversationId: string, messageId: string): string {
  const original = `legacy-message:${conversationId}:${messageId}`
  if (isUsageLinkIdentity(conversationId) && isUsageLinkIdentity(messageId)
    && !conversationId.includes(':') && !messageId.includes(':') && isUsageLinkIdentity(original)) return original
  // Encode the full pair without separator ambiguity or identifier truncation.
  return `legacy-message-v2:${sha256Hex(JSON.stringify([conversationId, messageId]))}`
}

async function runUsageRetentionIfDue(now = Date.now()): Promise<void> {
  if (now - lastRetentionAt < 24 * 60 * 60 * 1000) return
  await usageStatisticsService.runRetention(now)
  lastRetentionAt = now
}

function nextUsageRecordId(providerId: string, startedAt: number): string {
  recordSequence = (recordSequence + 1) % Number.MAX_SAFE_INTEGER
  const nonce = globalThis.crypto?.randomUUID?.()
    ?? `${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
  // Keep the sequence ahead of the nonce so timestamp ties retain local attempt order.
  return `provider-call-v2:${startedAt}:${String(recordSequence).padStart(16, '0')}:${nonce}:${bounded(providerId, 80)}`
}

function finiteCount(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

function bounded(value: string, limit: number): string {
  return value.trim().slice(0, limit)
}

function sanitizeErrorCode(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '_').slice(0, 80) || 'unknown'
}

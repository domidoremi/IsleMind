import { isCredentialLocalHealthFailure, providerHealthKey, type ProviderHealthFailureKind, type ProviderHealthFailureTrigger, type ProviderHealthRecord, type ProviderHealthRouteKey, type ProviderHealthStatus } from './providerHealth'
import type { ProviderCredentialSlot } from './providerCredentialStorage'

export const PROVIDER_HEALTH_STORAGE_KEY = '@islemind/provider-health'
export const PROVIDER_HEALTH_SNAPSHOT_VERSION = 1

export interface ProviderHealthSnapshot {
  version: typeof PROVIDER_HEALTH_SNAPSHOT_VERSION
  updatedAtMs: number
  records: ProviderHealthRecord[]
}

export interface ProviderHealthSnapshotOptions {
  nowMs?: number
  maxAgeMs?: number
  maxRecords?: number
}

export interface ProviderHealthStoragePort {
  getItem(key: string): Promise<string | null | undefined>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

export interface ProviderHealthRepository {
  load(options?: ProviderHealthSnapshotOptions): Promise<ProviderHealthSnapshot>
  save(records: ProviderHealthRecord[], options?: ProviderHealthSnapshotOptions): Promise<ProviderHealthSnapshot>
  merge(updates: ProviderHealthRecord[], options?: ProviderHealthSnapshotOptions): Promise<ProviderHealthSnapshot>
  updateRecord(key: ProviderHealthRouteKey, update: (record: ProviderHealthRecord | undefined) => ProviderHealthRecord | undefined,
    options?: ProviderHealthSnapshotOptions): Promise<void>
  clear(): Promise<void>
  removeByProviderId(providerId: string, options?: ProviderHealthSnapshotOptions): Promise<ProviderHealthSnapshot>
  retireCredentialFailures(changed: readonly ProviderCredentialSlot[]): Promise<void>
}

const DEFAULT_MAX_RECORDS = 500
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const HEALTH_STATUSES = new Set<ProviderHealthStatus>(['unknown', 'healthy', 'degraded', 'cooldown', 'circuit-open'])
const HEALTH_FAILURE_TRIGGERS = new Set<ProviderHealthFailureTrigger>([
  'timeout',
  'network_error',
  'rate_limited',
  'server_error',
  'model_unavailable',
  'overloaded',
  'credential_unhealthy',
  'payload_error',
  'safety_refusal',
  'stream_started',
  'empty_response',
  'unknown',
])
const HEALTH_FAILURE_KINDS = new Set<ProviderHealthFailureKind>([
  'network_error',
  'dns_error',
  'tls_error',
  'connection_timeout',
  'request_timeout',
  'auth_error',
  'invalid_endpoint',
  'model_not_found',
  'rate_limit',
  'client_error',
  'server_error',
  'provider_unavailable',
  'unknown',
])

export function createProviderHealthRepository(storage: ProviderHealthStoragePort): ProviderHealthRepository {
  let writes = Promise.resolve()

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = writes.then(work)
    writes = result.then(() => undefined, () => undefined)
    return result
  }
  async function load(options: ProviderHealthSnapshotOptions = {}): Promise<ProviderHealthSnapshot> {
    const raw = await storage.getItem(PROVIDER_HEALTH_STORAGE_KEY)
    if (!raw) return emptyProviderHealthSnapshot(options.nowMs)
    try {
      return normalizeProviderHealthSnapshot(JSON.parse(raw), options)
    } catch {
      return emptyProviderHealthSnapshot(options.nowMs)
    }
  }

  async function save(
    records: ProviderHealthRecord[],
    options: ProviderHealthSnapshotOptions = {},
  ): Promise<ProviderHealthSnapshot> {
    const snapshot = normalizeProviderHealthSnapshot({
      version: PROVIDER_HEALTH_SNAPSHOT_VERSION,
      updatedAtMs: options.nowMs ?? Date.now(),
      records,
    }, options)
    await storage.setItem(PROVIDER_HEALTH_STORAGE_KEY, JSON.stringify(snapshot))
    return snapshot
  }

  async function merge(
    updates: ProviderHealthRecord[],
    options: ProviderHealthSnapshotOptions = {},
  ): Promise<ProviderHealthSnapshot> {
    const current = await load(options)
    const byKey = new Map(current.records.map((record) => [providerHealthKey(record), record]))
    for (const update of updates) {
      const sanitized = sanitizeProviderHealthRecord(update)
      if (!sanitized) continue
      byKey.set(providerHealthKey(sanitized), sanitized)
    }
    return save(Array.from(byKey.values()), options)
  }

  async function clear(): Promise<void> {
    await storage.removeItem(PROVIDER_HEALTH_STORAGE_KEY)
  }

  async function removeByProviderId(
    providerId: string,
    options: ProviderHealthSnapshotOptions = {},
  ): Promise<ProviderHealthSnapshot> {
    const normalizedProviderId = typeof providerId === 'string' ? providerId.trim() : ''
    if (!normalizedProviderId) {
      return load(options)
    }
    const current = await load({
      ...options,
      maxAgeMs: Number.MAX_SAFE_INTEGER,
    })
    const records = current.records.filter((record) => record.providerId !== normalizedProviderId)
    if (records.length === current.records.length) return current
    return save(records, {
      ...options,
      maxAgeMs: Number.MAX_SAFE_INTEGER,
    })
  }

  return {
    load,
    save: (...args) => enqueue(() => save(...args)),
    merge: (...args) => enqueue(() => merge(...args)),
    updateRecord: (key, update, options) => enqueue(async () => {
      const current = await load(options)
      const byKey = new Map(current.records.map(record => [providerHealthKey(record), record]))
      const next = sanitizeProviderHealthRecord(update(byKey.get(providerHealthKey(key))))
      if (!next) return
      byKey.set(providerHealthKey(next), next)
      await save(Array.from(byKey.values()), options)
    }),
    clear: () => enqueue(clear),
    removeByProviderId: (...args) => enqueue(() => removeByProviderId(...args)),
    retireCredentialFailures: changed => enqueue(async () => {
      const options = { maxAgeMs: Number.MAX_SAFE_INTEGER }
      const { records } = await load(options)
      let dirty = false
      const next = records.map(record => {
        if (!changed.some(slot => record.providerId === slot.providerId && (slot.groupId === undefined
            ? record.credentialSource?.kind === 'primary' : record.credentialGroupId === slot.groupId))) return record
        const resetFailure = isCredentialLocalHealthFailure(record.lastFailureTrigger)
          && (record.status === 'cooldown' || record.status === 'circuit-open' || record.status === 'degraded')
        if (!resetFailure && record.credentialRetryAfterUntilMs === undefined) return record
        dirty = true
        const retired = { ...record, credentialRetryAfterUntilMs: undefined }
        return resetFailure
          ? { ...retired, status: 'unknown' as const, consecutiveFailures: 0, cooldownUntilMs: undefined, circuitOpenUntilMs: undefined }
          : retired
      })
      if (dirty) await save(next, options)
    }),
  }
}

export function normalizeProviderHealthSnapshot(
  value: unknown,
  options: ProviderHealthSnapshotOptions = {},
): ProviderHealthSnapshot {
  const data = value && typeof value === 'object' ? value as Partial<ProviderHealthSnapshot> : {}
  const nowMs = options.nowMs ?? Date.now()
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS
  const minTimestamp = nowMs - maxAgeMs
  const records = Array.isArray(data.records)
    ? data.records
        .map(sanitizeProviderHealthRecord)
        .filter((record): record is ProviderHealthRecord => !!record)
        .filter((record) => (mostRecentTimestamp(record) ?? nowMs) >= minTimestamp)
        // Header-only entries cannot shadow route health after the deadline expires.
        .filter((record) => mostRecentTimestamp(record) !== undefined
          || (!record.connectionRetryAfter && record.credentialRetryAfterUntilMs === undefined)
          || hasActiveRetryAfter(record, nowMs))
        .sort((left, right) => Number(hasActiveRetryAfter(right, nowMs)) - Number(hasActiveRetryAfter(left, nowMs))
          || (mostRecentTimestamp(right) ?? 0) - (mostRecentTimestamp(left) ?? 0))
        .slice(0, maxRecords)
    : []
  return {
    version: PROVIDER_HEALTH_SNAPSHOT_VERSION,
    updatedAtMs: typeof data.updatedAtMs === 'number' && Number.isFinite(data.updatedAtMs) ? data.updatedAtMs : nowMs,
    records,
  }
}

export function sanitizeProviderHealthRecord(value: unknown): ProviderHealthRecord | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Partial<ProviderHealthRecord>
  if (typeof record.providerId !== 'string' || !record.providerId.trim()) return undefined
  const status = HEALTH_STATUSES.has(record.status as ProviderHealthStatus) ? record.status as ProviderHealthStatus : 'unknown'
  const primary = record.credentialSource?.kind === 'primary'
  return {
    providerId: record.providerId.trim(),
    model: stringOrUndefined(record.model),
    ...(record.connectionRetryAfter === true ? { connectionRetryAfter: true as const } : {}),
    ...(primary ? { credentialSource: { kind: 'primary' as const } } : { credentialGroupId: stringOrUndefined(record.credentialGroupId) }),
    region: stringOrUndefined(record.region),
    status,
    successes: nonNegativeInteger(record.successes),
    failures: nonNegativeInteger(record.failures),
    consecutiveFailures: nonNegativeInteger(record.consecutiveFailures),
    lastSuccessAtMs: finiteNumberOrUndefined(record.lastSuccessAtMs),
    lastFailureAtMs: finiteNumberOrUndefined(record.lastFailureAtMs),
    lastFailureTrigger: HEALTH_FAILURE_TRIGGERS.has(record.lastFailureTrigger as ProviderHealthFailureTrigger)
      ? record.lastFailureTrigger as ProviderHealthFailureTrigger
      : undefined,
    lastFailureKind: HEALTH_FAILURE_KINDS.has(record.lastFailureKind as ProviderHealthFailureKind)
      ? record.lastFailureKind as ProviderHealthFailureKind
      : undefined,
    cooldownUntilMs: finiteNumberOrUndefined(record.cooldownUntilMs),
    credentialRetryAfterUntilMs: finiteNumberOrUndefined(record.credentialRetryAfterUntilMs),
    circuitOpenUntilMs: finiteNumberOrUndefined(record.circuitOpenUntilMs),
    averageLatencyMs: finiteNumberOrUndefined(record.averageLatencyMs),
  }
}

function emptyProviderHealthSnapshot(nowMs = Date.now()): ProviderHealthSnapshot {
  return {
    version: PROVIDER_HEALTH_SNAPSHOT_VERSION,
    updatedAtMs: nowMs,
    records: [],
  }
}

function hasActiveRetryAfter(record: ProviderHealthRecord, nowMs: number): boolean {
  const deadline = record.connectionRetryAfter ? record.cooldownUntilMs : record.credentialRetryAfterUntilMs
  return deadline !== undefined && deadline > nowMs
}

function mostRecentTimestamp({ lastSuccessAtMs, lastFailureAtMs }: ProviderHealthRecord): number | undefined {
  if (lastFailureAtMs === undefined) return lastSuccessAtMs
  return Math.max(lastSuccessAtMs ?? lastFailureAtMs, lastFailureAtMs)
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function finiteNumberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
}

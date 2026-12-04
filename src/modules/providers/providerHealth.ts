import type { ProviderCredentialSource } from './providerCredentials'

export type ProviderHealthStatus =
  | 'unknown'
  | 'healthy'
  | 'degraded'
  | 'cooldown'
  | 'circuit-open'

export type ProviderHealthFailureTrigger =
  | 'timeout'
  | 'network_error'
  | 'rate_limited'
  | 'server_error'
  | 'model_unavailable'
  | 'overloaded'
  | 'credential_unhealthy'
  | 'payload_error'
  | 'safety_refusal'
  | 'stream_started'
  | 'empty_response'
  | 'unknown'

export type ProviderHealthFailureKind =
  | 'network_error'
  | 'dns_error'
  | 'tls_error'
  | 'connection_timeout'
  | 'request_timeout'
  | 'auth_error'
  | 'invalid_endpoint'
  | 'model_not_found'
  | 'rate_limit'
  | 'client_error'
  | 'server_error'
  | 'provider_unavailable'
  | 'unknown'

export interface ProviderHealthRouteKey {
  providerId: string
  model?: string
  connectionRetryAfter?: true
  credentialGroupId?: string
  credentialSource?: ProviderCredentialSource
  region?: string
}

export interface ProviderHealthCandidate extends ProviderHealthRouteKey {
  model: string
  healthy?: boolean
  cooldownActive?: boolean
  healthScore?: number
  latencyMs?: number
  lastSuccessAtMs?: number
  lastFailureAtMs?: number
}

export interface ProviderHealthRecord extends ProviderHealthRouteKey {
  status: ProviderHealthStatus
  successes: number
  failures: number
  consecutiveFailures: number
  lastSuccessAtMs?: number
  lastFailureAtMs?: number
  lastFailureTrigger?: ProviderHealthFailureTrigger
  lastFailureKind?: ProviderHealthFailureKind
  cooldownUntilMs?: number
  credentialRetryAfterUntilMs?: number
  circuitOpenUntilMs?: number
  averageLatencyMs?: number
}

export interface ProviderHealthPolicy {
  failureThreshold?: number
  circuitOpenMs?: number
  defaultCooldownMs?: number
  triggerCooldownMs?: Partial<Record<ProviderHealthFailureTrigger, number>>
}

export interface ProviderHealthSuccessInput {
  key: ProviderHealthRouteKey
  nowMs: number
  latencyMs?: number
  attemptStartedAtMs?: number
}

export interface ProviderHealthFailureInput {
  key: ProviderHealthRouteKey
  trigger: ProviderHealthFailureTrigger
  failureKind?: ProviderHealthFailureKind
  nowMs: number
  latencyMs?: number
  retryAfterMs?: number
  explicitCredentialRetryAfter?: boolean
}

const DEFAULT_HEALTH_POLICY: Required<Pick<ProviderHealthPolicy, 'failureThreshold' | 'circuitOpenMs' | 'defaultCooldownMs'>> = {
  failureThreshold: 3,
  circuitOpenMs: 60_000,
  defaultCooldownMs: 15_000,
}

const DEFAULT_TRIGGER_COOLDOWN_MS: Partial<Record<ProviderHealthFailureTrigger, number>> = {
  timeout: 10_000,
  network_error: 10_000,
  rate_limited: 60_000,
  server_error: 20_000,
  model_unavailable: 30_000,
  overloaded: 20_000,
  credential_unhealthy: 120_000,
  empty_response: 30_000,
}

export function providerHealthKey(key: ProviderHealthRouteKey): string {
  if (key.connectionRetryAfter) return JSON.stringify(['connection-retry-after', key.providerId, key.model ?? null])
  // A primary key can carry the runtime-only group label "default".
  if (key.credentialSource?.kind === 'primary') {
    return JSON.stringify(['primary', key.providerId, key.model ?? null, key.region ?? null])
  }
  return [
    key.providerId,
    key.model ?? '*',
    key.credentialGroupId ?? '*',
    key.region ?? '*',
  ].join('|')
}

export function isCredentialLocalHealthFailure(trigger?: ProviderHealthFailureTrigger): boolean {
  return trigger === 'rate_limited' || trigger === 'credential_unhealthy'
}

export function createProviderHealthRecord(key: ProviderHealthRouteKey): ProviderHealthRecord {
  return {
    ...key,
    status: 'unknown',
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
  }
}

export function recordProviderSuccess(record: ProviderHealthRecord | undefined, input: ProviderHealthSuccessInput): ProviderHealthRecord {
  const base = record ?? createProviderHealthRecord(input.key)
  const keepRateLimit = base.lastFailureTrigger === 'rate_limited' && (base.cooldownUntilMs ?? 0) > input.nowMs
    && base.lastFailureAtMs !== undefined && input.attemptStartedAtMs !== undefined
    && input.attemptStartedAtMs <= base.lastFailureAtMs
  return {
    ...base,
    ...input.key,
    status: keepRateLimit ? providerHealthActiveStatus(base, input.nowMs) : 'healthy',
    successes: base.successes + 1,
    consecutiveFailures: keepRateLimit ? base.consecutiveFailures : 0,
    lastSuccessAtMs: input.nowMs,
    cooldownUntilMs: keepRateLimit ? base.cooldownUntilMs : undefined,
    credentialRetryAfterUntilMs: (base.credentialRetryAfterUntilMs ?? 0) > input.nowMs ? base.credentialRetryAfterUntilMs : undefined,
    circuitOpenUntilMs: keepRateLimit ? base.circuitOpenUntilMs : undefined,
    averageLatencyMs: updateAverageLatency(base.averageLatencyMs, input.latencyMs, base.successes),
  }
}

export function recordProviderFailure(
  record: ProviderHealthRecord | undefined,
  input: ProviderHealthFailureInput,
  policy: ProviderHealthPolicy = {},
): ProviderHealthRecord {
  const base = record ?? createProviderHealthRecord(input.key)
  const consecutiveFailures = base.consecutiveFailures + 1
  const cooldownMs = input.retryAfterMs ?? cooldownMsForTrigger(input.trigger, policy)
  const nextCooldownUntilMs = cooldownMs > 0 ? input.nowMs + cooldownMs : undefined
  // Unrelated failures and in-flight successes may update health without lifting an explicit limit.
  const credentialRetryAfterUntilMs = Math.max(base.credentialRetryAfterUntilMs ?? 0,
    input.explicitCredentialRetryAfter ? nextCooldownUntilMs ?? 0 : 0)
  const priorCooldownUntilMs = input.key.connectionRetryAfter
    || (input.trigger === 'rate_limited' && base.lastFailureTrigger === 'rate_limited') ? base.cooldownUntilMs : undefined
  const keepsPriorCooldown = priorCooldownUntilMs !== undefined && priorCooldownUntilMs > input.nowMs
  const cooldownUntilMs = keepsPriorCooldown
    ? Math.max(priorCooldownUntilMs, nextCooldownUntilMs ?? 0)
    : nextCooldownUntilMs
  // An older response can finish reading its body after a newer limit has been saved.
  const keepLatestFailure = keepsPriorCooldown && base.lastFailureAtMs !== undefined && base.lastFailureAtMs > input.nowMs
  const failureThreshold = policy.failureThreshold ?? DEFAULT_HEALTH_POLICY.failureThreshold
  const circuitOpenMs = policy.circuitOpenMs ?? DEFAULT_HEALTH_POLICY.circuitOpenMs
  const circuitOpenUntilMs = consecutiveFailures >= failureThreshold ? input.nowMs + circuitOpenMs : undefined

  return {
    ...base,
    ...input.key,
    status: circuitOpenUntilMs ? 'circuit-open' : cooldownUntilMs ? 'cooldown' : 'degraded',
    failures: base.failures + 1,
    consecutiveFailures,
    lastFailureAtMs: keepLatestFailure ? base.lastFailureAtMs : input.nowMs,
    lastFailureTrigger: keepLatestFailure ? base.lastFailureTrigger : input.trigger,
    lastFailureKind: keepLatestFailure ? base.lastFailureKind : input.failureKind,
    cooldownUntilMs,
    credentialRetryAfterUntilMs: credentialRetryAfterUntilMs > input.nowMs ? credentialRetryAfterUntilMs : undefined,
    circuitOpenUntilMs,
    averageLatencyMs: updateAverageLatency(base.averageLatencyMs, input.latencyMs, base.successes),
  }
}

export function indexProviderHealthRecords(records: ProviderHealthRecord[]): Record<string, ProviderHealthRecord> {
  return records.reduce<Record<string, ProviderHealthRecord>>((index, record) => {
    index[providerHealthKey(record)] = record
    return index
  }, {})
}

export function providerHealthCooldownUntilMs(record: Pick<ProviderHealthRecord, 'cooldownUntilMs' | 'credentialRetryAfterUntilMs'>): number | undefined {
  return Math.max(record.cooldownUntilMs ?? 0, record.credentialRetryAfterUntilMs ?? 0) || undefined
}

export function providerHealthActiveStatus(record: ProviderHealthRecord | undefined, nowMs: number): ProviderHealthStatus {
  if (!record) return 'unknown'
  if (record.circuitOpenUntilMs && record.circuitOpenUntilMs > nowMs) return 'circuit-open'
  if ((providerHealthCooldownUntilMs(record) ?? 0) > nowMs) return 'cooldown'
  if (record.status === 'circuit-open' || record.status === 'cooldown') return 'degraded'
  return record.status
}

export function annotateFailoverCandidatesWithHealth<TCandidate extends ProviderHealthCandidate>(
  candidates: TCandidate[],
  records: Record<string, ProviderHealthRecord>,
  nowMs: number,
): TCandidate[] {
  return candidates.map((candidate) => {
    const record = findProviderHealthRecord(candidate, records, nowMs)
    const status = providerHealthActiveStatus(record, nowMs)
    return {
      ...candidate,
      healthy: status === 'healthy' || status === 'unknown' ? candidate.healthy : false,
      cooldownActive: status === 'cooldown' || status === 'circuit-open' || candidate.cooldownActive === true,
      healthScore: providerHealthScore(record, status),
      latencyMs: candidate.latencyMs ?? record?.averageLatencyMs,
      lastSuccessAtMs: candidate.lastSuccessAtMs ?? record?.lastSuccessAtMs,
      lastFailureAtMs: candidate.lastFailureAtMs ?? record?.lastFailureAtMs,
    }
  })
}

export function findProviderHealthRecord(
  key: ProviderHealthRouteKey,
  records: Record<string, ProviderHealthRecord>,
  nowMs = Date.now(),
): ProviderHealthRecord | undefined {
  const primary = key.credentialSource?.kind === 'primary'
  const groupId = primary ? undefined : key.credentialGroupId
  const shared = records[providerHealthKey({ ...key, connectionRetryAfter: true })]
  if ((shared?.cooldownUntilMs ?? 0) > nowMs) return shared
  const candidates: ProviderHealthRouteKey[] = [
    ...(primary ? [key, { ...key, region: undefined }, { ...key, model: undefined, region: undefined }] : [key]),
    { providerId: key.providerId, model: key.model, credentialGroupId: groupId },
    { providerId: key.providerId, model: key.model, region: key.region },
    { providerId: key.providerId, model: key.model },
    { providerId: key.providerId, credentialGroupId: groupId },
    { providerId: key.providerId },
  ]
  for (const candidate of candidates) {
    const record = records[providerHealthKey(candidate)]
    if (record) return record
  }
  return undefined
}

function cooldownMsForTrigger(trigger: ProviderHealthFailureTrigger, policy: ProviderHealthPolicy): number {
  return policy.triggerCooldownMs?.[trigger]
    ?? DEFAULT_TRIGGER_COOLDOWN_MS[trigger]
    ?? policy.defaultCooldownMs
    ?? DEFAULT_HEALTH_POLICY.defaultCooldownMs
}

function updateAverageLatency(current: number | undefined, next: number | undefined, successCount: number): number | undefined {
  if (typeof next !== 'number') return current
  if (typeof current !== 'number' || successCount <= 0) return next
  return Math.round((current * successCount + next) / (successCount + 1))
}

function providerHealthScore(record: ProviderHealthRecord | undefined, status: ProviderHealthStatus): number {
  if (!record) return 50
  if (status === 'healthy') return Math.max(70, 100 - record.consecutiveFailures * 10)
  if (status === 'unknown') return 50
  if (status === 'degraded') return Math.max(10, 40 - record.consecutiveFailures * 10)
  return 0
}

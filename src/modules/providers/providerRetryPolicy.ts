import { setExecutionTimeout, clearExecutionTimeout } from '@/core/executionTimers'
import type { ProviderCredentialSource } from './providerCredentials'
import type { ProviderCredentialSlot } from './providerCredentialStorage'

export interface ProviderRetryPolicyRequestLike {
  provider: {
    id: string
    apiKeySource?: ProviderCredentialSource
  }
  model: string
  settings?: {
    upstreamRequestTimeoutMs?: number
    upstreamMaxRetries?: number
    upstreamCircuitBreakerEnabled?: boolean
    upstreamCircuitBreakerFailureThreshold?: number
    upstreamCircuitBreakerCooldownMs?: number
  }
}

export interface ProviderCircuitFailureTransition {
  status: 'failure' | 'opened'
  failures: number
  threshold: number
  cooldownMs?: number
}

export class ProviderCircuitOpenError extends Error {
  readonly retryAfterMs: number

  constructor(retryAfterMs: number) {
    super('circuit_breaker_open')
    this.retryAfterMs = retryAfterMs
  }
}

const PROVIDER_CIRCUIT_STATES = new Map<string, { failures: number; lastFailureAtMs: number; openedUntil?: number }>()
const PROVIDER_RETRY_DEADLINES = new Map<string, number>()
const IN_FLIGHT_CREDENTIALS = new Map<string, { attempts: number }>()
// Retiring replaces the endpoint generation. Releasing header tracking does not:
// the response body may still be pending and can publish terminal health later.
const ENDPOINT_RETRY_GENERATIONS = new Map<string, number>()

export function providerCircuitKey(req: ProviderRetryPolicyRequestLike, scope: 'connection' | 'rate_limit' = 'connection'): string {
  if (scope === 'connection') return JSON.stringify(['connection', req.provider.id, req.model])
  // A rate limit on one credential should not open the whole connection.
  const source = req.provider.apiKeySource
  return `${rateLimitPrefix(req.provider.id, source)}${JSON.stringify(req.model)}]`
}

function rateLimitPrefix(providerId: string, source?: ProviderCredentialSource): string {
  return `${JSON.stringify(['rate_limit', providerId, source?.kind ?? 'primary', source?.kind === 'group' ? source.groupId : null]).slice(0, -1)},`
}

export function retireProviderCredentialRateLimits(changed: readonly ProviderCredentialSlot[]): void {
  const prefixes = changed.map(({ providerId, groupId }) => rateLimitPrefix(providerId,
    groupId === undefined ? { kind: 'primary' } : { kind: 'group', groupId }))
  for (const prefix of prefixes) IN_FLIGHT_CREDENTIALS.delete(prefix)
  for (const records of [PROVIDER_CIRCUIT_STATES, PROVIDER_RETRY_DEADLINES]) {
    for (const key of records.keys()) {
      if (prefixes.some(prefix => key.startsWith(prefix))) records.delete(key)
    }
  }
}

/** Endpoint replacement retires both connection and credential state for this ID. */
export function retireProviderEndpointRetryState(providerId: string): void {
  const connection = `${JSON.stringify(['connection', providerId]).slice(0, -1)},`
  const credential = `${JSON.stringify(['rate_limit', providerId]).slice(0, -1)},`
  ENDPOINT_RETRY_GENERATIONS.set(providerId, (ENDPOINT_RETRY_GENERATIONS.get(providerId) ?? 0) + 1)
  for (const records of [IN_FLIGHT_CREDENTIALS, PROVIDER_CIRCUIT_STATES, PROVIDER_RETRY_DEADLINES]) {
    for (const key of records.keys()) {
      if (key.startsWith(connection) || key.startsWith(credential)) records.delete(key)
    }
  }
}

export function captureProviderEndpointRetryGeneration(providerId: string): () => boolean {
  const generation = ENDPOINT_RETRY_GENERATIONS.get(providerId)
  return () => ENDPOINT_RETRY_GENERATIONS.get(providerId) === generation
}

/** Only the endpoint and credential that were on the wire may publish backoff. */
export function trackProviderRetryAfter(req: ProviderRetryPolicyRequestLike) {
  const providerId = req.provider.id
  const endpointIsCurrent = captureProviderEndpointRetryGeneration(providerId)
  const prefix = rateLimitPrefix(providerId, req.provider.apiKeySource)
  const credential = IN_FLIGHT_CREDENTIALS.get(prefix) ?? { attempts: 0 }
  credential.attempts += 1
  IN_FLIGHT_CREDENTIALS.set(prefix, credential)
  return {
    endpointIsCurrent,
    observe(status: 429 | 503, receivedAtMs: number, retryAfterMs: number) {
      if (IN_FLIGHT_CREDENTIALS.get(prefix) !== credential) return
      for (const [key, until] of PROVIDER_RETRY_DEADLINES) {
        if (until <= receivedAtMs) PROVIDER_RETRY_DEADLINES.delete(key)
      }
      const key = providerCircuitKey(req, status === 429 ? 'rate_limit' : 'connection')
      const until = Math.max(PROVIDER_RETRY_DEADLINES.get(key) ?? 0, receivedAtMs + retryAfterMs)
      PROVIDER_RETRY_DEADLINES.set(key, until)
    },
    release() {
      credential.attempts -= 1
      if (!credential.attempts && IN_FLIGHT_CREDENTIALS.get(prefix) === credential) IN_FLIGHT_CREDENTIALS.delete(prefix)
    },
  }
}

export function providerRetryAfterRemainingMs(req: ProviderRetryPolicyRequestLike, nowMs = Date.now()): number {
  const connectionUntil = PROVIDER_RETRY_DEADLINES.get(providerCircuitKey(req)) ?? 0
  const credentialUntil = PROVIDER_RETRY_DEADLINES.get(providerCircuitKey(req, 'rate_limit')) ?? 0
  return Math.max(0, connectionUntil - nowMs, credentialUntil - nowMs)
}

export function resolveProviderRequestTimeoutMs(
  req: ProviderRetryPolicyRequestLike,
  fallbackMs: number,
): number {
  return clampInteger(req.settings?.upstreamRequestTimeoutMs, fallbackMs, 5000, 300000)
}

export function resolveProviderMaxRetries(req: ProviderRetryPolicyRequestLike): number {
  return clampInteger(req.settings?.upstreamMaxRetries, 1, 0, 5)
}

export function assertProviderCircuitClosed(
  req: ProviderRetryPolicyRequestLike,
  key: string,
  nowMs = Date.now(),
): void {
  if (req.settings?.upstreamCircuitBreakerEnabled === false) return
  const state = PROVIDER_CIRCUIT_STATES.get(key)
  if (!state?.openedUntil) return
  if (nowMs >= state.openedUntil) {
    PROVIDER_CIRCUIT_STATES.delete(key)
    return
  }
  throw new ProviderCircuitOpenError(Math.max(0, state.openedUntil - nowMs))
}

export function recordProviderCircuitSuccess(key: string, attemptStartedAtMs?: number): void {
  const state = PROVIDER_CIRCUIT_STATES.get(key)
  if (state && attemptStartedAtMs !== undefined && attemptStartedAtMs <= state.lastFailureAtMs) return
  PROVIDER_CIRCUIT_STATES.delete(key)
}

export function hasProviderCircuitState(key: string): boolean {
  return PROVIDER_CIRCUIT_STATES.has(key)
}

export function recordProviderCircuitFailure(
  req: ProviderRetryPolicyRequestLike,
  key: string,
  nowMs = Date.now(),
): ProviderCircuitFailureTransition | undefined {
  if (req.settings?.upstreamCircuitBreakerEnabled === false) return undefined
  const threshold = clampInteger(req.settings?.upstreamCircuitBreakerFailureThreshold, 3, 1, 20)
  const cooldownMs = clampInteger(req.settings?.upstreamCircuitBreakerCooldownMs, 60000, 1000, 3600000)
  const current = PROVIDER_CIRCUIT_STATES.get(key) ?? { failures: 0 }
  const failures = current.failures + 1
  const opened = failures >= threshold
  PROVIDER_CIRCUIT_STATES.set(key, {
    failures,
    lastFailureAtMs: nowMs,
    ...(opened ? { openedUntil: nowMs + cooldownMs } : {}),
  })
  return {
    status: opened ? 'opened' : 'failure',
    failures,
    threshold,
    ...(opened ? { cooldownMs } : {}),
  }
}

export function providerRetryDelayMs(attempt: number): number {
  return Math.min(2000, 250 * 2 ** attempt)
}

export function throwIfProviderRetryAborted(signal: AbortSignal): void {
  if (signal.aborted) throw providerRetryCancellationReason(signal)
}

export function isProviderRetryCancellation(signal: AbortSignal): boolean {
  return signal.aborted
}

export function createProviderRetryAbortError(error?: unknown): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const abortError = new Error('AbortError')
  abortError.name = 'AbortError'
  return abortError
}

export function delayProviderRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(providerRetryCancellationReason(signal))
  return new Promise((resolve, reject) => {
    const timeout = setExecutionTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, Math.max(0, ms))
    const abort = () => {
      clearExecutionTimeout(timeout)
      signal.removeEventListener('abort', abort)
      reject(providerRetryCancellationReason(signal))
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

function providerRetryCancellationReason(signal: AbortSignal): unknown {
  return signal.reason === undefined ? createProviderRetryAbortError() : signal.reason
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.isFinite(value) ? Math.trunc(value!) : fallback
  return Math.max(min, Math.min(max, parsed))
}

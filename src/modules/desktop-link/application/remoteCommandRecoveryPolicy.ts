import {
  parseDesktopCommandLookupResult,
  parseDesktopCommandOutboxReference,
  type DesktopCommandBridgeStatus,
} from '../contracts'

export type DesktopCommandRecoveryPlan =
  | { kind: 'query-status'; commandId: string; payloadReplay: 'forbidden' }
  | { kind: 'retain-terminal'; commandId: string; status: 'succeeded' | 'failed' | 'cancelled' | 'rejected' }

export type DesktopCommandLookupDecision =
  | { kind: 'ignore-stale-response' }
  | { kind: 'retry-status-query' }
  | { kind: 'require-user-review'; reason: 'bridge-has-no-record' | 'result-unknown' }
  | { kind: 'show-status'; status: Exclude<DesktopCommandBridgeStatus, 'unknown'> }

const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'rejected'])

/** Recovery can look up an existing ID, but cannot recreate or dispatch its payload. */
export function planDesktopCommandRecovery(value: unknown): DesktopCommandRecoveryPlan | undefined {
  const reference = parseDesktopCommandOutboxReference(value)
  if (!reference) return undefined
  if (terminalStatuses.has(reference.status)) {
    return {
      kind: 'retain-terminal',
      commandId: reference.commandId,
      status: reference.status as 'succeeded' | 'failed' | 'cancelled' | 'rejected',
    }
  }
  return { kind: 'query-status', commandId: reference.commandId, payloadReplay: 'forbidden' }
}

/** A missing or stale receipt is never permission to resend an old command. */
export function decideDesktopCommandLookup(
  expectedCommandId: unknown,
  value: unknown,
): DesktopCommandLookupDecision {
  if (!isCommandId(expectedCommandId)) return { kind: 'ignore-stale-response' }
  const result = parseDesktopCommandLookupResult(value)
  if (!result || result.commandId !== expectedCommandId) return { kind: 'ignore-stale-response' }
  if (result.kind === 'unavailable') return { kind: 'retry-status-query' }
  if (result.kind === 'not-found') return { kind: 'require-user-review', reason: 'bridge-has-no-record' }
  if (result.status === 'unknown') return { kind: 'require-user-review', reason: 'result-unknown' }
  return { kind: 'show-status', status: result.status }
}

function isCommandId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

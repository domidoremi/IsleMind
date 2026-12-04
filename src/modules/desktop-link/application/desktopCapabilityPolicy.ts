import {
  parseDesktopDeviceSnapshot,
  parseDesktopOperationIntent,
  type DesktopCapabilityEntry,
  type DesktopCapabilityMode,
  type DesktopRemoteOperation,
} from '../contracts'

const leaseRequiredOperations = new Set<DesktopRemoteOperation>([
  'create-session',
  'resume-session',
  'send-message',
  'steer-turn',
  'interrupt-turn',
  'answer-question',
  'resolve-approval',
  'transfer-attachments',
])

const sessionRequiredOperations = new Set<DesktopRemoteOperation>([
  'resume-session',
  'send-message',
  'steer-turn',
  'interrupt-turn',
  'answer-question',
  'resolve-approval',
  'read-diff',
  'read-artifacts',
])

export type DesktopOperationAdmission =
  | { allowed: true; capability: DesktopRemoteOperation; mode: DesktopCapabilityMode }
  | { allowed: false; reason:
      | 'invalid-snapshot'
      | 'invalid-intent'
      | 'invalid-clock'
      | 'device-revoked'
      | 'device-mismatch'
      | 'capability-revision-changed'
      | 'runtime-epoch-changed'
      | 'intent-expired'
      | 'capability-not-advertised'
      | 'capability-unsupported'
      | 'capability-unverified'
      | 'control-lease-required'
      | 'session-target-required' }

/** Intersects pairing state, exact revisions and the capability snapshot before any command is built. */
export function admitDesktopOperation(
  snapshotValue: unknown,
  intentValue: unknown,
  now: number,
): DesktopOperationAdmission {
  const snapshot = parseDesktopDeviceSnapshot(snapshotValue)
  if (!snapshot) return { allowed: false, reason: 'invalid-snapshot' }
  const intent = parseDesktopOperationIntent(intentValue)
  if (!intent) return { allowed: false, reason: 'invalid-intent' }
  if (!Number.isSafeInteger(now) || now < 0) return { allowed: false, reason: 'invalid-clock' }
  if (snapshot.status !== 'paired') return { allowed: false, reason: 'device-revoked' }
  if (intent.deviceId !== snapshot.deviceId) return { allowed: false, reason: 'device-mismatch' }
  if (intent.capabilityRevision !== snapshot.capabilityRevision) {
    return { allowed: false, reason: 'capability-revision-changed' }
  }
  if (intent.runtimeEpoch !== snapshot.runtimeEpoch) return { allowed: false, reason: 'runtime-epoch-changed' }
  if (intent.expiresAt <= now) return { allowed: false, reason: 'intent-expired' }
  if (leaseRequiredOperations.has(intent.operation) && !intent.controlLeaseId) {
    return { allowed: false, reason: 'control-lease-required' }
  }
  if (sessionRequiredOperations.has(intent.operation) && (!intent.sessionId || !intent.expectedSessionRevision)) {
    return { allowed: false, reason: 'session-target-required' }
  }
  const capability = findCapability(snapshot.capabilities, intent.operation)
  if (!capability) return { allowed: false, reason: 'capability-not-advertised' }
  if (capability.state === 'unsupported') return { allowed: false, reason: 'capability-unsupported' }
  if (capability.state === 'unverified') return { allowed: false, reason: 'capability-unverified' }
  return { allowed: true, capability: intent.operation, mode: capability.mode! }
}

function findCapability(
  capabilities: readonly DesktopCapabilityEntry[],
  operation: DesktopRemoteOperation,
): DesktopCapabilityEntry | undefined {
  return capabilities.find((entry) => entry.capability === operation)
}

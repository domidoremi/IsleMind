import * as v from 'valibot'

export const DESKTOP_LINK_SCHEMA = 'islemind.desktop-link.v1' as const
export const DESKTOP_DEVICE_SNAPSHOT_SCHEMA = 'islemind.desktop-link.device-snapshot.v1' as const
export const DESKTOP_PAIRING_OFFER_SCHEMA = 'islemind.desktop-link.pairing-offer.v1' as const
export const DESKTOP_OPERATION_INTENT_SCHEMA = 'islemind.desktop-link.operation-intent.v1' as const
export const DESKTOP_DRAFT_SCHEMA = 'islemind.desktop-link.draft.v1' as const
export const DESKTOP_COMMAND_OUTBOX_SCHEMA = 'islemind.desktop-link.command-outbox.v1' as const

export const DESKTOP_EVENT_TYPES = [
  'session.snapshot',
  'message.delta',
  'message.completed',
  'activity.updated',
  'approval.requested',
  'approval.resolved',
  'question.requested',
  'changes.updated',
  'turn.completed',
  'command.updated',
] as const

export type DesktopEventType = typeof DESKTOP_EVENT_TYPES[number]
export const DESKTOP_PROTOCOL_PAYLOAD_CHAR_LIMIT = 262_144
export const DESKTOP_DRAFT_MAX_TEXT_LENGTH = 8_000
export const DESKTOP_DRAFT_MAX_RECORDS = 24
export const DESKTOP_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1_000

export const DESKTOP_CAPABILITY_KEYS = [
  'list-sessions',
  'attach-active-session',
  'create-session',
  'resume-session',
  'send-message',
  'steer-turn',
  'interrupt-turn',
  'answer-question',
  'resolve-approval',
  'read-diff',
  'read-artifacts',
  'transfer-attachments',
] as const

export type DesktopCapabilityKey = typeof DESKTOP_CAPABILITY_KEYS[number]
export type DesktopCapabilityState = 'supported' | 'unsupported' | 'unverified'
export type DesktopCapabilityMode = 'native' | 'bridge-managed'

export interface DesktopCapabilityEntry {
  capability: DesktopCapabilityKey
  state: DesktopCapabilityState
  mode?: DesktopCapabilityMode
  reason?: string
}

export interface DesktopDeviceSnapshot {
  schema: typeof DESKTOP_DEVICE_SNAPSHOT_SCHEMA
  deviceId: string
  displayName: string
  platform: 'windows' | 'macos' | 'linux'
  identityFingerprint: string
  status: 'paired' | 'revoked'
  capabilityRevision: string
  runtimeEpoch: string
  capabilities: readonly DesktopCapabilityEntry[]
  observedAt: number
}

export interface DesktopPairingOffer {
  schema: typeof DESKTOP_PAIRING_OFFER_SCHEMA
  pairingId: string
  deviceId: string
  displayName: string
  platform: DesktopDeviceSnapshot['platform']
  identityFingerprint: string
  pairingCode: string
  issuedAt: number
  expiresAt: number
  state: 'pending'
}

export const DESKTOP_REMOTE_OPERATIONS = DESKTOP_CAPABILITY_KEYS
export type DesktopRemoteOperation = DesktopCapabilityKey

export interface DesktopOperationIntent {
  schema: typeof DESKTOP_OPERATION_INTENT_SCHEMA
  operation: DesktopRemoteOperation
  deviceId: string
  capabilityRevision: string
  runtimeEpoch: string
  controlLeaseId?: string
  sessionId?: string
  expectedSessionRevision?: string
  expiresAt: number
}

export type DesktopComposerDraftIntent = 'new-task' | 'steer-turn' | 'next-turn'

/** The remote target identity captured with a draft and copied into outbox. */
export interface DesktopRemoteDraftTarget {
  intent: DesktopComposerDraftIntent
  deviceId: string
  projectId: string
  agentId: string
  sessionId?: string
  expectedTurnId?: string
  previousTurnId?: string
  expectedRuntimeEpoch?: string
  expectedCapabilityRevision?: string
}

export interface DesktopComposerDraft extends DesktopRemoteDraftTarget {
  schema: typeof DESKTOP_DRAFT_SCHEMA
  draftId: string
  revision: number
  text: string
  updatedAt: number
}

export interface DesktopRemoteEventEnvelope {
  schema: typeof DESKTOP_LINK_SCHEMA
  deviceId: string
  sessionId: string
  runtimeEpoch: string
  streamId: string
  seq: number
  type: DesktopEventType
  payload: Readonly<Record<string, unknown>>
}

export interface DesktopRemoteCommandEnvelope {
  schema: typeof DESKTOP_LINK_SCHEMA
  commandId: string
  clientDeviceId: string
  sessionId: string
  runtimeEpoch: string
  capabilityRevision: string
  controlLeaseId: string
  expectedSessionRevision: string
  expiresAt: number
  type: DesktopRemoteOperation
  payload: Readonly<Record<string, unknown>>
}

export interface DesktopRemoteCommandOutboxRecord {
  schema: typeof DESKTOP_COMMAND_OUTBOX_SCHEMA
  commandId: string
  draftId: string
  draftRevision: number
  target: DesktopRemoteDraftTarget
  payload?: Readonly<Record<string, unknown>>
  payloadCleared?: true
  payloadDigest: string
  status: DesktopCommandOutboxStatus
  createdAt: number
  updatedAt: number
}

export const DESKTOP_COMMAND_OUTBOX_STATUSES = [
  'prepared',
  'unknown',
  'accepted',
  'running',
  'awaiting-approval',
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
] as const

export const DESKTOP_COMMAND_BRIDGE_STATUSES = [
  'unknown',
  'accepted',
  'running',
  'awaiting-approval',
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
] as const

export type DesktopCommandOutboxStatus = typeof DESKTOP_COMMAND_OUTBOX_STATUSES[number]
export type DesktopCommandBridgeStatus = typeof DESKTOP_COMMAND_BRIDGE_STATUSES[number]

export interface DesktopCommandOutboxReference {
  commandId: string
  status: DesktopCommandOutboxStatus
}

export type DesktopCommandLookupResult =
  | { kind: 'found'; commandId: string; status: DesktopCommandBridgeStatus }
  | { kind: 'not-found'; commandId: string }
  | { kind: 'unavailable'; commandId: string }

const commandIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.check((value) => value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)),
)

const desktopIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.check((value) => value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)),
)

const revisionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.check((value) => value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)),
)

const displayNameSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(120), v.check((value) => !!value.trim()))
const fingerprintSchema = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/))
const timestampSchema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER))
const pairingCodeSchema = v.pipe(v.string(), v.regex(/^[A-Z0-9]{6,12}$/))
const draftTextSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(DESKTOP_DRAFT_MAX_TEXT_LENGTH),
  v.check((value) => !!value.trim()),
)
const payloadDigestSchema = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/))
const protocolPayloadSchema = v.pipe(
  v.unknown(),
  v.check((value) => value !== null && typeof value === 'object' && !Array.isArray(value)),
  v.record(v.string(), v.unknown()),
  v.check((value) => {
    try {
      return JSON.stringify(value).length <= DESKTOP_PROTOCOL_PAYLOAD_CHAR_LIMIT
    } catch {
      return false
    }
  }),
)

const capabilityEntrySchema = v.pipe(
  v.strictObject({
    capability: v.picklist(DESKTOP_CAPABILITY_KEYS),
    state: v.picklist(['supported', 'unsupported', 'unverified']),
    mode: v.optional(v.picklist(['native', 'bridge-managed'])),
    reason: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(240), v.check((value) => !!value.trim()))),
  }),
  v.check((value) => value.state === 'supported'
    ? value.mode !== undefined && value.reason === undefined
    : value.mode === undefined && value.reason !== undefined),
)

const capabilityListSchema = v.pipe(
  v.array(capabilityEntrySchema),
  v.maxLength(DESKTOP_CAPABILITY_KEYS.length),
  v.check((entries) => new Set(entries.map((entry) => entry.capability)).size === entries.length),
)

const deviceSnapshotSchema = v.strictObject({
  schema: v.literal(DESKTOP_DEVICE_SNAPSHOT_SCHEMA),
  deviceId: desktopIdSchema,
  displayName: displayNameSchema,
  platform: v.picklist(['windows', 'macos', 'linux']),
  identityFingerprint: fingerprintSchema,
  status: v.picklist(['paired', 'revoked']),
  capabilityRevision: revisionSchema,
  runtimeEpoch: revisionSchema,
  capabilities: capabilityListSchema,
  observedAt: timestampSchema,
})

const pairingOfferSchema = v.pipe(
  v.strictObject({
    schema: v.literal(DESKTOP_PAIRING_OFFER_SCHEMA),
    pairingId: desktopIdSchema,
    deviceId: desktopIdSchema,
    displayName: displayNameSchema,
    platform: v.picklist(['windows', 'macos', 'linux']),
    identityFingerprint: fingerprintSchema,
    pairingCode: pairingCodeSchema,
    issuedAt: timestampSchema,
    expiresAt: timestampSchema,
    state: v.literal('pending'),
  }),
  v.check((offer) => offer.expiresAt > offer.issuedAt),
)

const operationIntentSchema = v.strictObject({
  schema: v.literal(DESKTOP_OPERATION_INTENT_SCHEMA),
  operation: v.picklist(DESKTOP_REMOTE_OPERATIONS),
  deviceId: desktopIdSchema,
  capabilityRevision: revisionSchema,
  runtimeEpoch: revisionSchema,
  controlLeaseId: v.optional(desktopIdSchema),
  sessionId: v.optional(desktopIdSchema),
  expectedSessionRevision: v.optional(revisionSchema),
  expiresAt: timestampSchema,
})

const draftTargetSchema = v.pipe(
  v.strictObject({
    intent: v.picklist(['new-task', 'steer-turn', 'next-turn']),
    deviceId: desktopIdSchema,
    projectId: desktopIdSchema,
    agentId: desktopIdSchema,
    sessionId: v.optional(desktopIdSchema),
    expectedTurnId: v.optional(desktopIdSchema),
    previousTurnId: v.optional(desktopIdSchema),
    expectedRuntimeEpoch: v.optional(revisionSchema),
    expectedCapabilityRevision: v.optional(revisionSchema),
  }),
  v.check((target) => {
    if (target.intent === 'steer-turn') {
      return target.sessionId !== undefined && target.expectedTurnId !== undefined
        && target.previousTurnId === undefined
    }
    if (target.intent === 'next-turn') {
      return target.sessionId !== undefined && target.previousTurnId !== undefined
        && target.expectedTurnId === undefined
    }
    return target.sessionId === undefined && target.expectedTurnId === undefined && target.previousTurnId === undefined
  }),
)

const composerDraftSchema = v.strictObject({
  schema: v.literal(DESKTOP_DRAFT_SCHEMA),
  draftId: desktopIdSchema,
  revision: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER)),
  intent: v.picklist(['new-task', 'steer-turn', 'next-turn']),
  deviceId: desktopIdSchema,
  projectId: desktopIdSchema,
  agentId: desktopIdSchema,
  sessionId: v.optional(desktopIdSchema),
  expectedTurnId: v.optional(desktopIdSchema),
  previousTurnId: v.optional(desktopIdSchema),
  expectedRuntimeEpoch: v.optional(revisionSchema),
  expectedCapabilityRevision: v.optional(revisionSchema),
  text: draftTextSchema,
  updatedAt: timestampSchema,
})

const commandOutboxSchema = v.pipe(
  v.strictObject({
    schema: v.literal(DESKTOP_COMMAND_OUTBOX_SCHEMA),
    commandId: commandIdSchema,
    draftId: desktopIdSchema,
    draftRevision: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER)),
    target: draftTargetSchema,
    payload: v.optional(protocolPayloadSchema),
    payloadCleared: v.optional(v.literal(true)),
    payloadDigest: payloadDigestSchema,
    status: v.picklist(DESKTOP_COMMAND_OUTBOX_STATUSES),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  }),
  v.check((record) => (record.payload !== undefined) !== (record.payloadCleared === true)
    && (record.payloadCleared !== true || (record.status !== 'prepared' && record.status !== 'unknown'))),
)

const remoteEventSchema = v.strictObject({
  schema: v.literal(DESKTOP_LINK_SCHEMA),
  deviceId: desktopIdSchema,
  sessionId: desktopIdSchema,
  runtimeEpoch: revisionSchema,
  streamId: desktopIdSchema,
  seq: timestampSchema,
  type: v.picklist(DESKTOP_EVENT_TYPES),
  payload: protocolPayloadSchema,
})

const remoteCommandSchema = v.strictObject({
  schema: v.literal(DESKTOP_LINK_SCHEMA),
  commandId: commandIdSchema,
  clientDeviceId: desktopIdSchema,
  sessionId: desktopIdSchema,
  runtimeEpoch: revisionSchema,
  capabilityRevision: revisionSchema,
  controlLeaseId: desktopIdSchema,
  expectedSessionRevision: revisionSchema,
  expiresAt: timestampSchema,
  type: v.picklist(DESKTOP_REMOTE_OPERATIONS),
  payload: protocolPayloadSchema,
})

const outboxReferenceSchema = v.strictObject({
  commandId: commandIdSchema,
  status: v.picklist(DESKTOP_COMMAND_OUTBOX_STATUSES),
})

const lookupResultSchema = v.pipe(
  v.strictObject({
    kind: v.picklist(['found', 'not-found', 'unavailable']),
    commandId: commandIdSchema,
    status: v.optional(v.picklist(DESKTOP_COMMAND_BRIDGE_STATUSES)),
  }),
  v.check((value) => (value.kind === 'found') === (value.status !== undefined)),
)

/** Parse only the recovery reference. Payloads never enter this policy boundary. */
export function parseDesktopCommandOutboxReference(value: unknown): DesktopCommandOutboxReference | undefined {
  const parsed = v.safeParse(outboxReferenceSchema, value)
  return parsed.success ? parsed.output : undefined
}

/** Structural validation only; authenticate the Bridge connection separately. */
export function parseDesktopCommandLookupResult(value: unknown): DesktopCommandLookupResult | undefined {
  const parsed = v.safeParse(lookupResultSchema, value)
  if (!parsed.success) return undefined
  const { kind, commandId, status } = parsed.output
  if (kind === 'found' && status !== undefined) return { kind, commandId, status }
  if (kind === 'not-found') return { kind, commandId }
  if (kind === 'unavailable') return { kind, commandId }
  return undefined
}

export function parseDesktopDeviceSnapshot(value: unknown): DesktopDeviceSnapshot | undefined {
  const parsed = v.safeParse(deviceSnapshotSchema, value)
  return parsed.success ? parsed.output : undefined
}

export function parseDesktopPairingOffer(value: unknown): DesktopPairingOffer | undefined {
  const parsed = v.safeParse(pairingOfferSchema, value)
  return parsed.success ? parsed.output : undefined
}

export function parseDesktopOperationIntent(value: unknown): DesktopOperationIntent | undefined {
  const parsed = v.safeParse(operationIntentSchema, value)
  return parsed.success ? parsed.output : undefined
}

export function parseDesktopComposerDraft(value: unknown): DesktopComposerDraft | undefined {
  const parsed = v.safeParse(composerDraftSchema, value)
  if (!parsed.success) return undefined
  const target = pickDesktopRemoteDraftTarget(parsed.output)
  if (!v.safeParse(draftTargetSchema, target).success) return undefined
  return parsed.output
}

export function parseDesktopRemoteDraftTarget(value: unknown): DesktopRemoteDraftTarget | undefined {
  const parsed = v.safeParse(draftTargetSchema, value)
  return parsed.success ? parsed.output : undefined
}

export function parseDesktopRemoteCommandOutboxRecord(value: unknown): DesktopRemoteCommandOutboxRecord | undefined {
  const parsed = v.safeParse(commandOutboxSchema, value)
  return parsed.success ? parsed.output : undefined
}

function pickDesktopRemoteDraftTarget(value: {
  intent: DesktopComposerDraftIntent
  deviceId: string
  projectId: string
  agentId: string
  sessionId?: string
  expectedTurnId?: string
  previousTurnId?: string
  expectedRuntimeEpoch?: string
  expectedCapabilityRevision?: string
}): DesktopRemoteDraftTarget {
  return {
    intent: value.intent,
    deviceId: value.deviceId,
    projectId: value.projectId,
    agentId: value.agentId,
    ...(value.sessionId !== undefined ? { sessionId: value.sessionId } : {}),
    ...(value.expectedTurnId !== undefined ? { expectedTurnId: value.expectedTurnId } : {}),
    ...(value.previousTurnId !== undefined ? { previousTurnId: value.previousTurnId } : {}),
    ...(value.expectedRuntimeEpoch !== undefined ? { expectedRuntimeEpoch: value.expectedRuntimeEpoch } : {}),
    ...(value.expectedCapabilityRevision !== undefined ? { expectedCapabilityRevision: value.expectedCapabilityRevision } : {}),
  }
}

export function parseDesktopRemoteEvent(value: unknown): DesktopRemoteEventEnvelope | undefined {
  const parsed = v.safeParse(remoteEventSchema, value)
  return parsed.success ? parsed.output : undefined
}

export function parseDesktopRemoteCommand(value: unknown): DesktopRemoteCommandEnvelope | undefined {
  const parsed = v.safeParse(remoteCommandSchema, value)
  return parsed.success ? parsed.output : undefined
}

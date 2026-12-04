import { sha256Hex } from '@/core'
import {
  DESKTOP_COMMAND_OUTBOX_SCHEMA,
  DESKTOP_DRAFT_MAX_RECORDS,
  DESKTOP_DRAFT_MAX_TEXT_LENGTH,
  DESKTOP_DRAFT_SCHEMA,
  DESKTOP_DRAFT_TTL_MS,
  DESKTOP_PROTOCOL_PAYLOAD_CHAR_LIMIT,
  type DesktopCommandOutboxStatus,
  type DesktopCommandBridgeStatus,
  type DesktopComposerDraft,
  type DesktopRemoteCommandOutboxRecord,
  type DesktopRemoteDraftTarget,
  parseDesktopComposerDraft,
  parseDesktopCommandLookupResult,
  parseDesktopRemoteCommandOutboxRecord,
  parseDesktopRemoteDraftTarget,
} from '../contracts'
import {
  decideDesktopCommandLookup,
  planDesktopCommandRecovery,
  type DesktopCommandLookupDecision,
  type DesktopCommandRecoveryPlan,
} from './remoteCommandRecoveryPolicy'

export const DESKTOP_REMOTE_DRAFT_MAX_TEXT_LENGTH = DESKTOP_DRAFT_MAX_TEXT_LENGTH
export const DESKTOP_REMOTE_DRAFT_MAX_RECORDS = DESKTOP_DRAFT_MAX_RECORDS
export const DESKTOP_REMOTE_DRAFT_TTL_MS = DESKTOP_DRAFT_TTL_MS
export type DesktopCommandReceipt = {
  kind: 'found'
  commandId: string
  status: Exclude<DesktopCommandBridgeStatus, 'unknown'>
}

/** One transaction owner for remote drafts and the command outbox. */
export interface DesktopDraftOutboxPersistencePort {
  loadDraft(draftId: string): Promise<unknown | null>
  loadDrafts(): Promise<unknown>
  /** Persist with revision comparison and enforce TTL/count limits atomically. */
  saveDraft(draft: DesktopComposerDraft, expectedPreviousRevision?: number): Promise<void>
  removeDraft(draftId: string, expectedRevision: number): Promise<DesktopDraftRemovalStoreResult>
  clearDrafts(): Promise<void>
  /** In one transaction, check command ID first, then compare the exact draft revision/target, delete and write outbox. */
  promoteDraftToOutbox(input: DesktopDraftOutboxPromotionInput): Promise<DesktopDraftOutboxStoreResult>
  loadOutbox(commandId: string): Promise<unknown | null>
  /** Atomically validate and apply the status transition against the stored row. */
  updateOutboxStatus(
    commandId: string,
    status: DesktopCommandOutboxStatus,
    updatedAt: number,
  ): Promise<unknown>
  /** Atomically persist the matching receipt status and remove the body; digest tombstones stay. */
  clearOutboxPayload(
    commandId: string,
    receipt: DesktopCommandReceipt,
  ): Promise<unknown>
}

export type DesktopDraftRemovalStoreResult =
  | { kind: 'deleted' }
  | { kind: 'not-found' }
  | { kind: 'revision-mismatch'; actualRevision?: number }

export interface DesktopDraftOutboxPromotionInput {
  commandId: string
  draftId: string
  draftRevision: number
  target: DesktopRemoteDraftTarget
  payload: Readonly<Record<string, unknown>>
  payloadDigest: string
  createdAt: number
}

export type DesktopDraftOutboxStoreResult =
  | { kind: 'committed'; outbox: DesktopRemoteCommandOutboxRecord }
  | { kind: 'replayed'; outbox: DesktopRemoteCommandOutboxRecord }
  | { kind: 'draft-missing' }
  | { kind: 'draft-revision-mismatch'; actualRevision?: number }
  | { kind: 'target-mismatch' }
  | { kind: 'command-id-conflict' }
  | { kind: 'failed-rolled-back' }

export type DesktopDraftSaveResult =
  | { kind: 'saved'; draft: DesktopComposerDraft }
  | { kind: 'invalid-draft' }
  | { kind: 'storage-failed'; editorTextRetained: true }

export type DesktopDraftLoadResult =
  | { kind: 'loaded'; drafts: readonly Extract<DesktopDraftRecoveryProjection, { kind: 'review-required' }>[]; rejectedCount: number }
  | { kind: 'storage-failed' }

export type DesktopDraftRemovalResult = DesktopDraftRemovalStoreResult | { kind: 'storage-failed' }

export type DesktopDraftRecoveryProjection =
  | { kind: 'review-required'; draft: DesktopComposerDraft }
  | { kind: 'invalid-or-expired' }

export type DesktopDraftPromotionResult =
  | { kind: 'committed'; outbox: DesktopRemoteCommandOutboxRecord }
  | { kind: 'replayed'; reference: DesktopOutboxReplayReference }
  | { kind: 'draft-not-found'; draftPreserved: false }
  | { kind: 'draft-revision-mismatch'; actualRevision?: number; draftPreserved: true }
  | { kind: 'command-id-conflict'; draftPreserved: true }
  | { kind: 'target-mismatch'; draftPreserved: true }
  | { kind: 'payload-draft-mismatch'; draftPreserved: true }
  | { kind: 'invalid-input'; draftPreserved: true }
  | { kind: 'storage-failed'; draftPreserved: true }
  | { kind: 'commit-unknown'; commandId: string; payloadDigest: string }

export interface DesktopOutboxReplayReference {
  commandId: string
  payloadDigest: string
  status: DesktopCommandOutboxStatus
}

export type DesktopOutboxTransitionResult =
  | { kind: 'updated'; record: DesktopRemoteCommandOutboxRecord }
  | { kind: 'idempotent'; record: DesktopRemoteCommandOutboxRecord }
  | { kind: 'rejected'; reason: 'invalid-record' | 'invalid-clock' | 'invalid-transition' }

export type DesktopOutboxStatusUpdateResult =
  | { kind: 'updated'; record: DesktopRemoteCommandOutboxRecord }
  | { kind: 'idempotent'; record: DesktopRemoteCommandOutboxRecord }
  | { kind: 'rejected'; reason: 'outbox-not-found' | 'invalid-record' | 'invalid-clock' | 'invalid-transition' }
  | { kind: 'storage-failed' }

export type DesktopOutboxPayloadClearResult =
  | { kind: 'cleared'; record: DesktopRemoteCommandOutboxRecord }
  | { kind: 'idempotent'; record: DesktopRemoteCommandOutboxRecord }
  | { kind: 'rejected'; reason: 'outbox-not-found' | 'invalid-record' | 'receipt-required' }
  | { kind: 'storage-failed' }

const terminalStatuses = new Set<DesktopCommandOutboxStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
])

const allowedOutboxTransitions: Readonly<Record<DesktopCommandOutboxStatus, readonly DesktopCommandOutboxStatus[]>> = {
  prepared: ['unknown', 'accepted', 'running', 'awaiting-approval', 'succeeded', 'failed', 'cancelled', 'rejected'],
  unknown: ['accepted', 'running', 'awaiting-approval', 'succeeded', 'failed', 'cancelled', 'rejected'],
  accepted: ['unknown', 'running', 'awaiting-approval', 'succeeded', 'failed', 'cancelled', 'rejected'],
  running: ['unknown', 'awaiting-approval', 'succeeded', 'failed', 'cancelled', 'rejected'],
  'awaiting-approval': ['unknown', 'running', 'succeeded', 'failed', 'cancelled', 'rejected'],
  succeeded: [],
  failed: [],
  cancelled: [],
  rejected: [],
}

/** Normalize one persisted draft without turning it into a send permission. */
export function normalizeDesktopComposerDraft(value: unknown, now: number): DesktopComposerDraft | undefined {
  if (!isSafeTimestamp(now)) return undefined
  const draft = parseDesktopComposerDraft(value)
  if (!draft) return undefined
  if (now - draft.updatedAt > DESKTOP_DRAFT_TTL_MS) return undefined
  return cloneDraft({ ...draft, updatedAt: Math.min(draft.updatedAt, now) })
}

/** Restored drafts never restore a send-ready or previously confirmed state. */
export function projectDesktopDraftRecovery(value: unknown, now: number): DesktopDraftRecoveryProjection {
  const draft = normalizeDesktopComposerDraft(value, now)
  return draft ? { kind: 'review-required', draft } : { kind: 'invalid-or-expired' }
}

/** Lists bounded drafts for recovery; every returned entry requires fresh review. */
export async function loadDesktopDraftsForRecovery(
  persistence: DesktopDraftOutboxPersistencePort,
  now: number,
): Promise<DesktopDraftLoadResult> {
  if (!isSafeTimestamp(now)) return { kind: 'storage-failed' }
  let raw: unknown
  try {
    raw = await persistence.loadDrafts()
  } catch {
    return { kind: 'storage-failed' }
  }
  if (!Array.isArray(raw)) return { kind: 'loaded', drafts: [], rejectedCount: raw === null ? 0 : 1 }
  const normalized = normalizeDesktopComposerDrafts(raw, now)
  return {
    kind: 'loaded',
    drafts: normalized.map((draft) => ({ kind: 'review-required', draft: cloneDraft(draft) })),
    rejectedCount: Math.max(0, raw.length - normalized.length),
  }
}

/** Normalizes an untrusted draft collection and applies the documented bounds. */
export function normalizeDesktopComposerDrafts(value: unknown, now: number): readonly DesktopComposerDraft[] {
  if (!isSafeTimestamp(now) || !Array.isArray(value)) return []
  const unique = new Map<string, DesktopComposerDraft>()
  for (const item of value) {
    const draft = normalizeDesktopComposerDraft(item, now)
    if (!draft) continue
    const previous = unique.get(draft.draftId)
    if (!previous || draft.revision > previous.revision
      || (draft.revision === previous.revision && draft.updatedAt >= previous.updatedAt)) {
      unique.set(draft.draftId, draft)
    }
  }
  return [...unique.values()]
    .sort((left, right) => right.updatedAt - left.updatedAt || left.draftId.localeCompare(right.draftId))
    .slice(0, DESKTOP_DRAFT_MAX_RECORDS)
    .map(cloneDraft)
}

/** Canonical JSON used for payload equality and idempotency checks. */
export function canonicalizeDesktopRemotePayload(value: unknown): string | undefined {
  try {
    if (!isPlainRecord(value)) return undefined
    const canonical = canonicalJson(value)
    if (canonical === undefined || canonical.length > DESKTOP_PROTOCOL_PAYLOAD_CHAR_LIMIT) return undefined
    return canonical
  } catch {
    return undefined
  }
}

export function createDesktopRemotePayloadDigest(value: unknown): string | undefined {
  const canonical = canonicalizeDesktopRemotePayload(value)
  return canonical === undefined ? undefined : `sha256:${sha256Hex(canonical)}`
}

/** Alias kept explicit for callers that treat the digest as command content identity. */
export const digestDesktopRemotePayload = createDesktopRemotePayloadDigest

export function createDesktopRemoteCommandOutboxRecord(input: {
  commandId: string
  draftId: string
  draftRevision: number
  target: DesktopRemoteDraftTarget
  payload: Readonly<Record<string, unknown>>
  payloadDigest?: string
  createdAt: number
  updatedAt?: number
}): DesktopRemoteCommandOutboxRecord | undefined {
  const target = parseDesktopRemoteDraftTarget(input.target)
  if (!target || !isCommandId(input.commandId) || !isId(input.draftId)
    || !Number.isSafeInteger(input.draftRevision) || input.draftRevision < 1
    || !isSafeTimestamp(input.createdAt)) return undefined
  const canonical = canonicalizeDesktopRemotePayload(input.payload)
  if (canonical === undefined) return undefined
  const payloadDigest = createDesktopRemotePayloadDigest(input.payload)
  if (!payloadDigest || (input.payloadDigest !== undefined && input.payloadDigest !== payloadDigest)) return undefined
  const updatedAt = input.updatedAt ?? input.createdAt
  if (!isSafeTimestamp(updatedAt) || updatedAt < input.createdAt) return undefined
  return {
    schema: DESKTOP_COMMAND_OUTBOX_SCHEMA,
    commandId: input.commandId,
    draftId: input.draftId,
    draftRevision: input.draftRevision,
    target: cloneTarget(target),
    payload: cloneRecord(input.payload),
    payloadDigest,
    status: 'prepared',
    createdAt: input.createdAt,
    updatedAt,
  }
}

/** Verify the persisted payload has not been replaced while its digest stayed the same. */
export function verifyDesktopRemoteCommandOutboxIntegrity(
  value: unknown,
): value is DesktopRemoteCommandOutboxRecord {
  const record = parseDesktopRemoteCommandOutboxRecord(value)
  if (!record) return false
  if (record.payloadCleared === true) return record.payload === undefined
  return record.payload !== undefined && createDesktopRemotePayloadDigest(record.payload) === record.payloadDigest
}

/** Pure state machine for the local outbox; terminal states cannot regress. */
export function transitionDesktopCommandOutbox(
  value: unknown,
  nextStatus: DesktopCommandOutboxStatus,
  now: number,
): DesktopOutboxTransitionResult {
  const record = parseDesktopRemoteCommandOutboxRecord(value)
  if (!record || !verifyDesktopRemoteCommandOutboxIntegrity(record)) return { kind: 'rejected', reason: 'invalid-record' }
  if (!isSafeTimestamp(now)) return { kind: 'rejected', reason: 'invalid-clock' }
  if (!isOutboxStatus(nextStatus)) return { kind: 'rejected', reason: 'invalid-transition' }
  if (record.status === nextStatus) return { kind: 'idempotent', record: cloneOutbox(record) }
  if (terminalStatuses.has(record.status) || !allowedOutboxTransitions[record.status].includes(nextStatus)) {
    return { kind: 'rejected', reason: 'invalid-transition' }
  }
  return {
    kind: 'updated',
    record: cloneOutbox({ ...record, status: nextStatus, updatedAt: Math.max(record.updatedAt, now) }),
  }
}

export async function saveDesktopComposerDraft(
  persistence: DesktopDraftOutboxPersistencePort,
  value: unknown,
  options: { now: number; expectedPreviousRevision?: number },
): Promise<DesktopDraftSaveResult> {
  const draft = normalizeDesktopComposerDraft(value, options.now)
  if (!draft || draft.text.length > DESKTOP_REMOTE_DRAFT_MAX_TEXT_LENGTH) return { kind: 'invalid-draft' }
  const expectedRevision = options.expectedPreviousRevision
  if (expectedRevision !== undefined
    ? (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || draft.revision !== expectedRevision + 1)
    : draft.revision !== 1) return { kind: 'invalid-draft' }
  try {
    await persistence.saveDraft(cloneDraft(draft), options.expectedPreviousRevision)
    return { kind: 'saved', draft: cloneDraft(draft) }
  } catch {
    return { kind: 'storage-failed', editorTextRetained: true }
  }
}

export async function removeDesktopComposerDraft(
  persistence: DesktopDraftOutboxPersistencePort,
  draftId: string,
  expectedRevision: number,
): Promise<DesktopDraftRemovalResult> {
  if (!isId(draftId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    return { kind: 'not-found' }
  }
  try {
    const result: unknown = await persistence.removeDraft(draftId, expectedRevision)
    if (!result || typeof result !== 'object' || Array.isArray(result)) return { kind: 'storage-failed' }
    const candidate = result as Record<string, unknown>
    if (candidate.kind === 'deleted' || candidate.kind === 'not-found') return { kind: candidate.kind }
    if (candidate.kind === 'revision-mismatch'
      && (candidate.actualRevision === undefined
        || (Number.isSafeInteger(candidate.actualRevision) && (candidate.actualRevision as number) > 0))) {
      return {
        kind: 'revision-mismatch',
        ...(candidate.actualRevision !== undefined ? { actualRevision: candidate.actualRevision as number } : {}),
      }
    }
    return { kind: 'storage-failed' }
  } catch {
    return { kind: 'storage-failed' }
  }
}

/** Removes drafts only; outbox IDs and digests remain available for recovery. */
export async function clearDesktopComposerDrafts(
  persistence: DesktopDraftOutboxPersistencePort,
): Promise<'cleared' | 'storage-failed'> {
  try {
    await persistence.clearDrafts()
    return 'cleared'
  } catch {
    return 'storage-failed'
  }
}

/**
 * Performs the application half of draft -> outbox handoff. The port method
 * is the single atomic authority: it must compare the draft revision, check
 * command-id idempotency, write the outbox and remove only that draft revision.
 */
export async function promoteDesktopDraftToOutbox(
  persistence: DesktopDraftOutboxPersistencePort,
  input: {
    commandId: string
    draftId: string
    draftRevision: number
    target: DesktopRemoteDraftTarget
    payload: Readonly<Record<string, unknown>>
    now: number
  },
): Promise<DesktopDraftPromotionResult> {
  if (!isSafeTimestamp(input.now) || !isCommandId(input.commandId) || !isId(input.draftId)
    || !Number.isSafeInteger(input.draftRevision) || input.draftRevision < 1) {
    return { kind: 'invalid-input', draftPreserved: true }
  }
  const payloadDigest = createDesktopRemotePayloadDigest(input.payload)
  const expectedTarget = parseDesktopRemoteDraftTarget(input.target)
  if (!payloadDigest || !expectedTarget) return { kind: 'invalid-input', draftPreserved: true }

  // A committed outbox is authoritative even when the original draft was
  // already removed. Same ID + digest is a replayed handoff, never a new send.
  let existingOutbox: unknown
  try {
    existingOutbox = await persistence.loadOutbox(input.commandId)
  } catch {
    return { kind: 'storage-failed', draftPreserved: true }
  }
  if (existingOutbox !== null && existingOutbox !== undefined) {
    const outbox = parseDesktopRemoteCommandOutboxRecord(existingOutbox)
    if (!outbox || !verifyDesktopRemoteCommandOutboxIntegrity(outbox)) {
      return { kind: 'storage-failed', draftPreserved: true }
    }
    if (outbox.payloadDigest !== payloadDigest || outbox.draftId !== input.draftId
      || outbox.draftRevision !== input.draftRevision
      || canonicalizeDesktopRemotePayload(outbox.target) !== canonicalizeDesktopRemotePayload(expectedTarget)) {
      return { kind: 'command-id-conflict', draftPreserved: true }
    }
    return { kind: 'replayed', reference: replayReference(outbox) }
  }

  let storedDraft: unknown
  try {
    storedDraft = await persistence.loadDraft(input.draftId)
  } catch {
    return { kind: 'storage-failed', draftPreserved: true }
  }
  const draft = normalizeDesktopComposerDraft(storedDraft, input.now)
  if (!draft) return { kind: 'draft-not-found', draftPreserved: false }
  if (draft.draftId !== input.draftId || draft.revision !== input.draftRevision) {
    return { kind: 'draft-revision-mismatch', draftPreserved: true, actualRevision: draft.revision }
  }
  if (canonicalizeDesktopRemotePayload(draftTarget(draft)) !== canonicalizeDesktopRemotePayload(expectedTarget)) {
    return { kind: 'target-mismatch', draftPreserved: true }
  }
  if (input.payload.text !== draft.text) return { kind: 'payload-draft-mismatch', draftPreserved: true }

  const promotion: DesktopDraftOutboxPromotionInput = {
    commandId: input.commandId,
    draftId: draft.draftId,
    draftRevision: draft.revision,
    target: draftTarget(draft),
    payload: cloneRecord(input.payload),
    payloadDigest,
    createdAt: input.now,
  }
  try {
    const result = await persistence.promoteDraftToOutbox(promotion)
    if (result.kind === 'failed-rolled-back') return { kind: 'storage-failed', draftPreserved: true }
    if (result.kind === 'draft-missing') return { kind: 'draft-not-found', draftPreserved: false }
    if (result.kind === 'draft-revision-mismatch') {
      return { kind: 'draft-revision-mismatch', draftPreserved: true, actualRevision: result.actualRevision }
    }
    if (result.kind === 'target-mismatch') return { kind: 'target-mismatch', draftPreserved: true }
    if (result.kind === 'command-id-conflict') return { kind: 'command-id-conflict', draftPreserved: true }
    const outbox = parseDesktopRemoteCommandOutboxRecord(result.outbox)
    if (!outbox || !verifyDesktopRemoteCommandOutboxIntegrity(outbox)
      || outbox.commandId !== input.commandId || outbox.payloadDigest !== payloadDigest
      || outbox.draftId !== draft.draftId || outbox.draftRevision !== draft.revision
      || canonicalizeDesktopRemotePayload(outbox.target) !== canonicalizeDesktopRemotePayload(promotion.target)) {
      return { kind: 'commit-unknown', commandId: input.commandId, payloadDigest }
    }
    return result.kind === 'replayed'
      ? { kind: 'replayed', reference: replayReference(outbox) }
      : { kind: 'committed', outbox: cloneOutbox(outbox) }
  } catch {
    return { kind: 'commit-unknown', commandId: input.commandId, payloadDigest }
  }
}

export async function updateDesktopOutboxStatus(
  persistence: DesktopDraftOutboxPersistencePort,
  commandId: string,
  nextStatus: DesktopCommandOutboxStatus,
  now: number,
): Promise<DesktopOutboxStatusUpdateResult> {
  if (!isCommandId(commandId)) return { kind: 'rejected', reason: 'outbox-not-found' }
  let raw: unknown
  try {
    raw = await persistence.loadOutbox(commandId)
  } catch {
    return { kind: 'storage-failed' }
  }
  if (raw === null || raw === undefined) return { kind: 'rejected', reason: 'outbox-not-found' }
  const transition = transitionDesktopCommandOutbox(raw, nextStatus, now)
  if (transition.kind === 'rejected') return transition
  try {
    const stored = await persistence.updateOutboxStatus(commandId, nextStatus, now)
    const record = parseDesktopRemoteCommandOutboxRecord(stored)
    if (!record || !verifyDesktopRemoteCommandOutboxIntegrity(record)
      || record.commandId !== commandId || record.status !== nextStatus) {
      return { kind: 'storage-failed' }
    }
    return transition.kind === 'idempotent'
      ? { kind: 'idempotent', record: cloneOutbox(record) }
      : { kind: 'updated', record: cloneOutbox(record) }
  } catch {
    return { kind: 'storage-failed' }
  }
}

/** Clear only after a matching, transport-authenticated Bridge receipt; the digest tombstone remains. */
export async function clearDesktopOutboxPayload(
  persistence: DesktopDraftOutboxPersistencePort,
  commandId: string,
  receiptValue: unknown,
): Promise<DesktopOutboxPayloadClearResult> {
  if (!isCommandId(commandId)) return { kind: 'rejected', reason: 'outbox-not-found' }
  let raw: unknown
  try {
    raw = await persistence.loadOutbox(commandId)
  } catch {
    return { kind: 'storage-failed' }
  }
  const outbox = parseDesktopRemoteCommandOutboxRecord(raw)
  if (!outbox) return raw === null || raw === undefined
    ? { kind: 'rejected', reason: 'outbox-not-found' }
    : { kind: 'rejected', reason: 'invalid-record' }
  if (!verifyDesktopRemoteCommandOutboxIntegrity(outbox)) return { kind: 'rejected', reason: 'invalid-record' }
  if (outbox.payloadCleared === true) return { kind: 'idempotent', record: cloneOutbox(outbox) }
  const receipt = parseDesktopCommandLookupReceipt(receiptValue)
  if (!receipt || receipt.commandId !== commandId) return { kind: 'rejected', reason: 'receipt-required' }
  if (outbox.payload === undefined) {
    return { kind: 'rejected', reason: 'receipt-required' }
  }
  try {
    const updated = parseDesktopRemoteCommandOutboxRecord(await persistence.clearOutboxPayload(commandId, receipt))
    if (!updated || !verifyDesktopRemoteCommandOutboxIntegrity(updated)
      || updated.commandId !== commandId || updated.payloadCleared !== true
      || updated.payloadDigest !== outbox.payloadDigest) {
      return { kind: 'storage-failed' }
    }
    return { kind: 'cleared', record: cloneOutbox(updated) }
  } catch {
    return { kind: 'storage-failed' }
  }
}

export async function planDesktopOutboxRecovery(
  persistence: DesktopDraftOutboxPersistencePort,
  commandId: string,
): Promise<DesktopCommandRecoveryPlan | undefined> {
  if (!isCommandId(commandId)) return undefined
  let raw: unknown
  try {
    raw = await persistence.loadOutbox(commandId)
  } catch {
    return undefined
  }
  const outbox = parseDesktopRemoteCommandOutboxRecord(raw)
  return outbox && verifyDesktopRemoteCommandOutboxIntegrity(outbox)
    ? planDesktopCommandRecovery({ commandId: outbox.commandId, status: outbox.status })
    : undefined
}

/** A lookup decision never contains the persisted payload and never dispatches it. */
export async function reconcileDesktopOutboxLookup(
  persistence: DesktopDraftOutboxPersistencePort,
  expectedCommandId: unknown,
  lookupValue: unknown,
  now: number,
): Promise<DesktopCommandLookupDecision | DesktopOutboxStatusUpdateResult> {
  const decision = decideDesktopCommandLookup(expectedCommandId, lookupValue)
  if (decision.kind !== 'show-status') return decision
  if (typeof expectedCommandId !== 'string') return { kind: 'rejected', reason: 'outbox-not-found' }
  return updateDesktopOutboxStatus(persistence, expectedCommandId, decision.status, now)
}

function parseDesktopCommandLookupReceipt(value: unknown): DesktopCommandReceipt | undefined {
  const receipt = parseDesktopCommandLookupResult(value)
  if (receipt?.kind !== 'found' || receipt.status === 'unknown') return undefined
  return {
    kind: 'found',
    commandId: receipt.commandId,
    status: receipt.status as Exclude<DesktopCommandBridgeStatus, 'unknown'>,
  }
}

export function cloneDesktopComposerDraft(draft: DesktopComposerDraft): DesktopComposerDraft {
  return cloneDraft(draft)
}

export function cloneDesktopRemoteCommandOutboxRecord(record: DesktopRemoteCommandOutboxRecord): DesktopRemoteCommandOutboxRecord {
  return cloneOutbox(record)
}

function draftTarget(draft: DesktopComposerDraft): DesktopRemoteDraftTarget {
  return {
    intent: draft.intent,
    deviceId: draft.deviceId,
    projectId: draft.projectId,
    agentId: draft.agentId,
    ...(draft.sessionId !== undefined ? { sessionId: draft.sessionId } : {}),
    ...(draft.expectedTurnId !== undefined ? { expectedTurnId: draft.expectedTurnId } : {}),
    ...(draft.previousTurnId !== undefined ? { previousTurnId: draft.previousTurnId } : {}),
    ...(draft.expectedRuntimeEpoch !== undefined ? { expectedRuntimeEpoch: draft.expectedRuntimeEpoch } : {}),
    ...(draft.expectedCapabilityRevision !== undefined ? { expectedCapabilityRevision: draft.expectedCapabilityRevision } : {}),
  }
}

function cloneDraft(draft: DesktopComposerDraft): DesktopComposerDraft {
  return { ...draft }
}

function cloneTarget(target: DesktopRemoteDraftTarget): DesktopRemoteDraftTarget {
  return { ...target }
}

function cloneOutbox(record: DesktopRemoteCommandOutboxRecord): DesktopRemoteCommandOutboxRecord {
  return {
    ...record,
    target: cloneTarget(record.target),
    ...(record.payload !== undefined ? { payload: cloneRecord(record.payload) } : {}),
  }
}

function replayReference(record: DesktopRemoteCommandOutboxRecord): DesktopOutboxReplayReference {
  return { commandId: record.commandId, payloadDigest: record.payloadDigest, status: record.status }
}

function cloneRecord(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const canonical = canonicalizeDesktopRemotePayload(value)
  if (canonical === undefined) throw new TypeError('invalid_remote_payload')
  return JSON.parse(canonical) as Readonly<Record<string, unknown>>
}

function canonicalJson(value: unknown): string | undefined {
  if (value === null) return 'null'
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined
  if (Array.isArray(value)) {
    const items: string[] = []
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) return undefined
      const item = canonicalJson(value[index])
      if (item === undefined) return undefined
      items.push(item)
    }
    return `[${items.join(',')}]`
  }
  if (!isPlainRecord(value)) return undefined
  const entries: string[] = []
  for (const key of Object.keys(value).sort()) {
    const item = canonicalJson(value[key])
    if (item === undefined) return undefined
    entries.push(`${JSON.stringify(key)}:${item}`)
  }
  return `{${entries.join(',')}}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value.trim() === value && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

function isCommandId(value: unknown): value is string {
  return isId(value)
}

function isOutboxStatus(value: unknown): value is DesktopCommandOutboxStatus {
  return value === 'prepared' || value === 'unknown' || value === 'accepted' || value === 'running'
    || value === 'awaiting-approval' || value === 'succeeded' || value === 'failed'
    || value === 'cancelled' || value === 'rejected'
}

import { decideDesktopPairingAcceptance, isDesktopPairingOfferActive } from './desktopPairingPolicy'
import { admitDesktopOperation } from './desktopCapabilityPolicy'
import {
  DESKTOP_DEVICE_SNAPSHOT_SCHEMA,
  DESKTOP_LINK_SCHEMA,
  DESKTOP_OPERATION_INTENT_SCHEMA,
  DESKTOP_PAIRING_OFFER_SCHEMA,
  parseDesktopRemoteCommand,
  parseDesktopRemoteEvent,
} from '../contracts'

const fingerprint = `sha256:${'a'.repeat(64)}`
const offer = {
  schema: DESKTOP_PAIRING_OFFER_SCHEMA,
  pairingId: 'pair-1', deviceId: 'device-1', displayName: 'Office PC', platform: 'windows',
  identityFingerprint: fingerprint, pairingCode: 'A1B2C3', issuedAt: 100, expiresAt: 1_000, state: 'pending',
} as const

const snapshot = {
  schema: DESKTOP_DEVICE_SNAPSHOT_SCHEMA,
  deviceId: 'device-1', displayName: 'Office PC', platform: 'windows', identityFingerprint: fingerprint,
  status: 'paired', capabilityRevision: 'cap-2', runtimeEpoch: 'epoch-4', observedAt: 500,
  capabilities: [
    { capability: 'list-sessions', state: 'supported', mode: 'native' },
    { capability: 'send-message', state: 'supported', mode: 'bridge-managed' },
    { capability: 'read-diff', state: 'unverified', reason: 'runtime version not checked' },
    { capability: 'resolve-approval', state: 'unsupported', reason: 'upstream callback unavailable' },
  ],
} as const

const intent = {
  schema: DESKTOP_OPERATION_INTENT_SCHEMA,
  operation: 'send-message', deviceId: 'device-1', capabilityRevision: 'cap-2', runtimeEpoch: 'epoch-4',
  controlLeaseId: 'lease-1', sessionId: 'session-1', expectedSessionRevision: 'session-rev-2', expiresAt: 700,
} as const

it('accepts a pending pairing only after exact code and fingerprint confirmation', () => {
  expect(isDesktopPairingOfferActive(offer, 500)).toBe(true)
  expect(decideDesktopPairingAcceptance(offer, {
    pairingCode: 'A1B2C3', confirmedIdentityFingerprint: fingerprint, now: 500,
  })).toEqual({ kind: 'accepted', pairingId: 'pair-1', deviceId: 'device-1' })
  expect(decideDesktopPairingAcceptance(offer, {
    pairingCode: 'a1b2c3', confirmedIdentityFingerprint: fingerprint, now: 500,
  })).toEqual({ kind: 'rejected', reason: 'code-mismatch' })
  expect(decideDesktopPairingAcceptance(offer, {
    pairingCode: 'A1B2C3', confirmedIdentityFingerprint: `sha256:${'b'.repeat(64)}`, now: 500,
  })).toEqual({ kind: 'rejected', reason: 'fingerprint-mismatch' })
  expect(decideDesktopPairingAcceptance(offer, {
    pairingCode: 'A1B2C3', confirmedIdentityFingerprint: fingerprint, now: 1_000,
  })).toEqual({ kind: 'rejected', reason: 'expired' })
  expect(decideDesktopPairingAcceptance(offer, {
    pairingCode: 'A1B2C3', confirmedIdentityFingerprint: fingerprint, now: 99,
  })).toEqual({ kind: 'rejected', reason: 'invalid-offer' })
})

it('rejects malformed pairing offers and never treats structural data as cryptographic proof', () => {
  expect(isDesktopPairingOfferActive({ ...offer, identityFingerprint: 'not-a-key' }, 500)).toBe(false)
  expect(decideDesktopPairingAcceptance({ ...offer, expiresAt: 99 }, {
    pairingCode: 'A1B2C3', confirmedIdentityFingerprint: fingerprint, now: 100,
  })).toEqual({ kind: 'rejected', reason: 'invalid-offer' })
  expect(decideDesktopPairingAcceptance(offer, null)).toEqual({ kind: 'rejected', reason: 'invalid-offer' })
})

it('admits an operation only when paired, current and capability-supported', () => {
  expect(admitDesktopOperation(snapshot, intent, 600)).toEqual({
    allowed: true, capability: 'send-message', mode: 'bridge-managed',
  })
})

it.each([
  ['revoked', { ...snapshot, status: 'revoked' }, 'device-revoked'],
  ['wrong device', { ...snapshot }, 'device-mismatch'],
  ['capability revision changed', { ...snapshot }, 'capability-revision-changed'],
  ['runtime epoch changed', { ...snapshot }, 'runtime-epoch-changed'],
] as const)('blocks %s before dispatch', (_label, source, reason) => {
  const changedIntent = _label === 'wrong device' ? { ...intent, deviceId: 'device-2' }
    : _label === 'capability revision changed' ? { ...intent, capabilityRevision: 'cap-3' }
      : _label === 'runtime epoch changed' ? { ...intent, runtimeEpoch: 'epoch-5' } : intent
  expect(admitDesktopOperation(source, changedIntent, 600)).toEqual({ allowed: false, reason })
})

it('blocks expired, unverified, unsupported and missing-lease operations', () => {
  expect(admitDesktopOperation(snapshot, { ...intent, expiresAt: 600 }, 600)).toEqual({ allowed: false, reason: 'intent-expired' })
  expect(admitDesktopOperation(snapshot, { ...intent, operation: 'read-diff', controlLeaseId: undefined, sessionId: 's', expectedSessionRevision: 'r' }, 600))
    .toEqual({ allowed: false, reason: 'capability-unverified' })
  expect(admitDesktopOperation(snapshot, { ...intent, operation: 'resolve-approval' }, 600))
    .toEqual({ allowed: false, reason: 'capability-unsupported' })
  expect(admitDesktopOperation(snapshot, { ...intent, controlLeaseId: undefined }, 600))
    .toEqual({ allowed: false, reason: 'control-lease-required' })
})

it('requires exact session targeting for operations that affect a live session', () => {
  expect(admitDesktopOperation(snapshot, { ...intent, sessionId: undefined }, 600))
    .toEqual({ allowed: false, reason: 'session-target-required' })
  expect(admitDesktopOperation(snapshot, { ...intent, operation: 'list-sessions', controlLeaseId: undefined, sessionId: undefined, expectedSessionRevision: undefined }, 600))
    .toEqual({ allowed: true, capability: 'list-sessions', mode: 'native' })
})

it('parses strict event and command envelopes without interpreting their payloads', () => {
  expect(parseDesktopRemoteEvent({
    schema: DESKTOP_LINK_SCHEMA, deviceId: 'device-1', sessionId: 'session-1', runtimeEpoch: 'epoch-4',
    streamId: 'stream-1', seq: 4, type: 'message.delta', payload: { itemId: 'item-1', delta: 'hello' },
  })).toMatchObject({ type: 'message.delta', seq: 4 })
  expect(parseDesktopRemoteCommand({
    schema: DESKTOP_LINK_SCHEMA, commandId: 'cmd-1', clientDeviceId: 'device-1', sessionId: 'session-1',
    runtimeEpoch: 'epoch-4', capabilityRevision: 'cap-2', controlLeaseId: 'lease-1',
    expectedSessionRevision: 'session-rev-2', expiresAt: 700, type: 'send-message', payload: { text: 'hello' },
  })).toMatchObject({ type: 'send-message', commandId: 'cmd-1' })
  expect(parseDesktopRemoteEvent({
    schema: DESKTOP_LINK_SCHEMA, deviceId: 'device-1', sessionId: 'session-1', runtimeEpoch: 'epoch-4',
    streamId: 'stream-1', seq: 4, type: 'message.delta', payload: {}, extra: true,
  })).toBeUndefined()
  expect(parseDesktopRemoteCommand({
    schema: DESKTOP_LINK_SCHEMA, commandId: 'cmd-1', clientDeviceId: 'device-1', sessionId: 'session-1',
    runtimeEpoch: 'epoch-4', capabilityRevision: 'cap-2', controlLeaseId: 'lease-1',
    expectedSessionRevision: 'session-rev-2', expiresAt: 700, type: 'send-message', payload: [],
  })).toBeUndefined()
})

it('bounds protocol payloads before an adapter can consume them', () => {
  expect(parseDesktopRemoteEvent({
    schema: DESKTOP_LINK_SCHEMA, deviceId: 'device-1', sessionId: 'session-1', runtimeEpoch: 'epoch-4',
    streamId: 'stream-1', seq: 4, type: 'message.delta', payload: { text: 'x'.repeat(262_145) },
  })).toBeUndefined()
})

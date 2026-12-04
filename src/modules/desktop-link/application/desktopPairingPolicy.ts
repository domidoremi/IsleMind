import {
  parseDesktopPairingOffer,
  type DesktopPairingOffer,
} from '../contracts'

export type DesktopPairingDecision =
  | { kind: 'accepted'; pairingId: string; deviceId: string }
  | { kind: 'rejected'; reason: 'invalid-offer' | 'expired' | 'code-mismatch' | 'fingerprint-mismatch' }

export interface DesktopPairingAcceptanceInput {
  pairingCode: string
  confirmedIdentityFingerprint: string
  now: number
}

/** Pairing acceptance is a user confirmation policy; cryptographic proof remains platform-owned. */
export function decideDesktopPairingAcceptance(
  offerValue: unknown,
  inputValue: unknown,
): DesktopPairingDecision {
  const offer = parseDesktopPairingOffer(offerValue)
  if (!offer) return { kind: 'rejected', reason: 'invalid-offer' }
  const input = parseAcceptanceInput(inputValue)
  if (!input) {
    return { kind: 'rejected', reason: 'invalid-offer' }
  }
  if (input.now < offer.issuedAt) return { kind: 'rejected', reason: 'invalid-offer' }
  if (input.now >= offer.expiresAt) return { kind: 'rejected', reason: 'expired' }
  if (input.pairingCode !== offer.pairingCode) return { kind: 'rejected', reason: 'code-mismatch' }
  if (input.confirmedIdentityFingerprint !== offer.identityFingerprint) {
    return { kind: 'rejected', reason: 'fingerprint-mismatch' }
  }
  return { kind: 'accepted', pairingId: offer.pairingId, deviceId: offer.deviceId }
}

function parseAcceptanceInput(value: unknown): DesktopPairingAcceptanceInput | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.pairingCode !== 'string' || typeof record.confirmedIdentityFingerprint !== 'string'
    || typeof record.now !== 'number' || !Number.isSafeInteger(record.now) || record.now < 0) return undefined
  return {
    pairingCode: record.pairingCode,
    confirmedIdentityFingerprint: record.confirmedIdentityFingerprint,
    now: record.now,
  }
}

export function isDesktopPairingOfferActive(offerValue: unknown, now: number): offerValue is DesktopPairingOffer {
  const offer = parseDesktopPairingOffer(offerValue)
  return !!offer && Number.isSafeInteger(now) && now >= offer.issuedAt && now < offer.expiresAt
}

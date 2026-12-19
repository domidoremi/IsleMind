import {
  beginPortableImportParticipant,
  completePortableImportParticipant,
  completePortableImportRestoreParticipant,
  createPortableImportRecoveryEnvelope,
  markPortableImportCommitted,
  markPortableImportParticipantPrepared,
  markPortableImportPrepared,
  markPortableImportRestoredWithoutEffects,
  parsePortableImportRecoveryEnvelope,
  requirePortableImportRollback,
  type PortableImportRecoveryEnvelopeV1,
} from './portableImportRecovery'

const digest = `sha256:${'a'.repeat(64)}`

function createEnvelope(): PortableImportRecoveryEnvelopeV1 {
  return createPortableImportRecoveryEnvelope({
    operationId: 'import-clock-change',
    sourceDigest: digest,
    participants: ['settings', 'knowledge'],
    now: 1_000,
  })
}

function prepareEnvelope(): PortableImportRecoveryEnvelopeV1 {
  let envelope = createEnvelope()
  for (const participant of envelope.participants) {
    envelope = markPortableImportParticipantPrepared(envelope, participant, digest, 1_100)
  }
  return markPortableImportPrepared(envelope, 1_100)
}

function persistAndReload(
  envelope: PortableImportRecoveryEnvelopeV1,
): PortableImportRecoveryEnvelopeV1 {
  const parsed = parsePortableImportRecoveryEnvelope(JSON.parse(JSON.stringify(envelope)))
  if (!parsed.ok) throw new Error(parsed.error.message)
  return parsed.value
}

describe('portable import recovery clock changes', () => {
  it.each([900, 1_050])('can prepare, apply and commit after the clock changes to %i', now => {
    let envelope = markPortableImportParticipantPrepared(createEnvelope(), 'settings', digest, 1_100)
    envelope = markPortableImportParticipantPrepared(envelope, 'knowledge', digest, now)
    envelope = markPortableImportPrepared(envelope, now)
    for (let index = 0; index < envelope.participants.length; index++) {
      envelope = beginPortableImportParticipant(envelope, index, now)
      envelope = completePortableImportParticipant(envelope, index, now)
    }
    envelope = markPortableImportCommitted(envelope, now)

    expect(persistAndReload(envelope)).toMatchObject({
      phase: 'committed',
      revision: 9,
      appliedParticipantCount: 2,
      createdAt: 1_000,
      updatedAt: 1_100,
    })
  })

  it('can resume rollback from a saved applying journal while the clock keeps moving backward', () => {
    let envelope = beginPortableImportParticipant(prepareEnvelope(), 0, 1_100)
    envelope = completePortableImportParticipant(envelope, 0, 1_100)
    envelope = beginPortableImportParticipant(envelope, 1, 1_100)
    envelope = persistAndReload(envelope)
    envelope = requirePortableImportRollback(envelope, 1, 900)
    envelope = completePortableImportRestoreParticipant(envelope, 1, 850)
    envelope = persistAndReload(envelope)
    envelope = completePortableImportRestoreParticipant(envelope, 0, 800)

    expect(persistAndReload(envelope)).toMatchObject({
      phase: 'restored',
      revision: 10,
      appliedParticipantCount: 0,
      createdAt: 1_000,
      updatedAt: 1_100,
    })
    expect(envelope.restoreParticipantIndex).toBeUndefined()
  })

  it('can finish recovery with no applied effects after a clock rollback', () => {
    const envelope = markPortableImportRestoredWithoutEffects(createEnvelope(), 900)

    expect(persistAndReload(envelope)).toMatchObject({
      phase: 'restored',
      revision: 2,
      createdAt: 1_000,
      updatedAt: 1_000,
    })
  })

  it.each([1_100, 1_200])('records the current time once the clock reaches %i', now => {
    const envelope = beginPortableImportParticipant(prepareEnvelope(), 0, now)

    expect(envelope).toMatchObject({
      phase: 'applying',
      revision: 5,
      createdAt: 1_000,
      updatedAt: now,
    })
  })

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    'continues to reject an invalid update time: %s', now => {
      const envelope = createEnvelope()

      expect(() => markPortableImportParticipantPrepared(envelope, 'settings', digest, now)).toThrow(TypeError)
      expect(envelope).toMatchObject({ revision: 1, updatedAt: 1_000, preparedBackups: [] })
    },
  )

  it('continues to reject a persisted journal updated before it was created', () => {
    expect(parsePortableImportRecoveryEnvelope({ ...createEnvelope(), updatedAt: 900 }).ok).toBe(false)
  })
})

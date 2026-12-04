import {
  DESKTOP_COMMAND_OUTBOX_SCHEMA,
  DESKTOP_DRAFT_SCHEMA,
  type DesktopCommandOutboxStatus,
  type DesktopComposerDraft,
  type DesktopRemoteCommandOutboxRecord,
  type DesktopRemoteDraftTarget,
} from '../contracts'
import {
  clearDesktopComposerDrafts,
  clearDesktopOutboxPayload,
  createDesktopRemoteCommandOutboxRecord,
  createDesktopRemotePayloadDigest,
  normalizeDesktopComposerDraft,
  loadDesktopDraftsForRecovery,
  planDesktopOutboxRecovery,
  projectDesktopDraftRecovery,
  removeDesktopComposerDraft,
  promoteDesktopDraftToOutbox,
  reconcileDesktopOutboxLookup,
  saveDesktopComposerDraft,
  transitionDesktopCommandOutbox,
  updateDesktopOutboxStatus,
  verifyDesktopRemoteCommandOutboxIntegrity,
  type DesktopCommandReceipt,
  type DesktopDraftOutboxPersistencePort,
  type DesktopDraftOutboxPromotionInput,
  type DesktopDraftOutboxStoreResult,
} from './remoteDraftOutboxPolicy'

const draft: DesktopComposerDraft = {
  schema: DESKTOP_DRAFT_SCHEMA,
  draftId: 'draft-1',
  revision: 2,
  intent: 'steer-turn',
  deviceId: 'device-1',
  projectId: 'project-1',
  agentId: 'agent-1',
  sessionId: 'session-1',
  expectedTurnId: 'turn-1',
  expectedRuntimeEpoch: 'epoch-1',
  expectedCapabilityRevision: 'capability-1',
  text: '继续检查测试结果',
  updatedAt: 100,
}

const payload = { text: draft.text, requestedMode: 'normal' }
const target: DesktopRemoteDraftTarget = {
  intent: draft.intent,
  deviceId: draft.deviceId,
  projectId: draft.projectId,
  agentId: draft.agentId,
  sessionId: draft.sessionId,
  expectedTurnId: draft.expectedTurnId,
  expectedRuntimeEpoch: draft.expectedRuntimeEpoch,
  expectedCapabilityRevision: draft.expectedCapabilityRevision,
}

class FaultInjectingStore implements DesktopDraftOutboxPersistencePort {
  readonly drafts = new Map<string, DesktopComposerDraft>()
  readonly outboxes = new Map<string, DesktopRemoteCommandOutboxRecord>()
  failSave = false
  failPromotion = false
  commitThenThrow = false
  mutateDraftBeforePromotion = false
  mutateTargetBeforePromotion = false
  failDraftRemoval = false
  failDraftClear = false
  clearCalls = 0

  async loadDraft(draftId: string): Promise<unknown | null> {
    const value = this.drafts.get(draftId)
    return value ? { ...value } : null
  }

  async loadDrafts(): Promise<unknown> {
    return [...this.drafts.values()].map((value) => ({ ...value }))
  }

  async saveDraft(value: DesktopComposerDraft, expectedPreviousRevision?: number): Promise<void> {
    if (this.failSave) throw new Error('draft-write-failed')
    const current = this.drafts.get(value.draftId)
    if (expectedPreviousRevision !== undefined && current?.revision !== expectedPreviousRevision) {
      throw new Error('draft-revision-conflict')
    }
    this.drafts.set(value.draftId, { ...value })
  }

  async removeDraft(draftId: string, expectedRevision: number): Promise<{ kind: 'deleted' | 'not-found' | 'revision-mismatch'; actualRevision?: number }> {
    if (this.failDraftRemoval) throw new Error('draft-removal-failed')
    const current = this.drafts.get(draftId)
    if (!current) return { kind: 'not-found' }
    if (current.revision !== expectedRevision) return { kind: 'revision-mismatch', actualRevision: current.revision }
    this.drafts.delete(draftId)
    return { kind: 'deleted' }
  }

  async clearDrafts(): Promise<void> {
    if (this.failDraftClear) throw new Error('draft-clear-failed')
    this.drafts.clear()
  }

  async promoteDraftToOutbox(input: DesktopDraftOutboxPromotionInput): Promise<DesktopDraftOutboxStoreResult> {
    if (this.failPromotion) return { kind: 'failed-rolled-back' }
    const existing = this.outboxes.get(input.commandId)
    if (existing) {
      if (existing.payloadDigest !== input.payloadDigest || existing.draftId !== input.draftId
        || existing.draftRevision !== input.draftRevision || !sameTarget(existing.target, input.target)) {
        return { kind: 'command-id-conflict' }
      }
      return { kind: 'replayed', outbox: { ...existing } }
    }
    if (this.mutateDraftBeforePromotion) {
      const latest = this.drafts.get(input.draftId)
      if (latest) this.drafts.set(input.draftId, { ...latest, revision: latest.revision + 1 })
    }
    if (this.mutateTargetBeforePromotion) {
      const latest = this.drafts.get(input.draftId)
      if (latest) this.drafts.set(input.draftId, { ...latest, agentId: 'agent-changed' })
    }
    const current = this.drafts.get(input.draftId)
    if (!current) return { kind: 'draft-missing' }
    if (current.revision !== input.draftRevision) {
      return { kind: 'draft-revision-mismatch', actualRevision: current.revision }
    }
    if (!sameTarget(targetOfDraft(current), input.target)) return { kind: 'target-mismatch' }
    const record = createDesktopRemoteCommandOutboxRecord(input)
    if (!record) throw new Error('invalid-outbox')
    this.outboxes.set(record.commandId, record)
    this.drafts.delete(input.draftId)
    if (this.commitThenThrow) throw new Error('process-exit-after-commit')
    return { kind: 'committed', outbox: { ...record } }
  }

  async loadOutbox(commandId: string): Promise<unknown | null> {
    const value = this.outboxes.get(commandId)
    return value ? { ...value, target: { ...value.target }, ...(value.payload ? { payload: { ...value.payload } } : {}) } : null
  }

  async updateOutboxStatus(commandId: string, status: DesktopRemoteCommandOutboxRecord['status'], updatedAt: number): Promise<unknown> {
    const value = this.outboxes.get(commandId)
    if (!value) return null
    const next = transitionDesktopCommandOutbox(value, status, updatedAt)
    if (next.kind === 'rejected') return null
    this.outboxes.set(commandId, next.record)
    return { ...next.record, target: { ...next.record.target }, ...(next.record.payload ? { payload: { ...next.record.payload } } : {}) }
  }

  async clearOutboxPayload(commandId: string, receipt: DesktopCommandReceipt): Promise<unknown> {
    const value = this.outboxes.get(commandId)
    if (!value || receipt.commandId !== commandId) throw new Error('missing-outbox')
    const transition = transitionDesktopCommandOutbox(value, receipt.status, value.updatedAt + 1)
    if (transition.kind === 'rejected') throw new Error('invalid-receipt-transition')
    this.clearCalls += 1
    const cleared = { ...transition.record, payload: undefined, payloadCleared: true as const }
    this.outboxes.set(commandId, cleared)
    return { ...cleared, target: { ...cleared.target } }
  }
}

function sameTarget(left: DesktopRemoteDraftTarget, right: DesktopRemoteDraftTarget): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function targetOfDraft(value: DesktopComposerDraft): DesktopRemoteDraftTarget {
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

function committedStore(): FaultInjectingStore {
  const store = new FaultInjectingStore()
  store.drafts.set(draft.draftId, { ...draft })
  return store
}

describe('remote draft and outbox application policy', () => {
  it('normalizes only bounded, current drafts and canonicalizes payload keys before hashing', () => {
    expect(normalizeDesktopComposerDraft(draft, 100)).toEqual(draft)
    expect(projectDesktopDraftRecovery(draft, 100)).toEqual({ kind: 'review-required', draft })
    expect(projectDesktopDraftRecovery({ ...draft, updatedAt: 0 }, 30 * 24 * 60 * 60 * 1_000 + 1))
      .toEqual({ kind: 'invalid-or-expired' })
    expect(normalizeDesktopComposerDraft({ ...draft, updatedAt: 100 - 30 * 24 * 60 * 60 * 1_000 - 1 }, 100)).toBeUndefined()
    expect(normalizeDesktopComposerDraft({ ...draft, text: ' ' }, 100)).toBeUndefined()
    expect(createDesktopRemotePayloadDigest({ b: 2, a: 1 })).toBe(createDesktopRemotePayloadDigest({ a: 1, b: 2 }))
    expect(createDesktopRemotePayloadDigest({ invalid: undefined })).toBeUndefined()
    expect(createDesktopRemotePayloadDigest(['not', 'an', 'object'])).toBeUndefined()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(createDesktopRemotePayloadDigest(cyclic)).toBeUndefined()
  })

  it('restores only bounded drafts as review-required and reports malformed or excess entries', async () => {
    const store = committedStore()
    store.drafts.set('bad-draft', { ...draft, draftId: 'bad draft' })
    for (let index = 0; index < 25; index += 1) {
      const id = `draft-${index}`
      store.drafts.set(id, { ...draft, draftId: id, updatedAt: 200 + index })
    }
    const result = await loadDesktopDraftsForRecovery(store, 1_000)
    expect(result.kind).toBe('loaded')
    if (result.kind !== 'loaded') return
    expect(result.drafts).toHaveLength(24)
    expect(result.drafts.every((item) => item.kind === 'review-required' && item.draft.revision === draft.revision)).toBe(true)
    expect(result.rejectedCount).toBe(2)
  })

  it('retains the screen draft when a draft write fails', async () => {
    const store = committedStore()
    await expect(saveDesktopComposerDraft(store, { ...draft, revision: 4 }, {
      now: 100,
      expectedPreviousRevision: 2,
    })).resolves.toEqual({ kind: 'invalid-draft' })
    expect(store.drafts.get(draft.draftId)?.revision).toBe(2)
    store.failSave = true
    const result = await saveDesktopComposerDraft(store, { ...draft, revision: 3, text: '仍保留在屏幕' }, {
      now: 100,
      expectedPreviousRevision: 2,
    })
    expect(result).toEqual({ kind: 'storage-failed', editorTextRetained: true })
    expect(store.drafts.get(draft.draftId)?.revision).toBe(2)
  })

  it('deletes only the captured draft revision and keeps deletion failures visible', async () => {
    const store = committedStore()
    await expect(removeDesktopComposerDraft(store, draft.draftId, 1))
      .resolves.toEqual({ kind: 'revision-mismatch', actualRevision: draft.revision })
    expect(store.drafts.has(draft.draftId)).toBe(true)
    store.failDraftRemoval = true
    await expect(removeDesktopComposerDraft(store, draft.draftId, draft.revision))
      .resolves.toEqual({ kind: 'storage-failed' })
    expect(store.drafts.has(draft.draftId)).toBe(true)
    store.failDraftRemoval = false
    await expect(removeDesktopComposerDraft(store, draft.draftId, draft.revision))
      .resolves.toEqual({ kind: 'deleted' })
  })

  it('atomically promotes the matching draft revision and copies immutable payload/digest', async () => {
    const store = committedStore()
    const originalPayload = { ...payload }
    const result = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-1', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload: originalPayload, now: 101,
    })
    expect(result.kind).toBe('committed')
    expect(store.drafts.has(draft.draftId)).toBe(false)
    expect(store.outboxes.get('command-1')).toMatchObject({
      schema: DESKTOP_COMMAND_OUTBOX_SCHEMA,
      draftId: draft.draftId,
      draftRevision: draft.revision,
      payloadDigest: createDesktopRemotePayloadDigest(originalPayload),
      status: 'prepared',
    })
    originalPayload.text = 'mutated after promotion'
    expect((store.outboxes.get('command-1')?.payload as { text: string }).text).toBe(draft.text)
  })

  it('keeps the draft when the promotion transaction fails', async () => {
    const store = committedStore()
    store.failPromotion = true
    const result = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-failed', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    expect(result).toEqual({ kind: 'storage-failed', draftPreserved: true })
    expect(store.drafts.get(draft.draftId)).toEqual(draft)
    expect(store.outboxes.size).toBe(0)
  })

  it('compares the exact draft revision again inside the atomic promotion boundary', async () => {
    const store = committedStore()
    store.mutateDraftBeforePromotion = true
    await expect(promoteDesktopDraftToOutbox(store, {
      commandId: 'command-stale-draft', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })).resolves.toEqual({ kind: 'draft-revision-mismatch', actualRevision: draft.revision + 1, draftPreserved: true })
    expect(store.drafts.get(draft.draftId)?.revision).toBe(draft.revision + 1)
    expect(store.outboxes.size).toBe(0)

    const changedTargetStore = committedStore()
    changedTargetStore.mutateTargetBeforePromotion = true
    await expect(promoteDesktopDraftToOutbox(changedTargetStore, {
      commandId: 'command-stale-target', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })).resolves.toEqual({ kind: 'target-mismatch', draftPreserved: true })
    expect(changedTargetStore.drafts.get(draft.draftId)?.agentId).toBe('agent-changed')
    expect(changedTargetStore.outboxes.size).toBe(0)
  })

  it('replays the same command ID and digest, but rejects a different digest', async () => {
    const store = committedStore()
    const first = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-idempotent', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    expect(first.kind).toBe('committed')

    // A retry may arrive after the committed transaction has removed the draft.
    const replay = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-idempotent', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload: { ...payload }, now: 102,
    })
    expect(replay).toEqual({
      kind: 'replayed',
      reference: { commandId: 'command-idempotent', payloadDigest: createDesktopRemotePayloadDigest(payload), status: 'prepared' },
    })
    expect(replay).not.toHaveProperty('outbox.payload')
    expect(store.outboxes.size).toBe(1)
    store.drafts.set(draft.draftId, { ...draft })
    const conflict = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-idempotent', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload: { ...payload, text: 'different side effect' }, now: 103,
    })
    expect(conflict).toEqual({ kind: 'command-id-conflict', draftPreserved: true })
    expect(store.drafts.has(draft.draftId)).toBe(true)
    const targetConflict = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-idempotent', draftId: draft.draftId, draftRevision: draft.revision,
      target: { ...target, deviceId: 'device-other' }, payload, now: 104,
    })
    expect(targetConflict).toEqual({ kind: 'command-id-conflict', draftPreserved: true })
  })

  it('serializes concurrent same-ID promotion so only one caller receives a dispatch payload', async () => {
    const store = committedStore()
    const input = {
      commandId: 'command-race', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    }
    const results = await Promise.all([
      promoteDesktopDraftToOutbox(store, input),
      promoteDesktopDraftToOutbox(store, input),
    ])
    expect(results.map((result) => result.kind).sort()).toEqual(['committed', 'replayed'])
    expect(results.filter((result) => result.kind === 'committed')).toHaveLength(1)
    expect(results.filter((result) => result.kind === 'replayed').every((result) => !('outbox' in result))).toBe(true)
    expect(store.outboxes.size).toBe(1)
    expect(store.drafts.has(draft.draftId)).toBe(false)
  })

  it('rejects promotion when the confirmed target no longer matches the persisted draft', async () => {
    const store = committedStore()
    const result = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-wrong-target', draftId: draft.draftId, draftRevision: draft.revision,
      target: { ...target, agentId: 'agent-other' }, payload, now: 101,
    })
    expect(result).toEqual({ kind: 'target-mismatch', draftPreserved: true })
    expect(store.drafts.has(draft.draftId)).toBe(true)
    expect(store.outboxes.size).toBe(0)
  })

  it('rejects payload text that no longer matches the exact persisted draft', async () => {
    const store = committedStore()
    const result = await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-wrong-text', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload: { ...payload, text: 'different command content' }, now: 101,
    })
    expect(result).toEqual({ kind: 'payload-draft-mismatch', draftPreserved: true })
    expect(store.drafts.has(draft.draftId)).toBe(true)
    expect(store.outboxes.size).toBe(0)
  })

  it('recovers after a process exit following outbox commit by querying only the command ID', async () => {
    const store = committedStore()
    store.commitThenThrow = true
    await expect(promoteDesktopDraftToOutbox(store, {
      commandId: 'command-crash', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })).resolves.toEqual({ kind: 'commit-unknown', commandId: 'command-crash', payloadDigest: createDesktopRemotePayloadDigest(payload) })

    const recovery = await planDesktopOutboxRecovery(store, 'command-crash')
    expect(recovery).toEqual({ kind: 'query-status', commandId: 'command-crash', payloadReplay: 'forbidden' })
    expect(store.outboxes.get('command-crash')?.payload).toEqual(payload)
    expect(store.drafts.has(draft.draftId)).toBe(false)
    await expect(promoteDesktopDraftToOutbox(store, {
      commandId: 'command-crash', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 102,
    })).resolves.toMatchObject({ kind: 'replayed', reference: { commandId: 'command-crash' } })
  })

  it('handles a lost receipt through status reconciliation without replaying payload', async () => {
    const store = committedStore()
    await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-receipt', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    await expect(updateDesktopOutboxStatus(store, 'command-receipt', 'unknown', 102))
      .resolves.toMatchObject({ kind: 'updated', record: { status: 'unknown' } })
    await expect(reconcileDesktopOutboxLookup(
      store,
      'command-receipt',
      { kind: 'found', commandId: 'command-receipt', status: 'accepted' },
      103,
    )).resolves.toMatchObject({ kind: 'updated', record: { status: 'accepted' } })
    expect(store.outboxes.get('command-receipt')?.payload).toEqual(payload)
  })

  it('requires manual review for a missing or unknown Bridge result', async () => {
    const store = committedStore()
    await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-review', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    await expect(reconcileDesktopOutboxLookup(
      store,
      'command-review',
      { kind: 'not-found', commandId: 'command-review' },
      102,
    )).resolves.toEqual({ kind: 'require-user-review', reason: 'bridge-has-no-record' })
    await expect(reconcileDesktopOutboxLookup(
      store,
      'command-review',
      { kind: 'found', commandId: 'command-review', status: 'unknown' },
      102,
    )).resolves.toEqual({ kind: 'require-user-review', reason: 'result-unknown' })
  })

  it('enforces monotonic outbox states and keeps a digest tombstone after receipt', async () => {
    const store = committedStore()
    await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-tombstone', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    const terminal = { ...store.outboxes.get('command-tombstone')!, status: 'succeeded' as const }
    expect(transitionDesktopCommandOutbox(terminal, 'running', 102))
      .toEqual({ kind: 'rejected', reason: 'invalid-transition' })
    const digest = store.outboxes.get('command-tombstone')?.payloadDigest
    await expect(clearDesktopOutboxPayload(store, 'command-tombstone', undefined)).resolves.toEqual({
      kind: 'rejected', reason: 'receipt-required',
    })
    await expect(clearDesktopOutboxPayload(store, 'command-tombstone', {
      kind: 'found', commandId: 'command-tombstone', status: 'unknown',
    })).resolves.toEqual({ kind: 'rejected', reason: 'receipt-required' })
    await expect(clearDesktopOutboxPayload(store, 'command-tombstone', {
      kind: 'found', commandId: 'command-other', status: 'accepted',
    })).resolves.toEqual({ kind: 'rejected', reason: 'receipt-required' })
    await expect(clearDesktopOutboxPayload(store, 'command-tombstone', {
      kind: 'found', commandId: 'command-tombstone', status: 'accepted',
    })).resolves.toMatchObject({
      kind: 'cleared', record: { payloadCleared: true, payloadDigest: digest },
    })
    expect(store.outboxes.get('command-tombstone')?.payload).toBeUndefined()
    await expect(clearDesktopOutboxPayload(store, 'command-tombstone', undefined)).resolves.toMatchObject({ kind: 'idempotent' })
    expect(store.clearCalls).toBe(1)
  })

  it('rejects a persisted payload whose digest was tampered with', async () => {
    const store = committedStore()
    await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-integrity', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    const record = store.outboxes.get('command-integrity')!
    const tampered = { ...record, payload: { text: 'changed' } }
    expect(verifyDesktopRemoteCommandOutboxIntegrity(tampered)).toBe(false)
    expect(transitionDesktopCommandOutbox(tampered, 'accepted', 102))
      .toEqual({ kind: 'rejected', reason: 'invalid-record' })
  })

  it('clears drafts without deleting outbox idempotency records', async () => {
    const store = committedStore()
    await promoteDesktopDraftToOutbox(store, {
      commandId: 'command-preserved', draftId: draft.draftId, draftRevision: draft.revision,
      target, payload, now: 101,
    })
    store.drafts.set('draft-2', { ...draft, draftId: 'draft-2', revision: 1 })
    store.failDraftClear = true
    await expect(clearDesktopComposerDrafts(store)).resolves.toBe('storage-failed')
    expect(store.drafts.has('draft-2')).toBe(true)
    store.failDraftClear = false
    await expect(clearDesktopComposerDrafts(store)).resolves.toBe('cleared')
    expect(store.drafts.size).toBe(0)
    expect(store.outboxes.has('command-preserved')).toBe(true)
  })
})

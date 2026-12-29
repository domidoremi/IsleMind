import type {
  ConversationComposerDraftPersistence,
  ConversationComposerDraftExpectedBase,
  ConversationComposerDraftRecord,
  ConversationComposerDraftDocument,
} from '@/modules/conversations'
import { composerDraftConversationId, composerDraftKeyForConversation, ConversationComposerDraftConflictError,
  ConversationComposerDraftWriteGuard, normalizeConversationComposerDraftKey } from '@/modules/conversations'
import type { Attachment } from '@/types/chatContracts'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { draftDocumentSelections, hasTemporaryDraftAttachments, isTemporaryDraftAttachment, restoreDraftDocumentSelections } from './conversationDraftDocuments'
import {
  getConversationStoreRestoreRevision, isConversationStorePersistenceBound, isConversationStoreRestoreBlocked,
  loadConversationRecord, subscribeConversationEditorInvalidation, subscribeConversationRecordRemoval,
} from './conversationStorePersistenceCommand'

export const CONVERSATION_COMPOSER_DRAFT_PERSISTENCE_UNINITIALIZED_ERROR =
  'conversation_composer_draft_persistence_uninitialized'
export const CONVERSATION_COMPOSER_DRAFT_PERSISTENCE_ALREADY_BOUND_ERROR =
  'conversation_composer_draft_persistence_already_bound'

let persistence: ConversationComposerDraftPersistence | undefined
const resetListeners = new Set<() => void>()
const resetStatusListeners = new Set<() => void>()
let resetStatus: Readonly<{ pending: boolean }> = { pending: false }
let resetBarrier: Promise<void> | undefined
const acceptanceListeners = new Set<(key: string, submissionId: string) => void>()
const pendingDocumentSendListeners = new Set<() => void>()
const pendingDocumentSends = new Map<string, Set<string>>()
type RetirementReason = 'sent' | 'queued'
type RetiredDraft = { reason: RetirementReason; cleanup?: Promise<void> }
type AcceptedDrafts = Map<string, Map<string, RetiredDraft>>
let acceptedDraftsByOwner = new WeakMap<ConversationComposerDraftPersistence, AcceptedDrafts>()
const draftAppenders = new Map<string, Set<(text: string) => void>>()
// The Composer's existing process-only fallback lives beside its appender bridge,
// so a detached source action cannot silently edit an older durable draft.
export interface ConversationDraftRecovery {
  readonly attachments: Attachment[]
  readonly content?: string
  readonly submissionId?: string
  /** The attachment list does not replace the saved document selections. */
  readonly preserveStoredDocuments?: boolean
  /** Kept when only the session-local files change during this write. */
  readonly writeId?: symbol
  /** The durable draft this process-only edit was based on. */
  readonly base?: ConversationComposerDraftExpectedBase
  readonly requireMatchingBase?: boolean
  /** Warn after the Web editor leaves while an edit or a temporary attachment remains in memory. */
  readonly warnOnWebUnload?: boolean
}
type DetachedDraft = ConversationDraftRecovery & { content: string; base: ConversationComposerDraftExpectedBase }
const draftRecovery = new Map<string, ConversationDraftRecovery>()
let stopDetachedDraftUnloadWarning: (() => void) | undefined
let releaseTemporaryDraftUpdateBlocker: (() => void) | undefined
let hasTemporaryEditorInput = false
let detachedDraftsForReset: Map<string, DetachedDraft> | undefined
const pendingColdAppends = new WeakMap<ConversationDraftRecovery, { count: number; retire: boolean }>()
const deferredDraftListeners = new Set<(key: string) => void>()
type DeferredDraftOperation = { adoptionId?: string; accepted: boolean; held?: boolean; promotion?: Promise<unknown> }
interface DeferredDraftScope {
  retirement?: { cleanup: Promise<boolean>; adoptions: ReadonlySet<string>; reopened: boolean }
  temporary: Map<string, Attachment[]>
  operations: Map<string, DeferredDraftOperation>
  promoted?: string
}
const deferredDraftScopes = new Map<string, DeferredDraftScope>()
let resetEpoch = 0
let readEpoch = 0

export function readConversationDraftRecovery(key: string): ConversationDraftRecovery | undefined {
  const retirement = deferredDraftScopes.get(key)?.retirement
  if (retirement && !retirement.reopened) return undefined
  const recovery = draftRecovery.get(key)
  return recovery?.submissionId && persistence && acceptedDraftsByOwner.get(persistence)?.get(key)?.has(recovery.submissionId)
    ? undefined : recovery
}

export function retainConversationDraftRecovery(key: string, recovery: ConversationDraftRecovery): void {
  const hadWarning = draftRecovery.get(key)?.warnOnWebUnload
  draftRecovery.set(key, recovery)
  syncTemporaryDraftUpdateBlocker()
  if (recovery.warnOnWebUnload || hadWarning) syncDetachedDraftUnloadWarning()
}

function canWarnOnWebUnload(): boolean {
  return typeof window !== 'undefined' && typeof window.addEventListener === 'function'
}

export function setTemporaryEditorInput(hasInput: boolean): void {
  if (hasTemporaryEditorInput === hasInput) return
  hasTemporaryEditorInput = hasInput
  syncTemporaryDraftUpdateBlocker()
  syncDetachedDraftUnloadWarning()
}

function hasUnsavedDetachedDraft(): boolean {
  if (hasTemporaryEditorInput) return true
  // A queued caption is durable, but its local files may wait behind another draft.
  for (const scope of deferredDraftScopes.values()) if (scope.temporary.size) return true
  for (const key of draftRecovery.keys()) if (readConversationDraftRecovery(key)?.warnOnWebUnload) return true
  return false
}

function syncTemporaryDraftUpdateBlocker(): void {
  const hasTemporaryDraft = hasTemporaryEditorInput || [...deferredDraftScopes.values()].some(scope => scope.temporary.size > 0)
    || [...draftRecovery.values()].some(recovery => hasTemporaryDraftAttachments(recovery.attachments))
  if (hasTemporaryDraft) {
    releaseTemporaryDraftUpdateBlocker ??= appUpdateActivity.acquireBlocker('temporary-chat-draft-recovery')
  } else {
    releaseTemporaryDraftUpdateBlocker?.()
    releaseTemporaryDraftUpdateBlocker = undefined
  }
}

function syncDetachedDraftUnloadWarning(): void {
  if (!persistence || !canWarnOnWebUnload() || !hasUnsavedDetachedDraft()) {
    stopDetachedDraftUnloadWarning?.()
    stopDetachedDraftUnloadWarning = undefined
  } else if (!stopDetachedDraftUnloadWarning) {
    const target = window
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    target.addEventListener('beforeunload', warn)
    stopDetachedDraftUnloadWarning = () => target.removeEventListener('beforeunload', warn)
  }
}

/** A departing Android editor has no AppState listener left to retry its last write. */
export async function saveDetachedConversationDraft(key: string, draft: DetachedDraft): Promise<void> {
  const recovery = { ...draft, requireMatchingBase: true }
  retainConversationDraftRecovery(key, recovery)
  if (detachedDraftsForReset) {
    detachedDraftsForReset.set(key, recovery)
    return
  }
  const owner = persistence
  if (!owner || isConversationStoreRestoreBlocked()) return
  const restoreRevision = getConversationStoreRestoreRevision()
  const epoch = resetEpoch
  await persistDetachedDraft(owner, key, recovery, () => owner === persistence && epoch === resetEpoch
    && restoreRevision === getConversationStoreRestoreRevision() && !isConversationStoreRestoreBlocked()
    && readConversationDraftRecovery(key) === recovery)
}

export function removeConversationDraftRecovery(key: string, expectedSubmissionId?: string): void {
  const recovery = draftRecovery.get(key)
  if (expectedSubmissionId !== undefined) {
    if (recovery?.submissionId !== expectedSubmissionId) return
    const pending = pendingColdAppends.get(recovery)
    if (pending) {
      pending.retire = true
      return
    }
  }
  draftRecovery.delete(key)
  syncTemporaryDraftUpdateBlocker()
  if (recovery?.warnOnWebUnload) syncDetachedDraftUnloadWarning()
}

export function settleConversationDraftRecovery(key: string, recovery: ConversationDraftRecovery, conflicted = false): void {
  const current = draftRecovery.get(key)
  if (!current || (current !== recovery && (recovery.writeId === undefined || current.writeId !== recovery.writeId))) return
  const attachments = conflicted ? current.attachments.filter(isTemporaryDraftAttachment) : current.attachments
  if (attachments.length) retainConversationDraftRecovery(key, { attachments, submissionId: conflicted ? undefined : current.submissionId,
    ...(current.warnOnWebUnload && hasTemporaryDraftAttachments(attachments) ? { warnOnWebUnload: true } : {}) })
  else removeConversationDraftRecovery(key)
}

subscribeConversationEditorInvalidation((ids, reason) => {
  // A failed autosave may outlive its mounted editor. Verify its base before replaying it.
  for (const id of ids) {
    const key = composerDraftKeyForConversation(id)
    detachedDraftsForReset?.delete(key)
    if (reason === 'discard') {
      deferredDraftScopes.delete(key)
      removeConversationDraftRecovery(key)
      continue
    }
    const pending = draftRecovery.get(key)
    if (pending?.content !== undefined && pending.submissionId === undefined && !pending.requireMatchingBase) {
      retainConversationDraftRecovery(key, { ...pending, requireMatchingBase: true })
    }
  }
})

/** Mounted editors retain their current text and attachments; cold routes use the same draft owner. */
export function registerConversationDraftAppender(key: string, append: (text: string) => void): () => void {
  const receivers = draftAppenders.get(key) ?? new Set()
  receivers.add(append)
  draftAppenders.set(key, receivers)
  return () => { receivers.delete(append); if (!receivers.size) draftAppenders.delete(key) }
}

export async function appendToConversationComposerDraft(conversationId: string, text: string): Promise<void> {
  if (resetStatus.pending) throw new Error('draft_reset_in_progress')
  const key = normalizeConversationComposerDraftKey(composerDraftKeyForConversation(conversationId))
  if (!key) throw new TypeError('invalid_draft_key')
  if (appendToMountedDraft(key, text)) return
  const owner = requirePersistence()
  const epoch = resetEpoch
  if (!owner.append) throw new Error('draft_append_unavailable')
  // A temporary branch can disappear without a history deletion while this read waits.
  let discarded = false
  const unsubscribe = subscribeConversationEditorInvalidation((ids, reason) => {
    if (reason === 'discard' && ids.has(conversationId)) discarded = true
  })
  let saved: ConversationComposerDraftRecord | null
  try {
    saved = await loadConversationComposerDraft(key)
  } finally {
    unsubscribe()
  }
  if (discarded || owner !== persistence || epoch !== resetEpoch) throw new Error('draft_owner_changed')
  if (resetStatus.pending) throw new Error('draft_reset_in_progress')
  const retirement = deferredDraftScopes.get(key)?.retirement
  if (retirement && !retirement.reopened) throw new Error('draft_owner_changed')
  if (appendToMountedDraft(key, text)) return
  const recovery = readConversationDraftRecovery(key)
  if (recovery?.content !== undefined) {
    if (recovery.content !== (saved?.content ?? '')
      || (!recovery.preserveStoredDocuments
        && JSON.stringify(draftDocumentSelections(recovery.attachments)) !== JSON.stringify(saved?.documents ?? []))) throw new Error('draft_owner_unavailable')
    settleConversationDraftRecovery(key, recovery)
  }
  // An append that commits owns the local attachments as well as the durable
  // text. Hold off retirement until we know whether that transfer happened.
  const attachmentRecovery = readConversationDraftRecovery(key)
  const submittedRecovery = attachmentRecovery?.submissionId === undefined ? undefined : attachmentRecovery
  const pending = submittedRecovery && (pendingColdAppends.get(submittedRecovery) ?? { count: 0, retire: false })
  if (submittedRecovery && pending) {
    pending.count += 1
    pendingColdAppends.set(submittedRecovery, pending)
  }
  try {
    const excluded = snapshotDraftMergeExclusions(owner, key)
    const files = submittedRecovery?.submissionId === undefined ? undefined : { submissionId: submittedRecovery.submissionId, excluded: false }
    await owner.append(key, text, excluded, files)
    if (excluded) forgetAcceptedIds(owner, key, excluded)
    // An earlier append can commit while the reset is waiting on storage.
    // Its result is invalidated only if the reset actually deletes the draft.
    while (resetBarrier) await resetBarrier
    if (owner !== persistence || epoch !== resetEpoch) throw new Error('draft_owner_changed')
    if (submittedRecovery && draftRecovery.get(key) === submittedRecovery) {
      if (files?.excluded) {
        removeConversationDraftRecovery(key, files.submissionId)
        return
      }
      const { attachments, warnOnWebUnload } = submittedRecovery
      retainConversationDraftRecovery(key, { attachments,
        ...(warnOnWebUnload && hasTemporaryDraftAttachments(attachments) ? { warnOnWebUnload } : {}) })
    }
  } finally {
    if (submittedRecovery && pending && --pending.count === 0) {
      pendingColdAppends.delete(submittedRecovery)
      if (pending.retire && draftRecovery.get(key) === submittedRecovery) removeConversationDraftRecovery(key)
    }
  }
}

function appendToMountedDraft(key: string, text: string): boolean {
  const receivers = [...draftAppenders.get(key) ?? []]
  if (receivers.length > 1) throw new Error('draft_owner_ambiguous')
  if (receivers.length === 1) { receivers[0](text); return true }
  return false
}

export function bindConversationComposerDraftPersistence(
  nextPersistence: ConversationComposerDraftPersistence,
): void {
  if (!persistence) {
    persistence = nextPersistence
    return
  }
  if (persistence !== nextPersistence) {
    throw new Error(CONVERSATION_COMPOSER_DRAFT_PERSISTENCE_ALREADY_BOUND_ERROR)
  }
}

export function releaseConversationComposerDraftPersistence(
  boundPersistence: ConversationComposerDraftPersistence,
): void {
  if (persistence === boundPersistence) {
    persistence = undefined
    hasTemporaryEditorInput = false
    syncDetachedDraftUnloadWarning()
    detachedDraftsForReset?.clear()
    deferredDraftScopes.clear()
    syncTemporaryDraftUpdateBlocker()
    clearPendingDocumentSends()
  }
}

export function subscribeConversationComposerDraftReset(listener: () => void): () => void {
  resetListeners.add(listener)
  return () => {
    resetListeners.delete(listener)
  }
}

export function notifyConversationComposerDraftReset(): void {
  resetEpoch += 1
  readEpoch += 1
  detachedDraftsForReset?.clear()
  draftRecovery.clear()
  deferredDraftScopes.clear()
  syncTemporaryDraftUpdateBlocker()
  syncDetachedDraftUnloadWarning()
  acceptedDraftsByOwner = new WeakMap()
  clearPendingDocumentSends()
  notifyListeners(resetListeners)
}

export const getConversationComposerDraftResetStatus = () => resetStatus

export function subscribeConversationComposerDraftResetStatus(listener: () => void): () => void {
  resetStatusListeners.add(listener)
  return () => { resetStatusListeners.delete(listener) }
}

export async function resetConversationComposerDrafts(clear: () => Promise<void>): Promise<void> {
  if (resetBarrier) throw new Error('draft_reset_in_progress')
  const owner = persistence
  const restoreRevision = getConversationStoreRestoreRevision()
  const detached = new Map<string, DetachedDraft>()
  detachedDraftsForReset = detached
  let finish!: () => void
  resetBarrier = new Promise<void>(resolve => { finish = resolve })
  readEpoch += 1
  resetStatus = { pending: true }
  notifyListeners(resetStatusListeners)
  try {
    await clear()
    notifyConversationComposerDraftReset()
  } catch (error) {
    // Settle retries before reopening editors or releasing the portable-data lock.
    while (detached.size && owner && owner === persistence
      && restoreRevision === getConversationStoreRestoreRevision() && !isConversationStoreRestoreBlocked()) {
      const pending = [...detached]
      detached.clear()
      await Promise.all(pending.map(([key, draft]) => persistDetachedDraft(owner, key, draft)))
    }
    throw error
  } finally {
    detachedDraftsForReset = undefined
    resetBarrier = undefined
    resetStatus = { pending: false }
    finish()
    notifyListeners(resetStatusListeners)
  }
}

async function persistDetachedDraft(owner: ConversationComposerDraftPersistence, key: string, draft: DetachedDraft, canRetry?: () => boolean): Promise<void> {
  if (readConversationDraftRecovery(key) !== draft) return
  try {
    const documents = draft.preserveStoredDocuments ? undefined : draftDocumentSelections(draft.attachments)
    const write = () => writeConversationComposerDraft(owner, key, draft.content, documents, undefined, draft.base)
    try {
      await write()
    } catch (error) {
      if (error instanceof ConversationComposerDraftConflictError || error instanceof TypeError || !canRetry?.()) throw error
      if (detachedDraftsForReset) {
        // The clear owns this retry: only a failed clear may recover the edit.
        detachedDraftsForReset.set(key, draft)
        return
      }
      await write()
    }
    settleConversationDraftRecovery(key, draft)
  } catch (error) {
    if (error instanceof ConversationComposerDraftConflictError) settleConversationDraftRecovery(key, draft, true)
    // Keep a failed write in process recovery for the next editor to verify.
  }
}

function notifyListeners<Args extends unknown[]>(listeners: Set<(...args: Args) => void>, ...args: Args): void {
  for (const listener of [...listeners]) {
    try {
      listener(...args)
    } catch {
      // One mounted Composer must not prevent the remaining listeners.
    }
  }
}

function clearPendingDocumentSends(): void {
  if (!pendingDocumentSends.size) return
  pendingDocumentSends.clear()
  notifyListeners(pendingDocumentSendListeners)
}

export function subscribeConversationDocumentDraftSends(listener: () => void): () => void {
  pendingDocumentSendListeners.add(listener)
  return () => { pendingDocumentSendListeners.delete(listener) }
}

export function isConversationDocumentDraftSending(key: string, snapshot: string): boolean {
  return pendingDocumentSends.get(key)?.has(snapshot) ?? false
}

/** In-flight only: closing the editor cannot release its send or hide the durable draft. */
export function claimConversationDocumentDraftSend(key: string, snapshot: string): (() => void) | null {
  const entries = pendingDocumentSends.get(key) ?? new Set<string>()
  if (entries.has(snapshot)) return null
  entries.add(snapshot)
  pendingDocumentSends.set(key, entries)
  notifyListeners(pendingDocumentSendListeners)
  return () => {
    if (pendingDocumentSends.get(key) !== entries) return
    entries.delete(snapshot)
    if (!entries.size) pendingDocumentSends.delete(key)
    notifyListeners(pendingDocumentSendListeners)
  }
}

export function subscribeConversationDraftAcceptance(listener: (key: string, submissionId: string) => void): () => void {
  acceptanceListeners.add(listener)
  return () => { acceptanceListeners.delete(listener) }
}

/** Queueing retires the primary editor copy only. Sending also retires deferred recovery. */
export function prepareConversationDraftRetirement(key: string, submissionId: string): (reason?: RetirementReason) => Promise<void> {
  const owner = persistence
  const owners = acceptedDraftsByOwner
  return async (reason = 'sent') => {
    if (!owner || owner !== persistence || owners !== acceptedDraftsByOwner) return
    const drafts = owners.get(owner) ?? new Map()
    owners.set(owner, drafts)
    const submissions = drafts.get(key) ?? new Map<string, RetiredDraft>()
    drafts.set(key, submissions)
    const previous = submissions.get(submissionId)
    if (!previous) submissions.set(submissionId, { reason })
    else if (reason === 'sent') previous.reason = 'sent'
    readEpoch += 1
    removeConversationDraftRecovery(key, submissionId)
    // A detached editor no longer receives acceptance events, but its save may still retry.
    const guard = draftRecovery.get(key)?.base
    if (guard instanceof ConversationComposerDraftWriteGuard) guard.retireSubmission(submissionId)
    let adoptCleanup: Promise<void> | undefined
    if (reason === 'sent') {
      const deferred = deferredDraftScopes.get(key)
      releaseDeferredFiles(deferred, submissionId)
      const deferredOperation = deferred?.operations.get(submissionId)
      if (deferredOperation) {
        deferredOperation.accepted = true
        const adoptionId = deferredOperation.adoptionId
        if (adoptionId) {
          // A promotion already queued when the receipt arrives may write the new ID.
          if (!submissions.has(adoptionId)) submissions.set(adoptionId, { reason })
          adoptCleanup = retryAcceptedDraftCleanup(owner, key, adoptionId)
        }
      }
    }
    const cleanup = retryAcceptedDraftCleanup(owner, key, submissionId)
    notifyListeners(acceptanceListeners, key, submissionId)
    await cleanup
    await adoptCleanup
  }
}

function retryAcceptedDraftCleanup(owner: ConversationComposerDraftPersistence, key: string, submissionId: string): Promise<void> | undefined {
  const drafts = acceptedDraftsByOwner.get(owner)
  const submissions = drafts?.get(key)
  const retired = submissions?.get(submissionId)
  if (!retired) return undefined
  if (retired.cleanup) return retired.cleanup
  const cleanup = Promise.resolve().then(async () => {
    while (resetBarrier) await resetBarrier
    if (acceptedDraftsByOwner.get(owner) !== drafts || submissions?.get(submissionId) !== retired) return
    try {
      if (owner !== persistence) return
      await owner.remove(key, submissionId)
      if (submissions.get(submissionId) === retired) submissions.delete(submissionId)
      if (!submissions.size && drafts?.get(key) === submissions) drafts.delete(key)
    } catch {
      // Keep hiding the matched snapshot until a later read can retry cleanup.
    } finally {
      retired.cleanup = undefined
    }
  })
  retired.cleanup = cleanup
  return cleanup
}

function snapshotAcceptedIds(owner: ConversationComposerDraftPersistence, key: string, sentOnly = false): ReadonlySet<string> | undefined {
  const submissions = acceptedDraftsByOwner.get(owner)?.get(key)
  if (!submissions?.size) return undefined
  if (!sentOnly) return new Set(submissions.keys())
  const ids = new Set<string>()
  for (const [id, retirement] of submissions) if (retirement.reason === 'sent') ids.add(id)
  return ids.size ? ids : undefined
}

function snapshotDraftMergeExclusions(owner: ConversationComposerDraftPersistence, key: string): ReadonlySet<string> | undefined {
  const accepted = snapshotAcceptedIds(owner, key)
  const retired = deferredDraftScopes.get(key)?.retirement?.adoptions
  return retired?.size ? new Set([...(accepted ?? []), ...retired]) : accepted
}

function forgetAcceptedIds(owner: ConversationComposerDraftPersistence, key: string, ids: ReadonlySet<string>, except?: string): void {
  const drafts = acceptedDraftsByOwner.get(owner)
  const submissions = drafts?.get(key)
  if (!submissions) return
  for (const id of ids) if (id !== except) submissions.delete(id)
  if (!submissions.size) drafts?.delete(key)
}

function deferredDraftScope(key: string): DeferredDraftScope {
  const scope = deferredDraftScopes.get(key) ?? { temporary: new Map(), operations: new Map() }
  deferredDraftScopes.set(key, scope)
  return scope
}

function releaseDeferredFiles(scope: DeferredDraftScope | undefined, submissionId: string): void {
  if (scope?.temporary.delete(submissionId)) {
    syncTemporaryDraftUpdateBlocker()
    syncDetachedDraftUnloadWarning()
  }
}

function isDeferredDraftCurrent(owner: ConversationComposerDraftPersistence, key: string, scope: DeferredDraftScope, epoch: number): boolean {
  return owner === persistence && epoch === resetEpoch && !scope.retirement && deferredDraftScopes.get(key) === scope
}

function retireDeferredDrafts(key: string): void {
  const scope = deferredDraftScope(key)
  readEpoch += 1
  removeConversationDraftRecovery(key)
  if (scope.retirement) {
    scope.retirement.reopened = false
  } else {
    if (scope.temporary.size) {
      scope.temporary.clear()
      syncTemporaryDraftUpdateBlocker()
      syncDetachedDraftUnloadWarning()
    }
    const adoptions = new Set<string>()
    for (const { adoptionId } of scope.operations.values()) if (adoptionId) adoptions.add(adoptionId)
    if (scope.promoted) adoptions.add(scope.promoted)
    const owner = persistence
    // Storage serializes these removals behind any already queued promotion.
    const cleanup = Promise.allSettled([owner?.removeDeferred?.(key), ...Array.from(adoptions, id => owner?.remove(key, id))])
      .then(results => results.every(result => result.status === 'fulfilled'))
    scope.retirement = { cleanup, adoptions, reopened: false }
  }
  notifyListeners(deferredDraftListeners, key)
}

subscribeConversationRecordRemoval(event => {
  if (event.kind === 'deleted') {
    const key = normalizeConversationComposerDraftKey(composerDraftKeyForConversation(event.conversationId))
    if (key) retireDeferredDrafts(key)
    return
  }
  const retained = new Set(event.conversationIds)
  for (const key of deferredDraftScopes.keys()) {
    const id = composerDraftConversationId(key)
    if (id !== undefined && !retained.has(id)) retireDeferredDrafts(key)
  }
})

export function subscribeDeferredConversationComposerDrafts(listener: (key: string) => void): () => void {
  deferredDraftListeners.add(listener)
  return () => { deferredDraftListeners.delete(listener) }
}

export async function deferConversationComposerDraft(
  conversationId: string, submissionId: string, content: string, attachments: Attachment[], isCurrent: () => boolean,
): Promise<boolean> {
  return !!await parkConversationComposerDraft(conversationId, submissionId, content, attachments, isCurrent, false)
}

/** Keep a durable recovery copy reserved while the same turn can still auto-dispatch in this process. */
export async function holdQueuedConversationComposerDraft(
  conversationId: string, submissionId: string, content: string, attachments: Attachment[], isCurrent: () => boolean,
): Promise<((committed?: boolean) => void) | undefined> {
  const parked = await parkConversationComposerDraft(conversationId, submissionId, content, attachments, isCurrent, true)
  return parked?.release
}

async function parkConversationComposerDraft(
  conversationId: string, submissionId: string, content: string, attachments: Attachment[], isCurrent: () => boolean, held: boolean,
) {
  const key = normalizeConversationComposerDraftKey(composerDraftKeyForConversation(conversationId))
  const owner = persistence
  if (!key || !owner?.defer || resetStatus.pending || !isCurrent()) return
  const scope = deferredDraftScope(key)
  if (scope.retirement || scope.operations.has(submissionId) || snapshotAcceptedIds(owner, key, true)?.has(submissionId)) return
  const epoch = resetEpoch
  const temporary = attachments.filter(isTemporaryDraftAttachment)
  const operation = { accepted: false, held }
  scope.operations.set(submissionId, operation)
  let saved = false
  const release = (committed = false) => {
    if (scope.operations.get(submissionId) !== operation) return
    scope.operations.delete(submissionId)
    if (!isDeferredDraftCurrent(owner, key, scope, epoch)) return
    if (committed) {
      releaseDeferredFiles(scope, submissionId)
      // The SQLite receipt also suppresses a cold recovery if this cleanup fails.
      void owner.removeDeferred?.(key, submissionId).catch(() => undefined)
    }
    readEpoch += 1
    notifyListeners(deferredDraftListeners, key)
  }
  try {
    await owner.defer(key, submissionId, content, draftDocumentSelections(attachments))
    while (resetBarrier) await resetBarrier
    if (operation.accepted || !isDeferredDraftCurrent(owner, key, scope, epoch)) return
    const current = isCurrent()
    if (!current && !held) return
    if (temporary.length && !scope.temporary.has(submissionId)) {
      scope.temporary.set(submissionId, temporary)
      syncTemporaryDraftUpdateBlocker()
      syncDetachedDraftUnloadWarning()
    }
    if (!current) { release(); return }
    saved = true
    if (!held) notifyListeners(deferredDraftListeners, key)
    return { release }
  } catch {
    return
  } finally {
    if ((!held || !saved) && scope.operations.get(submissionId) === operation) scope.operations.delete(submissionId)
  }
}

// A replacement can omit a parked draft that was written by a previous process.
// Check that such cold records still belong to a canonical conversation before use.
async function hasDeferredDraftConversation(key: string): Promise<boolean> {
  const id = composerDraftConversationId(key)
  return id === undefined || !isConversationStorePersistenceBound() || !!await loadConversationRecord(id)
}

export async function loadDeferredConversationComposerDraft(rawKey: string): Promise<ConversationComposerDraftRecord | null> {
  const key = normalizeConversationComposerDraftKey(rawKey)
  const owner = persistence
  if (!key || !owner?.loadDeferred) return null
  const scope = deferredDraftScope(key)
  const epoch = resetEpoch
  for (;;) {
    while (resetBarrier) await resetBarrier
    if (!isDeferredDraftCurrent(owner, key, scope, epoch) || isConversationStoreRestoreBlocked()) return null
    const revision = readEpoch
    const restoreRevision = getConversationStoreRestoreRevision()
    const accepted = snapshotAcceptedIds(owner, key, true)
    let record: ConversationComposerDraftRecord | null
    try {
      record = await owner.loadDeferred(key)
      // A portable replacement can omit the ID temporarily or indefinitely.
      // Absence stops recovery but does not authorize deleting a saved draft.
      if (record && !await hasDeferredDraftConversation(key)) return null
    } catch (error) {
      if (!isDeferredDraftCurrent(owner, key, scope, epoch)) return null
      if (revision !== readEpoch) continue
      if (restoreRevision !== getConversationStoreRestoreRevision() || isConversationStoreRestoreBlocked()) return null
      throw error
    }
    if (!isDeferredDraftCurrent(owner, key, scope, epoch)) return null
    if (revision !== readEpoch) continue
    if (restoreRevision !== getConversationStoreRestoreRevision() || isConversationStoreRestoreBlocked()) return null
    return record?.submissionId && !accepted?.has(record.submissionId)
      && !scope.operations.get(record.submissionId)?.held ? record : null
  }
}

export async function promoteDeferredConversationComposerDraft(rawKey: string, submissionId: string, adoptionId: string): Promise<{
  record: ConversationComposerDraftRecord; attachments: Attachment[]
} | null> {
  const key = normalizeConversationComposerDraftKey(rawKey)
  const owner = persistence
  if (!key || !owner?.promoteDeferred || resetStatus.pending || isConversationStoreRestoreBlocked()
    || !adoptionId || adoptionId === submissionId) return null
  const promoteDeferred = owner.promoteDeferred
  const scope = deferredDraftScope(key)
  const epoch = resetEpoch
  const restoreRevision = getConversationStoreRestoreRevision()
  if (scope.retirement) return null
  const existing = scope.operations.get(submissionId)
  if (existing) {
    // A new editor must read the committed result before retrying this submission.
    if (existing.promotion) await existing.promotion
    return null
  }
  const operation: DeferredDraftOperation = { adoptionId, accepted: false }
  scope.operations.set(submissionId, operation)
  const promotion = Promise.resolve().then(async () => {
    try {
      if (!await hasDeferredDraftConversation(key)) return null
      if (operation.accepted || !isDeferredDraftCurrent(owner, key, scope, epoch) || resetStatus.pending
        || restoreRevision !== getConversationStoreRestoreRevision() || isConversationStoreRestoreBlocked()
        || snapshotAcceptedIds(owner, key, true)?.has(submissionId)) return null
      const record = await promoteDeferred.call(owner, key, submissionId, snapshotAcceptedIds(owner, key), adoptionId)
      while (resetBarrier) await resetBarrier
      if (operation.accepted || !isDeferredDraftCurrent(owner, key, scope, epoch)
        || record?.submissionId !== adoptionId) return null
      // The durable move may already have finished, but its old editor can no
      // longer publish that result after the portable restore barrier changes.
      scope.promoted = adoptionId
      const temporary = scope.temporary.get(submissionId) ?? []
      // The durable promotion can outlive its editor. Preserve only its local files;
      // the next editor reads the durable text and document selections normally.
      const existingRecovery = readConversationDraftRecovery(key)
      if (temporary.length && !existingRecovery) retainConversationDraftRecovery(key, {
        attachments: temporary, submissionId: adoptionId, ...(canWarnOnWebUnload() ? { warnOnWebUnload: true } : {}),
      })
      releaseDeferredFiles(scope, submissionId)
      notifyListeners(deferredDraftListeners, key)
      if (restoreRevision !== getConversationStoreRestoreRevision() || isConversationStoreRestoreBlocked()) return null
      return { record, attachments: [...restoreDraftDocumentSelections(record.documents), ...temporary] }
    } catch (error) {
      while (resetBarrier) await resetBarrier
      if (!isDeferredDraftCurrent(owner, key, scope, epoch)) return null
      throw error
    } finally {
      scope.operations.delete(submissionId)
    }
  })
  operation.promotion = promotion
  return promotion
}

export async function loadConversationComposerDraft(
  rawKey: string,
): Promise<ConversationComposerDraftRecord | null> {
  const key = normalizeConversationComposerDraftKey(rawKey)
  if (!key) return null
  for (;;) {
    while (resetBarrier) await resetBarrier
    const owner = requirePersistence()
    const epoch = readEpoch
    const retirement = deferredDraftScopes.get(key)?.retirement
    const restoreRevision = retirement && getConversationStoreRestoreRevision()
    const acceptedAtStart = snapshotAcceptedIds(owner, key)
    let cleaned = false
    let record: ConversationComposerDraftRecord | null
    try {
      if (retirement) {
        // Portable restore writes the canonical repository directly, without a replacement event.
        if (!isConversationStorePersistenceBound() || isConversationStoreRestoreBlocked()) return null
        cleaned = await retirement.cleanup
        const id = composerDraftConversationId(key)
        const exists = id !== undefined && !!await loadConversationRecord(id)
        if (owner !== persistence) throw new Error('draft_owner_changed')
        if (epoch !== readEpoch) continue
        if (!exists || restoreRevision !== getConversationStoreRestoreRevision() || isConversationStoreRestoreBlocked()) return null
      }
      record = await owner.load(key)
    } catch (error) {
      if (owner === persistence && epoch !== readEpoch) continue
      throw error
    }
    if (owner !== persistence) throw new Error('draft_owner_changed')
    if (epoch !== readEpoch) continue
    if (retirement) {
      if (restoreRevision !== getConversationStoreRestoreRevision() || isConversationStoreRestoreBlocked()) return null
      retirement.reopened = true
      // A durable generation fences any residue when storage cleanup failed.
      if ((cleaned || owner.tracksRecoveryGeneration) && deferredDraftScopes.get(key)?.retirement === retirement) deferredDraftScopes.delete(key)
      if (record?.submissionId && retirement.adoptions.has(record.submissionId)) return null
    }
    if (record?.submissionId && acceptedAtStart?.has(record.submissionId)) {
      void retryAcceptedDraftCleanup(owner, key, record.submissionId)
      return null
    }
    return record
  }
}

export function saveConversationComposerDraft(
  key: string,
  content: string,
  documents?: readonly ConversationComposerDraftDocument[],
  submissionId?: string,
  expectedBase?: ConversationComposerDraftExpectedBase,
  committedBase?: ConversationComposerDraftWriteGuard,
): Promise<void> {
  if (resetStatus.pending) return Promise.reject(new Error('draft_reset_in_progress'))
  return writeConversationComposerDraft(requirePersistence(), key, content, documents, submissionId, expectedBase, committedBase)
}

function writeConversationComposerDraft(
  owner: ConversationComposerDraftPersistence,
  key: string,
  content: string,
  documents?: readonly ConversationComposerDraftDocument[],
  submissionId?: string,
  expectedBase?: ConversationComposerDraftExpectedBase,
  committedBase?: ConversationComposerDraftWriteGuard,
): Promise<void> {
  const excluded = snapshotDraftMergeExclusions(owner, key)
  if (committedBase) return owner.save(key, content, undefined, documents, submissionId, excluded, expectedBase, committedBase)
    .then(() => { if (excluded) forgetAcceptedIds(owner, key, excluded, submissionId) })
  if (expectedBase !== undefined) return owner.save(key, content, undefined, documents, submissionId, excluded, expectedBase)
    .then(() => { if (excluded) forgetAcceptedIds(owner, key, excluded, submissionId) })
  if (excluded) return owner.save(key, content, undefined, documents, submissionId, excluded)
    .then(() => { forgetAcceptedIds(owner, key, excluded, submissionId) })
  if (submissionId !== undefined) return owner.save(key, content, undefined, documents, submissionId)
  return documents === undefined ? owner.save(key, content) : owner.save(key, content, undefined, documents)
}

export function removeConversationComposerDraft(key: string, expectedSubmissionId?: string): Promise<void> {
  if (resetStatus.pending) return Promise.reject(new Error('draft_reset_in_progress'))
  return expectedSubmissionId === undefined ? requirePersistence().remove(key) : requirePersistence().remove(key, expectedSubmissionId)
}

function requirePersistence(): ConversationComposerDraftPersistence {
  if (!persistence) throw new Error(CONVERSATION_COMPOSER_DRAFT_PERSISTENCE_UNINITIALIZED_ERROR)
  return persistence
}

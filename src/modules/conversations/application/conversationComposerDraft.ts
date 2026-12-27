import { isSavedDocumentIdentity } from '@/core'
import { CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT, isSavedDocumentAttachmentId } from '../domain/conversationTextAttachments'

export const CONVERSATION_COMPOSER_DRAFT_SCHEMA = 'islemind.composer-drafts.v1' as const
const SCOPED_DRAFT_SCHEMA = 'islemind.composer-drafts.scoped.v1'
export const CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH = 50_000
export const CONVERSATION_COMPOSER_DRAFT_MAX_KEY_LENGTH = 128
export const CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS = 24
export const CONVERSATION_COMPOSER_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1_000
export const CONVERSATION_COMPOSER_SUBMISSION_ID_PREFIX = 'composer-'
const MAX_DEFERRED_DRAFTS = 24

// Setup has no conversation ID. Preserve its historical key and escape actual IDs
// in the same namespace, including IDs which already look like escaped keys.
export const SETUP_COMPOSER_DRAFT_KEY = '__setup__'
const CONVERSATION_PREFIX = '__chat__:'

export function composerDraftKeyForConversation(id: string): string {
  return id === SETUP_COMPOSER_DRAFT_KEY || id.startsWith(CONVERSATION_PREFIX) ? CONVERSATION_PREFIX + id : id
}

export function composerDraftConversationId(key: string): string | undefined {
  if (key === SETUP_COMPOSER_DRAFT_KEY) return undefined
  return key.startsWith(CONVERSATION_PREFIX) ? key.slice(CONVERSATION_PREFIX.length) : key
}

export interface ConversationComposerDraftRecord {
  key: string
  content: string
  updatedAt: number
  documents?: ConversationComposerDraftDocument[]
  submissionId?: string
  /** Local deletion generation of the conversation that owns this draft. */
  recoveryGeneration?: string
}

export interface ConversationComposerDraftOwner {
  generation: string
  acceptsUnversionedPrimary: boolean
}

/** A selection of an existing local document, not its body or send-time snapshot. */
export interface ConversationComposerDraftDocument {
  id: string
  documentId: string
  name: string
}

export type ConversationComposerDraftBase = Pick<ConversationComposerDraftRecord, 'content' | 'documents' | 'submissionId'> | null

/** A restored editor shares this guard across its queued writes, including retries after unmount. */
export class ConversationComposerDraftWriteGuard {
  private retired = false

  constructor(private snapshot: ConversationComposerDraftBase) {}

  get base(): ConversationComposerDraftBase { return this.retired ? null : this.snapshot }

  commit(snapshot: ConversationComposerDraftBase): void {
    this.snapshot = snapshot
    this.retired = false
  }

  retireSubmission(id: string): void {
    if (this.snapshot?.submissionId === id) this.retired = true
  }

  isRetiredSubmission(record: ConversationComposerDraftRecord | undefined): boolean {
    return this.retired && matchesConversationComposerDraftBase(record, this.snapshot)
  }
}

export type ConversationComposerDraftExpectedBase = ConversationComposerDraftBase | ConversationComposerDraftWriteGuard

export function matchesConversationComposerDraftBase(
  current: ConversationComposerDraftRecord | undefined | null,
  expected: ConversationComposerDraftBase,
): boolean {
  if (!current || !expected) return !current && expected === null
  return current.content === expected.content && current.submissionId === expected.submissionId
    && JSON.stringify(current.documents ?? []) === JSON.stringify(expected.documents ?? [])
}

export class ConversationComposerDraftConflictError extends Error {
  constructor() { super('draft_base_changed') }
}

export interface ConversationComposerDraftEnvelope {
  schema: typeof CONVERSATION_COMPOSER_DRAFT_SCHEMA | typeof SCOPED_DRAFT_SCHEMA
  drafts: readonly ConversationComposerDraftRecord[]
  deferredDrafts?: readonly ConversationComposerDraftRecord[]
}

export interface ConversationComposerDraftStoragePort {
  read(): Promise<unknown | null>
  write(envelope: ConversationComposerDraftEnvelope): Promise<void>
  remove(): Promise<void>
  runExclusive?<Result>(work: () => Promise<Result>): Promise<Result>
}

/** The append reports whether the same locked merge excluded the local files. */
type DraftAppendFiles = { readonly submissionId: string; excluded: boolean }

export interface ConversationComposerDraftPersistence {
  readonly tracksRecoveryGeneration?: boolean
  append?(key: string, addition: string, ignoredSubmissionIds?: ReadonlySet<string>, files?: DraftAppendFiles): Promise<void>
  load(key: string): Promise<ConversationComposerDraftRecord | null>
  save(
    key: string,
    content: string,
    updatedAt?: number,
    documents?: readonly ConversationComposerDraftDocument[],
    submissionId?: string,
    ignoredSubmissionIds?: ReadonlySet<string>,
    expectedBase?: ConversationComposerDraftExpectedBase,
    /** Record the exact commit for a later retry, without requiring a match for this save. */
    committedBase?: ConversationComposerDraftWriteGuard,
  ): Promise<void>
  remove(key: string, expectedSubmissionId?: string): Promise<void>
  defer?(key: string, submissionId: string, content: string, documents: readonly ConversationComposerDraftDocument[]): Promise<void>
  loadDeferred?(key: string): Promise<ConversationComposerDraftRecord | null>
  promoteDeferred?(key: string, submissionId: string, ignoredSubmissionIds?: ReadonlySet<string>, adoptionId?: string): Promise<ConversationComposerDraftRecord | null>
  removeDeferred?(key: string, expectedSubmissionId?: string): Promise<void>
  clear(): Promise<void>
}

type DeferredDraft = ConversationComposerDraftRecord & { submissionId: string }
type DraftRecords = { drafts: ReadonlyMap<string, ConversationComposerDraftRecord>; deferredDrafts: readonly DeferredDraft[] }

interface ManagedComposerDraftPersistence extends ConversationComposerDraftPersistence {
  openTemporary(key: string): void
  finishTemporary(key: string, saved: boolean): Promise<void>
}

function draftMergeBase(
  record: ConversationComposerDraftRecord | undefined,
  ignoredSubmissionIds: ReadonlySet<string> | undefined,
): ConversationComposerDraftRecord | undefined {
  return record?.submissionId !== undefined && ignoredSubmissionIds?.has(record.submissionId) ? undefined : record
}

export function createConversationComposerDraftPersistence(dependencies: {
  storage: ConversationComposerDraftStoragePort
  now?: () => number
  hasAcceptedSubmission?: (draftKey: string, submissionId: string) => Promise<boolean>
  readDraftOwner?: (draftKey: string) => Promise<ConversationComposerDraftOwner | null>
  /** Optional bulk lookup for eviction. Missing keys still use readDraftOwner. */
  readDraftOwners?: (keys: readonly string[]) => Promise<ReadonlyMap<string, ConversationComposerDraftOwner | null>>
  onTemporaryInputChange?: (hasInput: boolean) => void
}): ManagedComposerDraftPersistence {
  const now = dependencies.now ?? Date.now
  const readDraftOwner = dependencies.readDraftOwner
  const readRecoveryGeneration = readDraftOwner && (async (key: string) => (await readDraftOwner(key))?.generation ?? null)
  let records: DraftRecords | undefined
  let loading: Promise<DraftRecords> | undefined
  let mutationTail: Promise<void> = Promise.resolve()
  // An unsent branch or scene has no durable conversation to reopen. Keep its
  // editor across route changes without evicting a real chat's saved draft.
  const temporary = new Map<string, { record?: ConversationComposerDraftRecord; saved: boolean }>()

  function syncTemporaryInput() {
    dependencies.onTemporaryInputChange?.([...temporary.values()].some(editor => !!editor.record))
  }

  async function readRecords(): Promise<DraftRecords> {
    const raw = await dependencies.storage.read()
    const { drafts, deferredDrafts } = normalizeDraftEnvelope(raw, now())
    return { drafts: new Map(drafts.map(record => [record.key, record])), deferredDrafts }
  }

  async function currentRecords(): Promise<DraftRecords> {
    // Another tab can commit while this runtime is idle. Read under the shared lock before mutating.
    if (dependencies.storage.runExclusive) return readRecords()
    if (records) return records
    loading ??= readRecords().then(snapshot => { records = snapshot; return snapshot }).finally(() => { loading = undefined })
    return loading
  }

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutationTail.then(operation, operation)
    mutationTail = result.then(() => undefined, () => undefined)
    return result
  }

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    return dependencies.storage.runExclusive?.(operation) ?? operation()
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    return serialize(() => exclusive(operation))
  }

  function activeDeferred(records: DraftRecords): readonly DeferredDraft[] {
    const cutoff = now() - CONVERSATION_COMPOSER_DRAFT_TTL_MS
    return records.deferredDrafts.filter(record => record.updatedAt >= cutoff)
  }

  async function persist(next: DraftRecords, editedKey?: string): Promise<void> {
    const drafts = [...next.drafts.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt || left.key.localeCompare(right.key))
      .slice(0, CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS)
    const edited = editedKey === undefined ? undefined : next.drafts.get(editedKey)
    // Reserve a slot for the acknowledged edit, even when timestamps tie.
    if (edited && !drafts.includes(edited)) drafts[drafts.length - 1] = edited
    const deferredDrafts = activeDeferred(next)
    // Older tabs must reject an escaped key rather than take it for another chat's ID.
    const scoped = drafts.some(hasEscapedKey) || deferredDrafts.some(hasEscapedKey)
    if (drafts.length || deferredDrafts.length) await dependencies.storage.write({
      schema: scoped ? SCOPED_DRAFT_SCHEMA : CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts,
      ...(deferredDrafts.length ? { deferredDrafts } : {}) })
    else await dependencies.storage.remove()
    if (!dependencies.storage.runExclusive) records = { drafts: new Map(drafts.map(record => [record.key, record])), deferredDrafts }
  }

  async function wasAccepted(record: ConversationComposerDraftRecord | undefined): Promise<boolean> {
    if (!record?.submissionId || !dependencies.hasAcceptedSubmission) return false
    return dependencies.hasAcceptedSubmission(record.key, record.submissionId)
  }

  async function isRetiredRecovery(record: ConversationComposerDraftRecord | undefined): Promise<boolean> {
    return record?.recoveryGeneration !== undefined && readRecoveryGeneration !== undefined
      && await readRecoveryGeneration(record.key) !== record.recoveryGeneration
  }

  function matchesPrimaryOwner(record: ConversationComposerDraftRecord, owner: ConversationComposerDraftOwner | null): boolean {
    if (!owner) return false
    return record.recoveryGeneration === undefined ? owner.acceptsUnversionedPrimary : record.recoveryGeneration === owner.generation
  }

  function captureDraftOwner(key: string) {
    // Work queued before deletion must not adopt a newly restored conversation with the same ID.
    const admission = readDraftOwner?.(key)
    void admission?.catch(() => undefined)
    return admission
  }

  async function reclaimableDrafts(
    candidates: readonly ConversationComposerDraftRecord[], matchesOwner: typeof matchesPrimaryOwner,
  ) {
    const retired = new Set<ConversationComposerDraftRecord>()
    if (readDraftOwner) {
      const keys = [...new Set(candidates.map(record => record.key))]
      const owners = new Map(await dependencies.readDraftOwners?.(keys))
      for (const key of keys) {
        if (!owners.has(key)) owners.set(key, await readDraftOwner(key))
      }
      for (const record of candidates) {
        if (!matchesOwner(record, owners.get(record.key) ?? null)) retired.add(record)
      }
    }
    // A crash can leave a committed submission in either lane. Each write needs only one free slot.
    if (!retired.size && dependencies.hasAcceptedSubmission) {
      for (const record of candidates) {
        if (record.submissionId && await wasAccepted(record)) {
          retired.add(record)
          break
        }
      }
    }
    return retired
  }

  async function preparePrimaryWrite(drafts: Map<string, ConversationComposerDraftRecord>, key: string, generation?: string) {
    if (drafts.size > CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS) {
      const others = [...drafts.values()].filter(record => record.key !== key)
      for (const record of await reclaimableDrafts(others, matchesPrimaryOwner)) drafts.delete(record.key)
    }
    // Deletion may also have overtaken this edit while checking the other drafts.
    return !readDraftOwner || generation === (await readDraftOwner(key))?.generation
  }

  async function resolveMergeBase(
    record: ConversationComposerDraftRecord | undefined, ignoredIds?: ReadonlySet<string>, owner?: ConversationComposerDraftOwner,
  ): Promise<{ base?: ConversationComposerDraftRecord; accepted?: ConversationComposerDraftRecord }> {
    const candidate = draftMergeBase(record, ignoredIds)
    if (!candidate || (readDraftOwner && !matchesPrimaryOwner(candidate, owner ?? await readDraftOwner(candidate.key)))) return {}
    return await wasAccepted(candidate) ? { accepted: candidate } : { base: candidate }
  }

  async function promoteTemporary(key: string): Promise<void> {
    const editor = temporary.get(key)
    if (!editor?.saved) return
    const { record } = editor
    if (record && !await wasAccepted(record) && !await isRetiredRecovery(record)) {
      const current = await currentRecords()
      // A newer tab may already have edited the newly saved conversation.
      if (!current.drafts.has(key)) {
        const drafts = new Map(current.drafts).set(key, record)
        if (await preparePrimaryWrite(drafts, key, record.recoveryGeneration)) await persist({ ...current, drafts }, key)
      }
    }
    temporary.delete(key)
    syncTemporaryInput()
  }

  function primaryForMutation(key: string): DraftRecords | Promise<DraftRecords> {
    const editor = temporary.get(key)
    if (!editor) return currentRecords()
    if (editor.saved) return promoteTemporary(key).then(currentRecords)
    return { drafts: new Map(editor.record ? [[key, editor.record]] : []), deferredDrafts: [] }
  }

  function persistPrimary(next: DraftRecords, key: string) {
    const editor = temporary.get(key)
    if (!editor) return persist(next, key)
    editor.record = next.drafts.get(key)
    syncTemporaryInput()
  }

  return Object.freeze({
    openTemporary(key: string) {
      if (!temporary.has(key)) temporary.set(key, { saved: false })
    },
    finishTemporary(key: string, saved: boolean) {
      return serialize(async () => {
        const editor = temporary.get(key)
        if (!saved || !editor?.record) {
          temporary.delete(key)
          syncTemporaryInput()
          return
        }
        // A lock or storage failure leaves the transfer pending for the next read or edit.
        editor.saved = true
        await exclusive(() => promoteTemporary(key))
      })
    },
    ...(readRecoveryGeneration ? { tracksRecoveryGeneration: true } : {}),
    append(key: string, addition: string, ignoredSubmissionIds?: ReadonlySet<string>, files?: DraftAppendFiles): Promise<void> {
      const normalizedKey = normalizeConversationComposerDraftKey(key)
      if (!normalizedKey) return Promise.reject(new TypeError('invalid_draft_key'))
      const admission = captureDraftOwner(normalizedKey)
      return enqueue(async () => {
        const owner = await admission
        if (owner === null) throw new Error('draft_owner_changed')
        const current = await primaryForMutation(normalizedKey)
        const drafts = new Map(current.drafts)
        const stored = drafts.get(normalizedKey)
        const { base: previous } = await resolveMergeBase(stored, ignoredSubmissionIds, owner)
        // A photo-only message has no stored text to check. Query its receipt under the same lock.
        const excludeFiles = files && (files.submissionId === stored?.submissionId
          ? !previous
          : ignoredSubmissionIds?.has(files.submissionId) || await dependencies.hasAcceptedSubmission?.(normalizedKey, files.submissionId))
        drafts.set(normalizedKey, { key: normalizedKey, content: appendConversationDraftText(previous?.content ?? '', addition), updatedAt: now(),
          ...(previous?.documents ? { documents: previous.documents } : {}), ...(owner ? { recoveryGeneration: owner.generation } : {}) })
        if (!await preparePrimaryWrite(drafts, normalizedKey, owner?.generation)) throw new Error('draft_owner_changed')
        await persistPrimary({ ...current, drafts }, normalizedKey)
        if (files) files.excluded = !!excludeFiles
      })
    },
    async load(key: string): Promise<ConversationComposerDraftRecord | null> {
      const normalizedKey = normalizeConversationComposerDraftKey(key)
      if (!normalizedKey) return null
      // A cold source append may still be committing when its composer mounts.
      // Hydrate only after earlier mutations have committed or rolled back.
      for (;;) {
        const pending = mutationTail
        await pending
        const editor = temporary.get(normalizedKey)
        if (editor?.saved) {
          await enqueue(() => promoteTemporary(normalizedKey))
          continue
        }
        const record = editor ? editor.record : (await currentRecords()).drafts.get(normalizedKey)
        let retired: boolean
        let accepted: boolean
        try {
          accepted = await wasAccepted(record)
          retired = !accepted && !!record && !!readDraftOwner && !matchesPrimaryOwner(record, await readDraftOwner(normalizedKey))
        } catch (error) {
          if (pending !== mutationTail) continue
          // Do not restore an uncertain submission as ready to send again.
          throw error
        }
        if (pending !== mutationTail) continue
        if (retired) return null
        if (record?.submissionId && accepted) {
          const submissionId = record.submissionId
          const cleanup = enqueue(async () => {
            const current = await primaryForMutation(normalizedKey)
            const drafts = new Map(current.drafts)
            if (drafts.get(normalizedKey)?.submissionId !== submissionId) return false
            drafts.delete(normalizedKey)
            await persistPrimary({ ...current, drafts }, normalizedKey)
            return true
          }).catch(() => true) // A cleanup failure does not make the confirmed submission a draft again.
          const cleanupTail = mutationTail
          // Another tab can replace the draft while the message lookup is in flight.
          if (!(await cleanup) || cleanupTail !== mutationTail) continue
          return null
        }
        return record ? copyDraft(record) : null
      }
    },

    save(
      key: string,
      content: string,
      updatedAt = now(),
      documents?: readonly ConversationComposerDraftDocument[],
      submissionId?: string,
      ignoredSubmissionIds?: ReadonlySet<string>,
      expectedBase?: ConversationComposerDraftExpectedBase,
      committedBase?: ConversationComposerDraftWriteGuard,
    ): Promise<void> {
      const normalizedKey = normalizeConversationComposerDraftKey(key)
      const selections = documents === undefined ? undefined : normalizeConversationComposerDraftDocuments(documents)
      if (documents !== undefined && selections?.length !== documents.length) return Promise.reject(new TypeError('invalid_draft_documents'))
      if (!normalizedKey) return Promise.resolve()
      // A rejected draft must never masquerade as a successful, shortened save.
      if (content.length > CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH) return Promise.reject(new TypeError('draft_content_too_large'))
      const admission = captureDraftOwner(normalizedKey)
      return enqueue(async () => {
        const owner = await admission
        if (owner === null) throw new Error('draft_owner_changed')
        const current = await primaryForMutation(normalizedKey)
        const drafts = new Map(current.drafts)
        const normalizedContent = normalizeConversationComposerDraftContent(content)
        const previous = drafts.get(normalizedKey)
        const guardedWrite = expectedBase instanceof ConversationComposerDraftWriteGuard
        const { base: candidate, accepted } = expectedBase !== undefined || (selections === undefined && previous?.documents)
          ? await resolveMergeBase(previous, ignoredSubmissionIds, owner) : {}
        // A receipt can also arrive while this write is waiting behind another draft.
        const requiredBase = guardedWrite ? expectedBase.base : expectedBase
        const base = guardedWrite && expectedBase.isRetiredSubmission(candidate) ? undefined : candidate
        // A receipt can precede the editor notification. The exact submitted snapshot still
        // proves ownership of a later edit, but must never supply its document selections.
        const comparable = guardedWrite && requiredBase?.submissionId && !submissionId ? base ?? accepted : base
        if (requiredBase !== undefined && !matchesConversationComposerDraftBase(comparable, requiredBase)) {
          throw new ConversationComposerDraftConflictError()
        }
        const nextDocuments = selections ?? base?.documents ?? []
        if (!normalizedContent.trim() && !nextDocuments.length) {
          drafts.delete(normalizedKey)
        } else {
          drafts.set(normalizedKey, {
            key: normalizedKey,
            content: normalizedContent,
            updatedAt: normalizeConversationComposerDraftTimestamp(updatedAt, now()),
            ...(nextDocuments.length ? { documents: nextDocuments } : {}),
            ...(submissionId ? { submissionId } : {}),
            ...(owner ? { recoveryGeneration: owner.generation } : {}),
          })
        }
        if (!await preparePrimaryWrite(drafts, normalizedKey, owner?.generation)) throw new Error('draft_owner_changed')
        await persistPrimary({ ...current, drafts }, normalizedKey)
        if (guardedWrite) expectedBase.commit(drafts.get(normalizedKey) ?? null)
        committedBase?.commit(drafts.get(normalizedKey) ?? null)
      })
    },

    remove(key: string, expectedSubmissionId?: string): Promise<void> {
      return enqueue(async () => {
        const normalizedKey = normalizeConversationComposerDraftKey(key)
        if (!normalizedKey) return
        const current = await primaryForMutation(normalizedKey)
        if (expectedSubmissionId !== undefined && current.drafts.get(normalizedKey)?.submissionId !== expectedSubmissionId) return
        const drafts = new Map(current.drafts)
        drafts.delete(normalizedKey)
        await persistPrimary({ ...current, drafts }, normalizedKey)
      })
    },

    defer(key: string, submissionId: string, content: string, documents: readonly ConversationComposerDraftDocument[]): Promise<void> {
      const normalizedKey = normalizeConversationComposerDraftKey(key)
      if (!normalizedKey || !normalizeSubmissionId(submissionId)) return Promise.reject(new TypeError('invalid_deferred_draft_identity'))
      if (content.length > CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH) return Promise.reject(new TypeError('draft_content_too_large'))
      const selections = normalizeConversationComposerDraftDocuments(documents)
      if (selections.length !== documents.length) return Promise.reject(new TypeError('invalid_draft_documents'))
      if (!content.trim() && !selections.length) return Promise.reject(new TypeError('empty_deferred_draft'))
      // Capture ownership before waiting behind other draft writes. A later
      // backup may restore this ID, but cannot adopt the old queued operation.
      const admission = readRecoveryGeneration?.(normalizedKey)
      void admission?.catch(() => undefined)
      return enqueue(async () => {
        if (temporary.get(normalizedKey)?.saved === false) throw new Error('draft_owner_changed')
        const current = await primaryForMutation(normalizedKey)
        const generation = admission ? await admission : '0'
        if (generation === null || (readRecoveryGeneration && generation !== await readRecoveryGeneration(normalizedKey))) {
          throw new Error('draft_owner_changed')
        }
        const active = activeDeferred(current)
        let deferredDrafts = active.filter(record => record.key !== normalizedKey || (record.recoveryGeneration ?? '0') === generation)
        const alreadyParked = deferredDrafts.some(record => record.key === normalizedKey && record.submissionId === submissionId)
        const matchesPrimary = current.drafts.get(normalizedKey)?.submissionId === submissionId
        if (alreadyParked && !matchesPrimary && active.length === deferredDrafts.length) return
        if (!alreadyParked && deferredDrafts.length >= MAX_DEFERRED_DRAFTS) {
          const retired = await reclaimableDrafts(deferredDrafts, (record, owner) => (record.recoveryGeneration ?? '0') === owner?.generation)
          if (readRecoveryGeneration && generation !== await readRecoveryGeneration(normalizedKey)) throw new Error('draft_owner_changed')
          if (!retired.size) throw new Error('deferred_draft_limit_reached')
          deferredDrafts = deferredDrafts.filter(record => !retired.has(record))
        }
        const drafts = new Map(current.drafts)
        if (matchesPrimary) drafts.delete(normalizedKey)
        await persist({ drafts, deferredDrafts: alreadyParked ? deferredDrafts : [...deferredDrafts, {
          key: normalizedKey, submissionId, content, updatedAt: now(), ...(selections.length ? { documents: selections } : {}),
          ...(readRecoveryGeneration ? { recoveryGeneration: generation } : {}),
        }] })
        if (readRecoveryGeneration && generation !== await readRecoveryGeneration(normalizedKey)) throw new Error('draft_owner_changed')
      })
    },

    loadDeferred(key: string): Promise<ConversationComposerDraftRecord | null> {
      return enqueue(async () => {
        const normalizedKey = normalizeConversationComposerDraftKey(key)
        if (!normalizedKey || temporary.get(normalizedKey)?.saved === false) return null
        const current = await currentRecords()
        const active = activeDeferred(current)
        if (!active.some(record => record.key === normalizedKey)) return null
        const generation = readRecoveryGeneration ? await readRecoveryGeneration(normalizedKey) : '0'
        if (generation === null) return null
        const deferredDrafts = [...active]
        let record: DeferredDraft | undefined
        for (;;) {
          const index = deferredDrafts.findIndex(item => item.key === normalizedKey && (item.recoveryGeneration ?? '0') === generation)
          record = deferredDrafts[index]
          if (!record || !await wasAccepted(record)) break
          deferredDrafts.splice(index, 1)
        }
        if (deferredDrafts.length < active.length) await persist({ ...current, deferredDrafts })
        if (record && readRecoveryGeneration && generation !== await readRecoveryGeneration(normalizedKey)) return null
        return record ? copyDraft(record) : null
      })
    },

    promoteDeferred(key: string, submissionId: string, ignoredSubmissionIds?: ReadonlySet<string>, adoptionId = submissionId): Promise<ConversationComposerDraftRecord | null> {
      return enqueue(async () => {
        const normalizedKey = normalizeConversationComposerDraftKey(key)
        if (!normalizedKey || !normalizeSubmissionId(submissionId) || !normalizeSubmissionId(adoptionId)) return null
        if (temporary.get(normalizedKey)?.saved === false) return null
        const current = await primaryForMutation(normalizedKey)
        const deferredDrafts = [...activeDeferred(current)]
        if (!deferredDrafts.some(record => record.key === normalizedKey)) return null
        const generation = readRecoveryGeneration ? await readRecoveryGeneration(normalizedKey) : '0'
        if (generation === null) return null
        const index = deferredDrafts.findIndex(record => record.key === normalizedKey && (record.recoveryGeneration ?? '0') === generation)
        const parked = deferredDrafts[index]
        if (!parked || parked.submissionId !== submissionId) return null
        deferredDrafts.splice(index, 1)
        // A local queue acknowledgement can retire the primary, but does not confirm the parked turn was written.
        if (await wasAccepted(parked)) {
          await persist({ ...current, deferredDrafts })
          return null
        }
        const { base } = await resolveMergeBase(current.drafts.get(normalizedKey), ignoredSubmissionIds)
        if (base) return null
        const adopted = { ...parked, submissionId: adoptionId, ...(readRecoveryGeneration ? { recoveryGeneration: generation } : {}) }
        const drafts = new Map(current.drafts).set(normalizedKey, adopted)
        if (!await preparePrimaryWrite(drafts, normalizedKey, generation)) return null
        await persist({ drafts, deferredDrafts }, normalizedKey)
        if (await isRetiredRecovery(adopted)) return null
        return copyDraft(adopted)
      })
    },

    removeDeferred(key: string, expectedSubmissionId?: string): Promise<void> {
      return enqueue(async () => {
        const normalizedKey = normalizeConversationComposerDraftKey(key)
        if (!normalizedKey || temporary.get(normalizedKey)?.saved === false) return
        const current = await currentRecords()
        const deferredDrafts = current.deferredDrafts.filter(record => record.key !== normalizedKey
          || (expectedSubmissionId !== undefined && record.submissionId !== expectedSubmissionId))
        if (deferredDrafts.length !== current.deferredDrafts.length) await persist({ ...current, deferredDrafts })
      })
    },

    clear(): Promise<void> {
      return enqueue(async () => {
        // A reset can race with the first hydration read. Let that read settle
        // before replacing the in-memory snapshot, otherwise it could resurrect
        // records after the storage key has been removed.
        if (loading) {
          try {
            await loading
          } catch {
            // The reset still owns the authoritative removal below.
          }
        }
        await dependencies.storage.remove()
        for (const [key, editor] of temporary) {
          if (editor.saved) temporary.delete(key)
          else editor.record = undefined
        }
        syncTemporaryInput()
        records = { drafts: new Map(), deferredDrafts: [] }
      })
    },
  })
}

export function normalizeConversationComposerDraftEnvelope(
  raw: unknown,
  now: number,
): readonly ConversationComposerDraftRecord[] {
  return normalizeDraftEnvelope(raw, now).drafts
}

function normalizeDraftEnvelope(raw: unknown, now: number) {
  if (raw === null) return { drafts: [], deferredDrafts: [] }
  const candidate = typeof raw === 'object' ? raw as { schema?: unknown; drafts?: unknown; deferredDrafts?: unknown } : undefined
  if (!candidate || (candidate.schema !== CONVERSATION_COMPOSER_DRAFT_SCHEMA && candidate.schema !== SCOPED_DRAFT_SCHEMA)
    || !Array.isArray(candidate.drafts)
    || (candidate.deferredDrafts !== undefined && !Array.isArray(candidate.deferredDrafts))) {
    throw new TypeError('invalid_draft_envelope')
  }

  const scoped = candidate.schema === SCOPED_DRAFT_SCHEMA
  const unique = new Map<string, ConversationComposerDraftRecord>()
  for (const item of candidate.drafts) {
    const record = normalizeDraft(item, now, scoped)
    if (!record) continue
    const previous = unique.get(record.key)
    if (!previous || record.updatedAt >= previous.updatedAt) unique.set(record.key, record)
  }

  const drafts = [...unique.values()]
    .sort((left, right) => right.updatedAt - left.updatedAt || left.key.localeCompare(right.key))
    .slice(0, CONVERSATION_COMPOSER_DRAFT_MAX_RECORDS)

  const deferredDrafts: DeferredDraft[] = []
  const seen = new Set<string>()
  for (const item of candidate.deferredDrafts ?? []) {
    const record = normalizeDraft(item, now, scoped)
    if (!record?.submissionId) continue
    const identity = JSON.stringify([record.key, record.submissionId])
    if (seen.has(identity)) continue
    if (deferredDrafts.length >= MAX_DEFERRED_DRAFTS) throw new TypeError('deferred_draft_limit_reached')
    seen.add(identity)
    deferredDrafts.push({ ...record, submissionId: record.submissionId })
  }
  return { drafts, deferredDrafts }
}

function hasEscapedKey(record: ConversationComposerDraftRecord): boolean {
  return record.key.startsWith(CONVERSATION_PREFIX)
}

function normalizeDraft(item: unknown, now: number, scoped: boolean): ConversationComposerDraftRecord | undefined {
  if (!item || typeof item !== 'object') return undefined
  const value = item as Partial<ConversationComposerDraftRecord>
  // Unscoped v1 stored raw IDs. Its shared setup key must not migrate into an imported chat.
  const key = scoped || value.key === SETUP_COMPOSER_DRAFT_KEY ? normalizeConversationComposerDraftKey(value.key)
    : isDraftId(value.key) ? composerDraftKeyForConversation(value.key) : null
  const content = normalizeConversationComposerDraftContent(value.content)
  const documents = normalizeConversationComposerDraftDocuments(value.documents)
  if (!key || (!content.trim() && !documents.length) || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return undefined
  const updatedAt = normalizeConversationComposerDraftTimestamp(value.updatedAt, now)
  if (now - updatedAt > CONVERSATION_COMPOSER_DRAFT_TTL_MS) return undefined
  const submissionId = normalizeSubmissionId(value.submissionId)
  const recoveryGeneration = value.recoveryGeneration
  if (recoveryGeneration !== undefined && (typeof recoveryGeneration !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(recoveryGeneration))) return undefined
  return { key, content, updatedAt, ...(documents.length ? { documents } : {}), ...(submissionId ? { submissionId } : {}),
    ...(recoveryGeneration !== undefined ? { recoveryGeneration } : {}) }
}

function normalizeSubmissionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length && value.length <= 128 ? value : undefined
}

function copyDraft(record: ConversationComposerDraftRecord): ConversationComposerDraftRecord {
  return { ...record, ...(record.documents ? { documents: record.documents.map(item => ({ ...item })) } : {}) }
}

function normalizeConversationComposerDraftDocuments(value: unknown): ConversationComposerDraftDocument[] {
  if (!Array.isArray(value)) return []
  const documents: ConversationComposerDraftDocument[] = []
  const ids = new Set<string>()
  const documentIds = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || !isSavedDocumentIdentity(item.documentId) || !isSavedDocumentAttachmentId(item.id, item.documentId)
      || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 240
      || ids.has(item.id) || documentIds.has(item.documentId)) continue
    documents.push({ id: item.id, documentId: item.documentId, name: item.name })
    ids.add(item.id)
    documentIds.add(item.documentId)
    if (documents.length >= CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT) break
  }
  return documents
}

function isDraftId(value: unknown): value is string {
  // Imported conversation IDs are exact storage keys, including any surrounding whitespace.
  return typeof value === 'string' && value.length <= CONVERSATION_COMPOSER_DRAFT_MAX_KEY_LENGTH && !!value.trim()
}

export function normalizeConversationComposerDraftKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = composerDraftConversationId(value)
  return id === undefined || (isDraftId(id) && composerDraftKeyForConversation(id) === value) ? value : null
}

export function normalizeConversationComposerDraftContent(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.slice(0, CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH)
}

function normalizeConversationComposerDraftTimestamp(value: number, now: number): number {
  if (!Number.isFinite(value)) return now
  return Math.min(Math.max(0, value), now)
}

/** Reformat an already accepted excerpt after an edit, even if the draft now exceeds the send limit. */
export function joinConversationDraftText(current: string, addition: string): string {
  return current + (current ? '\n\n' : '') + addition
}

export function appendConversationDraftText(current: string, addition: string): string {
  if (!addition.trim()) throw new TypeError('empty_draft_addition')
  const next = joinConversationDraftText(current, addition)
  if (next.length > CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH) throw new TypeError('draft_addition_too_large')
  return next
}

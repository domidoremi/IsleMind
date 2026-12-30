import type {
  ConversationHistoryPage,
  ConversationHistoryPageInput,
  ConversationHistoryRow,
  ConversationSearchPage,
  ConversationSearchPageInput,
  ConversationStorePersistencePort,
} from '@/modules/conversations'
import type { ProcessTrace } from '@/core'
import type { Conversation } from '@/types/chatContracts'
import { conversationScenePlanRevision, copyConversationScenePlanPreferences, CONVERSATION_SCENE_PLAN_CONFLICT, CONVERSATION_SCENE_PLAN_MISSING } from '@/modules/conversations'

export const CONVERSATION_STORE_PERSISTENCE_UNINITIALIZED_ERROR =
  'conversation_store_persistence_uninitialized'
export const CONVERSATION_STORE_PERSISTENCE_ALREADY_BOUND_ERROR =
  'conversation_store_persistence_already_bound'
export const CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR = 'conversation_restore_write_blocked'

let persistence: ConversationStorePersistencePort | undefined
let mutationTail: Promise<void> = Promise.resolve()
let activeSelectionMutationTail: Promise<void> = Promise.resolve()
let activeSelectionRevision = 0
let restoreInProgress = false
let restorePending = false
let restoreRevision = 0
const cancelOnRestore = new Set<AbortController>()
const restoreListeners = new Set<() => void>()
const pendingRecordDeletions = new Map<string, { count: number; committed: boolean }>()
type PendingConversationRename = { title: string; updatedAt: number; committed: boolean }
const pendingRecordRenames = new Map<string, Set<PendingConversationRename>>()
type PendingConversationUserTurn = {
  messageId: string
  project(conversation: Conversation): Conversation
  committed: boolean
  discarded: boolean
}
const pendingUserTurns = new Map<string, Set<PendingConversationUserTurn>>()

export function hasPendingConversationUserTurn(conversationId: string): boolean {
  return !!pendingUserTurns.get(conversationId)?.size
}
type ConversationRecordRemoval =
  | { kind: 'deleted'; conversationId: string }
  | { kind: 'replaced'; conversationIds: readonly string[] }
const removalListeners = new Set<(event: ConversationRecordRemoval) => void>()
type EditorInvalidationListener = (ids: ReadonlySet<string>, reason: 'restore' | 'discard') => void
const editorInvalidationListeners = new Set<EditorInvalidationListener>()
const recordMutationListeners = new Map<string, Set<() => void>>()

/** UI drafts retire only after the canonical delete/replace has committed. */
export function subscribeConversationRecordRemoval(listener: (event: ConversationRecordRemoval) => void): () => void {
  removalListeners.add(listener)
  return () => { removalListeners.delete(listener) }
}

/** Replacing an editor or discarding an unsent branch does not delete a history record. */
export function subscribeConversationEditorInvalidation(listener: EditorInvalidationListener): () => void {
  editorInvalidationListeners.add(listener)
  return () => { editorInvalidationListeners.delete(listener) }
}

export function notifyConversationEditorInvalidation(ids: ReadonlySet<string>, reason: 'restore' | 'discard' = 'restore'): void {
  for (const listener of editorInvalidationListeners) {
    try { listener(ids, reason) } catch { /* A UI observer cannot turn an editor change into a failure. */ }
  }
}

/** Let in-flight readers detect a write queued before they publish a snapshot. */
export function subscribeConversationRecordMutation(conversationId: string, listener: () => void): () => void {
  const listeners = recordMutationListeners.get(conversationId) ?? new Set<() => void>()
  listeners.add(listener)
  recordMutationListeners.set(conversationId, listeners)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && recordMutationListeners.get(conversationId) === listeners) {
      recordMutationListeners.delete(conversationId)
    }
  }
}

function notifyRecordRemoval(event: ConversationRecordRemoval): void {
  for (const listener of removalListeners) {
    try { listener(event) } catch { /* A UI observer cannot turn a committed delete into a failure. */ }
  }
}

export function bindConversationStorePersistence(
  nextPersistence: ConversationStorePersistencePort,
): void {
  if (!persistence) {
    persistence = nextPersistence
    return
  }
  if (persistence !== nextPersistence) {
    throw new Error(CONVERSATION_STORE_PERSISTENCE_ALREADY_BOUND_ERROR)
  }
}

export function releaseConversationStorePersistence(
  boundPersistence: ConversationStorePersistencePort,
): void {
  if (persistence === boundPersistence) persistence = undefined
}

export function isConversationStorePersistenceBound(): boolean {
  return persistence !== undefined
}

export function isConversationStoreRestoreBlocked(): boolean {
  return restoreInProgress || restorePending
}

export function isConversationStoreRestorePending(): boolean {
  return restorePending
}

export function getConversationStoreRestoreRevision(): number {
  return restoreRevision
}

export function isConversationStoreRevisionCurrent(revision: number): boolean {
  return !isConversationStoreRestoreBlocked() && revision === getConversationStoreRestoreRevision()
}

export function subscribeConversationStoreRestore(listener: () => void): () => void {
  restoreListeners.add(listener)
  return () => { restoreListeners.delete(listener) }
}

function notifyRestoreListeners(): void {
  for (const listener of restoreListeners) {
    try { listener() } catch { /* A UI observer cannot interrupt recovery. */ }
  }
}

/** Bind a caller-owned operation to the current store until it settles. */
export function abortOnConversationStoreRestore(controller: AbortController): () => void {
  if (isConversationStoreRestoreBlocked()) controller.abort()
  else cancelOnRestore.add(controller)
  return () => { cancelOnRestore.delete(controller) }
}

export function captureConversationRestoreWriteGuard(): () => void {
  const revision = getConversationStoreRestoreRevision()
  return () => {
    if (!isConversationStoreRevisionCurrent(revision)) {
      throw new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
    }
  }
}

/** Cancel snapshot reads that only serve a write when restore makes that write invalid. */
export async function readForConversationWrite<Value>(read: (signal: AbortSignal) => Promise<Value>): Promise<Value> {
  const assertRestoreUnchanged = captureConversationRestoreWriteGuard()
  assertRestoreUnchanged()
  const controller = new AbortController()
  const detach = abortOnConversationStoreRestore(controller)
  try {
    return await read(controller.signal)
  } finally {
    detach()
    assertRestoreUnchanged()
  }
}

/** The portable recovery lock is held before draining this queue. Reads remain available for rehydration. */
export async function withConversationStoreRestore<Value>(work: (controls: {
  pending: boolean
  setPending(pending: boolean): void
}) => Promise<Value>): Promise<Value> {
  if (restoreInProgress) throw new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
  restoreInProgress = true
  restoreRevision++
  try {
    for (const controller of cancelOnRestore) controller.abort()
    cancelOnRestore.clear()
    notifyRestoreListeners()
    await mutationTail
    await activeSelectionMutationTail
    return await work({ pending: restorePending, setPending: pending => { restorePending = pending } })
  } finally {
    restoreInProgress = false
    notifyRestoreListeners()
  }
}

export function loadConversationHistoryPage(input?: ConversationHistoryPageInput): Promise<ConversationHistoryPage & {
  pinnedRows?: ConversationHistoryRow[]
}> {
  const boundPersistence = requirePersistence()
  return mutationTail.then(async () => {
    const page = await boundPersistence.loadHistoryPage(input)
    if (input?.cursor || !boundPersistence.loadPinnedHistoryRows) return page
    // Pins outside the first page must not become its cursor or a startup selection.
    const pinnedRows = await boundPersistence.loadPinnedHistoryRows(input?.signal)
    return { ...page, pinnedRows }
  })
}

export function loadConversationHistorySearchPage(input: ConversationSearchPageInput): Promise<ConversationSearchPage> {
  const boundPersistence = requirePersistence()
  return mutationTail.then(() => {
    if (!boundPersistence.loadSearchPage) throw new Error('conversation_search_unavailable')
    return boundPersistence.loadSearchPage(input)
  })
}

export function loadConversationRecord(conversationId: string, signal?: AbortSignal): Promise<Conversation | undefined> {
  const boundPersistence = requirePersistence()
  // An addressed read requested after deletion must observe that queued write.
  return mutationTail.then(() => {
    if (signal?.aborted) return undefined
    return signal ? boundPersistence.loadRecord(conversationId, signal) : boundPersistence.loadRecord(conversationId)
  })
}

function projectCommittedUserTurns(
  conversation: Conversation,
  turns: readonly PendingConversationUserTurn[],
): Conversation {
  return turns.reduce((current, turn) => turn.committed ? turn.project(current) : current, conversation)
}

function capturePendingRenames(conversationId: string): PendingConversationRename[] | undefined {
  const pending = pendingRecordRenames.get(conversationId)
  return pending && [...pending]
}

function projectCommittedRename(conversation: Conversation, renames: readonly PendingConversationRename[] | undefined): Conversation {
  const rename = renames?.findLast(item => item.committed)
  return rename ? { ...conversation, title: rename.title, updatedAt: Math.max(conversation.updatedAt, rename.updatedAt) } : conversation
}

export function saveConversationRecord(conversation: Conversation, options: {
  prepare?: (conversation: Conversation) => Conversation
  draft?: boolean
  discardPendingUserTurns?: true | ReadonlySet<string>
} = {}): Promise<void> {
  if (isConversationStoreRestoreBlocked()) return Promise.reject(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
  const boundPersistence = requirePersistence()
  const deletion = pendingRecordDeletions.get(conversation.id)
  const earlier = [...pendingUserTurns.get(conversation.id) ?? []]
  for (const turn of earlier) {
    if (options.discardPendingUserTurns === true || options.discardPendingUserTurns?.has(turn.messageId)) {
      turn.discarded = true
    }
  }
  // Capture which sends this snapshot follows. Later transcript edits must not
  // change what an earlier snapshot writes, even if neither has executed yet.
  const retained = earlier.filter(turn => !turn.discarded)
  const renames = capturePendingRenames(conversation.id)
  // Late stream/stop snapshots can still be queued for a visible row. Keep
  // them if delete fails, but don't upsert after a delete unless a replacement restored the row.
  return enqueueConversationMutation(async () => {
    if (deletion?.committed || (options.draft && !earlier.some(turn => turn.committed))) return
    const projected = projectCommittedRename(projectCommittedUserTurns(conversation, retained), renames)
    await boundPersistence.saveRecord(options.prepare?.(projected) ?? projected)
  }, conversation.id)
}

/** A Composer submission becomes visible only inside its successful save operation. */
export function saveConversationUserTurn(
  conversation: Conversation,
  messageId: string,
  project: (conversation: Conversation, beforeMessageIds: ReadonlySet<string>) => Conversation,
  prepare: (conversation: Conversation) => Conversation,
  onCommitted: (project: ((conversation: Conversation) => Conversation) | undefined) => void,
): Promise<Conversation> {
  if (isConversationStoreRestoreBlocked()) return Promise.reject(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
  const boundPersistence = requirePersistence()
  const deletion = pendingRecordDeletions.get(conversation.id)
  const pending = pendingUserTurns.get(conversation.id) ?? new Set<PendingConversationUserTurn>()
  const earlier = [...pending].filter(turn => !turn.discarded)
  const renames = capturePendingRenames(conversation.id)
  const beforeMessageIds = new Set([
    ...conversation.messages.map(message => message.id), ...earlier.map(turn => turn.messageId),
  ])
  if (beforeMessageIds.has(messageId) || [...pending].some(turn => turn.messageId === messageId)) {
    return Promise.reject(new Error('conversation_user_message_already_exists'))
  }
  const turn: PendingConversationUserTurn = {
    messageId,
    project: current => project(current, beforeMessageIds),
    committed: false,
    discarded: false,
  }
  pending.add(turn)
  pendingUserTurns.set(conversation.id, pending)
  return enqueueConversationMutation(async () => {
    try {
      if (deletion?.committed) throw new Error('conversation_user_projection_missing')
      const projected = turn.project(projectCommittedRename(projectCommittedUserTurns(conversation, earlier), renames))
      await boundPersistence.saveRecord(prepare(projected))
      turn.committed = true
      try { onCommitted(turn.discarded ? undefined : turn.project) } catch { /* An observer cannot reject a committed send. */ }
      return projected
    } finally {
      pending.delete(turn)
      if (!pending.size) pendingUserTurns.delete(conversation.id)
    }
  }, conversation.id)
}

export function setConversationHistoryPin(
  conversationId: string, pinned: boolean, onCommitted: (row: ConversationHistoryRow) => void,
): Promise<boolean | 'limit'> {
  const boundPersistence = requirePersistence()
  return enqueueConversationMutation(async () => {
    if (!boundPersistence.setHistoryPin) throw new Error('conversation_history_pin_unavailable')
    const row = await boundPersistence.setHistoryPin(conversationId, pinned)
    if (!row || row === 'limit') return row
    onCommitted(row)
    return true
  }, null)
}

export function renameConversationRecord(
  conversationId: string, title: string, updatedAt: number, onCommitted?: (row?: ConversationHistoryRow) => void,
): Promise<boolean> {
  if (isConversationStoreRestoreBlocked()) return Promise.reject(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
  const boundPersistence = requirePersistence()
  const rename: PendingConversationRename = { title, updatedAt, committed: false }
  const pending = pendingRecordRenames.get(conversationId) ?? new Set<PendingConversationRename>()
  pending.add(rename)
  pendingRecordRenames.set(conversationId, pending)
  return enqueueConversationMutation(async () => {
    try {
      let result: boolean | ConversationHistoryRow
      if (boundPersistence.renameRecordWithHistoryRow) {
        result = await boundPersistence.renameRecordWithHistoryRow(conversationId, title, updatedAt)
      } else {
        if (!boundPersistence.renameRecord) throw new Error('conversation_title_write_unavailable')
        result = await boundPersistence.renameRecord(conversationId, title, updatedAt)
      }
      rename.committed = Boolean(result)
      // Publish before the queue releases: snapshots taken while waiting retain
      // this result and snapshots taken afterwards already contain the new title.
      if (result) {
        try { onCommitted?.(result === true ? undefined : result) } catch { /* An observer cannot reject a committed rename. */ }
      }
      return rename.committed
    } finally {
      pending.delete(rename)
      if (!pending.size) pendingRecordRenames.delete(conversationId)
    }
  }, conversationId)
}

export function persistConversationWorkspaceWritebackTrace(
  conversationId: string, assistantMessageId: string, trace: ProcessTrace, signal: AbortSignal,
  onCommitted: (trace: ProcessTrace) => void,
): Promise<'projected' | 'unchanged' | 'missing'> {
  const boundPersistence = requirePersistence()
  return enqueueConversationMutation(async () => {
    if (signal.aborted) throw new DOMException('Workspace writeback trace recovery was aborted.', 'AbortError')
    if (!boundPersistence.persistRecoveredWorkspaceWritebackTrace) throw new Error('conversation_trace_write_unavailable')
    const result = await boundPersistence.persistRecoveredWorkspaceWritebackTrace(conversationId, assistantMessageId, trace, signal)
    if (result.outcome !== 'missing') onCommitted(result.trace)
    return result.outcome
  }, conversationId)
}

export function deleteConversationRecord(conversationId: string): Promise<void> {
  if (isConversationStoreRestoreBlocked()) return Promise.reject(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
  const boundPersistence = requirePersistence()
  const deletion = pendingRecordDeletions.get(conversationId) ?? { count: 0, committed: false }
  deletion.count++
  pendingRecordDeletions.set(conversationId, deletion)
  return enqueueConversationMutation(async () => {
    try {
      await boundPersistence.deleteRecord(conversationId)
      deletion.committed = true
      notifyRecordRemoval({ kind: 'deleted', conversationId })
    } finally {
      if (--deletion.count === 0) pendingRecordDeletions.delete(conversationId)
    }
  }, conversationId)
}

/** Compare after earlier queued saves/deletes, immediately before the canonical save. */
export function saveConversationScenePlanRecord(
  conversation: Conversation, expectedRevision: string, validate: () => Promise<boolean>,
): Promise<void> {
  const boundPersistence = requirePersistence()
  return enqueueConversationMutation(async () => {
    const current = await boundPersistence.loadRecord(conversation.id)
    if (!current) throw new Error(CONVERSATION_SCENE_PLAN_MISSING)
    if (conversationScenePlanRevision(current) !== expectedRevision || !await validate()) throw new Error(CONVERSATION_SCENE_PLAN_CONFLICT)
    await boundPersistence.saveRecord(copyConversationScenePlanPreferences(current, conversation))
  }, conversation.id)
}

export function replaceConversationRecords(
  conversations: readonly Conversation[],
  mode?: 'local-data-reset',
  onReplacedPins?: (pins: readonly ConversationHistoryRow[]) => void,
): Promise<void> {
  const boundPersistence = requirePersistence()
  const earlierDeletions = new Map(pendingRecordDeletions)
  const earlierRenames = [...pendingRecordRenames.values()].flatMap(renames => [...renames])
  return enqueueConversationMutation(async () => {
    if (mode === 'local-data-reset') {
      if (conversations.length || !boundPersistence.resetRecords) throw new Error('conversation_local_data_reset_unavailable')
      await boundPersistence.resetRecords()
    } else {
      await boundPersistence.replaceRecords(conversations)
    }
    // Later saves can hold rename results from the replaced transcript.
    for (const rename of earlierRenames) rename.committed = false
    const conversationIds = conversations.map(item => item.id)
    // Reset the trackers captured by queued saves, even if the delete has finished.
    // A later queued delete can mark its tracker committed again.
    for (const id of conversationIds) {
      const deletion = earlierDeletions.get(id)
      if (deletion) deletion.committed = false
    }
    notifyRecordRemoval({ kind: 'replaced', conversationIds })
    if (onReplacedPins && conversations.length && boundPersistence.loadPinnedHistoryRows) {
      onReplacedPins(await boundPersistence.loadPinnedHistoryRows())
    }
  })
}

export function readActiveConversationSelection(): Promise<string | null> {
  const boundPersistence = requirePersistence()
  return activeSelectionMutationTail.then(() => boundPersistence.readActiveSelection())
}

export function getActiveConversationSelectionRevision(): number {
  return activeSelectionRevision
}

export function writeActiveConversationSelection(
  conversationId: string | null,
): Promise<void> {
  const boundPersistence = requirePersistence()
  activeSelectionRevision++
  return enqueueActiveSelectionMutation(() => boundPersistence.writeActiveSelection(conversationId))
}

function requirePersistence(): ConversationStorePersistencePort {
  if (!persistence) throw new Error(CONVERSATION_STORE_PERSISTENCE_UNINITIALIZED_ERROR)
  return persistence
}

function enqueueConversationMutation<T>(operation: () => Promise<T>, conversationId?: string | null): Promise<T> {
  if (isConversationStoreRestoreBlocked()) return Promise.reject(new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR))
  const result = mutationTail.then(operation, operation)
  mutationTail = result.then(() => undefined, () => undefined)
  // Local history preferences serialize with deletes and restores but never mutate a transcript.
  if (conversationId === null) return result
  const listenerGroups = conversationId === undefined
    ? recordMutationListeners.values() : [recordMutationListeners.get(conversationId)]
  for (const listeners of listenerGroups) {
    for (const listener of listeners ?? []) {
      try { listener() } catch { /* An observer cannot block the queued write. */ }
    }
  }
  return result
}

function enqueueActiveSelectionMutation(operation: () => Promise<void>): Promise<void> {
  const result = activeSelectionMutationTail.then(operation, operation)
  activeSelectionMutationTail = result.catch(() => undefined)
  return result
}

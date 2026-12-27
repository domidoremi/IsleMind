import { createContext, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type SetStateAction } from 'react'
import { Platform } from 'react-native'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { subscribeConversationComposerDraftReset } from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { subscribeConversationEditorInvalidation, subscribeConversationRecordRemoval } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { Attachment } from '@/types/chatContracts'
import type { IntentDraft, PendingStreamingMessage } from './chatStreamingIntentActions'

export interface ComposerDraftPayload {
  content: string
  key: string
  attachments?: Attachment[]
  restoreIfEmpty?: boolean
  insertedTitle?: string
}

interface WorkspaceDraftSession {
  intentDraft: IntentDraft | null
  pendingStreamingMessage: PendingStreamingMessage | null
  drafts: readonly ComposerDraftPayload[]
}

const empty: WorkspaceDraftSession = { intentDraft: null, pendingStreamingMessage: null, drafts: [] }
// These are unsent UI drafts, shared only for the handoff between Home and chat
// detail. Execution, persistence and dispatch remain with their existing owners.
type WorkspaceId = string | null // Only the new-chat workspace has no conversation.
const sessions = new Map<WorkspaceId, WorkspaceDraftSession>()
const listeners = new Set<() => void>()
const retired = new Map<WorkspaceId, number>()
let sequence = 0
let resetEpoch = 0
// A local file or a message displaced by newer typing can outlive the route
// without a durable copy until its user turn commits.
const awaitingCommit = new Set<{ conversationId: WorkspaceId; epoch: string; queued?: PendingStreamingMessage }>()
let releaseUpdateBlocker: (() => void) | undefined
let warningWindow: Window | undefined
function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = ''
}
function syncDraftProtection() {
  if (!sessions.size && !awaitingCommit.size) {
    warningWindow?.removeEventListener('beforeunload', preventUnload)
    warningWindow = undefined
    releaseUpdateBlocker?.()
    releaseUpdateBlocker = undefined
    return
  }
  // The last chat screen may unmount before a queue is consumed or a receipt arrives.
  releaseUpdateBlocker ??= appUpdateActivity.acquireBlocker('streaming-input-draft')
  if (!warningWindow && Platform.OS === 'web' && typeof window !== 'undefined') {
    warningWindow = window
    warningWindow.addEventListener('beforeunload', preventUnload)
  }
}
function holdForCommit(conversationId: WorkspaceId, epoch: string, queued?: PendingStreamingMessage) {
  if (epoch !== epochFor(conversationId)) return () => {}
  const claim = { conversationId, epoch, queued }
  awaitingCommit.add(claim)
  syncDraftProtection()
  return () => { if (awaitingCommit.delete(claim)) syncDraftProtection() }
}
function hasClaim(conversationId: WorkspaceId, epoch: string, matches: (queued?: PendingStreamingMessage) => boolean) {
  for (const claim of awaitingCommit) {
    if (claim.conversationId === conversationId && claim.epoch === epoch && matches(claim.queued)) return true
  }
  return false
}
function notify() {
  syncDraftProtection()
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } }
function read(key: WorkspaceId) { return sessions.get(key) ?? empty }
function epochFor(key: WorkspaceId) {
  if (!retired.has(key)) retired.set(key, 0)
  return `${resetEpoch}:${retired.get(key)}`
}
export function discardChatWorkspaceDraftSession(conversationId: string) {
  const { intentDraft, pendingStreamingMessage } = read(conversationId)
  sessions.delete(conversationId)
  for (const claim of awaitingCommit) if (claim.conversationId === conversationId) awaitingCommit.delete(claim)
  retired.set(conversationId, (retired.get(conversationId) ?? 0) + 1)
  intentDraft?.settle(false)
  pendingStreamingMessage?.releaseDraft?.()
  notify()
}
function storeSession(key: WorkspaceId, value: WorkspaceDraftSession) {
  if (!value.intentDraft && !value.pendingStreamingMessage && !value.drafts.length) sessions.delete(key)
  else sessions.set(key, value)
}
function write(key: WorkspaceId, value: WorkspaceDraftSession) {
  storeSession(key, value)
  notify()
}
function appendDraft(drafts: WorkspaceDraftSession['drafts'], content: string, attachments: Attachment[], restoreIfEmpty: boolean, insertedTitle?: string) {
  return [...drafts, { content, attachments: [...attachments], restoreIfEmpty: restoreIfEmpty || drafts.length > 0, insertedTitle,
    key: `composer-draft-${++sequence}` }]
}
subscribeConversationComposerDraftReset(() => {
  resetEpoch += 1
  for (const session of sessions.values()) session.intentDraft?.settle(false)
  sessions.clear()
  awaitingCommit.clear()
  retired.clear()
  notify()
})
subscribeConversationRecordRemoval(event => {
  if (event.kind === 'deleted') { discardChatWorkspaceDraftSession(event.conversationId); return }
  const retainedIds = new Set(event.conversationIds)
  for (const key of retired.keys()) if (key !== null && !retainedIds.has(key)) discardChatWorkspaceDraftSession(key)
})
subscribeConversationEditorInvalidation((ids, reason) => {
  let changed = false
  for (const id of ids) {
    if (!retired.has(id)) continue
    if (reason === 'discard') { discardChatWorkspaceDraftSession(id); continue }
    const { intentDraft, pendingStreamingMessage: pending, drafts } = read(id)
    // Idle editors can still own callbacks, including one that would enqueue a new automatic send.
    retired.set(id, (retired.get(id) ?? 0) + 1)
    changed = true
    // Handoffs from the old transcript must yield to text and attachments in the restored editor.
    const retained = drafts.map(draft => draft.restoreIfEmpty ? draft : { ...draft, restoreIfEmpty: true })
    storeSession(id, { ...empty, drafts: pending && !pending.releaseDraft
      ? appendDraft(retained, pending.content, pending.attachments, true) : retained })
    intentDraft?.settle(false)
    pending?.releaseDraft?.()
  }
  if (changed) notify()
})

export const ChatWorkspaceDraftContext = createContext<ReturnType<typeof useChatWorkspaceDraftSession> | null>(null)

export function useChatWorkspaceDraftSession(conversationId: WorkspaceId, onInserted?: (title: string) => void) {
  const snapshot = useSyncExternalStore(subscribe, useCallback(() => read(conversationId), [conversationId]))
  const epoch = useSyncExternalStore(subscribe, useCallback(() => epochFor(conversationId), [conversationId]))
  const editor = useRef<{ consume: (key: string | number) => void; onInserted: typeof onInserted } | null>(null)

  const actions = useMemo(() => ({
    holdDirectSubmission: () => holdForCommit(conversationId, epoch),
    setIntentDraft(next: SetStateAction<IntentDraft | null>) {
      if (epoch !== epochFor(conversationId)) {
        if (next && typeof next !== 'function') next.settle(false)
        return
      }
      const current = read(conversationId)
      const value = typeof next === 'function' ? next(current.intentDraft) : next
      if (value && (value.conversationId !== conversationId || (typeof next !== 'function' && current.intentDraft) || current.pendingStreamingMessage)) {
        throw new Error('streaming_draft_already_pending')
      }
      write(conversationId, { ...current, intentDraft: value && { ...value, isCurrent: () => epoch === epochFor(conversationId) } })
    },
    setPendingStreamingMessage(next: SetStateAction<PendingStreamingMessage | null>) {
      if (epoch !== epochFor(conversationId)) return
      const current = read(conversationId)
      const value = typeof next === 'function' ? next(current.pendingStreamingMessage) : next
      if (value && (value.conversationId !== conversationId || current.pendingStreamingMessage)) {
        throw new Error('streaming_draft_already_pending')
      }
      write(conversationId, { ...current, pendingStreamingMessage: value && {
        ...value, isCurrent: () => epoch === epochFor(conversationId)
          || hasClaim(conversationId, epoch, queued => queued === value),
        holdForCommit: !value.releaseDraft ? () => holdForCommit(conversationId, epoch, value) : undefined,
      } })
    },
    applyQuickStartDraft(content: string, attachments: Attachment[] = [], restoreIfEmpty = false, insertedTitle?: string) {
      if (!content.trim() && !attachments.length) return
      // A failed, already dispatched turn may have no other copy. Only allow recovery until its claim settles.
      if (epoch !== epochFor(conversationId)) {
        if (!restoreIfEmpty || !hasClaim(conversationId, epoch, queued =>
          !queued || (queued.content === content && queued.attachments === attachments))) return
      }
      const current = read(conversationId)
      write(conversationId, { ...current, drafts: appendDraft(current.drafts, content, attachments, restoreIfEmpty, insertedTitle) })
    },
    consumeQuickStartDraft: function consume(key: string | number) {
      const owner = editor.current
      if (owner?.consume !== consume || epoch !== epochFor(conversationId)) return
      const current = read(conversationId)
      const consumed = current.drafts.find(draft => draft.key === key)
      if (!consumed) return
      write(conversationId, { ...current, drafts: current.drafts.filter(draft => draft.key !== key) })
      if (consumed.insertedTitle && editor.current === owner) owner.onInserted?.(consumed.insertedTitle)
    },
  }), [conversationId, epoch])

  // Focus changes replace the listener, not the actions. Only the committed editor can consume a handoff.
  useLayoutEffect(() => {
    editor.current = { consume: actions.consumeQuickStartDraft, onInserted }
    return () => { editor.current = null }
  }, [actions, onInserted])

  return { ...snapshot, quickStartDraft: snapshot.drafts[0] ?? null, ...actions }
}

export type ApplyWorkspaceDraft = ReturnType<typeof useChatWorkspaceDraftSession>['applyQuickStartDraft']

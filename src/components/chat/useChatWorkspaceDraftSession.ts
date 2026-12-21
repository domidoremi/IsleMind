import { createContext, useCallback, useMemo, useSyncExternalStore, type SetStateAction } from 'react'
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
}

interface WorkspaceDraftSession {
  intentDraft: IntentDraft | null
  pendingStreamingMessage: PendingStreamingMessage | null
  drafts: readonly ComposerDraftPayload[]
}

const empty: WorkspaceDraftSession = { intentDraft: null, pendingStreamingMessage: null, drafts: [] }
// These are unsent UI drafts, shared only for the handoff between Home and chat
// detail. Execution, persistence and dispatch remain with their existing owners.
const sessions = new Map<string, WorkspaceDraftSession>()
const listeners = new Set<() => void>()
const retired = new Map<string, number>()
let sequence = 0
let resetEpoch = 0
// A local file or a message displaced by newer typing can outlive the route
// without a durable copy until its user turn commits.
const awaitingCommit = new Set<{ conversationId: string }>()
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
function holdForCommit(conversationId: string) {
  const claim = { conversationId }
  awaitingCommit.add(claim)
  syncDraftProtection()
  return () => { if (awaitingCommit.delete(claim)) syncDraftProtection() }
}
function notify() {
  syncDraftProtection()
  for (const listener of listeners) listener()
}
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } }
function read(key: string) { return sessions.get(key) ?? empty }
function epochFor(key: string) {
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
function write(key: string, value: WorkspaceDraftSession) {
  if (!value.intentDraft && !value.pendingStreamingMessage && !value.drafts.length) sessions.delete(key)
  else sessions.set(key, value)
  notify()
}
function appendDraft(drafts: WorkspaceDraftSession['drafts'], content: string, attachments: Attachment[], restoreIfEmpty: boolean) {
  return [...drafts, { content, attachments: [...attachments], restoreIfEmpty: restoreIfEmpty || drafts.length > 0,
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
  for (const key of retired.keys()) if (key !== '__setup__' && !retainedIds.has(key)) discardChatWorkspaceDraftSession(key)
})
subscribeConversationEditorInvalidation(ids => {
  for (const id of ids) {
    if (id === '__setup__') continue
    const { intentDraft, pendingStreamingMessage: pending, drafts } = read(id)
    if (!intentDraft && !pending) continue
    retired.set(id, (retired.get(id) ?? 0) + 1)
    // A replacement can keep the same ID. Recover the unsent draft without retaining the old automatic send.
    write(id, { ...empty, drafts: pending && !pending.releaseDraft ? appendDraft(drafts, pending.content, pending.attachments, true) : drafts })
    intentDraft?.settle(false)
    pending?.releaseDraft?.()
  }
})

export const ChatWorkspaceDraftContext = createContext<ReturnType<typeof useChatWorkspaceDraftSession> | null>(null)

export function useChatWorkspaceDraftSession(conversationId: string) {
  const snapshot = useSyncExternalStore(subscribe, useCallback(() => read(conversationId), [conversationId]))
  const epoch = useSyncExternalStore(subscribe, useCallback(() => epochFor(conversationId), [conversationId]))

  const actions = useMemo(() => ({
    holdDirectSubmission: () => holdForCommit(conversationId),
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
        ...value, isCurrent: () => epoch === epochFor(conversationId),
        holdForCommit: !value.releaseDraft ? () => holdForCommit(conversationId) : undefined,
      } })
    },
    applyQuickStartDraft(content: string, attachments: Attachment[] = [], restoreIfEmpty = false) {
      if (epoch !== epochFor(conversationId) || (!content.trim() && !attachments.length)) return
      const current = read(conversationId)
      write(conversationId, { ...current, drafts: appendDraft(current.drafts, content, attachments, restoreIfEmpty) })
    },
    consumeQuickStartDraft(key: string | number) {
      if (epoch !== epochFor(conversationId)) return
      const current = read(conversationId)
      if (!current.drafts.some(draft => draft.key === key)) return
      write(conversationId, { ...current, drafts: current.drafts.filter(draft => draft.key !== key) })
    },
  }), [conversationId, epoch])

  return { ...snapshot, quickStartDraft: snapshot.drafts[0] ?? null, ...actions }
}

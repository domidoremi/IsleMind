import { createContext, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { Attachment } from '@/types/chatContracts'
import type { ComposerDraftPresence } from './composerDraftState'

export interface ChatContextDraft {
  readonly ready: boolean
  readonly historyEditBusy?: boolean
  readonly text: string
  readonly attachmentCount: number
  readonly captureUnchangedDraft?: () => () => boolean
  /** Only selected text documents, never binary file payloads. */
  readonly textAttachments?: readonly Attachment[]
  readonly removeTextAttachment?: (attachment: Attachment) => boolean
}

type DocumentState = { readonly revision: number; readonly canRemove: boolean }
const noDocuments: DocumentState = { revision: 0, canRemove: false }
const emptySelection: readonly Attachment[] = []

/** Private to one mounted Chat workspace; draft text never enters a global store. */
const ChatContextDraftContext = createContext<{
  register: (read: () => ChatContextDraft) => () => void
  read: () => ChatContextDraft | undefined
  subscribeState: (listener: () => void) => () => void
  getPresence: () => ComposerDraftPresence
  getDocumentState: () => DocumentState
  publishState: () => void
} | undefined>(undefined)

export function ChatContextDraftProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string }) {
  const access = useMemo(() => {
    let reader: (() => ChatContextDraft) | undefined
    let presence: ComposerDraftPresence = 'loading'
    let documents = noDocuments
    let selection = emptySelection
    const listeners = new Set<() => void>()
    const publishState = () => {
      const draft = reader?.()
      const next = !draft?.ready ? 'loading' : draft.text.trim() || draft.attachmentCount > 0 ? 'draft' : 'empty'
      const attachments = draft?.ready && draft.textAttachments ? draft.textAttachments : emptySelection
      const changed = selection !== attachments && (selection.length !== attachments.length
        || selection.some((item, index) => item !== attachments[index]))
      const canRemove = attachments.length > 0 && !!draft?.removeTextAttachment
      if (changed || canRemove !== documents.canRemove) {
        selection = attachments
        documents = { revision: documents.revision + (changed ? 1 : 0), canRemove }
      } else if (next === presence) return
      presence = next
      for (const listener of listeners) listener()
    }
    return {
      register(read: () => ChatContextDraft) {
        reader = read
        publishState()
        return () => { if (reader === read) { reader = undefined; publishState() } }
      },
      read: () => reader?.(),
      subscribeState(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      getPresence: () => presence,
      getDocumentState: () => documents,
      publishState,
    }
  }, [scopeKey])
  return <ChatContextDraftContext.Provider value={access}>{children}</ChatContextDraftContext.Provider>
}

export function usePublishChatContextDraft(draft: ChatContextDraft) {
  const access = useContext(ChatContextDraftContext)
  const latest = useRef(draft)
  // Only committed input is observable. Updating text does not rerender Chat.
  useLayoutEffect(() => { latest.current = draft; access?.publishState() }, [access, draft.ready, draft.historyEditBusy, draft.text, draft.attachmentCount,
    draft.captureUnchangedDraft, draft.textAttachments, draft.removeTextAttachment])
  useLayoutEffect(() => access?.register(() => latest.current), [access])
}

export function useReadChatContextDraft() {
  return useContext(ChatContextDraftContext)?.read
}

const subscribeMissingDraft = () => () => undefined
const missingDraftPresence = (): ComposerDraftPresence => 'loading'

const missingDocumentState = () => noDocuments

/** Only selection changes invalidate the preview. Lock changes do not require another document read. */
export function useChatContextDraftDocumentState() {
  const access = useContext(ChatContextDraftContext)
  return useSyncExternalStore(access?.subscribeState ?? subscribeMissingDraft,
    access?.getDocumentState ?? missingDocumentState, access?.getDocumentState ?? missingDocumentState)
}

/** Private text remains an on-demand read. */
export function useChatContextDraftPresence() {
  const access = useContext(ChatContextDraftContext)
  return useSyncExternalStore(access?.subscribeState ?? subscribeMissingDraft,
    access?.getPresence ?? missingDraftPresence, access?.getPresence ?? missingDraftPresence)
}

import { createContext, useContext, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { Attachment } from '@/types/chatContracts'
import type { ComposerDraftPresence } from './composerDraftState'

export interface ChatContextDraft {
  readonly ready: boolean
  readonly text: string
  readonly attachmentCount: number
  readonly captureUnchangedDraft?: () => () => boolean
  /** Only selected text documents, never binary file payloads. */
  readonly textAttachments?: readonly Attachment[]
  readonly removeTextAttachment?: (attachment: Attachment) => boolean
}

/** Private to one mounted Chat workspace; draft text never enters a global store. */
const ChatContextDraftContext = createContext<{
  register: (read: () => ChatContextDraft) => () => void
  read: () => ChatContextDraft | undefined
  subscribePresence: (listener: () => void) => () => void
  getPresence: () => ComposerDraftPresence
  publishPresence: () => void
} | undefined>(undefined)

export function ChatContextDraftProvider({ children, scopeKey }: { children: ReactNode; scopeKey?: string }) {
  const access = useMemo(() => {
    let reader: (() => ChatContextDraft) | undefined
    let presence: ComposerDraftPresence = 'loading'
    const listeners = new Set<() => void>()
    const publishPresence = () => {
      const draft = reader?.()
      const next = !draft?.ready ? 'loading' : draft.text.trim() || draft.attachmentCount > 0 ? 'draft' : 'empty'
      if (next === presence) return
      presence = next
      for (const listener of listeners) listener()
    }
    return {
      register(read: () => ChatContextDraft) {
        reader = read
        publishPresence()
        return () => { if (reader === read) { reader = undefined; publishPresence() } }
      },
      read: () => reader?.(),
      subscribePresence(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      getPresence: () => presence,
      publishPresence,
    }
  }, [scopeKey])
  return <ChatContextDraftContext.Provider value={access}>{children}</ChatContextDraftContext.Provider>
}

export function usePublishChatContextDraft(draft: ChatContextDraft) {
  const access = useContext(ChatContextDraftContext)
  const latest = useRef(draft)
  // Only committed input is observable. Updating text does not rerender Chat.
  useLayoutEffect(() => { latest.current = draft; access?.publishPresence() }, [access, draft.ready, draft.text, draft.attachmentCount,
    draft.captureUnchangedDraft, draft.textAttachments, draft.removeTextAttachment])
  useLayoutEffect(() => access?.register(() => latest.current), [access])
}

export function useReadChatContextDraft() {
  return useContext(ChatContextDraftContext)?.read
}

const subscribeMissingDraft = () => () => undefined
const missingDraftPresence = (): ComposerDraftPresence => 'loading'

/** Presence alone is reactive; private text remains an on-demand read. */
export function useChatContextDraftPresence() {
  const access = useContext(ChatContextDraftContext)
  return useSyncExternalStore(access?.subscribePresence ?? subscribeMissingDraft,
    access?.getPresence ?? missingDraftPresence, access?.getPresence ?? missingDraftPresence)
}

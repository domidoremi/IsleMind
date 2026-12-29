import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createStore, useStore } from 'zustand'
import { subscribeConversationEditorInvalidation, subscribeConversationRecordRemoval } from '@/presentation/features/conversations/conversationStorePersistenceCommand'

type RenameDraft = { title: string; session: { startedBy: string }; saving: boolean }

function createDrafts() {
  return createStore<ReadonlyMap<string, RenameDraft>>(() => new Map())
}

const RenameDrafts = createContext<ReturnType<typeof createDrafts> | null>(null)

/** Retain unsaved titles in memory across history routes, only for this mounted app session. */
export function ConversationRenameDrafts({ children }: { children: ReactNode }) {
  const [drafts] = useState(createDrafts)
  useEffect(() => {
    function discard(matches: (id: string) => boolean) {
      const current = drafts.getState()
      if (!current.size) return
      const retained = new Map(current)
      for (const id of current.keys()) if (matches(id)) retained.delete(id)
      if (retained.size !== current.size) drafts.setState(retained, true)
    }
    const unsubscribeRemoval = subscribeConversationRecordRemoval(event => {
      if (event.kind === 'deleted') discard(id => id === event.conversationId)
      else if (drafts.getState().size) {
        const retainedIds = new Set(event.conversationIds)
        discard(id => !retainedIds.has(id))
      }
    })
    const unsubscribeInvalidation = subscribeConversationEditorInvalidation(ids => discard(id => ids.has(id)))
    return () => { unsubscribeRemoval(); unsubscribeInvalidation() }
  }, [drafts])
  return <RenameDrafts.Provider value={drafts}>{children}</RenameDrafts.Provider>
}

export function useConversationRenameDraft(id: string) {
  const shared = useContext(RenameDrafts)
  const [drafts] = useState(() => shared ?? createDrafts())
  const draft = useStore(drafts, state => state.get(id))
  const rowId = useId()
  const mountedId = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    mountedId.current = id
    return () => { mountedId.current = undefined }
  }, [id])

  function replace(expected: RenameDraft | undefined, next: RenameDraft | undefined) {
    const current = drafts.getState()
    if (current.get(id) !== expected) return false
    const updated = new Map(current)
    if (next) updated.set(id, next)
    else updated.delete(id)
    drafts.setState(updated, true)
    return true
  }

  // A dismissed row may settle its pending write, but cannot edit the restored draft.
  function edit(expected: RenameDraft | undefined, next: RenameDraft | undefined) {
    return mountedId.current === id && replace(expected, next)
  }

  function currentDraft() {
    const latest = drafts.getState().get(id)
    // A burst of input can precede a render, but a reopened editor is a new session.
    return mountedId.current === id && latest?.session === draft?.session ? latest : undefined
  }

  function setTitle(title: string) {
    const latest = currentDraft()
    if (latest && !latest.saving) edit(latest, { ...latest, title })
  }

  function beginSave() {
    const latest = currentDraft()
    if (!latest || latest.saving) return
    const pending = { ...latest, saving: true }
    if (!edit(latest, pending)) return
    // A late write must not retire or revive an editor opened after replacement.
    return (saved: boolean) => replace(pending, saved ? undefined : latest)
  }

  function cancel() {
    const latest = currentDraft()
    return latest && !latest.saving && edit(latest, undefined)
  }

  return {
    draft, setTitle, beginSave, cancel, readTitle: () => currentDraft()?.title, autoFocus: draft?.session.startedBy === rowId,
    start: (title: string) => edit(undefined, { title, session: { startedBy: rowId }, saving: false }),
  }
}

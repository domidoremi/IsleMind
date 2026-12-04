import { useCallback, useState } from 'react'
import type { ChatModelPickerScope } from './chatModelPickerPresentation'

interface BrowseState { query: string; scope: ChatModelPickerScope; sourceId: string | null; page: number }
const empty: BrowseState = { query: '', scope: { kind: 'all' }, sourceId: null, page: 0 }

/** The retained configuration sheet owns browsing, separately from model selection and parameter edits. */
export function useChatModelBrowse(conversationId: string) {
  const [session, setSession] = useState({ conversationId, state: empty })
  const state = session.conversationId === conversationId ? session.state : empty
  const update = useCallback((patch: Partial<BrowseState>) => {
    setSession(previous => ({ conversationId, state: {
      ...(previous.conversationId === conversationId ? previous.state : empty), ...patch,
    } }))
  }, [conversationId])
  const setQuery = useCallback((query: string) => update({ query, page: 0 }), [update])
  const setScope = useCallback((scope: ChatModelPickerScope) => update({ scope, sourceId: null, page: 0 }), [update])
  const setSourceId = useCallback((sourceId: string | null) => update({ sourceId, page: 0 }), [update])
  const setPage = useCallback((page: number) => update({ page }), [update])
  return { ...state, setQuery, setScope, setSourceId, setPage }
}

export type ChatModelBrowse = ReturnType<typeof useChatModelBrowse>

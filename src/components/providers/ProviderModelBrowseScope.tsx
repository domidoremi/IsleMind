import { createContext, useCallback, useContext, useMemo, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'

type ModelBrowseState = { query: string; sourceId: string | null; page: number }
type ModelBrowseEntries = Map<string, ModelBrowseState>
type ModelBrowseScope = { entries: ModelBrowseEntries; setEntries: Dispatch<SetStateAction<ModelBrowseEntries>> }

const emptyState: ModelBrowseState = { query: '', sourceId: null, page: 0 }
const Context = createContext<ModelBrowseScope | null>(null)

// This page owns only browsing position. Configuration drafts and credentials stay with their editors.
export function ProviderModelBrowseScope({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<ModelBrowseEntries>(() => new Map())
  const value = useMemo(() => ({ entries, setEntries }), [entries])
  return <Context.Provider value={value}>{children}</Context.Provider>
}

export function useProviderModelBrowse(providerId: string) {
  const scope = useContext(Context)
  const [localEntries, setLocalEntries] = useState<ModelBrowseEntries>(() => new Map())
  const entries = scope?.entries ?? localEntries
  const setEntries = scope?.setEntries ?? setLocalEntries
  const state = entries.get(providerId) ?? emptyState
  const update = useCallback((patch: Partial<ModelBrowseState>, expected?: ModelBrowseState) => {
    setEntries(previous => {
      const current = previous.get(providerId) ?? emptyState
      // A newer search may already be queued or have returned to the same text.
      if (expected && current !== expected) return previous
      const next = { ...current, ...patch }
      if (next.query === current.query && next.sourceId === current.sourceId && next.page === current.page) return previous
      return new Map(previous).set(providerId, next)
    })
  }, [providerId, setEntries])
  const setModelQuery = useCallback((query: string) => update({ query, page: 0 }), [update])
  const setModelSourceId = useCallback((sourceId: string | null) => update({ sourceId, page: 0 }), [update])
  const setModelPage = useCallback((page: number) => update({ page }), [update])
  const resetModelBrowseIfUnchanged = useCallback(() => update(emptyState, state), [update, state])
  return { modelQuery: state.query, modelSourceId: state.sourceId, modelPage: state.page,
    setModelQuery, setModelSourceId, setModelPage, resetModelBrowseIfUnchanged }
}

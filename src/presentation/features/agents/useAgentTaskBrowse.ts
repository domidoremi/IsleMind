import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import type { AgentDefinition, AssistantRunSummary } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import { taskStatuses, type AgentTaskFilter } from './agentTaskListPresentation'

type BrowseState = {
  query: string
  filter: AgentTaskFilter
  before?: { createdAt: number; id: string }
  pageAfter: string
}
type PageRead<T> = {
  scope: object
  rows: readonly T[]
  error: boolean
  loading: boolean
}
const AGENT_CATALOG_PAGE_SIZE = 50
const TASK_HISTORY_PAGE_SIZE = 50
const initialBrowse: BrowseState = { query: '', filter: 'all', pageAfter: '' }
function readPage<T>(read: PageRead<T> | undefined, scope: object, loading = true): PageRead<T> {
  return read?.scope === scope ? read : { scope, rows: [], error: false, loading }
}

/** Only this retained page's view choices are remembered per source. Records
 * still come from the runtime, qualified by the source and their own cursor. */
export function useAgentTaskBrowse(runtime: AgentTaskPort, conversationId: string | undefined, acceptAgents: (ids: readonly string[]) => void) {
  const [sessions, setSessions] = useState(() => new Map<string | undefined, BrowseState>())
  const state = sessions.get(conversationId) ?? initialBrowse
  const { before, pageAfter, filter } = state
  const historyScope = useMemo(() => ({ runtime, conversationId, before, filter }), [runtime, conversationId, before, filter])
  const catalogScope = useMemo(() => ({ runtime, conversationId, pageAfter }), [runtime, conversationId, pageAfter])
  const [historyRead, setHistoryRead] = useState<PageRead<AssistantRunSummary>>()
  const lastPage = useRef<{ scope: object; rows: readonly AssistantRunSummary[] } | undefined>(undefined)
  const [catalogRead, setCatalogRead] = useState<PageRead<AgentDefinition>>()
  const [revision, setRevision] = useState(0)
  const committed = useRef<{ historyScope: typeof historyScope; catalogScope: typeof catalogScope; revision: number } | undefined>(undefined)
  const change = useCallback((patch: Partial<BrowseState>) => {
    setSessions(previous => new Map(previous).set(conversationId, { ...(previous.get(conversationId) ?? initialBrowse), ...patch }))
  }, [conversationId])
  const refresh = useCallback(() => setRevision(value => value + 1), [])

  // Reject late results once another scope commits, even before focus-effect cleanup.
  useLayoutEffect(() => {
    committed.current = { historyScope, catalogScope, revision }
    return () => { committed.current = undefined }
  }, [historyScope, catalogScope, revision])

  useFocusEffect(useCallback(() => {
    const { runtime, conversationId, before, filter } = historyScope
    let active = true
    const current = () => active && committed.current?.historyScope === historyScope && committed.current.revision === revision
    const update = (patch: Partial<Omit<PageRead<AssistantRunSummary>, 'scope'>>) => {
      if (current()) setHistoryRead(previous => current() ? { ...readPage(previous, historyScope), ...patch } : previous)
    }
    let reading = false, again = false
    let lastHistoryReadFailed = false, retryOnFailure = false
    // A failed refresh leaves the last successful page on screen. Never
    // carry those IDs across a different conversation or history cursor.
    let page = lastPage.current?.scope === historyScope ? lastPage.current.rows : []
    const checksDuringRead = new Set<string>()
    const loadRuns = async () => {
      if (reading) { again = true; return }
      reading = true
      do {
        again = false
        retryOnFailure = false
        checksDuringRead.clear()
        try {
          const statuses = taskStatuses[filter]
          const rows = statuses ? await runtime.listRuns(conversationId, before, statuses) : await runtime.listRuns(conversationId, before)
          if (!current()) return
          page = rows.slice(0, TASK_HISTORY_PAGE_SIZE)
          lastPage.current = { scope: historyScope, rows: page }
          again ||= page.some(run => checksDuringRead.has(run.id))
          lastHistoryReadFailed = false
          update({ rows, error: false })
        } catch {
          lastHistoryReadFailed = true
          again ||= retryOnFailure
          update({ error: true })
        }
      } while (again && current())
      reading = false
    }
    update({ loading: true, error: false })
    void loadRuns().then(() => update({ loading: false }))
    const unsubscribe = runtime.subscribe(({ run, journalEntry, routeChanged }) => {
      if (!current() || (conversationId !== undefined && run.conversationId !== conversationId)) return
      if (journalEntry.type === 'stream.event' && !routeChanged) return
      // The cursor is exclusive. Leave ordering of different IDs at the same timestamp to SQLite.
      if (before && (run.createdAt > before.createdAt || (run.createdAt === before.createdAt && run.id === before.id))) {
        // An out-of-page event is only useful as a recovery signal.
        if (reading) { retryOnFailure = true; return }
        if (!lastHistoryReadFailed) return
      }
      void loadRuns()
    })
    const unsubscribeChecks = runtime.subscribeExecutionCheck(id => {
      if (!current()) return
      if (page.some(run => run.id === id)) { void loadRuns(); return }
      // A pending read may contain the row for the first time. Bound the
      // queued IDs to one page, coalescing overflow into a single refresh.
      if (reading && !again) {
        if (checksDuringRead.size >= TASK_HISTORY_PAGE_SIZE) again = true
        else checksDuringRead.add(id)
      }
    })
    return () => { active = false; unsubscribe(); unsubscribeChecks() }
  }, [historyScope, revision]))

  useFocusEffect(useCallback(() => {
    const { runtime, conversationId, pageAfter } = catalogScope
    if (conversationId === undefined) return
    let active = true
    const current = () => active && committed.current?.catalogScope === catalogScope && committed.current.revision === revision
    const update = (patch: Partial<Omit<PageRead<AgentDefinition>, 'scope'>>) => {
      if (current()) setCatalogRead(previous => current() ? { ...readPage(previous, catalogScope), ...patch } : previous)
    }
    update({ loading: true, error: false })
    const loadCatalog = async () => {
      try {
        const rows = await runtime.definitions.list({ afterId: pageAfter, limit: AGENT_CATALOG_PAGE_SIZE + 1 })
        if (!current()) return
        update({ rows, loading: false })
        acceptAgents(rows.slice(0, AGENT_CATALOG_PAGE_SIZE).map(agent => agent.id))
      } catch { update({ loading: false, error: true }) }
    }
    void loadCatalog()
    return () => { active = false }
  }, [catalogScope, revision, acceptAgents]))

  // Hide old page contents immediately, including the render before effects run.
  const history = readPage(historyRead, historyScope)
  const catalog = readPage(catalogRead, catalogScope, conversationId !== undefined)
  const hasOlderRuns = history.rows.length > TASK_HISTORY_PAGE_SIZE
  const runs = hasOlderRuns ? history.rows.slice(0, TASK_HISTORY_PAGE_SIZE) : history.rows
  const lastVisibleRun = hasOlderRuns && !history.error ? runs.at(-1) : undefined
  const nextHistoryPageBefore = lastVisibleRun && { createdAt: lastVisibleRun.createdAt, id: lastVisibleRun.id }
  const hasNextAgentPage = catalog.rows.length > AGENT_CATALOG_PAGE_SIZE
  const agents = hasNextAgentPage ? catalog.rows.slice(0, AGENT_CATALOG_PAGE_SIZE) : catalog.rows
  const nextAgentPageAfter = hasNextAgentPage && !catalog.loading && !catalog.error ? agents.at(-1)?.id : undefined
  return { state, change, refresh, runs, nextHistoryPageBefore, historyLoading: history.loading, historyError: history.error,
    agents, nextAgentPageAfter, catalogLoading: catalog.loading, catalogError: catalog.error }
}

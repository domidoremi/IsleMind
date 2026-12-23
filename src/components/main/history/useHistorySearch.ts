import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { UserFacingErrorTranslate } from '@/core'
import type { AIProvider } from '@/types/providerContracts'
import { ConversationSearchChangedError } from '@/modules/conversations'
import { loadConversationHistorySearchPage, subscribeConversationRecordRemoval } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { compareHistorySearchResults, createHistoryConversationScanner, createHistoryProviderSelector, type HistorySearchResult } from './historySearch'
import { createHistorySearchScheduler } from './historySearchScheduler'

const EMPTY_RESULTS: readonly HistorySearchResult[] = []
const SEARCH_PAGE_SIZE = 12
const SEARCH_PREVIEW_LIMIT = 2 * SEARCH_PAGE_SIZE

export function useHistorySearch(query: string, providers: readonly AIProvider[], translate: UserFacingErrorTranslate) {
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  const selectProviders = useMemo(createHistoryProviderSelector, [])
  const providerById = useMemo(() => selectProviders(providers), [providers, selectProviders])
  // A submit can precede the first scan. Share ranking inputs even while its query is deferred.
  const context = useMemo(() => ({ providerById, revision, translate }), [providerById, revision, translate])
  const session = useMemo(() => ({ query, context }), [query, context])
  const [state, setState] = useState<{
    session: typeof session
    results: readonly HistorySearchResult[]
    total: number
    unreadable: number
    status: 'pending' | 'failed' | 'changed' | 'complete'
  }>()
  const retryRef = useRef<{ session: typeof session; run: () => void }>(undefined)

  useEffect(() => {
    if (!session.query) {
      setState(undefined)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const scheduler = createHistorySearchScheduler(signal)
    const scanConversations = createHistoryConversationScanner(session.query, session.context.providerById, session.context.translate)
    const matches = new Map<string, HistorySearchResult>()
    const seen = new Set<string>()
    let cursor: string | undefined
    let unreadable = 0
    let total = 0
    let running = false
    let restarted = false
    const unsubscribe = subscribeConversationRecordRemoval(refresh)

    function publish(
      status: NonNullable<typeof state>['status'],
      results: readonly HistorySearchResult[] = [...matches.values()].sort(compareHistorySearchResults),
    ) {
      setState({ session, results, total, unreadable, status })
    }

    async function run(showPreviews = true) {
      if (signal.aborted || running) return
      running = true
      retryRef.current = undefined
      let previewCount = 0
      try {
        for (;;) {
          const pause = scheduler.yieldIfNeeded()
          if (pause) await pause
          if (signal.aborted) return

          let page
          try {
            page = await loadConversationHistorySearchPage({ cursor, limit: SEARCH_PAGE_SIZE, signal })
          } catch (error) {
            if (signal.aborted) return
            if (!(error instanceof ConversationSearchChangedError)) throw error

            // Results, coverage and the cursor all belong to the same stale snapshot.
            matches.clear()
            seen.clear()
            cursor = undefined
            unreadable = total = previewCount = 0
            if (restarted) {
              retryRef.current = { session, run: () => {
                restarted = false
                publish('pending', EMPTY_RESULTS)
                void run()
              } }
              publish('changed', EMPTY_RESULTS)
              return
            }
            restarted = true
            showPreviews = true
            publish('pending', EMPTY_RESULTS)
            continue
          }
          if (signal.aborted) return
          if (page.hasMore && (!page.nextCursor || page.nextCursor === cursor)) throw new Error('conversation_search_cursor_did_not_advance')
          const results = await scheduler.scan(scanConversations(page.conversations))
          if (!results || signal.aborted) return
          for (const result of results) matches.set(result.conversation.id, result)
          for (const conversation of page.conversations) seen.add(conversation.id)
          unreadable += page.unreadable
          total = seen.size + unreadable
          if (!page.hasMore) {
            publish('complete')
            seen.clear()
            matches.clear()
            return
          }
          cursor = page.nextCursor
          const nextPreviewCount = Math.min(matches.size, SEARCH_PREVIEW_LIMIT)
          if (showPreviews && nextPreviewCount > previewCount) {
            // Append a bounded preview without moving rows before final relevance ranking.
            previewCount = nextPreviewCount
            publish('pending', [...matches.values()].slice(0, previewCount))
          }
        }
      } catch {
        if (!signal.aborted) {
          const partialResults = [...matches.values()].sort(compareHistorySearchResults)
          retryRef.current = { session, run: () => { publish('pending', partialResults); void run(false) } }
          publish('failed', partialResults)
        }
      } finally {
        running = false
      }
    }

    void run()
    return () => {
      controller.abort()
      unsubscribe()
      retryRef.current = undefined
    }
  }, [refresh, session])

  const retry = useCallback(() => {
    if (retryRef.current?.session === session) retryRef.current.run()
  }, [session])
  const current = state?.session === session ? state : undefined
  return {
    results: current?.results ?? EMPTY_RESULTS,
    pending: !!query && (!current || current.status === 'pending'),
    failed: current?.status === 'failed' || current?.status === 'changed',
    historyChanged: current?.status === 'changed',
    unreadable: current?.unreadable ?? 0,
    total: current?.total ?? 0,
    context,
    retry,
    refresh,
  }
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { AppState, type FlatList } from 'react-native'
import type { DocumentRepository } from '@/modules/documents'
import { buildDocumentCatalogRows, createDocumentSummarySelector, type DocumentCatalogRow } from './documentLibraryPresentation'
import { useDocumentLibraryViewState } from './useDocumentLibraryViewState'

function currentLocalDay() {
  return new Date(Date.now()).setHours(0, 0, 0, 0)
}

export function useDocumentCatalogController(repository: DocumentRepository) {
  const { i18n } = useTranslation()
  const state = useDocumentLibraryViewState(repository)
  const { documents, query, sort, hasSnapshot, refreshDocuments, getScrollOffset, setScrollOffset } = state
  const list = useRef<FlatList<DocumentCatalogRow>>(null)
  const restoreOffset = useRef<number | null>(getScrollOffset())
  const viewportHeight = useRef(0)
  const contentHeight = useRef(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [calendarDay, setCalendarDay] = useState(currentLocalDay)
  const retainingRows = hasSnapshot && documents.length > 0
  const language = i18n?.language ?? 'zh-CN'
  const selectSummaries = useMemo(() => createDocumentSummarySelector(documents, sort, language), [documents, sort, language])
  const visible = useMemo(() => selectSummaries(query), [selectSummaries, query])
  const localDay = sort === 'updated' ? calendarDay : 0
  const rows = useMemo(() => buildDocumentCatalogRows(visible, sort, language, localDay), [visible, sort, language, localDay])

  useEffect(() => { restoreOffset.current = getScrollOffset() }, [repository, getScrollOffset])
  useFocusEffect(useCallback(() => {
    const controller = new AbortController()
    let foreground = AppState.currentState !== 'background' && AppState.currentState !== 'inactive'
    let timer: ReturnType<typeof setTimeout> | undefined
    const refreshCalendar = () => {
      if (controller.signal.aborted) return
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      if (!foreground) return
      const now = Date.now()
      const nextDay = new Date(now)
      setCalendarDay(nextDay.setHours(0, 0, 0, 0))
      // Use the next local midnight so daylight-saving days need no fixed 24h interval.
      nextDay.setHours(24, 0, 0, 0)
      timer = setTimeout(refreshCalendar, nextDay.getTime() - now)
    }
    const activity = AppState.addEventListener('change', value => {
      foreground = value === 'active'
      refreshCalendar()
    })
    // A fast, unchanged refresh can batch loading and ready without a render.
    refreshCalendar()
    setStatus('loading')
    void refreshDocuments(controller.signal).then(() => {
      if (controller.signal.aborted) return
      setCalendarDay(currentLocalDay())
      setStatus('ready')
    }).catch(() => {
      if (controller.signal.aborted) return
      setCalendarDay(currentLocalDay())
      setStatus('error')
    })
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
      activity.remove()
    }
  }, [attempt, refreshDocuments]))

  function resetScroll() {
    restoreOffset.current = null
    setScrollOffset(0)
    list.current?.scrollToOffset({ offset: 0, animated: false })
  }
  function restoreScroll() {
    if (!retainingRows || restoreOffset.current === null || viewportHeight.current <= 0 || contentHeight.current <= 0) return
    const offset = Math.min(restoreOffset.current, Math.max(0, contentHeight.current - viewportHeight.current))
    restoreOffset.current = null
    list.current?.scrollToOffset({ offset, animated: false })
  }

  return {
    ...state, rows, visible, language, list, status, retainingRows,
    retry: () => setAttempt(value => value + 1),
    changeQuery: (value: string) => {
      setCalendarDay(currentLocalDay())
      state.setQuery(value); resetScroll()
    },
    changeSort: (value: typeof sort) => {
      if (value === sort) return
      setCalendarDay(currentLocalDay())
      state.setSort(value); resetScroll()
    },
    onViewport: (height: number) => { viewportHeight.current = height; restoreScroll() },
    onContent: (height: number) => { contentHeight.current = height; restoreScroll() },
    onScroll: (offset: number) => { if (restoreOffset.current === null) setScrollOffset(offset) },
  }
}

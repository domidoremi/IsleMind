import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { AppState, Platform, type FlatList, type PointerEvent } from 'react-native'
import type { DocumentRepository } from '@/modules/documents'
import { buildDocumentCatalogRows, createDocumentSummarySelector, type DocumentCatalogRow } from './documentLibraryPresentation'
import { useDocumentLibraryViewState } from './useDocumentLibraryViewState'

interface ScrollRestoration {
  restoreOffset: number | null
  requestedOffset: number | null
  offset: number
  viewportHeight: number
  contentHeight: number
}
type WebScrollIntent = { defaultPrevented: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }

interface CatalogReadState {
  repository: DocumentRepository
  status: 'loading' | 'ready' | 'error'
}

function currentLocalDay() {
  return new Date(Date.now()).setHours(0, 0, 0, 0)
}

export function useDocumentCatalogController(repository: DocumentRepository) {
  const { i18n } = useTranslation()
  const state = useDocumentLibraryViewState(repository)
  const { documents, query, sort, hasSnapshot, refreshDocuments, getScrollOffset, setScrollOffset } = state
  const list = useRef<FlatList<DocumentCatalogRow>>(null)
  const scroll = useMemo<ScrollRestoration>(() => ({ restoreOffset: getScrollOffset(), requestedOffset: null, offset: 0, viewportHeight: 0, contentHeight: 0 }), [getScrollOffset])
  const activeScroll = useRef<ScrollRestoration | null>(null)
  const [readState, setReadState] = useState<CatalogReadState>(() => ({ repository, status: 'loading' }))
  const status = readState.repository === repository ? readState.status : 'loading'
  const [attempt, setAttempt] = useState(0)
  const [calendarDay, setCalendarDay] = useState(currentLocalDay)
  const retainingRows = hasSnapshot && documents.length > 0
  const language = i18n?.language ?? 'zh-CN'
  const selectSummaries = useMemo(() => createDocumentSummarySelector(documents, sort, language), [documents, sort, language])
  const visible = useMemo(() => selectSummaries(query), [selectSummaries, query])
  const localDay = sort === 'updated' ? calendarDay : 0
  const rows = useMemo(() => buildDocumentCatalogRows(visible, sort, language, localDay), [visible, sort, language, localDay])

  // A new repository gets a fresh native list and measurements for its own visit.
  useLayoutEffect(() => {
    activeScroll.current = scroll
    return () => { if (activeScroll.current === scroll) activeScroll.current = null }
  }, [scroll])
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
    setReadState({ repository, status: 'loading' })
    void refreshDocuments(controller.signal).then(() => {
      if (controller.signal.aborted) return
      setCalendarDay(currentLocalDay())
      setReadState({ repository, status: 'ready' })
    }).catch(() => {
      if (controller.signal.aborted) return
      setCalendarDay(currentLocalDay())
      setReadState({ repository, status: 'error' })
    })
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
      activity.remove()
    }
  }, [attempt, refreshDocuments, repository]))

  function resetScroll() {
    scroll.restoreOffset = null
    scroll.requestedOffset = null
    scroll.offset = 0
    setScrollOffset(0)
    list.current?.scrollToOffset({ offset: 0, animated: false })
  }
  function restoreScroll() {
    if (!retainingRows || scroll.restoreOffset === null || scroll.viewportHeight <= 0 || scroll.contentHeight <= 0) return
    const offset = Math.min(scroll.restoreOffset, Math.max(0, scroll.contentHeight - scroll.viewportHeight))
    // FlatList measures more rows after each batch; a command does not confirm arrival.
    if (list.current && scroll.requestedOffset !== offset) {
      scroll.requestedOffset = offset
      list.current.scrollToOffset({ offset, animated: false })
    }
  }
  function cancelRestoration() {
    if (activeScroll.current !== scroll || scroll.restoreOffset === null) return
    scroll.restoreOffset = null
    setScrollOffset(scroll.offset)
  }

  return {
    ...state, rows, visible, language, list, status, retainingRows,
    retry: () => setAttempt(value => value + 1),
    changeQuery: (value: string) => {
      if (activeScroll.current !== scroll) return
      setCalendarDay(currentLocalDay())
      state.setQuery(value); resetScroll()
    },
    changeSort: (value: typeof sort) => {
      if (activeScroll.current !== scroll || !state.setSort(value)) return
      setCalendarDay(currentLocalDay())
      resetScroll()
    },
    onViewport: (height: number) => {
      if (activeScroll.current !== scroll) return
      scroll.viewportHeight = height; restoreScroll()
    },
    onContent: (height: number) => {
      if (activeScroll.current !== scroll) return
      scroll.contentHeight = height; restoreScroll()
    },
    onScroll: (offset: number) => {
      if (activeScroll.current !== scroll) return
      scroll.offset = offset
      if (scroll.restoreOffset !== null) {
        if (offset < scroll.restoreOffset) return
        scroll.restoreOffset = null
      }
      setScrollOffset(offset)
    },
    scrollIntentProps: {
      onScrollBeginDrag: cancelRestoration,
      ...(Platform.OS === 'web' ? {
        onWheel: (event: WebScrollIntent & { deltaY: number }) => {
          if (!event.defaultPrevented && event.deltaY && !event.ctrlKey && !event.shiftKey) cancelRestoration()
        },
        onKeyDown: (event: WebScrollIntent & { key: string; target: unknown }) => {
          if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
          const target = event.target as HTMLElement | null
          if (target?.closest('input, textarea, select, button, a, [contenteditable="true"], [role="button"], [role="slider"], [role="tab"], [role="radio"]')) return
          if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelRestoration()
        },
        onPointerDown: (event: PointerEvent) => {
          if (event.nativeEvent.isPrimary && event.nativeEvent.button === 0) cancelRestoration()
        },
      } : {}),
    },
  }
}

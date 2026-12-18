import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type PointerEvent } from 'react-native'
import { useReadingChrome } from '@/presentation/layout/useReadingChrome'

type Position = { offset: number; contentHeight: number; viewportHeight: number }
type WebScrollIntent = { defaultPrevented: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }
export type SourceReadingSession = {
  offset: (key: string) => number
  report: (key: string, position: Position, restoreOffset?: number) => void
}

/** Numeric reading positions belong to this open route, never to the source record. */
export function useSourceReadingSession(identity: string) {
  const positions = useRef(new Map<string, number>())
  const committedSession = useRef<SourceReadingSession | null>(null)
  const chrome = useReadingChrome(identity)
  const update = chrome.update
  const session = useMemo<SourceReadingSession>(() => ({
    offset: key => positions.current.get(JSON.stringify([identity, key])) ?? 0,
    report: (key, position, restoreOffset) => {
      // Returning to a source reuses its position, but not its old event callbacks.
      if (committedSession.current !== session) return
      const entry = JSON.stringify([identity, key])
      positions.current.delete(entry)
      positions.current.set(entry, restoreOffset ?? position.offset)
      if (positions.current.size > 64) positions.current.delete(positions.current.keys().next().value!)
      update(position.offset, position.contentHeight, position.viewportHeight)
    },
  }), [identity, update])
  useLayoutEffect(() => {
    committedSession.current = session
    return () => { committedSession.current = null }
  }, [session])
  return { chrome, session }
}

/** Virtualized readers can keep restoring while additional sections are measured. */
export function useSourceReaderPosition(session: SourceReadingSession | undefined, key: string, ready: boolean,
  scrollTo: (offset: number) => void, options?: { progressive?: boolean }) {
  const metrics = useRef({ contentHeight: 0, viewportHeight: 0, offset: 0 })
  const restored = useRef(false)
  const pendingOffset = useRef<number | null>(null)
  const requestedOffset = useRef<number | null>(null)
  const move = useRef(scrollTo)
  move.current = scrollTo
  const progressive = options?.progressive === true
  // A repeat visit can restore the same key, but needs its own event callbacks.
  const list = useMemo(() => ({ session, key, ready, progressive }), [session, key, ready, progressive])
  const committedList = useRef<typeof list | null>(null)

  const report = useCallback(() => list.session?.report(list.key, metrics.current, pendingOffset.current ?? undefined), [list])
  const restore = useCallback(() => {
    if (!list.ready) return
    const position = metrics.current
    if (!position.contentHeight || !position.viewportHeight) return
    if (!restored.current) pendingOffset.current = list.session?.offset(list.key) ?? 0
    if (pendingOffset.current !== null) {
      const maximum = Math.max(0, position.contentHeight - position.viewportHeight)
      position.offset = Math.min(pendingOffset.current, maximum)
      restored.current = true
      if (!list.progressive) pendingOffset.current = null
      if (requestedOffset.current !== position.offset) {
        requestedOffset.current = position.offset
        move.current(position.offset)
      }
    }
    report()
  }, [list, report])

  useLayoutEffect(() => {
    restored.current = false
    pendingOffset.current = null
    requestedOffset.current = null
    // A loading header is not the final source's measured content.
    metrics.current = { contentHeight: 0, viewportHeight: 0, offset: 0 }
    committedList.current = list
    return () => { committedList.current = null }
  }, [list])

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    if (committedList.current !== list) return
    metrics.current.viewportHeight = event.nativeEvent.layout.height
    restore()
  }, [list, restore])
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    if (committedList.current !== list) return
    metrics.current.contentHeight = height
    restore()
  }, [list, restore])
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (committedList.current !== list || !list.ready || !restored.current) return
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
    // Hidden stack routes report zero layouts; they cannot replace a reading position.
    if (contentSize.height <= 0 || layoutMeasurement.height <= 0) return
    if (list.progressive) {
      // A queued scroll can carry sizes from before the latest measurements.
      metrics.current.offset = Math.max(0, contentOffset.y)
      // A command is not an acknowledgment; native scroll events can be throttled.
      if (pendingOffset.current !== null && metrics.current.offset >= pendingOffset.current) pendingOffset.current = null
    } else {
      metrics.current = { offset: Math.max(0, contentOffset.y), contentHeight: contentSize.height, viewportHeight: layoutMeasurement.height }
    }
    report()
  }, [list, report])
  const cancelRestoration = useCallback(() => {
    if (committedList.current !== list || !list.ready || !list.progressive) return
    pendingOffset.current = null
    restored.current = true
    if (metrics.current.contentHeight > 0 && metrics.current.viewportHeight > 0) report()
  }, [list, report])
  const onWheel = useCallback((event: WebScrollIntent & { deltaY: number }) => {
    if (!event.defaultPrevented && event.deltaY && !event.ctrlKey && !event.shiftKey) cancelRestoration()
  }, [cancelRestoration])
  const onKeyDown = useCallback((event: WebScrollIntent & { key: string; target: unknown }) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, button, a, [contenteditable="true"], [role="button"], [role="slider"], [role="tab"], [role="radio"]')) return
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancelRestoration()
  }, [cancelRestoration])
  const onPointerDown = useCallback((event: PointerEvent) => {
    // Clicking or selecting text also takes ownership of the current position.
    if (event.nativeEvent.isPrimary && event.nativeEvent.button === 0) cancelRestoration()
  }, [cancelRestoration])
  return { onScroll, onLayout, onContentSizeChange, onScrollBeginDrag: cancelRestoration, scrollEventThrottle: 32,
    ...(Platform.OS === 'web' && progressive ? { onWheel, onKeyDown, onPointerDown } : {}),
  }
}

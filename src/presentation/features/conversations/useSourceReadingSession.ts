import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from 'react-native'
import { useReadingChrome } from '@/presentation/layout/useReadingChrome'

type Position = { offset: number; contentHeight: number; viewportHeight: number }
export type SourceReadingSession = {
  offset: (key: string) => number
  report: (key: string, position: Position) => void
}

/** Numeric reading positions belong to this open route, never to the source record. */
export function useSourceReadingSession(identity: string) {
  const positions = useRef(new Map<string, number>())
  const committedSession = useRef<SourceReadingSession | null>(null)
  const chrome = useReadingChrome(identity)
  const update = chrome.update
  const session = useMemo<SourceReadingSession>(() => ({
    offset: key => positions.current.get(JSON.stringify([identity, key])) ?? 0,
    report: (key, position) => {
      // Returning to a source reuses its position, but not its old event callbacks.
      if (committedSession.current !== session) return
      const entry = JSON.stringify([identity, key])
      positions.current.delete(entry)
      positions.current.set(entry, position.offset)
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

/** Restore only once the current source has content and a measured reading viewport. */
export function useSourceReaderPosition(session: SourceReadingSession | undefined, key: string, ready: boolean, scrollTo: (offset: number) => void) {
  const metrics = useRef({ contentHeight: 0, viewportHeight: 0, offset: 0 })
  const restored = useRef(false)
  const move = useRef(scrollTo)
  move.current = scrollTo
  // A repeat visit can restore the same key, but needs its own event callbacks.
  const list = useMemo(() => ({ session, key, ready }), [session, key, ready])
  const committedList = useRef<typeof list | null>(null)

  const report = useCallback(() => list.session?.report(list.key, metrics.current), [list])
  const restore = useCallback(() => {
    if (!list.ready) return
    const position = metrics.current
    if (!position.contentHeight || !position.viewportHeight) return
    if (!restored.current) {
      position.offset = Math.min(list.session?.offset(list.key) ?? 0, Math.max(0, position.contentHeight - position.viewportHeight))
      restored.current = true
      move.current(position.offset)
    }
    report()
  }, [list, report])

  useLayoutEffect(() => {
    restored.current = false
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
    metrics.current = { offset: Math.max(0, contentOffset.y), contentHeight: contentSize.height, viewportHeight: layoutMeasurement.height }
    report()
  }, [list, report])
  return { onScroll, onLayout, onContentSizeChange, scrollEventThrottle: 32 }
}

import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { Platform } from 'react-native'

type ScrollHost = { getScrollableNode(): unknown }
type ScrollIntentEvent = { target: unknown; defaultPrevented: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }
type WheelIntentEvent = ScrollIntentEvent & { deltaY: number }
type KeyIntentEvent = ScrollIntentEvent & { key: string }
type TouchIntentEvent = ScrollIntentEvent & { nativeEvent: { touches: ArrayLike<{ pageX: number; pageY: number }> } }

const SCROLL_INTENT_SETTLE_MS = 180
const TOUCH_SCROLL_SLOP = 6

/** Web scrolling does not emit native drag lifecycle events. */
export function useChatWebScrollIntent({ active, conversationId, listRef, onStart, onIntent, onEnd, onCancel }: {
  active: boolean
  conversationId: string
  listRef: RefObject<ScrollHost | null>
  onStart: () => void
  onIntent: () => void
  onEnd: () => void
  onCancel: () => void
}) {
  const latest = useRef({ active, conversationId, onStart, onIntent, onEnd, onCancel })
  latest.current = { active, conversationId, onStart, onIntent, onEnd, onCancel }
  const session = useRef<{ end: () => void; cancel: () => void; timer: ReturnType<typeof setTimeout> } | null>(null)
  const touch = useRef<{ x: number; y: number; moving: boolean } | null>(null)
  const finish = useCallback(() => {
    const current = session.current
    if (!current) return
    session.current = null
    clearTimeout(current.timer)
    current.end()
  }, [])
  const cancel = useCallback(() => {
    if (Platform.OS !== 'web') return
    touch.current = null
    const current = session.current
    session.current = null
    if (current) clearTimeout(current.timer)
    // The controller may still hold its momentum-release timer after the
    // wheel burst has ended. Tear it down immediately when leaving the view.
    const cancelInteraction = current?.cancel ?? latest.current.onCancel
    cancelInteraction()
  }, [])
  useEffect(() => cancel, [active, conversationId, cancel])

  const begin = useCallback((event: ScrollIntentEvent, direction: number, fromTouch = false) => {
    if (Platform.OS !== 'web' || !latest.current.active || latest.current.conversationId !== conversationId || event.defaultPrevented) return
    const scroll = listRef.current?.getScrollableNode() as HTMLElement | undefined
    const target = event.target as HTMLElement | null
    if (!scroll || !target || !scroll.contains(target)) return
    // A code block or embedded reader may consume this gesture before it
    // reaches the conversation. Let scroll chaining at its boundary proceed.
    for (let element: HTMLElement | null = target; element && element !== scroll; element = element.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1) {
        if (direction < 0 ? element.scrollTop > 0 : element.scrollTop < element.scrollHeight - element.clientHeight - 1) return
      }
    }
    // A latest/focus request can start between two inputs in the same burst.
    latest.current.onIntent()
    if (!session.current) latest.current.onStart()
    else clearTimeout(session.current.timer)
    // Stop an already-started smooth scroll as well as the controller's
    // deferred corrections. The browser still performs the user's gesture.
    if (!fromTouch || !session.current) scroll.scroll({ top: scroll.scrollTop, left: scroll.scrollLeft, behavior: 'instant' })
    session.current = { end: latest.current.onEnd, cancel: latest.current.onCancel, timer: setTimeout(finish, SCROLL_INTENT_SETTLE_MS) }
  }, [conversationId, finish, listRef])

  const onWheel = useCallback((event: WheelIntentEvent) => {
    if (!event.deltaY || event.ctrlKey || event.shiftKey) return
    begin(event, Math.sign(event.deltaY))
  }, [begin])
  const onKeyDown = useCallback((event: KeyIntentEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, button, a, [contenteditable="true"], [role="button"], [role="slider"], [role="tab"], [role="radio"]')) return
    const direction = event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home' || (event.key === ' ' && event.shiftKey) ? -1
      : event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'End' || event.key === ' ' ? 1 : 0
    if (direction) begin(event, direction)
  }, [begin])

  const onTouchStart = useCallback(({ nativeEvent: { touches } }: TouchIntentEvent) => {
    touch.current = touches.length === 1 ? { x: touches[0].pageX, y: touches[0].pageY, moving: false } : null
  }, [])
  const onTouchMove = useCallback((event: TouchIntentEvent) => {
    const { touches } = event.nativeEvent
    const last = touch.current
    if (touches.length !== 1) { touch.current = null; return }
    if (!last) return
    const { pageX, pageY } = touches[0]
    const dx = pageX - last.x, dy = pageY - last.y
    if (!last.moving && Math.max(Math.abs(dx), Math.abs(dy)) < TOUCH_SCROLL_SLOP) return
    if (!last.moving && Math.abs(dx) >= Math.abs(dy)) { touch.current = null; return }
    touch.current = { x: pageX, y: pageY, moving: true }
    if (dy) begin(event, -Math.sign(dy), true)
  }, [begin])
  const endTouch = useCallback(() => { touch.current = null }, [])

  return Platform.OS === 'web' ? { onWheel, onKeyDown, onTouchStart, onTouchMove, onTouchEnd: endTouch, onTouchCancel: endTouch } : {}
}

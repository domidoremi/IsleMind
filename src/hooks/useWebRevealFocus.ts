import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Platform, type GestureResponderEvent, type View } from 'react-native'

export function focusedWebPressTarget(event?: GestureResponderEvent) {
  if (Platform.OS !== 'web' || !event) return undefined
  // RN Web can dispatch keyboard presses from a document keyup listener.
  const candidates = [event.currentTarget, event.target] as unknown as (HTMLElement | undefined)[]
  return candidates.find(node => node && node.ownerDocument?.activeElement === node)
}

type PendingRevealFocus = {
  trigger: HTMLElement
  focusMoved: boolean
  completed: boolean
  stopWatching: () => void
}

export function useWebRevealFocus<Target = View>() {
  const [request, setRequest] = useState<{ targetId: string; pending: PendingRevealFocus }>()
  const pendingFocus = useRef<PendingRevealFocus | null>(null)
  const focusTarget = useRef<Target | null>(null)
  const targetRef = useCallback((target: Target | null) => { focusTarget.current = target }, [])

  useLayoutEffect(() => () => {
    pendingFocus.current?.stopWatching()
    pendingFocus.current = null
  }, [])

  useLayoutEffect(() => {
    if (!request || pendingFocus.current !== request.pending) return
    const { trigger, focusMoved } = request.pending
    request.pending.stopWatching()
    pendingFocus.current = null
    const target = focusTarget.current as unknown as HTMLElement | null
    if (focusMoved || !target?.isConnected) return
    const { ownerDocument } = trigger
    const { activeElement, body } = ownerDocument
    if (target.ownerDocument === ownerDocument && (!activeElement || activeElement === body || activeElement === trigger)) target.focus()
  }, [request])

  function prepareFocusAfterReveal(event: GestureResponderEvent) {
    pendingFocus.current?.stopWatching()
    pendingFocus.current = null
    const trigger = focusedWebPressTarget(event)
    if (!trigger) return undefined
    const { ownerDocument } = trigger
    const rememberFocusMove = (next: FocusEvent) => { if (next.target !== trigger) pending.focusMoved = true }
    const pending: PendingRevealFocus = {
      trigger, focusMoved: false, completed: false,
      stopWatching: () => ownerDocument.removeEventListener('focusin', rememberFocusMove),
    }
    pendingFocus.current = pending
    ownerDocument.addEventListener('focusin', rememberFocusMove)
    // Async callers finish once: a target queues the reveal; undefined releases an unused request.
    return (targetId: string | undefined) => {
      if (pendingFocus.current !== pending || pending.completed) return
      pending.completed = true
      if (targetId === undefined) {
        pending.stopWatching()
        pendingFocus.current = null
      } else setRequest({ targetId, pending })
    }
  }

  const focusAfterReveal = (event: GestureResponderEvent, targetId: string | undefined) => prepareFocusAfterReveal(event)?.(targetId)
  return { targetId: request?.targetId, targetRef, focusAfterReveal, prepareFocusAfterReveal }
}

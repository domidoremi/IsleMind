import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Platform, type GestureResponderEvent, type View } from 'react-native'

type RevealEvent = GestureResponderEvent | KeyboardEvent<HTMLElement>

export function focusedWebPressTarget(event?: RevealEvent) {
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
  const [request, setRequest] = useState<{ targetId: string; pending: PendingRevealFocus; restoreTrigger: boolean }>()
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
    const target = request.restoreTrigger ? trigger : focusTarget.current as unknown as HTMLElement | null
    if (focusMoved || !target?.isConnected) return
    const { ownerDocument } = trigger
    const { activeElement, body } = ownerDocument
    if (request.restoreTrigger && activeElement === trigger) return
    if (target.ownerDocument === ownerDocument && (!activeElement || activeElement === body || activeElement === trigger)) target.focus()
  }, [request])

  function prepareFocusAfterReveal(event: RevealEvent, destination: 'target' | 'trigger' = 'target') {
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
      } else setRequest({ targetId, pending, restoreTrigger: destination === 'trigger' })
    }
  }

  const focusAfterReveal = (event: RevealEvent, targetId: string | undefined) => prepareFocusAfterReveal(event)?.(targetId)
  function focusAfterKeyboardReveal(event: RevealEvent, targetId: string) {
    if (Platform.OS !== 'web') return
    const press = (event?.nativeEvent ?? event) as unknown as PointerEvent | undefined
    if (press?.type === 'keyup' || (press?.type === 'click' && press.detail === 0 && !press.pointerType)) {
      focusAfterReveal(event, targetId)
    }
  }
  return { targetId: request?.targetId, targetRef, focusAfterReveal, focusAfterKeyboardReveal, prepareFocusAfterReveal }
}

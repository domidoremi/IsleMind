import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Platform, type GestureResponderEvent, type View } from 'react-native'

export function focusedWebPressTarget(event?: GestureResponderEvent) {
  if (Platform.OS !== 'web' || !event) return undefined
  // RN Web can dispatch keyboard presses from a document keyup listener.
  const candidates = [event.currentTarget, event.target] as unknown as (HTMLElement | undefined)[]
  return candidates.find(node => node && node.ownerDocument?.activeElement === node)
}

export function useWebRevealFocus<Target = View>() {
  const [request, setRequest] = useState<{ targetId: string }>()
  const pendingTrigger = useRef<HTMLElement | null>(null)
  const focusTarget = useRef<Target | null>(null)
  const targetRef = useCallback((target: Target | null) => { focusTarget.current = target }, [])

  useLayoutEffect(() => {
    const trigger = pendingTrigger.current
    pendingTrigger.current = null
    const target = focusTarget.current as unknown as HTMLElement | null
    if (!trigger || !target?.isConnected) return
    const { ownerDocument } = trigger
    const { activeElement, body } = ownerDocument
    if (target.ownerDocument === ownerDocument && (!activeElement || activeElement === body || activeElement === trigger)) target.focus()
  }, [request])

  function prepareFocusAfterReveal(event: GestureResponderEvent) {
    const trigger = focusedWebPressTarget(event)
    if (!trigger) return undefined
    return (targetId: string | undefined) => {
      if (targetId === undefined) return
      pendingTrigger.current = trigger
      setRequest({ targetId })
    }
  }

  const focusAfterReveal = (event: GestureResponderEvent, targetId: string | undefined) => prepareFocusAfterReveal(event)?.(targetId)
  return { targetId: request?.targetId, targetRef, focusAfterReveal, prepareFocusAfterReveal }
}

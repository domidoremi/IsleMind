import { useCallback, useRef } from 'react'
import { useFocusEffect } from 'expo-router'
import type { GestureResponderEvent } from 'react-native'
import type { useIsleDialog } from '@/components/ui/isle'
import { focusedWebPressTarget } from '@/hooks/useWebRevealFocus'

// RN Web may try to return focus while the action is still disabled.
export function useWebDialogReturnFocus(busy: boolean, dialog: ReturnType<typeof useIsleDialog>) {
  const pending = useRef<{ target: HTMLElement; lifetime: AbortSignal } | undefined>(undefined)
  useFocusEffect(useCallback(() => () => { pending.current = undefined }, []))

  useFocusEffect(useCallback(() => {
    const request = pending.current
    if (busy || !request) return
    let frame: number | undefined
    let unsubscribe: (() => void) | undefined
    const restoreAfterDialogs = () => {
      if (pending.current !== request || dialog.hasPendingDialogs() || frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (pending.current !== request || dialog.hasPendingDialogs()) return
        unsubscribe?.()
        unsubscribe = undefined
        pending.current = undefined
        const { target, lifetime } = request
        if (lifetime.aborted || !target.isConnected) return
        const { activeElement, body } = target.ownerDocument
        if (!activeElement || activeElement === body) target.focus()
      })
    }
    unsubscribe = dialog.subscribeDialogs(restoreAfterDialogs)
    restoreAfterDialogs()
    return () => {
      unsubscribe?.()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [busy, dialog]))

  return (event: GestureResponderEvent, lifetime: AbortSignal) => {
    const target = focusedWebPressTarget(event)
    pending.current = target ? { target, lifetime } : undefined
  }
}

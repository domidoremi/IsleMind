import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { GestureResponderEvent } from 'react-native'
import { restoreAccessibilityFocus } from '@/platform/native/restoreAccessibilityFocus'

type FocusControl = GestureResponderEvent['currentTarget']
type FocusTarget = FocusControl | (() => FocusControl | null)

/** Keep deferred focus with its mounted owner; newer navigation cancels stale work. */
export function useAccessibilityFocus() {
  const cleanup = useRef<(() => void) | undefined>(undefined)
  const cancel = useCallback(() => { cleanup.current?.(); cleanup.current = undefined }, [])
  useEffect(() => cancel, [cancel])
  const restore = useCallback((target: FocusTarget, defer = false) => {
    cancel()
    const apply = () => {
      cleanup.current = undefined
      const control = typeof target === 'function' ? target() : target
      if (control) cleanup.current = restoreAccessibilityFocus(control)
    }
    if (!defer) { apply(); return }
    const frame = requestAnimationFrame(apply)
    cleanup.current = () => cancelAnimationFrame(frame)
  }, [cancel])
  return useMemo(() => ({ restore, cancel }), [restore, cancel])
}

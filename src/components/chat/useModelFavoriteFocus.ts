import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { Platform, type GestureResponderEvent } from 'react-native'
import type { TextInput } from '@/components/ui/AppText'
import { useAccessibilityFocus } from '@/hooks/useAccessibilityFocus'

export type ModelFavoriteControl = GestureResponderEvent['currentTarget']

/** A removed favorite returns to search; a surviving button regains focus after its save lock. */
export function useModelFavoriteFocus(viewKey: string, visibleKeys: readonly string[], busy: boolean, search: RefObject<TextInput | null>) {
  const focus = useAccessibilityFocus()
  const pending = useRef<{ key: string; control: ModelFavoriteControl; viewKey: string } | undefined>(undefined)
  const releaseListeners = useRef<(() => void) | undefined>(undefined)
  const cancel = useCallback(() => {
    pending.current = undefined
    releaseListeners.current?.()
    releaseListeners.current = undefined
    focus.cancel()
  }, [focus])
  const request = useCallback((key: string, control?: ModelFavoriteControl) => {
    cancel()
    if (!control) return
    if (Platform.OS === 'web') {
      const element = control as unknown as HTMLElement
      if (!element.contains(document.activeElement)) return
      // Any subsequent user interaction takes precedence over this save's focus return.
      const events = ['pointerdown', 'keydown', 'focusin', 'wheel'] as const
      for (const event of events) document.addEventListener(event, cancel, true)
      releaseListeners.current = () => {
        for (const event of events) document.removeEventListener(event, cancel, true)
      }
    }
    pending.current = { key, control, viewKey }
  }, [cancel, viewKey])
  useLayoutEffect(() => {
    const current = pending.current
    if (!current) return
    if (current.viewKey !== viewKey) { cancel(); return }
    const remainsVisible = visibleKeys.includes(current.key)
    if (remainsVisible && busy) return
    const target = remainsVisible ? current.control : search.current as unknown as ModelFavoriteControl | null
    cancel()
    if (target) focus.restore(target)
  }, [viewKey, visibleKeys, busy, search, cancel, focus])
  useEffect(() => cancel, [cancel])
  return { request, cancel }
}

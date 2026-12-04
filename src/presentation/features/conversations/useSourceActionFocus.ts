import { useCallback, useLayoutEffect, useRef } from 'react'
import { Platform, type GestureResponderEvent, type View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { useAccessibilityFocus } from '@/hooks/useAccessibilityFocus'

type Action = 'sections' | 'refresh'
type Control = GestureResponderEvent['currentTarget']

/** Commands scroll with the keyed reader, while their pending focus belongs to the route. */
export function useSourceActionFocus(identity: string, loading: boolean) {
  const sections = useRef<View>(null)
  const refresh = useRef<View>(null)
  const focus = useAccessibilityFocus()
  const pending = useRef<{ action: Action; identity: string } | undefined>(undefined)
  const release = useRef<(() => void) | undefined>(undefined)
  const cancel = useCallback(() => {
    pending.current = undefined
    release.current?.()
    release.current = undefined
    focus.cancel()
  }, [focus])
  useFocusEffect(useCallback(() => cancel, [cancel]))
  const request = useCallback((action: Action, control?: Control) => {
    cancel()
    if (!control) return
    if (Platform.OS === 'web') {
      if (!(control as unknown as HTMLElement).contains(document.activeElement)) return
      const events = ['pointerdown', 'keydown', 'focusin', 'wheel'] as const
      for (const event of events) document.addEventListener(event, cancel, true)
      release.current = () => {
        for (const event of events) document.removeEventListener(event, cancel, true)
      }
    }
    pending.current = { action, identity }
  }, [cancel, identity])
  useLayoutEffect(() => {
    const current = pending.current
    if (!current) return
    if (current.identity !== identity) { cancel(); return }
    if (loading) return
    const target = (current.action === 'sections' ? sections : refresh).current
    cancel()
    if (target) focus.restore(target as unknown as Control)
  })
  return { sections, refresh, request, cancel }
}

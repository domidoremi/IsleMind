import { useRef } from 'react'
import { Platform, type GestureResponderEvent, type PointerEvent } from 'react-native'

const DRAG_DISTANCE = 10

// RN Web delivers its ordinary onPress from DOM click even after a same-row
// drag. Native ScrollView and Pressable already arbitrate their own responder.
export function useConversationRowPress() {
  const pointer = useRef<{ id: number; x: number; y: number; held: boolean; cancelled: boolean }>(undefined)
  const web = Platform.OS === 'web'

  function trackMovement({ nativeEvent: event }: PointerEvent) {
    const current = pointer.current
    if (current?.held && current.id === event.pointerId && Math.hypot(event.clientX - current.x, event.clientY - current.y) > DRAG_DISTANCE) {
      current.cancelled = true
    }
  }

  const pointerHandlers = web ? {
    onPointerDown({ nativeEvent: event }: PointerEvent) {
      if (event.isPrimary && event.button === 0) {
        pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY, held: true, cancelled: false }
      }
    },
    onPointerMove: trackMovement,
    onPointerLeave: trackMovement,
    onPointerUp(event: PointerEvent) {
      trackMovement(event)
      if (pointer.current?.id === event.nativeEvent.pointerId) pointer.current.held = false
    },
    onPointerCancel({ nativeEvent: event }: PointerEvent) {
      if (pointer.current?.id === event.pointerId) {
        pointer.current.held = false
        pointer.current.cancelled = true
      }
    },
  } : undefined

  function onRowPress(action: () => void) {
    return (event: GestureResponderEvent) => {
      if (web && pointer.current?.cancelled) {
        const source = event?.nativeEvent as { type?: string; detail?: number; pointerId?: number } | undefined
        const samePointer = source?.pointerId == null || source.pointerId === pointer.current.id
        // Keyboard and assistive activations need neither pointerdown nor click detail.
        if (samePointer && (source?.type === 'click' && (source.detail ?? 0) > 0
          || source?.type === 'touchstart' || source?.type === 'mousedown' || source?.type === 'pointerdown')) return
      }
      action()
    }
  }

  return { pointerHandlers, onRowPress }
}

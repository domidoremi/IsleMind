import { useCallback, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from 'react'
import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '@/types/chatContracts'

type ReadingAnchor = { id: string; within: number }

/** Retained routes may be measured while hidden. Keep the last visible message,
 * not those hidden measurements, as the reader's return location. */
export function useChatReadingPosition({ active, conversationId, focusKey, messages, listRef, autoStickToBottom, onBegin }: {
  active: boolean
  conversationId: string
  focusKey?: string
  messages: Message[]
  listRef: RefObject<FlashListRef<Message> | null>
  autoStickToBottom: MutableRefObject<boolean>
  onBegin: () => void
}) {
  const latest = useRef({ active, messages, onBegin })
  latest.current = { active, messages, onBegin }
  const previous = useRef({ active, conversationId, focusKey })
  const anchor = useRef<ReadingAnchor | undefined>(undefined)
  const request = useRef<{ anchor: ReadingAnchor; attempts: number; offset?: number; stable: number } | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = undefined
    request.current = undefined
  }, [])
  const pending = useCallback(() => !!request.current, [])

  const record = useCallback((scrollY: number) => {
    const list = listRef.current
    if (!latest.current.active || request.current || !list || !Number.isFinite(scrollY)) return
    if (autoStickToBottom.current) { anchor.current = undefined; return }
    const index = list.getFirstVisibleIndex()
    const message = latest.current.messages[index]
    const layout = index >= 0 ? list.getLayout(index) : undefined
    if (!message || !layout || layout.height <= 0) return
    anchor.current = { id: message.id, within: scrollY - layout.y - list.getFirstItemOffset() }
  }, [autoStickToBottom, listRef])

  const attempt = useCallback(() => {
    const current = request.current
    const list = listRef.current
    if (!current || !latest.current.active) return
    current.attempts += 1
    const index = latest.current.messages.findIndex(message => message.id === current.anchor.id)
    if (index < 0) { cancel(); return }
    const layout = list?.getLayout(index)
    if (list && layout && layout.height > 0) {
      const within = Math.min(current.anchor.within, Math.max(0, layout.height - 1))
      const offset = Math.max(0, layout.y + list.getFirstItemOffset() + within)
      current.stable = current.offset !== undefined && Math.abs(offset - current.offset) < 1 ? current.stable + 1 : 0
      current.offset = offset
      autoStickToBottom.current = false
      if (current.stable >= 3) { cancel(); return }
      list.scrollToOffset({ offset, animated: false, skipFirstItemOffset: true })
    }
    if (current.attempts >= 10) { cancel(); return }
    timer.current = setTimeout(() => { timer.current = undefined; attempt() }, 80)
  }, [autoStickToBottom, cancel, listRef])

  useLayoutEffect(() => {
    const last = previous.current
    previous.current = { active, conversationId, focusKey }
    // A send can claim the bottom just before coverage, before onScroll drops the old anchor.
    if (last.conversationId !== conversationId || last.focusKey !== focusKey || autoStickToBottom.current) {
      cancel(); anchor.current = undefined
      return
    }
    if (!active) { cancel(); return }
    if (!last.active && anchor.current) {
      request.current = { anchor: { ...anchor.current }, attempts: 0, stable: 0 }
      autoStickToBottom.current = false
      latest.current.onBegin()
      // Wait for the reactivated route to have a visible layout.
      timer.current = setTimeout(() => { timer.current = undefined; attempt() }, 80)
    }
  }, [active, conversationId, focusKey, attempt, autoStickToBottom, cancel])
  useLayoutEffect(() => cancel, [cancel])
  return { record, cancel, pending }
}

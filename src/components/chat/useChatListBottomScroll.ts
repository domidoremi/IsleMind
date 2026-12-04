import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '@/types/chatContracts'
import type { MessageScrollViewport } from './messageListNavigation'
import { scrollChatListToEnd } from './scrollChatListToEnd'

/** Own every correction after a far jump. Virtualized rows can change height
 * after the first scroll; user interaction and route changes cancel the work. */
export function useChatListBottomScroll({ active, conversationId, listRef, viewportRef }: {
  active: boolean
  conversationId: string
  listRef: RefObject<FlashListRef<Message> | null>
  viewportRef: RefObject<MessageScrollViewport>
}) {
  const owner = useRef({ active, conversationId })
  owner.current = { active, conversationId }
  const requestRef = useRef<{ list: FlashListRef<Message>; conversationId: string; attempts: number; stable: number; contentHeight?: number; viewportHeight?: number } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = undefined
    requestRef.current = null
  }, [])
  const attempt = useCallback((animated = false) => {
    const request = requestRef.current
    if (!request) return
    if (!owner.current.active || owner.current.conversationId !== request.conversationId || listRef.current !== request.list) { cancel(); return }
    const viewport = viewportRef.current
    const atBottom = viewport.viewportHeight > 0 && viewport.contentHeight > 0
      && viewport.contentHeight - viewport.viewportHeight - viewport.scrollY < 2
    request.stable = atBottom && request.contentHeight === viewport.contentHeight && request.viewportHeight === viewport.viewportHeight ? request.stable + 1 : 0
    request.contentHeight = viewport.contentHeight
    request.viewportHeight = viewport.viewportHeight
    if (request.stable >= 3 || request.attempts >= 12) { cancel(); return }
    request.attempts += 1
    scrollChatListToEnd(request.list, animated)
    timer.current = setTimeout(() => { timer.current = undefined; attempt() }, animated ? 240 : 80)
  }, [cancel, listRef, viewportRef])
  const request = useCallback((animated: boolean) => {
    if (!owner.current.active || owner.current.conversationId !== conversationId || !listRef.current || requestRef.current) return
    requestRef.current = { list: listRef.current, conversationId, attempts: 0, stable: 0 }
    attempt(animated)
  }, [attempt, conversationId, listRef])
  useLayoutEffect(() => {
    if (!active) cancel()
    return cancel
  }, [active, conversationId, cancel])
  const pending = useCallback(() => requestRef.current !== null, [])
  return { request, pending, cancel }
}

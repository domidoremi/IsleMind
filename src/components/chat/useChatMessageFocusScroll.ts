import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from 'react'
import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '@/types/chatContracts'
import type { ChatMessageScrollTarget } from './chatMessageFocus'

/** One cancellable reveal per link. Layout/theme/stream updates cannot reclaim the scroll. */
export function useChatMessageFocusScroll({ target, active, listRef, autoStickToBottom, isListLoaded, topInset, onBegin, onSettled }: {
  target?: ChatMessageScrollTarget
  active: boolean
  listRef: RefObject<FlashListRef<Message> | null>
  autoStickToBottom: MutableRefObject<boolean>
  isListLoaded: () => boolean
  topInset: number
  onBegin: () => void
  onSettled?: () => void
}) {
  const latest = useRef({ target, active, isListLoaded, topInset, onBegin, onSettled })
  latest.current = { target, active, isListLoaded, topInset, onBegin, onSettled }
  const request = useRef<{ key: string; pending: boolean; attempts: number; lastOffset?: number; stable: number } | null>(null)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pause = useCallback(() => {
    if (retryTimer.current) clearTimeout(retryTimer.current)
    retryTimer.current = null
  }, [])
  const cancel = useCallback(() => {
    if (request.current) request.current.pending = false
    pause()
  }, [pause])

  const attempt = useCallback(() => {
    const current = request.current
    const input = latest.current
    const list = listRef.current
    if (!current?.pending || retryTimer.current || !input.active || !list || !input.target ||
      (input.target.index !== null && !input.isListLoaded())) return
    current.attempts += 1
    autoStickToBottom.current = false
    // scrollToIndex owns an asynchronous measurement loop that cannot be
    // cancelled. Use public measured offsets so leaving or touching the list
    // cancels every remaining correction, including while rows are recycled.
    const layout = input.target.index === null ? undefined : list.getLayout(input.target.index)
    if (input.target.index === null || layout) {
      const offset = layout ? Math.max(0, layout.y + list.getFirstItemOffset() - Math.max(8, input.topInset)) : 0
      current.stable = current.lastOffset !== undefined && Math.abs(offset - current.lastOffset) < 1 ? current.stable + 1 : 0
      current.lastOffset = offset
      if (current.stable < 2) list.scrollToOffset({ offset, animated: false, skipFirstItemOffset: true })
      else { current.pending = false; input.onSettled?.(); return }
    }
    if (current.attempts >= 10) { current.pending = false; input.onSettled?.(); return }
    retryTimer.current = setTimeout(() => { retryTimer.current = null; attempt() }, 80)
  }, [autoStickToBottom, listRef])

  useEffect(() => {
    if (!target) { cancel(); request.current = null; return }
    if (!active) { pause(); return }
    // Returning from a source keeps the reader's position, even if the same
    // route still carries its original messageId parameter. Only resume an
    // unfinished reveal if it was paused by coverage, not by the reader.
    if (request.current?.key === target.key) { attempt(); return }
    cancel()
    request.current = { key: target.key, pending: true, attempts: 0, stable: 0 }
    autoStickToBottom.current = false
    latest.current.onBegin()
    attempt()
  }, [target?.key, active, attempt, autoStickToBottom, cancel, pause])

  useEffect(() => pause, [pause])
  const pending = useCallback(() => Boolean(latest.current.target &&
    (request.current?.key !== latest.current.target.key || request.current.pending)), [])
  return { handleListLoad: attempt, cancel, pending }
}

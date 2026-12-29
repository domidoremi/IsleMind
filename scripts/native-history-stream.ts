// Imported only by the instrumented, offline ExpoRoot and its command handler.
import { createContext, useContext, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '../src/types/chatContracts'
import { useChatStreamingStore } from '../src/store/chatStreamingStore'
import type { StreamSurface } from './native-stream-fixture'

export const HistoryHomeActive = createContext(false)
type Visibility = { displayedMessages: number; visibleIndex: number }
type Attempt = StreamSurface & {
  messageId: string
  verifiedRows: readonly Message[]
  render(text: string): void
  inspect?: () => Visibility
}
type Target = {
  conversationId: string
  show(attempt?: Attempt): void
  current?: Attempt
}
const targets = new Set<Target>()

// A retained Home page can still have a valid FlashList viewport while hidden.
// Register the mounted, focused list, not a callback found on a later render.
export function useHistoryStreamList(conversationId: string, base: Message[], listRef: RefObject<FlashListRef<Message> | null>) {
  const active = useContext(HistoryHomeActive)
  const [attempt, show] = useState<Attempt>()
  useLayoutEffect(() => {
    if (!active) return
    const target: Target = { conversationId, show }
    targets.add(target)
    return () => {
      targets.delete(target)
      target.current?.fail(new Error('Stream lost its active Home list'))
    }
  }, [active, conversationId, listRef])

  // One projection per attempt. Only the mounted bubble subscribes to subsequent
  // streamingText updates, as it does for live provider output.
  const messages = useMemo(() => {
    const tail = base.at(-1)
    if (!attempt || !active || !tail || tail.id !== attempt.messageId || tail.role !== 'assistant'
      || tail.status !== 'done' || base.length !== attempt.verifiedRows.length) return base
    // This fixture has no answer branches: projectConversationDisplay makes a
    // shallow copy. Check every row once here, not on each timed text layout.
    if (attempt.verifiedRows.some((row, index) => row !== base[index])) return base
    const projected = base.slice()
    projected[base.length - 1] = { ...tail, status: 'streaming', content: '', responseText: '' }
    return projected
  }, [active, attempt, base])

  function onCommitLayoutEffect() {
    if (!attempt) return
    const inspect = () => {
      const range = listRef.current?.computeVisibleIndices()
      if (messages === base || !range || range.endIndex !== messages.length - 1
        || !Number.isInteger(range.startIndex) || range.startIndex < 0 || range.startIndex > range.endIndex) {
        throw new Error('Expected the visible streaming tail of the complete history list')
      }
      return { displayedMessages: messages.length, visibleIndex: range.endIndex }
    }
    try {
      inspect()
      attempt.inspect = inspect
      attempt.ready(attempt.render)
    } catch (error) { attempt.fail(error instanceof Error ? error : new Error(String(error))) }
  }
  return { messages, tailKey: attempt?.commandId, onCommitLayoutEffect: attempt && onCommitLayoutEffect }
}

export function mountHistoryStream(surface: StreamSurface, history: { conversationId: string; activeMessages: number },
  messageId: string, verifiedRows: readonly Message[]) {
  const [target] = targets
  if (targets.size !== 1 || !target || target.current || target.conversationId !== history.conversationId
    || verifiedRows.length !== history.activeMessages) {
    throw new Error('Stream requires the active Home history list')
  }
  const key = history.conversationId + ':' + messageId
  // A provider can reserve the row before replacing its text. Matching text
  // alone is not permission to write another batch or remove the overlay.
  function hasLiveOwner(state: ReturnType<typeof useChatStreamingStore.getState>) {
    return state.activeStreams.has(key) || state.streamingTraces.has(key) || state.persistTimers.has(key)
  }
  const state = useChatStreamingStore.getState()
  if (hasLiveOwner(state) || state.streamingText.has(key)) {
    throw new Error('History tail already has live streaming state')
  }
  // Never use the provider append/flush APIs here: those also persist checkpoints.
  let current = ''
  function ownsOverlay(state = useChatStreamingStore.getState()) {
    return !hasLiveOwner(state) && state.streamingText.get(key) === current
  }
  const attempt: Attempt = { ...surface, messageId, verifiedRows,
    render(text) {
      if (target.current !== attempt || !ownsOverlay()) {
        throw new Error('Stream lost its history tail')
      }
      current = text
      useChatStreamingStore.setState(s => ({ streamingText: new Map(s.streamingText).set(key, text) }))
    },
  }
  function dispose() {
    if (target.current !== attempt) return
    target.current = undefined
    target.show(undefined)
    useChatStreamingStore.setState(s => {
      if (!ownsOverlay(s)) return s
      const streamingText = new Map(s.streamingText)
      streamingText.delete(key)
      return { streamingText }
    })
  }
  target.current = attempt
  try {
    useChatStreamingStore.setState(s => ({ streamingText: new Map(s.streamingText).set(key, current) }))
    target.show(attempt)
  } catch (error) { dispose(); throw error }
  return { dispose, inspect() {
    if (!targets.has(target) || target.current !== attempt || !attempt.inspect || !ownsOverlay()) {
      throw new Error('Stream lost its history list')
    }
    return attempt.inspect()
  } }
}

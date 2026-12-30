import { useCallback, useEffect, useMemo, useState } from 'react'
import { scanConversationMessageMatches, type ConversationMessageMatch } from '@/components/main/history/historySearch'
import type { UserFacingErrorTranslate } from '@/core'
import { isMessageResponseActive } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'
import { createSearchScheduler } from '@/utils/searchScheduler'
import { normalizeSearchText } from '@/utils/text'
import type { ChatMessageSearchBarProps } from './ChatMessageSearchBar'

export interface ChatMessageSearch {
  open: () => void
  bar?: Omit<ChatMessageSearchBarProps, 'onLayout'>
  match?: ConversationMessageMatch
  reveal: number
}

// A live reply can change every frame. Search it once it settles, without
// restarting the entire transcript scan for every new token.
function createSearchableMessagesSelector() {
  let previous: readonly Message[] = []
  return (messages?: readonly Message[]) => {
    const next = messages?.filter(message => !isMessageResponseActive(message)) ?? []
    if (next.length !== previous.length || next.some((item, index) => previous[index] !== item)) previous = next
    return previous
  }
}

export function useChatMessageSearch(
  conversation: Conversation | null, active: boolean, translate: UserFacingErrorTranslate, focusMessageId?: string,
): ChatMessageSearch | undefined {
  const id = active && conversation?.messages.length ? conversation.id : undefined
  const [input, setInput] = useState<{ owner: { id: string }; query: string; attempt: number; initialLink?: string }>()
  // A new deep link takes precedence. Clearing the link that preceded a search does not.
  const current = input?.owner.id === id && (!focusMessageId || focusMessageId === input?.initialLink) ? input : undefined
  const owner = current?.owner
  useEffect(() => {
    if (input && !current) setInput(undefined)
    else if (current?.initialLink && !focusMessageId) setInput({ ...current, initialLink: undefined })
  }, [input, current, focusMessageId])
  const close = useCallback(() => setInput(state => state?.owner === owner ? undefined : state), [owner])
  const query = normalizeSearchText(current?.query)
  const selectMessages = useMemo(createSearchableMessagesSelector, [])
  const source = query ? conversation?.messages : undefined
  const messages = useMemo(() => selectMessages(source), [selectMessages, source])
  const scan = useMemo(() => query && owner ? { owner, query, messages, translate } : undefined,
    [owner, query, messages, translate, current?.attempt])
  const [result, setResult] = useState<{
    scan: NonNullable<typeof scan>
    matches: ConversationMessageMatch[]
    index: number
    reveal: number
    failed: boolean
  }>()

  useEffect(() => {
    if (!scan) {
      setResult(undefined)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const work = scanConversationMessageMatches(scan.messages, scan.query, scan.translate)
    void createSearchScheduler(signal).scan(work).then(matches => {
      if (signal.aborted || !matches) return
      setResult(previous => {
        const selected = previous?.scan.owner === scan.owner && previous.scan.query === scan.query
          ? previous.matches[previous.index] : undefined
        const index = selected ? matches.findIndex(item => item.messageId === selected.messageId) : -1
        if (previous && index >= 0) return { ...previous, scan, matches, index }
        return { scan, matches, index: matches.length - 1, reveal: 0, failed: false }
      })
    }, () => {
      if (!signal.aborted) setResult({ scan, matches: [], index: -1, reveal: 0, failed: true })
    })
    return () => controller.abort()
  }, [scan])

  // Removing then restoring the same target would trigger another scroll. Keep
  // its excerpt through a refresh only while the original message is intact.
  const match = useMemo(() => {
    if (!scan || !result || result.scan.owner !== scan.owner || result.scan.query !== scan.query ||
      result.scan.translate !== scan.translate) return undefined
    const selected = result.matches[result.index]
    if (!selected || result.scan === scan) return selected
    const original = result.scan.messages.find(item => item.id === selected.messageId)
    return original && scan.messages.includes(original) ? selected : undefined
  }, [result, scan])

  if (!id) return undefined
  const open = () => setInput({ owner: { id }, query: '', attempt: 0, initialLink: focusMessageId })
  if (!current) return { open, reveal: 0 }
  const ready = result?.scan === scan ? result : undefined
  function move(direction: 1 | -1) {
    setResult(previous => {
      if (!previous || previous.scan !== scan || !previous.matches.length) return previous
      const total = previous.matches.length
      return { ...previous, index: (previous.index + direction + total) % total, reveal: previous.reveal + 1 }
    })
  }
  return {
    open,
    match,
    reveal: result?.reveal ?? 0,
    bar: {
      query: current.query,
      current: (ready?.index ?? -1) + 1,
      total: ready?.matches.length ?? 0,
      pending: !!scan && !ready,
      failed: ready?.failed ?? false,
      onChangeText: value => setInput(state => state?.owner === current.owner ? { ...state, query: value } : state),
      onPrevious: () => move(-1),
      onNext: () => move(1),
      onClose: close,
      onRetry: () => setInput(state => state === current ? { ...state, attempt: state.attempt + 1 } : state),
    },
  }
}

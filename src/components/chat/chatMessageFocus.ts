import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { projectConversationDisplay, type ConversationDisplay } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'
import type { ChatMessageSearch } from './useChatMessageSearch'

export interface ChatMessageScrollTarget {
  key: string
  /** null reveals the missing-message notice at the start of the transcript. */
  index: number | null
}

export interface ChatMessageFocusTarget extends ChatMessageScrollTarget {
  key: string
  message: Message
  rowId: string
  index: number
  match?: ChatMessageSearch['match']
}

/** A running retry is in its owner's history but still has its own visible row. */
export function findChatMessageRowIndex(messageId: string, messages: readonly Message[],
  groupsBySelectedId?: ConversationDisplay<Message>['groupsBySelectedId'],
) {
  const index = messages.findIndex(item => item.id === messageId)
  if (index >= 0 || !groupsBySelectedId?.size) return index
  return messages.findIndex(item => groupsBySelectedId.get(item.id)?.messages.some(version => version.id === messageId))
}

/** A link reveals an exact retained row without selecting a provider-context version. */
export function resolveChatMessageFocus(
  conversation: Conversation, messageId: string, display = projectConversationDisplay(conversation),
): ChatMessageFocusTarget | undefined {
  const message = conversation.messages.find(item => item.id === messageId)
  if (!message) return undefined
  const index = findChatMessageRowIndex(messageId, display.messages, display.groupsBySelectedId)
  if (index < 0) return undefined
  return { key: JSON.stringify([conversation.id, messageId]), message, rowId: display.messages[index].id, index }
}

export function useChatMessageFocus(conversation: Conversation, requestedId?: string, onDismiss?: () => void,
  display?: ConversationDisplay<Message>, search?: ChatMessageSearch,
) {
  const link = JSON.stringify([conversation.id, requestedId])
  const [dismissedKey, setDismissedKey] = useState<string>()
  useEffect(() => setDismissedKey(undefined), [link])
  const closeSearch = search?.bar?.onClose
  const match = search?.match
  const id = closeSearch ? match?.messageId : link !== dismissedKey ? requestedId : undefined
  // Cycling a single result is an explicit request to bring it back into view.
  const key = closeSearch ? JSON.stringify([conversation.id, 'find', id, search.reveal]) : link
  const latestKey = useRef(key)
  latestKey.current = key
  const target = useMemo(() => {
    const row = id ? resolveChatMessageFocus(conversation, id, display) : undefined
    return row && match ? { ...row, key, match } : row
  }, [conversation.id, conversation.messages, conversation.answerVersionSelections, id, display, key, match])
  const dismiss = useCallback(() => {
    if (!id || latestKey.current !== key) return
    if (closeSearch) return closeSearch()
    setDismissedKey(key)
    onDismiss?.()
  }, [key, onDismiss, id, closeSearch])
  const missing = !!id && !target && !closeSearch
  const scrollTarget: ChatMessageScrollTarget | undefined = target ?? (missing ? { key: JSON.stringify([key, 'missing']), index: null } : undefined)
  return { target, scrollTarget, missing, dismiss }
}

export type ChatMessageFocus = ReturnType<typeof useChatMessageFocus>

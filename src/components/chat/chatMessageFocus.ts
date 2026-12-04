import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { conversationAnswerGroups, selectConversationDisplayMessages } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'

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
}

/** A link reveals an exact retained row without selecting a provider-context version. */
export function resolveChatMessageFocus(conversation: Conversation, messageId: string): ChatMessageFocusTarget | undefined {
  const message = conversation.messages.find(item => item.id === messageId)
  if (!message) return undefined
  const displayed = selectConversationDisplayMessages(conversation)
  const group = conversationAnswerGroups(conversation).find(item => item.messages.some(value => value.id === messageId))
  const rowId = displayed.some(item => item.id === messageId) ? messageId : group?.selected.id
  const index = displayed.findIndex(item => item.id === rowId)
  if (index < 0 || !rowId) return undefined
  return { key: JSON.stringify([conversation.id, messageId]), message, rowId, index }
}

export function useChatMessageFocus(conversation: Conversation, requestedId?: string, onDismiss?: () => void) {
  const key = JSON.stringify([conversation.id, requestedId])
  const latestKey = useRef(key)
  latestKey.current = key
  const [dismissedKey, setDismissedKey] = useState<string>()
  useEffect(() => setDismissedKey(undefined), [key])
  const enabled = Boolean(requestedId && key !== dismissedKey)
  const target = useMemo(() => enabled && requestedId ? resolveChatMessageFocus(conversation, requestedId) : undefined,
    [conversation.id, conversation.messages, conversation.answerVersionSelections, enabled, requestedId])
  const dismiss = useCallback(() => {
    if (!requestedId || latestKey.current !== key) return
    setDismissedKey(key)
    onDismiss?.()
  }, [key, onDismiss, requestedId])
  const scrollTarget: ChatMessageScrollTarget | undefined = target ?? (enabled ? { key: JSON.stringify([key, 'missing']), index: null } : undefined)
  return { target, scrollTarget, missing: enabled && !target, dismiss }
}

export type ChatMessageFocus = ReturnType<typeof useChatMessageFocus>

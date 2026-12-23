import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { projectConversationDisplay, type ConversationDisplay } from '@/modules/conversations'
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

export function useChatMessageFocus(conversation: Conversation, requestedId?: string, onDismiss?: () => void, display?: ConversationDisplay<Message>) {
  const key = JSON.stringify([conversation.id, requestedId])
  const latestKey = useRef(key)
  latestKey.current = key
  const [dismissedKey, setDismissedKey] = useState<string>()
  useEffect(() => setDismissedKey(undefined), [key])
  const enabled = Boolean(requestedId && key !== dismissedKey)
  const target = useMemo(() => enabled && requestedId ? resolveChatMessageFocus(conversation, requestedId, display) : undefined,
    [conversation.id, conversation.messages, conversation.answerVersionSelections, enabled, requestedId, display])
  const dismiss = useCallback(() => {
    if (!requestedId || latestKey.current !== key) return
    setDismissedKey(key)
    onDismiss?.()
  }, [key, onDismiss, requestedId])
  const scrollTarget: ChatMessageScrollTarget | undefined = target ?? (enabled ? { key: JSON.stringify([key, 'missing']), index: null } : undefined)
  return { target, scrollTarget, missing: enabled && !target, dismiss }
}

export type ChatMessageFocus = ReturnType<typeof useChatMessageFocus>

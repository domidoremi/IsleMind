import { createContext, useRef } from 'react'

export const ChatComposerRetentionContext = createContext(true)

/** Retain the editor behind utilities, but release it when a different chat
 * surface takes over. Hidden Home must not mount the newly selected chat. */
export function useChatWorkspaceRetention({ active, conversationId, selectedConversationId, workspaceRouteKey, foregroundConversationKey }: {
  active: boolean
  conversationId: string | null
  selectedConversationId: string | null
  workspaceRouteKey: string
  foregroundConversationKey?: string
}): boolean {
  const retained = useRef({ mounted: active, conversationId })
  if (active) retained.current = { mounted: true, conversationId }
  else if (retained.current.conversationId !== conversationId || conversationId !== selectedConversationId
    || (foregroundConversationKey && foregroundConversationKey !== workspaceRouteKey)) retained.current.mounted = false
  return retained.current.mounted
}

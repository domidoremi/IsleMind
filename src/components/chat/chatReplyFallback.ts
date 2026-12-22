import { sameModelRoutingPlan } from '@/core/modelRoutingPlan'
import { selectConversationDisplayMessages } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'

/** Kept only by the visible UI for a turn it observes; not a persisted preference. */
export interface ReplyPreferenceSnapshot {
  conversationId: string
  responseMessageId: string
  userMessageId?: string
  providerId: string
  model: string
  /** Resolved at first observation. A later alias edit cannot change who produced the reply. */
  upstreamModel: string | undefined
  routingPlan: Conversation['routingPlan']
}

/** Reuse the list projection on render; at press time resolve the current selection again. */
export function projectReplyFallback(
  snapshot: ReplyPreferenceSnapshot | undefined,
  conversation: Conversation,
  displayMessages: readonly Message[] = selectConversationDisplayMessages(conversation),
) {
  if (!snapshot || snapshot.conversationId !== conversation.id || snapshot.providerId !== conversation.providerId || snapshot.model !== conversation.model) return undefined
  if (!sameModelRoutingPlan(snapshot.routingPlan, conversation.routingPlan)) return undefined
  if (displayMessages.findLast(item => item.role === 'user')?.id !== snapshot.userMessageId) return undefined
  const message = displayMessages.findLast(item => item.id === snapshot.responseMessageId)
  // A candidate approval or historical metadata is not evidence that a route produced output.
  if (!message?.generationProtocol || !message.providerId || !message.model) return undefined
  if (message.status !== 'streaming' && message.status !== 'done') return undefined
  if (snapshot.routingPlan?.mode === 'group') {
    const group = snapshot.routingPlan.group
    if (!group || message.model !== group.model || !group.members.some(member => member.providerId === message.providerId)) return undefined
    return { kind: 'group' as const, preferred: { providerId: snapshot.providerId, model: snapshot.model },
      actual: { providerId: message.providerId, model: message.model }, streaming: message.status === 'streaming' }
  }
  if (message.providerId === snapshot.providerId && (!snapshot.upstreamModel || message.model === snapshot.upstreamModel)) return undefined
  return { kind: 'fallback' as const, preferred: { providerId: snapshot.providerId, model: snapshot.model },
    actual: { providerId: message.providerId, model: message.model }, streaming: message.status === 'streaming' }
}

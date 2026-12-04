import { isUsageLinkIdentity, USAGE_EXECUTION_SCHEMA } from '@/core'
import { isMessageResponseActive, linkMessageUsageRequest, normalizeMessageUsageExecution } from '@/modules/conversations'
import type { ProviderRuntimeChatRequest, ProviderRuntimeUsageSource } from '@/modules/providers'
import { useChatStore } from '@/store/chatStore'
import { nextUsageExecutionId } from './usageExecutionIdentity'

/** Bind the durable request reference and submission state to the same reply. */
export function attributeConversationUsageRequest(
  request: ProviderRuntimeChatRequest,
  conversationId: string,
  messageId: string,
  source: ProviderRuntimeUsageSource = 'chat',
): ProviderRuntimeChatRequest {
  if (request.signal?.aborted || (request.conversationId && request.conversationId !== conversationId)) return request
  const message = useChatStore.getState().conversations.find(item => item.id === conversationId)
    ?.messages.find(item => item.id === messageId)
  if (!message || message.role !== 'assistant') return request
  const previous = normalizeMessageUsageExecution(message.usageExecution)
  const responseExecutionId = previous?.responseExecutionId ?? nextUsageExecutionId('response')
  const logicalRequestId = nextUsageExecutionId('request')
  const usageExecution = linkMessageUsageRequest(previous, responseExecutionId, logicalRequestId)
  if (!usageExecution) return request
  useChatStore.getState().updateMessage(conversationId, messageId, { usageExecution })
  const parentRequestId = previous?.requestIds.at(-1)
  let dispatched = false
  return {
    ...request,
    onRequestDispatched() {
      if (!dispatched) {
        dispatched = true
        const state = useChatStore.getState()
        const current = state.conversations.find(item => item.id === conversationId)
          ?.messages.find(item => item.id === messageId)
        if (!request.signal?.aborted && current && isMessageResponseActive(current)) {
          const at = Date.now()
          state.transitionMessageLifecycle(conversationId, messageId, 'sending', { at })
          state.transitionMessageLifecycle(conversationId, messageId, 'waiting', { at })
        }
      }
      request.onRequestDispatched?.()
    },
    usageContext: {
      ...request.usageContext,
      source,
      execution: {
        schema: USAGE_EXECUTION_SCHEMA,
        logicalRequestId,
        requestStartedAt: Date.now(),
        responseExecutionId,
        ...(isUsageLinkIdentity(messageId) ? { messageId } : {}),
        ...(request.usageContext?.execution?.routingPlan
          ? { routingPlan: { ...request.usageContext.execution.routingPlan } } : {}),
        ...(parentRequestId ? { parentRequestId } : {}),
      },
    },
  }
}

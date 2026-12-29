import type { Conversation } from '@/types/chatContracts'
import { normalizeModelRoutingPlan, isModelRoutingPlanTarget, sameModelRoutingPlan, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { normalizeConversationGenerationPreferences } from '../domain/conversationGenerationPreference'

/** Blank/partial legacy pairs are readable, but cannot be dispatched. */
export function hasConversationModelPreference<T extends { providerId?: string | null; model?: string | null }>(
  conversation: T,
): conversation is T & { providerId: string; model: string } {
  return typeof conversation.providerId === 'string' && !!conversation.providerId.trim()
    && typeof conversation.model === 'string' && !!conversation.model.trim()
}

/** Explicit user selection only. Runtime fallback must never call this reducer. */
export function applyConversationModelPreference(
  conversation: Conversation,
  preference: { providerId: string; model: string; routingPlan?: ModelRoutingPlan },
  now: number,
): Conversation {
  if (!hasConversationModelPreference(preference)) throw new TypeError('A complete provider/model preference is required.')
  const routingPlan = normalizeModelRoutingPlan(preference.routingPlan)
  if (preference.routingPlan !== undefined && (!routingPlan || !isModelRoutingPlanTarget(routingPlan, preference))) throw new TypeError('Routing plan does not match the selected model.')
  const next = { ...conversation, providerId: preference.providerId.trim(), model: preference.model.trim(), providerModelMode: 'manual' as const, updatedAt: now }
  if (routingPlan) next.routingPlan = routingPlan
  else delete next.routingPlan
  return next
}

/** Admission may normalize a model and its parameters, never a later user edit. */
export function mergeConversationAdmission(
  latest: Conversation,
  input: Conversation,
  admitted: Conversation,
): Conversation {
  if (latest.providerId !== input.providerId || latest.model !== input.model
    || latest.providerModelMode !== input.providerModelMode || latest.reasoningEffort !== input.reasoningEffort
    || !sameModelRoutingPlan(latest.routingPlan, input.routingPlan)) return latest

  const before = normalizeConversationGenerationPreferences(input)
  const current = normalizeConversationGenerationPreferences(latest)
  for (const key of ['temperature', 'topP', 'topK', 'maxTokens'] as const) {
    if (latest[key] !== input[key] || current[key] !== before[key]) return latest
  }
  return {
    ...latest,
    providerId: admitted.providerId,
    model: admitted.model,
    temperature: admitted.temperature,
    topP: admitted.topP,
    topK: admitted.topK,
    maxTokens: admitted.maxTokens,
  }
}

import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { isConversationLocked } from '@/services/conversationLock'
import { hasActiveStream } from '@/services/chatStreamLifecycle'
import { isModelRoutingPlanTarget, normalizeModelRoutingPlan, sameModelRoutingPlan, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

import type { ModelAccessSettings } from './chatModelSelection'
export function confirmConversationModelSwitch({
  activeConversation,
  modelAccessSettings,
  nextModel,
  nextProvider,
  routingPlan,
  intent,
  setShowOptions,
  switchConversationModel,
  updateRoutingPlan,
}: {
  activeConversation: Conversation
  modelAccessSettings: ModelAccessSettings
  nextModel: string
  nextProvider: AIProvider
  routingPlan?: Conversation['routingPlan']
  intent?: 'routing-preference'
  setShowOptions: (showOptions: boolean) => void
  switchConversationModel: (id: string, providerId: string, model: string, options?: { routingPlan?: Conversation['routingPlan'] }) => boolean
  updateRoutingPlan: (plan: ModelRoutingPlan) => boolean
}): boolean {
  if (isConversationLocked(activeConversation.id) || hasActiveStream(activeConversation.id)) return false
  const access = resolveProviderModelAliasAccess({ provider: nextProvider, model: nextModel, settings: modelAccessSettings })
  if (!access.allowed) return false

  if (intent === 'routing-preference') {
    // The picker supplies an available member, not permission to make it the preferred connection.
    const current = activeConversation.routingPlan
    const plan = normalizeModelRoutingPlan(routingPlan)
    if (current?.mode !== 'group' || !current.group || !plan?.group) return false
    const { providerId, model } = activeConversation
    if (!providerId || !model || !isModelRoutingPlanTarget(plan, { providerId, model })
      || !isModelRoutingPlanTarget(plan, { providerId: nextProvider.id, model: nextModel })) return false
    const adjusted = { ...current, crossProvider: plan.crossProvider, group: { ...current.group, strategy: plan.group.strategy } }
    if (!sameModelRoutingPlan(adjusted, plan)) return false
    return updateRoutingPlan(plan)
  }

  const switched = routingPlan ? switchConversationModel(activeConversation.id, nextProvider.id, nextModel, { routingPlan })
    : switchConversationModel(activeConversation.id, nextProvider.id, nextModel)
  if (!switched) return false
  setShowOptions(false)
  return true
}

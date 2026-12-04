import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { isConversationLocked } from '@/services/conversationLock'
import { hasActiveStream } from '@/services/chatStreamLifecycle'
import { sameModelRoute } from '@/core/modelRoutingPlan'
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
}: {
  activeConversation: Conversation
  modelAccessSettings: ModelAccessSettings
  nextModel: string
  nextProvider: AIProvider
  routingPlan?: Conversation['routingPlan']
  intent?: 'routing-preference'
  setShowOptions: (showOptions: boolean) => void
  switchConversationModel: (id: string, providerId: string, model: string, options?: { routingPlan?: Conversation['routingPlan'] }) => boolean
}): boolean {
  if (isConversationLocked(activeConversation.id) || hasActiveStream(activeConversation.id)) return false
  const access = resolveProviderModelAliasAccess({ provider: nextProvider, model: nextModel, settings: modelAccessSettings })
  if (!access.allowed) return false

  const switched = routingPlan ? switchConversationModel(activeConversation.id, nextProvider.id, nextModel, { routingPlan })
    : switchConversationModel(activeConversation.id, nextProvider.id, nextModel)
  if (!switched) return false
  const current = activeConversation.routingPlan
  const adjustingGroup = intent === 'routing-preference' && current?.mode === 'group' && routingPlan?.mode === 'group'
    && current.id === routingPlan.id && current.name === routingPlan.name && sameModelRoute(current.primary, routingPlan.primary)
    && current.group && routingPlan.group && current.group.model === routingPlan.group.model
    && current.group.members.length === routingPlan.group.members.length
    && current.group.members.every((member, index) => sameModelRoute(member, routingPlan.group!.members[index]))
  if (!adjustingGroup) setShowOptions(false)
  return true
}

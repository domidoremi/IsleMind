import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from 'i18next'

import { subscribeProviderCredentialChanges } from '@/bootstrap/secureCredentialStorage'
import { isModelRoutingPlanTarget, normalizeModelRoutingPlan } from '@/core/modelRoutingPlan'
import { hasConversationModelPreference } from '@/modules/conversations'
import type { ProviderSelectionOptions } from '@/store/settingsStore'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

import { resolveConversationHealth, type ConversationHealth } from './conversationHealth'
import {
  MODEL_QUICK_OPTION_PROVIDER_LIMIT as CHAT_MODEL_QUICK_OPTION_PROVIDER_LIMIT,
  getPolicyAllowedProviderModels,
  type ModelAccessSettings,
} from './chatModelSelection'

interface ChatWorkspaceProviderHealthStateOptions {
  active: boolean
  conversationId?: string
  hydrateProviderKey: (id: string, options?: ProviderSelectionOptions) => Promise<AIProvider | null>
  modelAccessSettings: ModelAccessSettings
  provider?: AIProvider
  providers: AIProvider[]
  runtimeConversation: Conversation | null
  t: TFunction
}

export interface ChatWorkspaceProviderHealthState {
  providerHealth: ConversationHealth | null
  setProviderHealth: Dispatch<SetStateAction<ConversationHealth | null>>
}

export function buildProviderHealthCacheKey({
  modelAccessSettings,
  provider,
  runtimeConversation,
}: {
  modelAccessSettings: ModelAccessSettings
  provider?: AIProvider
  runtimeConversation: Conversation | null
}): string {
  if (!provider) return runtimeConversation?.providerId ?? 'none'
  return [
    provider.id,
    provider.enabled ? 'on' : 'off',
    getPolicyAllowedProviderModels(provider, modelAccessSettings, { limit: CHAT_MODEL_QUICK_OPTION_PROVIDER_LIMIT }).join(','),
    provider.baseUrl ?? '',
    provider.credentialMode ?? '',
    provider.tokenPlanRegion ?? '',
    provider.wireProtocol ?? '',
    provider.lastTestStatus ?? '',
    provider.lastTestCode ?? '',
    provider.lastTestModel ?? '',
    provider.lastTestMessage ?? '',
  ].join('|')
}

export function useChatWorkspaceProviderHealthState({
  active,
  conversationId,
  hydrateProviderKey,
  modelAccessSettings,
  provider,
  providers,
  runtimeConversation,
  t,
}: ChatWorkspaceProviderHealthStateOptions): ChatWorkspaceProviderHealthState {
  const [providerHealth, setProviderHealth] = useState<ConversationHealth | null>(null)
  const providerHealthKey = useMemo(
    () => buildProviderHealthCacheKey({ modelAccessSettings, provider, runtimeConversation }),
    [runtimeConversation?.providerId, provider, modelAccessSettings]
  )

  useEffect(() => {
    if (!active) return
    let controller: AbortController | undefined
    const refresh = () => {
      controller?.abort()
      const current = new AbortController()
      controller = current
      setProviderHealth(null)
      void resolveConversationHealth(runtimeConversation, providers,
        id => hydrateProviderKey(id, { providers, signal: current.signal }), t, modelAccessSettings)
        .then((health) => {
          if (!current.signal.aborted) setProviderHealth(health)
        })
        .catch(() => {
          if (current.signal.aborted) return
          setProviderHealth({
            code: 'unknown',
            title: t('chat.conversationConfigIssue'),
            description: t('chat.sendMessageUnavailableAccessibilityHint'),
            inheritedExpired: false,
            providerId: provider?.id ?? runtimeConversation?.providerId ?? undefined,
          })
        })
    }
    const plan = normalizeModelRoutingPlan(runtimeConversation?.routingPlan)
    const targetIds = !runtimeConversation || runtimeConversation.providerId === 'local-setup' || !hasConversationModelPreference(runtimeConversation) ? []
      : plan?.mode === 'group' && plan.group && isModelRoutingPlanTarget(plan, runtimeConversation)
        ? [runtimeConversation.providerId, ...plan.group.members.map(member => member.providerId)]
        : [runtimeConversation.providerId]
    const unsubscribe = [...new Set(targetIds)].map(id => subscribeProviderCredentialChanges(id, refresh))
    refresh()
    return () => {
      controller?.abort()
      unsubscribe.forEach(stop => stop())
    }
  }, [
    active,
    conversationId,
    runtimeConversation?.providerId,
    runtimeConversation?.model,
    runtimeConversation?.providerModelMode,
    runtimeConversation?.routingPlan,
    hydrateProviderKey,
    modelAccessSettings,
    providerHealthKey,
    providers,
    t,
  ])

  return { providerHealth, setProviderHealth }
}

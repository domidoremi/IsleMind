import { createElement, useEffect, useRef } from 'react'
import type { TFunction } from 'i18next'
import { bindProviderFallbackConfirmation } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'
import type { useIsleDialog } from '@/components/ui/isle'
import { resolveProviderConnectionLabel, resolveProviderDisplayName, resolveProviderEndpointHost } from '@/presentation/features/settings/providerPresentation'
import { ChatFallbackConfirmationBody, type FallbackTargetDisclosure } from './ChatFallbackConfirmationBody'

export function useChatFallbackConfirmation(input: {
  active: boolean; conversationId?: string; providers: readonly AIProvider[]
  dialog: ReturnType<typeof useIsleDialog>; t: TFunction
}) {
  const providers = useRef(input.providers)
  providers.current = input.providers
  const { active, conversationId, dialog, t } = input
  useEffect(() => {
    if (!active || !conversationId) return
    return bindProviderFallbackConfirmation(conversationId, (request) => {
      const describe = (target: { providerId: string; model: string }): FallbackTargetDisclosure => {
        const provider = providers.current.find((item) => item.id === target.providerId)
        if (!provider) return { provider: target.providerId, model: target.model }
        const fallbackName = t('providerSettings.customProvider')
        const label = resolveProviderConnectionLabel(provider, providers.current, fallbackName)
        return {
          provider: label,
          model: target.model,
          host: label === resolveProviderDisplayName(provider, fallbackName) ? resolveProviderEndpointHost(provider.baseUrl) : undefined,
        }
      }
      const preferred = describe(request.preferred), candidate = describe(request.candidate)
      return dialog.confirm({
        title: t('modelStatus.confirmFallbackTitle'), signal: request.signal, tone: 'amber',
        message: t('modelStatus.confirmFallbackMessage'),
        renderBody: () => createElement(ChatFallbackConfirmationBody, {
          preferred, candidate, region: request.candidate.region, costTier: request.candidate.costTier, t,
        }),
        confirmLabel: t('modelStatus.allowThisRequest'), cancelLabel: t('common.cancel'),
      })
    })
  }, [active, conversationId, dialog, t])
}

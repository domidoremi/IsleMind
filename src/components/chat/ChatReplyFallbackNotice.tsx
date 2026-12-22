import { useEffect, useState } from 'react'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, useIsleDialog } from '@/components/ui/isle'
import { providerHasPolicyModel } from '@/bootstrap/providerModelAccess'
import { sameModelRoute, type ModelRouteTarget } from '@/core/modelRoutingPlan'
import { snapshotPlainData } from '@/core/plainDataSnapshot'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { Conversation, Message } from '@/types/chatContracts'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import { projectReplyFallback, type ReplyPreferenceSnapshot } from './chatReplyFallback'
import { createChatConnectionLabels } from './chatIdentityPresentation'

/** Adoption is a new request for the exact producer, governed by the current catalog. */
function canAdopt(target: ModelRouteTarget, { providers, settings }: ReturnType<typeof useSettingsStore.getState>) {
  const provider = providers.find(item => item.id === target.providerId)
  return !!provider?.enabled && resolveProviderModelAlias(provider, target.model) === target.model
    && providerHasPolicyModel(provider, target.model, settings)
}

/** Inline in the message list, not another absolute overlay above the composer. */
export function ChatReplyFallbackNotice({ conversation, displayMessages }: {
  conversation: Conversation
  displayMessages: readonly Message[]
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const providers = useSettingsStore((state) => state.providers)
  const [snapshot, setSnapshot] = useState<ReplyPreferenceSnapshot>()
  const { id, providerId, model, routingPlan } = conversation
  const streaming = displayMessages.findLast(item => item.role === 'assistant' && item.status === 'streaming')
  const userMessageId = streaming ? displayMessages.findLast(item => item.role === 'user')?.id : undefined
  useEffect(() => {
    if (!streaming || !providerId || !model) return
    setSnapshot(previous => {
      if (previous?.responseMessageId === streaming.id && previous.conversationId === id) return previous
      const provider = providers.find(item => item.id === providerId)
      return {
        conversationId: id, responseMessageId: streaming.id, userMessageId,
        providerId, model, routingPlan: snapshotPlainData(routingPlan),
        upstreamModel: provider ? resolveProviderModelAlias(provider, model) : undefined,
      }
    })
  }, [id, providerId, model, routingPlan, streaming?.id, userMessageId, providers])
  const fallback = projectReplyFallback(snapshot, conversation, displayMessages)
  const adoptable = useSettingsStore(state => !!fallback && !fallback.streaming && canAdopt(fallback.actual, state))
  if (!fallback) return null
  const { target: label } = createChatConnectionLabels(providers, t('providerSettings.customProvider'), t('routing.memberUnavailable'))
  const group = fallback.kind === 'group'
  return <View testID={group ? 'chat-reply-group' : 'chat-reply-fallback'} accessibilityLiveRegion="polite" style={{ padding: 12, gap: 6, borderRadius: colors.ui.radius.panel, backgroundColor: colors.ui.semantic.surface.muted }}>
    <Text style={{ color: colors.text, fontWeight: '700' }}>{t(group ? 'routing.groupResult' : 'modelStatus.usingFallback')}</Text>
    {conversation.routingPlan ? <Text style={{ color: colors.textSecondary }}>{t('routing.active', { name: conversation.routingPlan.name })}</Text> : null}
    {!group ? <Text style={{ color: colors.textSecondary }}>{t('modelStatus.preferredTarget', { target: label(fallback.preferred) })}</Text> : null}
    <Text style={{ color: colors.textSecondary }}>{t('modelStatus.actualTarget', { target: label(fallback.actual) })}</Text>
    {!group ? <Text style={{ color: colors.textTertiary }}>{t('modelStatus.temporaryFallbackReason')}</Text> : null}
    {adoptable ? <IsleButton compact label={t(group ? 'routing.useFixedMember' : 'modelStatus.adoptFallback')} onPress={() => {
      const chat = useChatStore.getState()
      const current = chat.getCurrent()
      if (current?.id !== id) return
      const live = projectReplyFallback(snapshot, current)
      if (!live || live.streaming || !sameModelRoute(live.actual, fallback.actual)
        || !canAdopt(live.actual, useSettingsStore.getState())
        || !chat.switchConversationModel(id, live.actual.providerId, live.actual.model)) {
        dialog.toast({ title: t('modelStatus.selectionFailed'), tone: 'amber' })
      }
    }} /> : !fallback.streaming ? <Text style={{ color: colors.textTertiary }}>{t('routing.memberUnavailable')}</Text> : null}
  </View>
}

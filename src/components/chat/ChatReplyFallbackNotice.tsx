import { useEffect, useState } from 'react'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, useIsleDialog } from '@/components/ui/isle'
import { snapshotPlainData } from '@/core/plainDataSnapshot'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { Conversation } from '@/types/chatContracts'
import { projectReplyFallback, type ReplyPreferenceSnapshot } from './chatReplyFallback'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'

/** Inline in the message list, not another absolute overlay above the composer. */
export function ChatReplyFallbackNotice({ conversation }: { conversation: Conversation }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const providers = useSettingsStore((state) => state.providers)
  const [snapshot, setSnapshot] = useState<ReplyPreferenceSnapshot>()
  const { id, providerId, model, routingPlan } = conversation
  const streaming = conversation.messages.findLast((item) => item.role === 'assistant' && item.status === 'streaming')
  useEffect(() => {
    if (!streaming || !providerId || !model) return
    setSnapshot((previous) => previous?.responseMessageId === streaming.id && previous.conversationId === id ? previous : {
      conversationId: id, responseMessageId: streaming.id,
      userMessageId: conversation.messages.findLast((item) => item.role === 'user')?.id,
      providerId, model, routingPlan: snapshotPlainData(routingPlan),
    })
  }, [id, providerId, model, routingPlan, streaming?.id])
  const fallback = projectReplyFallback(snapshot, conversation, providers)
  if (!fallback) return null
  const label = (target: { providerId: string; model: string }) => {
    const provider = providers.find((item) => item.id === target.providerId)
    return `${provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider')) : target.providerId} · ${target.model}`
  }
  const group = fallback.kind === 'group'
  return <View testID={group ? 'chat-reply-group' : 'chat-reply-fallback'} accessibilityLiveRegion="polite" style={{ padding: 12, gap: 6, borderRadius: colors.ui.radius.panel, backgroundColor: colors.ui.semantic.surface.muted }}>
    <Text style={{ color: colors.text, fontWeight: '700' }}>{t(group ? 'routing.groupResult' : 'modelStatus.usingFallback')}</Text>
    {conversation.routingPlan ? <Text style={{ color: colors.textSecondary }}>{t('routing.active', { name: conversation.routingPlan.name })}</Text> : null}
    {!group ? <Text style={{ color: colors.textSecondary }}>{t('modelStatus.preferredTarget', { target: label(fallback.preferred) })}</Text> : null}
    <Text style={{ color: colors.textSecondary }}>{t('modelStatus.actualTarget', { target: label(fallback.actual) })}</Text>
    {!group ? <Text style={{ color: colors.textTertiary }}>{t('modelStatus.temporaryFallbackReason')}</Text> : null}
    {!fallback.streaming ? <IsleButton compact label={t(group ? 'routing.useFixedMember' : 'modelStatus.adoptFallback')} onPress={() => {
      if (!useChatStore.getState().switchConversationModel(conversation.id, fallback.actual.providerId, fallback.actual.model)) {
        dialog.toast({ title: t('modelStatus.selectionFailed'), tone: 'amber' })
      }
    }} /> : null}
  </View>
}

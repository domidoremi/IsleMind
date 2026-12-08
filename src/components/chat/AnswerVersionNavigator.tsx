import { useState } from 'react'
import { View } from 'react-native'
import { AppIcon } from '@/components/ui/AppIcon'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { isMessageResponseActive, type ConversationAnswerGroup } from '@/modules/conversations'
import type { Message } from '@/types/chatContracts'

/** Completed versions and interrupted attempts share identity, never completion status. */
export function AnswerVersionNavigator({ group, displayedMessage, busy, disabled, onSelect, onPreviewAttempt, onStop, hidePreviewReturn = false }: {
  group: ConversationAnswerGroup<Message>
  displayedMessage: Message
  busy: boolean
  disabled: boolean
  onSelect: (message: Message) => void
  onPreviewAttempt: (message?: Message) => void
  onStop?: () => void
  hidePreviewReturn?: boolean
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const completed = group.messages.filter(message => message.status === 'done')
  const attempts = group.messages.filter(message => message.status !== 'done')
  const selectedIndex = completed.findIndex(message => message.id === group.selected.id)
  const displayedIndex = completed.findIndex(message => message.id === displayedMessage.id)
  const index = displayedIndex >= 0 ? displayedIndex : selectedIndex
  const previewingAnswer = displayedIndex >= 0 && displayedMessage.id !== group.selected.id
  const generating = attempts.some(isMessageResponseActive)
  const latest = group.messages.at(-1)
  if (group.messages.length < 2) return null
  const button = { minWidth: 44, minHeight: 44, alignItems: 'center' as const, justifyContent: 'center' as const,
    borderRadius: colors.ui.radius.controlMiddle }
  return <View testID={`answer-versions-${group.rootId}`} style={{ marginTop: 6, marginBottom: 4, gap: 6 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
      {completed.length > 0 ? <View style={{ flexDirection: 'row', alignItems: 'center', borderRadius: colors.ui.radius.controlMiddle,
        backgroundColor: colors.ui.semantic.surface.muted }}>
        <IslePressable accessibilityRole="button" accessibilityLabel={t('answerVersions.previous')} disabled={disabled || busy || index <= 0}
          onPress={() => onSelect(completed[index - 1])} style={{ ...button, opacity: disabled || busy || index <= 0 ? 0.35 : 1 }}>
          <AppIcon name="back-previous" size={16} color={colors.textSecondary} />
        </IslePressable>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 12 }}>
          {t('answerVersions.position', { current: index + 1, total: completed.length })}
        </Text>
        <IslePressable accessibilityRole="button" accessibilityLabel={t('answerVersions.next')} disabled={disabled || busy || index >= completed.length - 1}
          onPress={() => onSelect(completed[index + 1])} style={{ ...button, opacity: disabled || busy || index >= completed.length - 1 ? 0.35 : 1 }}>
          <AppIcon name="back-next" size={16} color={colors.textSecondary} />
        </IslePressable>
      </View> : null}
      {attempts.length ? <IslePressable accessibilityRole="button" accessibilityState={{ expanded }} disabled={disabled}
        onPress={() => setExpanded(value => !value)} style={{ ...button, flexDirection: 'row', gap: 6, paddingHorizontal: 10 }}>
        <AppIcon name="history" size={14} color={colors.textSecondary} />
        <Text style={{ color: colors.textSecondary, fontSize: 12 }}>{t('answerVersions.attempts', { count: attempts.length })}</Text>
        <AppIcon name="collapse" size={14} color={colors.textTertiary} />
      </IslePressable> : null}
    </View>
    {!hidePreviewReturn && displayedMessage.id !== group.selected.id ? <IslePressable accessibilityRole="button" disabled={disabled} onPress={() => onPreviewAttempt()}
      style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 }}>
      <Text style={{ color: colors.primary, fontSize: 12 }}>{t(completed.length ? 'answerVersions.returnToAnswer' : 'answerVersions.returnToAttempt')}</Text>
    </IslePressable> : null}
    {generating ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 10 }}>
      <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: colors.textTertiary, fontSize: 12 }}>{t(completed.length ? 'answerVersions.generating' : 'answerVersions.generatingAttempt')}</Text>
      {onStop ? <IslePressable accessibilityRole="button" accessibilityLabel={t('chat.stopGenerating')} disabled={disabled} onPress={onStop}
        style={{ ...button, paddingHorizontal: 12, flexDirection: 'row', gap: 6 }}>
        <AppIcon name="stop" size={12} color={colors.textSecondary} />
        <Text style={{ color: colors.textSecondary, fontSize: 12 }}>{t('chat.stopGenerating')}</Text>
      </IslePressable> : null}
    </View> : completed.length > 0 ? <Text style={{ color: colors.textTertiary, fontSize: 11, paddingHorizontal: 10 }}>
      {previewingAnswer ? t('messageFocus.selectedVersion', { number: selectedIndex + 1 })
        : t(latest?.status === 'cancelled' ? 'answerVersions.stoppedHint' : latest?.status === 'error' ? 'answerVersions.failedHint' : 'answerVersions.contextHint')}
    </Text> : null}
    {expanded ? <View style={{ padding: 8, gap: 4, borderRadius: colors.ui.radius.panel, backgroundColor: colors.ui.semantic.surface.muted }}>
      {attempts.map((message, attemptIndex) => <IslePressable key={message.id} accessibilityRole="button"
        accessibilityState={{ selected: message.id === displayedMessage.id }} disabled={disabled || isMessageResponseActive(message)}
        onPress={() => onPreviewAttempt(message)} style={{ minHeight: 44, padding: 8, flexDirection: 'row', gap: 8, alignItems: 'center' }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: colors.text, fontSize: 13 }}>{t('answerVersions.attempt', { number: attemptIndex + 1 })}
            {' · '}{message.responseLifecycle?.stage === 'paused' ? t('agentTasks.status.paused')
              : t(`answerVersions.${message.status === 'cancelled' ? 'stopped' : message.status === 'error' ? 'failed' : 'running'}`)}</Text>
          {message.model ? <Text numberOfLines={1} style={{ color: colors.textTertiary, fontSize: 11 }}>{message.model}</Text> : null}
        </View>
        {message.id === displayedMessage.id ? <AppIcon name="check" size={14} color={colors.primary} /> : null}
      </IslePressable>)}
    </View> : null}
  </View>
}

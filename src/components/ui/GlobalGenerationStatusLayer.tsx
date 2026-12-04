import { useContext } from 'react'
import { View, StyleSheet, type GestureResponderEvent } from 'react-native'
import { useTranslation } from 'react-i18next'
import { AppFontContext, Text } from './AppText'
import { AppIcon } from './AppIcon'
import { IslePressable } from './isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { GlobalGenerationStatus } from './globalGenerationStatusState'

/** In-flow navigation status: never overlays an editor's bottom actions. */
export function GlobalGenerationStatusLayer({ status, collapsed = false, onOpen }: {
  status: GlobalGenerationStatus | null
  collapsed?: boolean
  onOpen: (conversationId: string, control: GestureResponderEvent['currentTarget']) => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const fontFamily = useContext(AppFontContext)
  if (!status) return null
  const title = status.conversationTitle || t('chat.newConversation')
  return <IslePressable testID="app-navigation-generation-status" accessibilityRole="button"
    accessibilityLabel={t('chat.systemStatusGeneratingMessage', { conversation: title, activity: t('chat.generating') })}
    accessibilityHint={t('chat.generatingShowTopBar')} accessibilityLiveRegion="polite"
    onPress={event => onOpen(status.conversationId, event.currentTarget)}
    style={{ minHeight: 48, padding: collapsed ? 10 : 12, marginTop: 12, gap: 10, flexDirection: 'row',
      alignItems: 'center', justifyContent: collapsed ? 'center' : 'flex-start', borderRadius: colors.ui.radius.controlLarge,
      backgroundColor: colors.ui.icon.accentBackground, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.section.divider }}>
    <AppIcon name="spark" size={20} color={colors.ui.icon.accentForeground} />
    {!collapsed ? <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text style={{ color: colors.text, fontSize: 13, lineHeight: 19, fontWeight: '700', ...colors.design?.semantic.typography.label, fontFamily }}>{t('chat.generating')}</Text>
      <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18, ...colors.design?.semantic.typography.caption, fontFamily }}>{title}</Text>
    </View> : null}
    {!collapsed ? <AppIcon name="arrow-right" size={16} color={colors.textSecondary} /> : null}
  </IslePressable>
}

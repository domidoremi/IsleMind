import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'

export function ChatMessageFocusNotice({ missing = false, preview = false, canSelect = false, disabled = false, dismissDisabled = false, onDismiss, onSelect }: {
  missing?: boolean
  preview?: boolean
  canSelect?: boolean
  disabled?: boolean
  dismissDisabled?: boolean
  onDismiss: () => void
  onSelect?: () => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  return <View testID={missing ? 'chat-linked-message-missing' : 'chat-linked-message'} style={{ marginVertical: 8, padding: 12,
    gap: 4, borderLeftWidth: 2, borderLeftColor: colors.primary, borderRadius: colors.ui.radius.controlMiddle,
    backgroundColor: colors.ui.semantic.surface.muted }}>
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
      <AppIcon name={missing ? 'info' : 'history'} size={16} color={colors.primary} />
      <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: colors.textSecondary, fontSize: 12, lineHeight: 18 }}>
        {t(missing ? 'messageFocus.missing' : preview ? 'messageFocus.preview' : 'messageFocus.located')}
      </Text>
    </View>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
      {canSelect && onSelect ? <IslePressable accessibilityRole="button" disabled={disabled} onPress={onSelect}
        style={{ minHeight: 44, paddingHorizontal: 8, justifyContent: 'center', opacity: disabled ? 0.4 : 1 }}>
        <Text style={{ color: colors.primary, fontSize: 12 }}>{t('messageFocus.useVersion')}</Text>
      </IslePressable> : null}
      <IslePressable accessibilityRole="button" disabled={dismissDisabled} onPress={onDismiss}
        style={{ minHeight: 44, paddingHorizontal: 8, justifyContent: 'center' }}>
        <Text style={{ color: colors.textSecondary, fontSize: 12 }}>{t(preview ? 'messageFocus.returnToSelected' : 'messageFocus.dismiss')}</Text>
      </IslePressable>
    </View>
  </View>
}

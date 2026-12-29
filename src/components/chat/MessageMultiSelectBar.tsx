import { useSyncExternalStore } from 'react'
import { StyleSheet, View, useWindowDimensions } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'

import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { isWebClipboardWritePending, subscribeWebClipboardWrites } from '@/platform/native/clipboard'

const MESSAGE_MULTI_SELECT_COMPACT_WIDTH = 380

export function MessageMultiSelectBar({
  count,
  bottomOffset,
  exportPending = false,
  onCancel,
  onCopy,
  onExport,
  onDelete,
}: {
  count: number
  bottomOffset: number
  exportPending?: boolean
  onCancel: () => void
  onCopy: () => void
  onExport: () => void
  onDelete: () => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const { t } = useTranslation()
  const copyPending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const { width } = useWindowDimensions()
  const compact = width < MESSAGE_MULTI_SELECT_COMPACT_WIDTH
  const surface = isLiquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base
  const border = isLiquidGlass ? colors.ui.actionBar.border : colors.ui.semantic.chrome.border
  return (
    <View pointerEvents="box-none" style={{ position: 'absolute', left: 0, right: 0, bottom: bottomOffset, zIndex: 48, paddingHorizontal: 14 }}>
      <View
        accessibilityRole="toolbar"
        accessibilityLabel={t('messageBubble.multiSelectToolbar', { count })}
        style={{
          maxWidth: 560,
          alignSelf: 'center',
          width: '100%',
          minHeight: 62,
          borderRadius: Math.min(colors.ui.radius.panel, 8),
          paddingHorizontal: 8,
          paddingVertical: 8,
          flexDirection: compact ? 'column' : 'row',
          alignItems: compact ? 'stretch' : 'center',
          gap: 6,
          backgroundColor: surface,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: border,
          elevation: 5,
          ...(colors.ui.liquidGlass ? glassShadowStyle(colors) : {}),
        }}
      >
        <View style={{ minWidth: 74, paddingHorizontal: 8, alignSelf: compact ? 'flex-start' : undefined }}>
          <Text numberOfLines={1} style={{ color: colors.text, fontSize: 12, lineHeight: 15, fontWeight: '800', includeFontPadding: false }}>
            {t('messageBubble.multiSelectCount', { count })}
          </Text>
        </View>
        <View testID="message-multi-select-actions" style={{ flexDirection: 'row', flex: compact ? undefined : 1, width: compact ? '100%' : undefined, minWidth: 0, gap: 6 }}>
          <MessageSelectionAction label={t('common.copy')} icon="copy" pending={copyPending} onPress={onCopy} />
          <MessageSelectionAction label={t('messageBubble.export')} icon="download" pending={copyPending || exportPending} onPress={onExport} />
          <MessageSelectionAction label={t('common.delete')} icon="delete" danger onPress={onDelete} />
          <MessageSelectionAction label={t('common.cancel')} icon="close" onPress={onCancel} />
        </View>
      </View>
    </View>
  )
}

function MessageSelectionAction({ label, icon, danger = false, pending = false, onPress }: { label: string; icon: AppIconName; danger?: boolean; pending?: boolean; onPress: () => void }) {
  const { colors, isLiquidGlass } = useAppTheme()
  const foreground = danger ? colors.ui.tone.danger.foreground : colors.textSecondary
  const background = danger ? colors.ui.tone.danger.background : isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const border = danger ? colors.ui.tone.danger.border : isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border
  return (
    <IslePressable
      haptic
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: pending, busy: pending }}
      disabled={pending}
      onPress={onPress}
      style={{
        minWidth: 54,
        height: 44,
        borderRadius: colors.ui.radius.controlMiddle,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 3,
        backgroundColor: background,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: border,
        flex: 1,
      }}
    >
      <AppIcon name={icon} color={foreground} size={14} strokeWidth={appIconStroke.strong} />
      <Text numberOfLines={1} style={{ color: foreground, fontSize: 9.5, lineHeight: 11, fontWeight: '800', includeFontPadding: false }}>
        {label}
      </Text>
    </IslePressable>
  )
}

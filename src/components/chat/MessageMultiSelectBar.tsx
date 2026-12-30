import { useSyncExternalStore } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'

import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { isWebClipboardWritePending, subscribeWebClipboardWrites } from '@/platform/native/clipboard'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'

const MESSAGE_MULTI_SELECT_MAX_WIDTH = 560
export const MESSAGE_MULTI_SELECT_MIN_HEIGHT = 62
export const MESSAGE_MULTI_SELECT_GAP = 8

export function MessageMultiSelectBar({
  count,
  bottomOffset,
  exportPending = false,
  saveDocumentPending = false,
  onLayoutHeight,
  onCancel,
  onCopy,
  onExport,
  onSaveDocument,
  onDelete,
}: {
  count: number
  bottomOffset: number
  exportPending?: boolean
  saveDocumentPending?: boolean
  onLayoutHeight?: (height: number) => void
  onCancel: () => void
  onCopy: () => void
  onExport: () => void
  onSaveDocument?: () => void
  onDelete: () => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const { t } = useTranslation()
  const copyPending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const { width, fontScale } = useWorkspaceViewport()
  const compact = onSaveDocument
    ? Math.min(width, MESSAGE_MULTI_SELECT_MAX_WIDTH) / Math.max(1, fontScale) < 440
    : width < 380
  const surface = isLiquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base
  const border = isLiquidGlass ? colors.ui.actionBar.border : colors.ui.semantic.chrome.border
  return (
    <View pointerEvents="box-none" onLayout={event => onLayoutHeight?.(Math.ceil(event.nativeEvent.layout.height))}
      style={{ position: 'absolute', left: 0, right: 0, bottom: bottomOffset, zIndex: 48, paddingHorizontal: 14 }}>
      <View
        accessibilityRole="toolbar"
        accessibilityLabel={t('messageBubble.multiSelectToolbar', { count })}
        style={{
          maxWidth: MESSAGE_MULTI_SELECT_MAX_WIDTH,
          alignSelf: 'center',
          width: '100%',
          minHeight: MESSAGE_MULTI_SELECT_MIN_HEIGHT,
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
        <View testID="message-multi-select-actions" style={{ flexDirection: 'row', flexWrap: 'wrap',
          flex: compact ? undefined : 1, width: compact ? '100%' : undefined, minWidth: 0, gap: 6 }}>
          <MessageSelectionAction label={t('common.copy')} icon="copy" pending={copyPending} onPress={onCopy} />
          <MessageSelectionAction label={t('messageBubble.export')} icon="download" pending={copyPending || exportPending} onPress={onExport} />
          {onSaveDocument ? <MessageSelectionAction label={t('messageBubble.saveSelectionDocument')} icon="file-json"
            accessibilityLabel={t('messageBubble.saveSelectionDocumentLabel')} pending={saveDocumentPending} onPress={onSaveDocument} /> : null}
          <MessageSelectionAction label={t('common.delete')} icon="delete" danger
            disabled={!!onSaveDocument && saveDocumentPending} onPress={onDelete} />
          <MessageSelectionAction label={t('common.cancel')} icon="close" onPress={onCancel} />
        </View>
      </View>
    </View>
  )
}

function MessageSelectionAction({ label, accessibilityLabel = label, icon, danger = false, pending = false, disabled = false, onPress }: {
  label: string
  accessibilityLabel?: string
  icon: AppIconName
  danger?: boolean
  pending?: boolean
  disabled?: boolean
  onPress: () => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const foreground = danger ? colors.ui.tone.danger.foreground : colors.textSecondary
  const background = danger ? colors.ui.tone.danger.background : isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const border = danger ? colors.ui.tone.danger.border : isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border
  return (
    <IslePressable
      haptic
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: disabled || pending, busy: pending }}
      disabled={disabled || pending}
      onPress={onPress}
      style={{
        minWidth: ISLE_MIN_TOUCH_TARGET,
        minHeight: ISLE_MIN_TOUCH_TARGET,
        paddingVertical: 4,
        paddingHorizontal: 2,
        borderRadius: colors.ui.radius.controlMiddle,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 3,
        backgroundColor: background,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: border,
        flexGrow: 1,
        flexShrink: 1,
      }}
    >
      <AppIcon name={icon} color={foreground} size={14} strokeWidth={appIconStroke.strong} />
      <Text style={{ color: foreground, fontSize: 9.5, lineHeight: 11, fontWeight: '800', textAlign: 'center', includeFontPadding: false }}>
        {label}
      </Text>
    </IslePressable>
  )
}

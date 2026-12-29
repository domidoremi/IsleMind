import type { ReactNode } from 'react'
import { StyleSheet, View, useWindowDimensions } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Modal } from '@/components/ui/AppModal'
import { AppBackdrop } from '@/components/ui/AppBackdrop'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import type { EdgeInsets } from 'react-native-safe-area-context'

import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { IslePressable, IsleSheet } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import type { Attachment } from '@/types/chatContracts'

import { previewPendingText } from './messageActivityPreview'

export type StreamingInputIntent = 'guide' | 'queue' | 'interrupt'
export type StreamingInputProcessing = StreamingInputIntent

export function StreamingIntentSheet({
  draft,
  insets,
  keyboardLift,
  onCancel,
  onChoose,
}: {
  draft: { content: string; attachments: Attachment[]; processing?: StreamingInputProcessing; steer?: (text: string) => Promise<boolean> }
  insets: EdgeInsets
  keyboardLift: number
  onCancel: () => void
  onChoose: (intent: StreamingInputIntent) => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  useAppUpdateBlocker(true, 'streaming-intent')
  const { t } = useTranslation()
  const { width, height } = useWindowDimensions()
  const preview = previewPendingText(draft.content, draft.attachments, t)
  const compact = width < 600
  const dismissSurface = isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const dismissBorder = colors.ui.monet ? colors.material.stroke : isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border
  return (
    <Modal transparent visible animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={onCancel}>
      <View style={{ flex: 1, justifyContent: 'flex-end', paddingTop: Math.max(insets.top, 12),
        paddingBottom: Math.max(insets.bottom, 10) + Math.max(0, keyboardLift), paddingHorizontal: 12 }}>
      <AppBackdrop onPress={() => { if (!draft.processing) onCancel() }} style={[StyleSheet.absoluteFill, { backgroundColor: colors.backdrop }]} />
      <View accessibilityViewIsModal testID="chat-streaming-intent-sheet"
        style={{ maxHeight: Math.max(120, height - Math.max(insets.top, 12) - Math.max(insets.bottom, 10) - Math.max(0, keyboardLift)),
          width: '100%', maxWidth: 600, alignSelf: 'center' }}>
      <IsleSheet style={{ flexShrink: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View style={{ flex: 1 }}>
              <Text accessibilityLiveRegion="polite" style={{ color: colors.text, fontSize: 17, lineHeight: 24, fontWeight: '700' }}>
                {t(draft.processing === 'guide' ? 'chat.guideSaving' : draft.processing === 'queue' ? 'chat.streamingInputSaving'
                  : draft.processing === 'interrupt' ? 'chat.streamingInputStopping' : 'chat.streamingInputTitle')}</Text>
              <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 4 }}>
                {preview}
              </Text>
            </View>
            <IslePressable
              haptic
              onPress={onCancel}
              disabled={!!draft.processing}
              accessibilityState={{ disabled: !!draft.processing }}
              accessibilityRole="button"
              accessibilityLabel={t('chat.cancelStreamingIntent')}
              style={{ width: 44, height: 44, borderRadius: colors.ui.radius.controlLarge, alignItems: 'center', justifyContent: 'center', backgroundColor: dismissSurface, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: dismissBorder }}
            >
              <AppIcon name="close" color={colors.textTertiary} size={16} strokeWidth={appIconStroke.strong} />
            </IslePressable>
          </View>
          <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingTop: 16, gap: 12 }}>
          <View style={{ flexDirection: compact ? 'column' : 'row', gap: 8 }}>
            {draft.steer ? <IntentAction disabled={!!draft.processing} label={t('chat.intentGuide')} description={t('chat.intentGuideDescription')} onPress={() => onChoose('guide')}>
              <AppIcon name="menu-output" color={colors.ui.icon.accentForeground} size={16} strokeWidth={appIconStroke.strong} />
            </IntentAction> : null}
            <IntentAction disabled={!!draft.processing} label={t('chat.intentQueue')} description={t('chat.intentQueueDescription')} onPress={() => onChoose('queue')}>
              <AppIcon name="menu-output" color={colors.ui.icon.accentForeground} size={16} strokeWidth={appIconStroke.strong} />
            </IntentAction>
            <IntentAction disabled={!!draft.processing} label={t('chat.intentInterrupt')} description={t('chat.intentInterruptDescription')} danger onPress={() => onChoose('interrupt')}>
              <AppIcon name="split" color={colors.ui.tone.danger.foreground} size={16} strokeWidth={appIconStroke.strong} />
            </IntentAction>
          </View>
          <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18 }}>{t('chat.streamingInputLifetime')}</Text>
          </ScrollView>
      </IsleSheet>
      </View>
      </View>
    </Modal>
  )
}

function IntentAction({
  label,
  description,
  danger = false,
  disabled = false,
  children,
  onPress,
}: {
  label: string
  description: string
  danger?: boolean
  disabled?: boolean
  children: ReactNode
  onPress: () => void
}) {
  const { colors, isLiquidGlass } = useAppTheme()
  const actionRadius = colors.ui.radius.field
  const surface = danger ? colors.ui.tone.danger.background : isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.monet ? colors.ui.semantic.surface.base : colors.ui.semantic.surface.muted
  const borderColor = danger ? colors.ui.tone.danger.border : colors.ui.monet ? colors.material.stroke : isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  return (
    <IslePressable
      haptic
      onPress={onPress}
      disabled={disabled}
      accessibilityState={{ disabled }}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={description}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        minWidth: 0,
        minHeight: 72,
        borderRadius: actionRadius,
        paddingHorizontal: 10,
        paddingVertical: 9,
        backgroundColor: surface,
        borderWidth: subtleBorderWidth,
        borderColor,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
        {children}
        <Text style={{ flex: 1, minWidth: 0, color: danger ? colors.ui.tone.danger.foreground : colors.text, fontSize: 15, lineHeight: 22, fontWeight: '700' }}>{label}</Text>
      </View>
      <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 4 }}>
        {description}
      </Text>
    </IslePressable>
  )
}

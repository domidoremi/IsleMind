import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IsleField, IslePressable, ThemeExpressionRegion } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'

interface KnowledgeImportSectionProps {
  collapsible?: boolean
  importing: boolean
  blocked?: boolean
  cancelling?: boolean
  cancelled?: boolean
  onCancel?: () => void
  plainTitle: string
  plainText: string
  plainTextSaved?: boolean
  onPlainTitleChange: (value: string) => void
  onPlainTextChange: (value: string) => void
  onImportFile: () => void
  onImportPlainText: () => void
}

export function KnowledgeImportSection({
  collapsible = false,
  importing,
  blocked = false,
  cancelling = false,
  cancelled = false,
  onCancel,
  plainTitle,
  plainText,
  plainTextSaved = false,
  onPlainTitleChange,
  onPlainTextChange,
  onImportFile,
  onImportPlainText,
}: KnowledgeImportSectionProps) {
  const { colors } = useAppTheme()
  const motion = useMotionPreference(true)
  const { t } = useTranslation()
  const [pasteOpen, setPasteOpen] = useState(false)
  const [expanded, setExpanded] = useState<boolean>()
  const open = !collapsible || expanded === true
  const importDisabled = importing || blocked
  const pasteTitle = t('contextPanel.pasteTextKnowledge')
  const pasteDraftSummary = plainText.trim()
    ? t('contextPanel.pasteTextDraftReady', { count: plainText.trim().length })
    : null
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const foldoutPanelStyle = {
    padding: 0,
    gap: 12,
  } as const

  return (
    <ThemeExpressionRegion componentId="knowledge">
      <WorkspaceSurface role="support" style={{ marginTop: 16, gap: 8 }}>
      {collapsible ? <IslePressable accessibilityRole="button" accessibilityLabel={t('contextExperience.addKnowledge')}
        accessibilityState={{ expanded: open }} onPress={() => setExpanded(!open)}
        style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <AppIcon name="add" color={colors.ui.icon.accentForeground} size={18} />
        <Text style={[colors.design!.semantic.typography.label, { flex: 1, color: colors.text }]}>{t('contextExperience.addKnowledge')}</Text>
        <AppIcon name={open ? 'collapse' : 'back-next'} color={colors.textSecondary} size={16} />
      </IslePressable> : null}
      {open ? <>
      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={t('contextPanel.importKnowledgeFile')}
        accessibilityState={{ disabled: importDisabled, busy: importing }}
        onPress={() => { setExpanded(true); onImportFile() }}
        disabled={importDisabled}
        style={{
          minHeight: 48,
          backgroundColor: colors.ui.control.primaryBackground,
          borderWidth: subtleBorderWidth,
          borderColor: colors.ui.control.primaryBorder,
          borderRadius: colors.design!.semantic.radius.medium,
          alignItems: 'center',
          justifyContent: 'center',
          flexDirection: 'row',
          gap: 8,
          opacity: importDisabled ? 0.65 : 1,
        }}
      >
        <AppIcon name="upload" color={colors.ui.control.primaryForeground} size={18} />
        <Text style={{ color: colors.ui.control.primaryForeground, fontSize: 14, fontWeight: '800' }}>
          {importing ? t('contextPanel.importing') : t('contextPanel.importKnowledgeFile')}
        </Text>
      </IslePressable>
      </> : null}

      {importing && onCancel ? <IslePressable
        accessibilityRole="button"
        accessibilityLabel={t(cancelling ? 'contextPanel.cancellingKnowledgeImport' : 'contextPanel.cancelKnowledgeImport')}
        accessibilityState={{ disabled: cancelling, busy: cancelling }}
        disabled={cancelling}
        onPress={onCancel}
        style={{ minHeight: ISLE_MIN_TOUCH_TARGET, justifyContent: 'center', marginTop: 10 }}
      >
        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>
          {t(cancelling ? 'contextPanel.cancellingKnowledgeImport' : 'contextPanel.cancelKnowledgeImport')}
        </Text>
      </IslePressable> : null}
      {cancelled ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 10 }}>
        {t('contextPanel.knowledgeImportCancelled')}
      </Text> : null}

      {open ? <><IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={pasteDraftSummary ? `${pasteTitle}. ${pasteDraftSummary}` : pasteTitle}
        accessibilityState={{ expanded: pasteOpen }}
        onPress={() => { setExpanded(true); setPasteOpen((value) => !value) }}
        style={{
          marginTop: 10,
          minHeight: ISLE_MIN_TOUCH_TARGET,
          borderRadius: colors.design!.semantic.radius.medium,
          paddingHorizontal: 12,
          paddingVertical: 10,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted,
          borderWidth: subtleBorderWidth,
          borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border,
        }}
      >
        <AppIcon name="edit" color={colors.textTertiary} size={16} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>
            {pasteTitle}
          </Text>
          {pasteDraftSummary ? <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>
            {pasteDraftSummary}
          </Text> : null}
        </View>
        <MotiView animate={{ rotate: pasteOpen ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
          <AppIcon name="collapse" color={colors.textTertiary} size={16} />
        </MotiView>
      </IslePressable>

      {pasteOpen ? (
        <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ marginTop: 10, ...foldoutPanelStyle }}>
          <IsleField
            label={t('contextPanel.knowledgeTitle')}
            inputProps={{ value: plainTitle, onChangeText: onPlainTitleChange, placeholder: t('contextPanel.knowledgeTitle') }}
          />
          <IsleField
            label={t('contextPanel.body')}
            style={{ marginTop: 10 }}
            inputProps={{
              value: plainText,
              onChangeText: onPlainTextChange,
              multiline: true,
              placeholder: t('contextPanel.body'),
              style: { minHeight: 160, maxHeight: 280, textAlignVertical: 'top' },
            }}
          />
          {plainTextSaved ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>
            {t('contextPanel.pasteTextAlreadySaved')}
          </Text> : <IslePressable
            haptic
            accessibilityRole="button"
            accessibilityLabel={t('contextPanel.importPastedText')}
            accessibilityState={{ disabled: importDisabled || !plainText.trim(), busy: importing }}
            onPress={onImportPlainText}
            disabled={importDisabled || !plainText.trim()}
            style={{
              minHeight: 44,
              alignItems: 'center',
              justifyContent: 'center',
              flexDirection: 'row',
              gap: 8,
              backgroundColor: colors.ui.control.primaryBackground,
              borderWidth: subtleBorderWidth,
              borderColor: colors.ui.control.primaryBorder,
              borderRadius: colors.design!.semantic.radius.medium,
              marginTop: 10,
              opacity: importDisabled || !plainText.trim() ? 0.45 : 1,
            }}
          >
            <AppIcon name="add" color={colors.ui.control.primaryForeground} size={16} />
            <Text style={{ color: colors.ui.control.primaryForeground, fontSize: 14, fontWeight: '800' }}>
              {t('contextPanel.importPastedText')}
            </Text>
          </IslePressable>}
        </MotiView>
      ) : null}
      </> : null}
      </WorkspaceSurface>
    </ThemeExpressionRegion>
  )
}

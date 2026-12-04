import { StyleSheet, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { getColors } from '@/theme/colors'
import { fontFamilyForTheme } from '@/theme/font'
import { useSystemColorScheme } from '@/hooks/useSystemColorScheme'
import type { AppearanceSelection } from './useAppearanceDraft'
import { ThemeExpressionSurface } from '@/components/ui/isle/ThemeExpressionSurface'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'
import { AppIcon } from '@/components/ui/AppIcon'

export function AppearancePreview({ selection }: { selection: AppearanceSelection }) {
  const { t } = useTranslation()
  const scheme = useSystemColorScheme()
  const colors = getColors(selection.theme, selection.themeId, scheme === 'dark' ? 'dark' : 'light', selection.themeAccent)
  const design = colors.design!
  const typography = { fontFamily: fontFamilyForTheme(selection.themeId), color: colors.text }
  return <View testID="settings-appearance-preview" accessibilityLabel={t('settings.appearancePreview')}
    style={[styles.frame, pageSurfaceGeometry(design, 'reading'), { borderColor: colors.ui.semantic.chrome.border, backgroundColor: colors.ui.semantic.surface.base }]}>
    <View style={[styles.header, { backgroundColor: colors.ui.semantic.chrome.background, borderBottomColor: colors.ui.semantic.chrome.border }]}>
      <Text style={[styles.title, typography]}>IsleMind</Text>
      <Text style={[styles.caption, typography, { color: colors.textSecondary }]}>{t('settings.appearancePreview')}</Text>
    </View>
    <View style={styles.content}>
      <ThemeExpressionSurface family={selection.themeId} colors={colors} kind="message" testID="appearance-preview-message">
        <Text style={[styles.body, typography]}>{t('settings.appearancePreviewSample')}</Text>
      </ThemeExpressionSurface>
      <ThemeExpressionSurface family={selection.themeId} colors={colors} kind="composer" testID="appearance-preview-composer">
      <View style={styles.input}>
        <AppIcon name="add" size={18} color={colors.textSecondary} />
        <Text style={[styles.body, typography, { flex: 1, minWidth: 0, color: colors.ui.input.placeholderForeground }]}>{t('settings.appearancePreviewInput')}</Text>
        <View accessible={false} style={[styles.accent, { borderRadius: colors.ui.radius.controlSmall, backgroundColor: colors.ui.control.primaryBackground }]}>
          <AppIcon name="send" size={16} color={colors.ui.control.primaryForeground} />
        </View>
      </View>
      </ThemeExpressionSurface>
    </View>
  </View>
}

const styles = StyleSheet.create({
  frame: { minWidth: 0, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  header: { paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  title: { fontSize: 16, lineHeight: 24, fontWeight: '700' },
  caption: { fontSize: 12, lineHeight: 18, marginLeft: 'auto' },
  content: { padding: 14, gap: 12 },
  body: { fontSize: 14, lineHeight: 22 },
  input: { minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  accent: { minWidth: 32, minHeight: 32, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
})

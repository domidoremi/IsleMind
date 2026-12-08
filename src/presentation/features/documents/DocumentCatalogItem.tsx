import { StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IslePressable } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { DocumentSummary } from '@/modules/documents'
import { documentDateLabel } from './documentDatePresentation'

export function DocumentCatalogItem({ document, selected, language, distinction, onOpen }: {
  document: DocumentSummary
  selected: boolean
  language: string
  distinction?: string
  onOpen: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const date = documentDateLabel(document.updatedAt, language, 'date')
  return <IslePressable testID={`document-row-${document.id}`} haptic accessibilityRole="button"
    accessibilityLabel={distinction ? `${document.title} · ${distinction}` : document.title}
    accessibilityHint={t('documents.openHint')} accessibilityState={{ selected }}
    accessibilityValue={distinction ? undefined : { text: t('documents.updated', { time: date }) }}
    onPress={onOpen} style={[styles.row, {
      borderBottomColor: colors.ui.section.divider,
      backgroundColor: selected ? colors.ui.icon.accentBackground : 'transparent',
    }]}>
    <View pointerEvents="none" style={styles.mark}>
      <AppIcon name="source" size={20} color={selected ? colors.ui.icon.accentForeground : colors.textSecondary} />
    </View>
    <View style={styles.copy}>
      <Text numberOfLines={2} style={[typography.label, { color: colors.text }]}>{document.title}</Text>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{distinction ?? date}</Text>
    </View>
    <AppIcon name="back-next" size={16} color={selected ? colors.ui.icon.accentForeground : colors.textTertiary} />
  </IslePressable>
}

const styles = StyleSheet.create({
  row: { minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 60, paddingHorizontal: 8, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  mark: { width: 28, alignItems: 'center', justifyContent: 'center' },
  copy: { flex: 1, minWidth: 0, gap: 2 },
})

import { memo } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import Markdown, { type RenderFunction } from 'react-native-markdown-display'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { useAppTheme } from '@/hooks/useAppTheme'
import { documentTextPreview } from './documentTextPreview'

const heading: RenderFunction = (node, children, _parents, styles) => <View key={node.key} accessible accessibilityRole="header"
  aria-level={Platform.OS === 'web' ? Number(node.type.slice(-1)) : undefined}
  style={styles[`_VIEW_SAFE_${node.type}`]}>{children}</View>
const staticLink: RenderFunction = (_node, children) => children

// Parsing creates new node keys. Keep horizontal scroll and selection while reading progress updates.
export const DocumentMarkdownPreview = memo(function DocumentMarkdownPreview({ body }: { body: string }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const typography = colors.design!.semantic.typography
  const spacing = colors.design!.semantic.spacing
  const code: RenderFunction = node => <ScrollView key={node.key} horizontal nestedScrollEnabled
    testID="document-code-scroll" accessibilityLabel={t('documents.codeBlock')}
    style={[styles.horizontal, { backgroundColor: colors.ui.semantic.surface.muted, borderColor: colors.ui.section.divider }]}
    contentContainerStyle={{ padding: 14 }}>
    <Text selectable style={{ ...typography.code, color: colors.text, flexShrink: 0 }}>{node.content.replace(/\n$/, '')}</Text>
  </ScrollView>
  return <View testID="document-preview" style={{ minWidth: 0, gap: 12 }}>
    <Markdown onLinkPress={() => false} rules={{
      heading1: heading, heading2: heading, heading3: heading, heading4: heading, heading5: heading, heading6: heading,
      link: staticLink,
      blocklink: staticLink,
      image: node => <Text key={node.key} style={{ color: colors.textSecondary }}>{t('documents.imageNotLoaded')}</Text>,
      fence: code,
      code_block: code,
      table: (node, children) => <ScrollView key={node.key} horizontal nestedScrollEnabled
        testID="document-table-scroll" accessibilityLabel={t('documents.table')}
        style={[styles.horizontal, { borderColor: colors.ui.section.divider }]}>
        <View style={{ minWidth: Math.max(320, (node.children[0]?.children[0]?.children.length ?? 1) * 144) }}>{children}</View>
      </ScrollView>,
    }} style={{
      body: { ...typography.body, color: colors.text, minWidth: 0 },
      heading1: { ...typography.headline, color: colors.text, marginTop: 20, marginBottom: 12 },
      heading2: { ...typography.title, color: colors.text, marginTop: 18, marginBottom: 10 },
      heading3: { ...typography.label, color: colors.text, marginTop: 16, marginBottom: 8 },
      heading4: { ...typography.label, color: colors.text },
      heading5: { ...typography.caption, color: colors.text },
      heading6: { ...typography.caption, color: colors.text },
      link: { textDecorationLine: 'none' },
      code_inline: {
        ...typography.code, color: colors.text, backgroundColor: colors.ui.semantic.surface.muted,
        borderColor: colors.ui.section.divider, borderWidth: StyleSheet.hairlineWidth,
        borderRadius: colors.ui.radius.controlSmall, paddingHorizontal: spacing.xs, paddingVertical: spacing.xxs,
      },
      th: { flex: 1, minWidth: 144, padding: 12, backgroundColor: colors.ui.semantic.surface.muted },
      td: { flex: 1, minWidth: 144, padding: 12 },
      tr: { borderColor: colors.ui.section.divider, borderBottomWidth: StyleSheet.hairlineWidth },
      blockquote: { backgroundColor: colors.ui.semantic.surface.muted, borderColor: colors.ui.icon.accentForeground },
      hr: { backgroundColor: colors.ui.section.divider },
    }}>
      {documentTextPreview(body, 100_000)}
    </Markdown>
    {body.length > 100_000 ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{t('documents.previewLimit')}</Text> : null}
    <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{t('documents.previewNotice')}</Text>
  </View>
})

const styles = StyleSheet.create({
  horizontal: { flexGrow: 0, minWidth: 0, maxWidth: '100%', marginVertical: 8, borderWidth: StyleSheet.hairlineWidth },
})

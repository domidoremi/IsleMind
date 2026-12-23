import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import type { ReactNode, Ref } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { GlassSurface } from '@/components/ui/isle/GlassSurface'
import { useAppTheme } from '@/hooks/useAppTheme'

/** Shared hierarchy for route chrome; callers retain navigation and action authority. */
export function WorkspaceHeader({ title, subtitle, contextLabel, leading, trailing, titleRef, compact = false, scrolled = false, readingProgress = 0, testID }: {
  title: string
  subtitle?: string
  contextLabel?: string
  leading?: ReactNode
  trailing?: ReactNode
  titleRef?: Ref<View>
  compact?: boolean
  scrolled?: boolean
  readingProgress?: number
  testID?: string
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { width, fontScale } = useWorkspaceViewport()
  const semantic = colors.design!.semantic
  const glass = canonicalThemeId === 'liquid-glass'
  // On web let an unbroken word reserve its intrinsic width before the
  // trailing actions wrap. Yoga needs an explicit minimum instead.
  const titleWidth = Math.min(100 * fontScale, width * 0.45)
  return <GlassSurface colors={colors} enabled={glass && scrolled} variant="chrome" shadow="none" testID={testID}
    style={[styles.header, {
      paddingVertical: compact ? 0 : semantic.spacing.xs,
      backgroundColor: scrolled ? colors.ui.semantic.chrome.background : 'transparent',
      borderBottomColor: scrolled && !glass ? colors.ui.section.divider : 'transparent',
      borderBottomWidth: StyleSheet.hairlineWidth,
    }]}>
    {leading ? <View style={styles.leading}>{leading}</View> : null}
    <View style={[styles.copy, { flexBasis: titleWidth, minWidth: Platform.OS === 'web' ? 'auto' : titleWidth }]}>
      {contextLabel ? <Text style={[semantic.typography.caption, { color: colors.textSecondary }]}>{contextLabel}</Text> : null}
      <View ref={titleRef} accessible accessibilityRole="header" tabIndex={-1}>
          <Text style={[compact ? semantic.typography.title : semantic.typography.headline, styles.title, { color: colors.text }]}>{title}</Text>
      </View>
      {subtitle && !compact ? <Text style={[semantic.typography.body, { color: colors.textSecondary }]}>{subtitle}</Text> : null}
    </View>
    {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
    {subtitle && compact ? <Text style={[semantic.typography.caption, { flexBasis: '100%', color: colors.textSecondary, paddingHorizontal: 4 }]}>{subtitle}</Text> : null}
    {readingProgress > 0 ? <View pointerEvents="none" accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      testID="workspace-reading-progress" style={{ position: 'absolute', bottom: 0, left: 0, height: 1,
        width: `${Math.round(Math.min(1, readingProgress) * 100)}%`, backgroundColor: colors.ui.icon.accentForeground }} /> : null}
  </GlassSurface>
}

const styles = StyleSheet.create({
  header: { width: '100%', minWidth: 0, minHeight: 52, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, rowGap: 2 },
  leading: { minHeight: 44, flexShrink: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  copy: { flex: 1, maxWidth: '100%', gap: 3 },
  title: { includeFontPadding: false },
  trailing: { minWidth: 0, maxWidth: '100%', marginLeft: 'auto', flexShrink: 1, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 4 },
})

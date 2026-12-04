import { Fragment, type ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'
import { Card as NativeCard } from 'animal-island-ui-rn'
import { GlassSurface } from '@/components/ui/isle/GlassSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'

type WorkspaceSurfaceRole = 'reading' | 'support' | 'task'

export function WorkspaceSurface({ role, children, focused = false, selected = false, style, testID }: {
  role: WorkspaceSurfaceRole
  children: ReactNode
  focused?: boolean
  selected?: boolean
  style?: StyleProp<ViewStyle>
  testID?: string
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  const semantic = colors.design!.semantic
  const reading = role === 'reading'
  const island = canonicalThemeId === 'animal-island-ui'
  const glass = canonicalThemeId === 'liquid-glass'
  const minimal = canonicalThemeId === 'minimal'
  const radius = reading
    ? semantic.radius.large
    : role === 'task' ? semantic.radius.medium : semantic.radius.extraLarge
  const geometry = pageSurfaceGeometry(colors.design!, role, radius)
  const backgroundColor = reading
    ? minimal ? 'transparent' : colors.ui.semantic.surface.base
    : selected ? semantic.color.primaryContainer
      : role === 'task' ? semantic.color.surfaceContainer
        : minimal ? 'transparent' : colors.ui.semantic.surface.muted
  const surfaceStyle: StyleProp<ViewStyle> = [
    styles.surface,
    {
      ...geometry,
      backgroundColor,
      borderColor: focused ? colors.ui.semantic.control.focus : island ? colors.ui.section.divider : 'transparent',
      // Focus changes ink, not the available width of a live editor.
      borderWidth: 1,
      borderTopColor: !focused && minimal && !reading ? colors.ui.section.divider : undefined,
      borderBottomColor: !focused && minimal && !reading ? colors.ui.section.divider : undefined,
      borderBottomWidth: island ? 2 : 1,
      padding: reading ? 20 : 16,
    },
    style,
  ]

  // A theme changes the material behind the same content, never the input tree.
  return <GlassSurface colors={colors} enabled={glass && !reading} variant="floating"
    testID={testID} borderRadius={radius} shadow="none" style={surfaceStyle}>
    {island && !reading ? <View key="material" pointerEvents="none" accessible={false}
      importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
      <NativeCard pattern="none" style={[StyleSheet.absoluteFill, geometry, { backgroundColor }]} />
    </View> : null}
    {canonicalThemeId === 'monet' && !reading ? <View key="wash" pointerEvents="none" accessible={false}
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.wash, { backgroundColor: colors.ui.icon.accentBackground, borderRadius: semantic.radius.extraLarge }]} /> : null}
    {reading && !minimal ? <View key="page-edge" pointerEvents="none" accessible={false}
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={[styles.pageEdge, { backgroundColor: colors.ui.section.divider }]} /> : null}
    <Fragment key="content">{children}</Fragment>
  </GlassSurface>
}

const styles = StyleSheet.create({
  surface: { minWidth: 0, borderWidth: StyleSheet.hairlineWidth },
  wash: { position: 'absolute', top: 0, right: 0, width: '48%', height: 64, opacity: 0.28 },
  pageEdge: { position: 'absolute', top: 18, bottom: 18, left: 3, width: StyleSheet.hairlineWidth, opacity: 0.65 },
})

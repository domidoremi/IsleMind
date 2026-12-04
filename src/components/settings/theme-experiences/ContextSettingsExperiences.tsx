import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { useAppTheme } from '@/hooks/useAppTheme'
import { GlassSurface } from '@/components/ui/isle/GlassSurface'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'

export interface ContextSettingsLeadProps {
  section: 'all' | 'context' | 'memory' | 'knowledge'
  summary?: ReactNode
  toggles: ReactNode
  compact: boolean
}

/** Theme material can change while the controls retain one host path. */
export function ContextSettingsLead({ summary, toggles }: ContextSettingsLeadProps) {
  const { canonicalThemeId } = useAppTheme()
  return <WorkspaceSurface role="support" testID={`context-settings-experience-${canonicalThemeId}`} style={{ gap: 16 }}>
    <View key="controls">{toggles}</View>
    {summary ? <View key="summary">{summary}</View> : null}
  </WorkspaceSurface>
}

export function MinimalContextSettingsLead({ summary, toggles }: ContextSettingsLeadProps) {
  const { colors } = useAppTheme()
  return (
    <View testID="context-settings-experience-minimal">
      <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.ui.semantic.chrome.border }}>{toggles}</View>
      {summary ? <View style={{ marginTop: 10, opacity: 0.92 }}>{summary}</View> : null}
    </View>
  )
}

export function MonetContextSettingsLead({ summary, toggles }: ContextSettingsLeadProps) {
  const { colors, design } = useAppTheme()
  return (
    <View testID="context-settings-experience-monet" style={{ gap: design.semantic.spacing.md }}>
      {summary ? <View style={{ paddingHorizontal: design.semantic.spacing.sm }}>{summary}</View> : null}
      <View style={{ paddingLeft: design.semantic.spacing.md, borderLeftWidth: 3, borderLeftColor: colors.primary }}>{toggles}</View>
    </View>
  )
}

export function MaterialContextSettingsLead({ summary, toggles }: ContextSettingsLeadProps) {
  const { colors, design } = useAppTheme()
  return (
    <View testID="context-settings-experience-material" style={{ gap: design.semantic.spacing.md }}>
      <View style={{ paddingVertical: design.semantic.spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.ui.section.divider }}>{toggles}</View>
      {summary ? <View>{summary}</View> : null}
    </View>
  )
}

export function LiquidGlassContextSettingsLead({ summary, toggles }: ContextSettingsLeadProps) {
  const { colors, design } = useAppTheme()
  return (
    <View testID="context-settings-experience-liquid-glass" style={{ gap: design.semantic.spacing.md }}>
      {summary ? <GlassSurface colors={colors} style={{ padding: design.semantic.spacing.md, borderRadius: design.semantic.radius.extraLarge }}>{summary}</GlassSurface> : null}
      <GlassSurface colors={colors} style={{ padding: design.semantic.spacing.md, borderRadius: design.semantic.radius.extraLarge }}>{toggles}</GlassSurface>
    </View>
  )
}

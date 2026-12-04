import { StyleSheet, View } from 'react-native'
import type { TFunction } from 'i18next'
import { Text } from '@/components/ui/AppText'
import { useAppTheme } from '@/hooks/useAppTheme'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'

export interface FallbackTargetDisclosure { provider: string; model: string; host?: string }

/** Presentation of the pending request only; consent still belongs to providers. */
export function ChatFallbackConfirmationBody({ preferred, candidate, region, costTier, t }: {
  preferred: FallbackTargetDisclosure
  candidate: FallbackTargetDisclosure
  region?: string
  costTier?: 'low' | 'medium' | 'high' | 'unknown'
  t: TFunction
}) {
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const target = (value: FallbackTargetDisclosure, role: 'preferred' | 'candidate') => (
    <View testID={`fallback-disclosure-${role}`} style={[
      styles.target, pageSurfaceGeometry(colors.design!, 'task'), {
        borderColor: colors.ui.section.divider,
        backgroundColor: role === 'candidate' ? colors.ui.icon.accentBackground : colors.ui.semantic.surface.muted,
      },
    ]}>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(`modelStatus.fallback${role === 'candidate' ? 'Recipient' : 'Preferred'}`)}</Text>
      <Text selectable style={[typography.label, { color: colors.text }]}>{value.provider}</Text>
      <Text selectable style={[typography.caption, { color: colors.text }]}>{value.model}</Text>
      {value.host && value.host !== value.provider ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{value.host}</Text> : null}
    </View>
  )
  return <View testID="chat-fallback-disclosure" style={styles.body}>
    {target(candidate, 'candidate')}
    <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('modelStatus.fallbackScope')}</Text>
    {region ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('modelStatus.fallbackRegion', { region })}</Text> : null}
    {costTier ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('modelStatus.costTier', { tier: t(`modelStatus.costTiers.${costTier}`) })}</Text> : null}
    {target(preferred, 'preferred')}
  </View>
}

const styles = StyleSheet.create({
  body: { gap: 10, minWidth: 0 },
  target: { gap: 4, padding: 12, borderWidth: StyleSheet.hairlineWidth, minWidth: 0 },
})

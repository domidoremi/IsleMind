import { StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'
import { getProviderDisplayModel } from '@/utils/providerModels'
import type { ModelRouteTarget, ModelRoutingPlan } from '@/core'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import type { AIProvider } from '@/types/providerContracts'

/** A plan is configuration, not a claim that its targets are currently healthy. */
export function RoutingPlanFlow({ plan, providers, issueForTarget }: {
  plan: ModelRoutingPlan
  providers: AIProvider[]
  issueForTarget?: (target?: ModelRouteTarget) => string | undefined
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const { width, fontScale } = useWorkspaceViewport()
  const horizontal = width / fontScale >= 680
  const typography = colors.design!.semantic.typography
  if (plan.mode === 'group') return <View testID="routing-plan-flow" style={{ gap: 8 }}>
    <Text selectable style={[typography.title, { color: colors.text }]}>{plan.group?.model || t('routing.chooseModel')}</Text>
    {(plan.group?.members ?? []).map((target, index) => {
      const provider = providers.find(item => item.id === target.providerId)
      const issue = issueForTarget?.(target)
      return <View key={target.providerId} testID={`routing-flow-member-${target.providerId}`} style={[styles.node, pageSurfaceGeometry(colors.design!, 'task'), {
        backgroundColor: colors.ui.semantic.surface.muted, borderColor: issue ? colors.ui.tone.warning.border : colors.ui.section.divider,
      }]}>
        <Text style={[typography.label, { color: colors.text }]}>{String(index + 1).padStart(2, '0')} · {provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider')) : target.providerId}</Text>
        <Text selectable style={[typography.body, { color: colors.textSecondary }]}>{target.model}</Text>
        {issue ? <Text style={[typography.caption, { color: colors.ui.tone.warning.foreground }]}>{issue}</Text> : null}
      </View>
    })}
  </View>
  const node = (role: 'primary' | 'backup') => {
    const target = plan[role]
    const provider = providers.find(item => item.id === target?.providerId)
    const issue = issueForTarget?.(target)
    return <View testID={`routing-flow-${role}`} style={[styles.node, pageSurfaceGeometry(colors.design!, 'task'), {
      flex: horizontal ? 1 : undefined, backgroundColor: role === 'primary' ? colors.ui.icon.accentBackground : colors.ui.semantic.surface.muted,
      borderColor: issue ? colors.ui.tone.warning.border : colors.ui.section.divider,
    }]}>
      <View style={styles.label}>
        <Text accessible={false} style={[typography.caption, { color: colors.textTertiary }]}>{role === 'primary' ? '01' : '02'}</Text>
        <Text style={[typography.label, { color: colors.textSecondary }]}>{t(`routing.${role}`)}</Text>
      </View>
      <Text selectable style={[typography.title, { color: colors.text }]}>{target?.model ? getProviderDisplayModel(provider, target.model) : t('routing.chooseModel')}</Text>
      {target?.providerId ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider')) : target.providerId}</Text> : null}
      {issue ? <Text style={[typography.caption, { color: colors.ui.tone.warning.foreground }]}>{issue}</Text> : null}
    </View>
  }
  return <View testID="routing-plan-flow" style={{ flexDirection: horizontal ? 'row' : 'column', minWidth: 0, alignItems: 'stretch' }}>
    {node('primary')}
    {plan.mode === 'fallback' ? <>
      <View style={[styles.bridge, { flexDirection: horizontal ? 'column' : 'row', maxWidth: horizontal ? 150 : undefined }]}>
        <AppIcon name={horizontal ? 'arrow-right' : 'arrow-down'} size={16} color={colors.textTertiary} />
        <Text style={[typography.caption, { color: colors.textSecondary, flexShrink: 1, textAlign: horizontal ? 'center' : 'left' }]}>{t('modelEnvironment.fallbackGate')}</Text>
      </View>
      {node('backup')}
    </> : null}
  </View>
}

const styles = StyleSheet.create({
  node: { minWidth: 0, gap: 6, padding: 14, borderWidth: StyleSheet.hairlineWidth },
  label: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  bridge: { minHeight: 44, paddingVertical: 10, paddingHorizontal: 14, gap: 8, alignItems: 'center', justifyContent: 'center' },
})

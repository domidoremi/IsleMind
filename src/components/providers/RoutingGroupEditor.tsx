import { View } from 'react-native'
import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { switchKeyboardProps as toggleKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceTabs } from '@/presentation/layout/WorkspaceTabs'
import { MAX_MODEL_ROUTING_GROUP_MEMBERS, sameModelRoute, type ModelRouteTarget, type ModelRoutingGroupStrategy, type ModelRoutingPlan } from '@/core'
import { collectSameModelRoutingMembers, isSameModelRoutingMemberEligible } from '@/bootstrap/providerRoutingGroups'
import type { ProviderModelAccessSettings } from '@/bootstrap/providerModelAccess'
import { useRoutingCredentialCounts } from './useRoutingCredentialCounts'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import type { AIProvider } from '@/types/providerContracts'

export const RoutingGroupEditor = memo(function RoutingGroupEditor({ plan, providers, settings, busy, onChange }: {
  plan: ModelRoutingPlan
  providers: AIProvider[]
  settings?: ProviderModelAccessSettings
  busy: boolean
  onChange: (plan: ModelRoutingPlan) => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const semantic = colors.design!.semantic
  const group = plan.group
  const available = useMemo(() => group ? collectSameModelRoutingMembers(providers, settings).get(group.model) ?? [] : [], [providers, settings, group?.model])
  const choices = useMemo(() => group ? [...group.members, ...available.filter(target => !group.members.some(member => member.providerId === target.providerId))] : [], [group?.members, available])
  const { counts, retry } = useRoutingCredentialCounts(providers, choices)
  if (!group) return null
  const updateMembers = (members: ModelRouteTarget[]) => onChange({ ...plan, primary: members[0] ?? { providerId: '', model: '' }, group: { ...group, members } })
  return <View testID="routing-group-editor" style={{ gap: 14 }}>
    <Text style={[semantic.typography.label, { color: colors.text }]}>{t('routing.strategy')}</Text>
    <WorkspaceTabs role="radio" accessibilityLabel={t('routing.strategy')} disabled={busy} minItemWidth={160} testID="routing-group-strategy" value={group.strategy}
      tabs={(['priority', 'round-robin', 'health-first'] as ModelRoutingGroupStrategy[]).map(value => ({ value, label: t(`routing.strategyName.${value}`) }))}
      onChange={strategy => onChange({ ...plan, group: { ...group, strategy } })} />
    <Text style={[semantic.typography.body, { color: colors.textSecondary }]}>{t(`routing.strategyHint.${group.strategy}`)}</Text>
    <Text style={[semantic.typography.label, { color: colors.text }]}>{t('routing.members', { count: group.members.length })}</Text>
    {choices.map(target => {
      const provider = providers.find(item => item.id === target.providerId)
      const index = group.members.findIndex(member => sameModelRoute(member, target))
      const selected = index >= 0
      const usable = isSameModelRoutingMemberEligible(provider, target.model, group.model, settings)
      const disabled = busy || !selected && (!usable || group.members.length >= MAX_MODEL_ROUTING_GROUP_MEMBERS)
      const count = counts[target.providerId]
      const connectionLabel = provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider')) : target.providerId
      const keySummary = !provider ? undefined : count?.status === 'ready' ? t('routing.memberKeys', { count: count.count })
        : t(count?.status === 'failed' ? 'routing.memberKeysFailed' : 'routing.memberKeysLoading')
      const statusDetails = [keySummary, !usable ? t('routing.memberUnavailable') : undefined].filter(Boolean)
      const toggleMember = () => updateMembers(selected ? group.members.filter(member => member.providerId !== target.providerId) : [...group.members, target])
      return <View key={target.providerId} style={{ gap: 6 }}>
        <IslePressable testID={`routing-group-member-${target.providerId}`} accessibilityRole="checkbox"
          accessibilityLabel={[connectionLabel, target.model, ...statusDetails].join(' · ')} accessibilityState={{ checked: selected, disabled }} disabled={disabled}
          onPress={toggleMember} {...toggleKeyboardProps(toggleMember, disabled)}
          style={{ minHeight: 64, padding: 12, gap: 5, borderRadius: semantic.radius.medium, borderWidth: 1,
            backgroundColor: selected ? semantic.color.primaryContainer : colors.ui.semantic.surface.muted,
            borderColor: selected ? semantic.color.primary : colors.ui.section.divider }}>
          <Text style={[semantic.typography.label, { color: selected ? semantic.color.onPrimaryContainer : colors.text }]}>{selected ? '✓ ' : ''}{connectionLabel}</Text>
          <Text style={[semantic.typography.body, { color: selected ? semantic.color.onPrimaryContainer : colors.textSecondary }]}>{target.model}</Text>
          <Text style={[semantic.typography.caption, { color: selected ? semantic.color.onPrimaryContainer : colors.textSecondary }]}>{[t(selected ? 'routing.memberSelected' : 'routing.memberUnselected'), ...statusDetails].join(' · ')}</Text>
        </IslePressable>
        {selected && index > 0 ? <IsleButton testID={`routing-group-first-${target.providerId}`} label={t('routing.moveFirst')} disabled={busy || !usable}
          onPress={() => updateMembers([target, ...group.members.filter(member => member.providerId !== target.providerId)])} /> : null}
      </View>
    })}
    {Object.values(counts).some(count => count.status === 'failed') ? <IsleButton testID="routing-key-counts-retry" label={t('common.retry')} onPress={retry} disabled={busy} /> : null}
    {available.length > 0 ? <IsleButton testID="routing-group-all" label={t('routing.addMatching')} disabled={busy || choices.length > MAX_MODEL_ROUTING_GROUP_MEMBERS}
      onPress={() => updateMembers([...group.members, ...available.filter(target => !group.members.some(member => member.providerId === target.providerId))])} /> : null}
    {available.length > MAX_MODEL_ROUTING_GROUP_MEMBERS ? <Text style={{ color: colors.textSecondary }}>{t('routing.memberLimit', { count: MAX_MODEL_ROUTING_GROUP_MEMBERS })}</Text> : null}
    <Text style={[semantic.typography.caption, { color: colors.textSecondary }]}>{t('routing.keyPolicy')}</Text>
  </View>
})

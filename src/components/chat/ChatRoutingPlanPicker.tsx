import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IslePressable, IsleSearchField } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import type { ProviderModelAccessInput } from '@/bootstrap/providerModelAccess'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import type { AIProvider } from '@/types/providerContracts'
import type { Conversation } from '@/types/chatContracts'
import type { ModelRoutingGroupStrategy, ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { normalizeSearchText } from '@/utils/text'
import { useEffect, useMemo, useState } from 'react'
import { buildSameModelRoutingPlans, resolveRoutingPlanSelection } from '@/bootstrap/providerRoutingGroups'
import { WorkspaceTabs } from '@/presentation/layout/WorkspaceTabs'

export function ChatRoutingPlanPicker({ conversation, providers, settings, disabledReason, onSelect, onManage }: {
  conversation: Conversation
  providers: readonly AIProvider[]
  settings?: ProviderModelAccessInput['settings']
  disabledReason?: string
  onSelect: (provider: AIProvider, model: string, plan?: ModelRoutingPlan, intent?: 'routing-preference') => void
  onManage: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const semantic = colors.design!.semantic
  const plans = useSettingsStore(state => state.settings.modelRoutingPlans)
  const current = conversation.routingPlan
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const currentUnavailable = !!current && !resolveRoutingPlanSelection(current, providers, settings)
  const choices = useMemo(() => {
    // Keep the selected snapshot visible after the saved template is edited/deleted.
    const saved = current ? [current, ...(plans ?? []).filter(plan => JSON.stringify(plan) !== JSON.stringify(current))] : plans ?? []
    return expanded ? [...saved, ...buildSameModelRoutingPlans(providers, settings, model => t('routing.allMatchingGroup', { model }), saved)] : saved
  }, [current, expanded, plans, providers, settings, t])
  const label = (target: ModelRoutingPlan['primary']) => {
    const provider = providers.find(item => item.id === target.providerId)
    return `${provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider')) : target.providerId} · ${target.model}`
  }
  const terms = normalizeSearchText(query).split(' ').filter(Boolean)
  const [visibleCount, setVisibleCount] = useState(10)
  useEffect(() => setVisibleCount(10), [query])
  const matches = choices.filter(plan => terms.every(term => normalizeSearchText(`${plan.name} ${plan.primary.model} ${plan.backup?.model ?? ''} ${(plan.group?.members ?? [plan.primary, ...(plan.backup ? [plan.backup] : [])]).map(label).join(' ')}`).includes(term)))
  return <View testID="chat-routing-plans" style={{ gap: 6, marginBottom: 8 }}>
    <IslePressable testID="chat-routing-plans-toggle" accessibilityRole="button" accessibilityLabel={t('routing.title')}
      accessibilityState={{ expanded }} accessibilityValue={{ text: current?.name ?? '' }} onPress={() => setExpanded(value => !value)}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: ISLE_MIN_TOUCH_TARGET }}>
      <Text style={[semantic.typography.label, { flex: 1, minWidth: 0, color: colors.text }]}>
        {current ? `${t('routing.title')} · ${current.name}` : t('routing.title')}
      </Text>
      <AppIcon name={expanded ? 'collapse' : 'back-next'} size={16} color={colors.textSecondary} />
    </IslePressable>
    {currentUnavailable ? <Text accessibilityRole="alert" style={[semantic.typography.caption, { color: colors.ui.tone.warning.foreground }]}>
      {t('routing.primaryUnavailable')}
    </Text> : null}
    {expanded ? <>
      {disabledReason && choices.length > 0 ? <Text accessibilityLiveRegion="polite" style={[semantic.typography.caption, { color: colors.textSecondary }]}>
        {disabledReason}
      </Text> : null}
      {choices.length > 5 || query ? <IsleSearchField value={query} onChangeText={setQuery}
        accessibilityLabel={t('routing.search')} placeholder={t('routing.search')}
        clearAccessibilityLabel={t('common.clearSearch')} onClear={() => setQuery('')} /> : null}
      {query && !matches.length ? <Text style={{ color: colors.textSecondary }}>{t('routing.noMatches')}</Text> : null}
      <IslePressable accessibilityRole="button" onPress={onManage}
        style={{ minHeight: ISLE_MIN_TOUCH_TARGET, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 8 }}>
        <Text style={{ color: colors.textSecondary }}>{t('routing.manage')}</Text>
      </IslePressable>
    {matches.slice(0, visibleCount).map((plan, index) => {
      const selection = resolveRoutingPlanSelection(plan, providers, settings)
      const allowed = !!selection && !disabledReason
      const selected = JSON.stringify(current) === JSON.stringify(plan)
      return <View key={`${plan.id}:${index}`} style={{ gap: 10 }}><IslePressable testID={`routing-plan-choice-${plan.id}-${index}`} accessibilityRole="button"
        accessibilityLabel={`${plan.name} · ${t(`routing.${plan.mode}`)} · ${(plan.group?.members ?? [plan.primary, ...(plan.backup ? [plan.backup] : [])]).map(label).join(' · ')}`}
        accessibilityState={{ selected, disabled: !allowed }} disabled={!allowed}
        onPress={() => { if (allowed) onSelect(selection.provider, selection.model, plan) }}
        style={{ minHeight: 54, padding: 12, gap: 6, borderRadius: semantic.radius.medium, borderWidth: 1, borderColor: selected ? semantic.color.primary : 'transparent',
          backgroundColor: selected ? semantic.color.primaryContainer : 'transparent', opacity: allowed ? 1 : 0.6 }}>
        <Text style={[semantic.typography.body, { color: selected ? semantic.color.onPrimaryContainer : colors.text, fontWeight: '600' }]}>{plan.name}{selected ? ` · ${t('routing.selected')}` : ''}</Text>
        <Text style={[semantic.typography.body, { color: colors.textSecondary }]}>{plan.group ? plan.group.members.map(target => label(target)).join('\n') : `${label(plan.primary)}${plan.backup ? ` → ${label(plan.backup)}` : ''}`}</Text>
        <Text style={[semantic.typography.caption, { color: colors.textSecondary }]}>{t(`routing.${plan.mode}`)}{plan.group ? ` · ${t(`routing.strategyName.${plan.group.strategy}`)}` : ''}{plan.mode !== 'fixed' ? ` · ${t(`routing.${plan.crossProvider}`)}` : ''}</Text>
        {!selection && !selected ? <Text style={[semantic.typography.body, { color: colors.textSecondary }]}>{t('routing.primaryUnavailable')}</Text> : null}
      </IslePressable>
      {selected && plan.group && selection ? <View testID="chat-routing-group-options" style={{ gap: 10, padding: 12 }}>
        <Text style={[semantic.typography.label, { color: colors.text }]}>{t('routing.strategy')}</Text>
        <WorkspaceTabs testID="chat-routing-group-strategy" role="radio" disabled={!allowed} accessibilityLabel={t('routing.strategy')} minItemWidth={160}
          value={plan.group.strategy} tabs={(['priority', 'round-robin', 'health-first'] as ModelRoutingGroupStrategy[]).map(value => ({ value, label: t(`routing.strategyName.${value}`) }))}
          onChange={strategy => onSelect(selection.provider, selection.model, { ...plan, group: { ...plan.group!, strategy } }, 'routing-preference')} />
        <Text style={[semantic.typography.caption, { color: colors.textSecondary }]}>{t(`routing.strategyHint.${plan.group.strategy}`)}</Text>
        <WorkspaceTabs testID="chat-routing-group-consent" role="radio" disabled={!allowed} accessibilityLabel={t('routing.crossProvider')} minItemWidth={140}
          value={plan.crossProvider} tabs={(['ask', 'allow'] as const).map(value => ({ value, label: t(`routing.${value}`) }))}
          onChange={crossProvider => onSelect(selection.provider, selection.model, { ...plan, crossProvider }, 'routing-preference')} />
        <Text style={[semantic.typography.caption, { color: colors.textSecondary }]}>{t('routing.groupConsentHint')}</Text>
      </View> : null}
      </View>
    })}
    {matches.length > visibleCount ? <IsleButton label={t('routing.moreGroups')} onPress={() => setVisibleCount(count => count + 10)} /> : null}
    {current ? <Text style={[semantic.typography.body, { color: colors.textSecondary }]}>{t('routing.snapshotHint')}</Text> : null}
    </> : null}
  </View>
}

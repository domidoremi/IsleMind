import { StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getProviderDisplayModel } from '@/utils/providerModels'
import type { ScenePlan } from '@/core'
import type { AIProvider } from '@/types/providerContracts'

export function ScenePlanCard({ plan, position, providers, busy, onPreview, onEdit }: {
  plan: ScenePlan
  position: number
  providers: AIProvider[]
  busy: boolean
  onPreview: () => void
  onEdit: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const model = plan.configuration.model
  const provider = providers.find(item => item.id === model?.target.providerId)
  return <WorkspaceSurface role="support" style={{ gap: 14 }}>
    <View style={styles.heading}>
      <AppIcon name="layers" size={22} color={colors.ui.icon.accentForeground} />
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('scenes.revision', { revision: plan.revision })}</Text>
    </View>
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{plan.name}</Text>
    {plan.description ? <Text style={[typography.body, { color: colors.textSecondary }]}>{plan.description}</Text> : null}
    <View style={{ gap: 5 }}>
      <Text style={[typography.label, { color: colors.text }]}>{model?.routingPlan?.name ?? (model ? getProviderDisplayModel(provider, model.target.model) : t('modelEnvironment.keepModel'))}</Text>
      {model ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{provider?.name ?? t('routing.connectionMissing')}</Text> : null}
      <View style={styles.resources}>
        {(['skillIds', 'enabledTools', 'knowledgeSources'] as const).map(key => {
          const values = plan.configuration[key]
          if (values === undefined) return null
          return <Text key={key} style={[typography.caption, { color: colors.textSecondary }]}>{t(`scenes.${key}`)} · {values.length ? values.length : t('scenes.none')}</Text>
        })}
      </View>
    </View>
    <View style={[styles.actions, { borderTopColor: colors.ui.section.divider }]}>
      <IslePressable testID={`scene-saved-${plan.id}`} haptic accessibilityRole="button"
        accessibilityLabel={t('scenes.previewActionLabel', { number: position, name: plan.name })} disabled={busy} accessibilityState={{ disabled: busy }}
        onPress={onPreview} style={styles.preview}>
        <Text style={[typography.label, { color: colors.ui.control.link, flexShrink: 1 }]}>{t('scenes.preview')}</Text>
        <AppIcon name="arrow-right" size={18} color={colors.ui.control.link} />
      </IslePressable>
      <IsleButton testID={`scene-edit-${plan.id}`} compact style={{ minWidth: 44 }} label={t('common.edit')}
        accessibilityLabel={t('scenes.editActionLabel', { number: position, name: plan.name })} disabled={busy} onPress={onEdit} />
    </View>
  </WorkspaceSurface>
}

const styles = StyleSheet.create({
  heading: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  resources: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, rowGap: 4 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth },
  preview: { minHeight: 44, minWidth: 44, flexDirection: 'row', alignItems: 'center', gap: 10, paddingRight: 12 },
})

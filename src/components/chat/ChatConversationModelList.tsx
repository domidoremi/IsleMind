import { useState, type ReactNode } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import type { TFunction } from 'i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import type { useAppTheme } from '@/hooks/useAppTheme'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import type { AIProvider } from '@/types/providerContracts'
import type { CanonicalThemeId } from '@/types/settingsContracts'
import type { ChatModelPickerScope, UnlistedModelFavorite } from './chatModelPickerPresentation'
import type { ModelFavoriteControl } from './useModelFavoriteFocus'

export interface ModelPickerItem {
  key: string
  provider: AIProvider
  id: string
  favorite: boolean
  name: string
  subtitle?: string
  capabilities: string[]
  connectionLabel: string
  availabilityLabel?: string
  details: string
  blockedReason?: string
}

export interface ModelPickerGroup {
  id: string
  label: string
  connectionLabel?: string
  models: ModelPickerItem[]
}

export type ModelFavoriteChange = { providerId: string; modelId: string; favorite: boolean }

type ModelListProps = {
  family: CanonicalThemeId
  colors: ReturnType<typeof useAppTheme>['colors']
  providerFallbackName: string
  pickerScope: ChatModelPickerScope
  connectionOptions: AIProvider[]
  showModelDetails: boolean
  onToggleDetails: () => void
  sourceFilter: ReactNode
  emptyAction: ReactNode
  selectedModelGroups: ModelPickerGroup[]
  unlistedFavorites: readonly UnlistedModelFavorite[]
  hasFavorites: boolean
  conversationProviderId: string | null
  conversationModel: string
  modelEmptyTitle: string
  onSelectScope: (scope: ChatModelPickerScope) => void
  onSwitchModel: (model: ModelPickerItem) => void
  favoriteSavePending: boolean
  onToggleFavorite: (change: ModelFavoriteChange, control?: ModelFavoriteControl) => void
  t: TFunction
}

export function ChatConversationModelList(props: ModelListProps) {
  const { t, colors, pickerScope, connectionOptions, providerFallbackName, onSelectScope } = props
  const [showConnections, setShowConnections] = useState(false)
  const filteredProvider = pickerScope.kind === 'provider' && connectionOptions.find(item => item.id === pickerScope.providerId)
  const connectionName = (provider: AIProvider) => resolveProviderConnectionLabel(provider, connectionOptions, providerFallbackName)
  const connectionLabel = filteredProvider ? connectionName(filteredProvider) : t('chat.allModelConnections')
  const empty = !props.selectedModelGroups.length && !props.unlistedFavorites.length
  const filter = (key: string, title: string, active: boolean, onPress: () => void) => <IslePressable key={key}
    testID={`chat-model-${key}`} accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ selected: active }}
    {...(Platform.OS === 'web' ? { 'aria-pressed': active } : {})} onPress={onPress}
    style={[styles.filter, { backgroundColor: active ? colors.ui.icon.accentBackground : 'transparent' }]}>
    <Text numberOfLines={2} style={{ color: active ? colors.ui.icon.accentForeground : colors.textSecondary, fontSize: 13, fontWeight: '600' }}>{title}</Text>
  </IslePressable>

  return <View testID={`chat-model-picker-${props.family}`} style={{ minWidth: 0 }}>
    {connectionOptions.length || props.hasFavorites || pickerScope.kind === 'favorites' ? <View style={styles.filters}>
      {filter('scope-all', t('chat.allModels'), pickerScope.kind === 'all', () => { setShowConnections(false); onSelectScope({ kind: 'all' }) })}
      {filter('scope-favorites', t('chat.favoriteModels'), pickerScope.kind === 'favorites', () => { setShowConnections(false); onSelectScope({ kind: 'favorites' }) })}
      <View style={{ flex: 1 }} />
      {connectionOptions.length > 1 || filteredProvider ? <IslePressable testID="chat-model-connections-toggle" accessibilityRole="button"
        accessibilityLabel={connectionLabel} accessibilityHint={t('chat.filterModelConnections')}
        accessibilityState={{ expanded: showConnections, selected: Boolean(filteredProvider) }}
        onPress={() => setShowConnections(value => !value)} style={[styles.connectionFilter, {
          backgroundColor: filteredProvider || showConnections ? colors.ui.icon.accentBackground : colors.ui.semantic.surface.muted,
          borderRadius: colors.design!.semantic.radius.medium,
        }]}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: filteredProvider ? colors.ui.icon.accentForeground : colors.textSecondary, fontSize: 13, fontWeight: '600' }}>
          {connectionLabel}
        </Text>
        <AppIcon name={showConnections ? 'collapse' : 'arrow-down'} size={13} color={colors.textSecondary} />
      </IslePressable> : null}
      {props.selectedModelGroups.length ? <IslePressable testID="chat-model-details-toggle" accessibilityRole="button"
        accessibilityLabel={t('chat.modelDetails')} accessibilityState={{ expanded: props.showModelDetails }} onPress={props.onToggleDetails} style={styles.iconAction}>
        <AppIcon name="info" size={17} color={props.showModelDetails ? colors.ui.icon.accentForeground : colors.textSecondary} />
      </IslePressable> : null}
    </View> : null}
    {showConnections && connectionOptions.length > 1 ? <View style={[styles.filters, { paddingVertical: 4, backgroundColor: colors.ui.semantic.surface.muted }]}>
      {filter('provider-all', t('chat.allModelConnections'), pickerScope.kind === 'all', () => { setShowConnections(false); onSelectScope({ kind: 'all' }) })}
      {connectionOptions.map(item => filter(`provider-${item.id}`, [connectionName(item), item.enabled ? '' : t('settings.disabledState')].filter(Boolean).join(' · '),
        Boolean(filteredProvider && filteredProvider.id === item.id), () => { onSelectScope({ kind: 'provider', providerId: item.id }); setShowConnections(false) }))}
    </View> : null}
    {props.sourceFilter}
    {props.selectedModelGroups.map((group, index, groups) => {
      const startsConnection = group.models[0].provider.id !== groups[index - 1]?.models[0].provider.id
      const heading = [startsConnection || props.showModelDetails ? group.connectionLabel : '', props.showModelDetails ? group.label : ''].filter(Boolean).join(' · ')
      return <View key={group.id} style={{ minWidth: 0, marginTop: heading ? 8 : 0 }}>
        {heading ? <Text accessibilityRole="header" numberOfLines={2} style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, paddingHorizontal: 10, paddingVertical: 4 }}>
          {heading}
        </Text> : null}
        {group.models.map(model => <ModelOption key={model.key} model={model} groupLabel={group.label}
          showDetails={props.showModelDetails} active={props.conversationProviderId === model.provider.id && props.conversationModel === model.id}
          colors={colors} t={t} favoriteSavePending={props.favoriteSavePending}
          onPress={() => props.onSwitchModel(model)}
          onToggleFavorite={control => props.onToggleFavorite({ providerId: model.provider.id, modelId: model.id, favorite: !model.favorite }, control)} />)}
      </View>
    })}
    {props.unlistedFavorites.length ? <View style={{ minWidth: 0, marginTop: 8 }}>
      <Text accessibilityRole="header" style={{ fontSize: 12, fontWeight: '600', color: colors.textSecondary, paddingHorizontal: 10, paddingVertical: 4 }}>
        {t('modelStatus.notAdvertised')}
      </Text>
      {props.unlistedFavorites.map(({ key, providerId, modelId, displayName, connectionLabel }) => {
        const name = displayName && displayName !== modelId ? `${displayName} · ${modelId}` : modelId
        return <View key={key} style={[styles.modelRow, { borderBottomColor: colors.ui.section.divider }]}>
          <View style={styles.modelAction}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={2} style={{ color: colors.text, fontSize: 14, fontWeight: '500' }}>{name}</Text>
              <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 12 }}>{connectionLabel}</Text>
            </View>
          </View>
          <ModelFavoriteButton modelKey={key} name={name} connectionLabel={connectionLabel} favorite
            colors={colors} t={t} busy={props.favoriteSavePending}
            onToggle={control => props.onToggleFavorite({ providerId, modelId, favorite: false }, control)} />
        </View>
      })}
    </View> : null}
    {empty || props.emptyAction ? <View style={styles.empty}>
      {empty ? <Text style={{ color: colors.textSecondary, fontSize: 14, textAlign: 'center' }}>{props.modelEmptyTitle}</Text> : null}
      {props.emptyAction}
    </View> : null}
  </View>
}

function ModelOption({ model, groupLabel, showDetails, active, colors, t, favoriteSavePending, onPress, onToggleFavorite }: {
  model: ModelPickerItem; groupLabel: string; showDetails: boolean; active: boolean
  colors: ModelListProps['colors']; t: TFunction; favoriteSavePending: boolean
  onPress: () => void; onToggleFavorite: (control?: ModelFavoriteControl) => void
}) {
  const name = [model.name, model.subtitle].filter(Boolean).join(' · ')
  return <View style={{ minWidth: 0 }}>
    <View style={[styles.modelRow, { backgroundColor: active ? colors.ui.icon.accentBackground : 'transparent', borderBottomColor: colors.ui.section.divider }]}>
      <IslePressable testID={`chat-model-option-${model.key}`} haptic onPress={onPress}
        disabled={Boolean(model.blockedReason)} disabledOpacity={colors.ui.control.disabledOpacity}
        accessibilityRole="button" accessibilityLabel={[name, model.connectionLabel, groupLabel].filter(Boolean).join(' · ')}
        accessibilityHint={model.availabilityLabel || undefined} accessibilityState={{ selected: active, disabled: Boolean(model.blockedReason) }}
        {...(Platform.OS === 'web' ? { 'aria-pressed': active } : {})} style={styles.modelAction}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={2} style={{ color: model.blockedReason ? colors.ui.control.disabledForeground : colors.text, fontSize: 14, fontWeight: active ? '700' : '500' }}>{model.name}</Text>
          {model.subtitle ? <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 12 }}>{model.subtitle}</Text> : null}
          {model.availabilityLabel ? <Text style={{ color: colors.textSecondary, fontSize: 12, marginTop: 2 }}>{model.availabilityLabel}</Text> : null}
        </View>
        {active ? <AppIcon name="check" size={17} color={colors.ui.icon.accentForeground} /> : null}
      </IslePressable>
      <ModelFavoriteButton modelKey={model.key} name={name} connectionLabel={model.connectionLabel} favorite={model.favorite}
        colors={colors} t={t} busy={favoriteSavePending} onToggle={onToggleFavorite} />
    </View>
    {showDetails ? <View testID={`chat-model-details-${model.key}`} style={{ gap: 3, padding: 10 }}>
      <Text selectable textBreakStrategy="simple" style={{ color: colors.textSecondary, fontSize: 11 }}>{model.details}</Text>
      {model.capabilities.length ? <Text style={{ color: colors.textSecondary, fontSize: 11 }}>{model.capabilities.join(' · ')}</Text> : null}
    </View> : null}
  </View>
}

function ModelFavoriteButton({ modelKey, name, connectionLabel, favorite, colors, t, busy, onToggle }: {
  modelKey: string; name: string; connectionLabel: string; favorite: boolean
  colors: ModelListProps['colors']; t: TFunction; busy: boolean
  onToggle: (control?: ModelFavoriteControl) => void
}) {
  return <IslePressable testID={`chat-model-favorite-${modelKey}`} haptic onPress={event => onToggle(event?.currentTarget)}
    disabled={busy} accessibilityRole="button"
    accessibilityLabel={t(favorite ? 'chat.removeModelFavorite' : 'chat.addModelFavorite', { provider: connectionLabel, model: name })}
    accessibilityHint={t('chat.modelFavoriteAccessibilityHint')}
    accessibilityState={{ selected: favorite, disabled: busy, busy }}
    {...(Platform.OS === 'web' ? { 'aria-pressed': favorite } : {})} style={styles.iconAction}>
    <AppIcon name="star" color={favorite ? colors.ui.icon.accentForeground : colors.textTertiary} fill={favorite ? colors.ui.icon.accentForeground : 'none'} size={18} />
  </IslePressable>
}

const styles = StyleSheet.create({
  iconAction: { width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  filter: { minHeight: ISLE_MIN_TOUCH_TARGET, maxWidth: '100%', justifyContent: 'center', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  connectionFilter: { minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '100%', flexShrink: 1, paddingHorizontal: 10 },
  filters: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 },
  modelRow: { flexDirection: 'row', alignItems: 'center', minWidth: 0, borderBottomWidth: StyleSheet.hairlineWidth },
  modelAction: { flex: 1, minWidth: 0, minHeight: 46, paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8 },
  empty: { alignItems: 'center', paddingVertical: 24, gap: 12 },
})

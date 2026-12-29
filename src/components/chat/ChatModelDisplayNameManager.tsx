import { useMemo, useRef, useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { ProviderModelPagination, PROVIDER_MODEL_PAGE_SIZE } from '@/components/providers/ProviderModelSourceFilter'
import { AppIcon } from '@/components/ui/AppIcon'
import { Text } from '@/components/ui/AppText'
import { ISLE_MIN_TOUCH_TARGET, IslePressable, IsleSearchField } from '@/components/ui/isle'
import type { useAppTheme } from '@/hooks/useAppTheme'
import { getSettingsModelDisplayAlias, getSettingsModelIdentityKey, normalizeSettingsModelDisplayAliases, SettingsModelDisplayAliasConflictError } from '@/modules/settings'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import type { SettingsModelDisplayAlias } from '@/types/settingsContracts'
import { normalizeSearchText } from '@/utils/text'

type SavedName = SettingsModelDisplayAlias & { key: string; connection: string }
type Reset = { item: SavedName; expected: string | undefined; status: 'confirm' | 'saving' | 'failed' }

export function ChatModelDisplayNameManager({ aliases, providers, editingKey, colors }: {
  aliases?: readonly SettingsModelDisplayAlias[]
  providers: readonly AIProvider[]
  editingKey?: string
  colors: ReturnType<typeof useAppTheme>['colors']
}) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [reset, setReset] = useState<Reset | null>(null)
  const [conflict, setConflict] = useState(false)
  const inFlight = useRef(false)
  const saved = useMemo(() => (normalizeSettingsModelDisplayAliases(aliases) ?? []).filter(alias =>
    getSettingsModelIdentityKey(alias.providerId, alias.modelId) !== editingKey), [aliases, editingKey])
  const matches = useMemo(() => {
    if (!expanded) return []
    const terms = normalizeSearchText(query).split(' ')
    const labels = new Map<string, string>()
    return saved.flatMap(alias => {
      const { providerId, modelId, displayName } = alias
      let connection = labels.get(providerId)
      if (!connection) {
        const provider = providers.find(item => item.id === providerId)
        connection = provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider'))
          : `${t('routing.connectionMissing')} · ${providerId}`
        labels.set(providerId, connection)
      }
      const text = normalizeSearchText(`${connection} ${providerId} ${modelId} ${displayName}`)
      return terms.every(term => text.includes(term))
        ? [{ ...alias, key: getSettingsModelIdentityKey(providerId, modelId), connection }] : []
    })
  }, [expanded, providers, query, saved, t])
  const currentPage = Math.max(0, Math.min(page, Math.ceil(matches.length / PROVIDER_MODEL_PAGE_SIZE) - 1))
  const start = currentPage * PROVIDER_MODEL_PAGE_SIZE
  if (!saved.length && !reset && !conflict) return null

  async function confirm(action: Reset) {
    if (inFlight.current) return
    inFlight.current = true
    setReset({ ...action, status: 'saving' })
    const { providerId, modelId } = action.item
    try {
      await useSettingsStore.getState().setModelDisplayAlias(providerId, modelId, '', action.expected)
      setReset(null)
    } catch (error) {
      if (error instanceof SettingsModelDisplayAliasConflictError) {
        setReset(null)
        setConflict(true)
      } else {
        // A storage failure can follow an optimistic removal, even for the last name.
        const current = getSettingsModelDisplayAlias(useSettingsStore.getState().settings.modelDisplayAliases, providerId, modelId)
        setReset({ ...action, status: 'failed', expected: current === undefined ? undefined : action.expected })
      }
    } finally { inFlight.current = false }
  }

  function name(item: SavedName) {
    return <View style={{ flex: 1, gap: 2 }}>
      <Text style={{ color: colors.text, fontSize: 14, fontWeight: '700' }}>{item.displayName}</Text>
      <Text style={{ color: colors.textSecondary, fontSize: 12 }}>{item.connection} · {item.modelId}</Text>
    </View>
  }

  const saving = reset?.status === 'saving'
  const actionLabel = t(reset?.status === 'failed' ? 'common.retry' : 'chat.confirmModelDisplayNameReset')
  return <View style={{ gap: 6 }}>
    <IslePressable accessibilityRole="button" accessibilityLabel={t('chat.manageModelDisplayNames')}
      disabled={saving} accessibilityState={{ expanded, disabled: saving }}
      onPress={() => {
        setExpanded(!expanded)
        if (reset?.status === 'confirm') setReset(null)
        setConflict(false)
      }} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: ISLE_MIN_TOUCH_TARGET }}>
      <Text style={{ flex: 1, color: colors.primary, fontSize: 13, fontWeight: '700' }}>{t('chat.manageModelDisplayNames')} ({saved.length})</Text>
      <AppIcon name={expanded ? 'collapse' : 'arrow-down'} color={colors.textSecondary} size={14} />
    </IslePressable>
    {expanded && reset ? <>
      <View style={{ flexDirection: 'row' }}>{name(reset.item)}</View>
      <Text accessibilityRole="alert" style={{ color: colors.textSecondary, fontSize: 13 }}>
        {t(reset.status === 'failed' ? 'chat.modelDisplayNameSaveFailed' : 'chat.modelDisplayNameResetHint')}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
        {reset.status === 'confirm' ? <IslePressable accessibilityRole="button" accessibilityLabel={t('common.cancel')}
          onPress={() => setReset(null)} style={{ minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 8, justifyContent: 'center' }}>
          <Text style={{ color: colors.textSecondary }}>{t('common.cancel')}</Text>
        </IslePressable> : null}
        <IslePressable accessibilityRole="button" accessibilityLabel={actionLabel} disabled={saving}
          accessibilityState={{ busy: saving, disabled: saving }} onPress={() => { void confirm(reset) }}
          style={{ minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 8, justifyContent: 'center' }}>
          <Text style={{ color: colors.primary, fontWeight: '700' }}>{actionLabel}</Text>
        </IslePressable>
      </View>
    </> : expanded ? <>
      {conflict ? <Text accessibilityRole="alert" style={{ color: colors.textSecondary }}>{t('chat.modelDisplayNameResetConflict')}</Text> : null}
      <IsleSearchField value={query} onChangeText={value => { setQuery(value); setPage(0) }} autoCapitalize="none" autoCorrect={false}
        accessibilityLabel={t('chat.searchProviderOrModel')} placeholder={t('chat.searchProviderOrModel')}
        accessibilityHint={t('chat.searchProviderOrModelAccessibilityHint')} clearAccessibilityLabel={t('chat.clearModelSearch')} />
      {!matches.length ? <Text style={{ color: colors.textSecondary }}>{t('chat.noProviderModelMatches')}</Text> : null}
      {matches.slice(start, start + PROVIDER_MODEL_PAGE_SIZE).map(item => <IslePressable key={item.key} accessibilityRole="button"
        accessibilityLabel={`${t('chat.resetModelDisplayName')}: ${item.displayName} · ${item.connection} · ${item.modelId}`}
        onPress={() => { setConflict(false); setReset({ item, expected: item.displayName, status: 'confirm' }) }}
        style={{ minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', paddingVertical: 6, gap: 8 }}>
        {name(item)}
        <AppIcon name="undo" size={16} color={colors.textSecondary} />
      </IslePressable>)}
      <ProviderModelPagination total={matches.length} page={currentPage} onChange={setPage} colors={colors} />
    </> : null}
  </View>
}

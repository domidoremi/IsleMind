import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text, TextInput } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IslePressable, IsleToggle, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import {
  createProviderUsageQueryConfiguration,
  normalizeProviderUsageQueryConfiguration,
  parseProviderUsageQueryRecipesText,
  providerUsageQueryConfigurationFingerprint,
  ProviderConfigurationConflictError,
  PROVIDER_USAGE_QUERY_EXAMPLE,
  PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE,
  type ProviderUsageQueryRecipe,
  type ProviderUsageQueryResult,
} from '@/modules/providers'
import { invalidateProviderUsage, queryProviderUsage } from '@/bootstrap/providerUsageRuntime'
import { subscribeProviderCredentialChanges } from '@/bootstrap/secureCredentialStorage'
import { resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'
import { useSettingsDraft, useSettingsLifetime } from '@/components/settings/SettingsEditBoundary'

type UsageQueryEditorTask = 'idle' | 'saving' | 'refreshing'

export function ProviderUsageQueryEditor({ provider, onDirtyChange }: { provider: AIProvider; onDirtyChange?: (dirty: boolean) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const feedbackKey = useId()
  const updateProvider = useSettingsStore((state) => state.updateProvider)
  const credentialGroupsKey = JSON.stringify(provider.credentialGroups?.map(group => [group.id, group.enabled]) ?? [])
  const configurationFingerprint = providerUsageQueryConfigurationFingerprint(provider.usageQueryConfiguration)
  const configuration = useMemo(
    () => normalizeProviderUsageQueryConfiguration(provider.usageQueryConfiguration),
    [configurationFingerprint],
  )
  const baselineText = useMemo(() => formatUsageQueryRecipes(
    configuration.recipes.length ? configuration.recipes : [PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE],
  ), [configurationFingerprint])
  const [enabled, setEnabled] = useState(configuration.enabled)
  const [editorText, setEditorText] = useState(baselineText)
  const [task, setTask] = useState<UsageQueryEditorTask>('idle')
  const [referenceOpen, setReferenceOpen] = useState(false)
  const [usageResult, setUsageResult] = useState<ProviderUsageQueryResult | null>(null)
  const [usageFeedback, setUsageFeedback] = useState<string | null>(null)
  const refreshController = useRef<AbortController | null>(null)
  const activeProviderId = useRef(provider.id)
  const saveLock = useRef(false)
  const lifetime = useSettingsLifetime()
  const baseline = useRef({ fingerprint: configurationFingerprint, enabled: configuration.enabled, text: baselineText })
  const dirty = enabled !== baseline.current.enabled || editorText.trim() !== baseline.current.text.trim()
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  function resetDraft() {
    baseline.current = { fingerprint: configurationFingerprint, enabled: configuration.enabled, text: baselineText }
    setEnabled(configuration.enabled)
    setEditorText(baselineText)
  }
  useSettingsDraft(dirty, task !== 'idle', resetDraft, JSON.stringify([provider.id, enabled, editorText]))

  useEffect(() => {
    if (!dirtyRef.current && !saveLock.current) resetDraft()
  }, [baselineText, configuration.enabled, provider.id, dirty])

  useEffect(() => {
    activeProviderId.current = provider.id
    setReferenceOpen(false)
  }, [provider.id, configurationFingerprint])

  useEffect(() => {
    const resetQuery = () => {
      refreshController.current?.abort()
      refreshController.current = null
      // A changed connection ends its query, not an in-flight configuration save.
      setTask(current => current === 'refreshing' ? 'idle' : current)
      setUsageResult(null)
      setUsageFeedback(null)
    }
    resetQuery()
    const unsubscribe = subscribeProviderCredentialChanges(provider.id, resetQuery)
    return () => {
      unsubscribe()
      refreshController.current?.abort()
      refreshController.current = null
    }
  }, [
    provider.id, provider.enabled, provider.baseUrl, provider.apiKey, credentialGroupsKey,
    provider.type, provider.wireProtocol, provider.presetId, provider.detectedPresetId,
    provider.name, provider.clientCompatibilityProfile, configurationFingerprint,
  ])

  const validation = useMemo(() => validateEditorText(editorText), [editorText])
  const busy = task !== 'idle'
  const providerDisplayName = resolveProviderDisplayName(provider, t('providerSettings.customProvider'))

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])
  const status = task === 'saving'
    ? { label: t('providerSettings.usageQuerySaving'), tone: 'working' as const }
    : task === 'refreshing'
      ? { label: t('providerSettings.usageQueryRefreshing'), tone: 'working' as const }
      : !enabled
        ? { label: t('providerSettings.usageQueryDisabled'), tone: 'muted' as const }
        : validation.valid
          ? { label: dirty ? t('providerSettings.usageQueryUnsaved') : t('providerSettings.usageQueryEnabled'), tone: dirty ? 'warning' as const : 'success' as const }
          : { label: t('providerSettings.usageQueryNeedsFix'), tone: 'danger' as const }

  function toggleEnabled() {
    if (busy) return
    const next = !enabled
    setEnabled(next)
    dialog.toast({
      title: next ? t('providerSettings.usageQueryDraftEnabled') : t('providerSettings.usageQueryDraftDisabled'),
      message: t('providerSettings.usageQuerySaveRequired'),
      tone: next ? 'mint' : 'amber',
      durationMs: 1600,
      replaceKey: feedbackKey,
    })
  }

  function restoreSavedConfiguration() {
    if (busy || !dirty) return
    resetDraft()
    dialog.toast({
      title: t('providerSettings.usageQueryChangesDiscarded'),
      message: providerDisplayName,
      tone: 'amber',
      replaceKey: feedbackKey,
    })
  }

  function applySafeExample() {
    if (busy) return
    setEditorText(formatUsageQueryRecipes([PROVIDER_USAGE_QUERY_EXAMPLE_RECIPE]))
    dialog.toast({
      title: t('providerSettings.usageQueryExampleApplied'),
      message: t('providerSettings.usageQuerySaveRequired'),
      tone: 'mint',
      replaceKey: feedbackKey,
    })
  }

  async function saveConfiguration() {
    const signal = lifetime.current?.signal
    if (signal?.aborted || busy || saveLock.current || !dirty) return
    const latest = useSettingsStore.getState().providers.find(item => item.id === provider.id)
    if (!latest || providerUsageQueryConfigurationFingerprint(latest.usageQueryConfiguration) !== baseline.current.fingerprint) {
      dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'amber', replaceKey: feedbackKey })
      return
    }
    let recipes: readonly ProviderUsageQueryRecipe[]
    if (enabled) {
      if (!validation.valid) {
        dialog.notice({
          title: t('providerSettings.usageQueryInvalid'),
          message: t('providerSettings.usageQueryInvalidDetail'),
          tone: 'danger',
        })
        return
      }
      recipes = validation.recipes
    } else {
      recipes = validation.valid ? validation.recipes : configuration.recipes
    }

    const nextConfiguration = createProviderUsageQueryConfiguration(enabled, recipes)
    const nextFingerprint = providerUsageQueryConfigurationFingerprint(nextConfiguration)
    const isCurrent = () => !signal?.aborted && activeProviderId.current === provider.id
    saveLock.current = true
    setTask('saving')
    dialog.toast({
      title: t('providerSettings.usageQuerySaving'),
      message: providerDisplayName,
      tone: 'mint',
      durationMs: 1400,
      replaceKey: feedbackKey,
    })
    try {
      await updateProvider(provider.id, { usageQueryConfiguration: nextConfiguration }, {
        expectedProvider: latest, signal, preserveCredentialHealth: true,
      })
      if (isCurrent()) baseline.current.fingerprint = nextFingerprint
      // Once metadata is committed, finish durability even if the editor exits.
      await useSettingsStore.getState().flushProviderPersistence()
      if (!isCurrent()) return
      const current = useSettingsStore.getState().providers.find(item => item.id === provider.id)
      if (!current || providerUsageQueryConfigurationFingerprint(current.usageQueryConfiguration) !== nextFingerprint) {
        throw new ProviderConfigurationConflictError()
      }
      baseline.current = { fingerprint: nextFingerprint, enabled, text: editorText }
      dirtyRef.current = false

      invalidateProviderUsage(provider.id)
      setUsageResult(null)
      setUsageFeedback(null)
      setTask('idle')
      dialog.toast({ title: t('providerSettings.usageQuerySaved'), message: t('providerSettings.savedWithoutRequest'), tone: 'mint', replaceKey: feedbackKey })
    } catch (error) {
      if (!isCurrent()) return
      setTask('idle')
      if (error instanceof ProviderConfigurationConflictError) {
        dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'amber', replaceKey: feedbackKey })
        return
      }
      dialog.notice({
        title: t('providerSettings.usageQuerySaveFailed'),
        message: t('providerSettings.usageQuerySaveFailedDetail'),
        tone: 'danger',
      })
    } finally {
      saveLock.current = false
    }
  }

  async function refreshUsage() {
    if (busy || dirty || refreshController.current || !configuration.enabled || !configuration.recipes.length || !provider.enabled || !provider.baseUrl?.trim()) return
    const controller = new AbortController()
    refreshController.current = controller
    setTask('refreshing')
    dialog.toast({
      title: t('providerSettings.usageQueryRefreshing'),
      message: t('providerSettings.usageQueryRefreshingDetail'),
      tone: 'mint',
      durationMs: 1400,
      replaceKey: feedbackKey,
    })
    try {
      const result = await queryProviderUsage(
        provider,
        { forceRefresh: true, signal: controller.signal, maxAttempts: 1 },
      )
      if (controller.signal.aborted || activeProviderId.current !== provider.id) return
      const resultFeedback = t(result ? 'providerSettings.usageQueryRefreshDone' : 'providerSettings.usageQueryRefreshUnavailable')
      setUsageResult(result)
      setUsageFeedback(resultFeedback)
      dialog.toast({
        title: resultFeedback,
        tone: result ? 'mint' : 'amber',
        replaceKey: feedbackKey,
      })
    } catch {
      if (!controller.signal.aborted && activeProviderId.current === provider.id) {
        setUsageResult(null)
        setUsageFeedback(t('providerSettings.usageQueryRefreshFailed'))
        dialog.toast({
          title: t('providerSettings.usageQueryRefreshFailed'),
          tone: 'amber',
          replaceKey: feedbackKey,
        })
      }
    } finally {
      if (refreshController.current === controller) {
        refreshController.current = null
        setTask('idle')
      }
    }
  }

  const validationColor = status.tone === 'success'
    ? colors.ui.tone.success.foreground
    : status.tone === 'danger'
      ? colors.ui.tone.danger.foreground
      : status.tone === 'warning'
        ? colors.ui.tone.warning.foreground
        : colors.textTertiary

  return (
    <View testID={`provider-usage-query-editor-${provider.id}`} style={{ marginTop: 16, paddingTop: 14, gap: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.ui.section.divider }}>
      <View style={{ minHeight: 34, flexDirection: 'row', alignItems: 'center', gap: 9 }}>
        <View style={{ width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ui.icon.accentBackground }}>
          <AppIcon name="chart" color={colors.ui.icon.accentForeground} size={15} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '900' }}>{t('providerSettings.usageQueryTitle')}</Text>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '600' }}>{t('providerSettings.usageQuerySubtitle')}</Text>
        </View>
        <View accessibilityLiveRegion="polite" style={{ minHeight: 26, maxWidth: 132, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', borderRadius: 8, backgroundColor: colors.ui.semantic.surface.muted, borderWidth: StyleSheet.hairlineWidth, borderColor: validationColor }}>
          <Text style={{ color: validationColor, fontSize: 14, lineHeight: 20, fontWeight: '900' }}>{status.label}</Text>
        </View>
      </View>

      <IsleToggle
        title={t('providerSettings.usageQueryToggle')}
        description={t('providerSettings.usageQueryToggleDetail')}
        active={enabled}
        disabled={busy}
        icon={foreground => <AppIcon name="code" color={foreground} size={15} />}
        onPress={toggleEnabled}
      />

      {enabled ? (
        <View style={{ gap: 8 }}>
          <View style={{ minHeight: 210, overflow: 'hidden', borderRadius: 8, backgroundColor: colors.ui.input.background, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: validation.valid ? colors.ui.input.border : colors.ui.tone.danger.border }}>
            <TextInput
              testID="provider-usage-query-json-input"
              value={editorText}
              onChangeText={setEditorText}
              editable={!busy}
              multiline
              scrollEnabled
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              accessibilityLabel={t('providerSettings.usageQueryJsonLabel')}
              placeholder={t('providerSettings.usageQueryJsonPlaceholder')}
              placeholderTextColor={colors.textTertiary}
              textAlignVertical="top"
              style={{ minHeight: 210, maxHeight: 320, paddingHorizontal: 12, paddingVertical: 11, color: colors.text, fontSize: 14, lineHeight: 20, fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }), includeFontPadding: false }}
            />
          </View>
          <View accessibilityLiveRegion="polite" style={{ minHeight: 30, flexDirection: 'row', alignItems: 'flex-start', gap: 7 }}>
            <AppIcon name={validation.valid ? 'check' : 'warning'} color={validation.valid ? colors.ui.tone.success.foreground : colors.ui.tone.danger.foreground} size={14} style={{ marginTop: 1 }} />
            <Text style={{ flex: 1, minWidth: 0, color: validation.valid ? colors.textSecondary : colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 20, fontWeight: '700' }}>
              {validation.valid ? t('providerSettings.usageQueryValid', { count: validation.recipes.length }) : t('providerSettings.usageQueryInvalidDetail')}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <IsleButton
              label={t('providerSettings.usageQueryUseExample')}
              compact
              icon={foreground => <AppIcon name="json" color={foreground} size={14} />}
              onPress={applySafeExample}
              disabled={busy}
              style={{ minHeight: 44 }}
            />
            {dirty ? (
              <IsleButton
                label={t('common.cancel')}
                compact
                icon={foreground => <AppIcon name="undo" color={foreground} size={14} />}
                onPress={restoreSavedConfiguration}
                disabled={busy}
                style={{ minHeight: 44 }}
              />
            ) : null}
            <IsleButton
              testID="provider-usage-query-save"
              label={task === 'saving' ? t('providerSettings.usageQuerySaving') : t('common.save')}
              compact
              tone="primary"
              busy={busy}
              icon={foreground => <AppIcon name="refresh" color={foreground} size={14} />}
              onPress={() => void saveConfiguration()}
              disabled={!dirty || busy || !validation.valid}
              style={{ minHeight: 44, flexGrow: 1 }}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '600' }}>{t('providerSettings.usageQueryDisabledDetail')}</Text>
          {dirty ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <IsleButton
                label={t('common.cancel')}
                compact
                icon={foreground => <AppIcon name="undo" color={foreground} size={14} />}
                onPress={restoreSavedConfiguration}
                disabled={busy}
                style={{ minHeight: 44 }}
              />
              <IsleButton
                testID="provider-usage-query-save"
                label={task === 'saving' ? t('providerSettings.usageQuerySaving') : t('common.save')}
                compact
                tone="primary"
                busy={busy}
                icon={foreground => <AppIcon name="refresh" color={foreground} size={14} />}
                onPress={() => void saveConfiguration()}
                disabled={busy}
                style={{ minHeight: 44, flexGrow: 1 }}
              />
            </View>
          ) : null}
        </View>
      )}

      {configuration.enabled ? <IsleButton testID="provider-usage-query-refresh" label={t('providerSettings.refreshUsage')}
        busy={task === 'refreshing'} disabled={busy || dirty || !provider.enabled}
        onPress={() => void refreshUsage()} /> : null}
      {usageFeedback ? <View testID="provider-usage-result" accessibilityLiveRegion="polite" style={{ gap: 4 }}>
        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{usageFeedback}</Text>
        {usageResult ? (['remaining', 'used', 'limit'] as const).map(field => {
          const value = usageResult[field]
          if (value === undefined) return null
          const label = field === 'remaining' ? 'usageRemaining' : field === 'used' ? 'usageUsed' : 'usageLimit'
          return <Text key={field} style={{ color: colors.text, fontSize: 15, lineHeight: 22 }}>
            {t('providerSettings.' + label, { value: value.toLocaleString(undefined, { maximumFractionDigits: 2 }), unit: usageResult.unit ? ' ' + usageResult.unit : '' })}
          </Text>
        }) : null}
      </View> : null}

      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityState={{ expanded: referenceOpen }}
        accessibilityLabel={t('providerSettings.usageQueryReference')}
        onPress={() => setReferenceOpen((value) => !value)}
        style={{ minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 8, borderRadius: 8, backgroundColor: colors.ui.semantic.surface.muted }}
      >
        <AppIcon name="info" color={colors.textTertiary} size={14} />
        <Text style={{ flex: 1, color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{t('providerSettings.usageQueryReference')}</Text>
        <AppIcon name="collapse" color={colors.textTertiary} size={14} style={{ transform: [{ rotate: referenceOpen ? '180deg' : '0deg' }] }} />
      </IslePressable>
      {referenceOpen ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '600' }}>{t('providerSettings.usageQueryReferenceDetail')}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator>
            <Text selectable style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }), paddingVertical: 6 }}>
              {PROVIDER_USAGE_QUERY_EXAMPLE}
            </Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  )
}

function formatUsageQueryRecipes(recipes: readonly ProviderUsageQueryRecipe[]): string {
  return JSON.stringify(recipes.length === 1 ? recipes[0] : recipes, null, 2)
}

function validateEditorText(
  text: string,
): { valid: true; recipes: readonly ProviderUsageQueryRecipe[] } | { valid: false; recipes: readonly [] } {
  try {
    return { valid: true, recipes: parseProviderUsageQueryRecipesText(text) }
  } catch {
    return { valid: false, recipes: [] }
  }
}

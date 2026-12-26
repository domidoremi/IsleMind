import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { Platform, View, type GestureResponderEvent } from 'react-native'
import { router, useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsLeave } from '@/components/settings/SettingsEditBoundary'
import type { UsageStatisticsSnapshot } from '@/modules/diagnostics'
import { usageDateTime, usageKnownCost, usageResultLabel } from '@/presentation/features/settings/usageExecutionPresentation'
import {
  getUsageStatisticsInvalidationRevision,
  subscribeUsageStatisticsInvalidation,
} from '@/bootstrap/usageStatisticsInvalidation'

/** Local diagnostics only. Supplier balances are queried by the separate, explicit quota action. */
export function ProviderLocalUsage({ providerId, active }: { providerId: string; active: boolean }) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const leave = useSettingsLeave()
  const [state, setState] = useState<'loading' | 'error' | { revision: number; providerId: string; snapshot: UsageStatisticsSnapshot }>('loading')
  const usageHistoryRevision = useSyncExternalStore(subscribeUsageStatisticsInvalidation, getUsageStatisticsInvalidationRevision, getUsageStatisticsInvalidationRevision)
  const snapshot = typeof state === 'object' && state.revision === usageHistoryRevision && state.providerId === providerId ? state.snapshot : undefined
  const [refresh, setRefresh] = useState(0)
  const titleRef = useRef<View>(null)
  useFocusEffect(useCallback(() => {
    if (!active) return
    let current = true
    setState('loading')
    void import('@/bootstrap/usageStatisticsRuntime').then(runtime => runtime.loadUsageStatistics({
      filter: { providerIds: [providerId], includeEstimated: true, startAt: Date.now() - 30 * 24 * 60 * 60 * 1000 },
      limit: 5,
    })).then(result => {
      if (current) setState({ revision: usageHistoryRevision, providerId, snapshot: result })
    }, () => { if (current) setState('error') })
    return () => { current = false }
  }, [providerId, active, refresh, usageHistoryRevision]))
  function retry(event: GestureResponderEvent) {
    if (Platform.OS === 'web') {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    setRefresh(value => value + 1)
  }
  const typography = colors.design!.semantic.typography
  return <View testID="provider-local-usage" style={{ gap: 12, paddingVertical: 12 }}>
    <View ref={titleRef} accessible accessibilityRole="header" tabIndex={-1}>
      <Text style={[typography.title, { color: colors.text }]}>{t('usage.connectionLocalUsage')}</Text>
    </View>
    <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.localUsageHint')}</Text>
    {state === 'loading' ? <AppLoadingIndicator color={colors.textSecondary} /> : state === 'error' ? <>
      <Text accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('usage.loadFailed')}</Text>
      <IsleButton label={t('common.retry')} onPress={retry} />
    </> : snapshot ?
      <View style={{ gap: 8 }}>
        <Text style={[typography.body, { color: colors.text }]}>{t('usage.executionCounts', {
          requests: snapshot.summary.logicalRequestCount, attempts: snapshot.summary.requestCount, historical: snapshot.summary.legacyAttemptCount,
        })}</Text>
        <Text style={[typography.body, { color: colors.text }]}>{usageKnownCost(snapshot.summary, t)}</Text>
        {!snapshot.requests.requests.length ? <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.emptyTitle')}</Text> : null}
        {snapshot.requests.requests.map(request => <IslePressable key={`${request.reference.kind}:${request.reference.id}`}
          accessibilityRole="button" testID={`provider-recent-request-${request.reference.id}`}
          onPress={() => void leave(() => router.push({
            pathname: '/request/[id]', params: {
              id: encodeURIComponent(request.reference.id), kind: request.reference.kind, returnTo: 'provider', providerId: encodeURIComponent(providerId),
            },
          }))} style={{ minHeight: 44, paddingVertical: 10, gap: 4 }}>
          <Text style={[typography.label, { color: colors.text }]}>{request.requestedModel} · {usageResultLabel(request.status, t)}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{usageDateTime(request.occurredAt, i18n.language)} · {usageKnownCost(request.summary, t)}</Text>
        </IslePressable>)}
      </View> : null}
    <IsleButton testID="provider-open-usage" label={t('usage.viewConnectionUsage')} onPress={() => void leave(() => router.push({
      pathname: '/settings/usage', params: { providerId: encodeURIComponent(providerId), view: 'requests', returnTo: 'settings' },
    }))} />
  </View>
}

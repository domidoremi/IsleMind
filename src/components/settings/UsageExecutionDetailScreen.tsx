import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { BackHandler, Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { router, useFocusEffect, type Href } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { redactSensitiveText } from '@/core'
import type { UsageDetailReference, UsageExecutionDetail, UsageStatisticsService } from '@/modules/diagnostics'
import { Text } from '@/components/ui/AppText'
import { PageFeedbackRegion } from '@/components/ui/PageFeedback'
import { IsleButton, useIsleDialog } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from '@/platform/native/clipboard'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { prepareUsageTimeline, redactedUsageExecutionSummary, usageCostSources, usageKnownCost } from '@/presentation/features/settings/usageExecutionPresentation'
import type { UsageRouteParams } from '@/presentation/features/settings/usageNavigation'
import { usageRouteIdentity, routeValue, parseUsageRoute, encodeUsageRouteSnapshot, usageRouteSnapshot, buildUsageRecordFilter, isUsageCalendarRange } from '@/presentation/features/settings/usageNavigation'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useSettingsLifetime } from './SettingsEditBoundary'
import { UsageExecutionRequestCard } from './UsageExecutionRequestCard'
import {
  getUsageStatisticsInvalidationRevision,
  subscribeUsageStatisticsInvalidation,
} from '@/bootstrap/usageStatisticsInvalidation'

type DetailState = { kind: 'loading' | 'missing' | 'error' }
  | { kind: 'ready'; detail: UsageExecutionDetail; timeline: ReturnType<typeof prepareUsageTimeline> }

export function UsageExecutionDetailScreen({ reference, params, loadDetail }: {
  reference?: UsageDetailReference
  params: UsageRouteParams
  loadDetail: UsageStatisticsService['detail']
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const dialog = useIsleDialog()
  const lifetime = useSettingsLifetime()
  const clipboardWritePending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const summaryCopyPending = Platform.OS === 'web' && clipboardWritePending
  const [loaded, setLoaded] = useState<{ revision: number; state: DetailState }>()
  const usageHistoryRevision = useSyncExternalStore(subscribeUsageStatisticsInvalidation, getUsageStatisticsInvalidationRevision, getUsageStatisticsInvalidationRevision)
  const [reload, setReload] = useState(0)
  const titleRef = useRef<View>(null)
  const returningTo = useRef<{ trigger?: HTMLElement } | undefined>(undefined)

  function openDestination(href: Href, event: GestureResponderEvent) {
    if (getUsageStatisticsInvalidationRevision() !== usageHistoryRevision) return
    if (Platform.OS === 'web') {
      const press = (event?.nativeEvent ?? event) as unknown as Event | undefined
      const keyboard = press?.type === 'keyup' || (press?.type === 'click' && (press as MouseEvent).detail === 0)
      returningTo.current = { trigger: keyboard ? event?.currentTarget as unknown as HTMLElement : undefined }
    }
    router.push(href)
  }

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'web') return
    const pending = returningTo.current
    const frame = requestAnimationFrame(() => {
      if (returningTo.current !== pending) return
      returningTo.current = undefined
      const title = titleRef.current as unknown as HTMLElement | null
      if (!title?.isConnected || title.ownerDocument.activeElement !== title.ownerDocument.body) return
      const trigger = pending?.trigger
      const target = trigger?.isConnected && trigger.ownerDocument === title.ownerDocument ? trigger : title
      target.focus({ preventScroll: true })
      // Browser history may restore a different offset for the retained scroll view.
      if (target !== title) target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    })
    return () => cancelAnimationFrame(frame)
  }, []))

  function retry(event: GestureResponderEvent) {
    // Retrying removes the error controls; keep keyboard focus on the detail page.
    if (Platform.OS === 'web') {
      const trigger = event?.currentTarget as unknown as HTMLElement | undefined
      if (trigger && trigger.ownerDocument?.activeElement === trigger) {
        (titleRef.current as unknown as HTMLElement | null)?.focus({ preventScroll: true })
      }
    }
    setReload(value => value + 1)
  }
  const back = useCallback(() => {
    if (router.canGoBack()) { router.back(); return }
    const conversationId = usageRouteIdentity(params.conversationId)
    const messageId = usageRouteIdentity(params.messageId)
    const providerId = usageRouteIdentity(params.providerId)
    if (routeValue(params.returnTo) === 'chat' && conversationId) {
      router.replace({ pathname: '/chat/[id]', params: {
        id: encodeConversationRouteParam(conversationId), ...(messageId ? { messageId: encodeURIComponent(messageId) } : {}),
      } })
    } else if (routeValue(params.returnTo) === 'provider' && providerId) {
      router.replace({ pathname: '/settings/providers', params: { providerId: encodeURIComponent(providerId), tab: 'usage', returnTo: 'settings' } })
    } else {
      const initial = parseUsageRoute(params)
      const snapshot = usageRouteSnapshot(initial.filters, initial.view, initial.offset, buildUsageRecordFilter(initial.filters))
      router.replace({ pathname: '/settings/usage', params: encodeUsageRouteSnapshot(snapshot) })
    }
  }, [params])
  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => { back(); return true })
    return () => subscription.remove()
  }, [back]))
  useEffect(() => {
    const setState = (state: DetailState) => setLoaded({ revision: usageHistoryRevision, state })
    if (!reference) { setState({ kind: 'missing' }); return }
    const controller = new AbortController()
    const { signal } = controller
    setState({ kind: 'loading' })
    void loadDetail(reference, signal).then(detail => {
      if (signal.aborted) return
      setState(detail ? { kind: 'ready', detail, timeline: prepareUsageTimeline(detail) } : { kind: 'missing' })
    }, () => {
      if (!signal.aborted) setState({ kind: 'error' })
    })
    return () => controller.abort()
  }, [reference?.kind, reference?.id, reload, loadDetail, usageHistoryRevision])
  const state: DetailState = loaded?.revision === usageHistoryRevision ? loaded.state : { kind: 'loading' }
  const title = t(reference?.kind === 'response' ? 'usage.responseDetail' : 'usage.requestDetail')
  const dateTimeOptions = routeValue(params.returnTo) === 'usage' && isUsageCalendarRange(routeValue(params.range))
    ? { timeZone: 'UTC' } : undefined
  const typography = colors.design!.semantic.typography
  return <ThemeDetailFrame kind="usage" title={title} titleRef={titleRef} onBack={back} backLabel={t('common.back')}>
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      {state.kind === 'loading' ? <View style={styles.placeholder}><AppLoadingIndicator color={colors.textSecondary} /><Text style={[typography.body, { color: colors.textSecondary }]}>{t('common.loading')}</Text></View>
        : state.kind !== 'ready' ? <View testID="usage-execution-unavailable" style={styles.placeholder}>
          <AppIcon name="history" color={colors.textSecondary} size={28} />
          <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t(state.kind === 'error' ? 'usage.loadFailed' : 'usage.detailUnavailable')}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.detailMissingHint')}</Text>
          {state.kind === 'error' ? <IsleButton label={t('common.retry')} onPress={retry} /> : null}
          <IsleButton label={t('common.back')} onPress={back} />
        </View> : <View testID="usage-execution-detail" style={styles.content}>
          <PageFeedbackRegion />
          <WorkspaceSurface role="support" testID="usage-execution-summary" style={{ gap: 12 }}>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('usage.knownCost')}</Text>
          <Text style={[typography.headline, { color: colors.text }]}>{usageKnownCost(state.detail.summary, t)}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{usageCostSources(state.detail.summary, t)}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.executionCounts', {
            requests: state.detail.summary.logicalRequestCount, attempts: state.detail.summary.requestCount, historical: state.detail.summary.legacyAttemptCount,
          })}</Text>
          <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.reportedExecutionHint')}</Text>
          {state.timeline.planNames.map(name => <Text key={name} style={[typography.body, { color: colors.text }]}>{t('routing.receipt', { name: redactSensitiveText(name) })}</Text>)}
          {state.detail.truncated ? <Text accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('usage.detailTruncated')}</Text> : null}
          <View style={styles.actions}>
            <IsleButton label={t('usage.copyRedactedSummary')} disabled={summaryCopyPending} busy={summaryCopyPending} onPress={() => {
              const signal = lifetime.current?.signal
              const historyRevision = usageHistoryRevision
              if (!signal || signal.aborted || getUsageStatisticsInvalidationRevision() !== historyRevision || (Platform.OS === 'web' && isWebClipboardWritePending())) return
              void writeClipboardText(redactedUsageExecutionSummary(state.detail, t, i18n.language)).then(ok => {
                if (getUsageStatisticsInvalidationRevision() !== historyRevision) return
                dialog.toast({ title: t(ok ? 'common.copied' : 'chat.clipboardUnavailable'), tone: ok ? 'mint' : 'danger' })
              }).catch(() => {
                if (getUsageStatisticsInvalidationRevision() === historyRevision) dialog.toast({ title: t('chat.clipboardUnavailable'), tone: 'danger' })
              })
            }} />
          </View>
          </WorkspaceSurface>
          {state.timeline.cards.map(({ key, request, attempts }) => <UsageExecutionRequestCard key={key}
            request={request} attempts={attempts} dateTimeOptions={dateTimeOptions} onNavigate={openDestination} />)}
        </View>}
    </ScrollView>
  </ThemeDetailFrame>
}

const styles = StyleSheet.create({
  page: { padding: 16, paddingBottom: 56, alignItems: 'center' },
  content: { width: '100%', maxWidth: 920, minWidth: 0, gap: 16 },
  placeholder: { paddingVertical: 52, width: '100%', maxWidth: 480, alignItems: 'center', gap: 16 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
})

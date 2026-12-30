import { formatReportedTokens, reportedTotalTokens, reportedCacheTokens } from '@/presentation/features/settings/usageTokenPresentation'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Platform, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { ModelEnvironmentNavigation } from '@/presentation/features/settings/ModelEnvironmentNavigation'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from '@/platform/native/clipboard'
import * as Crypto from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { router } from 'expo-router'

import {
  clearUsageStatistics,
  deleteUsagePricingEntry,
  exportUsageStatistics,
  listUsagePricingEntries,
  loadUsageConversationTitles,
  loadUsageStatistics,
  saveUsagePricingEntry,
} from '@/bootstrap/usageStatisticsRuntime'
import {
  getUsageStatisticsInvalidationRevision,
  subscribeUsageStatisticsInvalidation,
} from '@/bootstrap/usageStatisticsInvalidation'
import { describeUserFacingError } from '@/core'
import { useIsleDialog } from '@/components/ui/isle'
import type {
  UsageOperationSource,
  UsagePricingEntry,
  UsageRecord,
  UsageRecordFilter,
  UsageRecordStatus,
  UsageStatisticsSnapshot,
} from '@/modules/diagnostics'
import { USAGE_PRICING_CONFLICT } from '@/modules/diagnostics'
import { resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'
import { useSettingsStore } from '@/store/settingsStore'
import { getProviderSelectableModels } from '@/utils/providerModels'
import { subscribeConversationRecordRemoval } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { buildUsageRecordFilter, DEFAULT_USAGE_FILTERS, encodeUsageRouteSnapshot, isUsageCalendarRange, usageRouteSnapshot } from '@/presentation/features/settings/usageNavigation'
import { usageCostSources, usageKnownCost, usageCount, usageDateTime, usageDuration } from '@/presentation/features/settings/usageExecutionPresentation'

import { resolveChatModelDisplayName } from '../chat/chatIdentityPresentation'
import {
  UsageStatisticsContent,
  type RedactedUsageRequestDetail,
  type UsageBreakdownRow,
  type UsageExportFormat,
  type UsageFilterOption,
  type UsagePricingModelOption,
  type UsagePricingOverride,
  type UsagePricingOverrideDraft,
  type UsageRequestDetailState,
  type UsageRequestRow,
  type UsageStatisticsCopy,
  type UsageStatisticsFilters,
  type UsageStatisticsTab,
  type UsageStatusSlice,
  type UsageTrendSeries,
} from './UsageStatisticsContent'

const DEFAULT_FILTERS = DEFAULT_USAGE_FILTERS
const REQUESTS_PER_PAGE = 100

const STATUS_VALUES: UsageRecordStatus[] = ['success', 'failed', 'cancelled', 'limited', 'partial']
const SOURCE_VALUES: UsageOperationSource[] = ['chat', 'agent', 'tavern', 'tool-continuation', 'memory', 'context', 'knowledge', 'embedding', 'transcription', 'speech', 'media', 'other']
const NANO_DOLLARS_PER_DOLLAR = 1_000_000_000

function anchorUsageWindow(filters: UsageStatisticsFilters, { startAt, endAt } = buildUsageRecordFilter(filters)): UsageStatisticsFilters {
  return filters.startAt === startAt && filters.endAt === endAt ? filters : { ...filters, startAt, endAt }
}

export function UsageStatisticsScreen({ initialFilters = DEFAULT_FILTERS, initialView = 'overview', initialOffset = 0, onNavigationStateChange }: {
  initialFilters?: UsageStatisticsFilters
  initialView?: UsageStatisticsTab
  initialOffset?: number
  onNavigationStateChange?: (snapshot: ReturnType<typeof usageRouteSnapshot>) => void
} = {}) {
  const { t, i18n } = useTranslation()
  const dialog = useIsleDialog()
  const pricingDeleteFeedbackKey = useId()
  const historyClearFeedbackKey = useId()
  const insets = useSafeAreaInsets()
  const providers = useSettingsStore((state) => state.providers)
  const modelDisplayAliases = useSettingsStore((state) => state.settings.modelDisplayAliases)
  const [filters, setFilters] = useState(() => anchorUsageWindow(initialFilters))
  const [activeTab, setActiveTab] = useState<UsageStatisticsTab>(initialView)
  const [offset, setOffset] = useState(initialOffset)
  const runtimeFilter = useMemo(() => buildUsageRecordFilter(filters), [filters])
  const filterKey = JSON.stringify(runtimeFilter)
  const queryKey = JSON.stringify([runtimeFilter, offset])
  const [usageHistoryRevision, setUsageHistoryRevision] = useState(getUsageStatisticsInvalidationRevision)
  const [result, setResult] = useState<{ queryKey: string; filterKey: string; snapshot: UsageStatisticsSnapshot | null; revision: number }>()
  const [loadError, setLoadError] = useState<{ queryKey: string; error: unknown }>()
  const errorMessage = loadError?.queryKey === queryKey
    ? describeUserFacingError(loadError.error, t, { headlineKey: 'usage.loadFailed' }) : undefined
  const currentResult = result?.revision === usageHistoryRevision ? result : undefined
  const screenState = errorMessage !== undefined ? 'error' : currentResult?.queryKey === queryKey ? 'ready' : 'loading'
  const snapshot = currentResult?.queryKey === queryKey ? currentResult.snapshot : null
  const filterSnapshot = currentResult?.filterKey === filterKey ? currentResult.snapshot : null
  const requestTotal = snapshot?.requests.total
  const pastLastRequestPage = requestTotal !== undefined && offset > 0 && offset >= requestTotal
  const showMissingRequestPage = activeTab === 'requests' && pastLastRequestPage && requestTotal > 0
  const previousRequestOffset = pastLastRequestPage
    ? Math.floor(Math.max(0, requestTotal - 1) / REQUESTS_PER_PAGE) * REQUESTS_PER_PAGE
    : Math.max(0, offset - REQUESTS_PER_PAGE)
  const [titleRevision, setTitleRevision] = useState(0)
  const titleGroups = activeTab === 'conversations' ? snapshot?.conversations : undefined
  const conversationTitleScope = useMemo(() => {
    const ids = new Set<string>()
    if (filters.conversation) ids.add(filters.conversation)
    for (const group of titleGroups ?? []) ids.add(group.conversationId)
    return { ids, revision: titleRevision }
  }, [filters.conversation, titleGroups, titleRevision])
  const [conversationTitles, setConversationTitles] = useState<{
    scope: typeof conversationTitleScope
    byId?: ReadonlyMap<string, string>
  }>()
  const [{ state: pricingState, entries: pricingEntries }, setPricing] = useState<{
    state: 'loading' | 'ready' | 'error'
    entries: readonly UsagePricingEntry[]
  }>({ state: 'loading', entries: [] })
  const [refreshing, setRefreshing] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [exportingFormat, setExportingFormat] = useState<UsageExportFormat | null>(null)
  const clipboardWritePending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const exportLock = useRef(false)
  const clearLock = useRef(false)
  const reloadAfterClear = useRef<Promise<void> | undefined>(undefined)
  const [savingPricingOverrideId, setSavingPricingOverrideId] = useState<string | 'new' | null>(null)
  const pendingPricingDeletes = useRef(new Set<string>())
  const [deletingPricingOverrideIds, setDeletingPricingOverrideIds] = useState<ReadonlySet<string>>(() => new Set())
  const [requestDetail, setRequestDetail] = useState<UsageRequestDetailState>(null)
  const loadSequence = useRef(0)
  const pricingLoadSequence = useRef(0)
  const providerById = useMemo(() => new Map(providers.map((provider) => [provider.id, provider] as const)), [providers])
  const initialSignature = JSON.stringify([initialFilters, initialView, initialOffset])
  const appliedInitialSignature = useRef(initialSignature)
  useEffect(() => {
    if (appliedInitialSignature.current === initialSignature) return
    appliedInitialSignature.current = initialSignature
    const next = anchorUsageWindow(initialFilters)
    setFilters(current => JSON.stringify([current.dateRange, current.provider, current.model, current.status, current.requestSource, current.includeEstimates, current.conversation, current.startAt, current.endAt])
      === JSON.stringify([next.dateRange, next.provider, next.model, next.status, next.requestSource, next.includeEstimates, next.conversation, next.startAt, next.endAt]) ? current : next)
    setActiveTab(initialView)
    setOffset(initialOffset)
  }, [initialSignature])
  useEffect(() => () => { loadSequence.current += 1; pricingLoadSequence.current += 1 }, [])

  const refresh = useCallback(async (manual = false) => {
    const historyRevision = getUsageStatisticsInvalidationRevision()
    const sequence = loadSequence.current + 1
    loadSequence.current = sequence
    if (manual || result) setRefreshing(true)
    setLoadError(undefined)
    try {
      const nextSnapshot = await loadUsageStatistics({ filter: runtimeFilter, limit: REQUESTS_PER_PAGE, offset })
      if (loadSequence.current !== sequence || getUsageStatisticsInvalidationRevision() !== historyRevision) return
      setResult({ queryKey, filterKey, snapshot: nextSnapshot, revision: historyRevision })
    } catch (error) {
      if (loadSequence.current !== sequence || getUsageStatisticsInvalidationRevision() !== historyRevision) return
      setLoadError({ queryKey, error })
    } finally {
      if (loadSequence.current === sequence) setRefreshing(false)
    }
  }, [runtimeFilter, offset, queryKey, filterKey, result])

  const refreshPricing = useCallback(async (knownEntries?: readonly UsagePricingEntry[]) => {
    const sequence = ++pricingLoadSequence.current
    if (!knownEntries) setPricing(current => ({ ...current, state: 'loading' }))
    try {
      const entries = knownEntries ?? await listUsagePricingEntries()
      if (pricingLoadSequence.current === sequence) setPricing({ state: 'ready', entries })
    } catch {
      if (pricingLoadSequence.current === sequence) setPricing(current => ({ ...current, state: 'error' }))
    }
  }, [])

  const refreshCurrent = useRef<{ usage: typeof refresh; pricing: typeof refreshPricing } | undefined>(undefined)
  useLayoutEffect(() => {
    // A write can finish after filters change; refresh the latest committed view.
    refreshCurrent.current = { usage: refresh, pricing: refreshPricing }
    return () => { refreshCurrent.current = undefined }
  }, [refresh, refreshPricing])

  useEffect(() => {
    void refresh(false)
  }, [runtimeFilter, offset])

  useLayoutEffect(() => {
    // Each retained page reloads its own query once, including the page that cleared it.
    function invalidate() {
      const revision = getUsageStatisticsInvalidationRevision()
      if (revision === usageHistoryRevision) return
      setUsageHistoryRevision(revision)
      setResult(undefined)
      setRequestDetail(null)
      reloadAfterClear.current = refreshCurrent.current?.usage(true)
    }
    const unsubscribe = subscribeUsageStatisticsInvalidation(invalidate)
    invalidate()
    return unsubscribe
  }, [usageHistoryRevision])

  useEffect(() => { void refreshPricing() }, [refreshPricing])

  useEffect(() => {
    if (!conversationTitleScope.ids.size) return
    let active = true
    const unsubscribe = subscribeConversationRecordRemoval(event => {
      if (event.kind === 'replaced' || conversationTitleScope.ids.has(event.conversationId)) {
        active = false
        setTitleRevision(value => value + 1)
      }
    })
    void loadUsageConversationTitles([...conversationTitleScope.ids]).then(byId => {
      if (active) setConversationTitles({ scope: conversationTitleScope, byId })
    }).catch(() => {
      if (active) setConversationTitles({ scope: conversationTitleScope })
    })
    return () => { active = false; unsubscribe() }
  }, [conversationTitleScope])

  const conversationTitle = useCallback((id: string) => {
    if (conversationTitles?.scope === conversationTitleScope) {
      if (!conversationTitles.byId) return t('usage.unavailable')
      const title = conversationTitles.byId.get(id)
      if (title !== undefined) return title.trim() ? title : t('conversation.untitled')
    } else if (conversationTitleScope.ids.has(id)) {
      return t('common.loading')
    }
    return t('usage.unavailableConversation')
  }, [conversationTitleScope, conversationTitles, t])

  const filterOptions = useMemo(() => {
    const providerOptionsById = new Map(providers.map(provider => [provider.id, resolveProviderDisplayName(provider, t('providerSettings.customProvider'))]))
    for (const group of filterSnapshot?.providers ?? []) {
      if (!providerOptionsById.has(group.key)) providerOptionsById.set(group.key, group.label || group.key)
    }
    if (filters.provider !== undefined && !providerOptionsById.has(filters.provider)) {
      providerOptionsById.set(filters.provider, filters.provider)
    }
    const modelOptionsById = new Map<string, string>()
    for (const provider of providers) {
      if (filters.provider !== undefined && provider.id !== filters.provider) continue
      for (const model of getProviderSelectableModels(provider)) {
        const label = resolveChatModelDisplayName(provider, model, modelDisplayAliases)
        const existing = modelOptionsById.get(model)
        modelOptionsById.set(model, existing === undefined || existing === label
          ? label : resolveChatModelDisplayName(undefined, model, undefined))
      }
    }
    for (const group of filterSnapshot?.models ?? []) {
      if (!modelOptionsById.has(group.key)) modelOptionsById.set(group.key, group.label || group.key)
    }
    if (filters.model !== undefined && !modelOptionsById.has(filters.model)) {
      modelOptionsById.set(filters.model, filters.model)
    }
    return {
      dateRanges: [
        { value: 'today-utc', label: t('usage.todayUtc') },
        { value: 'yesterday-utc', label: t('usage.yesterdayUtc') },
        { value: 'this-month-utc', label: t('usage.thisMonthUtc') },
        { value: 'last-month-utc', label: t('usage.lastMonthUtc') },
        { value: '24h', label: t('usage.last24Hours') },
        { value: '7d', label: t('usage.last7Days') },
        { value: '30d', label: t('usage.last30Days') },
        { value: '90d', label: t('usage.last90Days') },
        { value: 'all', label: t('usage.allTime') },
      ],
      providers: [
        { value: undefined, label: t('usage.allProviders') },
        ...[...providerOptionsById].map(([value, label]) => ({ value, label })),
      ],
      models: [
        { value: undefined, label: t('usage.allModels') },
        ...[...modelOptionsById.entries()].sort((left, right) => left[1].localeCompare(right[1], i18n.language)).map(([value, label]) => ({ value, label })),
      ],
      statuses: [
        { value: 'all', label: t('usage.allStatuses') },
        ...STATUS_VALUES.map((value) => ({ value, label: usageStatusLabel(value, t) })),
      ],
      requestSources: [
        { value: 'all', label: t('usage.allSources') },
        ...SOURCE_VALUES.map((value) => ({ value, label: usageSourceLabel(value, t) })),
      ],
    }
  }, [filters.model, filters.provider, i18n.language, modelDisplayAliases, providers, filterSnapshot?.models, filterSnapshot?.providers, t])

  const requestRows = useMemo<UsageRequestRow[]>(() => (snapshot?.requests?.requests ?? []).map(request => ({
    id: `${request.reference.kind}:${request.reference.id}`,
    timestampLabel: formatTimestamp(request.occurredAt, i18n.language, isUsageCalendarRange(filters.dateRange)),
    providerLabel: request.providerName,
    modelLabel: resolveChatModelDisplayName(providerById.get(request.providerId), request.requestedModel, modelDisplayAliases),
    status: usagePresentationStatus(request.status),
    statusLabel: usageStatusLabel(request.status, t),
    sourceLabel: usageSourceLabel(request.operationSource, t),
    tokensLabel: `${usageCount(request.summary.totalTokens, i18n.language)} ${t('usage.knownTokens')}`,
    inputTokensLabel: `${usageCount(request.summary.inputTokens, i18n.language)} ${t('usage.inputTokens')}`,
    outputTokensLabel: `${usageCount(request.summary.outputTokens, i18n.language)} ${t('usage.outputTokens')}`,
    cacheTokensLabel: `${usageCount(request.summary.cachedInputTokens, i18n.language)} ${t('usage.cacheTokens')}`,
    firstTokenLabel: request.firstVisibleTextMs === undefined ? undefined : `${t('usage.requestToFirstText')}: ${usageDuration(request.firstVisibleTextMs)}`,
    measurementLabel: request.reference.kind === 'attempt' ? t('usage.historicalAttempt') : t('usage.matchingAttempts', { count: request.summary.requestCount }),
    latencyLabel: usageDuration(request.durationMs ?? (request.reference.kind === 'attempt' ? request.summary.averageDurationMs : undefined)),
    estimatedCostLabel: usageKnownCost(request.summary, t),
  })), [filters.dateRange, i18n.language, modelDisplayAliases, providerById, snapshot?.requests, t])

  const conversationRows = useMemo<UsageBreakdownRow[]>(() => activeTab !== 'conversations' ? [] : (snapshot?.conversations ?? []).map(group => ({
    id: group.conversationId,
    label: conversationTitle(group.conversationId),
    secondaryLabel: t('usage.executionCounts', { requests: group.logicalRequestCount, attempts: group.requestCount, historical: group.legacyAttemptCount }),
    countLabel: t('usage.logicalRequests'),
    requestCountLabel: formatInteger(group.logicalRequestCount),
    tokensLabel: usageCount(group.totalTokens, i18n.language),
    estimatedCostLabel: usageKnownCost(group, t),
    share: snapshot?.summary.totalTokens ? Math.min(1, (group.totalTokens ?? 0) / snapshot.summary.totalTokens) : 0,
  })), [activeTab, snapshot?.conversations, snapshot?.summary.totalTokens, conversationTitle, i18n.language, t])

  const providerRows = useMemo(
    () => mapUsageBreakdown(snapshot?.providers ?? [], snapshot?.summary.totalTokens ?? 0, t),
    [snapshot?.providers, snapshot?.summary.totalTokens, t]
  )
  const modelRows = useMemo(
    () => mapUsageBreakdown(snapshot?.models ?? [], snapshot?.summary.totalTokens ?? 0, t),
    [snapshot?.models, snapshot?.summary.totalTokens, t]
  )
  const summary = useMemo(() => ({
    periodLabel: calendarPeriodLabel(filters, i18n.language),
    archiveWindowHint: snapshot?.partialArchiveDay ? t('usage.partialArchiveDay') : undefined,
    requests: formatInteger(snapshot?.summary.logicalRequestCount),
    attempts: snapshot ? formatInteger(snapshot.summary.requestCount) : undefined,
    historicalAttempts: formatInteger(snapshot?.summary.legacyAttemptCount),
    inputTokens: usageCount(snapshot?.summary.inputTokens, i18n.language),
    outputTokens: usageCount(snapshot?.summary.outputTokens, i18n.language),
    totalTokens: usageCount(snapshot?.summary.totalTokens, i18n.language),
    cacheTokens: usageCount(snapshot?.summary.cachedInputTokens, i18n.language),
    reasoningTokens: usageCount(snapshot?.summary.reasoningTokens, i18n.language),
    firstTokenLatency: formatMilliseconds(snapshot?.summary.averageFirstTokenMs),
    cacheHitRate: formatRatioPercent(snapshot?.summary.cacheHitRate),
    successfulRequests: formatInteger(snapshot?.summary.successCount),
    failedRequests: formatInteger(snapshot?.summary.failedCount),
    estimatedRequests: formatInteger(snapshot?.summary.estimatedCount),
    retryCount: formatInteger(snapshot?.summary.retryCount),
    failoverCount: formatInteger(snapshot?.summary.failoverCount),
    estimatedCost: snapshot ? usageKnownCost(snapshot.summary, t) : '—',
    coverageLabel: snapshot ? t('usage.measurementCoverage', {
      tokens: snapshot.summary.tokenSampleCount, first: snapshot.summary.firstTokenSampleCount,
      costs: snapshot.summary.costSampleCount, attempts: snapshot.summary.requestCount,
    }) + ` · ${usageCostSources(snapshot.summary, t)}`
      + (snapshot.summary.archivedAttemptCount ? ` · ${t('usage.archivedMeasurementHint', { count: snapshot.summary.archivedAttemptCount })}` : '')
      + (snapshot.summary.totalsOverflowed ? ` · ${t('usage.totalsOverflowed')}` : '') : undefined,
    averageLatency: formatMilliseconds(snapshot?.summary.averageDurationMs),
    errorRate: snapshot?.requestOutcomes ? formatPercent(snapshot.requestOutcomes.failedCount, snapshot.requestOutcomes.requestCount) : '—',
  }), [filters, snapshot?.summary, snapshot?.partialArchiveDay, snapshot?.requestOutcomes, i18n.language, t])
  const statusDistribution = useMemo<UsageStatusSlice[]>(() => {
    if (!snapshot) return []
    const requestCount = Math.max(0, snapshot.requestOutcomes?.requestCount ?? 0)
    const successCount = Math.max(0, snapshot.requestOutcomes?.successCount ?? 0)
    const failedCount = Math.max(0, snapshot.requestOutcomes?.failedCount ?? 0)
    const otherCount = Math.max(0, requestCount - successCount - failedCount)
    return [
      { id: 'success', label: t('usage.statusSuccess'), value: formatInteger(successCount), ratio: requestCount ? successCount / requestCount : 0, tone: 'success' },
      { id: 'failed', label: t('usage.statusFailed'), value: formatInteger(failedCount), ratio: requestCount ? failedCount / requestCount : 0, tone: 'danger' },
      { id: 'other', label: t('usage.statusOther'), value: formatInteger(otherCount), ratio: requestCount ? otherCount / requestCount : 0, tone: 'neutral' },
    ]
  }, [snapshot?.requestOutcomes, t])
  const trends = useMemo<UsageTrendSeries[]>(() => buildUsageTrends(snapshot, t), [snapshot, t])
  const pricingOverrides = useMemo<UsagePricingOverride[]>(() => pricingEntries
    .filter((entry) => entry.source === 'manual' && entry.providerId)
    .map((entry) => ({
      id: entry.id,
      providerId: entry.providerId!,
      providerLabel: providerLabelFromId(entry.providerId!, providerById, t),
      modelId: entry.modelPattern,
      modelLabel: resolveChatModelDisplayName(providerById.get(entry.providerId!), entry.modelPattern, modelDisplayAliases),
      inputPricePerMillion: formatPricingRate(entry.rates.inputNanodollarsPerMillionTokens),
      outputPricePerMillion: formatPricingRate(entry.rates.outputNanodollarsPerMillionTokens),
      currencyLabel: 'USD',
      sourceRevision: JSON.stringify(entry),
    })), [modelDisplayAliases, pricingEntries, providerById, t])
  const pricingProviderOptions = useMemo<UsageFilterOption[]>(() => providers.map((provider) => ({
    value: provider.id,
    label: resolveProviderDisplayName(provider, t('providerSettings.customProvider')),
  })), [providers, t])
  const pricingModelOptions = useMemo<UsagePricingModelOption[]>(() => providers.flatMap((provider) => getProviderSelectableModels(provider).map((model) => ({
    providerId: provider.id,
    value: model,
    label: resolveChatModelDisplayName(provider, model, modelDisplayAliases),
  }))), [modelDisplayAliases, providers])
  const copy = useMemo<Partial<UsageStatisticsCopy>>(() => ({
    ...buildUsageCopy(t),
    ...(showMissingRequestPage ? {
      emptyTitle: t('usage.requestPageUnavailableTitle'),
      emptyDetail: t('usage.requestPageUnavailableDetail'),
    } : {}),
  }), [t, showMissingRequestPage])

  function openRequestDetail(requestId: string) {
    if (screenState !== 'ready' || usageHistoryRevision !== getUsageStatisticsInvalidationRevision()) return
    const request = snapshot?.requests.requests.find(item => `${item.reference.kind}:${item.reference.id}` === requestId)
    if (!request) return
    const navigation = usageRouteSnapshot(filters, activeTab, offset, runtimeFilter)
    onNavigationStateChange?.(navigation)
    router.push({ pathname: '/request/[id]', params: {
      ...encodeUsageRouteSnapshot(navigation), id: encodeURIComponent(request.reference.id), kind: request.reference.kind, returnTo: 'usage',
    } })
  }

  function updateNavigation(next: UsageStatisticsFilters, view = activeTab, page = offset) {
    const range = next === filters ? runtimeFilter : buildUsageRecordFilter(next)
    const anchored = anchorUsageWindow(next, range)
    setFilters(anchored)
    setActiveTab(view)
    setOffset(page)
    onNavigationStateChange?.(usageRouteSnapshot(anchored, view, page, range))
  }

  function changeFilters(next: UsageStatisticsFilters) {
    updateNavigation(next.dateRange === filters.dateRange ? next : { ...next, startAt: undefined, endAt: undefined }, activeTab, 0)
  }

  async function savePricingOverride(draft: UsagePricingOverrideDraft, expectedRevision?: string) {
    const saveId = draft.id ?? 'new'
    setSavingPricingOverrideId(saveId)
    let conflictingEntries: readonly UsagePricingEntry[] | undefined
    try {
      const inputRate = parsePricingRate(draft.inputPricePerMillion)
      const outputRate = parsePricingRate(draft.outputPricePerMillion)
      if (draft.id) {
        const latest = await listUsagePricingEntries()
        if (JSON.stringify(latest.find(item => item.id === draft.id)) !== expectedRevision) {
          conflictingEntries = latest
          throw new Error(USAGE_PRICING_CONFLICT)
        }
      }
      const provider = providerById.get(draft.providerId)
      const entry: UsagePricingEntry = {
        id: draft.id ?? `manual:${Array.from(Crypto.getRandomBytes(16), value => value.toString(16).padStart(2, '0')).join('')}`,
        providerId: draft.providerId,
        modelPattern: draft.modelId,
        displayName: resolveChatModelDisplayName(provider, draft.modelId, modelDisplayAliases),
        version: `manual-${Date.now()}`,
        effectiveFrom: Date.now(),
        source: 'manual',
        rates: {
          inputNanodollarsPerMillionTokens: inputRate,
          outputNanodollarsPerMillionTokens: outputRate,
          reasoningBilling: 'included-in-output',
        },
      }
      await saveUsagePricingEntry(entry, expectedRevision)
      await refreshCurrent.current?.pricing()
    } catch (error) {
      if (error instanceof Error && error.message === USAGE_PRICING_CONFLICT) {
        await refreshCurrent.current?.pricing(conflictingEntries)
      }
      throw error
    } finally {
      setSavingPricingOverrideId(null)
    }
  }

  async function deletePricingOverride(overrideId: string, expectedRevision?: string) {
    if (pendingPricingDeletes.current.has(overrideId)) return
    pendingPricingDeletes.current.add(overrideId)
    setDeletingPricingOverrideIds(new Set(pendingPricingDeletes.current))
    const replaceKey = JSON.stringify([pricingDeleteFeedbackKey, overrideId])
    try {
      await deleteUsagePricingEntry(overrideId, expectedRevision)
      dialog.toast({ title: t('usage.pricingDeleted'), tone: 'mint', replaceKey, dedupeKey: replaceKey })
      await refreshCurrent.current?.pricing()
    } catch (error) {
      const conflict = error instanceof Error && error.message === USAGE_PRICING_CONFLICT
      if (conflict) await refreshCurrent.current?.pricing()
      dialog.toast({ title: t(conflict ? 'settingsWorkspace.conflict' : 'usage.deletePricingFailed'), tone: conflict ? 'amber' : 'danger', replaceKey, dedupeKey: replaceKey })
    } finally {
      pendingPricingDeletes.current.delete(overrideId)
      setDeletingPricingOverrideIds(new Set(pendingPricingDeletes.current))
    }
  }

  async function exportUsage(format: UsageExportFormat) {
    const historyCleared = () => usageHistoryRevision !== getUsageStatisticsInvalidationRevision()
    if (exportLock.current || historyCleared() || (Platform.OS === 'web' && isWebClipboardWritePending())) return
    const reportCancellation = () => dialog.toast({ title: t('usage.exportCancelledByClear'), tone: 'amber' })
    exportLock.current = true
    setExportingFormat(format)
    try {
      const payload = await exportUsageStatistics(runtimeFilter, format)
      if (historyCleared()) return reportCancellation()
      const directory = FileSystem.cacheDirectory ?? FileSystem.documentDirectory
      const canShare = Platform.OS !== 'web' && directory && await Sharing.isAvailableAsync()
      if (historyCleared()) return reportCancellation()
      if (!canShare) {
        if (Platform.OS === 'web' && isWebClipboardWritePending()) return
        if (await writeClipboardText(payload) !== true) throw new Error(t('chat.clipboardUnavailable'))
        dialog.toast({ title: t('usage.exportCopied'), tone: 'mint' })
        return
      }
      const exportId = Array.from(Crypto.getRandomBytes(16), value => value.toString(16).padStart(2, '0')).join('')
      const uri = `${directory}islemind-usage-${Date.now()}-${exportId}.${format}`
      try {
        await FileSystem.writeAsStringAsync(uri, payload, { encoding: FileSystem.EncodingType.UTF8 })
      } catch (error) {
        try {
          await FileSystem.deleteAsync(uri, { idempotent: true })
        } catch (cleanupError) {
          console.warn('Failed to remove an incomplete usage export.', cleanupError)
        }
        throw error
      }
      if (historyCleared()) {
        await FileSystem.deleteAsync(uri, { idempotent: true })
        return reportCancellation()
      }
      await Sharing.shareAsync(uri, {
        mimeType: format === 'json' ? 'application/json' : 'text/csv',
        dialogTitle: t('usage.exportTitle'),
      })
    } catch (error) {
      dialog.toast({ title: t('usage.exportFailed'), message: describeUserFacingError(error, t), tone: 'danger' })
    } finally {
      exportLock.current = false
      setExportingFormat(null)
    }
  }

  async function clearStatistics() {
    if (clearLock.current || usageHistoryRevision !== getUsageStatisticsInvalidationRevision()) return
    clearLock.current = true
    setClearing(true)
    try {
      try {
        await clearUsageStatistics()
      } catch {
        dialog.toast({ title: t('usage.clearFailed'), tone: 'danger', replaceKey: historyClearFeedbackKey, dedupeKey: historyClearFeedbackKey })
        return
      }
      dialog.toast({ title: t('usage.historyCleared'), tone: 'mint', replaceKey: historyClearFeedbackKey, dedupeKey: historyClearFeedbackKey })
      await reloadAfterClear.current
    } finally {
      clearLock.current = false
      setClearing(false)
    }
  }

  const conversationId = filters.conversation
  return (
    <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" contentContainerStyle={{ alignItems: 'center', paddingHorizontal: 12, paddingTop: 12, paddingBottom: Math.max(insets.bottom, 18) + 28 }}>
      <View style={{ width: '100%', maxWidth: 1180, gap: 16 }}>
        <ModelEnvironmentNavigation current="usage" />
        <UsageStatisticsContent
          summary={summary}
          statusDistribution={statusDistribution}
          trends={trends}
          filters={filters}
          filterOptions={filterOptions}
          onFiltersChange={changeFilters}
          onResetFilters={() => updateNavigation(DEFAULT_FILTERS, activeTab, 0)}
          activeTab={activeTab}
          onTabChange={view => updateNavigation(filters, view)}
          requests={requestRows}
          providers={providerRows}
          models={modelRows}
          conversations={conversationRows}
          conversationLabel={conversationId ? conversationTitle(conversationId) : undefined}
          onConversationPress={id => updateNavigation({ ...filters, conversation: id }, 'requests', 0)}
          onConversationContext={conversationId ? () => router.push({
            pathname: '/settings/context', params: { conversationId: encodeURIComponent(conversationId), returnTo: 'settings' },
          }) : undefined}
          hasMore={snapshot?.requests.hasMore}
          onLoadMore={() => updateNavigation(filters, activeTab, offset + REQUESTS_PER_PAGE)}
          onPreviousPage={offset > 0 ? () => updateNavigation(filters, activeTab, previousRequestOffset) : undefined}
          pageLabel={requestTotal !== undefined && offset < requestTotal
            ? t('usage.pageRange', { start: offset + 1, end: Math.min(offset + REQUESTS_PER_PAGE, requestTotal), total: requestTotal })
            : undefined}
          requestDetail={requestDetail}
          onRequestPress={openRequestDetail}
          onCloseRequestDetail={() => setRequestDetail(null)}
          pricingOverrides={pricingOverrides}
          pricingState={pricingState}
          onRetryPricing={() => void refreshPricing()}
          pricingProviderOptions={pricingProviderOptions}
          pricingModelOptions={pricingModelOptions}
          onSavePricingOverride={savePricingOverride}
          onDeletePricingOverride={(id, expectedRevision) => void deletePricingOverride(id, expectedRevision)}
          savingPricingOverrideId={savingPricingOverrideId}
          deletingPricingOverrideIds={deletingPricingOverrideIds}
          onExport={(format) => void exportUsage(format)}
          exportingFormat={exportingFormat}
          exportDisabled={Platform.OS === 'web' && clipboardWritePending}
          onClear={() => void clearStatistics()}
          historyRevision={usageHistoryRevision}
          clearing={clearing}
          onRefresh={() => {
            setTitleRevision(value => value + 1)
            updateNavigation({ ...filters, startAt: undefined, endAt: undefined }, activeTab, 0)
            void refreshPricing()
          }}
          refreshing={refreshing}
          state={screenState}
          errorMessage={errorMessage}
          onRetry={() => void refresh(true)}
          copy={copy}
        />
      </View>
    </ScrollView>
  )
}

function mapUsageBreakdown(groups: UsageStatisticsSnapshot['providers'], totalTokens: number, t: ReturnType<typeof useTranslation>['t']): UsageBreakdownRow[] {
  return groups.map((group) => ({
    id: group.key,
    label: group.label,
    countLabel: t('usage.attempts'),
    requestCountLabel: formatInteger(group.requestCount),
    tokensLabel: usageCount(group.totalTokens),
    successRateLabel: `${Math.round((group.successCount / Math.max(1, group.requestCount)) * 100)}%`,
    averageLatencyLabel: group.averageDurationMs === undefined ? undefined : formatMilliseconds(group.averageDurationMs),
    cacheHitRateLabel: formatRatioPercent(group.cacheHitRate),
    estimatedCostLabel: usageKnownCost(group, t),
    share: totalTokens > 0 ? Math.min(1, (group.totalTokens ?? 0) / totalTokens) : 0,
  }))
}

function buildUsageTrends(snapshot: UsageStatisticsSnapshot | null, t: ReturnType<typeof useTranslation>['t']): UsageTrendSeries[] {
  if (!snapshot?.trends.length) return []
  const points = snapshot.trends.slice(-14)
  return [
    {
      id: 'requests',
      label: t('usage.logicalRequests'),
      value: formatInteger(snapshot.summary.logicalRequestCount),
      points: points.map((point) => point.logicalRequestCount),
    },
    {
      id: 'tokens',
      label: t('usage.totalTokens'),
      value: snapshot.summary.totalTokens === undefined ? '—' : formatCompactNumber(snapshot.summary.totalTokens),
      points: points.map((point) => point.totalTokens),
    },
    {
      id: 'cache',
      label: t('usage.cacheTokens'),
      value: snapshot.summary.cachedInputTokens === undefined ? '—' : formatCompactNumber(snapshot.summary.cachedInputTokens),
      points: points.map((point) => point.cachedInputTokens),
    },
    {
      id: 'reasoning',
      label: t('usage.reasoningTokens'),
      value: snapshot.summary.reasoningTokens === undefined ? '—' : formatCompactNumber(snapshot.summary.reasoningTokens),
      points: points.map((point) => point.reasoningTokens),
    },
  ]
}

function buildUsageCopy(t: ReturnType<typeof useTranslation>['t']): Partial<UsageStatisticsCopy> {
  return {
    summary: t('usage.summary'),
    requests: t('usage.logicalRequests'),
    inputTokens: t('usage.inputTokens'),
    outputTokens: t('usage.outputTokens'),
    estimatedCost: t('usage.knownCost'),
    averageLatency: t('usage.averageLatency'),
    errorRate: t('usage.errorRate'),
    totalTokens: t('usage.totalTokens'),
    cacheTokens: t('usage.cacheTokens'),
    reasoningTokens: t('usage.reasoningTokens'),
    firstTokenLatency: t('usage.averageAttemptFirstText'),
    cacheHitRate: t('usage.cacheHitRate'),
    successfulRequests: t('usage.statusSuccessAttempts'),
    failedRequests: t('usage.statusFailedAttempts'),
    estimatedRequests: t('usage.estimatedRequests'),
    retries: t('usage.retries'),
    failovers: t('usage.failovers'),
    estimatesExcluded: t('usage.estimatesExcluded'),
    trends: t('usage.trends'),
    filters: t('usage.filters'),
    dateRange: t('usage.dateRange'),
    provider: t('usage.provider'),
    model: t('usage.model'),
    status: t('usage.status'),
    requestSource: t('usage.requestSource'),
    includeEstimates: t('usage.includeEstimates'),
    resetFilters: t('usage.resetFilters'),
    requestsTab: t('usage.requestLog'),
    providersTab: t('usage.providerStatistics'),
    modelsTab: t('usage.modelStatistics'),
    usageList: t('usage.title'),
    loading: t('usage.loading'),
    emptyTitle: t('usage.emptyTitle'),
    emptyDetail: t('usage.emptyDetail'),
    retry: t('common.retry'),
    refresh: t('common.refresh'),
    refreshing: t('usage.refreshing'),
    exportCsv: 'CSV',
    exportJson: 'JSON',
    exporting: t('usage.exporting'),
    clear: t('common.clear'),
    clearTitle: t('usage.clearTitle'),
    clearDetail: t('usage.clearDetail'),
    cancel: t('common.cancel'),
    confirmClear: t('usage.confirmClear'),
    clearing: t('usage.clearing'),
    close: t('dialog.close'),
    redacted: t('usage.redacted'),
    requestDetail: t('usage.requestDetail'),
    detailUnavailable: t('usage.detailUnavailable'),
    pricing: t('usage.pricing'),
    addOverride: t('usage.addOverride'),
    editOverride: t('usage.editOverride'),
    deleteOverride: t('usage.deleteOverride'),
    noOverrides: t('usage.noOverrides'),
    inputPrice: t('usage.inputPrice'),
    outputPrice: t('usage.outputPrice'),
    saveOverride: t('common.save'),
    saving: t('common.saving'),
    selectProvider: t('usage.selectProvider'),
    selectModel: t('usage.selectModel'),
    perMillionTokens: t('usage.perMillionTokens'),
    optionsFor: (label) => t('usage.optionsFor', { label }),
    rowAccessibility: (row) => [row.timestampLabel, row.providerLabel, row.modelLabel, row.statusLabel, row.tokensLabel, row.inputTokensLabel, row.outputTokensLabel, row.cacheTokensLabel, row.latencyLabel, row.firstTokenLabel].filter(Boolean).join('. '),
  }
}

function usagePresentationStatus(status: UsageRecordStatus): UsageRequestRow['status'] {
  if (status === 'success') return 'succeeded'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'other'
}

function usageStatusLabel(status: UsageRecordStatus, t: ReturnType<typeof useTranslation>['t']): string {
  if (status === 'success') return t('usage.statusSuccess')
  if (status === 'failed') return t('usage.statusFailed')
  if (status === 'cancelled') return t('usage.statusCancelled')
  if (status === 'limited') return t('usage.statusLimited')
  return t('usage.statusPartial')
}

function usageSourceLabel(source: UsageOperationSource, t: ReturnType<typeof useTranslation>['t']): string {
  if (source === 'chat') return t('usage.sourceChat')
  if (source === 'agent') return t('usage.sourceAgent')
  if (source === 'tavern') return t('usage.sourceTavern')
  if (source === 'tool-continuation') return t('usage.sourceTool')
  if (source === 'memory') return t('settings.memory')
  if (source === 'context') return t('settings.context')
  if (source === 'knowledge') return t('settings.knowledge')
  if (source === 'embedding') return t('usage.sourceEmbedding')
  if (source === 'transcription') return t('usage.sourceTranscription')
  if (source === 'speech') return t('usage.sourceSpeech')
  if (source === 'media') return t('usage.sourceMedia')
  return t('usage.sourceOther')
}

function measurementSourceLabel(record: UsageRecord, t: ReturnType<typeof useTranslation>['t']): string {
  if (record.measurementSource === 'provider') return t('usage.providerReported')
  if (record.measurementSource === 'estimated') return t('usage.localEstimate')
  return t('usage.unavailable')
}

function providerLabel(record: UsageRecord, providerById: Map<string, ReturnType<typeof useSettingsStore.getState>['providers'][number]>, t: ReturnType<typeof useTranslation>['t']): string {
  return providerLabelFromId(record.providerId, providerById, t, record.providerName)
}

function providerLabelFromId(id: string, providerById: Map<string, ReturnType<typeof useSettingsStore.getState>['providers'][number]>, t: ReturnType<typeof useTranslation>['t'], fallback?: string): string {
  const provider = providerById.get(id)
  return provider ? resolveProviderDisplayName(provider, t('providerSettings.customProvider')) : fallback || id
}

function usageRecordTokenLabel(record: UsageRecord, t: ReturnType<typeof useTranslation>['t']): string {
  const total = reportedTotalTokens(record.tokens)
  const source = measurementSourceLabel(record, t)
  return `${formatReportedTokens(total)} · ${source}`
}


function parsePricingRate(value: string): number {
  const parsed = Number(value.trim())
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Invalid pricing rate')
  const nanodollars = Math.round(parsed * NANO_DOLLARS_PER_DOLLAR)
  if (!Number.isSafeInteger(nanodollars)) throw new Error('Pricing rate is too large')
  return nanodollars
}

function formatPricingRate(value: number): string {
  return String(Math.round((value / NANO_DOLLARS_PER_DOLLAR) * 1_000_000) / 1_000_000)
}

function formatUsageCost(value: number | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  const dollars = value / NANO_DOLLARS_PER_DOLLAR
  return dollars > 0 && dollars < 0.01 ? `$${dollars.toFixed(4)}` : `$${dollars.toFixed(2)}`
}

function formatMilliseconds(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '-'
  if (value < 1000) return `${Math.round(value)} ms`
  if (value < 60_000) return `${Math.round(value / 100) / 10} s`
  const seconds = Math.round(value / 1000)
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function formatInteger(value: number | undefined): string {
  return value === undefined ? '—' : Math.max(0, Math.round(value)).toLocaleString()
}

function formatCompactNumber(value: number): string {
  const normalized = Math.max(0, value)
  if (normalized >= 1_000_000) return `${Math.round(normalized / 100_000) / 10}M`
  if (normalized >= 10_000) return `${Math.round(normalized / 1_000)}K`
  if (normalized >= 1_000) return `${Math.round(normalized / 100) / 10}K`
  return String(Math.round(normalized))
}

function formatPercent(part: number, total: number): string {
  if (total <= 0) return '0%'
  return `${Math.round((part / total) * 1000) / 10}%`
}

function formatRatioPercent(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '-'
  return `${Math.round(Math.min(1, value) * 1000) / 10}%`
}

function calendarPeriodLabel({ dateRange, startAt, endAt }: UsageStatisticsFilters, language: string) {
  if (!isUsageCalendarRange(dateRange) || startAt === undefined || endAt === undefined) return undefined
  const date: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }
  if (dateRange === 'yesterday-utc') return usageDateTime(startAt, language, date)
  // A completed month's exclusive cutoff belongs to the next month.
  const end = dateRange === 'last-month-utc' ? usageDateTime(endAt - 1, language, date)
    : usageDateTime(endAt, language, { ...date, hour: '2-digit', minute: '2-digit' })
  return dateRange === 'today-utc' ? end : `${new Date(startAt).toLocaleString(language, date)} – ${end}`
}

function formatTimestamp(value: number, language: string, utc: boolean): string {
  const timeZone = utc ? 'UTC' : undefined
  try {
    return usageDateTime(value, language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone })
  } catch {
    return usageDateTime(value, undefined, { timeZone })
  }
}

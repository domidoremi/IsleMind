import { act, render } from '@testing-library/react-native'
import { router } from 'expo-router'
import { Platform } from 'react-native'
import { USAGE_LINK_ID_MAX_LENGTH } from '@/core'
import type { AIProvider } from '@/types/providerContracts'
import type { UsagePricingEntry, UsageRecordPageRequest, UsageRequestSummary, UsageStatisticsSnapshot } from '@/modules/diagnostics'
import { summarizeUsageRecords } from '@/modules/diagnostics/application/usageSummary'
import { DEFAULT_USAGE_FILTERS, parseUsageRoute } from '@/presentation/features/settings/usageNavigation'
import type { UsageStatisticsContentProps } from './UsageStatisticsContent'
import { UsageStatisticsScreen } from './UsageStatisticsScreen'

let mockContent: UsageStatisticsContentProps
let mockEntries: UsagePricingEntry[]
const mockSave = jest.fn()
const mockPricingRandomBytes = jest.fn()
const mockDeletePricing = jest.fn()
const mockClear = jest.fn()
const mockExport = jest.fn()
const mockClipboardWrite = jest.fn()
const mockToast = jest.fn()
const mockFileWrite = jest.fn()
const mockFileDelete = jest.fn()
const mockSharingAvailable = jest.fn()
const mockShare = jest.fn()
const mockLoadTitles = jest.fn<Promise<ReadonlyMap<string, string>>, [string[]]>()
const mockLoadStatistics = jest.fn<Promise<UsageStatisticsSnapshot | null>, [UsageRecordPageRequest]>()
const mockListPricingEntries = jest.fn<Promise<UsagePricingEntry[]>, []>()
let mockDirectory: string | undefined
let mockSnapshot: UsageStatisticsSnapshot | null
const mockProviders: AIProvider[] = []
jest.mock('expo-router', () => ({ router: { push: jest.fn(), dismissTo: jest.fn() }, useNavigationContainerRef: () => ({ getRootState: () => undefined }) }))
jest.mock('expo-crypto', () => ({ getRandomBytes: (length: number) => mockPricingRandomBytes(length) }))
jest.mock('./UsageStatisticsContent', () => ({ USAGE_PRICING_CONFLICT: 'usage_pricing_conflict', UsageStatisticsContent: (props: UsageStatisticsContentProps) => { mockContent = props; return null } }))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({
  listUsagePricingEntries: () => mockListPricingEntries(),
  loadUsageStatistics: (request: UsageRecordPageRequest) => mockLoadStatistics(request),
  loadUsageConversationTitles: (ids: string[]) => mockLoadTitles(ids),
  saveUsagePricingEntry: (entry: UsagePricingEntry, expectedRevision?: string) => mockSave(entry, expectedRevision),
  deleteUsagePricingEntry: (id: string) => mockDeletePricing(id),
  clearUsageStatistics: () => mockClear(),
  exportUsageStatistics: (...args: unknown[]) => mockExport(...args),
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ providers: mockProviders, settings: {} }) }))
jest.mock('@/presentation/features/settings/ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ toast: mockToast }) }))
jest.mock('expo-clipboard', () => ({ setStringAsync: (text: string) => mockClipboardWrite(text) }))
jest.mock('expo-file-system/legacy', () => ({
  get cacheDirectory() { return mockDirectory },
  EncodingType: { UTF8: 'utf8' },
  writeAsStringAsync: (...args: unknown[]) => mockFileWrite(...args),
  deleteAsync: (...args: unknown[]) => mockFileDelete(...args),
}))
jest.mock('expo-sharing', () => ({
  isAvailableAsync: () => mockSharingAvailable(),
  shareAsync: (...args: unknown[]) => mockShare(...args),
}))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
beforeEach(() => {
  jest.clearAllMocks()
  mockProviders.length = 0
  mockPricingRandomBytes.mockReset()
    .mockReturnValueOnce(new Uint8Array(16).fill(1))
    .mockReturnValueOnce(new Uint8Array(16).fill(2))
  mockSave.mockResolvedValue(undefined)
  mockDeletePricing.mockResolvedValue(undefined)
  mockClear.mockResolvedValue(undefined)
  mockExport.mockResolvedValue('usage fixture')
  mockClipboardWrite.mockResolvedValue(true)
  mockFileWrite.mockResolvedValue(undefined)
  mockFileDelete.mockReset().mockResolvedValue(undefined)
  mockSharingAvailable.mockResolvedValue(false)
  mockShare.mockResolvedValue(undefined)
  mockDirectory = undefined
  mockSnapshot = null
  mockLoadTitles.mockReset().mockResolvedValue(new Map())
  mockLoadStatistics.mockReset().mockImplementation(async () => mockSnapshot)
  mockEntries = [{ id: 'price', providerId: 'p', modelPattern: 'm', displayName: 'Model', version: 'v1', effectiveFrom: 1, source: 'manual', rates: { inputNanodollarsPerMillionTokens: 1e9, outputNanodollarsPerMillionTokens: 2e9, reasoningBilling: 'included-in-output' } }]
  mockListPricingEntries.mockReset().mockImplementation(async () => mockEntries)
})
const draft = { id: 'price', providerId: 'p', modelId: 'm', inputPricePerMillion: '3', outputPricePerMillion: '4' }

function pricingProvider(id: string, model: string): AIProvider {
  return { id, name: 'Pricing connection', type: 'openai-compatible', apiKey: '',
    baseUrl: 'https://pricing-fixture.invalid/v1', enabled: false, models: [model], manualModels: [model] }
}

function usageSnapshot(ids: string[]): UsageStatisticsSnapshot {
  const summary = summarizeUsageRecords([])
  return { summary, records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 },
    trends: [], providers: [], models: [], conversations: ids.map(conversationId => ({ ...summary, conversationId, lastOccurredAt: 1 })) }
}

it('offers historical connection and model filters from the whole result instead of the current page', async () => {
  const endAt = 1_700_000_000_000
  const initial = parseUsageRoute({ range: 'all', endAt: String(endAt), view: 'requests', offset: '200' })
  const empty = usageSnapshot([])
  mockSnapshot = {
    ...empty,
    providers: [{ ...empty.summary, key: 'retired-connection', label: 'Recorded connection' }],
    models: [{ ...empty.summary, key: 'all', label: 'all' }, { ...empty.summary, key: 'retired/test-model', label: 'retired/test-model' }],
  }
  const navigate = jest.fn()
  await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} initialOffset={initial.offset} onNavigationStateChange={navigate} />)
  expect(mockContent.filterOptions.providers).toContainEqual({ value: 'retired-connection', label: 'Recorded connection' })
  expect(mockContent.filterOptions.models).toEqual(expect.arrayContaining([
    { value: undefined, label: 'usage.allModels' },
    { value: 'all', label: 'all' },
    { value: 'retired/test-model', label: 'retired/test-model' },
  ]))
  expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter: { endAt, includeEstimated: false }, limit: 100, offset: 200 })

  await act(() => mockContent.onFiltersChange({ ...mockContent.filters, provider: 'retired-connection', model: 'all' }))
  expect(mockLoadStatistics).toHaveBeenLastCalledWith({
    filter: { endAt, providerIds: ['retired-connection'], models: ['all'], includeEstimated: false }, limit: 100, offset: 0,
  })
  expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ modelId: 'all', offset: undefined, view: 'requests' }))

  const request: UsageRequestSummary = {
    reference: { kind: 'request', id: 'request-101' }, occurredAt: endAt - 1000, completedAt: endAt - 500,
    originalProviderId: 'retired-connection', originalModel: 'all', providerId: 'retired-connection', providerName: 'Recorded connection',
    requestedModel: 'all', status: 'success', operationSource: 'chat', attemptCount: 1, retryCount: 0, failoverCount: 0, summary: empty.summary,
  }
  mockSnapshot = { ...mockSnapshot, requests: { requests: [request], hasMore: false, total: 101 } }
  await act(() => mockContent.onLoadMore?.())
  await act(() => mockContent.onRequestPress('request:request-101'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/request/[id]', params: expect.objectContaining({
    id: 'request-101', kind: 'request', returnTo: 'usage', view: 'requests', endAt: String(endAt),
    providerId: 'retired-connection', modelId: 'all', offset: '100',
  }) })
})

it('keeps selected historical values visible when the current scope has no results', async () => {
  const { filters } = parseUsageRoute({ providerId: 'retired-connection', modelId: 'all' })
  mockSnapshot = usageSnapshot([])
  await render(<UsageStatisticsScreen initialFilters={filters} />)
  expect(mockContent.filterOptions.providers).toContainEqual({ value: 'retired-connection', label: 'retired-connection' })
  expect(mockContent.filterOptions.models).toContainEqual({ value: 'all', label: 'all' })
})

it.each(['connection', 'page'] as const)('does not open a stale request while switching %s', async change => {
  const endAt = 1_700_000_000_000
  const initial = parseUsageRoute({ range: 'all', providerId: 'provider-a', view: 'requests', endAt: String(endAt) })
  const buildPage = (id: string, providerId: string): UsageStatisticsSnapshot => {
    const empty = usageSnapshot([])
    const request: UsageRequestSummary = {
      reference: { kind: 'request', id }, occurredAt: endAt - 1000, completedAt: endAt - 500,
      originalProviderId: providerId, originalModel: 'model', providerId, providerName: 'Same connection name',
      requestedModel: 'model', status: 'success', operationSource: 'chat', attemptCount: 1,
      retryCount: 0, failoverCount: 0, summary: empty.summary,
    }
    return { ...empty, requests: { requests: [request], total: 101, hasMore: id === 'old' } }
  }
  let finish!: (value: UsageStatisticsSnapshot) => void
  const pending = new Promise<UsageStatisticsSnapshot>(resolve => { finish = resolve })
  mockLoadStatistics.mockResolvedValueOnce(buildPage('old', 'provider-a')).mockReturnValueOnce(pending)
  await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} />)
  expect(mockContent.requests.map(request => request.id)).toEqual(['request:old'])

  const providerId = change === 'connection' ? 'provider-b' : 'provider-a'
  const offset = change === 'page' ? 100 : 0
  await act(() => change === 'page' ? mockContent.onLoadMore?.() : mockContent.onFiltersChange({ ...mockContent.filters, provider: providerId }))
  expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter: { providerIds: [providerId], endAt, includeEstimated: false }, limit: 100, offset })
  await act(() => mockContent.onRequestPress('request:old'))
  expect(router.push).not.toHaveBeenCalled()
  expect(mockContent.requests).toEqual([])
  expect(mockContent.state).toBe('loading')

  await act(() => finish(buildPage('current', providerId)))
  expect(mockContent.requests.map(request => request.id)).toEqual(['request:current'])
  await act(() => mockContent.onRequestPress('request:current'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/request/[id]', params: expect.objectContaining({
    providerId, offset: offset ? String(offset) : undefined, endAt: String(endAt), id: 'current', returnTo: 'usage',
  }) })
})

it('looks up saved conversation groups only on their tab and retains untitled and deleted labels', async () => {
  mockSnapshot = usageSnapshot(['older', 'untitled', 'deleted'])
  mockLoadTitles.mockResolvedValue(new Map([['older', 'Saved older chat'], ['untitled', '  ']]))
  await render(<UsageStatisticsScreen />)
  expect(mockLoadTitles).not.toHaveBeenCalled()
  await act(() => mockContent.onTabChange?.('conversations'))
  expect(mockLoadTitles).toHaveBeenCalledWith(['older', 'untitled', 'deleted'])
  expect(mockContent.conversations?.map(row => row.label)).toEqual(['Saved older chat', 'conversation.untitled', 'usage.unavailableConversation'])
})

it('loads an exact filter title even with no matches and ignores a stale response', async () => {
  mockSnapshot = usageSnapshot([])
  let finish!: (value: ReadonlyMap<string, string>) => void
  mockLoadTitles.mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue(new Map([['new-filter', 'Newer chat']]))
  const view = await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, conversation: 'old-filter' }} initialView="requests" />)
  expect(mockLoadTitles).toHaveBeenCalledWith(['old-filter'])
  await view.rerender(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, conversation: 'new-filter' }} initialView="requests" />)
  expect(mockLoadTitles).toHaveBeenLastCalledWith(['new-filter'])
  expect(mockContent.conversationLabel).toBe('Newer chat')
  await act(() => finish(new Map([['old-filter', 'Stale chat']])))
  expect(mockContent.conversationLabel).toBe('Newer chat')
})

it('keeps statistics usable when a title read fails and retries on refresh', async () => {
  mockSnapshot = usageSnapshot(['older'])
  mockLoadTitles.mockRejectedValueOnce(new Error('disk busy')).mockResolvedValueOnce(new Map([['older', 'Older chat']]))
  await render(<UsageStatisticsScreen initialView="conversations" />)
  expect(mockContent.state).toBe('ready')
  expect(mockContent.conversations?.[0].label).toBe('usage.unavailable')
  // The real reader returns a new snapshot for each refresh.
  mockSnapshot = usageSnapshot(['older'])
  await act(() => mockContent.onRefresh?.())
  expect(mockContent.conversations?.[0].label).toBe('Older chat')
})

it('keeps the first time window across tabs and pages until refresh', async () => {
  const initialEnd = 1_700_000_000_000
  const period = 30 * 24 * 60 * 60 * 1000
  const filter = { startAt: initialEnd - period, endAt: initialEnd, includeEstimated: false }
  const clock = jest.spyOn(Date, 'now').mockReturnValue(initialEnd)
  const navigate = jest.fn()
  mockSnapshot = { ...usageSnapshot([]), requests: { requests: [], hasMore: true, total: 201 } }
  try {
    await render(<UsageStatisticsScreen onNavigationStateChange={navigate} />)
    expect(mockLoadStatistics).toHaveBeenCalledWith({ filter, limit: 100, offset: 0 })

    clock.mockReturnValue(initialEnd + 1000)
    await act(() => mockContent.onTabChange?.('requests'))
    expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({
      view: 'requests', startAt: String(filter.startAt), endAt: String(filter.endAt), offset: undefined,
    }))
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)

    clock.mockReturnValue(initialEnd + 2000)
    await act(() => mockContent.onLoadMore?.())
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter, limit: 100, offset: 100 })
    expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ endAt: String(filter.endAt), offset: '100' }))

    await act(() => mockContent.onRefresh?.())
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ limit: 100, offset: 0, filter: {
      startAt: filter.startAt + 2000, endAt: filter.endAt + 2000, includeEstimated: false,
    } })
  } finally {
    clock.mockRestore()
  }
})

it.each([0, 100])('refreshes the selected period from the first page when the current offset is %i', async offset => {
  const initialEnd = 1_700_000_000_000
  const refreshEnd = initialEnd + 3000
  const period = 30 * 24 * 60 * 60 * 1000
  const initial = parseUsageRoute({ providerId: 'provider-b', status: 'success', view: 'requests',
    ...(offset ? { offset: String(offset), startAt: String(initialEnd - period), endAt: String(initialEnd) } : {}),
  })
  const snapshot = usageSnapshot([])
  const request: UsageRequestSummary = {
    reference: { kind: 'request', id: 'fallback-request' }, occurredAt: initialEnd + 1000, completedAt: initialEnd + 2000,
    originalProviderId: 'provider-a', originalModel: 'gpt-4o', providerId: 'provider-b', providerName: 'Backup connection',
    requestedModel: 'gpt-4o', status: 'success', operationSource: 'chat', attemptCount: 2, retryCount: 0, failoverCount: 1,
    summary: { ...snapshot.summary, totalTokens: 18 },
  }
  mockLoadStatistics.mockImplementation(async ({ filter, offset: queryOffset }) => {
    const visible = queryOffset === 0 && filter?.endAt !== undefined && request.occurredAt < filter.endAt
    return { ...snapshot, requests: { requests: visible ? [request] : [], total: visible ? 1 : 0, hasMore: false } }
  })
  const clock = jest.spyOn(Date, 'now').mockReturnValue(initialEnd)
  const navigate = jest.fn()
  try {
    await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} initialOffset={initial.offset} onNavigationStateChange={navigate} />)
    expect(mockContent.requests).toEqual([])

    clock.mockReturnValue(refreshEnd)
    await act(() => mockContent.onRefresh?.())
    expect(mockContent.requests).toEqual([expect.objectContaining({
      id: 'request:fallback-request', providerLabel: 'Backup connection', tokensLabel: '18 usage.knownTokens',
    })])
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ limit: 100, offset: 0, filter: {
      startAt: refreshEnd - period, endAt: refreshEnd, providerIds: ['provider-b'], statuses: ['success'], includeEstimated: false,
    } })
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ startAt: String(refreshEnd - period), endAt: String(refreshEnd),
      providerId: 'provider-b', status: 'success', view: 'requests', offset: undefined,
    }))
  } finally {
    clock.mockRestore()
  }
})

it('keeps the restored time window and page when a page read fails and is retried', async () => {
  const endAt = 1_700_000_000_000
  const initial = parseUsageRoute({ range: 'all', endAt: String(endAt), view: 'requests', offset: '200' })
  const snapshot = { ...usageSnapshot([]), requestOutcomes: {
    requestCount: 0, successCount: 0, failedCount: 0, cancelledCount: 0, limitedCount: 0, partialCount: 0,
  } }
  mockLoadStatistics.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('storage unavailable')).mockResolvedValueOnce(snapshot)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(endAt + 1000)
  const navigate = jest.fn()
  try {
    await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} initialOffset={initial.offset} onNavigationStateChange={navigate} />)
    const filter = { endAt, includeEstimated: false }
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter, limit: 100, offset: 200 })

    await act(() => mockContent.onPreviousPage?.())
    expect(mockContent.state).toBe('error')
    expect(mockContent.summary).toMatchObject({ requests: '—', retryCount: '—', errorRate: '—' })
    expect(mockContent.summary.attempts).toBeUndefined()
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter, limit: 100, offset: 100 })
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ startAt: undefined, endAt: String(endAt), offset: '100' }))

    clock.mockReturnValue(endAt + 2000)
    await act(() => mockContent.onRetry?.())
    expect(mockContent.state).toBe('ready')
    expect(mockContent.summary).toMatchObject({ requests: '0', attempts: '0', retryCount: '0', errorRate: '0%' })
    expect(mockLoadStatistics).toHaveBeenNthCalledWith(3, { filter, limit: 100, offset: 100 })
    expect(navigate).toHaveBeenCalledTimes(1)
  } finally {
    clock.mockRestore()
  }
})

it('continues to show usable statistics while custom prices load, fail, and retry on their own', async () => {
  const snapshot = usageSnapshot([])
  mockSnapshot = { ...snapshot, summary: { ...snapshot.summary, logicalRequestCount: 3 } }
  let rejectPricing!: (error: Error) => void
  mockListPricingEntries.mockReturnValueOnce(new Promise((_, reject) => { rejectPricing = reject }))
  await render(<UsageStatisticsScreen />)
  expect(mockContent.state).toBe('ready')
  expect(mockContent.summary.requests).toBe('3')
  expect(mockContent.pricingState).toBe('loading')

  await act(() => rejectPricing(new Error('prices unavailable')))
  expect(mockContent.state).toBe('ready')
  expect(mockContent.summary.requests).toBe('3')
  expect(mockContent.pricingState).toBe('error')

  await act(() => mockContent.onRetryPricing?.())
  expect(mockContent.pricingState).toBe('ready')
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
  expect(mockListPricingEntries).toHaveBeenCalledTimes(2)
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
})

it('keeps readable prices and retries only statistics when the usage query fails', async () => {
  mockSnapshot = usageSnapshot([])
  mockLoadStatistics.mockRejectedValueOnce(new Error('usage unavailable'))
  await render(<UsageStatisticsScreen />)
  expect(mockContent.state).toBe('error')
  expect(mockContent.pricingState).toBe('ready')
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])

  await act(() => mockContent.onRetry?.())
  expect(mockContent.state).toBe('ready')
  expect(mockLoadStatistics).toHaveBeenCalledTimes(2)
  expect(mockListPricingEntries).toHaveBeenCalledTimes(1)
})

it('refreshes only prices when a pricing deletion completes after a filter change', async () => {
  const endAt = 1_700_000_000_000
  const { filters } = parseUsageRoute({ range: 'all', endAt: String(endAt), providerId: 'provider-a' })
  const snapshot = usageSnapshot([])
  mockLoadStatistics.mockImplementation(async ({ filter }) => ({
    ...snapshot, summary: { ...snapshot.summary, logicalRequestCount: filter?.providerIds?.[0] === 'provider-b' ? 2 : 1 },
  }))
  let finishDeletion!: () => void
  mockDeletePricing.mockReturnValueOnce(new Promise<void>(resolve => { finishDeletion = resolve }))
  await render(<UsageStatisticsScreen initialFilters={filters} />)
  expect(mockContent.summary.requests).toBe('1')

  await act(() => mockContent.onDeletePricingOverride('price'))
  expect(mockDeletePricing).toHaveBeenCalledWith('price')
  await act(() => mockContent.onFiltersChange({ ...mockContent.filters, provider: 'provider-b' }))
  expect(mockContent.summary.requests).toBe('2')
  expect(mockListPricingEntries).toHaveBeenCalledTimes(1)

  mockEntries = []
  await act(() => finishDeletion())
  expect(mockContent.pricingOverrides).toEqual([])
  expect(mockListPricingEntries).toHaveBeenCalledTimes(2)
  expect(mockLoadStatistics).toHaveBeenCalledTimes(2)
  expect(mockLoadStatistics).toHaveBeenLastCalledWith({
    filter: { endAt, providerIds: ['provider-b'], includeEstimated: false }, limit: 100, offset: 0,
  })
  expect(mockContent.summary.requests).toBe('2')
})

it('keeps a manual price override visible when deletion fails and allows retrying', async () => {
  mockDeletePricing.mockRejectedValueOnce(new Error('storage unavailable'))
  await render(<UsageStatisticsScreen />)

  await act(async () => { mockContent.onDeletePricingOverride('price') })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.deletePricingFailed', tone: 'danger' }))
  expect(mockContent.pricingOverrides.map(override => override.id)).toEqual(['price'])
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)

  mockDeletePricing.mockImplementationOnce(async () => { mockEntries = [] })
  await act(async () => { mockContent.onDeletePricingOverride('price') })
  expect(mockDeletePricing).toHaveBeenCalledTimes(2)
  expect(mockContent.pricingOverrides).toEqual([])
})

it('reports a failed history clear and leaves the records visible until a retry succeeds', async () => {
  const snapshot = usageSnapshot([])
  mockSnapshot = { ...snapshot, summary: { ...snapshot.summary, logicalRequestCount: 3 } }
  let rejectClear!: (error: Error) => void
  mockClear.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectClear = reject }))
  await render(<UsageStatisticsScreen />)

  await act(() => mockContent.onClear())
  expect(mockContent.clearing).toBe(true)
  await act(async () => { rejectClear(new Error('storage unavailable')) })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.clearFailed', tone: 'danger' }))
  expect(mockContent.clearing).toBe(false)
  expect(mockContent.summary.requests).toBe('3')
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)

  mockClear.mockImplementationOnce(async () => { mockSnapshot = snapshot })
  await act(async () => { mockContent.onClear() })
  expect(mockClear).toHaveBeenCalledTimes(2)
  expect(mockContent.clearing).toBe(false)
  expect(mockContent.summary.requests).toBe('0')
})

it('drops cleared history before reloading and keeps it hidden if reloading fails', async () => {
  const empty = usageSnapshot([])
  mockSnapshot = {
    ...empty,
    summary: { ...empty.summary, logicalRequestCount: 3 },
    providers: [{ ...empty.summary, key: 'old-connection', label: 'Old connection' }],
  }
  await render(<UsageStatisticsScreen />)
  expect(mockContent.summary.requests).toBe('3')
  expect(mockContent.filterOptions.providers).toContainEqual({ value: 'old-connection', label: 'Old connection' })

  let rejectReload!: (error: Error) => void
  mockLoadStatistics.mockReturnValueOnce(new Promise((_, reject) => { rejectReload = reject }))
  mockClear.mockImplementationOnce(async () => { mockSnapshot = empty })
  await act(() => { mockContent.onClear() })
  expect(mockClear).toHaveBeenCalledTimes(1)
  expect(mockContent.state).toBe('loading')
  expect(mockContent.summary.requests).toBe('—')
  expect(mockContent.filterOptions.providers).not.toContainEqual({ value: 'old-connection', label: 'Old connection' })

  await act(() => { rejectReload(new Error('storage reload unavailable')) })
  expect(mockContent.state).toBe('error')
  expect(mockContent.clearing).toBe(false)
  expect(mockContent.summary.requests).toBe('—')
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
  expect(mockToast).not.toHaveBeenCalled()
  await act(async () => { mockContent.onRetry?.() })
  expect(mockContent.state).toBe('ready')
  expect(mockContent.summary.requests).toBe('0')
  expect(mockClear).toHaveBeenCalledTimes(1)
})

it.each(['success', 'false', 'reject'] as const)('reports only a verified usage clipboard export: %s', async outcome => {
  if (outcome === 'reject') mockClipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'))
  else mockClipboardWrite.mockResolvedValueOnce(outcome === 'success')
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('json') })
  expect(mockClipboardWrite).toHaveBeenCalledWith('usage fixture')
  expect(mockContent.exportingFormat).toBeNull()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
    title: outcome === 'success' ? 'usage.exportCopied' : 'usage.exportFailed',
    tone: outcome === 'success' ? 'mint' : 'danger',
  }))
  if (outcome !== 'success') expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'mint' }))
})

it('owns asynchronous export failures and releases its controls for a retry', async () => {
  mockExport.mockRejectedValueOnce(new Error('storage unavailable'))
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('csv') })
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportFailed', tone: 'danger' }))
  expect(mockContent.exportingFormat).toBeNull()
  await act(async () => { mockContent.onExport('csv') })
  expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
  expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportCopied' }))
})

it('locks repeated export requests before React renders the disabled controls', async () => {
  let finish!: (text: string) => void
  mockExport.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve }))
  await render(<UsageStatisticsScreen />)
  await act(() => { mockContent.onExport('json'); mockContent.onExport('csv') })
  expect(mockExport).toHaveBeenCalledTimes(1)
  expect(mockContent.exportingFormat).toBe('json')
  await act(async () => { finish('pending usage fixture') })
  expect(mockClipboardWrite).toHaveBeenCalledWith('pending usage fixture')
  expect(mockContent.exportingFormat).toBeNull()
})

it('copies on native when sharing is unavailable without depending on a writable file', async () => {
  mockDirectory = 'file:///owned-cache/'
  mockFileWrite.mockRejectedValue(new Error('disk full'))
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('csv') })
  expect(mockClipboardWrite).toHaveBeenCalledWith('usage fixture')
  expect(mockFileWrite).not.toHaveBeenCalled()
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockFileDelete).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportCopied', tone: 'mint' }))
})

it('does not create a file or report success when native clipboard fallback is denied', async () => {
  mockDirectory = 'file:///owned-cache/'
  mockClipboardWrite.mockResolvedValueOnce(false)
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('json') })
  expect(mockFileWrite).not.toHaveBeenCalled()
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockFileDelete).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportFailed', tone: 'danger' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'mint' }))
})

it('keeps the web usage export on the clipboard even when native sharing and a directory are present', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValue(true)
  try {
    await render(<UsageStatisticsScreen />)
    await act(async () => { mockContent.onExport('json') })
    expect(mockClipboardWrite).toHaveBeenCalledWith('usage fixture')
    expect(mockSharingAvailable).not.toHaveBeenCalled()
    expect(mockPricingRandomBytes).not.toHaveBeenCalled()
    expect(mockFileWrite).not.toHaveBeenCalled()
    expect(mockFileDelete).not.toHaveBeenCalled()
    expect(mockShare).not.toHaveBeenCalled()
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportCopied', tone: 'mint' }))
  } finally {
    platform.restore()
  }
})

it('shares the written usage file when native sharing is available', async () => {
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValueOnce(true)
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('csv') })
  expect(mockFileWrite).toHaveBeenCalledWith(expect.stringMatching(/^file:\/\/\/owned-cache\/islemind-usage-\d+-[a-f0-9]{32}\.csv$/), 'usage fixture', { encoding: 'utf8' })
  expect(mockShare).toHaveBeenCalledWith(mockFileWrite.mock.calls[0][0], { mimeType: 'text/csv', dialogTitle: 'usage.exportTitle' })
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'mint' }))
  expect(mockFileDelete).not.toHaveBeenCalled()
})

it('preserves both native usage exports made at the same timestamp', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const files = new Map<string, string>()
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValue(true)
  mockExport.mockResolvedValueOnce('original usage').mockResolvedValueOnce('new usage')
  mockFileWrite.mockImplementation(async (uri: string, text: string) => { files.set(uri, text) })
  try {
    await render(<UsageStatisticsScreen />)
    await act(async () => { mockContent.onExport('json') })
    const firstUri = mockFileWrite.mock.calls[0][0]
    await act(async () => { mockContent.onExport('json') })
    const secondUri = mockFileWrite.mock.calls[1][0]
    expect(secondUri).not.toBe(firstUri)
    expect(files.get(firstUri)).toBe('original usage')
    expect(files.get(secondUri)).toBe('new usage')
    expect(mockShare).toHaveBeenNthCalledWith(1, firstUri, expect.any(Object))
    expect(mockShare).toHaveBeenNthCalledWith(2, secondUri, expect.any(Object))
    expect(mockFileDelete).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

it('removes only its incomplete usage write, reports failure and permits a retry', async () => {
  const previousUri = 'file:///owned-cache/islemind-usage-previous.json'
  const files = new Map([[previousUri, 'previous export']])
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValue(true)
  mockFileWrite.mockImplementation(async (uri: string) => {
    files.set(uri, 'partial write')
    throw new Error('disk full')
  })
  mockFileDelete.mockImplementation(async (uri: string) => { files.delete(uri) })
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('json') })
  const failedUri = mockFileWrite.mock.calls[0][0]
  expect(files).toEqual(new Map([[previousUri, 'previous export']]))
  expect(mockFileDelete).toHaveBeenCalledTimes(1)
  expect(mockFileDelete).toHaveBeenCalledWith(failedUri, { idempotent: true })
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportFailed', tone: 'danger' }))
  expect(mockContent.exportingFormat).toBeNull()

  mockFileWrite.mockImplementation(async (uri: string, text: string) => { files.set(uri, text) })
  await act(async () => { mockContent.onExport('json') })
  const retryUri = mockFileWrite.mock.calls[1][0]
  expect(retryUri).not.toBe(failedUri)
  expect(files.get(retryUri)).toBe('usage fixture')
  expect(files.get(previousUri)).toBe('previous export')
  expect(mockShare).toHaveBeenCalledTimes(1)
  expect(mockContent.exportingFormat).toBeNull()
})

it.each(['resolved', 'rejected'] as const)('retains the usage share source while pending and after sharing is %s', async outcome => {
  let resolveShare!: () => void
  let rejectShare!: (error: Error) => void
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValue(true)
  mockShare.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    resolveShare = resolve
    rejectShare = reject
  }))
  await render(<UsageStatisticsScreen />)
  await act(async () => { mockContent.onExport('json') })
  expect(mockShare).toHaveBeenCalledTimes(1)
  expect(mockContent.exportingFormat).toBe('json')
  expect(mockFileDelete).not.toHaveBeenCalled()
  await act(async () => {
    if (outcome === 'resolved') resolveShare()
    else rejectShare(new Error('share sheet error'))
  })
  expect(mockFileDelete).not.toHaveBeenCalled()
  expect(mockContent.exportingFormat).toBeNull()
  if (outcome === 'rejected') expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportFailed', tone: 'danger' }))
  else expect(mockToast).not.toHaveBeenCalled()
})

it('preserves the usage write error and reports when its incomplete file cannot be removed', async () => {
  const writeError = new Error('disk full')
  const cleanupError = new Error('file is locked')
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValue(true)
  mockFileWrite.mockRejectedValueOnce(writeError)
  mockFileDelete.mockRejectedValueOnce(cleanupError)
  try {
    await render(<UsageStatisticsScreen />)
    await act(async () => { mockContent.onExport('json') })
    expect(warn).toHaveBeenCalledWith('Failed to remove an incomplete usage export.', cleanupError)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportFailed', message: expect.stringContaining(writeError.message), tone: 'danger' }))
    expect(mockShare).not.toHaveBeenCalled()
    expect(mockContent.exportingFormat).toBeNull()
  } finally {
    warn.mockRestore()
  }
})

it('checks authoritative pricing again before saving, retains newer entries and rejects deleted or changed baselines', async () => {
  await render(<UsageStatisticsScreen />)
  const baseline = mockContent.pricingOverrides[0].sourceRevision
  mockEntries = [{ ...mockEntries[0], version: 'v2' }]
  await act(async () => { await expect(mockContent.onSavePricingOverride(draft, baseline)).rejects.toThrow('usage_pricing_conflict') })
  expect(mockSave).not.toHaveBeenCalled()
  expect(mockContent.pricingOverrides[0].sourceRevision).toBe(JSON.stringify(mockEntries[0]))
  mockEntries = []
  await act(async () => { await expect(mockContent.onSavePricingOverride(draft, baseline)).rejects.toThrow('usage_pricing_conflict') })
  expect(mockSave).not.toHaveBeenCalled()
  expect(mockContent.pricingOverrides).toEqual([])
})

it('keeps new pricing record IDs within the persistence limit without shortening the connection or model', async () => {
  const providerId = 'p'.repeat(200)
  const modelId = 'm'.repeat(200)
  mockProviders.push(pricingProvider(providerId, modelId))
  await render(<UsageStatisticsScreen />)
  expect(mockContent.pricingProviderOptions).toContainEqual(expect.objectContaining({ value: providerId }))
  expect(mockContent.pricingModelOptions).toContainEqual(expect.objectContaining({ providerId, value: modelId }))

  await act(async () => { await mockContent.onSavePricingOverride({
    providerId, modelId, inputPricePerMillion: '3', outputPricePerMillion: '4',
  }) })

  expect(mockSave).toHaveBeenCalledTimes(1)
  const entry = mockSave.mock.calls[0][0] as UsagePricingEntry
  expect(entry.id.length).toBeLessThanOrEqual(USAGE_LINK_ID_MAX_LENGTH)
  expect(entry).toMatchObject({ providerId, modelPattern: modelId })
})

it('retains independent new pricing records for ambiguous connection and model names saved in the same millisecond', async () => {
  mockEntries = []
  mockSave.mockImplementation(async (entry: UsagePricingEntry) => {
    const index = mockEntries.findIndex(current => current.id === entry.id)
    if (index >= 0) mockEntries[index] = entry
    else mockEntries.push(entry)
  })
  const now = jest.spyOn(Date, 'now').mockReturnValue(1_796_600_000_000)
  try {
    const identities = [['a:b', 'c'], ['a', 'b:c']] as const
    mockProviders.push(...identities.map(([providerId, modelId]) => pricingProvider(providerId, modelId)))
    await render(<UsageStatisticsScreen />)
    for (const [providerId, modelId] of identities) {
      expect(mockContent.pricingModelOptions).toContainEqual(expect.objectContaining({ providerId, value: modelId }))
      await act(async () => { await mockContent.onSavePricingOverride({
        providerId, modelId, inputPricePerMillion: '3', outputPricePerMillion: '4',
      }) })
    }

    expect(mockEntries).toHaveLength(2)
    expect(mockEntries).toEqual(expect.arrayContaining([
      expect.objectContaining({ providerId: 'a:b', modelPattern: 'c' }),
      expect.objectContaining({ providerId: 'a', modelPattern: 'b:c' }),
    ]))
    expect(mockContent.pricingOverrides).toHaveLength(2)
  } finally {
    now.mockRestore()
  }
})

it('retains existing rate validation and waits for durable persistence before completing the save', async () => {
  await render(<UsageStatisticsScreen />)
  const baseline = mockContent.pricingOverrides[0].sourceRevision
  for (const inputPricePerMillion of ['-1', 'NaN', '1e100']) {
    await act(async () => { await expect(mockContent.onSavePricingOverride({ ...draft, inputPricePerMillion }, baseline)).rejects.toThrow() })
  }
  expect(mockSave).not.toHaveBeenCalled()
  let finish!: () => void
  mockSave.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  let completed = false
  let pending!: Promise<void>
  await act(async () => { pending = Promise.resolve(mockContent.onSavePricingOverride(draft, baseline)).then(() => { completed = true }) })
  expect(mockContent.savingPricingOverrideId).toBe('price')
  expect(completed).toBe(false)
  expect(mockSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'price', rates: expect.objectContaining({ inputNanodollarsPerMillionTokens: 3e9, outputNanodollarsPerMillionTokens: 4e9 }) }), baseline)
  expect(mockPricingRandomBytes).not.toHaveBeenCalled()
  await act(async () => { finish(); await pending })
  expect(completed).toBe(true)
  expect(mockContent.savingPricingOverrideId).toBeNull()
})

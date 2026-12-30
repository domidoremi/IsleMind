import { act, render, waitFor } from '@testing-library/react-native'
import { router } from 'expo-router'
import { Platform } from 'react-native'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import { USAGE_LINK_ID_MAX_LENGTH } from '@/core'
import type { AIProvider } from '@/types/providerContracts'
import type { SettingsModelDisplayAlias } from '@/types/settingsContracts'
import type { UsagePricingEntry, UsageRecordPageRequest, UsageRequestSummary, UsageStatisticsSnapshot } from '@/modules/diagnostics'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import type { Conversation } from '@/types/chatContracts'
import { summarizeUsageRecords } from '@/modules/diagnostics/application/usageSummary'
import { bindConversationStorePersistence, deleteConversationRecord, releaseConversationStorePersistence, replaceConversationRecords } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { DEFAULT_USAGE_FILTERS, parseUsageRoute } from '@/presentation/features/settings/usageNavigation'
import { PageFeedbackBoundary, PageFeedbackIndicator, PageFeedbackRegion } from '@/components/ui/PageFeedback'
import { IsleDialogContext } from '@/components/ui/isle/isleDialogContext'
import type { IsleDialogApi } from '@/components/ui/isle/isleDialogTypes'
import type { UsageStatisticsContentProps } from './UsageStatisticsContent'
import { UsageStatisticsScreen } from './UsageStatisticsScreen'
import { notifyUsageStatisticsInvalidated } from '@/bootstrap/usageStatisticsInvalidation'

let mockContent: UsageStatisticsContentProps
const mockContents = new Map<string | undefined, UsageStatisticsContentProps>()
let mockEntries: UsagePricingEntry[]
let mockLanguage = 'en'
let mockTranslate = (key: string) => key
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
const mockModelDisplayAliases: SettingsModelDisplayAlias[] = []
jest.mock('expo-router', () => ({ router: { push: jest.fn(), dismissTo: jest.fn() }, useNavigationContainerRef: () => ({ getRootState: () => undefined }) }))
jest.mock('expo-crypto', () => ({ getRandomBytes: (length: number) => mockPricingRandomBytes(length) }))
jest.mock('./UsageStatisticsContent', () => ({ USAGE_PRICING_CONFLICT: 'usage_pricing_conflict', UsageStatisticsContent: (props: UsageStatisticsContentProps) => { mockContent = props; mockContents.set(props.filters.provider, props); return null } }))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({
  listUsagePricingEntries: () => mockListPricingEntries(),
  loadUsageStatistics: (request: UsageRecordPageRequest) => mockLoadStatistics(request),
  loadUsageConversationTitles: (ids: string[]) => mockLoadTitles(ids),
  saveUsagePricingEntry: (entry: UsagePricingEntry, expectedRevision?: string) => mockSave(entry, expectedRevision),
  deleteUsagePricingEntry: (id: string, expectedRevision?: string) => mockDeletePricing(id, expectedRevision),
  clearUsageStatistics: () => mockClear().then(() => require('@/bootstrap/usageStatisticsInvalidation').notifyUsageStatisticsInvalidated()),
  exportUsageStatistics: (...args: unknown[]) => mockExport(...args),
}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: any) => select({ providers: mockProviders, settings: { modelDisplayAliases: mockModelDisplayAliases } }) }))
jest.mock('@/presentation/features/settings/ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => {
  const context = require('react').useContext(require('@/components/ui/isle/isleDialogContext').IsleDialogContext)
  return context ?? { toast: mockToast }
} }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', mode: 'light' }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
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
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: mockLanguage } }) }))
beforeEach(() => {
  jest.clearAllMocks()
  mockContents.clear()
  mockLanguage = 'en'
  mockTranslate = (key: string) => key
  mockProviders.length = 0
  mockModelDisplayAliases.length = 0
  mockPricingRandomBytes.mockReset()
    .mockReturnValueOnce(new Uint8Array(16).fill(1))
    .mockReturnValueOnce(new Uint8Array(16).fill(2))
  mockSave.mockResolvedValue(undefined)
  mockDeletePricing.mockResolvedValue(undefined)
  mockClear.mockResolvedValue(undefined)
  mockExport.mockReset().mockResolvedValue('usage fixture')
  mockClipboardWrite.mockReset().mockResolvedValue(true)
  mockFileWrite.mockResolvedValue(undefined)
  mockFileDelete.mockReset().mockResolvedValue(undefined)
  mockSharingAvailable.mockResolvedValue(false)
  mockShare.mockResolvedValue(undefined)
  mockDirectory = undefined
  mockSnapshot = null
  mockLoadTitles.mockReset().mockResolvedValue(new Map())
  mockLoadStatistics.mockReset().mockImplementation(async () => mockSnapshot)
  mockEntries = [{ id: 'price', providerId: 'p', modelPattern: 'm', displayName: 'Model', version: 'v1', effectiveFrom: 1, source: 'manual', rates: { inputNanodollarsPerMillionTokens: 1e9, outputNanodollarsPerMillionTokens: 2e9, reasoningBilling: 'included-in-output' } }]
  mockListPricingEntries.mockReset().mockImplementation(async () => [...mockEntries])
})
const draft = { id: 'price', providerId: 'p', modelId: 'm', inputPricePerMillion: '3', outputPricePerMillion: '4' }

const pageDialog: IsleDialogApi = {
  toast: mockToast, notice: jest.fn(), confirm: jest.fn().mockResolvedValue(false),
  banner: jest.fn().mockReturnValue('banner'), dismissBanner: jest.fn(),
  hasPendingDialogs: jest.fn().mockReturnValue(false), subscribeDialogs: jest.fn().mockReturnValue(() => undefined),
}
function usageFeedbackPage(scopeKey = 'settings-usage') {
  return <IsleDialogContext.Provider value={pageDialog}><PageFeedbackBoundary scopeKey={scopeKey}>
    <PageFeedbackIndicator /><PageFeedbackRegion /><UsageStatisticsScreen />
  </PageFeedbackBoundary></IsleDialogContext.Provider>
}

function pricingProvider(id: string, model: string): AIProvider {
  return { id, name: 'Pricing connection', type: 'openai-compatible', apiKey: '',
    baseUrl: 'https://pricing-fixture.invalid/v1', enabled: false, models: [model], manualModels: [model] }
}

function usageSnapshot(ids: string[]): UsageStatisticsSnapshot {
  const summary = summarizeUsageRecords([])
  return { summary, records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 },
    trends: [], providers: [], models: [], conversations: ids.map(conversationId => ({ ...summary, conversationId, lastOccurredAt: 1 })) }
}

function usageRequestPage(id: string, providerId: string, endAt: number, hasMore = false): UsageStatisticsSnapshot {
  const empty = usageSnapshot([])
  const request: UsageRequestSummary = {
    reference: { kind: 'request', id }, occurredAt: endAt - 1000, completedAt: endAt - 500,
    originalProviderId: providerId, originalModel: 'model', providerId, providerName: 'Same connection name',
    requestedModel: 'model', status: 'success', operationSource: 'chat', attemptCount: 1,
    retryCount: 0, failoverCount: 0, summary: empty.summary,
  }
  return { ...empty, requests: { requests: [request], total: 101, hasMore } }
}

it.each([
  { duration: 119_500, expected: '2m 0s' },
  { duration: 179_999, expected: '3m 0s' },
  { duration: 119_499, expected: '1m 59s' },
  { duration: 60_000, expected: '1m 0s' },
])('formats $duration ms consistently across usage summary and breakdowns as $expected', async ({ duration, expected }) => {
  const empty = usageSnapshot([])
  const summary = { ...empty.summary, averageDurationMs: duration, averageFirstTokenMs: duration }
  mockSnapshot = { ...empty, summary, providers: [{ ...summary, key: 'p', label: 'Recorded connection' }],
    models: [{ ...summary, key: 'm', label: 'Recorded model' }] }
  const before = JSON.stringify(mockSnapshot)
  const view = await render(<UsageStatisticsScreen />)
  try {
    expect(mockContent.state).toBe('ready')
    expect(mockContent.summary.averageLatency).toBe(expected)
    expect(mockContent.summary.firstTokenLatency).toBe(expected)
    expect(mockContent.providers[0]).toMatchObject({ id: 'p', averageLatencyLabel: expected })
    expect(mockContent.models[0]).toMatchObject({ id: 'm', averageLatencyLabel: expected })
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(mockSnapshot)).toBe(before)
    for (const mutation of [mockSave, mockDeletePricing, mockClear, mockExport]) expect(mutation).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each([0, 8_640_000_000_000_000, 8_640_000_000_000_001])('shows a usable request date for stored timestamp %s without changing its identity or metadata', async time => {
  const empty = usageSnapshot([])
  const request: UsageRequestSummary = { reference: { kind: 'request', id: 'dated-request' }, occurredAt: time, completedAt: time,
    originalProviderId: 'p', originalModel: 'm', providerId: 'p', providerName: 'Recorded connection', requestedModel: 'm',
    status: 'success', operationSource: 'chat', attemptCount: 1, retryCount: 0, failoverCount: 0, summary: empty.summary }
  mockSnapshot = { ...empty, requests: { requests: [request], total: 1, hasMore: false } }
  const before = JSON.stringify(mockSnapshot)
  const initialFilters = { ...DEFAULT_USAGE_FILTERS, dateRange: 'all' as const, endAt: Number.MAX_SAFE_INTEGER }
  const expected = time > 8_640_000_000_000_000 ? '—'
    : new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(time))
  const view = await render(<UsageStatisticsScreen initialFilters={initialFilters} initialView="requests" />)
  try {
    expect(mockContent.state).toBe('ready')
    expect(mockContent.requests[0]).toMatchObject({ id: 'request:dated-request', timestampLabel: expected, providerLabel: 'Recorded connection' })
    await act(() => mockContent.onRequestPress('request:dated-request'))
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/request/[id]', params: expect.objectContaining({ id: 'dated-request', kind: 'request' }) })
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(mockSnapshot)).toBe(before)
    for (const mutation of [mockSave, mockDeletePricing, mockClear, mockExport]) expect(mutation).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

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

it.each(['loading', 'error'] as const)('does not offer historical filters from a previous connection scope while the current query is %s', async state => {
  mockProviders.push(pricingProvider('current-connection', 'current-model'))
  const empty = usageSnapshot([])
  const previous = { ...empty,
    providers: [{ ...empty.summary, key: 'retired-connection', label: 'Recorded connection' }],
    models: [{ ...empty.summary, key: 'retired-model', label: 'Recorded model' }],
  }
  const current = { ...empty, models: [{ ...empty.summary, key: 'current-historical-model', label: 'Current recorded model' }] }
  let finish!: (value: UsageStatisticsSnapshot) => void
  let fail!: (error: Error) => void
  mockLoadStatistics.mockResolvedValueOnce(previous)
    .mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    .mockResolvedValueOnce(current)
  await render(<UsageStatisticsScreen />)
  expect(mockContent.filterOptions.models).toContainEqual({ value: 'retired-model', label: 'Recorded model' })
  expect(mockContent.filterOptions.providers).toContainEqual({ value: 'retired-connection', label: 'Recorded connection' })

  await act(() => mockContent.onFiltersChange({ ...mockContent.filters, provider: 'current-connection' }))
  if (state === 'error') await act(() => fail(new Error('current query unavailable')))
  expect(mockContent.state).toBe(state)
  expect({
    models: mockContent.filterOptions.models.map(option => option.value),
    providers: mockContent.filterOptions.providers.map(option => option.value),
  }).toEqual({ models: [undefined, 'current-model'], providers: [undefined, 'current-connection'] })

  if (state === 'loading') await act(() => finish(current))
  else await act(() => mockContent.onRetry?.())
  expect(mockContent.state).toBe('ready')
  expect(mockContent.filterOptions.models).toContainEqual({ value: 'current-historical-model', label: 'Current recorded model' })
  expect(mockContent.filterOptions.models.some(option => option.value === 'retired-model')).toBe(false)
  expect(mockLoadStatistics.mock.calls.at(-1)?.[0].filter?.providerIds).toEqual(['current-connection'])
})

it('retains historical filter options while another page in the same filter scope loads and fails', async () => {
  const empty = usageSnapshot([])
  const snapshot = { ...empty,
    requests: { requests: [], hasMore: true, total: 101 },
    providers: [{ ...empty.summary, key: 'retired-connection', label: 'Recorded connection' }],
    models: [{ ...empty.summary, key: 'retired-model', label: 'Recorded model' }],
  }
  let fail!: (error: Error) => void
  mockLoadStatistics.mockResolvedValueOnce(snapshot).mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  await render(<UsageStatisticsScreen />)
  await act(() => mockContent.onLoadMore?.())
  expect(mockContent.state).toBe('loading')
  expect(mockLoadStatistics.mock.calls.at(-1)?.[0].offset).toBe(100)
  const expectedModels = mockContent.filterOptions.models
  const expectedProviders = mockContent.filterOptions.providers
  expect(expectedModels).toContainEqual({ value: 'retired-model', label: 'Recorded model' })
  expect(expectedProviders).toContainEqual({ value: 'retired-connection', label: 'Recorded connection' })
  await act(() => fail(new Error('next page unavailable')))
  expect(mockContent.state).toBe('error')
  expect(mockContent.filterOptions.models).toEqual(expectedModels)
  expect(mockContent.filterOptions.providers).toEqual(expectedProviders)
})

it('separates all connections from a restored connection named all and preserves its detail return filter', async () => {
  mockProviders.push({ ...pricingProvider('all', 'model'), name: 'Restored connection' })
  const initial = parseUsageRoute({ range: 'all', providerId: 'all', view: 'requests', endAt: '1700000000000' })
  const empty = usageSnapshot([])
  mockSnapshot = { ...empty, requests: { requests: [{
    reference: { kind: 'request', id: 'exact-connection-request' }, occurredAt: 1, completedAt: 2,
    originalProviderId: 'all', originalModel: 'model', providerId: 'all', providerName: 'Restored connection',
    requestedModel: 'model', status: 'success', operationSource: 'chat',
    attemptCount: 1, retryCount: 0, failoverCount: 0, summary: empty.summary,
  }], hasMore: false, total: 1 } }
  await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} />)

  expect(mockContent.filterOptions.providers).toEqual([
    { value: undefined, label: 'usage.allProviders' }, { value: 'all', label: 'Restored connection' },
  ])
  expect(mockLoadStatistics).toHaveBeenLastCalledWith(expect.objectContaining({
    filter: { endAt: 1_700_000_000_000, providerIds: ['all'], includeEstimated: false },
  }))
  await act(() => mockContent.onRequestPress('request:exact-connection-request'))
  expect(router.push).toHaveBeenLastCalledWith({ pathname: '/request/[id]', params: expect.objectContaining({ providerId: 'all' }) })

  await act(() => mockContent.onFiltersChange({ ...mockContent.filters, provider: undefined }))
  expect(mockLoadStatistics.mock.calls.at(-1)?.[0].filter?.providerIds).toBeUndefined()
})

it('uses the selected connection model display name when switching usage filters', async () => {
  mockProviders.push(pricingProvider('a', 'gpt-4o'), pricingProvider('b', 'gpt-4o'))
  mockModelDisplayAliases.push(
    { providerId: 'a', modelId: 'gpt-4o', displayName: 'First connection model' },
    { providerId: 'b', modelId: 'gpt-4o', displayName: 'Second connection model' },
  )
  mockSnapshot = usageSnapshot([])
  await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, provider: 'a' }} />)

  expect(mockContent.filterOptions.models).toContainEqual({ value: 'gpt-4o', label: 'First connection model' })
  await act(() => mockContent.onFiltersChange({ ...mockContent.filters, provider: 'b' }))
  expect(mockContent.filterOptions.models).toContainEqual({ value: 'gpt-4o', label: 'Second connection model' })
})

it.each([false, true])('uses a neutral model label across connections with different display names (reversed: %s)', async reversed => {
  mockProviders.push(pricingProvider('a', 'gpt-4o'), pricingProvider('b', 'gpt-4o'), pricingProvider('c', 'gpt-4o'))
  if (reversed) mockProviders.reverse()
  mockModelDisplayAliases.push(
    { providerId: 'a', modelId: 'gpt-4o', displayName: 'First connection model' },
    { providerId: 'b', modelId: 'gpt-4o', displayName: 'Second connection model' },
    { providerId: 'c', modelId: 'gpt-4o', displayName: 'First connection model' },
  )
  mockSnapshot = usageSnapshot([])
  await render(<UsageStatisticsScreen />)

  expect(mockContent.filterOptions.models).toContainEqual({ value: 'gpt-4o', label: 'GPT-4o' })
})

it('preserves a shared display name across connections and unique model options', async () => {
  mockProviders.push(pricingProvider('a', 'gpt-4o'), pricingProvider('b', 'gpt-4o'), pricingProvider('c', 'unique-model'))
  mockModelDisplayAliases.push(
    { providerId: 'a', modelId: 'gpt-4o', displayName: 'Shared model name' },
    { providerId: 'b', modelId: 'gpt-4o', displayName: 'Shared model name' },
    { providerId: 'c', modelId: 'unique-model', displayName: 'Only connection model' },
  )
  mockSnapshot = usageSnapshot([])
  await render(<UsageStatisticsScreen />)

  expect(mockContent.filterOptions.models).toEqual(expect.arrayContaining([
    { value: 'gpt-4o', label: 'Shared model name' }, { value: 'unique-model', label: 'Only connection model' },
  ]))
})

it('preserves historical model labels without borrowing another connection display name', async () => {
  mockProviders.push(pricingProvider('current', 'gpt-4o'))
  mockModelDisplayAliases.push({ providerId: 'current', modelId: 'gpt-4o', displayName: 'Unrelated current name' })
  const empty = usageSnapshot([])
  mockSnapshot = { ...empty, models: [{ ...empty.summary, key: 'gpt-4o', label: 'Recorded model name' }] }
  await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, provider: 'retired' }} />)

  expect(mockContent.filterOptions.models).toContainEqual({ value: 'gpt-4o', label: 'Recorded model name' })
})

it.each([
  { source: 'configured', language: 'en', labels: ['上海', '北京', '南京'] },
  { source: 'configured', language: 'ja', labels: ['上海', '南京', '北京'] },
  { source: 'historical', language: 'en', labels: ['上海', '北京', '南京'] },
  { source: 'historical', language: 'ja', labels: ['上海', '南京', '北京'] },
] as const)('sorts $source model filters by the app language when changing to $language without changing the query', async ({ source, language, labels }) => {
  mockLanguage = 'zh-CN'
  const names = [
    { value: 'model-beijing', label: '北京' },
    { value: 'model-nanjing', label: '南京' },
    { value: 'all', label: '上海' },
  ]
  const providerId = source === 'configured' ? 'current' : 'retired'
  if (source === 'configured') {
    mockProviders.push({ ...pricingProvider(providerId, 'all'), models: names.map(model => model.value), manualModels: names.map(model => model.value) })
    mockModelDisplayAliases.push(...names.map(model => ({ providerId, modelId: model.value, displayName: model.label })))
  } else mockProviders.push(pricingProvider('unrelated', 'unrelated-model'))
  const empty = usageSnapshot(['kept-conversation'])
  mockSnapshot = source === 'configured' ? empty
    : { ...empty, models: names.map(model => ({ ...empty.summary, key: model.value, label: model.label })) }
  const before = JSON.stringify({ providers: mockProviders, aliases: mockModelDisplayAliases, snapshot: mockSnapshot })
  const initialFilters = { ...DEFAULT_USAGE_FILTERS, dateRange: 'all' as const, endAt: 1_700_000_000_000,
    provider: providerId, model: 'all', status: 'failed' as const, requestSource: 'chat' as const, includeEstimates: true, conversation: 'kept-conversation' }
  const navigate = jest.fn()
  const tree = () => <UsageStatisticsScreen initialFilters={initialFilters} initialView="requests" initialOffset={200} onNavigationStateChange={navigate} />
  const view = await render(tree())
  try {
    const selectedFilters = mockContent.filters
    const query = mockLoadStatistics.mock.calls[0][0]
    const titleReads = mockLoadTitles.mock.calls.length
    const assertOptions = (expected: readonly string[]) => {
      expect(mockContent.filterOptions.models).toEqual([
        { value: undefined, label: 'usage.allModels' },
        ...expected.map(label => names.find(model => model.label === label)),
      ])
      expect(mockContent.filters).toBe(selectedFilters)
      expect(mockContent.filters.model).toBe('all')
      expect(mockContent.filterOptions.models.filter(model => model.value === mockContent.filters.model)).toEqual([{ value: 'all', label: '上海' }])
      expect(mockContent.activeTab).toBe('requests')
      expect(mockContent.state).toBe('ready')
    }
    assertOptions(['北京', '南京', '上海'])
    mockLanguage = language
    await view.rerender(tree())
    assertOptions(labels)
    mockLanguage = 'zh-CN'
    await view.rerender(tree())
    assertOptions(['北京', '南京', '上海'])
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
    expect(query).toEqual({ filter: { endAt: initialFilters.endAt, providerIds: [providerId], models: ['all'], statuses: ['failed'],
      operationSources: ['chat'], includeEstimated: true, conversationIds: ['kept-conversation'] }, limit: 100, offset: 200 })
    expect(mockListPricingEntries).toHaveBeenCalledTimes(1)
    expect(mockLoadTitles).toHaveBeenCalledTimes(titleReads)
    expect(navigate).not.toHaveBeenCalled()
    expect(JSON.stringify({ providers: mockProviders, aliases: mockModelDisplayAliases, snapshot: mockSnapshot })).toBe(before)
    for (const mutation of [mockSave, mockDeletePricing, mockClear, mockExport, mockFileWrite, mockShare]) expect(mutation).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['connection', 'page'] as const)('does not open a stale request while switching %s', async change => {
  const endAt = 1_700_000_000_000
  const initial = parseUsageRoute({ range: 'all', providerId: 'provider-a', view: 'requests', endAt: String(endAt) })
  let finish!: (value: UsageStatisticsSnapshot) => void
  const pending = new Promise<UsageStatisticsSnapshot>(resolve => { finish = resolve })
  mockLoadStatistics.mockResolvedValueOnce(usageRequestPage('old', 'provider-a', endAt, true)).mockReturnValueOnce(pending)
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

  await act(() => finish(usageRequestPage('current', providerId, endAt)))
  expect(mockContent.requests.map(request => request.id)).toEqual(['request:current'])
  await act(() => mockContent.onRequestPress('request:current'))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/request/[id]', params: expect.objectContaining({
    providerId, offset: offset ? String(offset) : undefined, endAt: String(endAt), id: 'current', returnTo: 'usage',
  }) })
})

it.each(['success', 'error'] as const)('ignores a late %s from a usage page the user left while loading', async outcome => {
  const endAt = 1_700_000_000_000
  const providerId = 'provider-a'
  const initial = parseUsageRoute({ range: 'all', providerId, view: 'requests', endAt: String(endAt) })
  let complete!: () => void
  const pending = new Promise<UsageStatisticsSnapshot>((resolve, reject) => {
    complete = () => outcome === 'success'
      ? resolve(usageRequestPage('abandoned', providerId, endAt))
      : reject(new Error('Abandoned page unavailable'))
  })
  mockLoadStatistics
    .mockResolvedValueOnce(usageRequestPage('before', providerId, endAt, true))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(usageRequestPage('returned', providerId, endAt, true))
  await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} />)

  await act(() => mockContent.onLoadMore?.())
  expect(mockContent.state).toBe('loading')
  expect(mockLoadStatistics.mock.calls.at(-1)?.[0].offset).toBe(100)
  await act(() => mockContent.onPreviousPage?.())
  expect(mockLoadStatistics.mock.calls.at(-1)?.[0].offset).toBe(0)
  expect(mockContent.requests.map(item => item.id)).toEqual(['request:returned'])
  await act(complete)
  expect(mockContent.state).toBe('ready')
  expect(mockContent.requests.map(item => item.id)).toEqual(['request:returned'])
})

it.each([
  { total: 205, previous: 200 },
  { total: 200, previous: 100 },
  { total: 0, previous: 0 },
])('returns directly from an expired usage page to offset $previous when $total requests remain', async ({ total, previous }) => {
  const endAt = 1_700_000_000_000
  const providerId = 'provider-a'
  const initial = parseUsageRoute({ range: 'all', providerId, view: 'requests', offset: '500', endAt: String(endAt) })
  const empty = usageSnapshot([])
  const lastPage = total ? usageRequestPage('remaining', providerId, endAt) : empty
  mockLoadStatistics
    .mockResolvedValueOnce({ ...empty, requests: { ...empty.requests, total } })
    .mockResolvedValueOnce({ ...lastPage, requests: { ...lastPage.requests, total } })
  const navigate = jest.fn()
  await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} initialOffset={initial.offset} onNavigationStateChange={navigate} />)

  expect(mockContent.pageLabel).toBeUndefined()
  expect(mockContent.copy?.emptyTitle).toBe(total ? 'usage.requestPageUnavailableTitle' : 'usage.emptyTitle')
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
  expect(navigate).not.toHaveBeenCalled()
  await act(() => mockContent.onPreviousPage?.())
  expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter: { providerIds: [providerId], endAt, includeEstimated: false }, limit: 100, offset: previous })
  expect(navigate).toHaveBeenLastCalledWith(expect.objectContaining({ providerId, endAt: String(endAt), view: 'requests', offset: previous ? String(previous) : undefined }))
  expect(mockContent.requests.map(item => item.id)).toEqual(total ? ['request:remaining'] : [])
  expect(mockContent.pageLabel).toBe(total ? 'usage.pageRange' : undefined)
  expect(mockContent.copy?.emptyTitle).toBe('usage.emptyTitle')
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

it('reads the selected conversation title once while the first usage query completes', async () => {
  const snapshot = usageSnapshot([])
  let finish!: (value: UsageStatisticsSnapshot) => void
  const pending = new Promise<UsageStatisticsSnapshot>(resolve => { finish = resolve })
  mockLoadStatistics.mockReturnValueOnce(pending)
  mockLoadTitles.mockResolvedValue(new Map([['exact-conversation', 'Retained title']]))
  const view = await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, conversation: 'exact-conversation' }} initialView="requests" />)
  try {
    expect(mockContent.state).toBe('loading')
    expect(mockContent.conversationLabel).toBe('Retained title')
    expect(mockLoadTitles).toHaveBeenCalledTimes(1)
    await act(() => finish(snapshot))
    expect(mockContent.state).toBe('ready')
    expect(mockContent.conversationLabel).toBe('Retained title')
    expect(mockLoadTitles).toHaveBeenCalledTimes(1)
    expect(mockLoadTitles).toHaveBeenLastCalledWith(['exact-conversation'])
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
  } finally { await view.unmount(); await act(() => finish(snapshot)) }
})

it.each(['page', 'tab'] as const)('retains a known conversation title when changing the request %s without another title read', async change => {
  const snapshot = { ...usageSnapshot([]), requests: { requests: [], total: 101, hasMore: true } }
  mockSnapshot = snapshot
  mockLoadTitles.mockResolvedValue(new Map([['exact-conversation', 'Retained title']]))
  const initialFilters = { ...DEFAULT_USAGE_FILTERS, conversation: 'exact-conversation' }
  const view = await render(<UsageStatisticsScreen initialFilters={initialFilters} initialView="requests" />)
  let finish!: (value: UsageStatisticsSnapshot) => void
  let fail!: (reason: Error) => void
  const pending = new Promise<UsageStatisticsSnapshot>((resolve, reject) => { finish = resolve; fail = reject })
  let finishTitle!: (value: ReadonlyMap<string, string>) => void
  const pendingTitle = new Promise<ReadonlyMap<string, string>>(resolve => { finishTitle = resolve })
  try {
    expect(mockContent.conversationLabel).toBe('Retained title')
    const titleReads = mockLoadTitles.mock.calls.length
    mockLoadStatistics.mockReturnValueOnce(pending)
    mockLoadTitles.mockReturnValueOnce(pendingTitle)
    await act(() => change === 'page' ? mockContent.onLoadMore?.() : mockContent.onTabChange?.('overview'))
    expect(mockContent.conversationLabel).toBe('Retained title')
    expect(mockLoadTitles).toHaveBeenCalledTimes(titleReads)
    if (change === 'page') {
      expect(mockContent.state).toBe('loading')
      await act(() => fail(new Error('Synthetic next usage page failure')))
      expect(mockContent.state).toBe('error')
      expect(mockContent.conversationLabel).toBe('Retained title')
      expect(mockLoadTitles).toHaveBeenCalledTimes(titleReads)
    } else {
      expect(mockContent.activeTab).toBe('overview')
      expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
    }
  } finally {
    await view.unmount()
    await act(() => { finish(snapshot); finishTitle(new Map()) })
  }
})

it.each(['success', 'error'] as const)('refreshes the selected conversation title explicitly after a title read %s', async outcome => {
  mockSnapshot = usageSnapshot([])
  if (outcome === 'success') mockLoadTitles.mockResolvedValue(new Map([['exact-conversation', 'Previous title']]))
  else mockLoadTitles.mockRejectedValue(new Error('Synthetic title read failure'))
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  const view = await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, conversation: 'exact-conversation' }} initialView="requests" />)
  try {
    expect(mockContent.conversationLabel).toBe(outcome === 'success' ? 'Previous title' : 'usage.unavailable')
    const titleReads = mockLoadTitles.mock.calls.length
    mockLoadTitles.mockResolvedValue(new Map([['exact-conversation', 'Refreshed title']]))
    clock.mockReturnValue(1_700_000_001_000)
    await act(() => mockContent.onRefresh?.())
    expect(mockContent.conversationLabel).toBe('Refreshed title')
    expect(mockLoadTitles).toHaveBeenCalledTimes(titleReads + 1)
    expect(mockLoadTitles).toHaveBeenLastCalledWith(['exact-conversation'])
    expect(mockLoadStatistics).toHaveBeenCalledTimes(2)
  } finally { await view.unmount(); clock.mockRestore() }
})

it.each([
  { change: 'delete', stale: 'success' }, { change: 'delete', stale: 'error' },
  { change: 'replace', stale: 'success' }, { change: 'replace', stale: 'error' },
] as const)('invalidates a pending filtered title after $change and ignores its late $stale', async ({ change, stale }) => {
  mockSnapshot = usageSnapshot([])
  let finish!: (value: ReadonlyMap<string, string>) => void
  let fail!: (error: Error) => void
  const pending = new Promise<ReadonlyMap<string, string>>((resolve, reject) => { finish = resolve; fail = reject })
  mockLoadTitles.mockReturnValueOnce(pending).mockResolvedValue(change === 'delete'
    ? new Map() : new Map([['exact-conversation', 'Restored title']]))
  const restored: Conversation = {
    id: 'exact-conversation', title: 'Restored title', providerId: null, model: null, systemPrompt: '',
    temperature: 0.3, maxTokens: 512, createdAt: 1, updatedAt: 2, messages: [],
  }
  const persistence = { deleteRecord: jest.fn().mockResolvedValue(undefined), replaceRecords: jest.fn().mockResolvedValue(undefined) } as unknown as ConversationStorePersistencePort
  const view = await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, conversation: 'exact-conversation' }} initialView="requests" />)
  bindConversationStorePersistence(persistence)
  try {
    expect(mockContent.conversationLabel).toBe('common.loading')
    expect(mockLoadTitles).toHaveBeenCalledTimes(1)
    await act(() => change === 'delete' ? deleteConversationRecord('exact-conversation') : replaceConversationRecords([restored]))
    const expected = change === 'delete' ? 'usage.unavailableConversation' : 'Restored title'
    expect(mockContent.conversationLabel).toBe(expected)
    expect(mockLoadTitles).toHaveBeenCalledTimes(2)
    expect(mockLoadTitles).toHaveBeenLastCalledWith(['exact-conversation'])
    await act(() => stale === 'success' ? finish(new Map([['exact-conversation', 'Stale title']])) : fail(new Error('Synthetic stale title failure')))
    expect(mockContent.conversationLabel).toBe(expected)
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
    releaseConversationStorePersistence(persistence)
    await act(() => finish(new Map()))
  }
})

it('retains the filtered title after an unrelated deletion and stops observing deletions on unmount', async () => {
  mockSnapshot = usageSnapshot([])
  mockLoadTitles.mockResolvedValue(new Map([['exact-conversation', 'Retained title']]))
  const persistence = { deleteRecord: jest.fn().mockResolvedValue(undefined) } as unknown as ConversationStorePersistencePort
  const view = await render(<UsageStatisticsScreen initialFilters={{ ...DEFAULT_USAGE_FILTERS, conversation: 'exact-conversation' }} initialView="requests" />)
  bindConversationStorePersistence(persistence)
  try {
    await act(() => deleteConversationRecord('unrelated-conversation'))
    expect(mockContent.conversationLabel).toBe('Retained title')
    expect(mockLoadTitles).toHaveBeenCalledTimes(1)
    await view.unmount()
    await act(() => deleteConversationRecord('exact-conversation'))
    expect(mockLoadTitles).toHaveBeenCalledTimes(1)
    expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
  } finally { await view.unmount(); releaseConversationStorePersistence(persistence) }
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

it('localizes a pending usage-read failure with the current application language', async () => {
  let rejectRead!: (error: Error) => void
  mockLoadStatistics.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectRead = reject }))
  mockTranslate = key => `en:${key}`
  const view = await render(<UsageStatisticsScreen />)

  mockLanguage = 'zh-CN'
  mockTranslate = key => `zh-CN:${key}`
  await view.rerender(<UsageStatisticsScreen />)
  await act(() => rejectRead(new Error('Synthetic storage failure')))

  expect(mockContent.state).toBe('error')
  expect(mockContent.errorMessage).toContain('zh-CN:usage.loadFailed')
  expect(mockContent.errorMessage).not.toContain('en:usage.loadFailed')
})

it('keeps a completed UTC month across paging, detail, export and a month boundary until refresh', async () => {
  const feb = Date.UTC(2028, 1, 1)
  const march = Date.UTC(2028, 2, 1)
  const april = Date.UTC(2028, 3, 1)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(april - 1)
  const navigate = jest.fn()
  const initial = parseUsageRoute({ range: '7d', providerId: 'p', view: 'requests', offset: '100' })
  mockSnapshot = usageRequestPage('leap', 'p', march, true)
  try {
    await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view}
      initialOffset={initial.offset} onNavigationStateChange={navigate} />)
    expect(mockContent.summary.periodLabel).toBeUndefined()
    expect(mockContent.filterOptions.dateRanges).toEqual(expect.arrayContaining([
      { value: 'today-utc', label: 'usage.todayUtc' }, { value: 'yesterday-utc', label: 'usage.yesterdayUtc' },
      { value: 'this-month-utc', label: 'usage.thisMonthUtc' }, { value: 'last-month-utc', label: 'usage.lastMonthUtc' },
      { value: '24h', label: 'usage.last24Hours' }, { value: '30d', label: 'usage.last30Days' },
    ]))
    await act(() => mockContent.onFiltersChange({ ...mockContent.filters, dateRange: 'last-month-utc' }))
    const filter = { startAt: feb, endAt: march, includeEstimated: false, providerIds: ['p'] }
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter, limit: 100, offset: 0 })
    expect(mockContent.summary.periodLabel).toMatch(/Feb.*29.*2028.*UTC/)
    const expectedTime = new Date(march - 1000).toLocaleString('en', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
    })
    expect(mockContent.requests[0]?.timestampLabel).toBe(`${expectedTime} UTC`)

    clock.mockReturnValue(april + 1000)
    await act(() => mockContent.onLoadMore?.())
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter, limit: 100, offset: 100 })
    await act(() => mockContent.onRequestPress('request:leap'))
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/request/[id]', params: expect.objectContaining({
      id: 'leap', providerId: 'p', range: 'last-month-utc', startAt: String(feb), endAt: String(march), offset: '100',
    }) })
    await act(async () => { mockContent.onExport('json') })
    expect(mockExport).toHaveBeenLastCalledWith(filter, 'json')
    await act(() => mockContent.onRefresh?.())
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({
      filter: { ...filter, startAt: march, endAt: april }, limit: 100, offset: 0,
    })
    expect(mockContent.summary.periodLabel).toMatch(/Mar.*31.*2028.*UTC/)
    await act(() => mockContent.onFiltersChange({ ...mockContent.filters, dateRange: '24h' }))
    expect(mockContent.summary.periodLabel).toBeUndefined()
    expect(mockContent.requests[0]?.timestampLabel).not.toContain('UTC')
    expect(mockLoadStatistics.mock.calls.at(-1)?.[0].filter).toEqual({
      ...filter, startAt: april + 1000 - 86_400_000, endAt: april + 1000,
    })
  } finally { clock.mockRestore() }
})

it('warns when a historical cutoff includes a whole archived day, then clears the hint on refresh', async () => {
  const startAt = Date.UTC(2028, 1, 29)
  const endAt = startAt + 3600_000
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2028, 7, 1, 12))
  const initial = parseUsageRoute({ range: 'today-utc', startAt: String(startAt), endAt: String(endAt) })
  mockSnapshot = { ...usageSnapshot([]), partialArchiveDay: true }
  try {
    await render(<UsageStatisticsScreen initialFilters={initial.filters} />)
    expect(mockContent.summary.periodLabel).toMatch(/Feb.*29.*2028.*01:00.*UTC/)
    expect(mockContent.summary.archiveWindowHint).toBe('usage.partialArchiveDay')
    mockSnapshot = usageSnapshot([])
    await act(() => mockContent.onRefresh?.())
    expect(mockContent.summary.periodLabel).toMatch(/Aug.*1.*2028.*12:00.*UTC/)
    expect(mockContent.summary.archiveWindowHint).toBeUndefined()
  } finally { clock.mockRestore() }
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
  const restoredPage = usageRequestPage('restored', 'provider-a', endAt)
  const snapshot = { ...usageSnapshot([]), requestOutcomes: {
    requestCount: 0, successCount: 0, failedCount: 0, cancelledCount: 0, limitedCount: 0, partialCount: 0,
  } }
  mockLoadStatistics
    .mockResolvedValueOnce({ ...restoredPage, requests: { ...restoredPage.requests, total: 201 } })
    .mockRejectedValueOnce(new Error('storage unavailable'))
    .mockResolvedValueOnce(snapshot)
  const clock = jest.spyOn(Date, 'now').mockReturnValue(endAt + 1000)
  const navigate = jest.fn()
  try {
    await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView={initial.view} initialOffset={initial.offset} onNavigationStateChange={navigate} />)
    const filter = { endAt, includeEstimated: false }
    expect(mockLoadStatistics).toHaveBeenLastCalledWith({ filter, limit: 100, offset: 200 })
    expect(mockContent.requests.map(item => item.id)).toEqual(['request:restored'])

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

  const baseline = mockContent.pricingOverrides[0].sourceRevision
  await act(() => mockContent.onDeletePricingOverride('price', baseline))
  expect(mockDeletePricing).toHaveBeenCalledWith('price', baseline)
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

  const baseline = mockContent.pricingOverrides[0].sourceRevision
  await act(async () => { mockContent.onDeletePricingOverride('price', baseline) })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.deletePricingFailed', tone: 'danger' }))
  expect(mockContent.pricingOverrides.map(override => override.id)).toEqual(['price'])
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)

  mockDeletePricing.mockImplementationOnce(async () => { mockEntries = [] })
  await act(async () => { mockContent.onDeletePricingOverride('price', baseline) })
  expect(mockDeletePricing).toHaveBeenCalledTimes(2)
  expect(mockContent.pricingOverrides).toEqual([])
})

it.each(['storage unavailable', 'usage_pricing_conflict'])('blocks duplicate pricing deletion dispatches until %s settles and then permits retry', async message => {
  let fail!: (error: Error) => void
  const pending = new Promise<void>((_, reject) => { fail = reject })
  mockDeletePricing.mockImplementation(() => pending)
  await render(<UsageStatisticsScreen />)
  const baseline = mockContent.pricingOverrides[0].sourceRevision
  const remove = mockContent.onDeletePricingOverride
  try {
    await act(() => { remove('price', baseline); remove('price', baseline) })
    expect(mockDeletePricing).toHaveBeenCalledTimes(1)
    expect(mockContent.deletingPricingOverrideIds?.has('price')).toBe(true)
    expect(mockToast).not.toHaveBeenCalled()
  } finally {
    await act(() => fail(new Error(message)))
  }
  expect(mockContent.deletingPricingOverrideIds?.has('price')).toBe(false)
  expect(mockContent.pricingOverrides).toHaveLength(1)
  mockDeletePricing.mockImplementationOnce(async () => { mockEntries = [] })
  await act(() => mockContent.onDeletePricingOverride('price', baseline))
  expect(mockDeletePricing).toHaveBeenCalledTimes(2)
  expect(mockContent.pricingOverrides).toEqual([])
})

it('keeps a price deletion locked until its list refresh completes without blocking another price', async () => {
  let finishDelete!: () => void
  let finishRefresh!: (entries: UsagePricingEntry[]) => void
  const deletion = new Promise<void>(resolve => { finishDelete = resolve })
  const reloading = new Promise<UsagePricingEntry[]>(resolve => { finishRefresh = resolve })
  mockEntries.push({ ...mockEntries[0], id: 'other-price', modelPattern: 'other-model' })
  mockDeletePricing.mockImplementation((id: string) => {
    if (id === 'price') return deletion
    mockEntries = mockEntries.filter(entry => entry.id !== id)
    return Promise.resolve()
  })
  await render(<UsageStatisticsScreen />)
  const baseline = mockContent.pricingOverrides[0].sourceRevision
  const otherRevision = mockContent.pricingOverrides[1].sourceRevision
  const remove = mockContent.onDeletePricingOverride
  try {
    await act(() => remove('price', baseline))
    await act(() => remove('other-price', otherRevision))
    expect(mockContent.deletingPricingOverrideIds?.has('price')).toBe(true)
    expect(mockContent.deletingPricingOverrideIds?.has('other-price')).toBe(false)
    expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
    mockListPricingEntries.mockReturnValueOnce(reloading)
    await act(() => { mockEntries = []; finishDelete() })
    await act(() => remove('price', baseline))
    expect(mockDeletePricing.mock.calls.map(([id]) => id)).toEqual(['price', 'other-price'])
    expect(mockContent.deletingPricingOverrideIds?.has('price')).toBe(true)
  } finally {
    await act(() => { finishDelete(); finishRefresh([]) })
  }
  expect(mockContent.deletingPricingOverrideIds?.size).toBe(0)
  expect(mockContent.pricingOverrides).toEqual([])
})

it.each(['storage', 'conflict'] as const)('replaces a %s pricing deletion failure after a durable retry succeeds', async failure => {
  const view = await render(usageFeedbackPage())
  const title = failure === 'conflict' ? 'settingsWorkspace.conflict' : 'usage.deletePricingFailed'
  const error = new Error(failure === 'conflict' ? 'usage_pricing_conflict' : 'storage unavailable')
  mockDeletePricing.mockRejectedValueOnce(error)
  await act(() => mockContent.onDeletePricingOverride('price', mockContent.pricingOverrides[0].sourceRevision))
  expect(view.getByText(title)).toBeTruthy()

  let finish!: () => void
  mockDeletePricing.mockImplementationOnce(() => new Promise<void>(resolve => {
    finish = () => { mockEntries = []; resolve() }
  }))
  await act(() => mockContent.onDeletePricingOverride('price', mockContent.pricingOverrides[0].sourceRevision))
  expect(view.getByText(title)).toBeTruthy()
  expect(view.queryByRole('button', { name: 'usage.pricingDeleted' })).toBeNull()
  expect(mockContent.pricingOverrides).toHaveLength(1)
  await act(() => finish())
  expect(mockContent.pricingOverrides).toEqual([])
  expect(view.queryByText(title)).toBeNull()
  expect(view.getByRole('button', { name: 'usage.pricingDeleted' })).toBeTruthy()
  expect(view.queryByText('dialog.pendingFeedback')).toBeNull()
  expect(mockToast).not.toHaveBeenCalled()
})

it.each([
  ['scope change', 'success'], ['scope change', 'conflict'], ['unmount', 'success'], ['unmount', 'conflict'],
] as const)('keeps a late pricing deletion result out of the next page after %s and %s', async (transition, outcome) => {
  let finish!: () => void
  mockDeletePricing.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve() : reject(new Error('usage_pricing_conflict'))
  }))
  const view = await render(usageFeedbackPage())
  await act(() => mockContent.onDeletePricingOverride('price', mockContent.pricingOverrides[0].sourceRevision))
  if (transition === 'scope change') await view.rerender(usageFeedbackPage('another-page'))
  else await view.unmount()
  const priceReads = mockListPricingEntries.mock.calls.length
  await act(() => finish())
  if (transition === 'scope change') {
    expect(view.queryByTestId('page-action-feedback')).toBeNull()
    expect(view.queryByRole('button', { name: 'usage.pricingDeleted' })).toBeNull()
  }
  else expect(mockListPricingEntries).toHaveBeenCalledTimes(priceReads)
  expect(mockToast).not.toHaveBeenCalled()
})

it('preserves another price deletion failure when an unrelated price is deleted successfully', async () => {
  mockEntries.push({ ...mockEntries[0], id: 'unrelated-price', modelPattern: 'other-model' })
  const view = await render(usageFeedbackPage())
  mockDeletePricing.mockRejectedValueOnce(new Error('storage unavailable'))
  await act(() => mockContent.onDeletePricingOverride('price', mockContent.pricingOverrides[0].sourceRevision))
  expect(view.getByText('usage.deletePricingFailed')).toBeTruthy()
  mockDeletePricing.mockImplementationOnce(async (id: string) => { mockEntries = mockEntries.filter(entry => entry.id !== id) })
  await act(() => mockContent.onDeletePricingOverride('unrelated-price', mockContent.pricingOverrides[1].sourceRevision))
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
  expect(view.getByText('usage.deletePricingFailed')).toBeTruthy()
  expect(view.getByText('dialog.pendingFeedback')).toBeTruthy()
  expect(mockToast).not.toHaveBeenCalled()
})

it('retains the first price failure when a second price with the same failure is retried successfully', async () => {
  mockEntries.push({ ...mockEntries[0], id: 'other-price', modelPattern: 'other-model' })
  const view = await render(usageFeedbackPage())
  mockDeletePricing.mockRejectedValueOnce(new Error('storage unavailable')).mockRejectedValueOnce(new Error('storage unavailable'))
  for (const id of ['price', 'other-price']) {
    const revision = mockContent.pricingOverrides.find(entry => entry.id === id)!.sourceRevision
    await act(() => mockContent.onDeletePricingOverride(id, revision))
  }
  mockDeletePricing.mockImplementation(async (id: string) => { mockEntries = mockEntries.filter(entry => entry.id !== id) })
  await act(() => mockContent.onDeletePricingOverride('other-price', mockContent.pricingOverrides[1].sourceRevision))
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
  expect(view.getByText('usage.deletePricingFailed')).toBeTruthy()
  expect(view.getByText('dialog.pendingFeedback')).toBeTruthy()
  await act(() => mockContent.onDeletePricingOverride('price', mockContent.pricingOverrides[0].sourceRevision))
  expect(mockContent.pricingOverrides).toEqual([])
  expect(view.queryByText('usage.deletePricingFailed')).toBeNull()
  expect(view.getByRole('button', { name: 'usage.pricingDeleted' })).toBeTruthy()
  expect(mockToast).not.toHaveBeenCalled()
})

it('preserves a replaced price on delete conflict, refreshes its displayed revision and permits deleting that revision', async () => {
  await render(<UsageStatisticsScreen />)
  const baseline = mockContent.pricingOverrides[0].sourceRevision
  mockEntries = [{ ...mockEntries[0], rates: { ...mockEntries[0].rates, inputNanodollarsPerMillionTokens: 7e9 } }]
  mockDeletePricing.mockRejectedValueOnce(new Error('usage_pricing_conflict'))
  await act(async () => { await mockContent.onDeletePricingOverride('price', baseline) })
  expect(mockDeletePricing).toHaveBeenCalledWith('price', baseline)
  expect(mockContent.pricingOverrides[0]).toMatchObject({ id: 'price', inputPricePerMillion: '7', sourceRevision: JSON.stringify(mockEntries[0]) })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict', tone: 'amber', replaceKey: expect.any(String) }))
  expect(mockListPricingEntries).toHaveBeenCalledTimes(2)
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)

  const latest = mockContent.pricingOverrides[0].sourceRevision
  mockDeletePricing.mockImplementationOnce(async (id: string, expectedRevision?: string) => {
    if (JSON.stringify(mockEntries.find(entry => entry.id === id)) !== expectedRevision) throw new Error('usage_pricing_conflict')
    mockEntries = mockEntries.filter(entry => entry.id !== id)
  })
  await act(async () => { await mockContent.onDeletePricingOverride('price', latest) })
  expect(mockDeletePricing).toHaveBeenLastCalledWith('price', latest)
  expect(mockContent.pricingOverrides).toEqual([])
  expect(mockListPricingEntries).toHaveBeenCalledTimes(3)
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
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

it('replaces a history clear failure only after a durable retry succeeds', async () => {
  const empty = usageSnapshot([])
  mockSnapshot = { ...empty, summary: { ...empty.summary, logicalRequestCount: 3 } }
  const view = await render(usageFeedbackPage())
  mockClear.mockRejectedValueOnce(new Error('storage unavailable'))
  await act(() => mockContent.onClear())
  expect(view.getByText('usage.clearFailed')).toBeTruthy()
  expect(mockContent.summary.requests).toBe('3')
  expect(mockLoadStatistics).toHaveBeenCalledTimes(1)
  let finish!: () => void
  mockClear.mockImplementationOnce(() => new Promise<void>(resolve => {
    finish = () => { mockSnapshot = empty; resolve() }
  }))
  await act(() => mockContent.onClear())
  expect(mockContent.clearing).toBe(true)
  expect(view.getByText('usage.clearFailed')).toBeTruthy()
  expect(view.queryByRole('button', { name: 'usage.historyCleared' })).toBeNull()
  await act(() => finish())
  expect(mockContent.clearing).toBe(false)
  expect(mockContent.summary.requests).toBe('0')
  expect(view.queryByText('usage.clearFailed')).toBeNull()
  expect(view.getByRole('button', { name: 'usage.historyCleared' })).toBeTruthy()
  expect(view.queryByText('dialog.pendingFeedback')).toBeNull()
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
  expect(mockListPricingEntries).toHaveBeenCalledTimes(1)
  expect(mockToast).not.toHaveBeenCalled()
})

it('blocks duplicate history clears until storage settles and releases the lock after failure', async () => {
  let fail!: (error: Error) => void
  const pending = new Promise<void>((_, reject) => { fail = reject })
  mockClear.mockImplementation(() => pending)
  await render(<UsageStatisticsScreen />)
  const clear = mockContent.onClear
  try {
    await act(() => { clear(); clear() })
    expect(mockClear).toHaveBeenCalledTimes(1)
    expect(mockContent.clearing).toBe(true)
    expect(mockToast).not.toHaveBeenCalled()
  } finally {
    await act(() => fail(new Error('storage unavailable')))
  }
  expect(mockContent.clearing).toBe(false)
  mockClear.mockResolvedValueOnce(undefined)
  await act(() => mockContent.onClear())
  expect(mockClear).toHaveBeenCalledTimes(2)
  expect(mockContent.clearing).toBe(false)
})

it('reloads the current filters after a delayed history clear and ignores an older in-flight query', async () => {
  const endAt = 1_700_000_000_000
  const initial = parseUsageRoute({ range: 'all', endAt: String(endAt), providerId: 'provider-a' })
  const empty = usageSnapshot([])
  const oldSnapshot = { ...empty, summary: { ...empty.summary, logicalRequestCount: 3 } }
  mockLoadStatistics.mockResolvedValue(oldSnapshot)
  await render(<UsageStatisticsScreen initialFilters={initial.filters} initialView="requests" />)
  let finishClear!: () => void
  mockClear.mockReturnValueOnce(new Promise<void>(resolve => { finishClear = resolve }))
  await act(() => mockContent.onClear())
  let finishOldRead!: (snapshot: UsageStatisticsSnapshot) => void
  mockLoadStatistics.mockReturnValueOnce(new Promise(resolve => { finishOldRead = resolve }))
  await act(() => mockContent.onFiltersChange({ ...mockContent.filters, provider: 'provider-b' }))
  expect(mockContent.state).toBe('loading')
  mockLoadStatistics.mockResolvedValue(empty)
  await act(() => finishClear())
  expect(mockLoadStatistics).toHaveBeenCalledTimes(3)
  expect(mockLoadStatistics).toHaveBeenLastCalledWith({
    filter: { endAt, providerIds: ['provider-b'], includeEstimated: false }, limit: 100, offset: 0,
  })
  expect(mockContent.summary.requests).toBe('0')
  await act(() => finishOldRead(oldSnapshot))
  expect(mockContent.summary.requests).toBe('0')
  expect(mockContent.filters.provider).toBe('provider-b')
  expect(mockContent.activeTab).toBe('requests')
  expect(mockContent.clearing).toBe(false)
  expect(mockListPricingEntries).toHaveBeenCalledTimes(1)
})

it.each([
  ['scope change', 'success'], ['scope change', 'failure'], ['unmount', 'success'], ['unmount', 'failure'],
] as const)('keeps a late history clear result out of the next page after %s and %s', async (transition, outcome) => {
  let finish!: () => void
  mockClear.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve() : reject(new Error('storage unavailable'))
  }))
  const view = await render(usageFeedbackPage())
  await act(() => mockContent.onClear())
  if (transition === 'scope change') await view.rerender(usageFeedbackPage('another-page'))
  else await view.unmount()
  const statisticsReads = mockLoadStatistics.mock.calls.length
  await act(() => finish())
  if (transition === 'scope change') {
    expect(view.queryByTestId('page-action-feedback')).toBeNull()
    expect(view.queryByRole('button', { name: 'usage.historyCleared' })).toBeNull()
  } else expect(mockLoadStatistics).toHaveBeenCalledTimes(statisticsReads)
  expect(mockToast).not.toHaveBeenCalled()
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
  expect(mockContent.clearing).toBe(true)
  await act(() => mockContent.onClear())
  expect(mockClear).toHaveBeenCalledTimes(1)

  await act(() => { rejectReload(new Error('storage reload unavailable')) })
  expect(mockContent.state).toBe('error')
  expect(mockContent.clearing).toBe(false)
  expect(mockContent.summary.requests).toBe('—')
  expect(mockContent.pricingOverrides.map(entry => entry.id)).toEqual(['price'])
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.historyCleared', tone: 'mint' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.clearFailed' }))
  await act(async () => { mockContent.onRetry?.() })
  expect(mockContent.state).toBe('ready')
  expect(mockContent.summary.requests).toBe('0')
  expect(mockClear).toHaveBeenCalledTimes(1)
})

it('invalidates a retained statistics page when another open page clears usage history', async () => {
  const endAt = 1_700_000_000_000
  const old = usageRequestPage('old', 'provider-a', endAt)
  mockSnapshot = { ...old, summary: { ...old.summary, logicalRequestCount: 3 } }
  const first = parseUsageRoute({ range: 'all', providerId: 'provider-a', endAt: String(endAt) })
  const second = parseUsageRoute({ range: 'all', providerId: 'provider-b' })
  await render(<>
    <UsageStatisticsScreen initialFilters={first.filters} initialView="requests" initialOffset={100} />
    <UsageStatisticsScreen initialFilters={second.filters} />
  </>)
  await waitFor(() => {
    expect(mockContents.get('provider-a')?.summary.requests).toBe('3')
    expect(mockContents.get('provider-b')?.summary.requests).toBe('3')
  })
  const oldActions = mockContents.get('provider-a')!
  expect(oldActions.requests).toHaveLength(1)
  mockClear.mockRejectedValueOnce(new Error('Storage unavailable'))
  await act(() => mockContents.get('provider-b')!.onClear())
  expect(mockContents.get('provider-a')?.summary.requests).toBe('3')
  expect(mockLoadStatistics).toHaveBeenCalledTimes(2)
  mockClear.mockImplementationOnce(async () => { mockSnapshot = usageSnapshot([]) })
  await act(() => mockContents.get('provider-b')!.onClear())
  await waitFor(() => expect(mockContents.get('provider-a')?.summary.requests).toBe('0'))
  expect(mockContents.get('provider-b')?.summary.requests).toBe('0')
  expect(mockContents.get('provider-a')?.requests).toEqual([])
  expect(mockContents.get('provider-a')?.activeTab).toBe('requests')
  expect(mockLoadStatistics.mock.calls.filter(([request]) => request.filter?.providerIds?.[0] === 'provider-a')).toEqual([
    [{ filter: { endAt, includeEstimated: false, providerIds: ['provider-a'] }, offset: 100, limit: 100 }],
    [{ filter: { endAt, includeEstimated: false, providerIds: ['provider-a'] }, offset: 100, limit: 100 }],
  ])
  expect(mockLoadStatistics).toHaveBeenCalledTimes(4)
  expect(mockListPricingEntries).toHaveBeenCalledTimes(2)
  await act(() => { oldActions.onRequestPress('request:old'); oldActions.onExport('csv'); oldActions.onClear() })
  expect(router.push).not.toHaveBeenCalled()
  expect(mockExport).not.toHaveBeenCalled()
  expect(mockClear).toHaveBeenCalledTimes(2)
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

function pendingUsageExport<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail })
  return { promise, resolve, reject }
}

it('drops a late export payload after clearing and accepts a fresh export', async () => {
  const pending = pendingUsageExport<string>()
  mockExport.mockReturnValueOnce(pending.promise)
  await render(<UsageStatisticsScreen />)
  await act(() => mockContent.onExport('json'))
  await act(() => notifyUsageStatisticsInvalidated())
  await act(() => pending.resolve('cleared usage'))
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportCancelledByClear' }))
  expect(mockContent.exportingFormat).toBeNull()
  await act(() => mockContent.onExport('json'))
  expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
  expect(mockClipboardWrite).toHaveBeenCalledWith('usage fixture')
})

it.each([true, false])('does not hand off a cleared export after the native sharing check returns %s', async available => {
  mockDirectory = 'file:///owned-cache/'
  const pending = pendingUsageExport<boolean>()
  mockSharingAvailable.mockReturnValueOnce(pending.promise)
  await render(<UsageStatisticsScreen />)
  await act(() => mockContent.onExport('csv'))
  expect(mockSharingAvailable).toHaveBeenCalledTimes(1)
  await act(() => notifyUsageStatisticsInvalidated())
  await act(() => pending.resolve(available))
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockFileWrite).not.toHaveBeenCalled()
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportCancelledByClear' }))
  expect(mockContent.exportingFormat).toBeNull()
})

it('removes only the unshared file if usage was cleared during its write', async () => {
  mockDirectory = 'file:///owned-cache/'
  mockSharingAvailable.mockResolvedValue(true)
  const pending = pendingUsageExport<void>()
  mockFileWrite.mockReturnValueOnce(pending.promise)
  await render(<UsageStatisticsScreen />)
  await act(() => mockContent.onExport('json'))
  expect(mockFileWrite).toHaveBeenCalledTimes(1)
  await act(() => notifyUsageStatisticsInvalidated())
  expect(mockFileDelete).not.toHaveBeenCalled()
  await act(() => pending.resolve())
  expect(mockFileDelete).toHaveBeenCalledTimes(1)
  expect(mockFileDelete).toHaveBeenCalledWith(mockFileWrite.mock.calls[0][0], { idempotent: true })
  expect(mockShare).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportCancelledByClear' }))
  expect(mockContent.exportingFormat).toBeNull()
})

it('ignores an older Web usage export handler while another source owns the clipboard', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = pendingUsageExport<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  const view = await render(<UsageStatisticsScreen />)
  let external: Promise<boolean> | undefined
  try {
    const exportUsage = mockContent.onExport
    await act(() => { external = writeClipboardText('Another source') })
    expect(mockContent.exportDisabled).toBe(true)
    await act(async () => { exportUsage('json') })
    expect(mockExport).not.toHaveBeenCalled()
    expect(mockClipboardWrite.mock.calls).toEqual([['Another source']])
    expect(mockToast).not.toHaveBeenCalled()
    expect(mockContent.exportingFormat).toBeNull()
    await act(async () => { pending.resolve(true); await external })
    expect(mockContent.exportDisabled).toBe(false)
    expect(mockExport).not.toHaveBeenCalled()
    await act(async () => { mockContent.onExport('json') })
    expect(mockClipboardWrite.mock.calls).toEqual([['Another source'], ['usage fixture']])
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportCopied' }))
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await view.unmount()
    platform.restore()
  }
})

it.each(['csv', 'json'] as const)('rechecks Web usage clipboard ownership after reading a %s export', async format => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const payload = pendingUsageExport<string>(), pending = pendingUsageExport<boolean>()
  mockExport.mockReturnValueOnce(payload.promise)
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  const view = await render(<UsageStatisticsScreen />)
  let external: Promise<boolean> | undefined
  try {
    await act(() => { mockContent.onExport(format) })
    expect(mockContent.exportingFormat).toBe(format)
    await act(() => { external = writeClipboardText('Another source') })
    await act(async () => { payload.resolve('Old usage payload') })
    expect(mockClipboardWrite.mock.calls).toEqual([['Another source']])
    expect(mockToast).not.toHaveBeenCalled()
    expect(mockContent.exportingFormat).toBeNull()
    expect(mockContent.exportDisabled).toBe(true)
    await act(async () => { pending.resolve(true); await external })
    expect(mockContent.exportDisabled).toBe(false)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    await act(async () => { mockContent.onExport(format) })
    expect(mockClipboardWrite.mock.calls).toEqual([['Another source'], ['usage fixture']])
    expect(mockExport).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { payload.resolve('Old usage payload'); pending.resolve(true); await external })
    await view.unmount()
    platform.restore()
  }
})

it('retains Web usage clipboard ownership when the export screen remounts', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = pendingUsageExport<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  let view = await render(usageFeedbackPage())
  try {
    await act(async () => { mockContent.onExport('json') })
    expect(isWebClipboardWritePending()).toBe(true)
    expect(mockContent.exportingFormat).toBe('json')
    await view.unmount()
    view = await render(usageFeedbackPage())
    expect(mockContent.exportDisabled).toBe(true)
    await act(async () => { mockContent.onExport('csv') })
    expect(mockExport).toHaveBeenCalledTimes(1)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    await act(async () => { pending.resolve(true); await pending.promise })
    expect(isWebClipboardWritePending()).toBe(false)
    expect(mockContent.exportDisabled).toBe(false)
    expect(mockToast).not.toHaveBeenCalled()
    await act(async () => { mockContent.onExport('csv') })
    expect(mockClipboardWrite).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise })
    await view.unmount()
    platform.restore()
  }
})

it.each(['false', 'reject', 'throw'] as const)('releases a failed Web usage export and accepts a fresh retry: %s', async outcome => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = pendingUsageExport<boolean>()
  if (outcome === 'throw') mockClipboardWrite.mockImplementationOnce(() => { throw new Error('Clipboard unavailable') })
  else mockClipboardWrite.mockReturnValueOnce(pending.promise)
  const view = await render(<UsageStatisticsScreen />)
  try {
    await act(async () => { mockContent.onExport('json') })
    if (outcome !== 'throw') {
      expect(isWebClipboardWritePending()).toBe(true)
      expect(mockContent.exportDisabled).toBe(true)
      await act(async () => {
        if (outcome === 'reject') pending.reject(new Error('Clipboard unavailable'))
        else pending.resolve(false)
        await pending.promise.catch(() => undefined)
      })
    }
    expect(isWebClipboardWritePending()).toBe(false)
    expect(mockContent.exportDisabled).toBe(false)
    expect(mockContent.exportingFormat).toBeNull()
    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportFailed', tone: 'danger' }))
    await act(async () => { mockContent.onExport('json') })
    expect(mockClipboardWrite.mock.calls).toEqual([['usage fixture'], ['usage fixture']])
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'usage.exportCopied', tone: 'mint' }))
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise.catch(() => undefined) })
    await view.unmount()
    platform.restore()
  }
})

it.each(['android', 'ios'] as const)('preserves independent native usage export fallback copying on %s', async runtime => {
  const platform = jest.replaceProperty(Platform, 'OS', runtime)
  const pending = pendingUsageExport<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  const external = writeClipboardText('Native copy elsewhere')
  const view = await render(<UsageStatisticsScreen />)
  try {
    expect(isWebClipboardWritePending()).toBe(false)
    expect(mockContent.exportDisabled).toBe(false)
    await act(async () => { mockContent.onExport('json') })
    expect(mockClipboardWrite.mock.calls).toEqual([['Native copy elsewhere'], ['usage fixture']])
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'usage.exportCopied' }))
    expect(mockShare).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await view.unmount()
    platform.restore()
  }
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
  await act(() => notifyUsageStatisticsInvalidated())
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

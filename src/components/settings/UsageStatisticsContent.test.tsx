import { act, fireEvent, render } from '@testing-library/react-native'
import { useImperativeHandle } from 'react'
import { Modal as NativeModal, Platform, type GestureResponderEvent, type View, type ViewProps } from 'react-native'
import { UsageStatisticsContent, type UsageStatisticsContentProps } from './UsageStatisticsContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'

const mockConfirm = jest.fn()
const mockDispatch = jest.fn()
let mockPricingActions: Record<string, () => void> = {}
let mockRemove: (event: { data: { action: unknown } }) => void
const mockFocusRoutes = new Map<() => void | (() => void), void | (() => void)>()
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: mockDispatch }),
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(() => {
    mockFocusRoutes.set(callback, undefined)
    return () => { mockFocusRoutes.get(callback)?.(); mockFocusRoutes.delete(callback) }
  }, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (_: boolean, callback: typeof mockRemove) => { mockRemove = callback } }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@shopify/flash-list', () => ({ FlashList: ({ data, renderItem, keyExtractor, ListEmptyComponent, ...props }: any) => {
  const View = require('react-native').View
  return <View {...props}>{data.length ? data.map((item: any, index: number) => <View key={keyExtractor(item)}>{renderItem({ item, index })}</View>) : ListEmptyComponent}</View>
} }))
jest.mock('./SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable: MockPressable, Text, View } = require('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: MockPressable, IsleChip: Text, IsleToggle: View,
    IsleButton: ({ label, onPress, ...props }: any) => {
      if (label === 'Close') mockPricingActions.close = onPress
      if (label === 'Save override' || label === 'Saving') mockPricingActions.save = onPress
      return <MockPressable accessibilityRole="button" accessibilityLabel={label} {...props} onPress={(event: GestureResponderEvent) => { onPress?.(event) }}><Text>{label}</Text></MockPressable>
    },
    useIsleDialog: () => ({ confirm: mockConfirm }),
  }
})

// Resolve React Native's lazy Modal export during setup, before the first timed render.
void NativeModal

function props(): UsageStatisticsContentProps {
  return {
    summary: { requests: '0', inputTokens: '0', outputTokens: '0', averageLatency: '-', errorRate: '-' }, trends: [],
    filters: { dateRange: '30d', provider: undefined, status: 'all', requestSource: 'all', includeEstimates: false },
    filterOptions: { dateRanges: [], providers: [], models: [], statuses: [], requestSources: [] },
    onFiltersChange: jest.fn(), activeTab: 'requests', onTabChange: jest.fn(), requests: [], providers: [], models: [], onRequestPress: jest.fn(), onCloseRequestDetail: jest.fn(),
    pricingOverrides: [], pricingProviderOptions: [{ value: 'p', label: 'Provider' }], pricingModelOptions: [{ providerId: 'p', value: 'm', label: 'Model' }],
    onSavePricingOverride: jest.fn().mockResolvedValue(undefined), onDeletePricingOverride: jest.fn(), onExport: jest.fn(), onClear: jest.fn(),
  }
}
const inputLabel = 'Input price, per 1M tokens'
const outputLabel = 'Output price, per 1M tokens'
const page = (value: UsageStatisticsContentProps) => <SettingsEditBoundary><UsageStatisticsContent {...value} /></SettingsEditBoundary>
beforeEach(() => { jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false); mockPricingActions = {} })
afterEach(() => jest.restoreAllMocks())

function mockWebResults(hasOtherFocus = false) {
  jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}
  const ownerDocument = { body, activeElement: hasOtherFocus ? {} : body }
  const results = {
    isConnected: true, ownerDocument, focus: jest.fn(), contains: jest.fn((_node: object) => false),
    querySelectorAll: jest.fn((_selector: string): object[] => []),
  }
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function UsageListView({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    useImperativeHandle(ref, () => results as unknown as View)
    return <OriginalView {...props} />
  }
  jest.spyOn(native, 'View', 'get').mockReturnValue(function ResultHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.accessibilityLabel === 'Usage statistics' ? <UsageListView {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  return results
}

function mockWebRequestRow(results: ReturnType<typeof mockWebResults>, testId: string) {
  const row = {
    isConnected: true, ownerDocument: results.ownerDocument, focus: jest.fn(),
    getAttribute: jest.fn((attribute: string) => attribute === 'data-testid' ? testId : null),
  }
  results.contains.mockImplementation(node => node === row)
  return row
}

function pressWebRequest(element: Parameters<typeof fireEvent>[0], nativeEvent: { type: string; detail?: number }, currentTarget: ReturnType<typeof mockWebRequestRow>) {
  // fireEvent.press merges event fields into a stub currentTarget, changing the node identity.
  return fireEvent(element, 'press', { nativeEvent, currentTarget })
}

async function enterUsageRoute() {
  await act(async () => {
    for (const [callback, cleanup] of mockFocusRoutes) { cleanup?.(); mockFocusRoutes.set(callback, callback()) }
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  })
}

it('exposes expanded state on filters and secondary statistics without changing requests or firing other actions', async () => {
  const value = props(), screen = await render(page(value))
  expect(screen.getByTestId('usage-filters-toggle').props.accessibilityState.expanded).toBe(false)
  expect(screen.getByTestId('usage-details-toggle').props.accessibilityState.expanded).toBe(false)
  await fireEvent.press(screen.getByTestId('usage-filters-toggle'))
  await fireEvent.press(screen.getByTestId('usage-details-toggle'))
  expect(screen.getByTestId('usage-filters-toggle').props.accessibilityState.expanded).toBe(true)
  expect(screen.getByTestId('usage-details-toggle').props.accessibilityState.expanded).toBe(true)
  expect(value.onFiltersChange).not.toHaveBeenCalled()
  expect(value.onRequestPress).not.toHaveBeenCalled()
})

it('shows the actual UTC period and lets the user switch from a calendar month back to a rolling period', async () => {
  const value = props()
  value.filters.dateRange = 'last-month-utc'
  value.filterOptions.dateRanges = [
    { value: 'last-month-utc', label: 'Last month (UTC)' },
    { value: '30d', label: 'Last 30 days' },
  ]
  value.summary.periodLabel = 'Feb 1, 2028 – Feb 29, 2028 UTC'
  const screen = await render(page(value))
  expect(screen.getByText(value.summary.periodLabel)).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'Date: Last month (UTC)' }))
  expect(screen.getByRole('radio', { name: 'Last month (UTC)', checked: true })).toBeTruthy()
  await fireEvent.press(screen.getByRole('radio', { name: 'Last 30 days', checked: false }))
  expect(value.onFiltersChange).toHaveBeenLastCalledWith({ ...value.filters, dateRange: '30d' })
})

it('exposes archived day overlap in the summary and on both export controls', async () => {
  const value = props()
  value.summary.archiveWindowHint = 'Includes a whole archived UTC day.'
  const screen = await render(page(value))
  expect(screen.getByText(value.summary.archiveWindowHint)).toBeTruthy()
  for (const name of ['CSV', 'JSON']) {
    expect(screen.getByRole('button', { name: `${name}. ${value.summary.archiveWindowHint}` })).toBeTruthy()
  }
  await screen.rerender(page({ ...value, exportingFormat: 'csv' }))
  const exporting = screen.getByRole('button', { name: 'Exporting' })
  expect(exporting).toBeDisabled()
  expect(exporting).toHaveProp('busy', true)
})

it('offers distinct controls for the upstream model all and the unfiltered model selection', async () => {
  const value = props()
  value.filterOptions.models = [{ value: undefined, label: 'All models' }, { value: 'all', label: 'all' }]
  const screen = await render(page(value))
  await fireEvent.press(screen.getByTestId('usage-filters-toggle'))
  await fireEvent.press(screen.getByLabelText('Model. All models'))
  expect(screen.getByRole('radio', { name: 'All models', checked: true })).toBeTruthy()
  await fireEvent.press(screen.getByRole('radio', { name: 'all', checked: false }))
  expect(value.onFiltersChange).toHaveBeenLastCalledWith({ ...value.filters, model: 'all' })

  await screen.rerender(page({ ...value, filters: { ...value.filters, model: 'all' } }))
  await fireEvent.press(screen.getByLabelText('Model. all'))
  expect(screen.getByRole('radio', { name: 'all', checked: true })).toBeTruthy()
  await fireEvent.press(screen.getByRole('radio', { name: 'All models', checked: false }))
  expect(value.onFiltersChange).toHaveBeenLastCalledWith({ ...value.filters, model: undefined })
})

it('keeps all connections and a connection whose ID is all mutually exclusive', async () => {
  const value = props()
  value.filters.provider = undefined
  value.filterOptions.providers = [{ value: undefined, label: 'All connections' }, { value: 'all', label: 'Restored connection' }]
  const screen = await render(page(value))
  await fireEvent.press(screen.getByTestId('usage-filters-toggle'))
  await fireEvent.press(screen.getByLabelText('Provider. All connections'))
  expect(screen.getByRole('radio', { name: 'All connections', checked: true })).toBeTruthy()
  expect(screen.getByRole('radio', { name: 'Restored connection', checked: false })).toBeTruthy()
  await fireEvent.press(screen.getByRole('radio', { name: 'Restored connection' }))
  expect(value.onFiltersChange).toHaveBeenLastCalledWith({ ...value.filters, provider: 'all' })

  await screen.rerender(page({ ...value, filters: { ...value.filters, provider: 'all' } }))
  await fireEvent.press(screen.getByLabelText('Provider. Restored connection'))
  expect(screen.getByRole('radio', { name: 'All connections', checked: false })).toBeTruthy()
  expect(screen.getByRole('radio', { name: 'Restored connection', checked: true })).toBeTruthy()
  await fireEvent.press(screen.getByRole('radio', { name: 'All connections' }))
  expect(value.onFiltersChange).toHaveBeenLastCalledWith({ ...value.filters, provider: undefined })
})

it('keeps unknown prices distinct from an empty list and offers a price-only retry', async () => {
  const value = props()
  const retryPrices = jest.fn(), retryUsage = jest.fn()
  const screen = await render(page({ ...value, pricingState: 'loading', onRetryPricing: retryPrices, onRetry: retryUsage }))
  expect(screen.getByText('usage.pricingLoading')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Add override' })).toBeDisabled()
  expect(screen.queryByText('No pricing overrides')).toBeNull()

  await screen.rerender(page({ ...value, pricingState: 'error', onRetryPricing: retryPrices, onRetry: retryUsage }))
  expect(screen.getByText('usage.pricingLoadFailed')).toBeTruthy()
  expect(screen.queryByText('No pricing overrides')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'usage.retryPricing' }))
  expect(retryPrices).toHaveBeenCalledTimes(1)
  expect(retryUsage).not.toHaveBeenCalled()

  await screen.rerender(page({ ...value, pricingState: 'ready', onRetryPricing: retryPrices, onRetry: retryUsage }))
  expect(screen.getByText('No pricing overrides')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Add override' })).not.toBeDisabled()
  expect(screen.queryByRole('button', { name: 'usage.retryPricing' })).toBeNull()
})

it('fills the request sheet reading plane while preserving the existing field insets and redacted values', async () => {
  const value = props()
  value.requestDetail = { status: 'ready', detail: {
    requestId: 'request', title: 'Request detail', status: 'failed', statusLabel: 'Failed',
    fields: [
      { id: 'model', label: 'Model', value: 'Local writing model' },
      { id: 'total', label: 'Total tokens', value: '3,840' },
    ],
  } }
  const screen = await render(page(value))
  expect(screen.getByTestId('usage-detail-reading-plane')).toHaveStyle({
    backgroundColor: require('@/theme/colors').getColors('light', 'minimal').material.sheet.body,
    paddingHorizontal: 12, paddingTop: 8, paddingBottom: 24,
    marginHorizontal: -12, marginTop: -8, marginBottom: -24,
  })
  expect(screen.getByTestId('usage-detail-value-model')).toHaveTextContent('Local writing model')
  expect(screen.getByTestId('usage-detail-value-total')).toHaveTextContent('3,840')
  expect(value.onRequestPress).not.toHaveBeenCalled()
  expect(value.onCloseRequestDetail).not.toHaveBeenCalled()
})

it('uses the measured reading column at large font scale and keeps every request metric and the detail action', async () => {
  jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({ width: 1200, height: 844, scale: 1, fontScale: 2 })
  const value = props()
  value.requests = [{
    id: 'request', timestampLabel: '11:24', providerLabel: 'Reference connection', modelLabel: 'A long reference model name',
    sourceLabel: 'Knowledge', measurementLabel: 'Provider supplied', status: 'failed', statusLabel: 'Failed',
    tokensLabel: '3,840 tokens', inputTokensLabel: '3,200 input', outputTokensLabel: '640 output',
    cacheTokensLabel: '120 cached', latencyLabel: '1.6s', firstTokenLabel: 'First token 0.38s', estimatedCostLabel: '$0.014',
  }]
  const screen = await render(page(value))
  await fireEvent(screen.getByTestId('usage-content'), 'layout', { nativeEvent: { layout: { width: 760, height: 900 } } })
  const row = screen.getByTestId('usage-request-request')
  expect(row).toHaveStyle({ flexDirection: 'column', alignItems: 'stretch' })
  expect(screen.getByTestId('usage-context-request')).toHaveStyle({ flexDirection: 'row', flexWrap: 'wrap' })
  expect(screen.getByText('Reference connection')).toBeTruthy()
  expect(screen.getByText('· Knowledge')).toBeTruthy()
  for (const label of ['3,840 tokens', '3,200 input / 640 output', '120 cached', '1.6s', 'First token 0.38s']) expect(screen.getByText(label)).toBeTruthy()
  expect(screen.getByText('$0.014')).toBeTruthy()
  await fireEvent.press(row)
  expect(value.onRequestPress).toHaveBeenCalledWith('request')
  await screen.rerender(page({ ...value, filters: { ...value.filters, includeEstimates: true } }))
  expect(screen.getByTestId('usage-request-request')).toBe(row)
  expect(screen.getByText('$0.014')).toBeTruthy()
})

it.each([
  ['keyboard release', { type: 'keyup' }, true],
  ['keyboard click', { type: 'click', detail: 0 }, true],
  ['pointer click', { type: 'click', detail: 1 }, false],
  ['keyboard release when another control took focus', { type: 'keyup' }, false],
] as const)('returns from a request opened by %s without taking unrelated focus', async (activation, nativeEvent, restores) => {
  const results = mockWebResults()
  const value = props()
  value.requests = ['request:other', 'request:target'].map(id => ({
    id, timestampLabel: '11:24', providerLabel: 'Reference connection', modelLabel: id,
    sourceLabel: 'Chat', status: 'failed', statusLabel: 'Failed', tokensLabel: '—', latencyLabel: '—',
  }))
  const target = mockWebRequestRow(results, 'usage-request-request:target')
  const screen = await render(page(value))
  await enterUsageRoute()
  results.focus.mockClear()
  await pressWebRequest(screen.getByTestId('usage-request-request:target'), nativeEvent, target)
  expect(value.onRequestPress).toHaveBeenCalledWith('request:target')
  expect(target.focus).not.toHaveBeenCalled()
  if (activation.endsWith('took focus')) results.ownerDocument.activeElement = {}
  await enterUsageRoute()
  expect(target.focus).toHaveBeenCalledTimes(restores ? 1 : 0)
  expect(results.focus).not.toHaveBeenCalled()
})

it.each([
  ['requests', false, 1],
  ['requests', true, 0],
  ['overview', false, 0],
] as const)('gives first entry to %s a focus destination without overriding another control (%s)', async (activeTab, hasOtherFocus, calls) => {
  const results = mockWebResults(hasOtherFocus)
  const screen = await render(page({ ...props(), activeTab }))
  const region = screen.getByLabelText('Usage statistics')
  if (activeTab === 'requests') {
    expect(region.props.role).toBe('region')
    expect(region.props.tabIndex).toBe(-1)
  } else {
    expect(region.props.role).not.toBe('region')
    expect(region.props.tabIndex).toBeUndefined()
  }
  await enterUsageRoute()
  expect(results.focus).toHaveBeenCalledTimes(calls)
})

it('lets the user go back while a usage request page is loading', async () => {
  const previous = jest.fn()
  const screen = await render(page({ ...props(), state: 'loading', refreshing: true, onPreviousPage: previous }))
  const button = screen.getByRole('button', { name: 'usage.previousPage' })
  expect(button).toBeEnabled()
  await fireEvent.press(button)
  expect(previous).toHaveBeenCalledTimes(1)
})

it.each([
  { action: 'nextPage', event: { type: 'keyup' }, movesFocus: true },
  { action: 'previousPage', event: { type: 'click', detail: 0 }, movesFocus: true },
  { action: 'nextPage', event: { type: 'keyup' }, movesFocus: true, moveWhileLoading: true },
  { action: 'nextPage', event: { type: 'click', detail: 1, pointerType: 'mouse' }, movesFocus: false },
  { action: 'previousPage', event: { type: 'click', detail: 0, pointerType: 'touch' }, movesFocus: false },
  { action: 'nextPage', event: { type: 'keyup' }, movesFocus: false, otherControlFocused: true },
])('hands off $action focus only on keyboard activation of the focused control ($event)', async ({ action, event, movesFocus, moveWhileLoading, otherControlFocused }) => {
  const results = mockWebResults()
  const button = {}, otherControl = {}
  const ownerDocument = results.ownerDocument
  ownerDocument.activeElement = otherControlFocused ? otherControl : button
  results.focus.mockImplementation(() => { ownerDocument.activeElement = results })
  const focusAtActivation = movesFocus ? results : ownerDocument.activeElement
  const fetchPage = jest.fn(() => expect(ownerDocument.activeElement).toBe(focusAtActivation))
  const value = { ...props(), hasMore: true, onLoadMore: fetchPage, onPreviousPage: fetchPage }
  const screen = await render(page(value))
  await enterUsageRoute()
  // RN Web's document-level keyup can have a different currentTarget from the button.
  const currentTarget = event.type === 'keyup' ? ownerDocument : button
  await fireEvent(screen.getByRole('button', { name: `usage.${action}` }), 'press', { nativeEvent: { ...event, target: button }, currentTarget })
  expect(fetchPage).toHaveBeenCalledTimes(1)
  expect(results.focus).toHaveBeenCalledTimes(movesFocus ? 1 : 0)

  await screen.rerender(page({ ...value, state: 'loading', refreshing: true, hasMore: false }))
  expect(screen.queryByTestId('usage-next-page')).toBeNull()
  if (moveWhileLoading) ownerDocument.activeElement = otherControl
  const request = { id: 'new-page', timestampLabel: '11:24', providerLabel: 'Connection', modelLabel: 'Model',
    sourceLabel: 'Chat', status: 'failed' as const, statusLabel: 'Failed', tokensLabel: '-', latencyLabel: '-' }
  await screen.rerender(page({ ...value, requests: [request] }))
  expect(screen.getByTestId('usage-request-new-page')).toBeTruthy()
  expect(screen.getByLabelText('Usage statistics').props.tabIndex).toBe(-1)
  expect(ownerDocument.activeElement).toBe(moveWhileLoading ? otherControl : focusAtActivation)
  expect(results.focus).toHaveBeenCalledTimes(movesFocus ? 1 : 0)
})

it.each([false, true])('falls back to the results when the opened row disappeared and other focus is %s', async hasOtherFocus => {
  const results = mockWebResults()
  const value = props()
  value.requests = [{ id: 'request:missing', timestampLabel: '11:24', providerLabel: 'Reference connection', modelLabel: 'Fixture model',
    sourceLabel: 'Chat', status: 'failed', statusLabel: 'Failed', tokensLabel: '-', latencyLabel: '-' }]
  const target = mockWebRequestRow(results, 'usage-request-request:missing')
  const screen = await render(page(value))
  await enterUsageRoute()
  results.focus.mockClear()
  await pressWebRequest(screen.getByTestId('usage-request-request:missing'), { type: 'keyup' }, target)
  expect(value.onRequestPress).toHaveBeenCalledWith('request:missing')
  await screen.rerender(page({ ...value, requests: [] }))
  expect(screen.queryByTestId('usage-request-request:missing')).toBeNull()
  target.isConnected = false
  if (hasOtherFocus) results.ownerDocument.activeElement = {}
  await enterUsageRoute()
  expect(target.focus).not.toHaveBeenCalled()
  expect(results.focus).toHaveBeenCalledTimes(hasOtherFocus ? 0 : 1)
})

it('focuses the results rather than a row recycled for a different request', async () => {
  const results = mockWebResults()
  const value = props()
  const request = { id: 'request:target', timestampLabel: '11:24', providerLabel: 'Reference connection', modelLabel: 'Fixture model',
    sourceLabel: 'Chat', status: 'failed' as const, statusLabel: 'Failed', tokensLabel: '-', latencyLabel: '-' }
  value.requests = [request]
  const target = mockWebRequestRow(results, 'usage-request-request:target')
  const screen = await render(page(value))
  await enterUsageRoute()
  results.focus.mockClear()
  await pressWebRequest(screen.getByTestId('usage-request-request:target'), { type: 'keyup' }, target)
  await screen.rerender(page({ ...value, requests: [{ ...request, id: 'request:recycled' }] }))
  expect(screen.getByTestId('usage-request-request:recycled')).toBeTruthy()
  target.getAttribute.mockReturnValue('usage-request-request:recycled')
  await enterUsageRoute()
  expect(target.focus).not.toHaveBeenCalled()
  expect(results.focus).toHaveBeenCalledTimes(1)
})

it.each(['unmounted', 'recycled'] as const)('focuses the same request after its original row is %s', async displacement => {
  const results = mockWebResults()
  const value = props()
  const request = { id: 'request:target', timestampLabel: '11:24', providerLabel: 'Reference connection', modelLabel: 'Fixture model',
    sourceLabel: 'Chat', status: 'failed' as const, statusLabel: 'Failed', tokensLabel: '0', latencyLabel: '1s' }
  value.requests = [request]
  const testId = 'usage-request-request:target'
  const original = mockWebRequestRow(results, testId)
  const screen = await render(page(value))
  await enterUsageRoute()
  results.focus.mockClear()
  await pressWebRequest(screen.getByTestId(testId), { type: 'keyup' }, original)
  expect(value.onRequestPress).toHaveBeenCalledWith(request.id)

  const replacement = mockWebRequestRow(results, testId)
  original.isConnected = displacement === 'recycled'
  original.getAttribute.mockReturnValue('usage-request-request:other')
  results.contains.mockImplementation(node => node === replacement || (original.isConnected && node === original))
  results.querySelectorAll.mockReturnValue(original.isConnected ? [original, replacement] : [replacement])
  expect(screen.getByTestId(testId)).toBeTruthy()

  await enterUsageRoute()
  expect(original.focus).not.toHaveBeenCalled()
  expect(replacement.focus).toHaveBeenCalledTimes(1)
  expect(results.focus).not.toHaveBeenCalled()
})

it('labels grouped values and secondary rates instead of leaving a column of unexplained numbers', async () => {
  const value = props()
  value.activeTab = 'providers'
  value.providers = [{
    id: 'provider', label: 'Research and reference connection', requestCountLabel: '3', tokensLabel: '8K',
    successRateLabel: '67%', averageLatencyLabel: '1.6s', cacheHitRateLabel: '25%', estimatedCostLabel: '$0.03', share: 0.4,
  }]
  const screen = await render(page(value))
  const row = screen.getByTestId('usage-breakdown-provider')
  expect(row.props.accessibilityLabel).toContain('Requests 3')
  expect(row.props.accessibilityLabel).toContain('Total tokens 8K')
  expect(screen.getByText('usage.successRate 67%')).toBeTruthy()
  expect(screen.getByText('Average latency 1.6s')).toBeTruthy()
  expect(screen.getByText('Estimated cost $0.03')).toBeTruthy()
  await screen.rerender(page({ ...value, filters: { ...value.filters, includeEstimates: true } }))
  expect(screen.getByTestId('usage-breakdown-provider')).toBe(row)
  expect(screen.getByText('Estimated cost $0.03')).toBeTruthy()
})

it('keeps the overview list label and selected group consistent with the displayed data', async () => {
  const value = props()
  value.activeTab = 'overview'
  value.providers = [{ id: 'p', label: 'Saved connection', requestCountLabel: '2', tokensLabel: '150', share: 1 }]
  value.models = [{ id: 'm', label: 'Reported model', requestCountLabel: '2', tokensLabel: '150', share: 1 }]
  const screen = await render(page(value))
  expect(screen.getAllByLabelText('Providers').some(node => node.props.accessibilityRole === 'list')).toBe(true)
  expect(screen.getByTestId('usage-breakdown-p')).toBeTruthy()
  expect(screen.queryByTestId('usage-breakdown-m')).toBeNull()
  await fireEvent.press(screen.getByTestId('usage-overview-tabs-models'))
  expect(screen.getAllByLabelText('Models').some(node => node.props.accessibilityRole === 'list')).toBe(true)
  expect(screen.queryByTestId('usage-breakdown-p')).toBeNull()
  expect(screen.getByTestId('usage-breakdown-m')).toBeTruthy()
  expect(value.onTabChange).not.toHaveBeenCalled()
  expect(value.onRequestPress).not.toHaveBeenCalled()
})

it('guards sheet dismissal and navigation, but explicit cancel destroys the local draft', async () => {
  const value = props(), screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Add override' }))
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '1.25')
  await fireEvent(screen.getByLabelText(inputLabel), 'blur')
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText(inputLabel).props.value).toBe('1.25')
  expect(value.onSavePricingOverride).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => mockRemove({ data: { action: { type: 'GO_BACK' } } }))
  expect(screen.queryByLabelText(inputLabel)).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'Add override' }))
  expect(screen.getByLabelText(inputLabel).props.value).toBe('')
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '4')
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Add override' }))
  expect(screen.getByLabelText(inputLabel).props.value).toBe('')
}, 15_000)

it.each([
  [inputLabel, 'close'], [inputLabel, 'leave'], [outputLabel, 'close'], [outputLabel, 'leave'],
] as const)('reviews the first live pricing input in %s before same-batch %s and releases a restored baseline', async (label, action) => {
  const value = props(), screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Add override' }))
  const request = () => action === 'close'
    ? mockPricingActions.close()
    : mockRemove({ data: { action: { type: 'GO_BACK' } } })
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText('1.25')
    request()
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(screen.getByLabelText(label)).toHaveProp('value', '1.25')
  expect(value.onSavePricingOverride).not.toHaveBeenCalled()
  mockConfirm.mockClear()
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText('')
    request()
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  if (action === 'close') expect(screen.queryByLabelText(label)).toBeNull()
  else expect(mockDispatch).toHaveBeenCalledTimes(1)
})

it.each([
  ['close', false], ['close', true], ['leave', false], ['leave', true],
] as const)('rejects stale live pricing %s approval after further input (restored: %s)', async (action, restored) => {
  const screen = await render(page(props()))
  await fireEvent.press(screen.getByRole('button', { name: 'Add override' }))
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '1.25')
  const request = () => action === 'close'
    ? mockPricingActions.close()
    : mockRemove({ data: { action: { type: 'GO_BACK' } } })
  let approve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
  await act(async () => { request() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await act(async () => {
    const field = screen.getByLabelText(inputLabel)
    field.props.onChangeText('3')
    if (restored) field.props.onChangeText('1.25')
    approve(true)
    await Promise.resolve()
  })
  expect(screen.getByLabelText(inputLabel)).toHaveProp('value', restored ? '1.25' : '3')
  expect(mockDispatch).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { request() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(screen.queryByLabelText(inputLabel)).toBeNull()
})

const savedPricing = {
  id: 'price', providerId: 'p', providerLabel: 'Provider', modelId: 'm', modelLabel: 'Model',
  inputPricePerMillion: '1', outputPricePerMillion: '2', currencyLabel: 'USD', sourceRevision: 'v1',
}

it.each([[false, false], [false, true], [true, false]] as const)('saves the latest live pricing values when input and save share a batch (existing: %s, newly valid: %s)', async (existing, newlyValid) => {
  const value = props()
  if (existing) value.pricingOverrides = [savedPricing]
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: existing ? 'Edit override' : 'Add override' }))
  if (!existing) {
    await fireEvent.changeText(screen.getByLabelText(inputLabel), '1')
    if (!newlyValid) await fireEvent.changeText(screen.getByLabelText(outputLabel), '2')
  }
  await act(async () => {
    screen.getByLabelText(inputLabel).props.onChangeText('3')
    screen.getByLabelText(outputLabel).props.onChangeText('4')
    mockPricingActions.save()
    await Promise.resolve()
  })
  expect(value.onSavePricingOverride).toHaveBeenCalledWith({
    id: existing ? 'price' : undefined, providerId: 'p', modelId: 'm', inputPricePerMillion: '3', outputPricePerMillion: '4',
  }, existing ? 'v1' : undefined)
  expect(screen.queryByLabelText(inputLabel)).toBeNull()
})

it('does not submit live pricing values cleared in the same batch as save', async () => {
  const value = { ...props(), pricingOverrides: [savedPricing] }
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Edit override' }))
  await act(async () => {
    screen.getByLabelText(inputLabel).props.onChangeText(' ')
    mockPricingActions.save()
    await Promise.resolve()
  })
  expect(value.onSavePricingOverride).not.toHaveBeenCalled()
  expect(screen.getByLabelText(inputLabel)).toHaveProp('value', ' ')
})

it.each([
  [false, false], [false, true], [true, false], [true, true],
] as const)('keeps live pricing input after a late save and uses the real saved revision (existing: %s, restored: %s)', async (existing, restored) => {
  const value = props()
  if (existing) value.pricingOverrides = [savedPricing]
  let finish!: () => void
  value.onSavePricingOverride = jest.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve })).mockResolvedValue(undefined)
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: existing ? 'Edit override' : 'Add override' }))
  await fireEvent.changeText(screen.getByLabelText(inputLabel), ' 3 ')
  await fireEvent.changeText(screen.getByLabelText(outputLabel), '4')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  await act(async () => {
    const field = screen.getByLabelText(inputLabel)
    field.props.onChangeText('7')
    if (restored) field.props.onChangeText(' 3 ')
  })
  const persisted = { ...savedPricing, id: existing ? 'price' : 'created-price', inputPricePerMillion: '3', outputPricePerMillion: '4', sourceRevision: 'v2' }
  await screen.rerender(page({ ...value, pricingOverrides: [persisted] }))
  await act(async () => { finish(); await Promise.resolve() })
  expect(screen.getByLabelText(inputLabel)).toHaveProp('value', restored ? ' 3 ' : '7')
  expect(value.onSavePricingOverride).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(value.onSavePricingOverride).toHaveBeenLastCalledWith({
    id: persisted.id, providerId: 'p', modelId: 'm', inputPricePerMillion: restored ? ' 3 ' : '7', outputPricePerMillion: '4',
  }, 'v2')
  expect(screen.queryByLabelText(inputLabel)).toBeNull()
})

it.each([false, true])('keeps live pricing input and requires real readback when a late save has no matching record (existing: %s)', async existing => {
  const value = props()
  if (existing) value.pricingOverrides = [savedPricing]
  let finish!: () => void
  value.onSavePricingOverride = jest.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve })).mockResolvedValue(undefined)
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: existing ? 'Edit override' : 'Add override' }))
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '3')
  await fireEvent.changeText(screen.getByLabelText(outputLabel), '4')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  await act(async () => {
    screen.getByLabelText(inputLabel).props.onChangeText('7')
    finish()
    await Promise.resolve()
  })
  expect(screen.getByLabelText(inputLabel)).toHaveProp('value', '7')
  expect(screen.getByRole('alert')).toHaveTextContent('settingsWorkspace.conflict')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(value.onSavePricingOverride).toHaveBeenCalledTimes(1)
  const persisted = { ...savedPricing, id: existing ? 'price' : 'created-price', inputPricePerMillion: '9', outputPricePerMillion: '4', sourceRevision: 'v3' }
  await screen.rerender(page({ ...value, pricingOverrides: [persisted] }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.reload' }))
  expect(screen.getByLabelText(inputLabel)).toHaveProp('value', '9')
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '8')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(value.onSavePricingOverride).toHaveBeenLastCalledWith(expect.objectContaining({ id: persisted.id, inputPricePerMillion: '8' }), 'v3')
})

it('blocks repeat submits, editing and cancellation until the save settles; failures retain input for retry', async () => {
  let reject!: (error: Error) => void
  const value = props()
  value.onSavePricingOverride = jest.fn().mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail })).mockResolvedValue(undefined)
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Add override' }))
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '1.25')
  await fireEvent.changeText(screen.getByLabelText(outputLabel), '2.5')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(screen.getByRole('button', { name: 'Saving' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  expect(screen.getByLabelText(inputLabel).props.editable).toBe(false)
  await fireEvent.press(screen.getByRole('button', { name: 'Saving' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }))
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(value.onSavePricingOverride).toHaveBeenCalledTimes(1)
  await act(async () => reject(new Error('disk unavailable')))
  expect(screen.getByRole('alert').props.children).toBe('settingsWorkspace.saveFailed')
  expect(screen.getByLabelText(inputLabel).props.value).toBe('1.25')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(screen.queryByLabelText(inputLabel)).toBeNull()
  expect(value.onSavePricingOverride).toHaveBeenCalledTimes(2)
})

it('deletes the exact displayed pricing revision', async () => {
  const value = props()
  value.pricingOverrides = [{ id: 'price', providerId: 'p', providerLabel: 'Provider', modelId: 'm', modelLabel: 'Model',
    inputPricePerMillion: '1', outputPricePerMillion: '2', currencyLabel: 'USD', sourceRevision: 'displayed-price' }]
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Delete override' }))
  expect(value.onDeletePricingOverride).toHaveBeenCalledWith('price', 'displayed-price')
  expect(value.onSavePricingOverride).not.toHaveBeenCalled()
})

it('requires a history clear confirmation, supports cancellation and shows a disabled pending action', async () => {
  const value = props()
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Clear' }))
  expect(value.onClear).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))
  expect(value.onClear).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'Clear' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Clear usage' }))
  expect(value.onClear).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: 'Clear usage' })).toBeNull()
  await screen.rerender(page({ ...value, clearing: true }))
  const pending = screen.getByRole('button', { name: 'Clearing' })
  expect(pending).toBeDisabled()
  expect(pending.props.busy).toBe(true)
  expect(pending.props.feedbackPhase).toBe('pending')
  await fireEvent.press(pending)
  expect(value.onClear).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: 'Clear usage' })).toBeNull()
  await screen.rerender(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Clear' }))
  expect(screen.getByRole('button', { name: 'Clear usage' })).not.toBeDisabled()
})

it('retires a pending clear confirmation when another page clears that history', async () => {
  const value = props()
  const screen = await render(page({ ...value, historyRevision: 1 }))
  await fireEvent.press(screen.getByRole('button', { name: 'Clear' }))
  expect(screen.getByRole('button', { name: 'Clear usage' })).toBeTruthy()
  await screen.rerender(page({ ...value, historyRevision: 2 }))
  expect(screen.queryByRole('button', { name: 'Clear usage' })).toBeNull()
  expect(value.onClear).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'Clear' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Clear usage' }))
  expect(value.onClear).toHaveBeenCalledTimes(1)
})

it('blocks Web usage export controls without implying an export started or blocking other actions', async () => {
  const value = props()
  const screen = await render(page({ ...value, exportDisabled: true }))
  try {
    expect(screen.getByRole('button', { name: 'CSV' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'JSON' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Exporting' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Clear' })).not.toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'CSV' }))
    await fireEvent.press(screen.getByRole('button', { name: 'JSON' }))
    expect(value.onExport).not.toHaveBeenCalled()
    await screen.rerender(page(value))
    expect(screen.getByRole('button', { name: 'CSV' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'JSON' })).not.toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'CSV' }))
    expect(value.onExport).toHaveBeenCalledWith('csv')
  } finally { await screen.unmount() }
})

it('disables the deleting price actions while leaving other prices available', async () => {
  const value = props()
  const price = { id: 'price', providerId: 'p', providerLabel: 'Provider', modelId: 'm', modelLabel: 'Model',
    inputPricePerMillion: '1', outputPricePerMillion: '2', currencyLabel: 'USD', sourceRevision: 'displayed-price' }
  value.pricingOverrides = [price, { ...price, id: 'other-price', modelId: 'other-model', sourceRevision: 'other-revision' }]
  const screen = await render(page({ ...value, deletingPricingOverrideIds: new Set(['price']) }))
  const remove = screen.getAllByRole('button', { name: 'Delete override' })
  const edit = screen.getAllByRole('button', { name: 'Edit override' })
  expect(remove[0]).toBeDisabled()
  expect(remove[0].props.feedbackPhase).toBe('pending')
  expect(edit[0]).toBeDisabled()
  await fireEvent.press(remove[0])
  await fireEvent.press(edit[0])
  expect(value.onDeletePricingOverride).not.toHaveBeenCalled()
  expect(screen.queryByLabelText(inputLabel)).toBeNull()
  expect(remove[1]).not.toBeDisabled()
  expect(edit[1]).not.toBeDisabled()
  await fireEvent.press(remove[1])
  expect(value.onDeletePricingOverride).toHaveBeenCalledWith('other-price', 'other-revision')
  await screen.rerender(page(value))
  await fireEvent.press(screen.getAllByRole('button', { name: 'Delete override' })[0])
  expect(value.onDeletePricingOverride).toHaveBeenLastCalledWith('price', 'displayed-price')
})

it('preserves dirty values after an external revision, blocks overwriting it and offers reload', async () => {
  const value = props()
  value.pricingOverrides = [{ id: 'price', providerId: 'p', providerLabel: 'Provider', modelId: 'm', modelLabel: 'Model', inputPricePerMillion: '1', outputPricePerMillion: '2', currencyLabel: 'USD', sourceRevision: 'v1' }]
  const screen = await render(page(value))
  await fireEvent.press(screen.getByRole('button', { name: 'Edit override' }))
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '3')
  const latest = { ...value, pricingOverrides: [{ ...value.pricingOverrides[0], inputPricePerMillion: '4', sourceRevision: 'v2' }] }
  await screen.rerender(page(latest))
  expect(screen.getByLabelText(inputLabel).props.value).toBe('3')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(value.onSavePricingOverride).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').props.children).toBe('settingsWorkspace.conflict')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.reload' }))
  expect(screen.getByLabelText(inputLabel).props.value).toBe('4')
  await fireEvent.changeText(screen.getByLabelText(inputLabel), '5')
  await fireEvent.press(screen.getByRole('button', { name: 'Save override' }))
  expect(value.onSavePricingOverride).toHaveBeenCalledWith(expect.objectContaining({ id: 'price', inputPricePerMillion: '5' }), 'v2')
})

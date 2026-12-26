import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { useImperativeHandle } from 'react'
import { Platform, type View, type ViewProps } from 'react-native'
import { router } from 'expo-router'
import { notifyUsageStatisticsInvalidated } from '@/bootstrap/usageStatisticsInvalidation'
import type { UsageRecordPageRequest, UsageStatisticsSnapshot } from '@/modules/diagnostics'
import { summarizeUsageRecords } from '@/modules/diagnostics/application/usageSummary'
import { ProviderLocalUsage } from './ProviderLocalUsage'

const mockLoad = jest.fn<Promise<UsageStatisticsSnapshot>, [UsageRecordPageRequest]>()
let mockFocus: { ownerDocument: { body: object; activeElement: object }; trigger: object } | undefined
jest.mock('expo-router', () => ({ router: { push: jest.fn() },
  useFocusEffect: (callback: () => unknown) => require('react').useEffect(callback, [callback]),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text }))
jest.mock('@/components/settings/SettingsEditBoundary', () => ({ useSettingsLeave: () => async (action: () => void) => action() }))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({ loadUsageStatistics: (request: UsageRecordPageRequest) => mockLoad(request) }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text } = require('react-native')
  const { useLayoutEffect } = require('react')
  return { IslePressable: Pressable, IsleButton: ({ label, ...props }: any) => {
    useLayoutEffect(() => () => {
      const focus = mockFocus
      if (focus && focus.ownerDocument.activeElement === focus.trigger) focus.ownerDocument.activeElement = focus.ownerDocument.body
    }, [])
    return <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>
  } }
})

const empty: UsageStatisticsSnapshot = { summary: summarizeUsageRecords([]), trends: [], providers: [], models: [], conversations: [],
  records: { records: [], hasMore: false, total: 0 }, requests: { requests: [], hasMore: false, total: 0 } }
beforeEach(() => { jest.clearAllMocks(); mockLoad.mockReset(); mockFocus = undefined })
afterEach(() => jest.restoreAllMocks())

it('refreshes local usage after clearing only while the panel is active', async () => {
  mockLoad.mockResolvedValueOnce(empty).mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(empty)
  const view = await render(<ProviderLocalUsage providerId="connection" active />)
  await view.findByText('usage.emptyTitle')
  await act(() => notifyUsageStatisticsInvalidated())
  expect(await view.findByText('usage.loadFailed')).toBeTruthy()
  expect(view.queryByText('usage.emptyTitle')).toBeNull()
  await view.rerender(<ProviderLocalUsage providerId="connection" active={false} />)
  await act(() => notifyUsageStatisticsInvalidated())
  expect(mockLoad).toHaveBeenCalledTimes(2)
  await view.rerender(<ProviderLocalUsage providerId="connection" active />)
  expect(await view.findByText('usage.emptyTitle')).toBeTruthy()
  expect(mockLoad).toHaveBeenCalledTimes(3)
})

it.each([0, 8_640_000_000_000_000, 8_640_000_000_000_001])('shows a usable local usage date for stored timestamp %s while retaining the exact request', async time => {
  const saved: UsageStatisticsSnapshot = { ...empty, requests: { total: 1, hasMore: false, requests: [{
    reference: { kind: 'request', id: 'request%2Fpart' }, occurredAt: time, completedAt: time, originalProviderId: 'connection%2Fpart',
    originalModel: 'Recorded model', providerId: 'connection%2Fpart', providerName: 'Recorded connection', requestedModel: 'Recorded model',
    status: 'success', operationSource: 'chat', attemptCount: 1, retryCount: 0, failoverCount: 0, summary: empty.summary,
  }] } }
  const before = JSON.stringify(saved)
  mockLoad.mockResolvedValue(saved)
  const view = await render(<ProviderLocalUsage providerId="connection%2Fpart" active />)
  try {
    const row = await view.findByTestId('provider-recent-request-request%2Fpart')
    const expected = time > 8_640_000_000_000_000 ? '—' : new Date(time).toLocaleString('en')
    expect(within(row).getByText(`${expected} · usage.costNotReported`)).toBeVisible()
    expect(view.queryByText('Invalid Date', { exact: false })).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
    await fireEvent.press(row)
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/request/[id]', params: {
      id: 'request%252Fpart', kind: 'request', returnTo: 'provider', providerId: 'connection%252Fpart',
    } })
    expect(mockLoad).toHaveBeenCalledTimes(1)
    expect(mockLoad).toHaveBeenLastCalledWith(expect.objectContaining({ filter: expect.objectContaining({ providerIds: ['connection%2Fpart'] }) }))
    expect(JSON.stringify(saved)).toBe(before)
  } finally { await view.unmount() }
})

it.each([
  { name: 'keyboard success', platform: 'web', focused: true, outcome: 'success', event: { type: 'keyup' } },
  { name: 'keyboard failure', platform: 'web', focused: true, outcome: 'failure', event: { type: 'keyup' } },
  { name: 'assistive click', platform: 'web', focused: true, outcome: 'success', event: { type: 'click', detail: 0 } },
  { name: 'another control focused', platform: 'web', focused: false, outcome: 'success', event: { type: 'click', detail: 1 } },
  { name: 'native retry', platform: 'android', focused: true, outcome: 'success', event: { type: 'click', detail: 0 } },
] as const)('keeps focus within local usage without taking another control focus: $name', async ({ platform, focused, outcome, event }) => {
  jest.replaceProperty(Platform, 'OS', platform)
  const body = {}, outside = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { ownerDocument }
  mockFocus = { ownerDocument, trigger }
  const title = { ownerDocument, focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function Heading({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    useImperativeHandle(ref, () => title as unknown as View)
    return <OriginalView {...props} />
  }
  jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.accessibilityRole === 'header' ? <Heading {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  let resolve!: (value: UsageStatisticsSnapshot) => void
  let reject!: (error: Error) => void
  mockLoad.mockRejectedValueOnce(new Error('Synthetic local read failure'))
    .mockReturnValueOnce(new Promise((complete, fail) => { resolve = complete; reject = fail }))
  const view = await render(<ProviderLocalUsage providerId="connection%2Fpart" active />)
  const retry = await view.findByRole('button', { name: 'common.retry' })
  ownerDocument.activeElement = focused ? trigger : outside
  await fireEvent(retry, 'press', { currentTarget: trigger, nativeEvent: event })
  await waitFor(() => expect(mockLoad).toHaveBeenCalledTimes(2))
  const transfer = platform === 'web' && focused
  expect(view.getByRole('header')).toHaveProp('tabIndex', -1)
  expect(title.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
  expect(ownerDocument.activeElement).toBe(transfer ? title : focused ? body : outside)
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
  expect(view.getByRole('button', { name: 'usage.viewConnectionUsage' })).toBeTruthy()
  expect(mockLoad).toHaveBeenLastCalledWith(expect.objectContaining({
    filter: expect.objectContaining({ providerIds: ['connection%2Fpart'] }), limit: 5,
  }))
  await act(() => outcome === 'success' ? resolve(empty) : reject(new Error('Synthetic retry failure')))
  if (outcome === 'success') await view.findByText('usage.emptyTitle')
  else expect(await view.findByRole('button', { name: 'common.retry' })).toBeTruthy()
  expect(title.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
  expect(ownerDocument.activeElement).toBe(transfer ? title : focused ? body : outside)
})

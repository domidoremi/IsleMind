import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { BackHandler, Platform } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { IsleButton } from '@/components/ui/isle'
import type { UsageExecutionDetail, UsageRecord } from '@/modules/diagnostics'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import { buildUsageRecordFilter, parseUsageRoute } from '@/presentation/features/settings/usageNavigation'
import { useSettingsStore } from '@/store/settingsStore'
import { UsageExecutionDetailScreen } from './UsageExecutionDetailScreen'
import { notifyUsageStatisticsInvalidated } from '@/bootstrap/usageStatisticsInvalidation'

const mockPush = jest.fn(), mockReplace = jest.fn(), mockBack = jest.fn(), mockToast = jest.fn()
let mockHasBack = false, mockFocused = true
let mockTitle: ReturnType<typeof webFocusHost>['title'] | undefined
const initialProviders = useSettingsStore.getState().providers
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('expo-router', () => ({ router: { push: (...args: unknown[]) => mockPush(...args), replace: (...args: unknown[]) => mockReplace(...args),
  back: () => mockBack(), canGoBack: () => mockHasBack },
  useFocusEffect: (callback: () => unknown) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children, onBack, titleRef }: any) => {
  const { View, Pressable, Text } = require('react-native')
  const { useImperativeHandle } = require('react') as typeof import('react')
  useImperativeHandle(titleRef, () => mockTitle, [])
  return <View><Pressable testID="page-back" onPress={onBack}><Text>Back</Text></Pressable>{children}</View>
} }))
jest.mock('@/components/ui/isle', () => {
  const actual = jest.requireActual<typeof import('@/components/ui/isle')>('@/components/ui/isle')
  return { ...actual, useIsleDialog: () => ({ toast: mockToast }),
    IsleButton: jest.fn((props: import('@/components/ui/isle').IsleButtonProps) => <actual.IsleButton {...props} />),
  }
})
const attempt = (id: string, overrides: Partial<UsageRecord> = {}): UsageRecord => ({
  schema: 'islemind.usage-record.v1', id, attemptIdentity: id, occurredAt: 100, completedAt: 200,
  providerId: 'original', providerName: 'Connection at execution', requestedModel: 'selected', upstreamModel: 'upstream',
  operationSource: 'chat', dataSource: 'live-provider', measurementSource: 'unavailable', status: 'limited',
  durationMs: 100, attempt: 0, attemptReason: 'initial', tokens: {}, costProvenance: 'unavailable', conversationId: 'conversation',
  execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'request', requestStartedAt: 50, messageId: 'old-answer' },
  ...overrides,
})
function detail(records?: UsageRecord[]): UsageExecutionDetail {
  // Use the diagnostics owner projections instead of a second UI counting implementation.
  const { projectUsageRequests } = require('@/modules/diagnostics/application/usageRequests')
  const { summarizeUsageRecords } = require('@/modules/diagnostics/application/usageSummary')
  const attempts = records ?? [attempt('first', { errorCode: 'rate_limit' }), attempt('backup', {
    providerId: 'backup', providerName: 'Recorded fallback connection', upstreamModel: 'fallback', requestedModel: 'fallback',
    originalProviderId: 'original', originalModel: 'selected', status: 'success', attemptReason: 'fallback', occurredAt: 300, completedAt: 500,
  })]
  return { reference: { kind: 'request', id: 'request' }, requests: projectUsageRequests(attempts), attempts,
    summary: summarizeUsageRecords(attempts), truncated: false }
}
beforeEach(() => { jest.clearAllMocks(); mockHasBack = false; mockFocused = true; mockTitle = undefined })
afterEach(() => { useSettingsStore.setState({ providers: initialProviders }); jest.mocked(Clipboard.setStringAsync).mockReset(); jest.restoreAllMocks() })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail })
  return { promise, resolve, reject }
}

async function renderCopySummaryScreen() {
  const value = detail(), loader = jest.fn(async () => value)
  const view = await render(<UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={loader} />)
  await view.findByTestId('usage-execution-detail')
  return view
}

function summaryCopyHandler(view: Awaited<ReturnType<typeof render>>): () => void {
  expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeTruthy()
  const handler = jest.mocked(IsleButton).mock.calls.filter(([props]) => props.label === 'usage.copyRedactedSummary').pop()?.[0].onPress
  if (!handler) throw new Error('Summary copy handler is unavailable')
  return handler as () => void
}

it('blocks same-tick Web summary copies without replay or failure feedback', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const view = await renderCopySummaryScreen()
  try {
    const copy = summaryCopyHandler(view)
    await act(() => { copy(); copy() })
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith(expect.stringContaining('usage.requestDetail'))
    expect(isWebClipboardWritePending()).toBe(true)
    const button = view.getByRole('button', { name: 'usage.copyRedactedSummary' })
    expect(button).toBeDisabled()
    expect(button.props.accessibilityState.busy).toBe(true)
    expect(mockToast).not.toHaveBeenCalled()

    await act(async () => { pending.resolve(true); await pending.promise })
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1))
    expect(mockToast).toHaveBeenCalledWith({ title: 'common.copied', tone: 'mint' })
    expect(isWebClipboardWritePending()).toBe(false)
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeEnabled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' }).props.accessibilityState.busy).toBe(false)
    expect(write).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise })
    await view.unmount()
  }
})

it('ignores an older summary handler while an external Web write owns the clipboard across remounts', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  let view = await renderCopySummaryScreen()
  let external: Promise<boolean> | undefined
  try {
    const copy = summaryCopyHandler(view)
    await act(() => { external = writeClipboardText('Another source') })
    expect(isWebClipboardWritePending()).toBe(true)
    await act(() => copy())
    expect(write).toHaveBeenCalledTimes(1)
    expect(mockToast).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeDisabled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' }).props.accessibilityState.busy).toBe(true)

    await view.unmount()
    view = await renderCopySummaryScreen()
    const button = view.getByRole('button', { name: 'usage.copyRedactedSummary' })
    expect(button).toBeDisabled()
    expect(button.props.accessibilityState.busy).toBe(true)
    await fireEvent.press(button)
    await act(() => summaryCopyHandler(view)())
    expect(write).toHaveBeenCalledTimes(1)
    expect(mockToast).not.toHaveBeenCalled()

    await act(async () => { pending.resolve(true); await external })
    await act(() => copy())
    expect(write).toHaveBeenCalledTimes(1)
    expect(isWebClipboardWritePending()).toBe(false)
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeEnabled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' }).props.accessibilityState.busy).toBe(false)
    expect(mockToast).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1))
    expect(mockToast).toHaveBeenCalledWith({ title: 'common.copied', tone: 'mint' })
    expect(write).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await view.unmount()
  }
})

it.each(['web', 'android', 'ios'] as const)('ignores an unmounted summary handler on %s', async runtime => {
  jest.replaceProperty(Platform, 'OS', runtime)
  const write = jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  const view = await renderCopySummaryScreen()
  const copy = summaryCopyHandler(view)
  await view.unmount()

  await act(() => copy())
  expect(write).not.toHaveBeenCalled()
  expect(isWebClipboardWritePending()).toBe(false)
})

it('keeps a Web summary write owned after its initiating screen unmounts', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  let view = await renderCopySummaryScreen()
  try {
    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    expect(isWebClipboardWritePending()).toBe(true)
    await view.unmount()
    view = await renderCopySummaryScreen()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeDisabled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' }).props.accessibilityState.busy).toBe(true)
    await act(() => summaryCopyHandler(view)())
    expect(write).toHaveBeenCalledTimes(1)

    await act(async () => { pending.resolve(true); await pending.promise })
    expect(isWebClipboardWritePending()).toBe(false)
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeEnabled()
    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise })
    await view.unmount()
  }
})

it.each(['false', 'reject'] as const)('releases a failed Web summary copy and permits a fresh retry after %s', async outcome => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const view = await renderCopySummaryScreen()
  try {
    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeDisabled()
    await act(async () => {
      if (outcome === 'reject') pending.reject(new Error('Clipboard unavailable'))
      else pending.resolve(false)
      await pending.promise.catch(() => undefined)
    })
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1))
    expect(mockToast).toHaveBeenCalledWith({ title: 'chat.clipboardUnavailable', tone: 'danger' })
    expect(isWebClipboardWritePending()).toBe(false)
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeEnabled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' }).props.accessibilityState.busy).toBe(false)

    await fireEvent.press(view.getByRole('button', { name: 'usage.copyRedactedSummary' }))
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2))
    expect(mockToast).toHaveBeenLastCalledWith({ title: 'common.copied', tone: 'mint' })
    expect(write).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise.catch(() => undefined) })
    await view.unmount()
  }
})

it.each(['android', 'ios'] as const)('preserves concurrent native summary copies on %s', async runtime => {
  jest.replaceProperty(Platform, 'OS', runtime)
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const view = await renderCopySummaryScreen()
  try {
    const copy = summaryCopyHandler(view)
    await act(() => { copy(); copy() })
    expect(write).toHaveBeenCalledTimes(2)
    expect(isWebClipboardWritePending()).toBe(false)
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' })).toBeEnabled()
    expect(view.getByRole('button', { name: 'usage.copyRedactedSummary' }).props.accessibilityState.busy).toBe(false)
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1))
    await act(async () => { pending.resolve(true); await pending.promise })
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2))
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise })
    await view.unmount()
  }
})

function webFocusHost() {
  jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}
  const ownerDocument = { body, activeElement: body }
  const title = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  const trigger = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = trigger }), scrollIntoView: jest.fn() }
  mockTitle = title
  return { ownerDocument, title, trigger }
}

it.each([
  { name: 'keyboard', event: { type: 'keyup' }, focus: 'trigger' },
  { name: 'assistive click', event: { type: 'click', detail: 0 }, focus: 'trigger' },
  { name: 'pointer', event: { type: 'click', detail: 1 }, focus: 'title' },
  { name: 'removed control', event: { type: 'keyup' }, focus: 'title' },
  { name: 'other control has focus', event: { type: 'keyup' }, focus: 'other' },
] as const)('restores the appropriate Web control after return: $name', async ({ name, event, focus }) => {
  const { ownerDocument, title, trigger } = webFocusHost()
  const value = detail(), params = {}, loader = jest.fn(async () => value)
  const tree = () => <UsageExecutionDetailScreen reference={value.reference} params={params} loadDetail={loader} />
  const view = await render(tree())
  await waitFor(() => expect(ownerDocument.activeElement).toBe(title))
  await fireEvent.press(view.getByTestId('usage-request-details-request-request'))
  await fireEvent(view.getByRole('button', { name: 'usage.connectionUsage' }), 'press', { nativeEvent: event, currentTarget: trigger })
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/settings/usage', params: { providerId: 'backup', view: 'requests', returnTo: 'settings' } })
  mockFocused = false
  await view.rerender(tree())
  const other = {}
  ownerDocument.activeElement = name === 'other control has focus' ? other : ownerDocument.body
  if (name === 'removed control') trigger.isConnected = false
  mockFocused = true
  await view.rerender(tree())
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())) })

  expect(ownerDocument.activeElement).toBe({ trigger, title, other }[focus])
  expect(trigger.scrollIntoView).toHaveBeenCalledTimes(focus === 'trigger' ? 1 : 0)
  expect(view.getByTestId('usage-request-details-request-request').props.accessibilityState.expanded).toBe(true)
  expect(loader).toHaveBeenCalledTimes(1)
})

it('restores the Web trigger after an interrupted return', async () => {
  const { ownerDocument, title, trigger } = webFocusHost()
  const value = detail(), params = {}, loader = jest.fn(async () => value)
  const tree = () => <UsageExecutionDetailScreen reference={value.reference} params={params} loadDetail={loader} />
  const view = await render(tree())
  await waitFor(() => expect(ownerDocument.activeElement).toBe(title))
  await fireEvent.press(view.getByTestId('usage-request-details-request-request'))
  await fireEvent(view.getByRole('button', { name: 'usage.connectionUsage' }), 'press', {
    nativeEvent: { type: 'keyup' }, currentTarget: trigger,
  })

  async function setFocus(focused: boolean) {
    mockFocused = focused
    await view.rerender(tree())
  }
  await setFocus(false)
  ownerDocument.activeElement = ownerDocument.body

  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback)
    return frameId
  })
  jest.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => {
    if (id != null) frames.delete(id)
  })
  await setFocus(true)
  expect(frames.size).toBeGreaterThan(0)
  await setFocus(false)
  expect(frames.size).toBe(0)
  await setFocus(true)
  await act(() => {
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach(callback => callback(0))
  })
  expect(trigger.focus).toHaveBeenCalledTimes(1)
  expect(ownerDocument.activeElement).toBe(trigger)
  expect(loader).toHaveBeenCalledTimes(1)
})

it('shows recorded attempts and failure reasons before details, and opens the exact original answer without adopting a version', async () => {
  const value = detail(), loader = jest.fn(async () => value)
  const view = await render(<UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={loader} />)
  await waitFor(() => expect(view.getByTestId('usage-execution-detail')).toBeTruthy())
  expect(view.getByTestId('usage-attempt-record-first')).toHaveTextContent(/rate_limit/)
  expect(view.getByTestId('usage-attempt-record-backup')).toHaveTextContent(/Recorded fallback connection/)
  expect(view.queryByTestId('usage-request-detail')).toBeNull()
  await fireEvent.press(view.getByTestId('usage-open-message-request-request'))
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'conversation', messageId: 'old-answer', returnTo: 'settings' } })
  await fireEvent.press(view.getByTestId('usage-request-details-request-request'))
  expect(view.getByTestId('usage-detail-value-provider')).toHaveTextContent('Recorded fallback connection')
  expect(view.getByTestId('usage-detail-value-original-provider')).toHaveTextContent('Connection at execution')
  expect(view.getByTestId('usage-detail-value-total')).toHaveTextContent('—')
  expect(loader).toHaveBeenCalledTimes(1)
})

it.each([0, 8_640_000_000_000_000, 8_640_000_000_000_001])('shows usable request and attempt dates for stored timestamp %s without changing the ledger', async time => {
  const { projectUsageRequests } = require('@/modules/diagnostics/application/usageRequests')
  const { summarizeUsageRecords } = require('@/modules/diagnostics/application/usageSummary')
  const attempts = [attempt('dated', { occurredAt: time, completedAt: time,
    execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'request', requestStartedAt: time } })]
  const value: UsageExecutionDetail = { reference: { kind: 'request', id: 'request' }, attempts,
    requests: projectUsageRequests(attempts), summary: summarizeUsageRecords(attempts), truncated: false }
  const before = JSON.stringify(value)
  const expected = time > 8_640_000_000_000_000 ? '—' : new Date(time).toLocaleString('en')
  const loader = jest.fn(async () => value)
  const view = await render(<UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={loader} />)
  try {
    const card = await view.findByTestId('usage-request-request-request')
    expect(within(card).getAllByText(expected).length).toBeGreaterThan(0)
    expect(view.queryByText('Invalid Date')).toBeNull()
    const disclosure = view.getByTestId('usage-request-details-request-request')
    await fireEvent.press(disclosure)
    const requestDetails = view.getByTestId('usage-request-detail')
    expect(within(requestDetails).getAllByText(expected).length).toBeGreaterThan(0)
    expect(within(requestDetails).queryByText('Invalid Date')).toBeNull()
    await fireEvent.press(view.getByTestId('usage-attempt-1'))
    const attemptFields = within(view.getByTestId('usage-attempt-record-dated'))
    expect(attemptFields.getByTestId('usage-detail-value-start')).toHaveTextContent(expected)
    expect(attemptFields.getByTestId('usage-detail-value-end')).toHaveTextContent(expected)
    expect(disclosure.props.accessibilityState.expanded).toBe(true)
    expect(view.queryAllByText('Invalid Date')).toHaveLength(0)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(loader).toHaveBeenCalledWith({ kind: 'request', id: 'request' }, expect.objectContaining({ aborted: false }))
    expect(JSON.stringify(value)).toBe(before)
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockReplace).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('keeps the UTC calendar month on the request, every attempt and the cold return to usage', async () => {
  const endAt = Date.UTC(2024, 2, 1)
  const execution = { schema: 'islemind.request-execution.v1', logicalRequestId: 'request', requestStartedAt: endAt - 5000 } as const
  const value = detail([
    attempt('first', { execution, occurredAt: endAt - 4000, completedAt: endAt - 3000 }),
    attempt('retry', { execution, occurredAt: endAt - 2000, completedAt: endAt - 1000, status: 'success', attempt: 1 }),
  ])
  const snapshot = { range: 'last-month-utc', startAt: String(Date.UTC(2024, 1, 1)), endAt: String(endAt), view: 'requests', offset: '100' }
  const view = await render(<UsageExecutionDetailScreen reference={value.reference}
    params={{ ...snapshot, returnTo: 'usage' }} loadDetail={async () => value} />)
  const utc = (time: number) => `${new Date(time).toLocaleString('en', { timeZone: 'UTC' })} UTC`
  const card = within(await view.findByTestId('usage-request-request-request'))
  expect(card.getByText(utc(execution.requestStartedAt))).toBeVisible()
  await fireEvent.press(card.getByTestId('usage-request-details-request-request'))
  expect(within(card.getByTestId('usage-request-detail')).getByText(utc(execution.requestStartedAt))).toBeVisible()
  for (const [index, record] of value.attempts.entries()) {
    await fireEvent.press(card.getByTestId(`usage-attempt-${index + 1}`))
    const fields = within(card.getByTestId(`usage-attempt-record-${record.id}`))
    expect(fields.getByTestId('usage-detail-value-start')).toHaveTextContent(utc(record.occurredAt))
    expect(fields.getByTestId('usage-detail-value-end')).toHaveTextContent(utc(record.completedAt))
  }
  await fireEvent.press(view.getByTestId('page-back'))
  expect(mockReplace).toHaveBeenCalledWith({ pathname: '/settings/usage', params: expect.objectContaining(snapshot) })
})

it('only labels valid times on explicit usage calendar routes, even when the loaded detail is retained', async () => {
  const value = detail([attempt('dated', { completedAt: 8_640_000_000_000_001 })])
  const loader = jest.fn(async () => value)
  const page = (range: string, returnTo: string) => <UsageExecutionDetailScreen reference={value.reference}
    params={{ range, returnTo }} loadDetail={loader} />
  const view = await render(page('today-utc', 'usage'))
  await fireEvent.press(await view.findByTestId('usage-attempt-1'))
  expect(view.getByTestId('usage-detail-value-start')).toHaveTextContent(/ UTC$/)
  expect(view.getByTestId('usage-detail-value-end')).toHaveTextContent(/^—$/)
  for (const [range, returnTo] of [['7d', 'usage'], ['today-utc', 'provider'], ['today-utc', 'chat']]) {
    await view.rerender(page(range, returnTo))
    expect(view.queryAllByText(/ UTC$/)).toHaveLength(0)
    expect(view.getByTestId('usage-detail-value-start')).toHaveTextContent(new Date(value.attempts[0].occurredAt).toLocaleString('en'))
  }
  expect(loader).toHaveBeenCalledTimes(1)
})

it('identifies each recorded group on the same connection without guessing from the current preferred key', async () => {
  const secret = 'synthetic-key-value-for-local-test'
  useSettingsStore.setState({ providers: [{ id: 'original', type: 'openai', name: 'Same connection', apiKey: '', enabled: true, models: ['upstream'],
    credentialSelection: { strategy: 'balanced', preferredGroupId: 'group-b' },
    credentialGroups: [
      { id: 'group-a', label: 'First key', apiKey: 'synthetic-a', enabled: false },
      { id: 'group-b', label: 'Backup key', apiKey: 'synthetic-b', enabled: true },
      { id: 'group-unsafe', label: `Private ${secret}`, apiKey: secret, enabled: true },
    ],
  }, { id: 'unrelated', type: 'openai', name: 'Other connection', apiKey: '', enabled: true, models: [],
    credentialGroups: [{ id: 'deleted-group-id', label: 'Wrong connection group', enabled: true }],
  }] })
  const value = detail()
  const attempts = [attempt('first', { credentialGroupId: 'group-a' }),
    attempt('backup', { credentialGroupId: 'group-b', attemptReason: 'fallback', status: 'success' }),
    attempt('deleted', { credentialGroupId: 'deleted-group-id' }), attempt('private', { credentialGroupId: 'group-unsafe' }), attempt('legacy')]
  const { projectUsageRequests } = require('@/modules/diagnostics/application/usageRequests')
  const stored = { ...value, attempts, requests: projectUsageRequests(attempts) }
  const view = await render(<UsageExecutionDetailScreen reference={stored.reference} params={{}} loadDetail={async () => stored} />)
  await waitFor(() => expect(view.getByTestId('usage-attempt-record-first')).toBeTruthy())
  for (const [index, id, label] of [
    ['1', 'first', 'First key'], ['2', 'backup', 'Backup key'],
    ['3', 'deleted', 'usage.credentialGroupNameUnavailable'], ['4', 'private', 'usage.credentialGroupNameUnavailable'],
  ]) {
    await fireEvent.press(view.getByTestId(`usage-attempt-${index}`))
    const fields = within(view.getByTestId(`usage-attempt-record-${id}`)).getByTestId('usage-detail-group-route')
    expect(within(fields).getByTestId('usage-detail-value-credential-group')).toHaveTextContent(label)
  }
  await fireEvent.press(view.getByTestId('usage-attempt-5'))
  expect(within(view.getByTestId('usage-attempt-record-legacy')).queryByTestId('usage-detail-value-credential-group')).toBeNull()
  expect(view.queryByText(secret, { exact: false })).toBeNull()
  expect(view.queryByText('deleted-group-id', { exact: false })).toBeNull()
  expect(view.queryByText('Wrong connection group')).toBeNull()
})

it('groups interleaved attempts once per detail, keeping legacy IDs and retry order separate', async () => {
  const { projectUsageRequests } = require('@/modules/diagnostics/application/usageRequests')
  const { summarizeUsageRecords } = require('@/modules/diagnostics/application/usageSummary')
  const routingPlan = { id: 'plan', name: 'Daily', primaryProviderId: 'original', primaryModel: 'selected' }
  const execution = { schema: 'islemind.request-execution.v1' as const, logicalRequestId: 'shared',
    responseExecutionId: 'answer', requestStartedAt: 50, routingPlan }
  const first = attempt('start', { execution })
  const attempts = [
    first,
    attempt('other', { execution: { ...execution, logicalRequestId: 'second' } }),
    attempt('shared', { execution: undefined }),
    attempt('retry', { execution, attemptReason: 'retry', attempt: 1, occurredAt: 210, completedAt: 250 }),
  ]
  const value: UsageExecutionDetail = { reference: { kind: 'response', id: 'answer' }, attempts,
    requests: projectUsageRequests(attempts), summary: summarizeUsageRecords(attempts), truncated: false }
  const readFirst = jest.fn(() => first)
  Object.defineProperty(attempts, 0, { get: readFirst })
  const loader = jest.fn(async () => value)
  const tree = () => <UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={loader} />
  const screen = await render(tree())
  const shared = within(await screen.findByTestId('usage-request-request-shared'))
  expect(within(shared.getByTestId('usage-attempt-record-start')).getByTestId('usage-attempt-1')).toBeVisible()
  expect(within(shared.getByTestId('usage-attempt-record-retry')).getByTestId('usage-attempt-2')).toBeVisible()
  expect(shared.queryByTestId('usage-attempt-record-shared')).toBeNull()
  expect(within(screen.getByTestId('usage-request-attempt-shared')).getByTestId('usage-attempt-record-shared')).toBeVisible()
  expect(within(screen.getByTestId('usage-request-request-second')).getByTestId('usage-attempt-record-other')).toBeVisible()
  expect(screen.getAllByText('routing.receipt')).toHaveLength(1)
  expect(readFirst).toHaveBeenCalledTimes(1)
  await screen.rerender(tree())
  expect(loader).toHaveBeenCalledTimes(1)
  expect(readFirst).toHaveBeenCalledTimes(1)
})

it('keeps every request attached to its own conversation and never guesses a missing message ID', async () => {
  const value = detail()
  value.requests = [...value.requests, { ...value.requests[0], reference: { kind: 'attempt', id: 'historical' }, conversationId: 'second', messageId: undefined }]
  const view = await render(<UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={async () => value} />)
  await waitFor(() => expect(view.getByTestId('usage-open-message-attempt-historical')).toBeTruthy())
  await fireEvent.press(view.getByTestId('usage-open-message-attempt-historical'))
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'second', returnTo: 'settings' } })
})

it('retains the explicit message identity for cold returns, while stack returns preserve the mounted source page', async () => {
  const value = detail(), loader = jest.fn(async () => value)
  const view = await render(<UsageExecutionDetailScreen reference={value.reference}
    params={{ conversationId: 'conversation', messageId: 'old-answer', returnTo: 'chat' }} loadDetail={loader} />)
  await fireEvent.press(view.getByTestId('page-back'))
  expect(mockReplace).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'conversation', messageId: 'old-answer' } })
  mockHasBack = true
  await fireEvent.press(view.getByTestId('page-back'))
  expect(mockBack).toHaveBeenCalledTimes(1)
  expect(mockReplace).toHaveBeenCalledTimes(1)
})

it('returns a usage detail link to the same exact all model, anchored window and request page', async () => {
  const value = detail()
  const params = { modelId: 'all', providerId: 'backup', range: '7d', startAt: '1', endAt: '1500', view: 'requests', offset: '100', returnTo: 'usage' }
  const view = await render(<UsageExecutionDetailScreen reference={value.reference} params={params} loadDetail={async () => value} />)
  await fireEvent.press(view.getByTestId('page-back'))
  expect(mockReplace).toHaveBeenCalledWith({ pathname: '/settings/usage', params: expect.objectContaining({
    modelId: 'all', providerId: 'backup', range: '7d', startAt: '1', endAt: '1500', view: 'requests', offset: '100',
  }) })
  const restored = parseUsageRoute(mockReplace.mock.calls[0][0].params)
  expect(buildUsageRecordFilter(restored.filters, 2000)).toEqual({
    models: ['all'], providerIds: ['backup'], startAt: 1, endAt: 1500, includeEstimated: false,
  })
})

it('cancels superseded detail reads and ignores results arriving after a switch', async () => {
  const first = detail()
  const next = { kind: 'attempt', id: first.reference.id } as const
  const stale = deferred<UsageExecutionDetail>()
  const pending = deferred<UsageExecutionDetail>()
  const loader = jest.fn<Promise<UsageExecutionDetail>, [UsageExecutionDetail['reference'], AbortSignal?]>()
    .mockReturnValueOnce(stale.promise).mockReturnValueOnce(pending.promise)
  const view = await render(<UsageExecutionDetailScreen reference={first.reference} params={{}} loadDetail={loader} />)
  const signal = loader.mock.calls[0][1]
  expect(signal?.aborted).toBe(false)
  await view.rerender(<UsageExecutionDetailScreen reference={next} params={{}} loadDetail={loader} />)
  expect(signal?.aborted).toBe(true)
  expect(loader.mock.calls[1][1]?.aborted).toBe(false)
  await act(() => stale.resolve(first))
  expect(view.queryByTestId('usage-execution-detail')).toBeNull()
  expect(view.getByText('common.loading')).toBeVisible()
  await view.unmount()
  expect(loader.mock.calls[1][1]?.aborted).toBe(true)
  await act(() => pending.reject(new Error('Closed detail')))
})

it('hides a retained detail immediately after history clear and rejects its old copy handler', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const saved = detail()
  const pending = deferred<UsageExecutionDetail | undefined>()
  const loader = jest.fn().mockResolvedValueOnce(saved).mockReturnValueOnce(pending.promise)
  const view = await render(<UsageExecutionDetailScreen reference={saved.reference} params={{}} loadDetail={loader} />)
  await view.findByTestId('usage-execution-detail')
  const staleCopy = summaryCopyHandler(view)
  await act(() => { notifyUsageStatisticsInvalidated(); staleCopy() })
  expect(view.queryByTestId('usage-execution-detail')).toBeNull()
  expect(view.getByText('common.loading')).toBeTruthy()
  await act(() => staleCopy())
  expect(jest.mocked(Clipboard.setStringAsync)).not.toHaveBeenCalled()
  await act(() => pending.resolve(undefined))
  await waitFor(() => expect(view.getByText('usage.detailUnavailable')).toBeTruthy())
  expect(loader).toHaveBeenCalledTimes(2)
})

it('cancels a covered detail read on clear and ignores late data after a failed reload', async () => {
  const saved = detail()
  const pending = deferred<UsageExecutionDetail>()
  const loader = jest.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('Local read failed')).mockResolvedValueOnce(undefined)
  const view = await render(<UsageExecutionDetailScreen reference={saved.reference} params={{}} loadDetail={loader} />)
  mockFocused = false
  const signal = loader.mock.calls[0][1]
  await act(() => notifyUsageStatisticsInvalidated())
  expect(signal.aborted).toBe(true)
  await act(() => pending.resolve(saved))
  expect(view.queryByTestId('usage-execution-detail')).toBeNull()
  expect(view.getByText('usage.loadFailed')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.getByText('usage.detailUnavailable')).toBeTruthy()
})

it('keeps retry, missing records and truncated results explicit', async () => {
  const value = { ...detail(), truncated: true }, loader = jest.fn().mockRejectedValueOnce(Error('local read')).mockResolvedValueOnce(value)
  const view = await render(<UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={loader} />)
  await waitFor(() => expect(view.getByText('usage.loadFailed')).toBeTruthy())
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(view.getByText('usage.detailTruncated')).toBeTruthy())
  expect(view.getByText('usage.detailTruncated').props.accessibilityRole).toBe('alert')
  await view.rerender(<UsageExecutionDetailScreen params={{}} loadDetail={loader} />)
  expect(view.getByText('usage.detailUnavailable')).toBeTruthy()
  expect(loader).toHaveBeenCalledTimes(2)
})

it('releases the Android back listener when another screen covers the request', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const remove = jest.fn(), listener = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove })
  const value = detail(), loader = jest.fn(async () => value)
  const tree = () => <UsageExecutionDetailScreen reference={value.reference} params={{}} loadDetail={loader} />
  const view = await render(tree())
  expect(listener).toHaveBeenCalledWith('hardwareBackPress', expect.any(Function))
  mockFocused = false
  await act(() => view.rerender(tree()))
  expect(remove).toHaveBeenCalled()
})

import { act, fireEvent, render } from '@testing-library/react-native'
import { AppState, Linking, type AppStateStatus } from 'react-native'
import { IsleButton } from '@/components/ui/isle'
import { ContentReportScreen } from './ContentReportScreen'
import { ContentReportError, prepareContentReport, type ContentReporting } from '@/modules/conversations'
import type { BrowserLeave } from '@/presentation/app-shell/browserLeaveGuards'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = jest.requireActual('@/theme/colors').getColors('dark', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isLiquidGlass: false }
} }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => {
  const React = require('react')
  const { View } = require('react-native')
  return { ThemeDetailFrame: ({ children, contextLabel }: { children: React.ReactNode, contextLabel?: string }) =>
    React.createElement(View, { accessibilityLabel: contextLabel }, children) }
})
jest.mock('@/modules/conversations', () => jest.requireActual('@/modules/conversations/application/contentReport'))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  const React = require('react')
  return {
    useIsleDialog: () => mockDialog,
    IslePressable: Pressable,
    IsleInput: TextInput,
    IsleButton: jest.fn(({ label, ...props }: { label: string }) => React.createElement(Pressable, { accessibilityRole: 'button', ...props }, React.createElement(Text, null, label))),
  }
})

const configuration = { endpoint: 'https://reports.islemind.org/v1/reports', operator: 'Synthetic operator', privacyPolicyUrl: 'https://reports.islemind.org/privacy' }
const mockConfirm = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockDispatch = jest.fn()
let mockFocused = true
let mockRemove: (event: { data: { action: unknown } }) => void
let mockBrowserLeave: BrowserLeave
jest.mock('expo-router', () => ({ useNavigation: () => ({ dispatch: mockDispatch }), useFocusEffect: (callback: () => void) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]) }))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (_blocked: boolean, callback: typeof mockRemove) => { mockRemove = callback } }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => ({ useBrowserLeaveGuard: (_blocked: boolean, leave: BrowserLeave) => { mockBrowserLeave = leave } }))
function fixture() {
  let count = 0
  const reporting: ContentReporting = {
    configuration,
    prepare: jest.fn(draft => prepareContentReport(draft, `12345678-1234-4567-89ab-${String(++count).padStart(12, '0')}`, '1.1.2')),
    submit: jest.fn(async () => undefined),
  }
  return { reporting, close: jest.fn() }
}
beforeEach(() => {
  jest.clearAllMocks()
  mockFocused = true
  mockConfirm.mockResolvedValue(false)
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() })
})

it('prioritizes missing configuration over a missing reply and closes without a draft', async () => {
  const { reporting, close } = fixture()
  const screen = await render(<ContentReportScreen source={null} reporting={{ ...reporting, configuration: null }} onClose={close} />)
  expect(screen.getByText('contentReport.unavailable')).toBeTruthy()
  expect(screen.queryByText('contentReport.sourceUnavailable')).toBeNull()
  expect(screen.queryByLabelText('contentReport.stepEdit')).toBeNull()
  expect(screen.queryByText('contentReport.leaveNotice')).toBeNull()
  expect(screen.queryByRole('button', { name: 'contentReport.review' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(reporting.submit).not.toHaveBeenCalled()
})

it('retries a source read failure without pretending that the reply is missing', async () => {
  const { reporting, close } = fixture()
  const retry = jest.fn()
  const screen = await render(<ContentReportScreen source={null} loadFailed reporting={reporting} onClose={close} onRetry={retry} />)
  expect(screen.getByText('contentReport.loadFailed')).toBeTruthy()
  expect(screen.queryByText('contentReport.sourceUnavailable')).toBeNull()
  expect(screen.queryByLabelText('contentReport.stepEdit')).toBeNull()
  expect(screen.queryByText('contentReport.leaveNotice')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
  expect(retry).toHaveBeenCalledTimes(1)
  await screen.rerender(<ContentReportScreen source={undefined} reporting={reporting} onClose={close} />)
  expect(screen.getByText('common.loading')).toBeTruthy()
  expect(screen.queryByLabelText('contentReport.stepEdit')).toBeNull()
  expect(screen.queryByText('contentReport.leaveNotice')).toBeNull()
  await screen.rerender(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  expect(screen.getByLabelText('contentReport.stepEdit')).toBeTruthy()
  expect(screen.getByText('contentReport.leaveNotice')).toBeTruthy()
  expect(reporting.submit).not.toHaveBeenCalled()
})

it('confirms leaving edits, preserves cancelled drafts and allows an untouched reply to close', async () => {
  const { reporting, close } = fixture()
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(mockConfirm).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Local draft')
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('contentReport.note').props.value).toBe('Local draft')
  mockConfirm.mockResolvedValue(true)
  await act(() => mockRemove({ data: { action: { type: 'POP' } } }))
  expect(mockDispatch).toHaveBeenCalledWith({ type: 'POP' })
  expect(screen.getByLabelText('contentReport.note').props.value).toBe('')
})

it('rejects a report discard approval when a new input arrives before rendering', async () => {
  const { reporting, close } = fixture()
  let approve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Reviewed note')
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  await act(async () => {
    screen.getByLabelText('contentReport.note').props.onChangeText('Changed before approval')
    approve(true)
    await Promise.resolve()
  })
  expect(close).not.toHaveBeenCalled()
  expect(screen.getByLabelText('contentReport.note')).toHaveProp('value', 'Changed before approval')
  expect(reporting.submit).not.toHaveBeenCalled()
})

it('does not act on duplicate, stale, or unmounted leave confirmations', async () => {
  const { reporting, close } = fixture()
  let approve!: (accepted: boolean) => void
  mockConfirm.mockImplementation(() => new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'First draft')
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Changed')
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'First draft')
  await act(() => approve(true))
  expect(close).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  const signal = mockConfirm.mock.calls[1][0].signal
  await screen.unmount()
  expect(signal.aborted).toBe(true)
  await act(() => approve(true))
  expect(close).not.toHaveBeenCalled()
})

it.each([false, true])('retires report discard consent after being covered (refocused before settlement: %s)', async refocused => {
  const { reporting, close } = fixture(), action = { type: 'POP' }
  let approve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
  const element = () => <ContentReportScreen source="Answer" reporting={reporting} onClose={close} />
  const screen = await render(element())
  try {
    await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Keep this report draft')
    await act(() => mockRemove({ data: { action } }))
    const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
    mockFocused = false; await screen.rerender(element())
    if (refocused) { mockFocused = true; await screen.rerender(element()) }
    await act(() => approve(true))
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByLabelText('contentReport.note')).toHaveProp('value', 'Keep this report draft')
    expect(signal.aborted).toBe(true)
    if (!refocused) { mockFocused = true; await screen.rerender(element()) }
    mockConfirm.mockResolvedValueOnce(true)
    await act(() => mockRemove({ data: { action } }))
    expect(mockDispatch.mock.calls).toEqual([[action]])
    expect(screen.getByLabelText('contentReport.note')).toHaveProp('value', '')
    expect(reporting.submit).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it('keeps a replacement report confirmation pending when the covered confirmation settles', async () => {
  const { reporting, close } = fixture()
  let approveOld!: (accepted: boolean) => void, approveNew!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approveOld = resolve }))
    .mockImplementationOnce(() => new Promise<boolean>(resolve => { approveNew = resolve }))
  const element = () => <ContentReportScreen source="Answer" reporting={reporting} onClose={close} />
  const screen = await render(element())
  const requestClose = () => fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  try {
    await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Keep the replacement report confirmation')
    await requestClose()
    mockFocused = false; await screen.rerender(element())
    mockFocused = true; await screen.rerender(element())
    await requestClose()
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    await act(() => approveOld(true))
    await requestClose()
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByLabelText('contentReport.note')).toHaveProp('value', 'Keep the replacement report confirmation')
    await act(() => approveNew(true))
    expect(close).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('contentReport.note')).toHaveProp('value', '')
  } finally { await screen.unmount() }
})

it.each([false, true])('expires a background report approval on refocus (settled first: %s)', async settled => {
  const { reporting, close } = fixture(), allow = jest.fn()
  let approve!: (accepted: boolean) => void, leaving!: Promise<void>, isCurrent!: () => boolean
  const stage = jest.fn((validate: () => boolean) => { isCurrent = validate })
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
  mockFocused = false
  const element = () => <ContentReportScreen source="Answer" reporting={reporting} onClose={close} />
  const screen = await render(element())
  try {
    await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Retain this background report draft')
    await act(() => { leaving = mockBrowserLeave(allow, stage) })
    const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    if (settled) {
      await act(async () => { approve(true); await leaving })
      expect(isCurrent()).toBe(true)
      expect(signal.aborted).toBe(false)
    }
    mockFocused = true; await screen.rerender(element())
    if (!settled) await act(async () => { approve(true); await leaving })
    expect(signal.aborted).toBe(true)
    expect(allow).toHaveBeenCalledTimes(settled ? 1 : 0)
    expect(stage).toHaveBeenCalledTimes(settled ? 1 : 0)
    if (settled) expect(isCurrent()).toBe(false)
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => mockBrowserLeave(allow, stage))
    expect(allow).toHaveBeenCalledTimes(settled ? 2 : 1)
    expect(isCurrent()).toBe(true)
    expect(screen.getByLabelText('contentReport.note')).toHaveProp('value', 'Retain this background report draft')
    mockFocused = false; await screen.rerender(element())
    expect(isCurrent()).toBe(false)
    expect(close).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(reporting.submit).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it('discards a pending report only after consent and ignores a late receipt for the abandoned attempt', async () => {
  const { reporting, close } = fixture()
  let receive!: () => void
  jest.mocked(reporting.submit).mockImplementation(() => new Promise<void>(resolve => { receive = resolve }))
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.review' }))
  expect(screen.getByText('contentReport.disclosure')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.send' }))
  const signal = jest.mocked(reporting.submit).mock.calls[0][1]
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(signal.aborted).toBe(false)
  mockConfirm.mockResolvedValue(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(signal.aborted).toBe(true)
  expect(close).toHaveBeenCalledTimes(1)
  await act(() => receive())
  expect(screen.queryByText('contentReport.received')).toBeNull()
  expect(screen.getByLabelText('contentReport.excerpt').props.value).toBe('Answer')
})
afterEach(() => jest.restoreAllMocks())

it('cannot send before explicit preview and confirmation, and sends only the edited selection', async () => {
  const { reporting, close } = fixture()
  const screen = await render(<ContentReportScreen source="Answer sk-syntheticsecret123" reporting={reporting} onClose={close} />)
  expect(screen.getByLabelText('contentReport.excerpt').props.value).toBe('Answer [redacted]')
  expect(screen.queryByRole('button', { name: 'contentReport.send' })).toBeNull()
  expect(reporting.submit).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('contentReport.excerpt'), 'Selected synthetic excerpt')
  await fireEvent.press(screen.getByRole('radio', { name: 'contentReport.reasons.privacy' }))
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Synthetic note')
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.review' }))
  expect(reporting.submit).not.toHaveBeenCalled()
  expect(screen.getByText('Selected synthetic excerpt')).toBeTruthy()
  expect(screen.getByLabelText('contentReport.stepReview')).toBeTruthy()
  expect(screen.getByText('contentReport.leaveNotice')).toBeTruthy()
  expect(screen.queryByLabelText('contentReport.excerpt')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.send' }))
  expect(reporting.submit).toHaveBeenCalledWith({ schemaVersion: 1, reportId: '12345678-1234-4567-89ab-000000000001',
    appVersion: '1.1.2', excerpt: 'Selected synthetic excerpt', reason: 'privacy', note: 'Synthetic note' }, expect.any(AbortSignal))
  expect(screen.getByText('contentReport.received')).toBeTruthy()
  expect(screen.queryByText('contentReport.leaveNotice')).toBeNull()
  expect(screen.queryByRole('button', { name: 'contentReport.send' })).toBeNull()
})

it('retains exact payload and id on manual retry, but requires a fresh preview after editing', async () => {
  const { reporting, close } = fixture()
  jest.mocked(reporting.submit).mockRejectedValue(new ContentReportError('failed'))
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.review' }))
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.send' }))
  expect(reporting.submit).toHaveBeenCalledTimes(1)
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.retry' }))
  const calls = jest.mocked(reporting.submit).mock.calls
  expect(calls[0][0]).toBe(calls[1][0])
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  await fireEvent.changeText(screen.getByLabelText('contentReport.note'), 'Changed note')
  expect(screen.queryByRole('button', { name: 'contentReport.send' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.review' }))
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.send' }))
  expect(calls[2][0].reportId).not.toBe(calls[1][0].reportId)
})

it('blocks immediate duplicate confirmation and cancels on background and unmount', async () => {
  const { reporting, close } = fixture()
  jest.mocked(reporting.submit).mockImplementation((_report, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new ContentReportError('cancelled')), { once: true })
  }))
  let change!: (state: AppStateStatus) => void
  const remove = jest.fn()
  const subscription = jest.spyOn(AppState, 'addEventListener').mockImplementation((_name, listener) => { change = listener; return { remove } })
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.review' }))
  const send = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'contentReport.send')![0].onPress!
  await act(() => { send({} as never); send({} as never) })
  expect(reporting.submit).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'contentReport.send' })).toBeDisabled()
  await act(() => change('background'))
  expect(jest.mocked(reporting.submit).mock.calls[0][1].aborted).toBe(true)
  expect(screen.getByText('contentReport.errors.cancelled')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.retry' }))
  await screen.unmount()
  expect(jest.mocked(reporting.submit).mock.calls[1][1].aborted).toBe(true)
  expect(remove).toHaveBeenCalled()
  subscription.mockRestore()
})

it('does not expose sending when configuration/source is absent and does not open privacy automatically', async () => {
  const { reporting, close } = fixture()
  const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
  const screen = await render(<ContentReportScreen source="Answer" reporting={{ ...reporting, configuration: null }} onClose={close} />)
  expect(screen.getByText('contentReport.unavailable')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'contentReport.review' })).toBeNull()
  await screen.rerender(<ContentReportScreen source={null} reporting={reporting} onClose={close} />)
  expect(screen.getByText('contentReport.sourceUnavailable')).toBeTruthy()
  expect(screen.queryByLabelText('contentReport.stepEdit')).toBeNull()
  expect(screen.queryByText('contentReport.leaveNotice')).toBeNull()
  expect(screen.queryByRole('button', { name: 'contentReport.review' })).toBeNull()
  expect(open).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.privacyPolicy' }))
  expect(open).toHaveBeenCalledWith(configuration.privacyPolicyUrl)
  expect(reporting.submit).not.toHaveBeenCalled()
  open.mockRestore()
})

it('shows only a fixed error for unknown exceptions and preserves edits across source rerenders', async () => {
  const { reporting, close } = fixture()
  jest.mocked(reporting.submit).mockRejectedValue(Error('private server diagnostic'))
  const screen = await render(<ContentReportScreen source="Answer" reporting={reporting} onClose={close} />)
  await fireEvent.changeText(screen.getByLabelText('contentReport.excerpt'), 'My excerpt')
  await screen.rerender(<ContentReportScreen source="New answer must not overwrite the draft" reporting={reporting} onClose={close} />)
  expect(screen.getByLabelText('contentReport.excerpt').props.value).toBe('My excerpt')
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.review' }))
  await fireEvent.press(screen.getByRole('button', { name: 'contentReport.send' }))
  expect(screen.getByText('contentReport.errors.failed')).toBeTruthy()
  expect(screen.queryByText('private server diagnostic')).toBeNull()
})

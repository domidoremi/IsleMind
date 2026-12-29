import { act, cleanup, render } from '@testing-library/react-native'
import { Platform, TextInput } from 'react-native'
import { SettingsEditBoundary, useSettingsLeave } from './SettingsEditBoundary'
import { useSettingsFieldSession } from './SettingsFieldSession'

const mockConfirm = jest.fn()
const mockNavigate = jest.fn()
const mockFlush = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockNavigation = { dispatch: jest.fn() }
const mockTranslate = (key: string) => key
let mockSavedProxyBaseUrl = ''
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'settings-field-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () =>
  jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: { getState: () => ({ settings: { proxyBaseUrl: mockSavedProxyBaseUrl } }) },
}))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({
  flushPersistedSettings: () => mockFlush(),
}))

let leaveEditor: () => Promise<void>
let saveEditor: () => Promise<void>
let fieldSession: ReturnType<typeof useSettingsFieldSession>
function FieldEditor() {
  const session = useSettingsFieldSession()
  fieldSession = session
  const leave = useSettingsLeave()
  leaveEditor = () => leave(mockNavigate)
  saveEditor = () => session.save('proxyBaseUrl', value => { mockSavedProxyBaseUrl = value }, value => value)
  return <TextInput testID="draft" value={session.entries.proxyBaseUrl?.draft ?? ''}
    onChangeText={value => session.edit('proxyBaseUrl', value, '')} />
}

let browser: EventTarget
let originalWindow: PropertyDescriptor | undefined
let originalPlatform: typeof Platform.OS
beforeEach(() => {
  jest.clearAllMocks()
  mockConfirm.mockReset().mockResolvedValue(false)
  mockFlush.mockResolvedValue(undefined)
  mockSavedProxyBaseUrl = ''
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  originalPlatform = Platform.OS
  browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
})
afterEach(async () => {
  await cleanup()
  Platform.OS = originalPlatform
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

it('protects the first field input from browser unload before React renders it', async () => {
  const screen = await render(<SettingsEditBoundary><FieldEditor /></SettingsEditBoundary>)
  const cleanUnload = new Event('beforeunload', { cancelable: true })
  browser.dispatchEvent(cleanUnload)
  expect(cleanUnload.defaultPrevented).toBe(false)

  const unload = new Event('beforeunload', { cancelable: true })
  await act(() => {
    screen.getByTestId('draft').props.onChangeText('first input')
    browser.dispatchEvent(unload)
  })

  expect(unload.defaultPrevented).toBe(true)
  expect(screen.getByTestId('draft')).toHaveProp('value', 'first input')
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockFlush).not.toHaveBeenCalled()
})

it.each([false, true])('reviews the first field input before same-batch leave (approved: %s)', async approved => {
  mockConfirm.mockResolvedValueOnce(approved)
  const screen = await render(<SettingsEditBoundary><FieldEditor /></SettingsEditBoundary>)
  await act(async () => {
    screen.getByTestId('draft').props.onChangeText('first input')
    await leaveEditor()
  })

  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(screen.getByTestId('draft')).toHaveProp('value', approved ? '' : 'first input')
  expect(mockFlush).not.toHaveBeenCalled()
})

it.each(['success', 'failure'] as const)('blocks same-batch leave during field persistence until %s settles', async outcome => {
  let resolveFlush!: () => void
  let rejectFlush!: (error: Error) => void
  mockFlush.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    resolveFlush = resolve
    rejectFlush = reject
  }))
  mockConfirm.mockResolvedValue(true)
  const screen = await render(<SettingsEditBoundary><FieldEditor /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('draft').props.onChangeText('saved input'))
  let saving!: Promise<void>
  const pendingUnload = new Event('beforeunload', { cancelable: true })
  try {
    await act(async () => {
      saving = saveEditor()
      browser.dispatchEvent(pendingUnload)
      await leaveEditor()
    })

    expect(mockFlush).toHaveBeenCalledTimes(1)
    expect(mockSavedProxyBaseUrl).toBe('saved input')
    expect(pendingUnload.defaultPrevented).toBe(true)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(fieldSession.busy).toBe(true)
    expect(screen.getByTestId('draft')).toHaveProp('value', 'saved input')

    await act(async () => {
      if (outcome === 'success') resolveFlush()
      else rejectFlush(new Error('disk unavailable'))
      await saving
    })
    expect(fieldSession.busy).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockNavigate).not.toHaveBeenCalled()
    const settledUnload = new Event('beforeunload', { cancelable: true })
    browser.dispatchEvent(settledUnload)
    expect(settledUnload.defaultPrevented).toBe(outcome === 'failure')

    if (outcome === 'failure') {
      expect(fieldSession.entries.proxyBaseUrl).toEqual(expect.objectContaining({
        draft: 'saved input', needsPersistence: true, error: 'saveFailed',
      }))
      mockConfirm.mockResolvedValueOnce(false)
      await act(async () => { await leaveEditor() })
      expect(mockConfirm).toHaveBeenCalledTimes(1)
      expect(mockNavigate).not.toHaveBeenCalled()
      expect(screen.getByTestId('draft')).toHaveProp('value', 'saved input')
      await act(async () => { await saveEditor() })
      expect(mockFlush).toHaveBeenCalledTimes(2)
    }

    expect(fieldSession.entries.proxyBaseUrl).toBeUndefined()
    await act(async () => { await leaveEditor() })
    expect(mockConfirm).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0)
    expect(mockNavigate).toHaveBeenCalledTimes(1)
    expect(mockFlush).toHaveBeenCalledTimes(outcome === 'failure' ? 2 : 1)
  } finally {
    await act(async () => { resolveFlush(); await saving })
  }
})

it('immediately permits unload and leave when the field returns to its saved value', async () => {
  const screen = await render(<SettingsEditBoundary><FieldEditor /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('draft').props.onChangeText('temporary input'))

  const unload = new Event('beforeunload', { cancelable: true })
  await act(async () => {
    screen.getByTestId('draft').props.onChangeText('')
    browser.dispatchEvent(unload)
    await leaveEditor()
  })

  expect(unload.defaultPrevented).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('draft')).toHaveProp('value', '')
  expect(mockFlush).not.toHaveBeenCalled()
})

it('keeps failed optimistic writes protected after input returns to the memory value', async () => {
  mockFlush.mockRejectedValueOnce(new Error('disk unavailable'))
  const commit = jest.fn((value: string) => { mockSavedProxyBaseUrl = value })
  let save!: () => Promise<void>
  function FailedWriteEditor() {
    const session = useSettingsFieldSession()
    const leave = useSettingsLeave()
    leaveEditor = () => leave(mockNavigate)
    save = () => session.save('proxyBaseUrl', commit, value => value)
    return <TextInput testID="draft" value={session.entries.proxyBaseUrl?.draft ?? mockSavedProxyBaseUrl}
      onChangeText={value => session.edit('proxyBaseUrl', value, mockSavedProxyBaseUrl)} />
  }
  const screen = await render(<SettingsEditBoundary><FailedWriteEditor /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('draft').props.onChangeText('failed write'))
  await act(async () => { await save() })
  expect(mockSavedProxyBaseUrl).toBe('failed write')
  const unload = new Event('beforeunload', { cancelable: true })
  await act(async () => {
    const change = screen.getByTestId('draft').props.onChangeText
    change('later input')
    change('failed write')
    browser.dispatchEvent(unload)
    await leaveEditor()
  })
  expect(unload.defaultPrevented).toBe(true)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft')).toHaveProp('value', 'failed write')
  expect(commit).toHaveBeenCalledTimes(1)
  expect(mockFlush).toHaveBeenCalledTimes(1)
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { await leaveEditor() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  const discardedUnload = new Event('beforeunload', { cancelable: true })
  browser.dispatchEvent(discardedUnload)
  expect(discardedUnload.defaultPrevented).toBe(false)
})

it('requires fresh discard consent after same-batch edits change back to the reviewed field value', async () => {
  let resolveConfirmation!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirmation = resolve }))
  const screen = await render(<SettingsEditBoundary><FieldEditor /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('draft').props.onChangeText('A'))
  let leaving!: Promise<void>
  await act(() => { leaving = leaveEditor() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)

  await act(async () => {
    const change = screen.getByTestId('draft').props.onChangeText
    change('B')
    change('A')
    resolveConfirmation(true)
    await leaving
  })

  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft')).toHaveProp('value', 'A')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { await leaveEditor() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('draft')).toHaveProp('value', '')
  expect(mockFlush).not.toHaveBeenCalled()
})

it('releases the browser guard and rejects pending discard consent after unmount', async () => {
  let resolveConfirmation!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirmation = resolve }))
  const screen = await render(<SettingsEditBoundary><FieldEditor /></SettingsEditBoundary>)
  await act(() => screen.getByTestId('draft').props.onChangeText('retained input'))
  let leaving!: Promise<void>
  await act(() => { leaving = leaveEditor() })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  const signal: AbortSignal = mockConfirm.mock.calls[0][0].signal

  await screen.unmount()
  expect(signal.aborted).toBe(true)
  const unload = new Event('beforeunload', { cancelable: true })
  browser.dispatchEvent(unload)
  expect(unload.defaultPrevented).toBe(false)
  await act(async () => { resolveConfirmation(true); await leaving })
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(mockFlush).not.toHaveBeenCalled()
})

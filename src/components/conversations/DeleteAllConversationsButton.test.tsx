import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { createContext } from 'react'
import { initializeConversationStorePersistence } from '@/bootstrap/conversationStorePersistence'
import { PortableImportRecoveryPendingError } from '@/modules/data-management'
import { DeleteAllConversationsButton } from './DeleteAllConversationsButton'

const mockFocusContext = createContext(true)
const mockConfirm = jest.fn()
const mockToast = jest.fn()
const mockClear = jest.fn()
const mockWithSettledPortableImport = jest.fn<Promise<void>, [() => Promise<void>]>()
const initialState = {
  conversations: [{ id: 'saved' }], draftConversationIds: new Set<string>(), historyRows: [] as { id: string }[],
  historyHasMore: true, isLoading: false, clearAll: mockClear,
}
let mockState = initialState
jest.mock('@/bootstrap/applicationDataRecords', () => ({}))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {} }))
jest.mock('@/bootstrap/portableImportRecovery', () => ({
  withSettledPortableImport: (work: () => Promise<void>) => mockWithSettledPortableImport(work),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = require('react')
    const focused = React.useContext(mockFocusContext)
    React.useEffect(() => focused ? callback() : undefined, [callback, focused])
  },
}))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/store/chatStore', () => ({ useChatStore: Object.assign(
  (select: (state: unknown) => unknown) => select(mockState), { getState: () => mockState },
) }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable: MockPressable, Text } = require('react-native')
  return { useIsleDialog: () => ({ confirm: mockConfirm, toast: mockToast }),
    IsleButton: ({ accessibilityLabel, label, onPress, disabled }: any) => <MockPressable accessibilityRole="button"
      accessibilityLabel={accessibilityLabel} disabled={disabled} onPress={onPress}><Text>{label}</Text></MockPressable> }
})
beforeEach(() => {
  jest.clearAllMocks()
  mockState = initialState
  mockConfirm.mockReset().mockResolvedValue(false)
  mockClear.mockReset().mockResolvedValue(undefined)
  mockWithSettledPortableImport.mockReset().mockImplementation(work => work())
  initializeConversationStorePersistence()
})

it('requires confirmation and reports success only after deletion finishes', async () => {
  const view = await render(<DeleteAllConversationsButton compact />)
  const button = view.getByRole('button', { name: 'conversation.deleteAll.title' })
  await fireEvent.press(button)
  expect(mockClear).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  let finish!: () => void
  mockClear.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  await fireEvent.press(button)
  await waitFor(() => expect(mockClear).toHaveBeenCalledTimes(1))
  expect(mockToast).not.toHaveBeenCalled()
  await act(async () => { finish() })
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith({ title: 'conversation.deleteAll.done', tone: 'mint' }))
  await view.unmount()
})

it('allows clearing a single page of unloaded history and retrying after failure with only a draft open', async () => {
  mockState = { ...initialState, conversations: [], historyRows: [{ id: 'saved' }], historyHasMore: false }
  mockConfirm.mockResolvedValue(true)
  mockClear.mockRejectedValueOnce(new Error('storage unavailable'))
  const view = await render(<DeleteAllConversationsButton />)
  const button = () => view.getByRole('button', { name: 'conversation.deleteAll.title' })
  expect(button()).toBeEnabled()
  await fireEvent.press(button())
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'conversation.deleteAll.retryHint' }))

  mockState = { ...mockState, conversations: [{ id: 'draft' }], draftConversationIds: new Set(['draft']) }
  await view.rerender(<DeleteAllConversationsButton />)
  await fireEvent.press(button())
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockClear).toHaveBeenCalledTimes(2)
  expect(mockToast).toHaveBeenCalledWith({ title: 'conversation.deleteAll.done', tone: 'mint' })
})

it('keeps deletion unavailable for drafts alone or while loading history', async () => {
  mockState = { ...initialState, conversations: [{ id: 'draft' }], draftConversationIds: new Set(['draft']), historyHasMore: false }
  const view = await render(<DeleteAllConversationsButton />)
  const button = () => view.getByRole('button', { name: 'conversation.deleteAll.title' })
  expect(button()).toBeDisabled()
  mockState = { ...mockState, historyRows: [{ id: 'saved' }], isLoading: true }
  await view.rerender(<DeleteAllConversationsButton />)
  expect(button()).toBeDisabled()
  await fireEvent.press(button())
  expect(mockConfirm).not.toHaveBeenCalled()
})

it('does not delete if a pending confirmation completes after the button unmounts', async () => {
  let confirm!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { confirm = resolve }))
  const view = await render(<DeleteAllConversationsButton />)
  await fireEvent.press(view.getByRole('button', { name: 'conversation.deleteAll.title' }))
  const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
  await view.unmount()
  await act(async () => { confirm(true) })
  expect(signal.aborted).toBe(true)
  expect(mockClear).not.toHaveBeenCalled()
})

it('reports deletion failure without showing a success message', async () => {
  mockConfirm.mockResolvedValueOnce(true)
  mockClear.mockRejectedValueOnce(new Error('storage unavailable'))
  const view = await render(<DeleteAllConversationsButton />)
  await fireEvent.press(view.getByRole('button', { name: 'conversation.deleteAll.title' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith({
    title: 'conversation.deleteAll.failed', message: 'conversation.deleteAll.retryHint', tone: 'danger',
  }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'conversation.deleteAll.done' }))
  await view.unmount()
})

it('does not delete while import recovery is pending and explains how to proceed', async () => {
  mockConfirm.mockResolvedValueOnce(true)
  mockWithSettledPortableImport.mockRejectedValueOnce(new PortableImportRecoveryPendingError())
  const view = await render(<DeleteAllConversationsButton />)
  const button = view.getByRole('button', { name: 'conversation.deleteAll.title' })
  await fireEvent.press(button)
  expect(mockClear).not.toHaveBeenCalled()
  expect(mockToast.mock.calls).toEqual([[{
    title: 'conversation.deleteAll.failed', message: 'conversation.deleteAll.recoveryPending', tone: 'danger',
  }]])
  expect(button).toBeEnabled()
})

it('does not start deletion after leaving while the import lock is still held', async () => {
  let releaseLock!: () => void
  const lock = new Promise<void>(resolve => { releaseLock = resolve })
  mockConfirm.mockResolvedValueOnce(true)
  mockWithSettledPortableImport.mockImplementationOnce(async work => { await lock; await work() })
  const view = await render(<DeleteAllConversationsButton />)
  await fireEvent.press(view.getByRole('button', { name: 'conversation.deleteAll.title' }))
  expect(mockWithSettledPortableImport).toHaveBeenCalledTimes(1)
  expect(mockClear).not.toHaveBeenCalled()
  await view.unmount()
  await act(async () => { releaseLock() })
  expect(mockClear).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
})


it('honors the maintenance lock and reports its own pending confirmation', async () => {
  const busy = jest.fn()
  const screen = await render(<DeleteAllConversationsButton disabled onBusyChange={busy} />)
  await fireEvent.press(screen.getByRole('button', { name: 'conversation.deleteAll.title' }))
  expect(mockConfirm).not.toHaveBeenCalled()
  await screen.rerender(<DeleteAllConversationsButton onBusyChange={busy} />)
  await fireEvent.press(screen.getByRole('button', { name: 'conversation.deleteAll.title' }))
  expect(busy.mock.calls).toEqual([[true], [false]])
})

describe('delete-all confirmation focus lifetime', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
    return { promise, resolve, reject }
  }

  async function renderFocusedButton() {
    const onBusyChange = jest.fn()
    const element = (focused: boolean) => (
      <mockFocusContext.Provider value={focused}>
        <DeleteAllConversationsButton onBusyChange={onBusyChange} />
      </mockFocusContext.Provider>
    )
    const view = await render(element(true))
    const button = () => view.getByRole('button', { name: 'conversation.deleteAll.title' })
    return { button, onBusyChange, press: () => fireEvent.press(button()), focus: (focused: boolean) => view.rerender(element(focused)) }
  }

  it.each(['approval', 'rejection'] as const)('cancels a pending confirmation on blur and ignores late %s after refocus', async result => {
    const review = deferred<boolean>()
    mockConfirm.mockReturnValueOnce(review.promise)
    const { onBusyChange, press, focus } = await renderFocusedButton()
    await press()
    const signal = mockConfirm.mock.calls[0][0].signal as AbortSignal
    await focus(false)
    const abortedOnBlur = signal.aborted
    await focus(true)
    await press()
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(onBusyChange.mock.calls).toEqual([[true]])

    await act(async () => {
      if (result === 'approval') review.resolve(true)
      else review.reject(new Error('Confirmation no longer active'))
    })
    expect(abortedOnBlur).toBe(true)
    expect(mockWithSettledPortableImport).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])

    mockConfirm.mockResolvedValueOnce(true)
    await press()
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(mockClear).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith({ title: 'conversation.deleteAll.done', tone: 'mint' })
  })

  it('reports confirmation errors while the page is still focused', async () => {
    mockConfirm.mockRejectedValueOnce(new Error('Confirmation unavailable'))
    const { onBusyChange, press } = await renderFocusedButton()
    await press()
    expect(mockWithSettledPortableImport).not.toHaveBeenCalled()
    expect(mockToast).toHaveBeenCalledWith({
      title: 'conversation.deleteAll.failed', message: 'conversation.deleteAll.retryHint', tone: 'danger',
    })
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])
  })

  it.each(['success', 'failure'] as const)('keeps an approved deletion locked through recovery and blur until %s', async outcome => {
    const recovery = deferred<void>()
    const deletion = deferred<void>()
    mockConfirm.mockResolvedValueOnce(true)
    mockWithSettledPortableImport.mockImplementationOnce(async work => { await recovery.promise; await work() })
    mockClear.mockReturnValueOnce(deletion.promise)
    const { button, onBusyChange, press, focus } = await renderFocusedButton()
    await press()
    expect(mockWithSettledPortableImport).toHaveBeenCalledTimes(1)
    expect(mockClear).not.toHaveBeenCalled()
    await focus(false)
    expect(onBusyChange.mock.calls).toEqual([[true]])

    await act(async () => { recovery.resolve() })
    expect(mockClear).toHaveBeenCalledTimes(1)
    expect(button()).toBeDisabled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(onBusyChange.mock.calls).toEqual([[true]])
    await act(async () => {
      if (outcome === 'success') deletion.resolve()
      else deletion.reject(new Error('Storage unavailable'))
    })
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])
    expect(button()).toBeEnabled()
    expect(mockToast.mock.calls).toEqual([[outcome === 'success'
      ? { title: 'conversation.deleteAll.done', tone: 'mint' }
      : { title: 'conversation.deleteAll.failed', message: 'conversation.deleteAll.retryHint', tone: 'danger' }]])
  })
})

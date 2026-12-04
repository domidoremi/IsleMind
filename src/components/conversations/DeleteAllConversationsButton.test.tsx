import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { initializeConversationStorePersistence } from '@/bootstrap/conversationStorePersistence'
import { PortableImportRecoveryPendingError } from '@/modules/data-management'
import { DeleteAllConversationsButton } from './DeleteAllConversationsButton'

const mockConfirm = jest.fn()
const mockToast = jest.fn()
const mockClear = jest.fn()
const mockWithSettledPortableImport = jest.fn<Promise<void>, [() => Promise<void>]>()
const mockState = { conversations: [{ id: 'saved' }], draftConversationIds: new Set<string>(), historyHasMore: true, isLoading: false, clearAll: mockClear }
jest.mock('@/bootstrap/applicationDataRecords', () => ({}))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {} }))
jest.mock('@/bootstrap/portableImportRecovery', () => ({
  withSettledPortableImport: (work: () => Promise<void>) => mockWithSettledPortableImport(work),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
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

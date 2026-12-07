import { act, fireEvent, render } from '@testing-library/react-native'
import { ProviderSettingsContent } from '../ProviderSettingsContent'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import { DEFAULT_PROVIDER_PRESET_ID } from '@/modules/providers'
import { getProviderPreset } from '@/bootstrap/providerRegistry'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import type { ActivationJobState } from '@/store/activationJobStore'

let mockTheme: CanonicalThemeId = 'minimal'
let mockActivationJob: ActivationJobState | null = null
const mockTranslate = jest.fn((key: string, _options?: Record<string, unknown>) => key)
const mockConfirm = jest.fn()
const mockToast = jest.fn()
const mockRemove = jest.fn()
const mockClearAll = jest.fn()
const mockClearInvalid = jest.fn()
const mockListInvalid = jest.fn()
const mockFlush = jest.fn()
const mockFlushSettings = jest.fn()
const mockPanel = jest.fn()
const mockReferencesLoad = jest.fn()
jest.mock('@/bootstrap/providerConnectionReferences', () => ({ providerConnectionReferenceRuntime: { load: (...args: unknown[]) => mockReferencesLoad(...args) } }))
jest.mock('expo-router', () => ({ useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, []), useNavigation: jest.fn(), useNavigationContainerRef: () => ({ getRootState: () => undefined }),
  router: { back: jest.fn(), canGoBack: () => true, push: jest.fn(), dismissTo: jest.fn() } }))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', mockTheme), canonicalThemeId: mockTheme, mode: 'light', isDark: false }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/settings/ApiKeyPanel', () => ({
  ApiKeyPanel: (props: unknown) => {
    mockPanel(props)
    return <></>
  },
}))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/components/providers/useProviderActivationJob', () => ({
  useProviderActivationJob: () => ({ activationBusy: mockActivationJob?.status === 'running', activationJob: mockActivationJob, clearActivationJob: jest.fn(), isActivationRunning: mockActivationJob?.status === 'running' }),
}))
jest.mock('@/bootstrap/providerUsageRuntime', () => ({ invalidateProviderUsage: jest.fn() }))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({ flushPersistedSettings: () => mockFlushSettings() }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, View, TextInput } = require('react-native')
  const Button = ({ label, ...props }: any) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: Pressable, IsleOverlayPressable: Pressable, IsleButton: Button, IsleIconButton: Button, IsleProgress: jest.requireActual('@/components/ui/isle/IsleKit').IsleProgress,
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} />,
    useIsleDialog: () => ({ confirm: mockConfirm, toast: mockToast, notice: mockToast }) }
})

const initialState = useSettingsStore.getState()
const provider = (id = 'shown'): AIProvider => ({ id, name: id, type: getProviderPreset(DEFAULT_PROVIDER_PRESET_ID).type, apiKey: '', baseUrl: 'https://example.invalid/v1', models: [], enabled: false })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
beforeEach(() => {
  jest.clearAllMocks()
  mockTheme = 'minimal'
  mockActivationJob = null
  mockConfirm.mockReset().mockResolvedValue(false)
  mockClearAll.mockResolvedValue(undefined)
  mockClearInvalid.mockResolvedValue(1)
  mockListInvalid.mockResolvedValue([provider()])
  mockRemove.mockResolvedValue(undefined)
  mockFlush.mockResolvedValue(undefined)
  mockFlushSettings.mockResolvedValue(undefined)
  mockReferencesLoad.mockReset().mockResolvedValue({
    providerIds: ['shown'], groups: [{ kind: 'routing', total: 2, items: [], truncated: false }],
    conversations: { savedInspected: 80, savedRemaining: 0, unreadable: 0, localDrafts: 1 }, capturedAt: 1,
  })
  useSettingsStore.setState({ ...initialState, providers: [provider()], settings: { ...initialState.settings, defaultProvider: 'shown' },
    removeProvider: mockRemove, clearAllProviders: mockClearAll, clearInvalidProviders: mockClearInvalid, listInvalidProviders: mockListInvalid,
    flushProviderPersistence: mockFlush, compactProviderStorage: jest.fn(() => false) })
})
afterEach(() => useSettingsStore.setState(initialState, true))

it.each(CANONICAL_THEME_IDS)('names actual %s activation bars by task/provider and updates terminal status without changing selections', async family => {
  mockTheme = family
  mockActivationJob = {
    id: 'host-progress-only', status: 'running', total: 2, completed: 0, synced: 0, tested: 0, failed: 0, updatedAt: 1,
    items: [
      { providerId: 'first', providerName: 'First fixture', status: 'running', progress: 0.25, synced: false, tested: false, failed: false },
      { providerId: 'second', providerName: 'Second fixture', status: 'queued', progress: 0, synced: false, tested: false, failed: false },
    ],
  }
  const settings = useSettingsStore.getState().settings
  const providers = useSettingsStore.getState().providers
  const tree = () => <IsleThemeProvider><ProviderSettingsContent embedded /></IsleThemeProvider>
  const screen = await render(tree())
  const now = (name: string) => {
    const bar = screen.getByRole('progressbar', { name })
    return bar.props['aria-valuenow'] ?? bar.props.accessibilityValue?.now
  }
  expect(now('providerSettings.activationRunning')).toBe(13)
  expect(now('First fixture \u00b7 providerSettings.activationRunning')).toBe(25)
  expect(now('Second fixture \u00b7 providerSettings.activationQueued')).toBe(0)
  mockActivationJob = {
    ...mockActivationJob, status: 'done', completed: 2, failed: 1, synced: 1, tested: 1,
    items: [
      { ...mockActivationJob.items![0], status: 'failed', progress: 1, failed: true },
      { ...mockActivationJob.items![1], status: 'done', progress: 1, synced: true, tested: true },
    ],
  }
  await screen.rerender(tree())
  expect(now('providerSettings.activationBatchDone')).toBe(100)
  expect(now('First fixture \u00b7 providerSettings.activationNeedsCheck')).toBe(100)
  expect(now('Second fixture \u00b7 providerSettings.activationSuccess')).toBe(100)
  expect(screen.queryByRole('progressbar', { name: 'First fixture \u00b7 providerSettings.activationRunning' })).toBeNull()
  expect(useSettingsStore.getState().settings).toBe(settings)
  expect(useSettingsStore.getState().providers).toBe(providers)
  expect(mockRemove).not.toHaveBeenCalled()
  expect(mockClearAll).not.toHaveBeenCalled()
  await screen.unmount()
})

async function managementScreen() {
  const screen = await render(<ProviderSettingsContent embedded />)
  await fireEvent.press(screen.getByLabelText('providerSettings.manageConnections'))
  return screen
}

it('can close connection management after deleting the last connection', async () => {
  mockRemove.mockImplementationOnce(async id => {
    useSettingsStore.setState(state => ({ providers: state.providers.filter(item => item.id !== id) }))
  })
  mockConfirm.mockResolvedValueOnce(true)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.selectionMode' }))
  await fireEvent.press(screen.getByRole('checkbox', { name: 'providerSettings.selectProvider shown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.deleteSelected' }))
  expect(screen.getByTestId('provider-empty')).toBeTruthy()
  expect(mockFlush).toHaveBeenCalledTimes(1)
  expect(screen.queryByLabelText('providerSettings.searchConnections')).toBeNull()
  const closeManagement = screen.getByRole('button', { name: 'providerSettings.manageConnections' })
  expect(closeManagement).toBeEnabled()
  expect(closeManagement.props.accessibilityState).toEqual({ expanded: true })
  await fireEvent.press(closeManagement)
  expect(screen.queryByTestId('provider-management-actions')).toBeNull()
  expect(screen.getByTestId('provider-empty')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'providerSettings.manageConnections' })).toBeNull()
  await screen.unmount()
})

it('waits for the requested connection to load, opens its connection tab once, and stays closed after consuming the intent', async () => {
  const consumed = jest.fn()
  const tree = (providerId?: string) => <ProviderSettingsContent embedded
    autoOpenProviderId={providerId} onAutoOpenProviderConsumed={consumed} />
  const screen = await render(tree('late-gateway'))
  expect(consumed).not.toHaveBeenCalled()
  expect(mockPanel).not.toHaveBeenCalled()
  await act(() => useSettingsStore.setState({ providers: [provider(), provider('late-gateway')] }))
  expect(consumed).toHaveBeenCalledTimes(1)
  const panelProps = mockPanel.mock.calls.at(-1)![0]
  expect(panelProps).toEqual(expect.objectContaining({
    provider: expect.objectContaining({ id: 'late-gateway' }), initialView: 'connection',
  }))
  await act(() => useSettingsStore.setState({ providers: [...useSettingsStore.getState().providers] }))
  expect(consumed).toHaveBeenCalledTimes(1)
  await screen.rerender(tree())
  await act(async () => panelProps.onExpandedChange(false))
  mockPanel.mockClear()
  await act(() => useSettingsStore.setState({ providers: [provider(), provider('late-gateway')] }))
  expect(mockPanel).not.toHaveBeenCalled()
  await screen.unmount()
})

it('binds broad-clear approval to the shown catalog and reports completion only after durability', async () => {
  const expected = useSettingsStore.getState().providers
  const confirmation = deferred<boolean>()
  const durability = deferred<void>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  mockFlush.mockReturnValueOnce(durability.promise)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText('providerSettings.clearAll'))
  expect(mockReferencesLoad).toHaveBeenCalledWith(['shown'], expect.any(AbortSignal))
  expect(mockConfirm.mock.calls.at(-1)![0].message).toContain('connectionReferences.count.routing')
  await act(() => useSettingsStore.setState({ providers: [...expected, provider('new-concurrent')] }))
  await act(() => confirmation.resolve(true))
  expect(mockClearAll).toHaveBeenCalledWith({ expectedProviders: expected, signal: expect.any(AbortSignal) })
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clearAllDone' }))
  await act(() => durability.resolve())
  expect(mockFlushSettings).toHaveBeenCalled()
})

it.each(['providerSettings.clearAll', 'providerSettings.clearInvalid'])('keeps %s intact when reference reading fails and allows a fresh retry', async label => {
  mockReferencesLoad.mockRejectedValueOnce(Error('metadata unavailable'))
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText(label))
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockClearAll).not.toHaveBeenCalled()
  expect(mockClearInvalid).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'connectionReferences.loadFailed' }))
  await fireEvent.press(screen.getByLabelText(label))
  expect(mockReferencesLoad).toHaveBeenCalledTimes(2)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
})

it('does not open deletion confirmation after a reference read completes on an unmounted page', async () => {
  const pending = deferred<any>()
  mockReferencesLoad.mockReturnValueOnce(pending.promise)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText('providerSettings.clearAll'))
  const signal = mockReferencesLoad.mock.calls.at(-1)![1] as AbortSignal
  await screen.unmount()
  await act(() => pending.resolve({
    providerIds: ['shown'], groups: [], conversations: { savedInspected: 0, savedRemaining: 0, unreadable: 0, localDrafts: 0 }, capturedAt: 1,
  }))
  expect(signal.aborted).toBe(true)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockClearAll).not.toHaveBeenCalled()
})

it.each(['providerSettings.clearAll', 'providerSettings.clearInvalid'])('does not apply a late %s confirmation after unmount', async label => {
  const confirmation = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText(label))
  const options = mockConfirm.mock.calls.at(-1)![0]
  await screen.unmount()
  await act(() => confirmation.resolve(true))
  expect(mockClearAll).not.toHaveBeenCalled()
  expect(mockClearInvalid).not.toHaveBeenCalled()
  expect(options.signal).toBeInstanceOf(AbortSignal)
  expect(options.signal.aborted).toBe(true)
})

it('serializes dangerous prompts across clear variants and retries after a refused prompt', async () => {
  const confirmation = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText('providerSettings.clearAll'))
  await fireEvent.press(screen.getByLabelText('providerSettings.clearInvalid'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await act(() => confirmation.resolve(false))
  await fireEvent.press(screen.getByLabelText('providerSettings.clearInvalid'))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockClearInvalid).not.toHaveBeenCalled()
})

it('passes the reviewed invalid-provider snapshots instead of treating IDs as permission to delete replacements', async () => {
  const expected = [provider()]
  mockListInvalid.mockResolvedValueOnce(expected)
  mockConfirm.mockResolvedValueOnce(true)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText('providerSettings.clearInvalid'))
  expect(mockClearInvalid).toHaveBeenCalledWith(['shown'], { expectedProviders: expected, signal: expect.any(AbortSignal) })
  expect(mockFlush).toHaveBeenCalledTimes(1)
  expect(mockFlushSettings).toHaveBeenCalledTimes(1)
})

it('fails a rejected dangerous prompt closed and releases the prompt lock', async () => {
  mockConfirm.mockRejectedValueOnce(new Error('dialog unavailable'))
  const screen = await managementScreen()
  await fireEvent.press(screen.getByLabelText('providerSettings.clearAll'))
  await fireEvent.press(screen.getByLabelText('providerSettings.clearAll'))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockClearAll).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clearAllDone' }))
})

it('does not claim existing data was kept when selected deletion succeeded but its durable write failed', async () => {
  mockRemove.mockImplementationOnce(async id => {
    useSettingsStore.setState(state => ({ providers: state.providers.filter(item => item.id !== id) }))
  })
  mockFlush.mockRejectedValueOnce(new Error('local disk failure'))
  mockConfirm.mockResolvedValueOnce(true)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.selectionMode' }))
  await fireEvent.press(screen.getByRole('checkbox', { name: 'providerSettings.selectProvider shown' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.deleteSelected' }))
  expect(mockRemove).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().providers).toEqual([])
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
    title: 'providerSettings.deleteSupplierFailed', message: 'settingsWorkspace.saveFailed',
  }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'providerSettings.deleteSupplierFailedMessage' }))
})

it('keeps selected deletions serial and stops further mutations after unmount during the first durability wait', async () => {
  useSettingsStore.setState({ providers: [provider('shown'), provider('second')] })
  let durable!: () => void
  mockFlush.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  mockConfirm.mockResolvedValueOnce(true)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.selectionMode' }))
  await fireEvent.press(screen.getByRole('checkbox', { name: 'providerSettings.selectProvider shown' }))
  await fireEvent.press(screen.getByRole('checkbox', { name: 'providerSettings.selectProvider second' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.deleteSelected' }))
  await screen.unmount()
  await act(() => durable())
  expect(mockRemove).toHaveBeenCalledTimes(1)
  expect(mockRemove).toHaveBeenCalledWith('shown', { expectedProvider: provider('shown'), signal: expect.any(AbortSignal) })
  expect(mockFlushSettings).toHaveBeenCalledTimes(1)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.deleteSupplierDone' }))
})


it('identifies the selected connection against unselected namesakes without exposing URL credentials', async () => {
  const first = { ...provider('first'), name: 'Gateway', baseUrl: 'https://user:private@shared.example/v1?token=hidden' }
  const second = { ...provider('second'), name: 'Gateway', baseUrl: 'https://shared.example/alternate' }
  useSettingsStore.setState({ providers: [first, second] })
  const screen = await managementScreen()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.selectionMode' }))
  await fireEvent.press(screen.getByRole('checkbox', { name: 'providerSettings.selectProvider Gateway · shared.example · 1' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.deleteSelected' }))
  const prompt = mockConfirm.mock.calls.at(-1)![0]
  expect(prompt.title).toBe('providerSettings.deleteConnectionsTitle')
  expect(mockTranslate).toHaveBeenCalledWith('providerSettings.deleteConnectionsTitle', { count: 1 })
  expect(prompt.message).toContain('Gateway · shared.example · 1')
  expect(prompt.message).not.toContain('Gateway · shared.example · 2')
  for (const secret of ['user:', 'private', 'hidden', '/v1', 'alternate']) expect(prompt.message).not.toContain(secret)
  expect(mockReferencesLoad).toHaveBeenCalledWith(['first'], expect.any(AbortSignal))
  expect(mockRemove).not.toHaveBeenCalled()
  await screen.unmount()
})

it('lists every reviewed connection and deletes only its snapshot after a new connection arrives', async () => {
  const selected = [provider('Alpha'), provider('Beta')]
  useSettingsStore.setState({ providers: [...selected, provider('Unselected')] })
  const confirmation = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  const screen = await managementScreen()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.selectionMode' }))
  for (const p of selected) await fireEvent.press(screen.getByRole('checkbox', { name: 'providerSettings.selectProvider ' + p.name }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.deleteSelected' }))
  const prompt = mockConfirm.mock.calls.at(-1)![0]
  expect(prompt.message).toContain('Alpha')
  expect(prompt.message).toContain('Beta')
  expect(prompt.message).not.toContain('Unselected')
  expect(mockTranslate).toHaveBeenCalledWith('providerSettings.deleteConnectionsTitle', { count: 2 })
  expect(mockRemove).not.toHaveBeenCalled()
  await act(() => useSettingsStore.setState({ providers: [...selected, provider('Unselected'), provider('Arrived later')] }))
  await act(() => confirmation.resolve(true))
  expect(mockRemove.mock.calls.map(([id]) => id)).toEqual(['Alpha', 'Beta'])
  for (const p of selected) expect(mockRemove).toHaveBeenCalledWith(p.id, { expectedProvider: p, signal: expect.any(AbortSignal) })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'providerSettings.deleteConnectionsDoneMessage' }))
  await screen.unmount()
})

it.each(['providerSettings.clearAll', 'providerSettings.clearInvalid'])('keeps the %s invoker focusable during reference loading and review while rejecting duplicate prompts', async label => {
  const references = deferred<Awaited<ReturnType<typeof mockReferencesLoad>>>()
  const confirmation = deferred<boolean>()
  mockReferencesLoad.mockReturnValueOnce(references.promise)
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  const screen = await managementScreen()
  const trigger = () => screen.getByLabelText(label)
  expect(trigger()).toBeEnabled()
  await fireEvent.press(trigger())
  expect(trigger()).toBeEnabled()
  await fireEvent.press(trigger())
  expect(mockReferencesLoad).toHaveBeenCalledTimes(1)
  await act(() => references.resolve({
    providerIds: ['shown'], groups: [], conversations: { savedInspected: 0, savedRemaining: 0, unreadable: 0, localDrafts: 0 }, capturedAt: 1,
  }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(trigger()).toBeEnabled()
  await fireEvent.press(trigger())
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockReferencesLoad).toHaveBeenCalledTimes(1)
  await act(() => confirmation.resolve(false))
  expect(trigger()).toBeEnabled()
  expect(mockClearAll).not.toHaveBeenCalled()
  expect(mockClearInvalid).not.toHaveBeenCalled()
})

it.each(['providerSettings.clearAll', 'providerSettings.clearInvalid'])('disables %s only after consent and through its pending mutation', async label => {
  const confirmation = deferred<boolean>()
  const mutation = deferred<void>()
  mockConfirm.mockReturnValueOnce(confirmation.promise)
  if (label === 'providerSettings.clearAll') mockClearAll.mockReturnValueOnce(mutation.promise)
  else mockClearInvalid.mockReturnValueOnce(mutation.promise.then(() => 1))
  const screen = await managementScreen()
  const trigger = () => screen.getByLabelText(label)
  await fireEvent.press(trigger())
  expect(trigger()).toBeEnabled()
  await act(() => confirmation.resolve(true))
  expect(trigger()).toBeDisabled()
  await fireEvent.press(trigger())
  expect(mockClearAll.mock.calls.length + mockClearInvalid.mock.calls.length).toBe(1)
  await act(() => mutation.resolve())
  expect(trigger()).toBeEnabled()
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockFlush).toHaveBeenCalledTimes(1)
  expect(mockFlushSettings).toHaveBeenCalledTimes(1)
})

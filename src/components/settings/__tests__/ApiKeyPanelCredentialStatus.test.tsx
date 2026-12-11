import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { ApiKeyPanel } from '../ApiKeyPanel'
import { useSettingsStore } from '@/store/settingsStore'
import { getProviderPreset, maskSecret } from '@/bootstrap/providerRegistry'
import { DEFAULT_PROVIDER_PRESET_ID, normalizeProviderCredentialGroups } from '@/modules/providers'
import type { AIProvider, ProviderCredentialGroup } from '@/types/providerContracts'

let mockLanguage = 'zh-CN'
const mockHydrate = jest.fn()
const mockUpdate = jest.fn()
const mockSync = jest.fn()
const mockProbe = jest.fn()
const mockActivate = jest.fn()
const mockCredentialListeners = new Map<string, Set<() => void>>()
jest.mock('@/bootstrap/secureCredentialStorage', () => ({
  ...jest.requireActual('@/bootstrap/secureCredentialStorage'),
  subscribeProviderCredentialChanges: (providerId: string, listener: () => void) => {
    const listeners = mockCredentialListeners.get(providerId) ?? new Set<() => void>()
    mockCredentialListeners.set(providerId, listeners)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) mockCredentialListeners.delete(providerId)
    }
  },
}))
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('expo-clipboard', () => ({ hasStringAsync: async () => false, getStringAsync: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => {
  const resources: Record<string, unknown> = {
    'zh-CN': require('@/i18n/resources/zh-CN.json'), en: require('@/i18n/resources/en.json'), ja: require('@/i18n/resources/ja.json'),
  }
  const value = key.split('.').reduce<any>((current, part) => current?.[part], resources[mockLanguage])
  return typeof value === 'string' ? value : key
} }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: ({ children }: any) => children }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/providers/ProviderLocalUsage', () => ({ ProviderLocalUsage: () => null }))
jest.mock('@/components/ui/isle', () => ({
  ...jest.requireActual('@/components/ui/isle'), useIsleDialog: () => ({ toast: jest.fn(), notice: jest.fn(), confirm: jest.fn() }),
}))
jest.mock('@/bootstrap/providerRegistry', () => ({
  ...jest.requireActual('@/bootstrap/providerRegistry'), probeProviderPreset: (...args: unknown[]) => mockProbe(...args),
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({ syncAndTestProvider: (...args: unknown[]) => mockSync(...args) }))
jest.mock('@/components/providers/useProviderActivationJob', () => ({
  useProviderActivationJob: () => ({ activateProviders: mockActivate, isActivationRunning: false }),
}))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({ flushPersistedSettings: jest.fn() }))

const initial = useSettingsStore.getState()
const group = (enabled: boolean, apiKey = ''): ProviderCredentialGroup => ({ id: 'stored-key', label: 'Stored key', enabled, apiKey })
const provider = (groups: ProviderCredentialGroup[] = [group(false)]): AIProvider => ({
  id: 'credential-status-fixture', name: 'Credential status fixture', type: getProviderPreset(DEFAULT_PROVIDER_PRESET_ID).type,
  enabled: false, baseUrl: 'https://example.test/v1', apiKey: '', models: [], credentialGroups: groups,
})
function Panel({ view = 'connection' as 'connection' | 'models' }) {
  const current = useSettingsStore(state => state.providers[0])
  return <ApiKeyPanel provider={current} expanded hideHeader initialView={view} />
}
const resource = (key: string) => {
  const resources: Record<string, any> = {
    'zh-CN': require('@/i18n/resources/zh-CN.json'), en: require('@/i18n/resources/en.json'), ja: require('@/i18n/resources/ja.json'),
  }
  return key.split('.').reduce((current, part) => current?.[part], resources[mockLanguage]) as string
}
const disabledText = '已保存密钥均已停用'
beforeEach(() => {
  jest.clearAllMocks()
  mockCredentialListeners.clear()
  mockLanguage = 'zh-CN'
  mockHydrate.mockReset().mockImplementation(async () => ({
    ...useSettingsStore.getState().providers[0],
    credentialGroups: [group(false, 'synthetic-disabled-credential')],
  }))
  useSettingsStore.setState({ ...initial, providers: [provider()], hydrateProviderKey: mockHydrate, updateProvider: mockUpdate })
})
afterEach(() => {
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockSync).not.toHaveBeenCalled()
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockActivate).not.toHaveBeenCalled()
  useSettingsStore.setState(initial, true)
})

it.each([
  ['zh-CN', disabledText], ['en', 'Saved keys are disabled'], ['ja', '保存済みのキーは無効です'],
])('shows saved disabled credentials in %s without presenting them as missing or usable', async (language, expected) => {
  mockLanguage = language
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(expected))).toBeTruthy())
  expect(screen.queryByText(new RegExp(resource('settingsSubsystem.connectionMissing')))).toBeNull()
  expect(screen.queryByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeNull()
})

it('reports missing credentials when disabled metadata has no stored key, even with a leftover legacy key', async () => {
  mockHydrate.mockResolvedValueOnce({ ...provider(), apiKey: 'synthetic-legacy-leftover' })
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(`^${resource('settingsSubsystem.connectionMissing')} · `))).toBeTruthy())
  expect(screen.queryByText(new RegExp(disabledText))).toBeNull()
  expect(screen.queryByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeNull()
})

it('distinguishes an enabled empty group from a saved disabled credential', async () => {
  const groups = [group(false), { ...group(true), id: 'empty-enabled', label: 'Empty enabled' }]
  useSettingsStore.setState({ providers: [provider(groups)] })
  mockHydrate.mockResolvedValueOnce(provider([{ ...groups[0], apiKey: 'synthetic-disabled-credential' }, groups[1]]))
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(disabledText))).toBeTruthy())
  expect(screen.queryByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeNull()
})

it('reports ready when at least one enabled stored credential exists', async () => {
  mockHydrate.mockResolvedValueOnce(provider([group(false, 'synthetic-disabled'),
    { ...group(true, 'synthetic-enabled'), id: 'enabled-key' }]))
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeTruthy())
  expect(screen.queryByText(new RegExp(disabledText))).toBeNull()
})

it.each(['zh-CN', 'en', 'ja'])('shows each key catalog diagnosis in %s without replaying the stored sentence', async language => {
  mockLanguage = language
  const groups: ProviderCredentialGroup[] = [
    { ...group(true), id: 'slow', label: 'Slow key', availableModels: ['cached'], modelCatalogKnown: true,
      lastModelSyncStatus: 'bad', lastModelSyncCode: 'timeout', lastModelSyncMessage: 'Previous-language timeout' },
    { ...group(true), id: 'locked', label: 'Locked key', lastModelSyncStatus: 'bad', lastModelSyncCode: 'bad_auth' },
    { ...group(true), id: 'fresh', label: 'Fresh key', lastModelSyncStatus: 'ok', lastModelSyncCode: 'ok' },
  ]
  const current: AIProvider = { ...provider(groups), lastModelSyncStatus: 'ok', lastModelSyncCode: 'ok' }
  useSettingsStore.setState({ providers: [current] })
  mockHydrate.mockResolvedValue({ ...current, credentialGroups: groups.map(item => ({ ...item, apiKey: `synthetic-${item.id}` })) })
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeTruthy())
  expect(within(screen.getByTestId('provider-credential-slow')).getByText(resource('messageBubble.error.timeout'))).toBeTruthy()
  expect(within(screen.getByTestId('provider-credential-locked')).getByText(resource('messageBubble.error.bad_auth'))).toBeTruthy()
  expect(within(screen.getByTestId('provider-credential-fresh')).queryByText(resource('messageBubble.error.timeout'))).toBeNull()
  expect(screen.queryByText('Previous-language timeout')).toBeNull()
})

it('keeps legacy connections with a stored key ready', async () => {
  useSettingsStore.setState({ providers: [{ ...provider(), credentialGroups: undefined }] })
  mockHydrate.mockResolvedValueOnce({ ...provider(), credentialGroups: undefined, apiKey: 'synthetic-legacy' })
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeTruthy())
  expect(screen.queryByText(new RegExp(disabledText))).toBeNull()
})

it.each(['zh-CN', 'en', 'ja'])('shows a stored primary key summary in %s without an empty-key message or exposed input', async language => {
  mockLanguage = language
  const primaryKey = 'synthetic-legacy-primary-summary'
  const current = { ...provider(), credentialGroups: undefined }
  useSettingsStore.setState({ providers: [current] })
  mockHydrate.mockResolvedValueOnce(normalizeProviderCredentialGroups({ ...current, apiKey: primaryKey }))
  const screen = await render(<Panel />)

  await waitFor(() => expect(screen.getByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeOnTheScreen())

  expect(screen.queryByText(resource('apiKeyPanel.noCredentialGroups'))).toBeNull()
  expect(screen.getByText(maskSecret(primaryKey))).toBeOnTheScreen()
  expect(screen.queryByDisplayValue(primaryKey)).toBeNull()
  expect(screen.queryByText(primaryKey)).toBeNull()
})

it('does not present a primary key read that is loading or failed as an empty connection', async () => {
  useSettingsStore.setState({ providers: [{ ...provider(), credentialGroups: [] }] })
  let reject!: (error: Error) => void
  mockHydrate.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  const screen = await render(<Panel />)
  expect(screen.queryByText(resource('apiKeyPanel.noCredentialGroups'))).toBeNull()

  await act(() => reject(Error('Synthetic primary read failure')))

  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(new RegExp(resource('settingsSubsystem.loadFailed'))))
  expect(screen.queryByText(resource('apiKeyPanel.noCredentialGroups'))).toBeNull()
})

it.each([undefined, []])('keeps the empty primary connection message for metadata groups %j', async credentialGroups => {
  const current = { ...provider(), credentialGroups }
  useSettingsStore.setState({ providers: [current] })
  mockHydrate.mockResolvedValueOnce(current)
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(`^${resource('settingsSubsystem.connectionMissing')} · `))).toBeOnTheScreen())
  expect(screen.getByText(resource('apiKeyPanel.noCredentialGroups'))).toBeOnTheScreen()
})

it('retains a secure read failure and can retry into the saved-disabled state without probing', async () => {
  mockHydrate.mockRejectedValueOnce(Error('synthetic secure-storage failure'))
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(new RegExp(resource('settingsSubsystem.loadFailed'))))
  await fireEvent.press(within(screen.getByRole('alert').parent!).getByRole('button', { name: resource('common.retry') }))
  await waitFor(() => expect(screen.getByText(new RegExp(disabledText))).toBeTruthy())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(mockHydrate).toHaveBeenCalledTimes(2)
})

it('ignores a late disabled-credential read after leaving the connection tab', async () => {
  let finish!: (value: AIProvider) => void
  mockHydrate.mockImplementationOnce(() => new Promise<AIProvider>(resolve => { finish = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: resource('apiKeyPanel.workspaceModels') }))
  await act(() => finish(provider([group(false, 'synthetic-disabled-credential')])))
  expect(screen.queryByText(new RegExp(disabledText))).toBeNull()
  expect(screen.getByText(new RegExp(resource('settingsSubsystem.savedNotVerified')))).toBeTruthy()
})

it.each(['success', 'failure'] as const)('retires a late %s after a key change notification and releases its observers', async outcome => {
  const current = provider([group(true)])
  useSettingsStore.setState({ providers: [current] })
  let finish!: (value: AIProvider) => void
  let fail!: (error: Error) => void
  mockHydrate.mockImplementationOnce(() => new Promise<AIProvider>((resolve, reject) => { finish = resolve; fail = reject }))
    .mockResolvedValue(current)
  const screen = await render(<Panel />)
  const previousSignal = mockHydrate.mock.calls[0][1]?.signal as AbortSignal
  await act(() => { for (const listener of [...mockCredentialListeners.get(current.id)!]) listener() })
  expect(previousSignal.aborted).toBe(true)
  await waitFor(() => expect(screen.getByText(new RegExp(`^${resource('settingsSubsystem.connectionMissing')} · `))).toBeOnTheScreen())

  await act(() => outcome === 'success' ? finish(provider([group(true, 'synthetic-obsolete-key')])) : fail(Error('Synthetic obsolete read')))

  expect(screen.getByText(new RegExp(`^${resource('settingsSubsystem.connectionMissing')} · `))).toBeOnTheScreen()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText(maskSecret('synthetic-obsolete-key'))).toBeNull()
  expect(mockHydrate).toHaveBeenCalledTimes(2)
  const currentSignal = mockHydrate.mock.calls[1][1].signal as AbortSignal
  await screen.unmount()
  expect(currentSignal.aborted).toBe(true)
  expect(mockCredentialListeners.size).toBe(0)
})

it('invalidates a saved status on another tab without reading credentials until the connection tab opens', async () => {
  mockHydrate.mockResolvedValueOnce(provider([group(true, 'synthetic-stored-key')]))
  const screen = await render(<Panel />)
  await waitFor(() => expect(screen.getByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeOnTheScreen())
  await fireEvent.press(screen.getByRole('tab', { name: resource('apiKeyPanel.workspaceModels') }))
  expect(mockHydrate).toHaveBeenCalledTimes(1)

  await act(() => { for (const listener of [...mockCredentialListeners.get(provider().id)!]) listener() })

  expect(mockHydrate).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(new RegExp(resource('settingsSubsystem.connectionReady')))).toBeNull()
  expect(screen.getByText(new RegExp(resource('settingsSubsystem.savedNotVerified')))).toBeOnTheScreen()
  mockHydrate.mockResolvedValueOnce(provider([group(true)]))
  await fireEvent.press(screen.getByRole('tab', { name: resource('apiKeyPanel.workspaceConnection') }))
  await waitFor(() => expect(screen.getByText(new RegExp(`^${resource('settingsSubsystem.connectionMissing')} · `))).toBeOnTheScreen())
  expect(mockHydrate).toHaveBeenCalledTimes(2)
  await screen.unmount()
  expect(mockCredentialListeners.size).toBe(0)
})

it.each([
  ['zh-CN', '已保存密钥均已停用'], ['en', 'Saved keys are disabled'], ['ja', '保存済みのキーは無効です'],
])('using a model reports disabled stored keys in %s without changing preferences', async (language, expected) => {
  mockLanguage = language
  useSettingsStore.setState({ providers: [{ ...provider(), models: ['qa-model'], manualModels: ['qa-model'] }] })
  const before = useSettingsStore.getState().settings
  const screen = await render(<Panel view="models" />)
  await fireEvent.press(screen.getByTestId('provider-use-model-qa-model'))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(expected))
  expect(screen.queryByText(resource('chat.providerMissingKey'))).toBeNull()
  expect(useSettingsStore.getState().settings).toEqual(before)
})

it.each([
  ['disabled', [group(false, 'synthetic-stored-disabled')], 'settingsSubsystem.connectionKeysDisabled'],
  ['missing', [group(false)], 'chat.providerMissingKey'],
  ['empty enabled and stored disabled', [group(false, 'synthetic-stored-disabled'), { ...group(true), id: 'empty' }], 'settingsSubsystem.connectionKeysDisabled'],
])('model choice cannot use a leftover primary key when explicit groups are %s', async (_name, groups, issue) => {
  const current = { ...provider(groups as ProviderCredentialGroup[]), models: ['qa-model'], manualModels: ['qa-model'] }
  useSettingsStore.setState({ providers: [current] })
  mockHydrate.mockImplementation(async () => ({ ...current, apiKey: 'synthetic-leftover-primary' }))
  const before = useSettingsStore.getState().settings
  const screen = await render(<Panel view="models" />)
  await fireEvent.press(screen.getByTestId('provider-use-model-qa-model'))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(resource(issue as string)))
  expect(useSettingsStore.getState().settings).toEqual(before)
})

it('does not make a cached model the default when its only owning key is missing', async () => {
  const groups: ProviderCredentialGroup[] = [
    { id: 'fresh', label: 'Fresh key', enabled: true, availableModels: ['fresh-model'], lastModelSyncStatus: 'ok' },
    { id: 'cached', label: 'Cached key', enabled: true, availableModels: ['cached-model'], modelCatalogKnown: true, lastModelSyncStatus: 'bad' },
  ]
  const current = { ...provider(groups), models: ['fresh-model', 'cached-model'], enabledModels: ['cached-model'], manualModels: [] }
  useSettingsStore.setState({ providers: [current] })
  mockHydrate.mockResolvedValue({ ...current, credentialGroups: [{ ...groups[0], apiKey: 'synthetic-fresh-key' }, groups[1]] })
  const before = useSettingsStore.getState().settings
  const screen = await render(<Panel view="models" />)
  await fireEvent.press(screen.getByTestId('provider-use-model-cached-model'))
  await waitFor(() => expect(screen.getByText(resource('apiKeyPanel.modelKeyUnavailable'))).toBeTruthy())
  expect(screen.getByRole('tab', { name: resource('apiKeyPanel.workspaceConnection') }).props.accessibilityState.selected).toBe(true)
  expect(useSettingsStore.getState().settings).toEqual(before)
})

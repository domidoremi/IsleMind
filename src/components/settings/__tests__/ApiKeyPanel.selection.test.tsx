import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { ApiKeyPanel } from '@/components/settings/ApiKeyPanel'
import { useSettingsStore } from '@/store/settingsStore'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { settingsStorePersistence } from '@/bootstrap/settingsStorePersistence'
import { APPLICATION_DATA_STORAGE_KEYS } from '@/bootstrap/applicationDataRecords'
import { getPolicyAllowedProviderModels } from '@/bootstrap/providerModelAccess'
import { chooseCredentialForModel, countProviderCredentialsForModel, runCredentialGroupModelSync } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'

// This guard travels with the test when it is promoted to src; no candidate setup is required.
jest.setTimeout(30000)
const selectionNetworkAttempts: string[] = []
const restoreSelectionNetwork: Array<() => void> = []
const denySelectionNetwork = (kind: string) => (): never => {
  selectionNetworkAttempts.push(kind)
  throw Error('Provider selection regression forbids network: ' + kind)
}
beforeAll(() => {
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(denySelectionNetwork('fetch'))
  restoreSelectionNetwork.push(() => fetchSpy.mockRestore())
  if (globalThis.XMLHttpRequest) {
    const xhrSpy = jest.spyOn(globalThis.XMLHttpRequest.prototype, 'send').mockImplementation(denySelectionNetwork('XHR'))
    restoreSelectionNetwork.push(() => xhrSpy.mockRestore())
  }
  for (const name of ['node:http', 'node:https']) {
    const transport = require(name)
    for (const method of ['request', 'get']) {
      const spy = jest.spyOn(transport, method).mockImplementation(denySelectionNetwork(name + '.' + method))
      restoreSelectionNetwork.push(() => spy.mockRestore())
    }
  }
  const socketSpy = jest.spyOn(require('node:net').Socket.prototype, 'connect').mockImplementation(denySelectionNetwork('socket'))
  restoreSelectionNetwork.push(() => socketSpy.mockRestore())
})
beforeEach(() => { selectionNetworkAttempts.length = 0 })
afterEach(() => { expect(selectionNetworkAttempts).toEqual([]) })
afterAll(() => { for (const restore of restoreSelectionNetwork.reverse()) restore() })

const mockToast = jest.fn()
const mockClipboardText = jest.fn()
const mockProbe = jest.fn(() => { throw Error('Unexpected provider probe') })
const mockActivation = jest.fn(() => { throw Error('Unexpected activation') })
const mockCatalogRefresh = jest.fn()
const mockAvailabilityChange = jest.fn(async (_ids: readonly string[], mutation: () => Promise<unknown>) => mutation())
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, args?: { count?: number }) => key === 'apiKeyPanel.modelCount' ? `${key}:${args?.count}` : key,
  i18n: { language: 'en' },
}) }))
jest.mock('expo-clipboard', () => ({ hasStringAsync: async () => true, getStringAsync: () => mockClipboardText() }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/providers/ProviderLocalUsage', () => ({ ProviderLocalUsage: () => null }))
jest.mock('@/components/ui/isle', () => ({
  ...jest.requireActual('@/components/ui/isle'),
  useIsleDialog: () => ({ toast: mockToast, notice: mockToast, confirm: jest.fn(async () => false) }),
}))
jest.mock('@/bootstrap/providerRegistry', () => ({
  ...jest.requireActual('@/bootstrap/providerRegistry'), probeProviderPreset: () => mockProbe(),
}))
jest.mock('@/components/providers/useProviderActivationJob', () => ({
  useProviderActivationJob: () => ({ isActivationRunning: false, activateProviders: () => mockActivation() }),
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({ syncAndTestProvider: (...args: unknown[]) => mockCatalogRefresh(...args) }))
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: (...args: Parameters<typeof mockAvailabilityChange>) => mockAvailabilityChange(...args),
  providerModelAvailabilityRuntime: { invalidateAll: jest.fn(async () => undefined) },
}))
jest.mock('@/bootstrap/androidStatusNotification', () => ({
  updateAndroidStatusNotification: jest.fn(async () => ({ shown: false })), clearAndroidStatusNotification: jest.fn(async () => undefined),
}))
jest.mock('@/platform/native/runtimeLog', () => ({
  readStoredRuntimeLogOptions: async () => ({ enabled: false }), appendRuntimeLog: jest.fn(async () => undefined),
}))

const initial = useSettingsStore.getState()
const records = new Map<string, string>()
const secureRecords = new Map<string, string>()
const existingProvider: AIProvider = {
  id: 'selection-fixture', name: 'Selection fixture', type: 'openai-compatible',
  presetId: 'custom-endpoint', detectedPresetId: 'custom-endpoint',
  baseUrl: 'https://selection-fixture.invalid/v1', wireProtocol: 'openai-compatible',
  apiKey: '', enabled: false, models: ['saved-model', 'disabled-model'], manualModels: ['saved-model', 'disabled-model'],
  enabledModels: ['saved-model'],
}

beforeEach(async () => {
  jest.clearAllMocks()
  mockCatalogRefresh.mockReset().mockImplementation(() => mockActivation())
  records.clear()
  secureRecords.clear()
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => records.get(key) ?? null)
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => { records.set(key, value) })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => { records.delete(key) })
  jest.mocked(SecureStore.getItemAsync).mockImplementation(async key => secureRecords.get(key) ?? null)
  jest.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => { secureRecords.set(key, value) })
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => { secureRecords.delete(key) })
  useSettingsStore.setState(initial, true)
  expect(jest.isMockFunction(useSettingsStore.getState().updateProvider)).toBe(false)
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, JSON.stringify({
    ...initial.settings, language: 'en', defaultProvider: null, lastPreferredModel: undefined,
    webSearchEnabled: false, searchProvider: 'off', webSearchMode: 'off',
    providerAllowlist: [], modelBlocklist: [], memoryEnabled: false, knowledgeEnabled: false,
    mcpEnabled: false, skillsEnabled: false, hapticsEnabled: false, systemStatusNotificationsEnabled: false,
  }))
  records.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, JSON.stringify([existingProvider]))
  records.set('@islemind/language-source', 'user')
  bindSettingsStorePersistence(settingsStorePersistence)
  await useSettingsStore.getState().load()
  await flushPersistedSettings()
  await useSettingsStore.getState().flushProviderPersistence()
})

afterEach(async () => {
  await cleanup()
  await flushPersistedSettings()
  await useSettingsStore.getState().flushProviderPersistence()
  releaseSettingsStorePersistence(settingsStorePersistence)
  useSettingsStore.setState(initial, true)
  expect(mockActivation).not.toHaveBeenCalled()
  expect(mockProbe).not.toHaveBeenCalled()
})

function Panel() {
  const provider = useSettingsStore(state => state.providers[0])
  return <ApiKeyPanel provider={provider} expanded hideHeader initialView="connection" />
}
type Screen = Awaited<ReturnType<typeof render>>
function config(enabledModels?: string[], models = ['saved-model', 'import-a', 'import-b']) {
  return JSON.stringify({ baseUrl: existingProvider.baseUrl, apiKey: 'synthetic-selection-only', models, ...(enabledModels === undefined ? {} : { enabledModels }) })
}
async function paste(screen: Screen, text: string) {
  mockClipboardText.mockResolvedValue(text)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' })))
}
async function editModels(screen: Screen, value?: string) {
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  if (value !== undefined) await fireEvent.changeText(screen.getByLabelText('apiKeyPanel.customModels'), value)
}
async function addAlias(screen: Screen, alias: string, target: string) {
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addAlias' }))
  const aliases = screen.getAllByPlaceholderText('apiKeyPanel.aliasDisplayName')
  const targets = screen.getAllByPlaceholderText('apiKeyPanel.aliasTargetModel')
  await fireEvent.changeText(aliases[aliases.length - 1], alias)
  await fireEvent.changeText(targets[targets.length - 1], target)
}
async function save(screen: Screen) {
  mockToast.mockClear()
  await fireEvent.press(screen.getAllByRole('button', { name: /^(common.save|settingsSubsystem.saveChoose)$/ })[0])
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' })))
  await useSettingsStore.getState().flushProviderPersistence()
}
async function verifyAndReload(screen: Screen, selection: string[], manualModels?: string[]) {
  const current = useSettingsStore.getState().providers[0]
  expect(current.enabledModels).toEqual(selection)
  if (manualModels) expect(current.manualModels).toEqual(manualModels)
  expect(current.enabled).toBe(false)
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
  expect(getPolicyAllowedProviderModels(current, useSettingsStore.getState().settings).sort()).toEqual([...selection].sort())
  const persisted: AIProvider[] = JSON.parse(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)!)
  expect(persisted[0].enabledModels).toEqual(selection)
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await act(async () => { await useSettingsStore.getState().load() })
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(selection)
}

it('warns when only one enabled key refreshes and preserves model ownership and review choices after reload', async () => {
  const store = useSettingsStore.getState()
  await store.updateProvider(existingProvider.id, {
    models: ['removed-a', 'saved-model', 'shared-model', 'cached-b-only'], manualModels: [], enabledModels: ['saved-model'],
    lastModelSyncStatus: 'ok', modelCatalogKnown: true,
    credentialGroups: [
      { id: 'key-a', label: 'A', enabled: true, apiKey: 'synthetic-review-a',
        availableModels: ['removed-a', 'shared-model'], modelCatalogKnown: true, lastModelSyncStatus: 'ok' },
      { id: 'key-b', label: 'B', enabled: true, apiKey: 'synthetic-review-b',
        availableModels: ['saved-model', 'shared-model', 'cached-b-only'], modelCatalogKnown: true, lastModelSyncStatus: 'ok' },
    ],
  })
  const discover = jest.fn(async (_provider: AIProvider, group: { id: string }) => {
    if (group.id === 'key-b') throw new Error('Synthetic key directory not available')
    return [{ id: 'fresh-model', name: 'Fresh model', provider: 'openai-compatible' as const },
      { id: 'shared-model', name: 'Shared model', provider: 'openai-compatible' as const }]
  })
  mockCatalogRefresh.mockImplementationOnce(async (current: AIProvider) => {
    const hydrated = (await store.hydrateProviderKey(current.id))!
    const refreshed = await runCredentialGroupModelSync(hydrated, { fetchModels: discover, delay: async () => {} })
    await store.updateProvider(current.id, refreshed, { expectedProvider: current })
    await store.flushProviderPersistence()
    return { synced: true, syncedGroups: 1 }
  })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
    title: 'apiKeyPanel.fetchAndTestNeedsCheck', tone: 'amber',
  })))
  expect(discover).toHaveBeenCalledTimes(2)
  expect(within(screen.getByTestId('provider-model-sync-issue')).getByText('apiKeyPanel.modelFetchPartial')).toBeTruthy()
  expect(screen.getAllByRole('checkbox')).toHaveLength(4)
  expect(screen.getByTestId('provider-select-model-saved-model').props.accessibilityState.checked).toBe(true)
  expect(screen.getByTestId('provider-select-model-fresh-model').props.accessibilityState.checked).toBe(false)
  expect(screen.getByTestId('provider-select-model-shared-model').props.accessibilityState.checked).toBe(false)
  expect(screen.queryByTestId('provider-select-model-removed-a')).toBeNull()
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['saved-model'])
  await fireEvent.press(screen.getByTestId('provider-select-model-fresh-model'))
  await save(screen)
  await verifyAndReload(screen, ['saved-model', 'fresh-model'], [])

  const reloaded = (await store.hydrateProviderKey(existingProvider.id))!
  expect(reloaded.credentialGroups).toMatchObject([
    { id: 'key-a', lastModelSyncStatus: 'ok', availableModels: ['fresh-model', 'shared-model'] },
    { id: 'key-b', lastModelSyncStatus: 'bad', availableModels: ['saved-model', 'shared-model', 'cached-b-only'] },
  ])
  expect(countProviderCredentialsForModel(reloaded, 'shared-model')).toBe(2)
  expect(chooseCredentialForModel(reloaded, 'saved-model').credentialGroupId).toBe('key-b')
  expect(chooseCredentialForModel(reloaded, 'fresh-model').credentialGroupId).toBe('key-a')
  expect(countProviderCredentialsForModel(reloaded, 'removed-a')).toBe(0)
  const reopened = await render(<Panel />)
  const freshKey = within(reopened.getByTestId('provider-credential-key-a'))
  const staleKey = within(reopened.getByTestId('provider-credential-key-b'))
  expect(freshKey.getByText('apiKeyPanel.modelCount:2')).toBeTruthy()
  expect(freshKey.queryByText('apiKeyPanel.syncFailed')).toBeNull()
  expect(staleKey.getByText('apiKeyPanel.modelCount:3')).toBeTruthy()
  expect(staleKey.getByText('apiKeyPanel.syncFailed')).toBeTruthy()
  await fireEvent.press(reopened.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  expect(within(reopened.getByTestId('provider-model-sync-issue')).getByText('apiKeyPanel.modelFetchPartial')).toBeTruthy()
  expect(reopened.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' })).toBeTruthy()
  expect(reopened.getByTestId('provider-use-model-saved-model')).toBeTruthy()
  expect(reopened.getByTestId('provider-use-model-fresh-model')).toBeTruthy()
  expect(reopened.queryByTestId('provider-use-model-shared-model')).toBeNull()
  await fireEvent.press(reopened.getByTestId('provider-use-model-fresh-model'))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.modelSelected' })))
  const savedSettings = JSON.parse(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)!)
  expect(savedSettings.defaultProvider).toBe(existingProvider.id)
  expect(savedSettings.lastPreferredModel).toMatchObject({ providerId: existingProvider.id, model: 'fresh-model' })
})

it('keeps the saved selection when a partial refresh leaves nothing to review, then opens on recovery', async () => {
  const store = useSettingsStore.getState()
  const model = 'saved-model'
  await store.updateProvider(existingProvider.id, {
    models: [model], manualModels: [], enabledModels: [model], modelCatalogKnown: true, lastModelSyncStatus: 'ok',
    credentialGroups: [
      { id: 'key-a', label: 'A', enabled: true, apiKey: 'synthetic-review-a', availableModels: [model], lastModelSyncStatus: 'ok' },
      { id: 'key-b', label: 'B', enabled: true, apiKey: 'synthetic-review-b' },
    ],
  })
  let recovered = false
  mockCatalogRefresh.mockImplementation(async (current: AIProvider) => {
    const hydrated = (await store.hydrateProviderKey(current.id))!
    const refreshed = await runCredentialGroupModelSync(hydrated, { delay: async () => {},
      async fetchModels(_provider, group) {
        if (group.id === 'key-a') return []
        if (!recovered) throw new Error('Synthetic backup catalog unavailable')
        return [{ id: model, name: model, provider: current.type }]
      },
    })
    await store.updateProvider(current.id, refreshed, { expectedProvider: current })
    await store.flushProviderPersistence()
    return { synced: true }
  })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.fetchAndTestNeedsCheck' })))
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ models: [], enabledModels: [model] })
  expect(screen.queryByText('apiKeyPanel.modelsSelectedCount')).toBeNull()
  expect(screen.getByTestId('provider-model-empty')).toBeTruthy()

  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await act(async () => { await store.load() })
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual([model])
  const reopened = await render(<Panel />)
  await fireEvent.press(reopened.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  recovered = true
  await fireEvent.press(reopened.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' }))
  await waitFor(() => expect(reopened.getByTestId(`provider-select-model-${model}`)).toHaveProp('accessibilityState', { checked: true, disabled: false }))
  await save(reopened)
  await verifyAndReload(reopened, [model], [])
})

it('keeps the durable model choice intact on a settings write failure and retries in one snapshot', async () => {
  await useSettingsStore.getState().updateProvider(existingProvider.id, {
    credentialGroups: [{ id: 'selection-key', label: 'Selection key', enabled: true, apiKey: 'synthetic-selection-key' }],
  })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  const settingKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
  const choice = (value: string) => {
    const { defaultProvider, lastPreferredModel } = JSON.parse(value)
    return { defaultProvider, lastPreferredModel }
  }
  const before = choice(records.get(settingKey)!)
  expect(before).toEqual({ defaultProvider: null, lastPreferredModel: undefined })
  const incoming = {
    defaultProvider: existingProvider.id,
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: existingProvider.id, model: 'saved-model' },
  }
  const persist = jest.mocked(AsyncStorage.setItem).getMockImplementation()!
  const committed: ReturnType<typeof choice>[] = []
  let fail = true
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key !== settingKey) return persist(key, value)
    const next = choice(value)
    if (fail && next.defaultProvider === existingProvider.id) throw Error('Synthetic settings write failure')
    await persist(key, value)
    committed.push(next)
  })
  const selectModel = () => fireEvent.press(screen.getByTestId('provider-use-model-saved-model'))
  await selectModel()
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' })))
  const afterFailure = choice(records.get(settingKey)!)
  const writesAfterFailure = committed.slice()
  const reportedSuccessAfterFailure = mockToast.mock.calls.some(([message]) => message.title === 'providerSettings.modelSelected')

  fail = false
  await selectModel()
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.modelSelected' })))
  expect(afterFailure).toEqual(before)
  expect(writesAfterFailure).toEqual([])
  expect(reportedSuccessAfterFailure).toBe(false)
  expect(committed).toEqual([incoming])
  expect(choice(records.get(settingKey)!)).toEqual(incoming)
  await screen.unmount()
  useSettingsStore.setState({ settings: initial.settings })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().settings).toMatchObject(incoming)
})

it.each([{ selection: [] }, { selection: ['import-a'] }])('keeps explicit clipboard selection $selection with new imported IDs through Save and reload', async ({ selection }) => {
  const screen = await render(<Panel />)
  await paste(screen, config(selection))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['saved-model'])
  await save(screen)
  await verifyAndReload(screen, selection, ['saved-model', 'import-a', 'import-b'])
})

it.each([{ selection: [] }, { selection: ['disabled-model'] }])('retains imported selection $selection when cancelling catalog review', async ({ selection }) => {
  const screen = await render(<Panel />)
  await paste(screen, config(selection, existingProvider.models))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  const savedModel = screen.getByTestId('provider-select-model-saved-model')
  expect(savedModel).toHaveProp('accessibilityState', { checked: false, disabled: false })
  await fireEvent.press(savedModel)
  expect(savedModel).toHaveProp('accessibilityState', { checked: true, disabled: false })
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['saved-model'])

  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await save(screen)
  await verifyAndReload(screen, selection, existingProvider.models)
})

it('retains a newer explicit import when a catalog review is already open', async () => {
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.press(screen.getByTestId('provider-select-model-disabled-model'))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await paste(screen, config(['disabled-model'], existingProvider.models))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  expect(screen.getByTestId('provider-select-model-saved-model')).toHaveProp('accessibilityState', { checked: false, disabled: false })
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await save(screen)
  await verifyAndReload(screen, ['disabled-model'], existingProvider.models)
})

it('accepts explicit selection pasted into the address field', async () => {
  const screen = await render(<Panel />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), config(['import-b']))
  await save(screen)
  await verifyAndReload(screen, ['import-b'])
})

it('keeps a tagged model ID exact when importing a manual model and saving again after reload', async () => {
  const model = 'qwen2.5:7b'
  const screen = await render(<Panel />)
  await paste(screen, JSON.stringify({ baseUrl: existingProvider.baseUrl, manualModels: [model], enabledModels: [model],
    credentialGroups: [{ apiKey: 'synthetic-tagged-model-key', availableModels: [], modelCatalogKnown: true }],
  }))
  const expectedManual = [...existingProvider.manualModels!, model]
  await save(screen)
  await verifyAndReload(screen, [model], expectedManual)
  expect(useSettingsStore.getState().providers[0].manualModels).toEqual(expectedManual)

  const reopened = await render(<Panel />)
  await fireEvent.changeText(reopened.getByLabelText('providerSettings.name'), 'Renamed fixture')
  await save(reopened)
  await verifyAndReload(reopened, [model], expectedManual)
})

it.each([undefined, ['only-in-catalog', 'explicit-manual'], []])(
  'merges a structured catalog without replacing existing or unsaved manual edits (manualModels: %j)', async manualModels => {
    const screen = await render(<Panel />)
    await editModels(screen, 'saved-model\ndisabled-model\nunsaved-model')
    await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
    await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
    await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'synthetic-unsaved-token')
    await paste(screen, JSON.stringify({ baseUrl: existingProvider.baseUrl, models: ['only-in-catalog', 'unowned-model'], manualModels,
      credentialGroups: [
        { apiKey: 'synthetic-inactive-catalog', label: 'Inactive catalog', enabled: false,
          modelCatalogKnown: true, availableModels: ['only-in-catalog'] },
        { apiKey: 'synthetic-active-key', label: 'Active key', enabled: true },
      ],
    }))
    await save(screen)
    const addedManual = manualModels ?? ['unowned-model']
    await verifyAndReload(screen, ['saved-model', 'unsaved-model', ...addedManual],
      ['saved-model', 'disabled-model', 'unsaved-model', ...addedManual])
    const provider = (await useSettingsStore.getState().hydrateProviderKey(existingProvider.id))!
    expect(provider.credentialGroups).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Inactive catalog', enabled: false, availableModels: ['only-in-catalog'] }),
      expect.objectContaining({ apiKey: 'synthetic-unsaved-token', enabled: true }),
    ]))
    expect(countProviderCredentialsForModel(provider, 'only-in-catalog')).toBe(0)
    expect(chooseCredentialForModel(provider, 'only-in-catalog').source).toEqual({ kind: 'none' })
  },
)

it.each([
  { kind: 'invalidated catalog history', models: ['old-connection-model', 'old-key-model', 'new-manual-model'], modelCatalogKnown: undefined,
    invalidatedCatalogModels: ['old-connection-model'], groupHistory: ['old-key-model'], manual: ['new-manual-model'] },
  { kind: 'confirmed connection catalog', models: ['legacy-remote-model'], modelCatalogKnown: true,
    invalidatedCatalogModels: undefined, groupHistory: undefined, manual: [] },
])('does not turn saved import catalogs into manual models ($kind)', async ({
  models, modelCatalogKnown, invalidatedCatalogModels, groupHistory, manual,
}) => {
  const screen = await render(<Panel />)
  await paste(screen, JSON.stringify({ baseUrl: existingProvider.baseUrl, models, modelCatalogKnown, invalidatedCatalogModels,
    credentialGroups: [{ apiKey: 'synthetic-unverified-catalog-key', invalidatedCatalogModels: groupHistory }],
  }))
  await save(screen)
  const expectedManual = [...existingProvider.manualModels!, ...manual]
  await verifyAndReload(screen, ['saved-model', ...manual], expectedManual)
  expect(useSettingsStore.getState().providers[0].manualModels).toEqual(expectedManual)
})

it('preserves a newer local address instead of applying a late clipboard configuration', async () => {
  let finish!: (text: string) => void
  const pending = new Promise<string>(resolve => { finish = resolve })
  mockClipboardText.mockReturnValueOnce(pending)
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(mockClipboardText).toHaveBeenCalledTimes(1))
  const address = 'https://newer-local-fixture.invalid/v1'
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), address)
  await act(async () => { finish(config(['import-a'])); await pending })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(screen.getByLabelText('providerSettings.baseUrl').props.value).toBe(address)
  await save(screen)
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ baseUrl: address, manualModels: existingProvider.manualModels })
})

it('imports explicit empty selection when all model IDs already exist (old regression)', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config([], existingProvider.models))
  await save(screen)
  await verifyAndReload(screen, [])
})

it('retains the saved selection and auto-enables newly typed manual models', async () => {
  const screen = await render(<Panel />)
  await editModels(screen, 'saved-model\ndisabled-model\nmanual-new')
  await save(screen)
  await verifyAndReload(screen, ['saved-model', 'manual-new'])
})

it('auto-enables a manually added alias without enabling a previously disabled model', async () => {
  const screen = await render(<Panel />)
  await editModels(screen)
  await addAlias(screen, 'manual-alias', 'saved-model')
  await save(screen)
  await verifyAndReload(screen, ['saved-model', 'manual-alias'])
})

it('auto-enables manual additions after an explicit import while retaining its partial selection', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config(['import-a']))
  await editModels(screen, 'saved-model\nimport-a\nimport-b\nmanual-new')
  await addAlias(screen, 'manual-alias', 'import-a')
  await save(screen)
  await verifyAndReload(screen, ['import-a', 'manual-new', 'manual-alias'])
})

it('lets an explicit empty import override manual additions made earlier in the draft', async () => {
  const screen = await render(<Panel />)
  await editModels(screen, 'saved-model\ndisabled-model\nmanual-before-import')
  await addAlias(screen, 'alias-before-import', 'saved-model')
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await paste(screen, config([], ['saved-model', 'manual-before-import', 'import-a']))
  await save(screen)
  await verifyAndReload(screen, [])
})

it('uses the most recent explicit selection after repeated imports', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config(['import-a']))
  await paste(screen, config([], ['saved-model', 'import-a', 'import-c']))
  await save(screen)
  await verifyAndReload(screen, [], ['saved-model', 'import-a', 'import-c'])
})

it('keeps auto-enable behavior for an import that omits enabledModels', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config())
  await save(screen)
  await verifyAndReload(screen, ['saved-model', 'import-a', 'import-b'])
})

it('resets the addition baseline after Save so later edits preserve selection', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config([]))
  await save(screen)
  await editModels(screen, 'saved-model\nimport-a\nimport-b\nmanual-later')
  await save(screen)
  await verifyAndReload(screen, ['manual-later'])
})

it('preserves explicit selection after a failed durable write and retry', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config(['import-b']))
  const persist = jest.mocked(AsyncStorage.setItem).getMockImplementation()!
  let fail = true
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === APPLICATION_DATA_STORAGE_KEYS.PROVIDERS && fail) throw Error('Synthetic storage failure')
    return persist(key, value)
  })
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' })))
  fail = false
  await save(screen)
  await verifyAndReload(screen, ['import-b'])
})

it('enables only later manual additions after an explicit empty import', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config([]))
  await editModels(screen, 'saved-model\nimport-a\nimport-b\nmanual-new')
  await addAlias(screen, 'manual-alias', 'manual-new')
  await save(screen)
  await verifyAndReload(screen, ['manual-new', 'manual-alias'])
})

it('auto-enables a manual addition when the saved selection is explicitly empty', async () => {
  await useSettingsStore.getState().updateProvider(existingProvider.id, { enabledModels: [] })
  const screen = await render(<Panel />)
  await editModels(screen, 'saved-model\ndisabled-model\nmanual-new')
  await save(screen)
  await verifyAndReload(screen, ['manual-new'])
})

it('keeps legacy undefined selection while adding a manual model', async () => {
  await useSettingsStore.getState().updateProvider(existingProvider.id, { enabledModels: undefined })
  const screen = await render(<Panel />)
  await editModels(screen, 'saved-model\ndisabled-model\nmanual-new')
  await save(screen)
  expect(useSettingsStore.getState().providers[0].enabledModels).toBeUndefined()
  expect(getPolicyAllowedProviderModels(useSettingsStore.getState().providers[0], useSettingsStore.getState().settings)).toEqual(['saved-model', 'disabled-model', 'manual-new'])
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await act(async () => { await useSettingsStore.getState().load() })
  expect(useSettingsStore.getState().providers[0].enabledModels).toBeUndefined()
})

it.each(['save', 'select-matching', 'deselect'] as const)('preserves default model selection unless it changes (%s)', async action => {
  await useSettingsStore.getState().updateProvider(existingProvider.id, { enabledModels: undefined })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  const checkbox = screen.getByTestId('provider-select-model-disabled-model')
  expect(checkbox).toHaveProp('accessibilityState', { checked: true, disabled: false })
  if (action === 'select-matching') await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectMatchingModels' }))
  if (action === 'deselect') await fireEvent.press(checkbox)
  await save(screen)

  const stored: AIProvider[] = JSON.parse(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)!)
  const expectedSelection = action === 'deselect' ? ['saved-model'] : undefined
  expect(stored[0].enabledModels).toEqual(expectedSelection)
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await act(async () => { await useSettingsStore.getState().load() })
  const { providers: [restored], settings } = useSettingsStore.getState()
  expect(restored.enabledModels).toEqual(expectedSelection)
  const expandedCatalog = { ...restored, manualModels: [...(restored.manualModels ?? []), 'future-model'] }
  expect(getPolicyAllowedProviderModels(expandedCatalog, settings).includes('future-model')).toBe(action !== 'deselect')
})

it('restores policy-hidden models and aliases after saving a legacy selection and lifting the block', async () => {
  const store = useSettingsStore.getState()
  await store.updateProvider(existingProvider.id, {
    models: [...existingProvider.models, 'policy-hidden-model'], manualModels: [], modelCatalogKnown: true,
    enabledModels: undefined, modelAliases: [{ alias: 'policy-hidden-alias', model: 'policy-hidden-model' }],
  })
  await store.updateSettings({ modelBlocklist: ['policy-hidden-model'] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  expect(screen.queryByTestId('provider-select-model-policy-hidden-model')).toBeNull()
  expect(screen.queryByTestId('provider-select-model-policy-hidden-alias')).toBeNull()
  await fireEvent.press(screen.getByTestId('provider-select-model-disabled-model'))
  await save(screen)

  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await act(async () => { await useSettingsStore.getState().load() })
  const restored = useSettingsStore.getState().providers[0]
  expect(getPolicyAllowedProviderModels(restored, useSettingsStore.getState().settings)).toEqual(['saved-model'])
  await store.updateSettings({ modelBlocklist: [] })
  expect(getPolicyAllowedProviderModels(restored, useSettingsStore.getState().settings).sort()).toEqual([
    'policy-hidden-alias', 'policy-hidden-model', 'saved-model',
  ])
})

it('applies bulk selection to all filtered pages and preserves unrelated choices', async () => {
  const variants = ['Match-Variant', 'match-variant']
  const matching = [...Array.from({ length: 30 }, (_, index) => `match-${index}`), ...variants]
  const models = ['keep-model', 'leave-unselected', ...matching]
  await useSettingsStore.getState().updateProvider(existingProvider.id, {
    models, manualModels: models, enabledModels: ['keep-model', matching[0], variants[1]],
  })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'match-')
  const expectChecked = (model: string, checked: boolean) => {
    expect(screen.getByTestId(`provider-select-model-${model}`)).toHaveProp('accessibilityState', { checked, disabled: false })
  }
  expectChecked(matching[0], true)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.clearMatchingModels' }))
  expectChecked(matching[0], false)
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  for (const model of variants) expectChecked(model, false)

  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectMatchingModels' }))
  for (const model of variants) expectChecked(model, true)
  await save(screen)
  await verifyAndReload(screen, ['keep-model', ...matching], models)
})

it('does not auto-enable original disabled IDs restored by cancelling model editing after import', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config([]))
  await editModels(screen, 'saved-model\nimport-a\nmanual-cancelled')
  await fireEvent.press(screen.getAllByRole('button', { name: 'common.cancel' })[0])
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await save(screen)
  await verifyAndReload(screen, [], existingProvider.models)
})

it('drops an abandoned import baseline when the panel is reopened', async () => {
  const first = await render(<Panel />)
  await paste(first, config([]))
  await first.unmount()
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['saved-model'])
  const reopened = await render(<Panel />)
  await editModels(reopened, 'saved-model\ndisabled-model\nimport-a')
  await save(reopened)
  await verifyAndReload(reopened, ['saved-model', 'import-a'])
})

it('retains a clean external selection update when subsequently appending a manual model', async () => {
  const screen = await render(<Panel />)
  await act(async () => { await useSettingsStore.getState().updateProvider(existingProvider.id, { enabledModels: ['disabled-model'] }) })
  await editModels(screen, 'saved-model\ndisabled-model\nmanual-new')
  await save(screen)
  await verifyAndReload(screen, ['disabled-model', 'manual-new'])
})


async function addHealthCredential() {
  await useSettingsStore.getState().updateProvider(existingProvider.id, {
    credentialGroups: [{ id: 'health-key', label: 'Synthetic health key', apiKey: 'synthetic-health-key', enabled: true }],
  })
}
function healthSnapshot() {
  const group = useSettingsStore.getState().providers[0].credentialGroups!.find(item => item.id === 'health-key')!
  return { lastUsedAt: group.lastUsedAt, lastFailureAt: group.lastFailureAt, failureCount: group.failureCount }
}

it.each([{ selection: [] }, { selection: ['import-a'] }])('keeps explicit $selection and current credential health when telemetry changes after import', async ({ selection }) => {
  await addHealthCredential()
  const screen = await render(<Panel />)
  await paste(screen, config(selection))
  await act(async () => { await useSettingsStore.getState().updateProviderCredentialGroupHealth(existingProvider.id, 'health-key', false) })
  const latestHealth = healthSnapshot()
  await save(screen)
  expect(healthSnapshot()).toEqual(latestHealth)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  await verifyAndReload(screen, selection)
  expect(healthSnapshot()).toEqual(latestHealth)
})

it('keeps explicit selection and rebases health while Save waits in the real store admission queue', async () => {
  await addHealthCredential()
  const screen = await render(<Panel />)
  await paste(screen, config(['import-b']))
  let release!: () => void
  let admitted = false
  const pending = new Promise<void>(resolve => { release = resolve })
  mockAvailabilityChange.mockImplementationOnce(async (_ids, mutate) => {
    admitted = true
    await pending
    return mutate()
  })
  try {
    mockToast.mockClear()
    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    await waitFor(() => expect(admitted).toBe(true))
    await act(async () => { await useSettingsStore.getState().updateProviderCredentialGroupHealth(existingProvider.id, 'health-key', false) })
    const latestHealth = healthSnapshot()
    await act(async () => { release() })
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' })))
    await useSettingsStore.getState().flushProviderPersistence()
    expect(healthSnapshot()).toEqual(latestHealth)
    await verifyAndReload(screen, ['import-b'])
    expect(healthSnapshot()).toEqual(latestHealth)
  } finally { release() }
})

it('rejects a real concurrent selection edit while retaining the imported local draft', async () => {
  const screen = await render(<Panel />)
  await paste(screen, config([]))
  await act(async () => { await useSettingsStore.getState().updateProvider(existingProvider.id, { enabledModels: ['disabled-model'] }) })
  mockToast.mockClear()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['disabled-model'])
  expect(useSettingsStore.getState().providers[0].manualModels).toEqual(existingProvider.manualModels)
  await editModels(screen)
  expect(screen.getByLabelText('apiKeyPanel.customModels').props.value).toBe('saved-model\nimport-a\nimport-b')
})

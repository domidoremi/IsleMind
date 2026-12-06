import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { ProviderSettingsContent } from '@/components/providers/ProviderSettingsContent'
import { ProviderUsageQueryEditor } from '@/components/providers/ProviderUsageQueryEditor'
import { IsleDialogProvider } from '@/components/ui/isle'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import { chooseCredentialForModel, countProviderCredentialsForModel, createProviderUsageQueryConfiguration, getProviderApiEndpoint, getProviderRequestHeaders } from '@/modules/providers'
import { useSettingsStore } from '@/store/settingsStore'
import {
  bindSettingsStorePersistence,
  flushPersistedSettings,
  releaseSettingsStorePersistence,
} from '@/presentation/features/settings/settingsStorePersistenceCommand'
import type { AIProvider } from '@/types/providerContracts'
import { APPLICATION_DATA_STORAGE_KEYS } from './applicationDataRecords'
import { getPolicyAllowedProviderModels } from './providerModelAccess'
import { providerRequestSerializer } from './providerRequestBinding'
import { settingsStorePersistence } from './settingsStorePersistence'

const mockAvailabilityChange = jest.fn(async (_ids: readonly string[], mutation: () => Promise<unknown>) => mutation())
const mockActivation = jest.fn()
const mockDiscovery = jest.fn()
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
  useNavigationContainerRef: () => ({ getRootState: () => ({ routes: [{ name: 'settings/providers' }], index: 0 }) }),
  router: { back: jest.fn(), canGoBack: () => true, push: jest.fn() },
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true, default: () => ({ width: 360, height: 640, fontScale: 1.6, scale: 1 }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/providers/useProviderActivationJob', () => ({
  useProviderActivationJob: () => ({
    activationBusy: false, activationJob: null, clearActivationJob: jest.fn(),
    isActivationRunning: false, activateProviders: (...args: unknown[]) => mockActivation(...args),
  }),
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({ syncAndTestProvider: (...args: unknown[]) => mockDiscovery(...args) }))
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: (...args: Parameters<typeof mockAvailabilityChange>) => mockAvailabilityChange(...args),
  providerModelAvailabilityRuntime: { invalidateAll: jest.fn(async () => undefined) },
}))
jest.mock('@/bootstrap/runtimeDiagnostics', () => ({ buildRuntimeDiagnosticsSummary: jest.fn(async () => ({ providerDetails: [] })) }))
jest.mock('@/bootstrap/providerUsageRuntime', () => ({ invalidateProviderUsage: jest.fn() }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  EncodingType: { UTF8: 'utf8' },
  getInfoAsync: jest.fn(async () => ({ exists: false })),
  readAsStringAsync: jest.fn(),
  deleteAsync: jest.fn(async () => undefined),
}))
jest.mock('@/bootstrap/androidStatusNotification', () => ({
  updateAndroidStatusNotification: jest.fn(async () => ({ shown: false })),
  clearAndroidStatusNotification: jest.fn(async () => ({ shown: false })),
}))
jest.mock('@/platform/native/runtimeLog', () => ({
  readStoredRuntimeLogOptions: async () => ({ enabled: false }),
  appendRuntimeLog: jest.fn(async () => undefined),
}))

const initial = useSettingsStore.getState()
const records = new Map<string, string>()
const secureRecords = new Map<string, string>()
const writeFailures = new Map<string, Error>()
const existingProvider: AIProvider = {
  id: 'saved-provider', name: 'Saved provider', type: 'openai-compatible',
  presetId: 'custom-endpoint', detectedPresetId: 'custom-endpoint',
  baseUrl: 'https://saved-fixture.invalid/v1', wireProtocol: 'openai-compatible',
  apiKey: '', enabled: false, models: ['saved-model'], manualModels: ['saved-model'],
  modelAliases: [{ alias: 'saved-alias', model: 'saved-model' }],
}
const credential = 'synthetic-manual-only'
const textEncoderDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'TextEncoder')
const fileDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'File')
beforeAll(() => {
  if (!textEncoderDescriptor) Object.defineProperty(globalThis, 'TextEncoder', {
    configurable: true, value: require('node:util').TextEncoder,
  })
  Object.defineProperty(globalThis, 'File', {
    configurable: true, value: require('node:buffer').File,
  })
})
afterAll(() => {
  if (!textEncoderDescriptor) Reflect.deleteProperty(globalThis, 'TextEncoder')
  if (fileDescriptor) Object.defineProperty(globalThis, 'File', fileDescriptor)
  else Reflect.deleteProperty(globalThis, 'File')
})

beforeEach(async () => {
  jest.clearAllMocks()
  records.clear(); secureRecords.clear(); writeFailures.clear()
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => records.get(key) ?? null)
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (writeFailures.has(key)) throw writeFailures.get(key)
    records.set(key, value)
  })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => { records.delete(key) })
  jest.mocked(SecureStore.getItemAsync).mockImplementation(async key => secureRecords.get(key) ?? null)
  jest.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => { secureRecords.set(key, value) })
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => { secureRecords.delete(key) })
  useSettingsStore.setState(initial, true)
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, JSON.stringify({
    ...initial.settings, language: 'en', defaultProvider: existingProvider.id,
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: existingProvider.id, model: 'saved-alias' },
    webSearchEnabled: false, searchProvider: 'off', webSearchMode: 'off',
    providerAllowlist: [], modelBlocklist: ['kept-model-policy'],
    memoryEnabled: false, knowledgeEnabled: false, mcpEnabled: false,
    skillsEnabled: false, hapticsEnabled: false, systemStatusNotificationsEnabled: false,
  }))
  records.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, JSON.stringify([existingProvider]))
  records.set('@islemind/language-source', 'user')
  bindSettingsStorePersistence(settingsStorePersistence)
  await useSettingsStore.getState().load()
  await flushPersistedSettings()
  await useSettingsStore.getState().flushProviderPersistence()
  jest.mocked(AsyncStorage.setItem).mockClear()
  mockAvailabilityChange.mockClear()
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({ canceled: true, assets: null })
})
afterEach(async () => {
  writeFailures.clear()
  await flushPersistedSettings().catch(() => undefined)
  await useSettingsStore.getState().flushProviderPersistence()
  releaseSettingsStorePersistence(settingsStorePersistence)
  useSettingsStore.setState(initial, true)
  expect(mockActivation).not.toHaveBeenCalled()
  expect(mockDiscovery).not.toHaveBeenCalled()
})

function managementScreen() {
  return render(<IsleThemeProvider><IsleDialogProvider>
    <ProviderSettingsContent embedded autoOpenAdd />
  </IsleDialogProvider></IsleThemeProvider>)
}

async function manualEditor() {
  const screen = await managementScreen()
  await fireEvent.press(screen.getByTestId('provider-manual-entry'))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://manual-fixture.invalid/v1')
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), credential)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
  await fireEvent.changeText(screen.getByLabelText('settings.models'), 'manual-model')
  return screen
}

function savedSettings() {
  return JSON.parse(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)!)
}
function savedProviders(): AIProvider[] {
  return JSON.parse(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)!)
}

function SavedUsageEditor() {
  const provider = useSettingsStore(state => state.providers.find(item => item.id === existingProvider.id)!)
  return <ProviderUsageQueryEditor provider={provider} />
}

const usageDraftRecipe = {
  schema: 'islemind.provider-usage-query-recipe.v1' as const,
  method: 'GET' as const,
  path: '/draft-usage',
  extract: { remaining: '/remaining' },
}

async function usageEditorDraft() {
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><SavedUsageEditor /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByRole('switch'))
  await fireEvent.changeText(screen.getByTestId('provider-usage-query-json-input'), JSON.stringify(usageDraftRecipe))
  expect(screen.getByText('providerSettings.usageQueryDraftEnabled')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  return screen
}

it('preserves a concurrent usage configuration committed ahead of an actual queued editor save', async () => {
  const screen = await usageEditorDraft()
  const entered = deferred()
  const release = deferred()
  const updateProvider = jest.fn(initial.updateProvider)
  useSettingsStore.setState({ updateProvider })
  mockAvailabilityChange.mockImplementationOnce(async (_ids, mutation) => {
    entered.resolve()
    await release.promise
    return mutation()
  })
  const concurrentConfiguration = createProviderUsageQueryConfiguration(true, [{ ...usageDraftRecipe, path: '/concurrent-usage' }])
  const leading = initial.updateProvider(existingProvider.id, { usageQueryConfiguration: concurrentConfiguration })
  await entered.promise
  let saveOutcome: unknown
  try {
    await fireEvent.press(screen.getByTestId('provider-usage-query-save'))
    expect(updateProvider).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('provider-usage-query-save')).toBeDisabled()
  } finally {
    const saving = updateProvider.mock.results[0]?.value as Promise<void> | undefined
    await act(async () => {
      release.resolve()
      await leading
      saveOutcome = await saving?.catch(error => error)
      await useSettingsStore.getState().flushProviderPersistence()
    })
  }

  expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(concurrentConfiguration)
  expect(savedProviders()[0].usageQueryConfiguration).toEqual(concurrentConfiguration)
  expect(saveOutcome).toMatchObject({ name: 'ProviderConfigurationConflictError' })
  expect(screen.getByText('providerSettings.usageQuerySaving')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(screen.getByText('settingsWorkspace.conflict')).toBeTruthy()
  expect(screen.getByTestId('provider-usage-query-json-input').props.value).toBe(JSON.stringify(usageDraftRecipe))
  expect(screen.getByTestId('provider-usage-query-save')).toBeEnabled()
  await screen.unmount()
})

it('cancels an actual queued usage save on unmount before metadata admission', async () => {
  const before = useSettingsStore.getState().providers[0].usageQueryConfiguration
  const screen = await usageEditorDraft()
  const entered = deferred()
  const release = deferred()
  const updateProvider = jest.fn(initial.updateProvider)
  useSettingsStore.setState({ updateProvider })
  mockAvailabilityChange.mockImplementationOnce(async (_ids, mutation) => {
    entered.resolve()
    await release.promise
    return mutation()
  })
  const leading = initial.updateProvider(existingProvider.id, { name: existingProvider.name })
  await entered.promise
  let saveOutcome: unknown
  try {
    await fireEvent.press(screen.getByTestId('provider-usage-query-save'))
    expect(updateProvider).toHaveBeenCalledTimes(1)
    await screen.unmount()
  } finally {
    const saving = updateProvider.mock.results[0]?.value as Promise<void> | undefined
    await act(async () => {
      release.resolve()
      await leading
      saveOutcome = await saving?.catch(error => error)
      await useSettingsStore.getState().flushProviderPersistence()
    })
  }

  expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(before)
  expect(savedProviders()[0].usageQueryConfiguration).toEqual(before)
  expect(saveOutcome).toMatchObject({ name: 'AbortError' })
})

it('composes nonempty manual provider Save and reload through actual form, store, verified credentials and JSON persistence without selecting or probing a model', async () => {
  const screen = await manualEditor()
  expect(useSettingsStore.getState().providers).toHaveLength(1)
  expect(useSettingsStore.getState().providers[0]).toMatchObject(existingProvider)
  expect(secureRecords.size).toBe(0)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'settingsUx.saveChooseModel' })).toBeNull())
  const imported = savedProviders().find(provider => provider.id !== existingProvider.id)!
  expect(imported).toMatchObject({
    baseUrl: 'https://manual-fixture.invalid/v1', enabled: false, models: ['manual-model'], apiKey: '',
  })
  expect(imported.credentialGroups).toEqual([expect.objectContaining({ apiKey: '', enabled: true })])
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).not.toContain(credential)
  expect([...secureRecords.values()]).toContain(credential)
  expect(savedSettings()).toMatchObject({
    defaultProvider: existingProvider.id, lastPreferredModel: { providerId: existingProvider.id, model: 'saved-alias' },
    modelBlocklist: ['kept-model-policy'], mcpEnabled: false, memoryEnabled: false,
  })
  await screen.unmount()
  useSettingsStore.setState({ settings: initial.settings, providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers.map(provider => provider.id).sort())
    .toEqual([existingProvider.id, imported.id].sort())
  await expect(useSettingsStore.getState().hydrateProviderKey(imported.id)).resolves.toMatchObject({
    id: imported.id, apiKey: credential, models: ['manual-model'],
  })
})

it.each(['SETTINGS', 'PROVIDERS'] as const)(
  'retries an actual manual %s write failure with the same provider identity and later settings instead of awaiting an old failure forever',
  async record => {
    const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
    const beforeProviders = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
    const screen = await manualEditor()
    writeFailures.set(APPLICATION_DATA_STORAGE_KEYS[record], new Error('isolated disk failure'))
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    await waitFor(() => expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy())
    const imported = useSettingsStore.getState().providers.find(provider => provider.id !== existingProvider.id)!
    expect(imported).toBeTruthy()
    expect(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' })).toBeEnabled()
    expect(screen.getByLabelText('settings.models').props.value).toBe('manual-model')
    expect(records.get(APPLICATION_DATA_STORAGE_KEYS[record]))
      .toBe(record === 'SETTINGS' ? beforeSettings : beforeProviders)
    await act(async () => {
      useSettingsStore.getState().updateSettings({
        defaultProvider: null, themeId: 'material', theme: 'dark',
        modelBlocklist: ['kept-model-policy', 'later-model-policy'],
      })
      if (record === 'SETTINGS') await expect(flushPersistedSettings()).rejects.toMatchObject({
        name: 'ApplicationDataRecordPersistenceError', operation: 'save', storageKey: 'SETTINGS',
      })
      else await flushPersistedSettings()
    })
    writeFailures.clear()
    const attemptsBeforeRetry = jest.mocked(AsyncStorage.setItem).mock.calls
      .filter(([key]) => key === APPLICATION_DATA_STORAGE_KEYS.SETTINGS).length
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'settingsUx.saveChooseModel' })).toBeNull())
    expect(savedProviders().map(provider => provider.id).sort()).toEqual([existingProvider.id, imported.id].sort())
    if (record === 'SETTINGS') expect(jest.mocked(AsyncStorage.setItem).mock.calls
      .filter(([key]) => key === APPLICATION_DATA_STORAGE_KEYS.SETTINGS).length).toBeGreaterThan(attemptsBeforeRetry)
    expect(savedSettings()).toMatchObject({
      defaultProvider: null, themeId: 'material', theme: 'dark',
      modelBlocklist: ['kept-model-policy', 'later-model-policy'],
      lastPreferredModel: { providerId: existingProvider.id, model: 'saved-alias' },
      mcpEnabled: false, memoryEnabled: false, knowledgeEnabled: false, skillsEnabled: false,
    })
    await screen.unmount()
    useSettingsStore.setState({ settings: initial.settings, providers: [] })
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState().settings).toMatchObject({
      defaultProvider: null, themeId: 'material', modelBlocklist: ['kept-model-policy', 'later-model-policy'],
    })
  },
)

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(settle => { resolve = settle })
  return { promise, resolve }
}

function holdSettingsWrite() {
  const gate = deferred()
  const write = jest.mocked(AsyncStorage.setItem).getMockImplementation()!
  let started = false
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === APPLICATION_DATA_STORAGE_KEYS.SETTINGS) {
      started = true
      await gate.promise
    }
    await write(key, value)
  })
  return { ...gate, started: () => started }
}

function holdProviderWrite() {
  const gate = deferred()
  const write = jest.mocked(AsyncStorage.setItem).getMockImplementation()!
  let started = false
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === APPLICATION_DATA_STORAGE_KEYS.PROVIDERS && !started) {
      started = true
      await gate.promise
    }
    await write(key, value)
  })
  return { ...gate, started: () => started }
}

it('retains the usage draft when a new configuration arrives during actual persistence', async () => {
  const screen = await usageEditorDraft()
  const gate = holdProviderWrite()
  const concurrentConfiguration = createProviderUsageQueryConfiguration(true, [{ ...usageDraftRecipe, path: '/later-usage' }])
  let concurrentSave: Promise<void> | undefined
  try {
    await fireEvent.press(screen.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(gate.started()).toBe(true))
    await act(async () => {
      concurrentSave = initial.updateProvider(existingProvider.id, { usageQueryConfiguration: concurrentConfiguration })
    })
    await waitFor(() => expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(concurrentConfiguration))
  } finally {
    await act(async () => {
      gate.resolve()
      await concurrentSave
      await useSettingsStore.getState().flushProviderPersistence()
    })
  }

  expect(savedProviders()[0].usageQueryConfiguration).toEqual(concurrentConfiguration)
  expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(concurrentConfiguration)
  expect(screen.getByTestId('provider-usage-query-json-input').props.value).toBe(JSON.stringify(usageDraftRecipe))
  expect(screen.getByTestId('provider-usage-query-save')).toBeEnabled()
  expect(screen.getByText('providerSettings.usageQuerySaving')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
  expect(screen.queryByText('settingsWorkspace.conflict')).not.toBeNull()
  expect(screen.queryByText('providerSettings.usageQuerySaved')).toBeNull()
  await screen.unmount()
})

it('finishes an admitted usage metadata write after the editor unmounts', async () => {
  const screen = await usageEditorDraft()
  const gate = holdProviderWrite()
  const configuration = createProviderUsageQueryConfiguration(true, [usageDraftRecipe])
  try {
    await fireEvent.press(screen.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(gate.started()).toBe(true))
    expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(configuration)
    await screen.unmount()
  } finally {
    await act(async () => { gate.resolve(); await useSettingsStore.getState().flushProviderPersistence() })
  }

  expect(savedProviders()[0].usageQueryConfiguration).toEqual(configuration)
  expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(configuration)
})

it('keeps the actual manual save pending and single-flight until the required settings write settles without rolling back committed provider metadata', async () => {
  const screen = await manualEditor()
  const gate = holdSettingsWrite()
  try {
    await fireEvent.press(screen.getByTestId('provider-form-submit'))
    await waitFor(() => expect(gate.started()).toBe(true))
    expect(screen.getByTestId('provider-form-submit')).toBeDisabled()
    expect(screen.getByLabelText('settings.models').props.value).toBe('manual-model')
    expect(useSettingsStore.getState().providers).toHaveLength(2)
    expect(savedSettings().defaultProvider).toBe(existingProvider.id)
    const writesBeforeDuplicate = jest.mocked(AsyncStorage.setItem).mock.calls.length
    await fireEvent.press(screen.getByTestId('provider-form-submit'))
    expect(jest.mocked(AsyncStorage.setItem).mock.calls).toHaveLength(writesBeforeDuplicate)
  } finally {
    await act(async () => { gate.resolve(); await flushPersistedSettings() })
  }
  await waitFor(() => expect(screen.queryByTestId('provider-form-submit')).toBeNull())
  expect(savedProviders()).toHaveLength(2)
  await screen.unmount()
})

it('finishes an already committed actual manual retry after unmount without importing a second identity or reporting cancellation as rollback', async () => {
  const screen = await manualEditor()
  writeFailures.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, new Error('isolated disk failure'))
  await fireEvent.press(screen.getByTestId('provider-form-submit'))
  await waitFor(() => expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy())
  const importedId = useSettingsStore.getState().providers[0].id
  writeFailures.clear()
  const gate = holdSettingsWrite()
  try {
    await fireEvent.press(screen.getByTestId('provider-form-submit'))
    await waitFor(() => expect(gate.started()).toBe(true))
    await screen.unmount()
  } finally {
    await act(async () => { gate.resolve(); await flushPersistedSettings() })
  }
  await useSettingsStore.getState().flushProviderPersistence()
  expect(savedProviders().map(provider => provider.id).sort()).toEqual([existingProvider.id, importedId].sort())
  expect(savedSettings().defaultProvider).toBe(existingProvider.id)
})

it('keeps repeated actual manual settings failures retryable with one provider identity and redacted feedback until a new settings write succeeds', async () => {
  const screen = await manualEditor()
  const rawError = 'synthetic platform error must stay private'
  writeFailures.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS, new Error(rawError))
  await fireEvent.press(screen.getByTestId('provider-form-submit'))
  await waitFor(() => expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy())
  const importedId = useSettingsStore.getState().providers[0].id
  const settingsWrites = () => jest.mocked(AsyncStorage.setItem).mock.calls
    .filter(([key]) => key === APPLICATION_DATA_STORAGE_KEYS.SETTINGS).length
  const beforeRetry = settingsWrites()
  await fireEvent.press(screen.getByTestId('provider-form-submit'))
  await waitFor(() => expect(settingsWrites()).toBe(beforeRetry + 1))
  await waitFor(() => expect(screen.getByTestId('provider-form-submit')).toBeEnabled())
  expect(screen.queryByText(rawError)).toBeNull()
  expect(useSettingsStore.getState().providers.map(provider => provider.id).sort()).toEqual([existingProvider.id, importedId].sort())
  writeFailures.clear()
  await fireEvent.press(screen.getByTestId('provider-form-submit'))
  await waitFor(() => expect(screen.queryByTestId('provider-form-submit')).toBeNull())
  await expect(flushPersistedSettings()).resolves.toBeUndefined()
  expect(savedProviders().map(provider => provider.id).sort()).toEqual([existingProvider.id, importedId].sort())
  await screen.unmount()
})

function importText(name = 'Imported provider', baseUrl = 'https://text-fixture.invalid/v1') {
  return JSON.stringify({ name, baseUrl, apiKey: credential, models: ['imported-model'] })
}
async function reviewImport(screen: Awaited<ReturnType<typeof managementScreen>>, input: string) {
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), input)
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  expect(screen.getByTestId('provider-import-review')).toBeTruthy()
  expect(screen.queryByDisplayValue(new RegExp(credential))).toBeNull()
}

it('keeps an explicit compatible protocol over a name guess in the import preview, persisted configuration and request', async () => {
  const screen = await managementScreen()
  const endpoint = 'https://protocol-fixture.invalid/v1'
  const name = 'OpenAI gateway review fixture'
  const model = 'relay/fixture-model'
  await reviewImport(screen, JSON.stringify({ name, baseUrl: endpoint, wireProtocol: 'anthropic-compatible',
    apiKey: credential, models: [model] }))
  const reviewedProtocol = screen.queryByText('providerSettings.protocol.anthropic-compatible')?.props.children
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  await waitFor(() => expect(screen.queryByTestId('provider-import-review')).toBeNull())
  const saved = savedProviders().find(provider => provider.name === name)!
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).not.toContain(credential)
  await screen.unmount()
  useSettingsStore.setState({ settings: initial.settings, providers: [] })
  await useSettingsStore.getState().load()
  const provider = (await useSettingsStore.getState().hydrateProviderKey(saved.id))!
  const route = providerRequestSerializer.serialize({ provider, model,
    messages: [{ role: 'user', content: 'Review this fixture' }], generationParameterSources: {} })

  expect({
    reviewedProtocol, preset: saved.presetId, savedProtocol: saved.wireProtocol, reloadedProtocol: provider.wireProtocol,
    endpoint: getProviderApiEndpoint(provider), version: getProviderRequestHeaders(provider)['anthropic-version'],
    requestProtocol: route.decision.protocol,
  }).toEqual({
    reviewedProtocol: 'providerSettings.protocol.anthropic-compatible', preset: 'custom-endpoint',
    savedProtocol: 'anthropic-compatible', reloadedProtocol: 'anthropic-compatible',
    endpoint: `${endpoint}/messages`, version: '2023-06-01', requestProtocol: 'anthropic-compatible',
  })
  expect(route.body).toMatchObject({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'Review this fixture' }] }] })
})

it.each([
  { kind: 'group catalogs only', models: undefined, manualModels: undefined, manual: [] },
  { kind: 'overlapping top-level models', models: ['only-a', 'shared', 'manual-fixture'], manualModels: undefined, manual: ['manual-fixture'] },
  { kind: 'explicit manual overlap', models: ['only-a', 'shared'], manualModels: ['only-a'], manual: ['only-a'] },
  { kind: 'explicit empty manual list', models: ['only-a', 'manual-fixture'], manualModels: [], manual: [] },
  { kind: 'verified root catalog', models: ['only-a', 'root-cache'], manualModels: undefined, manual: [], modelCatalogKnown: true },
  { kind: 'invalidated catalog history', models: ['only-a', 'replaced-key-cache', 'deleted-key-cache', 'manual-fixture'],
    manualModels: undefined, manual: ['manual-fixture'], withInvalidatedHistory: true },
])('keeps imported model ownership consistent after disabling the preferred key ($kind)', async ({
  models, manualModels, manual, modelCatalogKnown, withInvalidatedHistory,
}) => {
  const screen = await managementScreen()
  const name = 'Key catalog fixture'
  const backupKey = 'synthetic-catalog-backup'
  await reviewImport(screen, JSON.stringify({
    name, baseUrl: 'https://key-catalog-fixture.invalid/v1', models, manualModels, modelCatalogKnown,
    invalidatedCatalogModels: withInvalidatedHistory ? ['deleted-key-cache'] : undefined,
    credentialGroups: [
      { id: 'preferred', label: 'Preferred fixture', apiKey: credential, enabled: true,
        availableModels: ['only-a', 'shared'], modelCatalogKnown: true,
        invalidatedCatalogModels: withInvalidatedHistory ? ['replaced-key-cache'] : undefined },
      { id: 'backup', label: 'Backup fixture', apiKey: backupKey, enabled: true,
        availableModels: ['only-b', 'shared'], modelCatalogKnown: true },
    ],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'preferred' },
  }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  await waitFor(() => expect(screen.queryByTestId('provider-import-review')).toBeNull())
  const saved = savedProviders().find(provider => provider.name === name)!
  expect(saved.manualModels).toEqual(manual)
  const preferred = saved.credentialGroups!.find(group => group.label === 'Preferred fixture')!
  const backup = saved.credentialGroups!.find(group => group.label === 'Backup fixture')!
  const before = (await useSettingsStore.getState().hydrateProviderKey(saved.id))!
  expect(countProviderCredentialsForModel(before, 'shared')).toBe(2)
  expect(chooseCredentialForModel(before, 'shared')).toMatchObject({ credentialGroupId: preferred.id, apiKey: credential })

  await fireEvent.press(screen.getByRole('button', { name: `common.edit ${name}` }))
  const preferredRow = within(await screen.findByTestId(`provider-credential-${preferred.id}`))
  await fireEvent.press(preferredRow.getByRole('button', { name: /^apiKeyPanel\.disableCredential · / }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(savedProviders().find(provider => provider.id === saved.id)?.credentialGroups)
    .toContainEqual(expect.objectContaining({ id: preferred.id, enabled: false, apiKey: '' })))
  await screen.unmount()
  useSettingsStore.setState({ settings: initial.settings, providers: [] })
  await useSettingsStore.getState().load()
  const provider = (await useSettingsStore.getState().hydrateProviderKey(saved.id))!

  expect(provider.credentialSelection?.preferredGroupId).toBe(preferred.id)
  expect(provider.credentialGroups?.map(group => ({
    id: group.id, enabled: group.enabled, catalog: [...(group.availableModels ?? [])].sort(), known: group.modelCatalogKnown,
  }))).toEqual([
    { id: preferred.id, enabled: false, catalog: ['only-a', 'shared'], known: true },
    { id: backup.id, enabled: true, catalog: ['only-b', 'shared'], known: true },
  ])
  expect(countProviderCredentialsForModel(provider, 'only-a')).toBe(0)
  expect(chooseCredentialForModel(provider, 'only-a')).toEqual({ credentialGroupId: undefined, apiKey: '', source: { kind: 'none' } })
  expect(countProviderCredentialsForModel(provider, 'shared')).toBe(1)
  expect(chooseCredentialForModel(provider, 'shared')).toEqual({ credentialGroupId: backup.id, apiKey: backupKey, source: { kind: 'group', groupId: backup.id } })
  expect(provider.manualModels).toEqual(manual)
  expect(getPolicyAllowedProviderModels(provider).sort()).toEqual([...manual, 'only-b', 'shared'].sort())
})

it('composes selected-file bounded reading, local review, explicit import, verified credentials and fresh JSON reload without automatic discovery', async () => {
  const input = importText('Selected file provider')
  const file = new File([input], 'provider.json', { type: 'application/json', lastModified: 0 })
  const readText = jest.spyOn(file, 'text')
  jest.mocked(DocumentPicker.getDocumentAsync).mockResolvedValue({
    canceled: false, assets: [{
      name: file.name, uri: 'file:///host-selected-provider.json', size: file.size,
      lastModified: file.lastModified, file,
    }],
  })
  const screen = await managementScreen()
  const before = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
  await waitFor(() => expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe(input))
  expect(readText).toHaveBeenCalledTimes(1)
  expect(jest.mocked(FileSystem.readAsStringAsync)).not.toHaveBeenCalled()
  expect(jest.mocked(FileSystem.deleteAsync)).toHaveBeenCalledWith('file:///host-selected-provider.json', { idempotent: true })
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(before)
  expect(secureRecords.size).toBe(0)
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  expect(screen.getByTestId('provider-import-review')).toBeTruthy()
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(before)
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  await waitFor(() => expect(screen.queryByTestId('provider-import-review')).toBeNull())
  const imported = savedProviders().find(provider => provider.id !== existingProvider.id)!
  expect(imported).toMatchObject({ name: 'Selected file provider', models: ['imported-model'], enabled: false, apiKey: '' })
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).not.toContain(credential)
  expect(savedSettings().defaultProvider).toBe(existingProvider.id)
  await screen.unmount()
  useSettingsStore.setState({ settings: initial.settings, providers: [] })
  await useSettingsStore.getState().load()
  await expect(useSettingsStore.getState().hydrateProviderKey(imported.id)).resolves.toMatchObject({
    apiKey: credential, manualModels: ['imported-model'],
  })
})

it('keeps actual same-name endpoint duplicates skipped until an explicit Keep Both choice and preserves the selected model on serialized reload', async () => {
  const screen = await managementScreen()
  const before = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
  await reviewImport(screen, importText(existingProvider.name, existingProvider.baseUrl))
  expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeDisabled()
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(before)
  expect(secureRecords.size).toBe(0)
  await fireEvent.press(screen.getByRole('radio', { name: 'providerSettings.importKeepBoth' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  await waitFor(() => expect(screen.queryByTestId('provider-import-review')).toBeNull())
  const providers = savedProviders()
  expect(providers).toHaveLength(2)
  expect(new Set(providers.map(provider => provider.id)).size).toBe(2)
  expect(savedSettings()).toMatchObject({
    defaultProvider: existingProvider.id, lastPreferredModel: { providerId: existingProvider.id, model: 'saved-alias' },
  })
  await screen.unmount()
  useSettingsStore.setState({ settings: initial.settings, providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers).toHaveLength(2)
  expect(useSettingsStore.getState().settings.lastPreferredModel).toMatchObject({ providerId: existingProvider.id, model: 'saved-alias' })
})

it.each(['SETTINGS', 'PROVIDERS'] as const)(
  'retains actual reviewed import identity after a %s storage failure and retries current JSON settings without duplicate import or network activation',
  async record => {
    const screen = await managementScreen()
    await reviewImport(screen, importText())
    const before = records.get(APPLICATION_DATA_STORAGE_KEYS[record])
    writeFailures.set(APPLICATION_DATA_STORAGE_KEYS[record], new Error('isolated import disk failure'))
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
    await waitFor(() => expect(screen.getByText('providerSettings.importFailed')).toBeTruthy())
    const importedId = useSettingsStore.getState().providers.find(provider => provider.id !== existingProvider.id)!.id
    expect(records.get(APPLICATION_DATA_STORAGE_KEYS[record])).toBe(before)
    expect(screen.getByText('providerSettings.importSavePending')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'dialog.ok' }))
    await act(async () => {
      useSettingsStore.getState().updateSettings({ defaultProvider: null, modelBlocklist: ['later-import-policy'] })
      if (record === 'SETTINGS') await expect(flushPersistedSettings()).rejects.toMatchObject({ storageKey: 'SETTINGS' })
      else await flushPersistedSettings()
    })
    writeFailures.clear()
    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(screen.queryByTestId('provider-import-review')).toBeNull())
    expect(savedProviders().map(provider => provider.id).sort()).toEqual([existingProvider.id, importedId].sort())
    expect(savedSettings()).toMatchObject({ defaultProvider: null, modelBlocklist: ['later-import-policy'] })
    await screen.unmount()
    useSettingsStore.setState({ settings: initial.settings, providers: [] })
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState().providers.map(provider => provider.id).sort()).toEqual([existingProvider.id, importedId].sort())
    expect(useSettingsStore.getState().settings).toMatchObject({ defaultProvider: null, modelBlocklist: ['later-import-policy'] })
  },
)

import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import * as DocumentPicker from 'expo-document-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { router } from 'expo-router'
import { act, fireEvent, render, renderHook, waitFor, within } from '@testing-library/react-native'
import { ProviderSettingsContent } from '@/components/providers/ProviderSettingsContent'
import { ProviderUsageQueryEditor } from '@/components/providers/ProviderUsageQueryEditor'
import { useRoutingCredentialCounts } from '@/components/providers/useRoutingCredentialCounts'
import { useChatWorkspaceProviderHealthState } from '@/components/chat/chatWorkspaceProviderHealthState'
import { ApiKeyPanel } from '@/components/settings/ApiKeyPanel'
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
import type { Conversation } from '@/types/chatContracts'
import type { TFunction } from 'i18next'
import type { UsageRecord, UsageRecordPageRequest, UsageStatisticsSnapshot } from '@/modules/diagnostics'
import { projectUsageRequests } from '@/modules/diagnostics/application/usageRequests'
import { summarizeUsageRecords } from '@/modules/diagnostics/application/usageSummary'
import { APPLICATION_DATA_STORAGE_KEYS } from './applicationDataRecords'
import { getPolicyAllowedProviderModels } from './providerModelAccess'
import { providerRequestSerializer } from './providerRequestBinding'
import { settingsStorePersistence } from './settingsStorePersistence'
import { subscribeProviderCredentialChanges } from './secureCredentialStorage'
import { maskSecret } from './providerRegistry'

const mockAvailabilityChange = jest.fn(async (_ids: readonly string[], mutation: () => Promise<unknown>) => mutation())
const mockActivation = jest.fn()
const mockDiscovery = jest.fn()
const mockQueryUsage = jest.fn()
let expectedUsageQueries = 0
const mockLocalUsage = jest.fn<Promise<UsageStatisticsSnapshot>, [UsageRecordPageRequest]>()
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
jest.mock('@/bootstrap/providerUsageRuntime', () => ({
  invalidateProviderUsage: jest.fn(),
  queryProviderUsage: (...args: unknown[]) => mockQueryUsage(...args),
}))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({
  loadUsageStatistics: (request: UsageRecordPageRequest) => mockLocalUsage(request),
}))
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
const localReceiptId = 'saved-receipt%2Fpart'
const localUsageDestinations = [
  ['full usage', 'provider-open-usage', { pathname: '/settings/usage', params: {
    providerId: existingProvider.id, view: 'requests', returnTo: 'settings',
  } }],
  ['receipt', `provider-recent-request-${localReceiptId}`, { pathname: '/request/[id]', params: {
    id: 'saved-receipt%252Fpart', kind: 'attempt', returnTo: 'provider', providerId: existingProvider.id,
  } }],
] as const

function localUsageSnapshot(): UsageStatisticsSnapshot {
  const usageRecords: UsageRecord[] = [{
    schema: 'islemind.usage-record.v1', id: localReceiptId, occurredAt: Date.now() - 1000, completedAt: Date.now(),
    providerId: existingProvider.id, providerName: existingProvider.name, requestedModel: 'saved-model', upstreamModel: 'saved-model',
    operationSource: 'chat', dataSource: 'legacy-message', measurementSource: 'unavailable', status: 'success',
    durationMs: 1000, attempt: 0, attemptReason: 'initial', tokens: {}, costProvenance: 'unavailable',
  }]
  return { summary: summarizeUsageRecords(usageRecords), trends: [], providers: [], models: [], conversations: [],
    records: { records: usageRecords, hasMore: false, total: 1 },
    requests: { requests: projectUsageRequests(usageRecords), hasMore: false, total: 1 } }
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
  expectedUsageQueries = 0
  mockLocalUsage.mockReset().mockResolvedValue(localUsageSnapshot())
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
  expect(mockQueryUsage).toHaveBeenCalledTimes(expectedUsageQueries)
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

function SavedConnectionEditor() {
  const provider = useSettingsStore(state => state.providers.find(item => item.id === existingProvider.id)!)
  return <IsleThemeProvider><IsleDialogProvider><ApiKeyPanel provider={provider} expanded hideHeader initialView="connection" /></IsleDialogProvider></IsleThemeProvider>
}

const chatHealthTranslation = ((key: string) => key) as TFunction
const chatHealthSettings = {}
function useSavedChatHealth(conversation: Conversation, active = true) {
  const providers = useSettingsStore(state => state.providers)
  const hydrateProviderKey = useSettingsStore(state => state.hydrateProviderKey)
  return useChatWorkspaceProviderHealthState({ active, conversationId: conversation.id, runtimeConversation: conversation,
    providers, provider: providers.find(provider => provider.id === conversation.providerId), hydrateProviderKey,
    modelAccessSettings: chatHealthSettings, t: chatHealthTranslation })
}

it.each(['primary', 'group'] as const)('refreshes chat health after an actual %s key is cleared and restored without metadata changes', async slot => {
  await initial.updateProvider(existingProvider.id, { enabled: true,
    ...(slot === 'group' ? { credentialGroups: [{ id: 'chat-key', label: 'Chat key', enabled: true }] } : {}),
  })
  const replace = (value: string) => slot === 'primary'
    ? initial.setProviderApiKey(existingProvider.id, value)
    : initial.setProviderCredentialGroupKey(existingProvider.id, 'chat-key', value)
  await replace('synthetic-chat-before')
  const providersBefore = useSettingsStore.getState().providers
  const conversation = { id: 'saved-health-chat', providerId: existingProvider.id, model: 'saved-model', providerModelMode: 'manual' } as Conversation
  const view = await renderHook(() => useSavedChatHealth(conversation))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: null, providerId: existingProvider.id }))

  await act(() => replace(''))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: 'missing_key', providerId: existingProvider.id }))

  await act(() => replace('synthetic-chat-after'))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: null, providerId: existingProvider.id }))
  expect(JSON.stringify(view.result.current.providerHealth)).not.toContain('synthetic-chat')
  await view.unmount()
})

it('refreshes group chat health when a different member gains and loses its actual key', async () => {
  await initial.updateProvider(existingProvider.id, { enabled: true })
  const second = { ...existingProvider, id: 'saved-health-second', name: 'Second health provider', enabled: true }
  await initial.addProvider(second)
  await initial.setProviderApiKey(existingProvider.id, 'synthetic-chat-primary')
  const primary = { providerId: existingProvider.id, model: 'saved-model' }
  const conversation = { id: 'saved-group-health-chat', ...primary, providerModelMode: 'manual',
    routingPlan: { schema: 'islemind.model-routing-plan.v1', id: 'saved-health-plan', name: 'Saved health plan', mode: 'group',
      primary, crossProvider: 'ask', group: { model: 'saved-model', strategy: 'priority', members: [primary, { providerId: second.id, model: 'saved-model' }] } },
  } as Conversation
  const providersBefore = useSettingsStore.getState().providers
  const view = await renderHook(() => useSavedChatHealth(conversation))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: null, providerId: existingProvider.id }))

  await act(() => initial.setProviderApiKey(existingProvider.id, ''))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: 'missing_key' }))
  await act(() => initial.setProviderApiKey(second.id, 'synthetic-chat-member'))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: null, providerId: second.id }))
  await act(() => initial.setProviderApiKey(second.id, ''))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: 'missing_key' }))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await view.unmount()
})

it('keeps chat health reads stable for a same-value write or an unrelated provider key', async () => {
  await initial.updateProvider(existingProvider.id, { enabled: true })
  await initial.setProviderApiKey(existingProvider.id, 'synthetic-chat-stable')
  const hydrate = jest.fn(initial.hydrateProviderKey)
  useSettingsStore.setState({ hydrateProviderKey: hydrate })
  const conversation = { id: 'saved-stable-health-chat', providerId: existingProvider.id, model: 'saved-model', providerModelMode: 'manual' } as Conversation
  const view = await renderHook(() => useSavedChatHealth(conversation))
  await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: null }))
  expect(hydrate).toHaveBeenCalledTimes(1)

  await act(async () => {
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-chat-stable')
    await initial.setProviderApiKey('other-chat-provider', 'synthetic-unrelated-chat')
  })

  expect(hydrate).toHaveBeenCalledTimes(1)
  expect(view.result.current.providerHealth).toMatchObject({ code: null })
  await view.unmount()
})

it.each(['disabled', 'another model'] as const)('uses model-eligible credentials for chat health when the cached key belongs to %s', async reason => {
  await initial.updateProvider(existingProvider.id, { enabled: true, credentialGroups: [
    { id: 'model-owner', label: 'Model owner', enabled: reason !== 'disabled', availableModels: ['saved-model'], modelCatalogKnown: true },
    ...(reason === 'another model' ? [{ id: 'other-owner', label: 'Other owner', enabled: true,
      availableModels: ['other-model'], modelCatalogKnown: true }] : []),
  ] })
  if (reason === 'disabled') {
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-cached-primary')
    await initial.setProviderCredentialGroupKey(existingProvider.id, 'model-owner', 'synthetic-disabled-owner')
  } else {
    await initial.setProviderCredentialGroupKey(existingProvider.id, 'other-owner', 'synthetic-other-owner')
  }
  const hydrated = (await initial.hydrateProviderKey(existingProvider.id))!
  expect(hydrated.apiKey).not.toBe('')
  expect(chooseCredentialForModel(hydrated, 'saved-model').apiKey).toBe('')
  const conversation = { id: 'saved-model-owner-health-chat', providerId: existingProvider.id, model: 'saved-model', providerModelMode: 'manual' } as Conversation
  const view = await renderHook(() => useSavedChatHealth(conversation))
  try {
    await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: 'missing_key', providerId: existingProvider.id }))
    await act(async () => {
      if (reason === 'disabled') await initial.updateProvider(existingProvider.id, {
        credentialGroups: useSettingsStore.getState().providers.find(provider => provider.id === existingProvider.id)!.credentialGroups!.map(group => ({ ...group, enabled: true })),
      })
      else await initial.setProviderCredentialGroupKey(existingProvider.id, 'model-owner', 'synthetic-restored-owner')
    })
    await waitFor(() => expect(view.result.current.providerHealth).toMatchObject({ code: null, providerId: existingProvider.id }))
  } finally {
    await view.unmount()
  }
})

it.each(['primary', 'group'] as const)('refreshes connection status after an actual %s key is cleared and restored without metadata changes', async slot => {
  if (slot === 'group') await initial.updateProvider(existingProvider.id, {
    credentialGroups: [{ id: 'status-key', label: 'Status key', enabled: true }],
  })
  const replace = (value: string) => slot === 'primary'
    ? initial.setProviderApiKey(existingProvider.id, value)
    : initial.setProviderCredentialGroupKey(existingProvider.id, 'status-key', value)
  const originalKey = 'synthetic-status-before'
  const restoredKey = 'synthetic-status-after'
  await replace(originalKey)
  const providersBefore = useSettingsStore.getState().providers
  const screen = await render(<SavedConnectionEditor />)
  await waitFor(() => expect(screen.queryByText(/^settingsSubsystem.connectionReady · /)).toBeOnTheScreen())
  expect(screen.getByText(maskSecret(originalKey))).toBeOnTheScreen()
  expect(screen.queryByText('apiKeyPanel.noCredentialGroups')).toBeNull()

  await act(() => replace(''))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(screen.queryByText(/^settingsSubsystem.connectionMissing · /)).toBeOnTheScreen())
  expect(screen.queryByText(/^settingsSubsystem.connectionReady · /)).toBeNull()
  expect(screen.queryByText(maskSecret(originalKey))).toBeNull()

  await act(() => replace(restoredKey))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(screen.queryByText(/^settingsSubsystem.connectionReady · /)).toBeOnTheScreen())
  expect(screen.getByText(maskSecret(restoredKey))).toBeOnTheScreen()
  expect(screen.queryByDisplayValue(originalKey)).toBeNull()
  expect(screen.queryByDisplayValue(restoredKey)).toBeNull()
  await screen.unmount()
})

it('refreshes a replaced group key summary while preserving an unsaved connection draft', async () => {
  await initial.updateProvider(existingProvider.id, { credentialGroups: [{ id: 'status-key', label: 'Status key', enabled: true }] })
  await initial.setProviderCredentialGroupKey(existingProvider.id, 'status-key', 'synthetic-status-before')
  const providersBefore = useSettingsStore.getState().providers
  const screen = await render(<SavedConnectionEditor />)
  await waitFor(() => expect(screen.queryByText(maskSecret('synthetic-status-before'))).toBeOnTheScreen())
  await fireEvent.changeText(screen.getByDisplayValue('Status key'), 'Unsaved status name')

  await act(() => initial.setProviderCredentialGroupKey(existingProvider.id, 'status-key', 'synthetic-status-after'))

  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(screen.queryByText(maskSecret('synthetic-status-after'))).toBeOnTheScreen())
  expect(screen.queryByText(maskSecret('synthetic-status-before'))).toBeNull()
  expect(screen.getByDisplayValue('Unsaved status name')).toBeOnTheScreen()
  expect(useSettingsStore.getState().providers[0].credentialGroups![0].label).toBe('Status key')
  expect(screen.getByText(/^settingsWorkspace.unsaved · /)).toBeOnTheScreen()
  await screen.unmount()
})

it('keeps connection status reads stable for the same key or an unrelated provider change', async () => {
  await initial.setProviderApiKey(existingProvider.id, 'synthetic-status-stable')
  const hydrate = jest.fn(initial.hydrateProviderKey)
  useSettingsStore.setState({ hydrateProviderKey: hydrate })
  const screen = await render(<SavedConnectionEditor />)
  await waitFor(() => expect(screen.queryByText(/^settingsSubsystem.connectionReady · /)).toBeOnTheScreen())
  expect(hydrate).toHaveBeenCalledTimes(1)
  const signal = hydrate.mock.calls[0][1]!.signal!

  await act(async () => {
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-status-stable')
    await initial.setProviderApiKey('other-status-provider', 'synthetic-unrelated-status')
  })

  expect(hydrate).toHaveBeenCalledTimes(1)
  expect(signal.aborted).toBe(false)
  expect(screen.getByText(/^settingsSubsystem.connectionReady · /)).toBeOnTheScreen()
  await screen.unmount()
  expect(signal.aborted).toBe(true)
})

it.each(['primary', 'group'] as const)('refreshes routing key counts after an actual %s key is cleared and restored without metadata changes', async slot => {
  await initial.updateProvider(existingProvider.id, { enabled: true,
    ...(slot === 'group' ? { credentialGroups: [{ id: 'route-key', label: 'Route key', enabled: true }] } : {}),
  })
  const replace = (value: string) => slot === 'primary'
    ? initial.setProviderApiKey(existingProvider.id, value)
    : initial.setProviderCredentialGroupKey(existingProvider.id, 'route-key', value)
  await replace('synthetic-route-before')
  const providersBefore = useSettingsStore.getState().providers
  const targets = [{ providerId: existingProvider.id, model: 'saved-model' }]
  const view = await renderHook(() => useRoutingCredentialCounts(useSettingsStore(state => state.providers), targets))
  await waitFor(() => expect(view.result.current.counts[existingProvider.id]).toEqual({ status: 'ready', count: 1 }))

  await act(() => replace(''))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(view.result.current.counts[existingProvider.id]).toEqual({ status: 'ready', count: 0 }))

  await act(() => replace('synthetic-route-after'))
  expect(useSettingsStore.getState().providers).toBe(providersBefore)
  await waitFor(() => expect(view.result.current.counts[existingProvider.id]).toEqual({ status: 'ready', count: 1 }))
  expect(JSON.stringify(view.result.current.counts)).not.toContain('synthetic-route')
  await view.unmount()
})

it('retains routing counts and local reads for a same-value write or an unrelated provider key', async () => {
  await initial.updateProvider(existingProvider.id, { enabled: true })
  await initial.setProviderApiKey(existingProvider.id, 'synthetic-route-before')
  const hydrate = jest.fn(initial.hydrateProviderKey)
  useSettingsStore.setState({ hydrateProviderKey: hydrate })
  const targets = [{ providerId: existingProvider.id, model: 'saved-model' }]
  const view = await renderHook(() => useRoutingCredentialCounts(useSettingsStore(state => state.providers), targets))
  await waitFor(() => expect(view.result.current.counts[existingProvider.id]).toEqual({ status: 'ready', count: 1 }))
  expect(hydrate).toHaveBeenCalledTimes(1)
  const signal = hydrate.mock.calls[0][1]!.signal!

  await act(async () => {
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-route-before')
    await initial.setProviderApiKey('other-route-provider', 'synthetic-unrelated-key')
  })

  expect(view.result.current.counts[existingProvider.id]).toEqual({ status: 'ready', count: 1 })
  expect(hydrate).toHaveBeenCalledTimes(1)
  expect(signal.aborted).toBe(false)
  await view.unmount()
})

it.each([
  ['pending', false], ['completed', false], ['pending', true], ['completed', true],
] as const)('preserves a %s explicit usage query through an actual model inventory save with groups=%s', async (phase, grouped) => {
  const configuration = createProviderUsageQueryConfiguration(true, [{
    schema: 'islemind.provider-usage-query-recipe.v1', method: 'GET', path: '/local-usage', extract: { remaining: '/remaining' },
  }])
  await initial.updateProvider(existingProvider.id, { enabled: true, usageQueryConfiguration: configuration,
    ...(grouped ? { credentialGroups: [{ id: 'usage-key', label: 'Usage key', enabled: true,
      availableModels: ['saved-model'], modelCatalogKnown: true }] } : {}),
  })
  await useSettingsStore.getState().flushProviderPersistence()
  const before = useSettingsStore.getState().providers.find(item => item.id === existingProvider.id)!
  let finish!: (value: { endpoint: string; status: number; remaining: number }) => void
  mockQueryUsage.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><SavedUsageEditor /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByTestId('provider-usage-query-refresh'))
  expectedUsageQueries = 1
  const signal = mockQueryUsage.mock.calls[0][1].signal as AbortSignal
  const result = { endpoint: 'https://saved-fixture.invalid/local-usage', status: 200, remaining: 12.5 }
  if (phase === 'completed') {
    await act(() => finish(result))
    await screen.findByTestId('provider-usage-result')
  }
  await act(async () => {
    await initial.updateProvider(existingProvider.id, { models: [...before.models, 'later-local-model'], manualModels: [...before.manualModels!, 'later-local-model'] })
    await useSettingsStore.getState().flushProviderPersistence()
  })
  const after = useSettingsStore.getState().providers.find(item => item.id === existingProvider.id)!
  expect(after.credentialGroups).not.toBe(before.credentialGroups)
  expect(after.credentialGroups).toEqual(before.credentialGroups)
  expect(savedProviders().find(item => item.id === existingProvider.id)?.models).toContain('later-local-model')
  expect(signal.aborted).toBe(false)
  if (phase === 'pending') {
    expect(screen.getByTestId('provider-usage-query-refresh').props.accessibilityState).toMatchObject({ busy: true })
    await act(() => finish(result))
  }
  await screen.findByTestId('provider-usage-result')
  expect(within(screen.getByTestId('provider-usage-result')).getByText('providerSettings.usageQueryRefreshDone')).toBeTruthy()
  expect(screen.getByTestId('provider-usage-query-refresh')).toBeEnabled()
  expect(mockQueryUsage).toHaveBeenCalledTimes(1)
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
})

it.each([
  ['primary', 'pending'], ['primary', 'completed'],
  ['group', 'pending'], ['group', 'completed'],
] as const)('retires a %s usage query after an actual key replacement while %s', async (slot, phase) => {
  await initial.updateProvider(existingProvider.id, { enabled: true,
    usageQueryConfiguration: createProviderUsageQueryConfiguration(true, [{
      schema: 'islemind.provider-usage-query-recipe.v1', method: 'GET', path: '/local-usage', extract: { remaining: '/remaining' },
    }]),
    ...(slot === 'group' ? { credentialGroups: [{ id: 'usage-key', label: 'Usage key', enabled: true }] } : {}),
  })
  const replace = (value: string) => slot === 'primary'
    ? initial.setProviderApiKey(existingProvider.id, value)
    : initial.setProviderCredentialGroupKey(existingProvider.id, 'usage-key', value)
  await replace('synthetic-usage-before')
  const before = useSettingsStore.getState().providers.find(item => item.id === existingProvider.id)!
  let finish!: (value: { endpoint: string; status: number; remaining: number }) => void
  mockQueryUsage.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><SavedUsageEditor /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByTestId('provider-usage-query-refresh'))
  expectedUsageQueries = 1
  const signal = mockQueryUsage.mock.calls[0][1].signal as AbortSignal
  const result = { endpoint: 'https://saved-fixture.invalid/local-usage', status: 200, remaining: 12.5 }
  if (phase === 'completed') {
    await act(() => finish(result))
    await screen.findByTestId('provider-usage-result')
  }
  await act(() => replace('synthetic-usage-after'))
  expect(useSettingsStore.getState().providers.find(item => item.id === existingProvider.id)).toBe(before)
  if (phase === 'pending') {
    expect(signal.aborted).toBe(true)
    await act(() => finish(result))
  }
  expect(screen.queryByTestId('provider-usage-result')).toBeNull()
  expect(screen.getByTestId('provider-usage-query-refresh')).toBeEnabled()
  expect(mockQueryUsage).toHaveBeenCalledTimes(1)
  await screen.unmount()
})

it.each(['same primary key', 'same group key', 'other provider key', 'runtime health'] as const)(
  'preserves an active usage query while saving the %s', async mutation => {
  await initial.updateProvider(existingProvider.id, { enabled: true,
    credentialGroups: [{ id: 'usage-key', label: 'Usage key', enabled: true }],
    usageQueryConfiguration: createProviderUsageQueryConfiguration(true, [{
      schema: 'islemind.provider-usage-query-recipe.v1', method: 'GET', path: '/local-usage', extract: { remaining: '/remaining' },
    }]),
  })
  await initial.setProviderApiKey(existingProvider.id, 'synthetic-usage-before')
  await initial.setProviderCredentialGroupKey(existingProvider.id, 'usage-key', 'synthetic-usage-before')
  let finish!: (value: { endpoint: string; status: number; remaining: number }) => void
  mockQueryUsage.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><SavedUsageEditor /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByTestId('provider-usage-query-refresh'))
  expectedUsageQueries = 1
  const signal = mockQueryUsage.mock.calls[0][1].signal as AbortSignal
  await act(async () => {
    if (mutation === 'same primary key') await initial.setProviderApiKey(existingProvider.id, 'synthetic-usage-before')
    else if (mutation === 'same group key') await initial.setProviderCredentialGroupKey(existingProvider.id, 'usage-key', 'synthetic-usage-before')
    else if (mutation === 'runtime health') await initial.updateProviderCredentialGroupHealth(existingProvider.id, 'usage-key', false)
    else await initial.setProviderApiKey('other-provider', 'synthetic-usage-after')
  })
  expect(signal.aborted).toBe(false)
  expect(screen.getByTestId('provider-usage-query-refresh').props.accessibilityState).toMatchObject({ busy: true })
  await act(() => finish({ endpoint: 'https://saved-fixture.invalid/local-usage', status: 200, remaining: 12.5 }))
  await screen.findByTestId('provider-usage-result')
  expect(mockQueryUsage).toHaveBeenCalledTimes(1)
  await screen.unmount()
})

it('keeps secure mutations authoritative and releases usage change observers', async () => {
  const failingObserver = jest.fn(() => { throw new Error('Synthetic view failure') })
  const observer = jest.fn()
  const stopFailing = subscribeProviderCredentialChanges(existingProvider.id, failingObserver)
  const stop = subscribeProviderCredentialChanges(existingProvider.id, observer)
  let stopReplacement: (() => void) | undefined
  try {
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-usage-before')
    expect(await initial.getSecureApiKey(existingProvider.id)).toBe('synthetic-usage-before')
    expect(observer).toHaveBeenCalledTimes(1)
    expect(failingObserver).toHaveBeenCalledTimes(1)
    stopFailing()
    stop()
    stopReplacement = subscribeProviderCredentialChanges(existingProvider.id, observer)
    stop()
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-usage-after')
    expect(await initial.getSecureApiKey(existingProvider.id)).toBe('synthetic-usage-after')
    expect(observer).toHaveBeenCalledTimes(2)
    expect(failingObserver).toHaveBeenCalledTimes(1)
    stopReplacement()
    await initial.setProviderApiKey(existingProvider.id, 'synthetic-usage-final')
    expect(observer).toHaveBeenCalledTimes(2)
  } finally {
    stopFailing()
    stop()
    stopReplacement?.()
  }
})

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

function savedProviderManagementScreen(tab: 'usage' | 'connection' = 'usage') {
  return render(<IsleThemeProvider><IsleDialogProvider>
    <ProviderSettingsContent embedded autoOpenProviderId={existingProvider.id} autoOpenProviderTab={tab} />
  </IsleDialogProvider></IsleThemeProvider>)
}

it.each(localUsageDestinations.flatMap(([entry, testId, destination]) =>
  (['keep editing', 'discard'] as const).map(decision => [entry, decision, testId, destination] as const),
))('protects both actual configuration drafts before opening %s with %s', async (_entry, decision, testId, destination) => {
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  const beforeProviders = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
  const screen = await savedProviderManagementScreen()
  await screen.findByTestId(`provider-recent-request-${localReceiptId}`)
  const editor = within(screen.getByTestId('provider-usage-query-editor-' + existingProvider.id))
  await fireEvent.press(editor.getByRole('switch'))
  const baselineText = editor.getByTestId('provider-usage-query-json-input').props.value
  const draftText = JSON.stringify(usageDraftRecipe)
  await fireEvent.changeText(editor.getByTestId('provider-usage-query-json-input'), draftText)
  await fireEvent.press(screen.getByTestId('provider-detail-tabs-connection'))
  await fireEvent.changeText(screen.getByTestId('provider-connection-name'), 'Unsaved connection name')
  await fireEvent.press(screen.getByTestId(testId))
  await screen.findByRole('button', { name: 'settingsWorkspace.keepEditing' })
  expect(router.push).not.toHaveBeenCalled()
  if (decision === 'keep editing') {
    await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.keepEditing' }))
    expect(router.push).not.toHaveBeenCalled()
    expect(screen.getByTestId('provider-connection-name').props.value).toBe('Unsaved connection name')
    expect(editor.getByTestId('provider-usage-query-json-input', { includeHiddenElements: true }).props.value).toBe(draftText)
    expect(editor.getByRole('switch', { includeHiddenElements: true })).toBeChecked()
  } else {
    await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.discard' }))
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(destination))
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('provider-connection-name').props.value).toBe(existingProvider.name)
    expect(editor.getByRole('switch', { includeHiddenElements: true })).not.toBeChecked()
    expect(editor.queryByTestId('provider-usage-query-json-input', { includeHiddenElements: true })).toBeNull()
    await fireEvent.press(screen.getByTestId('provider-detail-tabs-usage'))
    await fireEvent.press(editor.getByRole('switch'))
    expect(editor.getByTestId('provider-usage-query-json-input').props.value).toBe(baselineText)
  }
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(beforeProviders)
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(AsyncStorage.setItem).not.toHaveBeenCalled()
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
})

it.each(localUsageDestinations.flatMap(([entry, testId, destination]) =>
  (['connection', 'usage'] as const).map(save => [entry, save, testId, destination] as const),
))('blocks %s navigation until the actual %s configuration save settles', async (_entry, save, testId, destination) => {
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  const beforeProviders = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
  const screen = await savedProviderManagementScreen(save)
  await screen.findByTestId(`provider-recent-request-${localReceiptId}`)
  const configuration = createProviderUsageQueryConfiguration(true, [usageDraftRecipe])
  if (save === 'connection') {
    await fireEvent.changeText(screen.getByTestId('provider-connection-name'), 'Saved before navigation')
  } else {
    const editor = within(screen.getByTestId('provider-usage-query-editor-' + existingProvider.id))
    await fireEvent.press(editor.getByRole('switch'))
    await fireEvent.changeText(editor.getByTestId('provider-usage-query-json-input'), JSON.stringify(usageDraftRecipe))
  }
  const gate = holdProviderWrite()
  try {
    await fireEvent.press(save === 'connection'
      ? screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }) : screen.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(gate.started()).toBe(true))
    await fireEvent.press(screen.getByTestId(testId))
    expect(router.push).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'settingsWorkspace.discard' })).toBeNull()
    expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(beforeProviders)
  } finally {
    await act(async () => { gate.resolve(); await useSettingsStore.getState().flushProviderPersistence() })
  }

  if (save === 'connection') {
    await waitFor(() => expect(screen.getByTestId('provider-detail-tabs-models')).toBeSelected())
    await fireEvent.press(screen.getByTestId('provider-detail-tabs-connection'))
    await screen.findByTestId(`provider-recent-request-${localReceiptId}`)
    expect(savedProviders()[0].name).toBe('Saved before navigation')
  } else {
    await waitFor(() => expect(screen.getByTestId('provider-usage-query-save')).toBeDisabled())
    expect(savedProviders()[0].usageQueryConfiguration).toEqual(configuration)
  }
  const writesBeforeLeave = jest.mocked(AsyncStorage.setItem).mock.calls.length
  await fireEvent.press(screen.getByTestId(testId))
  await waitFor(() => expect(router.push).toHaveBeenCalledWith(destination))
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: 'settingsWorkspace.discard' })).toBeNull()
  expect(AsyncStorage.setItem).toHaveBeenCalledTimes(writesBeforeLeave)
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers[0]).toMatchObject(save === 'connection'
    ? { name: 'Saved before navigation' } : { usageQueryConfiguration: configuration })
})

it('saves and cancels usage configuration through the provider management entry without a query', async () => {
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  const screen = await savedProviderManagementScreen()
  await waitFor(() => expect(screen.getByTestId('provider-detail-tabs-usage').props.accessibilityState.selected).toBe(true))
  const editor = within(screen.getByTestId('provider-usage-query-editor-' + existingProvider.id))
  await fireEvent.press(editor.getByRole('switch'))
  await fireEvent.changeText(editor.getByTestId('provider-usage-query-json-input'), JSON.stringify(usageDraftRecipe))
  expect(savedProviders()[0].usageQueryConfiguration).toBeUndefined()
  await fireEvent.press(editor.getByTestId('provider-usage-query-save'))
  const configuration = createProviderUsageQueryConfiguration(true, [usageDraftRecipe])
  await waitFor(() => expect(editor.getByTestId('provider-usage-query-save')).toBeDisabled())
  await act(async () => { await useSettingsStore.getState().flushProviderPersistence() })
  expect(savedProviders()[0].usageQueryConfiguration).toEqual(configuration)
  const feedback = screen.getAllByTestId('page-feedback-indicator')
    .find(indicator => within(indicator).queryByRole('button', { name: 'providerSettings.usageQuerySaved. providerSettings.savedWithoutRequest' }))
  expect(feedback).toBeDefined()
  expect(editor.getByTestId('provider-usage-query-refresh')).toBeDisabled()

  await fireEvent.changeText(editor.getByTestId('provider-usage-query-json-input'), JSON.stringify({ ...usageDraftRecipe, path: '/cancelled-usage' }))
  expect(editor.getByTestId('provider-usage-query-save')).toBeEnabled()
  await fireEvent.press(editor.getByRole('button', { name: 'common.cancel' }))
  expect(editor.getByTestId('provider-usage-query-json-input').props.value).toBe(JSON.stringify(usageDraftRecipe, null, 2))
  expect(editor.getByTestId('provider-usage-query-save')).toBeDisabled()
  expect(savedProviders()[0].usageQueryConfiguration).toEqual(configuration)
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
})

it('reopens persisted usage configuration through the provider management entry after a fresh store load', async () => {
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  const configuration = createProviderUsageQueryConfiguration(true, [usageDraftRecipe])
  await initial.updateProvider(existingProvider.id, { usageQueryConfiguration: configuration })
  await useSettingsStore.getState().flushProviderPersistence()
  useSettingsStore.setState({ providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ ...existingProvider, usageQueryConfiguration: configuration })
  const reopened = await savedProviderManagementScreen()
  const editor = within(reopened.getByTestId('provider-usage-query-editor-' + existingProvider.id))
  expect(reopened.getByTestId('provider-detail-tabs-usage').props.accessibilityState.selected).toBe(true)
  expect(editor.getByRole('switch').props.accessibilityState.checked).toBe(true)
  expect(editor.getByTestId('provider-usage-query-json-input').props.value).toBe(JSON.stringify(usageDraftRecipe, null, 2))
  expect(editor.getByTestId('provider-usage-query-save')).toBeDisabled()
  expect(editor.getByTestId('provider-usage-query-refresh')).toBeDisabled()
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(secureRecords.size).toBe(0)
  await reopened.unmount()
})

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
  expect(screen.queryByText('providerSettings.usageQuerySaving')).toBeNull()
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

it('keeps actual usage configuration failures retryable and reloads the committed retry without a query', async () => {
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  const beforeProviders = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
  const screen = await usageEditorDraft()
  const failure = 'synthetic usage persistence error must stay private'
  writeFailures.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, new Error(failure))
  const providerWrites = () => jest.mocked(AsyncStorage.setItem).mock.calls
    .filter(([key]) => key === APPLICATION_DATA_STORAGE_KEYS.PROVIDERS).length

  for (let attempt = 0; attempt < 2; attempt++) {
    const writesBefore = providerWrites()
    await fireEvent.press(screen.getByTestId('provider-usage-query-save'))
    await waitFor(() => expect(screen.getByText('providerSettings.usageQuerySaveFailed')).toBeTruthy())
    expect(providerWrites()).toBeGreaterThan(writesBefore)
    expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(beforeProviders)
    expect(screen.getByTestId('provider-usage-query-json-input').props.value).toBe(JSON.stringify(usageDraftRecipe))
    expect(screen.queryByText(failure)).toBeNull()
    expect(screen.queryByText('providerSettings.usageQuerySaved')).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'dialog.ok' }))
    expect(screen.getByTestId('provider-usage-query-save')).toBeEnabled()
  }

  writeFailures.clear()
  await fireEvent.press(screen.getByTestId('provider-usage-query-save'))
  await waitFor(() => expect(screen.getByTestId('provider-usage-query-save')).toBeDisabled())
  await act(async () => { await useSettingsStore.getState().flushProviderPersistence() })
  const configuration = createProviderUsageQueryConfiguration(true, [usageDraftRecipe])
  expect(savedProviders()[0].usageQueryConfiguration).toEqual(configuration)
  expect(screen.getByText('providerSettings.usageQuerySaved')).toBeTruthy()
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers[0].usageQueryConfiguration).toEqual(configuration)
})

it('preserves an actual concurrent connection enablement and reports the superseded disable operation', async () => {
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  await initial.updateProvider(existingProvider.id, { enabled: true })
  await useSettingsStore.getState().flushProviderPersistence()
  const screen = await savedProviderManagementScreen('connection')
  const gate = holdProviderWrite()
  try {
    await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
    await waitFor(() => expect(gate.started()).toBe(true))
    expect(useSettingsStore.getState().providers[0].enabled).toBe(false)
    expect(screen.getByRole('switch', { name: /settingsUx.useConnection/ })).toBeDisabled()
    await act(async () => { await initial.updateProvider(existingProvider.id, { enabled: true }) })
  } finally {
    await act(async () => { gate.resolve(); await useSettingsStore.getState().flushProviderPersistence() })
  }

  expect(useSettingsStore.getState().providers[0].enabled).toBe(true)
  expect(savedProviders()[0].enabled).toBe(true)
  expect(screen.queryByText('apiKeyPanel.providerDisabled')).toBeNull()
  expect(screen.getByText('settingsWorkspace.conflict')).toBeTruthy()
  expect(screen.getByRole('switch', { name: /settingsUx.useConnection/ })).toBeEnabled()
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers[0].enabled).toBe(true)
})

it.each(['save', 'disable'] as const)('replaces failed actual connection %s feedback after the configuration retry is durable', async operation => {
  if (operation === 'disable') {
    await initial.updateProvider(existingProvider.id, { enabled: true })
    await useSettingsStore.getState().flushProviderPersistence()
  }
  const beforeSettings = records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)
  const beforeProviders = records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)
  const screen = await savedProviderManagementScreen('connection')
  const name = operation === 'save' ? 'Retried connection' : existingProvider.name
  const rawError = 'synthetic connection persistence error must stay private'
  writeFailures.set(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS, new Error(rawError))
  if (operation === 'save') {
    await fireEvent.changeText(screen.getByTestId('provider-connection-name'), name)
    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  } else {
    await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  }
  await waitFor(() => expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy())
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.PROVIDERS)).toBe(beforeProviders)
  expect(screen.getByTestId('provider-connection-name').props.value).toBe(name)
  expect(screen.queryByText(rawError)).toBeNull()

  writeFailures.clear()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(screen.getByTestId('provider-detail-tabs-models')).toBeSelected())
  expect(savedProviders()[0]).toMatchObject({ name, enabled: false })
  expect(screen.queryByText('settingsWorkspace.saveFailed')).toBeNull()
  expect(screen.queryByText('dialog.pendingFeedback')).toBeNull()
  expect(screen.getByRole('button', { name: 'apiKeyPanel.providerSaved. apiKeyPanel.savedConfig' })).toBeTruthy()
  expect(records.get(APPLICATION_DATA_STORAGE_KEYS.SETTINGS)).toBe(beforeSettings)
  expect(secureRecords.size).toBe(0)
  await screen.unmount()
  useSettingsStore.setState({ providers: [] })
  await useSettingsStore.getState().load()
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ name, enabled: false })
})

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
  expect(screen.queryByText('providerSettings.usageQuerySaving')).toBeNull()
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

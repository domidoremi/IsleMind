import { act, renderHook } from '@testing-library/react-native'
import { useProviderActivationJob } from '../useProviderActivationJob'
import type { AIProvider } from '@/types/providerContracts'
import { getProviderPreset } from '@/bootstrap/providerRegistry'
import { createProviderActivation, ProviderConfigurationConflictError } from '@/modules/providers'

const mockHydrate = jest.fn()
const mockUpdateProvider = jest.fn()
const mockSync = jest.fn()
const mockDialog = { toast: jest.fn() }
const mockProvider: AIProvider = { id: 'imported', name: 'Imported', type: getProviderPreset('custom-endpoint').type, apiKey: '', enabled: false, models: [] }
const mockSettingsState = {
  settings: { defaultProvider: 'existing-default' }, providers: [mockProvider], hydrateProviderKey: mockHydrate,
  updateProvider: mockUpdateProvider,
  updateProviderCredentialGroupHealth: jest.fn(), flushProviderPersistence: jest.fn(), updateSettings: jest.fn(),
}
const mockJobState = { job: null, start: jest.fn(), update: jest.fn(), finish: jest.fn(), clear: jest.fn() }
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: Object.assign(
  (select: (state: typeof mockSettingsState) => unknown) => select(mockSettingsState), { getState: () => mockSettingsState },
) }))
jest.mock('@/store/activationJobStore', () => ({
  useActivationJobStore: Object.assign((select: (state: typeof mockJobState) => unknown) => select(mockJobState), { getState: () => mockJobState }),
  resolveActivationJobProgress: () => 0,
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({
  syncAndTestProvider: (...args: unknown[]) => mockSync(...args),
  isProviderActivationReady: () => true,
  summarizeProviderActivation: () => ({ tone: 'mint', message: 'Ready' }),
}))
jest.mock('@/bootstrap/androidStatusNotification', () => ({ clearAndroidStatusNotification: jest.fn(), updateAndroidStatusNotification: jest.fn() }))

it('settles queued enable mutations before hydration can admit discovery', async () => {
  let finishWrite!: () => void
  let activation: Promise<void> | undefined
  const write = new Promise<void>(resolve => { finishWrite = resolve })
  mockUpdateProvider.mockImplementation(async () => { await write })
  mockHydrate.mockResolvedValue({ ...mockProvider, enabled: true })
  mockSync.mockImplementation(async (_provider, ports) => {
    await ports.updateProvider(mockProvider.id, { enabled: true })
    await ports.hydrateProviderKey(mockProvider.id)
    return { providerId: mockProvider.id, providerName: mockProvider.name, synced: true, ready: true, failures: [] }
  })
  jest.useFakeTimers()
  const { result, unmount } = await renderHook(useProviderActivationJob)
  try {
    await act(async () => { activation = result.current.activateProviders([mockProvider.id], 'batch') })
    expect(mockHydrate).not.toHaveBeenCalled()
    expect(mockUpdateProvider).toHaveBeenCalledWith(mockProvider.id, { enabled: true }, { persist: 'deferred' })
    await act(async () => { finishWrite(); await activation })
    expect(mockHydrate).toHaveBeenCalledWith(mockProvider.id, { signal: mockSync.mock.calls[0][2].signal })
  } finally {
    finishWrite()
    await act(async () => { jest.runOnlyPendingTimers(); await activation })
    await unmount()
    jest.clearAllTimers()
    jest.useRealTimers()
  }
})

it.each([false, true])('skips retired default candidates when the second candidate also changed=%s', async staleSecond => {
  const first = { ...mockProvider, id: 'first', enabled: true, models: ['known-model'],
    credentialGroups: [{ id: 'catalog-key', label: 'Catalog key', enabled: true, availableModels: ['known-model'], lastModelSyncStatus: 'ok' as const }] }
  const second = { ...first, id: 'second' }
  mockSettingsState.providers = [first, second]
  mockSettingsState.updateSettings.mockClear()
  const versions = new Map([[first.id, 0], [second.id, 0]])
  let releaseSecond!: () => void, firstReady!: () => void, secondStarted!: () => void
  let secondReady!: () => void, finishSecond!: () => void
  const waiting = new Promise<void>(resolve => { releaseSecond = resolve })
  const ready = new Promise<void>(resolve => { firstReady = resolve })
  const started = new Promise<void>(resolve => { secondStarted = resolve })
  const readySecond = new Promise<void>(resolve => { secondReady = resolve })
  const allowSecondResult = new Promise<void>(resolve => { finishSecond = resolve })
  const activation = createProviderActivation({
    translate: key => key,
    captureCredentialConfiguration: id => {
      const version = versions.get(id)
      return () => { if (versions.get(id) !== version) throw new ProviderConfigurationConflictError() }
    },
    synchronizeProviderCredentials: async provider => {
      if (provider.id === second.id) { secondStarted(); await waiting }
      return { ok: true, code: 'ok', message: 'Fetched', data: provider }
    },
    testProviderModel: jest.fn(), getAvailableModels: provider => provider.models, getManualModels: () => [],
    getPreferredModel: provider => provider.models[0], isChatCompatibleModel: () => true, isModelAllowed: () => true,
  })
  mockHydrate.mockImplementation(async id => {
    const provider = mockSettingsState.providers.find(item => item.id === id)!
    return { ...provider, credentialGroups: provider.credentialGroups?.map(group => ({ ...group, apiKey: 'synthetic-activation-key' })) }
  })
  mockUpdateProvider.mockImplementation(async (id, updates, options) => {
    options.checkCurrent?.()
    mockSettingsState.providers = mockSettingsState.providers.map(provider => provider.id === id ? { ...provider, ...updates } : provider)
  })
  mockSync.mockImplementation(async (provider, ports, options) => {
    const result = await activation.syncAndTestProvider(provider, ports, options)
    if (provider.id === first.id && result.ready) firstReady()
    if (provider.id === second.id && result.ready) { secondReady(); await allowSecondResult }
    return result
  })
  jest.useFakeTimers()
  const { result, unmount } = await renderHook(useProviderActivationJob)
  let job: Promise<void> | undefined
  try {
    await act(async () => { job = result.current.activateProviders([first.id, second.id], 'batch') })
    await Promise.all([ready, started])
    expect(mockSettingsState.updateSettings).not.toHaveBeenCalled()
    versions.set(first.id, 1)
    await act(async () => { releaseSecond(); await readySecond })
    if (staleSecond) versions.set(second.id, 1)
    await act(async () => { finishSecond(); await job })
    if (staleSecond) {
      expect(mockSettingsState.updateSettings).not.toHaveBeenCalled()
      expect(mockSettingsState.settings.defaultProvider).toBe('existing-default')
    } else {
      expect(mockSettingsState.updateSettings).toHaveBeenCalledTimes(1)
      expect(mockSettingsState.updateSettings).toHaveBeenCalledWith({ defaultProvider: second.id })
    }
  } finally {
    releaseSecond()
    finishSecond()
    await act(async () => { jest.runOnlyPendingTimers(); await job })
    await unmount()
    jest.clearAllTimers()
    jest.useRealTimers()
    mockSettingsState.providers = [mockProvider]
  }
})

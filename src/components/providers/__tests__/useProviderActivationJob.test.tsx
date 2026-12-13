import { act, renderHook } from '@testing-library/react-native'
import { useProviderActivationJob } from '../useProviderActivationJob'
import type { AIProvider } from '@/types/providerContracts'
import type { ActivationJobState } from '@/store/activationJobStore'
import { getProviderPreset } from '@/bootstrap/providerRegistry'
import { clearAndroidStatusNotification, updateAndroidStatusNotification } from '@/bootstrap/androidStatusNotification'
import { createProviderActivation, ProviderConfigurationConflictError } from '@/modules/providers'

const mockHydrate = jest.fn()
const mockUpdateProvider = jest.fn()
const mockSync = jest.fn()
const mockDialog = { toast: jest.fn() }
const mockProvider: AIProvider = { id: 'imported', name: 'Imported', type: getProviderPreset('custom-endpoint').type, apiKey: '', enabled: false, models: [] }
const mockSettingsState = {
  settings: { defaultProvider: 'existing-default', systemStatusNotificationsEnabled: false }, providers: [mockProvider], hydrateProviderKey: mockHydrate,
  updateProvider: mockUpdateProvider,
  updateProviderCredentialGroupHealth: jest.fn(), flushProviderPersistence: jest.fn(), updateSettings: jest.fn(),
}
const mockJobState: {
  job: ActivationJobState | null
  start: jest.Mock
  update: jest.Mock
  finish: jest.Mock
  clear: jest.Mock
} = { job: null, start: jest.fn(), update: jest.fn(), finish: jest.fn(), clear: jest.fn() }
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

it('flushes deferred writes and suppresses completion side effects when unmounted as the pool settles', async () => {
  const first = { ...mockProvider, id: 'first', name: 'First' }
  const second = { ...mockProvider, id: 'second', name: 'Second' }
  mockSettingsState.providers = [first, second]
  mockSettingsState.flushProviderPersistence.mockClear()
  mockDialog.toast.mockClear()
  mockJobState.finish.mockClear()
  mockUpdateProvider.mockResolvedValue(undefined)
  let secondStarted!: () => void
  let finishSecond!: () => void
  const started = new Promise<void>(resolve => { secondStarted = resolve })
  const allowSecond = new Promise<void>(resolve => { finishSecond = resolve })
  mockSync.mockImplementation(async (provider, ports) => {
    await ports.updateProvider(provider.id, { enabled: true })
    if (provider.id === second.id) {
      secondStarted()
      await allowSecond
    }
    return { providerId: provider.id, providerName: provider.name, synced: true, ready: true, failures: [] }
  })
  jest.useFakeTimers()
  const { result, unmount } = await renderHook(useProviderActivationJob)
  let job: Promise<void> | undefined
  try {
    await act(async () => { job = result.current.activateProviders([first.id, second.id], 'batch') })
    await started
    await unmount()
    await act(async () => {
      jest.runOnlyPendingTimers()
      finishSecond()
      jest.runOnlyPendingTimers()
      await job
    })
    expect(mockDialog.toast).not.toHaveBeenCalled()
    expect(mockJobState.finish).not.toHaveBeenCalled()
    expect(mockSettingsState.flushProviderPersistence).toHaveBeenCalledTimes(1)
  } finally {
    finishSecond()
    await act(async () => { jest.runOnlyPendingTimers(); await job })
    jest.clearAllTimers()
    jest.useRealTimers()
    mockSettingsState.providers = [mockProvider]
  }
})

it('clears throttled progress timers, marks running job failed, and flushes deferred writes on unexpected error', async () => {
  const first = { ...mockProvider, id: 'first', name: 'First' }
  const second = { ...mockProvider, id: 'second', name: 'Second' }
  mockSettingsState.providers = [first, second]
  mockSettingsState.settings.systemStatusNotificationsEnabled = true
  mockSettingsState.flushProviderPersistence.mockClear()
  mockUpdateProvider.mockResolvedValue(undefined)
  mockJobState.job = null
  mockJobState.start.mockImplementation((initial) => {
    mockJobState.job = { ...initial, id: 'job-err', updatedAt: 1 }
  })
  mockJobState.update.mockImplementation((updates) => {
    if (mockJobState.job) mockJobState.job = { ...mockJobState.job, ...updates, updatedAt: 2 }
  })
  mockJobState.finish.mockImplementation((updates) => {
    if (mockJobState.job) mockJobState.job = { ...mockJobState.job, ...updates, updatedAt: 3 }
  })
  mockJobState.clear.mockImplementation(() => { mockJobState.job = null })
  jest.mocked(updateAndroidStatusNotification).mockClear()
  jest.mocked(clearAndroidStatusNotification).mockClear()

  mockSync.mockImplementation(async (provider, ports) => {
    await ports.updateProvider(provider.id, { enabled: true })
    ports.onStage?.({ providerId: provider.id, stage: 'syncing', message: 'syncing' })
    ports.onReadyConfiguration?.(() => {
      if (provider.id === first.id) throw new TypeError('unexpected assertion crash')
    })
    return { providerId: provider.id, providerName: provider.name, synced: true, ready: true, failures: [] }
  })

  jest.useFakeTimers()
  const { unmount, result } = await renderHook(useProviderActivationJob)
  try {
    let caught: unknown
    await act(async () => {
      const running = result.current.activateProviders([first.id, second.id], 'batch').catch(err => { caught = err })
      await running
    })
    expect(caught).toEqual(expect.objectContaining({ message: 'unexpected assertion crash' }))

    expect((mockJobState.job as ActivationJobState | null)?.status).toBe('failed')
    expect(mockSettingsState.flushProviderPersistence).toHaveBeenCalledTimes(1)
    const updatesAfterFailure = mockJobState.update.mock.calls.length
    const notificationsAfterFailure = jest.mocked(updateAndroidStatusNotification).mock.calls.length

    await act(async () => { jest.advanceTimersByTime(500) })
    expect(mockJobState.update).toHaveBeenCalledTimes(updatesAfterFailure)
    expect(updateAndroidStatusNotification).toHaveBeenCalledTimes(notificationsAfterFailure)
  } finally {
    await unmount()
    jest.clearAllTimers()
    jest.useRealTimers()
    mockJobState.job = null
    mockJobState.start.mockReset()
    mockJobState.update.mockReset()
    mockJobState.finish.mockReset()
    mockJobState.clear.mockReset()
    mockSettingsState.settings.systemStatusNotificationsEnabled = false
    mockSettingsState.providers = [mockProvider]
  }
})

it('flushes scheduled post-batch persistence immediately if unmounted before the 1200ms timer fires', async () => {
  mockSettingsState.providers = [mockProvider]
  mockSettingsState.flushProviderPersistence.mockClear()
  mockUpdateProvider.mockResolvedValue(undefined)
  mockSync.mockImplementation(async (provider, ports) => {
    await ports.updateProvider(provider.id, { enabled: true })
    return { providerId: provider.id, providerName: provider.name, synced: true, ready: true, failures: [] }
  })
  jest.useFakeTimers()
  const { result, unmount } = await renderHook(useProviderActivationJob)
  try {
    await act(async () => { await result.current.activateProviders([mockProvider.id], 'batch') })
    expect(mockSettingsState.flushProviderPersistence).not.toHaveBeenCalled()
    await unmount()
    expect(mockSettingsState.flushProviderPersistence).toHaveBeenCalledTimes(1)
    await act(async () => { jest.advanceTimersByTime(1500) })
    expect(mockSettingsState.flushProviderPersistence).toHaveBeenCalledTimes(1)
  } finally {
    jest.clearAllTimers()
    jest.useRealTimers()
  }
})

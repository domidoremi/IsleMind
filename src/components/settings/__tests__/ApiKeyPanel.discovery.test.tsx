import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { ProviderActivationDeps } from '@/bootstrap/providerActivationRuntime'
import { ProviderModelBrowseScope } from '@/components/providers/ProviderModelBrowseScope'
import { ApiKeyPanel } from '../ApiKeyPanel'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import { DEFAULT_PROVIDER_PRESET_ID, ProviderConfigurationConflictError } from '@/modules/providers'
import { getProviderPreset } from '@/bootstrap/providerRegistry'
import { getModelConfig } from '@/types/modelCatalog'
import { enqueueAppToast, EMPTY_APP_TOAST_QUEUE } from '@/components/ui/appFeedbackState'

const mockSync = jest.fn()
const mockToast = jest.fn()
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({
  MotiView: require('react-native').View,
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('@/components/ui/AppIcon', () => ({
  AppIcon: () => null,
  appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 },
}))
jest.mock('@/components/ui/isle', () => ({
  ...jest.requireActual('@/components/ui/isle'),
  useIsleDialog: () => ({ toast: mockToast, notice: jest.fn(), confirm: jest.fn() }),
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({
  syncAndTestProvider: (...args: unknown[]) => mockSync(...args),
}))
jest.mock('@/components/providers/useProviderActivationJob', () => ({
  useProviderActivationJob: () => ({ isActivationRunning: false }),
}))

const initialState = useSettingsStore.getState()
const fixture: AIProvider = {
  id: 'discovery-fixture', name: 'Local catalog fixture', type: getProviderPreset(DEFAULT_PROVIDER_PRESET_ID).type,
  baseUrl: 'https://catalog.invalid/v1', apiKey: '', enabled: false,
  models: ['saved-model'], manualModels: ['saved-model'],
  credentialGroups: [{ id: 'fixture-key', label: 'Fixture key', enabled: true }],
}

function Panel() {
  const provider = useSettingsStore(state => state.providers[0])
  return <ApiKeyPanel provider={provider} expanded hideHeader />
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSync.mockReset()
  useSettingsStore.setState({
    ...initialState,
    providers: [fixture],
    settings: { ...initialState.settings, defaultProvider: null, lastPreferredModel: undefined },
    updateProvider: async (id, patch) => {
      useSettingsStore.setState(state => ({ providers: state.providers.map(item => item.id === id ? { ...item, ...patch } : item) }))
    },
    hydrateProviderKey: async () => ({ ...useSettingsStore.getState().providers[0], apiKey: 'synthetic-only' }),
    flushProviderPersistence: async () => undefined,
  })
})

afterEach(() => useSettingsStore.setState(initialState, true))

it('distinguishes an empty catalog, an empty selection and a catalog with no allowed models', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture, enabledModels: [] }] })
  const screen = await render(<Panel />)
  expect(screen.getByTestId('provider-model-empty').props.children).toBe('providerSettings.noEnabledModels')
  expect(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' })).toBeTruthy()
  await act(async () => useSettingsStore.setState({ providers: [{ ...fixture, models: [], manualModels: [] }] }))
  expect(screen.getByTestId('provider-model-empty').props.children).toBe('providerSettings.addModelHint')
  await act(async () => useSettingsStore.setState({ providers: [fixture], settings: { ...initialState.settings, modelBlocklist: ['*'] } }))
  expect(screen.getByTestId('provider-model-empty').props.children).toBe('providerSettings.noAvailableModels')
  expect(mockSync).not.toHaveBeenCalled()
})

it('selects and searches the tail of a 1200-model catalog while mounting at most one page', async () => {
  const models = Array.from({ length: 1200 }, (_, i) => `catalog-${String(i).padStart(4, '0')}`)
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models, enabledModels: [] }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  expect(screen.getAllByRole('checkbox')).toHaveLength(24)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'catalog-11')
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectMatchingModels' }))
  expect(screen.getAllByRole('checkbox')).toHaveLength(24)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'catalog-1199')
  expect(screen.getByTestId('provider-select-model-catalog-1199').props.accessibilityState.checked).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toHaveLength(100)
  expect(useSettingsStore.getState().providers[0].enabledModels).toContain(models[1199])
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(1)
})

it('opens selection without rescanning detailed model configs for every search label', async () => {
  const models = Array.from({ length: 1200 }, (_, index) => `catalog-${index}`)
  let configReads = 0
  const provider: AIProvider = {
    ...fixture, models, manualModels: models, enabledModels: [models[0]],
    modelConfigs: models.map((model, index) => Object.defineProperty({
      ...getModelConfig(model), name: `Catalog title ${index}`,
      upstreamProvider: { id: index < 600 ? 'a' : 'b', name: index < 600 ? 'Supplier A' : 'Supplier B' },
    }, 'id', { get: () => { configReads++; return model } })),
  }
  useSettingsStore.setState({ providers: [provider] })
  const screen = await render(<Panel />)
  configReads = 0
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  // Allow a few linear passes; label lookups must not repeatedly scan the whole catalog.
  expect(configReads).toBeLessThan(models.length * 10)
  await fireEvent.press(screen.getByTestId('provider-model-source-filter'))
  await fireEvent.press(screen.getByRole('button', { name: 'Supplier B' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), '  SUPPLIER B / Catalog title 1199  ')
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  expect(screen.getByTestId('provider-select-model-catalog-1199')).toHaveProp('accessibilityState', expect.objectContaining({ checked: false }))
})

it('keeps search clearable when cancelling selection returns to a smaller model list', async () => {
  const models = ['saved-model', ...Array.from({ length: 5 }, (_, index) => `catalog-${index}`)]
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models, enabledModels: ['saved-model'] }] })
  const screen = await render(<Panel />)
  const searchLabel = 'providerSettings.searchModels'
  expect(screen.queryByLabelText(searchLabel)).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.changeText(screen.getByLabelText(searchLabel), 'catalog-4')
  await fireEvent.press(screen.getByTestId('provider-select-model-catalog-4'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))

  expect(screen.getByText('providerSettings.noMatchingModels')).toBeTruthy()
  expect(screen.getByLabelText(searchLabel)).toHaveProp('value', 'catalog-4')
  await fireEvent.press(screen.getByLabelText('common.clearSearch'))
  expect(screen.getByTestId('provider-use-model-saved-model')).toBeTruthy()
  expect(screen.queryByTestId('provider-use-model-catalog-4')).toBeNull()
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['saved-model'])
  expect(mockSync).not.toHaveBeenCalled()
})

it('keeps case-distinct models independently selectable through save and reopen', async () => {
  const models = ['Model', 'model']
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models, enabledModels: ['Model'] }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  expect(screen.getByTestId('provider-select-model-Model').props.accessibilityState.checked).toBe(true)
  expect(screen.getByTestId('provider-select-model-model').props.accessibilityState.checked).toBe(false)
  await fireEvent.press(screen.getByTestId('provider-select-model-model'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(models)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.press(screen.getByTestId('provider-select-model-Model'))
  expect(screen.getByTestId('provider-select-model-model').props.accessibilityState.checked).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['model'])
})

it('shows unavailable models when the selected owner is disabled and another catalog is available', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture, manualModels: [], enabledModels: ['saved-model'], credentialGroups: [
    { id: 'owner', label: 'Owner', enabled: false, availableModels: ['saved-model'], lastModelSyncStatus: 'ok' },
    { id: 'other', label: 'Other', enabled: true, availableModels: ['other-model'], lastModelSyncStatus: 'ok' },
  ] }] })
  const screen = await render(<Panel />)
  expect(screen.getByTestId('provider-model-empty').props.children).toBe('providerSettings.noAvailableModels')
  expect(screen.queryByTestId('provider-use-model-saved-model')).toBeNull()
})

it('replaces a failed discovery notification with its successful retry without leaving stale queued feedback', async () => {
  mockSync.mockResolvedValueOnce({ synced: false }).mockResolvedValueOnce({ synced: true })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.fetchAndTestNeedsCheck' })))
  const failed = mockToast.mock.calls.at(-1)![0]
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.fetchAndTestDone' })))
  const success = mockToast.mock.calls.at(-1)![0]
  expect(success.replaceKey).toBe(`provider-model-discovery:${fixture.id}`)
  expect(failed.replaceKey).toBe(success.replaceKey)
  const queue = enqueueAppToast(enqueueAppToast(EMPTY_APP_TOAST_QUEUE, { ...failed, id: 1, occurrences: 1 }), { ...success, id: 2, occurrences: 1 })
  expect(queue.active?.title).toBe('apiKeyPanel.fetchAndTestDone')
  expect(queue.pending).toEqual([])
})

it.each([false, true])('keeps catalog refresh usable after closing review (partial: %s)', async partial => {
  const groups = [...fixture.credentialGroups!, { id: 'other', label: 'Other key', enabled: true }]
  useSettingsStore.setState({ providers: [{ ...fixture, credentialGroups: groups }] })
  const hydrate = jest.fn(async () => ({ ...useSettingsStore.getState().providers[0],
    credentialGroups: groups.map(group => ({ ...group, apiKey: `synthetic-${group.id}` })),
  }))
  useSettingsStore.setState({ hydrateProviderKey: hydrate })
  mockSync.mockImplementationOnce(async () => {
    await useSettingsStore.getState().updateProvider(fixture.id, {
      lastModelSyncStatus: 'ok',
      credentialGroups: [
        { ...groups[0], availableModels: ['new-model'], lastModelSyncStatus: 'ok' },
        { ...groups[1], lastModelSyncStatus: partial ? 'bad' : 'ok' },
      ],
    })
    return { synced: true }
  })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await screen.findByText(/^settingsSubsystem\.connectionReady · /)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await screen.findByTestId('provider-select-model-new-model')
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))

  const refresh = screen.getByRole('button', { name: partial ? 'apiKeyPanel.retryFetchModels' : 'apiKeyPanel.fetchModelsAndTest' })
  expect(screen.getByText(/^settingsSubsystem\.savedNotVerified · /)).toBeTruthy()
  expect(hydrate.mock.calls).toEqual([[fixture.id, { signal: expect.any(AbortSignal) }]])
  mockSync.mockResolvedValueOnce({ synced: true })
  await fireEvent.press(refresh)
  await screen.findByTestId('provider-select-model-new-model')
  expect(mockSync).toHaveBeenCalledTimes(2)
  expect(hydrate.mock.calls).toEqual([[fixture.id, { signal: expect.any(AbortSignal) }]])
})

it('keeps the configure action for a connection with verified disabled keys', async () => {
  const groups = fixture.credentialGroups!.map(group => ({ ...group, enabled: false }))
  useSettingsStore.setState({ providers: [{ ...fixture, credentialGroups: groups }] })
  const hydrate = jest.fn(async () => ({ ...useSettingsStore.getState().providers[0],
    credentialGroups: groups.map(group => ({ ...group, apiKey: 'synthetic-disabled' })),
  }))
  useSettingsStore.setState({ hydrateProviderKey: hydrate })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await screen.findByText(/^settingsSubsystem\.connectionKeysDisabled · /)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))

  expect(screen.getByRole('button', { name: 'apiKeyPanel.configureConnection' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' })).toBeNull()
  expect(mockSync).not.toHaveBeenCalled()
  expect(hydrate.mock.calls).toEqual([[fixture.id, { signal: expect.any(AbortSignal) }]])
})

it('distinguishes discarded stale discovery from a connection failure and permits retry', async () => {
  mockSync.mockRejectedValueOnce(new ProviderConfigurationConflictError())
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(screen.getByText('apiKeyPanel.modelFetchConflict')).toBeTruthy())
  expect(screen.queryByText('apiKeyPanel.modelFetchFailed')).toBeNull()
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.configureConnection' })).toBeNull()
  expect(screen.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' })).toBeTruthy()
})

it('keeps model choices local until Save, restores on Cancel and persists an empty selection', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture, models: ['first', 'second'], manualModels: ['first', 'second'], enabledModels: ['first'] }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.press(screen.getByTestId('provider-select-model-second'))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['first'])
  expect(screen.getByTestId('provider-select-model-second').props.accessibilityState.checked).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(screen.queryByTestId('provider-use-model-second')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  expect(screen.getByTestId('provider-select-model-second').props.accessibilityState.checked).toBe(false)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.clearMatchingModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual([])
  expect(screen.queryAllByTestId(/^provider-use-model-/)).toHaveLength(0)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  expect(screen.getByTestId('provider-select-model-first').props.accessibilityState.checked).toBe(false)
  expect(mockSync).not.toHaveBeenCalled()
})

it('preserves choices outside search results and keeps a failed save editable for retry', async () => {
  const models = ['keep', ...Array.from({ length: 30 }, (_, i) => `result-${i}`)]
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models, enabledModels: ['keep'] }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'result-')
  expect(screen.getAllByRole('checkbox')).toHaveLength(24)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectMatchingModels' }))
  await fireEvent.press(screen.getByLabelText('providerSettings.nextModelPage'))
  expect(screen.getByTestId('provider-select-model-result-29').props.accessibilityState.checked).toBe(true)
  const persist = jest.fn().mockRejectedValueOnce(new Error('storage failure')).mockResolvedValue(undefined)
  useSettingsStore.setState({ flushProviderPersistence: persist })
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(screen.getByTestId('provider-select-model-result-29')).toBeTruthy()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(persist).toHaveBeenCalledTimes(2)
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(models)
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
})

it('rejects a concurrent model selection change instead of overwriting it', async () => {
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.clearMatchingModels' }))
  await act(async () => useSettingsStore.setState({ providers: [{ ...fixture, enabledModels: ['external-choice'] }] }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(useSettingsStore.getState().providers[0].enabledModels).toEqual(['external-choice'])
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
})

it('shows a thrown discovery failure inline, unlocks retry and keeps existing models without automatic activation', async () => {
  let reject!: (error: Error) => void
  mockSync.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
  const screen = await render(<Panel />)
  expect(mockSync).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(mockSync).toHaveBeenCalledTimes(1))
  expect(mockToast).not.toHaveBeenCalled()
  const pending = screen.getByRole('button', { name: 'apiKeyPanel.fetchAndTestStarted' })
  expect(pending.props.accessibilityState.disabled).toBe(true)
  await fireEvent.press(pending)
  expect(mockSync).toHaveBeenCalledTimes(1)
  await act(async () => reject(new Error('Synthetic transport failure')))
  expect(screen.getByTestId('provider-model-sync-issue')).toBeTruthy()
  expect(screen.getByText('apiKeyPanel.modelFetchFailed')).toBeTruthy()
  expect(screen.queryByText('Synthetic transport failure')).toBeNull()
  expect(screen.getByTestId('provider-use-model-saved-model')).toBeTruthy()

  mockSync.mockImplementationOnce(async () => {
    await useSettingsStore.getState().updateProvider(fixture.id, {
      lastModelSyncStatus: 'ok',
      enabledModels: ['saved-model'],
      credentialGroups: [{ ...fixture.credentialGroups![0], lastModelSyncStatus: 'ok', availableModels: ['fetched-model'] }],
    })
    return { ready: false, synced: true, missingToken: false, failures: [] }
  })
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' }))
  await waitFor(() => expect(screen.queryByTestId('provider-model-sync-issue')).toBeNull())
  expect(mockSync).toHaveBeenCalledTimes(2)
  for (const call of mockSync.mock.calls) {
    expect(call[2]).toMatchObject({ enable: false, testModels: false, signal: expect.any(AbortSignal) })
  }
  expect(screen.getByTestId('provider-select-model-saved-model').props.accessibilityState.checked).toBe(true)
  expect(screen.getByTestId('provider-select-model-fetched-model').props.accessibilityState.checked).toBe(false)
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(screen.getByTestId('provider-use-model-saved-model')).toBeTruthy()
  expect(screen.queryByTestId('provider-use-model-fetched-model')).toBeNull()
  expect(useSettingsStore.getState().providers[0].enabled).toBe(false)
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.fetchAndTestDone' }))
})

it.each([
  { synced: true, edit: true, backToModels: false, afterWrite: 'none' },
  { synced: false, edit: true, backToModels: false, afterWrite: 'none' },
  { synced: true, edit: true, backToModels: true, afterWrite: 'none' },
  { synced: true, edit: false, backToModels: false, afterWrite: 'none' },
  { synced: true, edit: true, backToModels: false, afterWrite: 'health' },
  { synced: true, edit: true, backToModels: false, afterWrite: 'conflict' },
])('keeps the keyboard-selected connection view and newer edits after discovery: %o', async ({ synced, edit, backToModels, afterWrite }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = Promise.withResolvers<void>()
  const conflict = afterWrite === 'conflict'
  const status: 'ok' | 'bad' = synced ? 'ok' : 'bad'
  const groups = fixture.credentialGroups?.map(group => ({ ...group, lastModelSyncStatus: status, availableModels: synced ? ['fetched-model'] : [] }))
  const currentGroups = afterWrite === 'health' ? groups?.map(group => ({ ...group, lastUsedAt: 123, failureCount: 0 })) : groups
  mockSync.mockImplementationOnce(async (_provider: AIProvider, ports: ProviderActivationDeps) => {
    await pending.promise
    await ports.updateProvider(fixture.id, {
      lastModelSyncStatus: status, credentialGroups: groups, enabledModels: ['saved-model'],
      models: synced ? ['fetched-model'] : fixture.models,
    })
    if (afterWrite === 'health') await useSettingsStore.getState().updateProvider(fixture.id, { credentialGroups: currentGroups })
    if (conflict) await useSettingsStore.getState().updateProvider(fixture.id, { name: 'Another edit' })
    return { synced }
  })
  try {
    const screen = await render(<Panel />)
    const moveTab = (key: string) => fireEvent(screen.getByTestId('provider-detail-tabs'), 'keyDown', {
      key, preventDefault: jest.fn(), currentTarget: { querySelectorAll: () => [] },
    })
    await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
    await waitFor(() => expect(mockSync).toHaveBeenCalledTimes(1))
    await moveTab('Home')
    expect(screen.getByTestId('provider-detail-tabs-connection')).toBeSelected()
    if (edit) {
      await fireEvent.changeText(screen.getByTestId('provider-connection-name'), 'New local draft')
      expect(screen.getByDisplayValue('New local draft')).toBeTruthy()
    }
    if (backToModels) await moveTab('ArrowRight')
    await act(async () => { pending.resolve(); await pending.promise })
    expect(useSettingsStore.getState().providers[0]).toMatchObject({ name: conflict ? 'Another edit' : fixture.name, lastModelSyncStatus: status })
    if (backToModels) {
      expect(screen.queryByTestId('provider-model-review-heading')).toBeNull()
      expect(screen.getByRole('button', { name: 'common.save' })).toBeEnabled()
    } else {
      expect(screen.getByTestId('provider-connection-name')).toHaveProp('value', edit ? 'New local draft' : fixture.name)
      expect(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' })).toBeEnabled()
    }
    if (edit) expect(screen.getByText('settingsWorkspace.unsaved')).toBeTruthy()
    if (!synced) expect(screen.getByTestId('provider-model-sync-issue')).toBeTruthy()
    if (edit && !backToModels) {
      await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
      expect(useSettingsStore.getState().providers[0]).toMatchObject({
        name: conflict ? 'Another edit' : 'New local draft', credentialGroups: currentGroups, enabledModels: ['saved-model'],
      })
      if (conflict) {
        expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
        expect(screen.getByTestId('provider-connection-name')).toHaveProp('value', 'New local draft')
      }
    }
    expect(mockSync).toHaveBeenCalledTimes(1)
  } finally {
    pending.resolve()
    platform.restore()
  }
})

it.each(['new search', 'retyped search', 'unchanged'] as const)('resets only untouched browsing after discovery: %s', async action => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = Promise.withResolvers<void>()
  const models = Array.from({ length: 6 }, (_, index) => 'saved-model-' + index)
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models }] })
  mockSync.mockImplementationOnce(async (_provider: AIProvider, ports: ProviderActivationDeps) => {
    await pending.promise
    await ports.updateProvider(fixture.id, {
      lastModelSyncStatus: 'ok', enabledModels: models,
      credentialGroups: fixture.credentialGroups?.map(group => ({ ...group, lastModelSyncStatus: 'ok', availableModels: ['fetched-model'] })),
    })
    return { synced: true }
  })
  try {
    const screen = await render(<ProviderModelBrowseScope><Panel /></ProviderModelBrowseScope>)
    const search = () => screen.getByLabelText('providerSettings.searchModels')
    if (action !== 'new search') await fireEvent.changeText(search(), 'model-5')
    await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
    await waitFor(() => expect(mockSync).toHaveBeenCalledTimes(1))
    if (action === 'retyped search') await fireEvent.changeText(search(), 'model-4')
    if (action !== 'unchanged') await fireEvent.changeText(search(), 'model-5')
    expect(search()).toHaveProp('value', 'model-5')
    await act(async () => { pending.resolve(); await pending.promise })
    expect(screen.getByTestId('provider-model-review-heading')).toBeTruthy()
    expect(search()).toHaveProp('value', action === 'unchanged' ? '' : 'model-5')
    expect(screen.getByTestId('provider-select-model-saved-model-5')).toBeChecked()
    if (action !== 'unchanged') {
      expect(screen.getAllByRole('checkbox')).toHaveLength(1)
      await fireEvent.press(screen.getByLabelText('common.clearSearch'))
    }
    expect(screen.getByTestId('provider-select-model-fetched-model')).not.toBeChecked()
  } finally {
    pending.resolve()
    platform.restore()
  }
})

it('aborts the owned discovery when the detail unmounts without reporting success', async () => {
  let signal!: AbortSignal
  mockSync.mockImplementationOnce((_provider, _ports, options) => new Promise((_resolve, reject) => {
    signal = options.signal
    signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })), { once: true })
  }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(mockSync).toHaveBeenCalledTimes(1))
  await screen.unmount()
  expect(signal.aborted).toBe(true)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.fetchAndTestDone' }))
})

it('filters configured models locally and provides an accessible clear action', async () => {
  const models = Array.from({ length: 6 }, (_, index) => `saved-model-${index}`)
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models }] })
  const screen = await render(<Panel />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'model-5')
  expect(screen.getByTestId('provider-use-model-saved-model-5')).toBeTruthy()
  expect(screen.queryByTestId('provider-use-model-saved-model-0')).toBeNull()
  await fireEvent.press(screen.getByLabelText('common.clearSearch'))
  expect(screen.getByTestId('provider-use-model-saved-model-0')).toBeTruthy()
  expect(mockSync).not.toHaveBeenCalled()
})

it('browses a gateway catalog in bounded pages and finds a supplier beyond the initial sample', async () => {
  const models = Array.from({ length: 213 }, (_, index) => `${index === 212 ? 'workbuddy-ai' : 'source-a'}/model-${index}`)
  const modelConfigs = models.map((id, index) => ({
    ...getModelConfig(id, fixture.type), name: `Model ${index}`,
    upstreamProvider: index === 212 ? { id: 'workbuddy-ai', name: 'WorkBuddy AI' } : { id: 'source-a', name: 'Source A' },
  }))
  useSettingsStore.setState({ providers: [{ ...fixture, models, manualModels: models, modelConfigs }] })
  const screen = await render(<Panel />)
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(24)
  expect(screen.queryByTestId('provider-use-model-workbuddy-ai/model-212')).toBeNull()
  await fireEvent.press(screen.getByLabelText('providerSettings.nextModelPage'))
  expect(screen.getByTestId('provider-use-model-source-a/model-24')).toBeTruthy()
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(24)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'workbuddy')
  expect(screen.getByText('WorkBuddy AI / Model 212')).toBeTruthy()
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(1)
  await fireEvent.press(screen.getByLabelText('common.clearSearch'))
  await fireEvent.press(screen.getByTestId('provider-model-source-filter'))
  await fireEvent.press(screen.getByLabelText('WorkBuddy AI'))
  expect(screen.getByTestId('provider-use-model-workbuddy-ai/model-212')).toBeTruthy()
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(1)
  expect(mockSync).not.toHaveBeenCalled()
})

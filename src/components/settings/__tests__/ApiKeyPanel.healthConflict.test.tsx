import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { ApiKeyPanel } from '@/components/settings/ApiKeyPanel'
import { chooseCredentialForModel } from '@/modules/providers'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import { providerCredentialStorage } from '@/bootstrap/secureCredentialStorage'
import { getProviderSelectableModels } from '@/utils/providerModels'

const mockToast = jest.fn()
const mockUpdate = jest.fn()
const mockFlushProviders = jest.fn<Promise<void>, []>(async () => undefined)
jest.mock('expo-clipboard', () => ({ hasStringAsync: async () => false, getStringAsync: async () => '' }))
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View,
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/providers/ProviderLocalUsage', () => ({ ProviderLocalUsage: () => null }))
jest.mock('@/components/ui/isle', () => ({ ...jest.requireActual('@/components/ui/isle'),
  useIsleDialog: () => ({ toast: mockToast, notice: mockToast, confirm: async () => false }),
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({ syncAndTestProvider: () => { throw Error('Unexpected model request') } }))
jest.mock('@/components/providers/useProviderActivationJob', () => ({ useProviderActivationJob: () => ({ isActivationRunning: false }) }))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({
  flushPersistedSettings: async () => undefined, savePersistedProviderMetadata: async () => undefined,
}))

const initialState = useSettingsStore.getState()
const fixture = (): AIProvider => ({
  id: 'fixture', name: 'Fixture connection', type: 'openai-compatible', presetId: 'custom-endpoint',
  apiKey: '', baseUrl: 'https://example.invalid/v1', enabled: false,
  models: ['fixture-model'], manualModels: ['fixture-model'],
})
function Panel({ initialView = 'connection' as 'models' | 'connection' }) {
  const provider = useSettingsStore(state => state.providers[0])
  return <ApiKeyPanel provider={provider} expanded hideHeader initialView={initialView} />
}
beforeEach(() => {
  jest.clearAllMocks()
  useSettingsStore.setState({ ...initialState,
    settings: { ...initialState.settings, defaultProvider: null, lastPreferredModel: undefined },
    updateProvider: mockUpdate, flushProviderPersistence: mockFlushProviders,
    hydrateProviderKey: async () => {
      const provider = useSettingsStore.getState().providers[0]
      return { ...provider, credentialGroups: provider.credentialGroups?.map(group => ({ ...group, apiKey: 'synthetic-' + group.id })) }
    },
  })
})
afterEach(() => useSettingsStore.setState(initialState, true))

// Exercise the actual store with isolated in-memory persistence and credentials.
const mockHealthGate = jest.fn(async (_ids: readonly string[], mutate: () => Promise<unknown>) => mutate())
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: (...args: Parameters<typeof mockHealthGate>) => mockHealthGate(...args),
  providerModelAvailabilityRuntime: { withProviderMutation: async (_id: string, mutate: () => Promise<unknown>) => mutate() },
}))
jest.mock('@/bootstrap/secureCredentialStorage', () => {
  const values = new Map<string, string>()
  const secureKeyValueStorage = {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value) },
    removeItem: async (key: string) => { values.delete(key) },
  }
  return { secureKeyValueStorage, providerCredentialStorage: jest.requireActual('@/modules/providers').createProviderCredentialStorage(secureKeyValueStorage),
    subscribeProviderCredentialChanges: () => () => undefined }
})

beforeEach(() => {
  mockHealthGate.mockReset().mockImplementation(async (_ids, mutate) => mutate())
  mockUpdate.mockImplementation(initialState.updateProvider)
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialSelection: { strategy: 'balanced', preferredGroupId: 'key-a' },
    credentialGroups: [
      { id: 'key-a', label: 'Key A', enabled: true, apiKey: '', lastUsedAt: 10, lastFailureAt: 11, failureCount: 2 },
      { id: 'key-b', label: 'Key B', enabled: true, apiKey: '', lastUsedAt: 20, lastFailureAt: 21, failureCount: 3 },
    ],
  }] })
})

it.each(['name', 'group label', 'disable key', 'preferred key'] as const)('saves %s after reply telemetry and retains current health', async edit => {
  const screen = await render(<Panel initialView="connection" />)
  if (edit === 'name') await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Saved name')
  if (edit === 'group label') await fireEvent.changeText(screen.getByDisplayValue('Key A'), 'Saved key label')
  if (edit === 'disable key') await fireEvent.press(within(screen.getByTestId('provider-credential-key-a')).getByRole('button', { name: /^apiKeyPanel\.disableCredential · / }))
  if (edit === 'preferred key') await fireEvent.press(screen.getByTestId('provider-credential-preferred-key-b'))
  await act(async () => {
    await initialState.updateProviderCredentialGroupHealth('fixture', 'key-a', true)
    await initialState.updateProviderCredentialGroupHealth('fixture', 'key-b', false)
  })
  const latest = useSettingsStore.getState().providers[0].credentialGroups!.map(group => ({ ...group }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalled())
  const saved = useSettingsStore.getState().providers[0]
  for (const group of saved.credentialGroups!) {
    const current = latest.find(item => item.id === group.id)!
    expect(group).toMatchObject({ lastUsedAt: current.lastUsedAt, lastFailureAt: current.lastFailureAt, failureCount: current.failureCount })
  }
  if (edit === 'name') expect(saved.name).toBe('Saved name')
  if (edit === 'group label') expect(saved.credentialGroups![0].label).toBe('Saved key label')
  if (edit === 'disable key') expect(saved.credentialGroups![0].enabled).toBe(false)
  if (edit === 'preferred key') expect(saved.credentialSelection!.preferredGroupId).toBe('key-b')
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  await screen.unmount()
})

it.each(['delete', 'disable', 'prefer'] as const)('preserves a batched %s when deleting another key before the next render', async action => {
  const id = `fixture-batched-${action}`
  const keys = ['key-a', 'key-b', 'key-c']
  const original = {
    ...fixture(), id, credentialSelection: { strategy: 'balanced' as const, preferredGroupId: 'key-a' },
    credentialGroups: keys.map((key, index) => ({ id: key, enabled: true, label: `Key ${index + 1}`, apiKey: '' })),
  }
  useSettingsStore.setState({ providers: [original], hydrateProviderKey: initialState.hydrateProviderKey })
  for (const key of keys) await providerCredentialStorage.setCredentialGroupCredential(id, key, `synthetic-${key}`)
  const screen = await render(<Panel />)
  const row = (key: string) => within(screen.getByTestId(`provider-credential-${key}`))
  const secondAction = {
    delete: /^common\.delete · /,
    disable: /^apiKeyPanel\.disableCredential · /,
    prefer: /^apiKeyPanel\.preferCredential · /,
  }[action]
  const clickB = row('key-b').getByRole('button', { name: secondAction }).props.onClick
  const deleteA = row('key-a').getByRole('button', { name: /^common\.delete · / }).props.onClick
  await act(() => {
    clickB({ nativeEvent: {} })
    deleteA({ nativeEvent: {} })
  })

  const selected = (key: string) => screen.getByTestId(`provider-credential-preferred-${key}`).props.accessibilityState.selected
  expect(screen.queryByTestId('provider-credential-key-a')).toBeNull()
  if (action === 'delete') expect(screen.queryByTestId('provider-credential-key-b')).toBeNull()
  if (action === 'disable') expect(row('key-b').getByRole('button', { name: /^apiKeyPanel\.enableCredential · / })).toBeEnabled()
  if (action === 'prefer') expect(selected('key-b')).toBe(true)
  expect(useSettingsStore.getState().providers[0]).toBe(original)
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(await providerCredentialStorage.getCredentialGroupCredential(id, 'key-a')).toBe('synthetic-key-a')

  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  const saved = useSettingsStore.getState().providers[0]
  expect(saved.credentialGroups?.map(({ id, enabled }) => [id, enabled])).toEqual(action === 'delete'
    ? [['key-c', true]] : [['key-b', action !== 'disable'], ['key-c', true]])
  expect(saved.credentialSelection?.preferredGroupId).toBe(action === 'prefer' ? 'key-b' : undefined)
  expect(await providerCredentialStorage.getCredentialGroupCredential(id, 'key-a')).toBeNull()
  expect(await providerCredentialStorage.getCredentialGroupCredential(id, 'key-b')).toBe(action === 'delete' ? null : 'synthetic-key-b')
  expect(await providerCredentialStorage.getCredentialGroupCredential(id, 'key-c')).toBe('synthetic-key-c')
  await screen.unmount()
})

it.each([{ catalog: [] }, { catalog: ['catalog-only-model'] }])('preserves the confirmed primary catalog $catalog when saving after a failed refresh', async ({ catalog }) => {
  const id = 'fixture-legacy-catalog-edit'
  await providerCredentialStorage.setProviderCredential(id, 'synthetic-legacy-primary')
  useSettingsStore.setState({ hydrateProviderKey: initialState.hydrateProviderKey, providers: [{ ...fixture(), id,
    models: catalog, modelCatalogKnown: true, lastModelSyncStatus: 'bad',
  }] })
  const screen = await render(<Panel />)
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Updated connection name')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))

  const saved = (await useSettingsStore.getState().hydrateProviderKey(id))!
  expect(saved).toMatchObject({ name: 'Updated connection name', models: catalog, modelCatalogKnown: true,
    lastModelSyncStatus: 'bad', manualModels: ['fixture-model'],
    credentialGroups: [{ source: { kind: 'primary' }, availableModels: catalog }],
  })
  expect(getProviderSelectableModels(saved)).toEqual([...catalog, 'fixture-model'])
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' }))
})

it.each(['label', 'preference', 'name'] as const)('keeps a real concurrent %s edit and preserves the unsaved local draft', async field => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Local draft')
  await act(async () => useSettingsStore.setState(state => ({ providers: state.providers.map(provider => ({ ...provider,
    ...(field === 'name' ? { name: 'External name' } : field === 'preference'
      ? { credentialSelection: { strategy: 'balanced' as const, preferredGroupId: 'key-b' } }
      : { credentialGroups: provider.credentialGroups!.map(group => ({ ...group, label: 'External label' })) }),
  })) })))
  const latest = useSettingsStore.getState().providers[0]
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0]).toEqual(latest)
  expect(screen.getByDisplayValue('Local draft')).toBeTruthy()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  await screen.unmount()
})

it.each(['name', 'preference'] as const)('retains the draft after a concurrent %s edit while persistence is pending', async field => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  mockFlushProviders.mockReturnValueOnce(pending)
  const screen = await render(<Panel />)
  try {
    await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Local draft')
    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    await act(async () => {
      const current = useSettingsStore.getState().providers[0]
      await initialState.updateProvider(current.id, field === 'name' ? { name: 'External name' }
        : { credentialSelection: { strategy: 'balanced', preferredGroupId: 'key-b' } }, { expectedProvider: current })
    })
    const latest = useSettingsStore.getState().providers[0]
    await act(async () => { finish(); await pending })

    expect(useSettingsStore.getState().providers[0]).toEqual(latest)
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' }))
    expect(screen.queryByDisplayValue('Local draft')).toBeTruthy()
    expect(screen.getByTestId('provider-credential-preferred-key-a').props.accessibilityState.selected).toBe(true)

    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(useSettingsStore.getState().providers[0]).toEqual(latest)
  } finally {
    finish()
    await screen.unmount()
  }
})

it('keeps model text entered while persistence is pending', async () => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  mockFlushProviders.mockReturnValueOnce(pending)
  const screen = await render(<Panel initialView="models" />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
    await fireEvent.changeText(screen.getByLabelText('apiKeyPanel.customModels'), 'fixture-model\nsaved-model')
    await fireEvent.press(within(screen.getByTestId('provider-model-workspace')).getByRole('button', { name: 'common.save' }))
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    await fireEvent.changeText(screen.getByLabelText('apiKeyPanel.customModels'), 'fixture-model\nsaved-model\nlater-model')
    await act(async () => { finish(); await pending })

    expect(useSettingsStore.getState().providers[0].manualModels).toEqual(['fixture-model', 'saved-model'])
    expect(screen.queryByLabelText('apiKeyPanel.customModels')?.props.value).toBe('fixture-model\nsaved-model\nlater-model')
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' }))

    await fireEvent.press(within(screen.getByTestId('provider-model-workspace')).getByRole('button', { name: 'common.save' }))
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' })))
    expect(useSettingsStore.getState().providers[0].manualModels).toEqual(['fixture-model', 'saved-model', 'later-model'])
  } finally {
    finish()
    await screen.unmount()
  }
})

it('accepts newer credential health while persistence is pending', async () => {
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  mockFlushProviders.mockReturnValueOnce(pending)
  const screen = await render(<Panel />)
  try {
    await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Saved name')
    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    await act(async () => { await initialState.updateProviderCredentialGroupHealth('fixture', 'key-a', false) })
    const latest = useSettingsStore.getState().providers[0].credentialGroups![0]
    await act(async () => { finish(); await pending })

    expect(useSettingsStore.getState().providers[0].credentialGroups![0]).toEqual(latest)
    expect(useSettingsStore.getState().providers[0].name).toBe('Saved name')
    expect(screen.getByTestId('provider-detail-tabs-models')).toBeSelected()
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved' }))
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  } finally {
    finish()
    await screen.unmount()
  }
})

it('rebases a reverted local edit to the saved key state before restoring the preferred key', async () => {
  const id = 'fixture-key-rebase'
  const provider = useSettingsStore.getState().providers[0]
  useSettingsStore.setState({ hydrateProviderKey: initialState.hydrateProviderKey, providers: [{ ...provider, id,
    enabled: true, models: ['shared', 'preferred-only'], manualModels: [], enabledModels: ['shared', 'preferred-only'],
    credentialGroups: provider.credentialGroups!.map(group => ({ ...group, modelCatalogKnown: true,
      availableModels: group.id === 'key-a' ? ['shared', 'preferred-only'] : ['shared'],
    })),
  }] })
  await providerCredentialStorage.setCredentialGroupCredential(id, 'key-a', 'synthetic-rebase-a')
  await providerCredentialStorage.setCredentialGroupCredential(id, 'key-b', 'synthetic-rebase-b')
  const screen = await render(<Panel />)
  const keyA = () => within(screen.getByTestId('provider-credential-key-a'))
  const route = async () => {
    const current = (await useSettingsStore.getState().hydrateProviderKey(id))!
    return { shared: chooseCredentialForModel(current, 'shared').source,
      exclusive: chooseCredentialForModel(current, 'preferred-only').source, models: getProviderSelectableModels(current) }
  }
  const preferred = { kind: 'group', groupId: 'key-a' }
  expect(await route()).toEqual({ shared: preferred, exclusive: preferred, models: ['shared', 'preferred-only'] })

  await fireEvent.changeText(keyA().getByDisplayValue('Key A'), 'Draft label')
  await act(async () => {
    const current = useSettingsStore.getState().providers[0]
    await initialState.updateProvider(id, { credentialGroups: current.credentialGroups!.map(group => group.id === 'key-a'
      ? { ...group, enabled: false } : group) }, { expectedProvider: current })
  })
  expect(await route()).toEqual({ shared: { kind: 'group', groupId: 'key-b' }, exclusive: { kind: 'none' }, models: ['shared'] })
  await fireEvent.changeText(keyA().getByDisplayValue('Draft label'), 'Key A')

  await fireEvent.press(keyA().getByRole('button', { name: /^apiKeyPanel\.enableCredential · / }))
  expect(screen.getByTestId('provider-credential-preferred-key-a').props.accessibilityState.selected).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(await route()).toEqual({ shared: preferred, exclusive: preferred, models: ['shared', 'preferred-only'] })
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  await screen.unmount()
})

it('rebases health after Save waits in the actual store admission queue', async () => {
  let finish!: () => void
  mockHealthGate.mockImplementationOnce(async (_ids, mutate) => { await new Promise<void>(resolve => { finish = resolve }); return mutate() })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByDisplayValue('Key A'), 'Queued label')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(finish).toBeDefined())
  await act(async () => { await initialState.updateProviderCredentialGroupHealth('fixture', 'key-a', false) })
  const latest = useSettingsStore.getState().providers[0].credentialGroups![0]
  await act(async () => finish())
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalled())
  expect(useSettingsStore.getState().providers[0].credentialGroups![0]).toMatchObject({
    label: 'Queued label', lastUsedAt: latest.lastUsedAt, lastFailureAt: latest.lastFailureAt, failureCount: latest.failureCount,
  })
  await screen.unmount()
})

it.each([false, true])('preserves matching credential health and resets replacement health (replace: %s)', async replace => {
  const original = useSettingsStore.getState().providers[0]
  await providerCredentialStorage.setCredentialGroupCredential(original.id, 'key-a', 'original-fixture-key')
  const groups = original.credentialGroups!.map(group => group.id === 'key-a'
    ? { ...group, apiKey: replace ? 'replacement-fixture-key' : 'original-fixture-key' } : group)
  let finish!: () => void
  mockHealthGate.mockImplementationOnce(async (_ids, mutate) => {
    await new Promise<void>(resolve => { finish = resolve })
    return mutate()
  })
  const pending = initialState.updateProvider(original.id, { credentialGroups: groups }, {
    expectedProvider: original, preserveCredentialHealth: true,
  })
  await waitFor(() => expect(finish).toBeDefined())
  await initialState.updateProviderCredentialGroupHealth(original.id, 'key-a', false)
  const latest = useSettingsStore.getState().providers[0].credentialGroups![0]
  finish()
  await pending
  const saved = useSettingsStore.getState().providers[0].credentialGroups![0]
  expect(saved.lastUsedAt).toBe(replace ? undefined : latest.lastUsedAt)
  expect(saved.lastFailureAt).toBe(replace ? undefined : latest.lastFailureAt)
  expect(saved.failureCount).toBe(replace ? 0 : latest.failureCount)
  const stored = await providerCredentialStorage.getProviderCredentials(original.id, ['key-a'])
  expect(stored.credentialGroups[0].credential).toBe(replace ? 'replacement-fixture-key' : 'original-fixture-key')
})

import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { Platform, View, type GestureResponderEvent, type ViewProps } from 'react-native'
import { useLayoutEffect, useState, type Ref } from 'react'
import { ApiKeyPanel } from '../ApiKeyPanel'
import { ProviderModelBrowseScope } from '@/components/providers/ProviderModelBrowseScope'
import { useSettingsStore } from '@/store/settingsStore'
import { useChatStore } from '@/store/chatStore'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { DEFAULT_PROVIDER_PRESET_ID } from '@/modules/providers'
import { getProviderPreset, maskSecret } from '@/bootstrap/providerRegistry'
import { EMPTY_APP_TOAST_QUEUE, enqueueAppToast, type AppFeedbackOptions } from '@/components/ui/appFeedbackState'
import { SettingsEditBoundary } from '../SettingsEditBoundary'
import { IslePressable, IsleToggle } from '@/components/ui/isle'

const mockToast = jest.fn()
const mockSync = jest.fn()
const mockProbe = jest.fn()
const mockActivate = jest.fn()
const mockFlushSettings = jest.fn()
const mockConfirm = jest.fn()
const mockRemove = jest.fn()
const mockClipboardHasText = jest.fn()
const mockClipboardText = jest.fn()
const mockRouteDispatch = jest.fn()
let mockRouteLeave: (event: { data: { action: unknown } }) => void
let mockEditorPresses: Record<string, (event: GestureResponderEvent) => void> = {}
const mockEditorPressEvent = {} as GestureResponderEvent
let mockSettingsScreenFocused = true
jest.mock('expo-clipboard', () => ({
  hasStringAsync: () => mockClipboardHasText(),
  getStringAsync: () => mockClipboardText(),
}))
jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: mockRouteDispatch }),
  useFocusEffect: (effect: () => void | (() => void)) => {
    const { useEffect } = require('react') as typeof import('react')
    const focused = mockSettingsScreenFocused
    useEffect(() => focused ? effect() : undefined, [effect, focused])
  },
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (_blocked: boolean, callback: typeof mockRouteLeave) => { mockRouteLeave = callback } }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { name?: string; count?: number; index?: number; origin?: string }) => key === 'apiKeyPanel.providerSaved' ? `${key}:${values?.name}` : key === 'settingsSubsystem.modelCount' ? `${key}:${values?.count}` : key === 'providerSettings.credentialPosition' ? `${key}:${values?.index}` : values?.origin ? `${key}:${values.origin}` : key }) }))
let mockWorkspaceHost: { querySelector: (selector: string) => object | null } | null = null
jest.mock('moti', () => {
  const { useImperativeHandle } = require('react') as typeof import('react')
  const NativeView = require('react-native').View as typeof View
  return {
    MotiView: ({ ref, ...props }: ViewProps & { ref?: Ref<View> }) => {
      useImperativeHandle(ref, () => mockWorkspaceHost as unknown as View, [])
      return <NativeView {...props} />
    },
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  }
})
jest.mock('@/components/ui/AppIcon', () => ({
  AppIcon: () => null,
  appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 },
}))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/providers/ProviderLocalUsage', () => ({ ProviderLocalUsage: () => null }))
jest.mock('@/components/ui/isle', () => {
  const actual = jest.requireActual<typeof import('@/components/ui/isle')>('@/components/ui/isle')
  const ActualButton = actual.IsleButton
  const ActualPressable = actual.IslePressable
  return { ...actual, useIsleDialog: () => ({ toast: mockToast, notice: mockToast, confirm: mockConfirm }),
    IslePressable: (props: React.ComponentProps<typeof ActualPressable>) => {
      const label = props.accessibilityLabel
      if (label && ['common.delete', 'apiKeyPanel.detectInterface', 'apiKeyPanel.applyDetection'].includes(label) && props.onPress) mockEditorPresses[label] = props.onPress
      if (props.testID && ['provider-credential-preferred-key-b', 'provider-protocol-openai-compatible'].includes(props.testID) && props.onPress) mockEditorPresses[props.testID] = props.onPress
      return <ActualPressable {...props} />
    },
    IsleButton: (props: React.ComponentProps<typeof ActualButton>) => {
      if ((props.label === 'settingsWorkspace.reset' || props.label === 'settingsWorkspace.reload' || props.label === 'settingsSubsystem.saveChoose' || props.label === 'common.save') && props.onPress) mockEditorPresses[props.label] = props.onPress
      return <ActualButton {...props} />
    },
  }
})
jest.mock('@/bootstrap/providerRegistry', () => ({
  ...jest.requireActual('@/bootstrap/providerRegistry'),
  probeProviderPreset: (...args: unknown[]) => mockProbe(...args),
}))
jest.mock('@/bootstrap/providerActivationRuntime', () => ({ syncAndTestProvider: (...args: unknown[]) => mockSync(...args) }))
jest.mock('@/components/providers/useProviderActivationJob', () => ({
  useProviderActivationJob: () => ({ activateProviders: mockActivate, isActivationRunning: false }),
}))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({ flushPersistedSettings: () => mockFlushSettings() }))

const initialState = useSettingsStore.getState()
const mockFlushProviders = jest.fn()
const mockUpdateSettings = jest.fn()
const mockHydrate = jest.fn()
const mockUpdate = jest.fn()
const onUse = jest.fn()
let order: string[]
let allowedProbes = 0
let allowedSyncs = 0
const fixture = (): AIProvider => ({
  id: 'fixture', name: 'Fixture connection', type: getProviderPreset(DEFAULT_PROVIDER_PRESET_ID).type,
  apiKey: '', baseUrl: 'https://example.test/v1', enabled: false,
  models: ['fixture-model'], manualModels: ['fixture-model'], lastTestStatus: 'bad', lastTestCode: 'network_error',
  credentialGroups: [{ id: 'key-a', label: 'Key A', enabled: true, apiKey: '' }],
})

function Panel({ initialView = 'models' as 'models' | 'connection' }) {
  const provider = useSettingsStore(state => state.providers[0])
  return <ApiKeyPanel provider={provider} expanded hideHeader initialView={initialView} onUse={onUse} sortControl={<View testID="provider-order-control" />} />
}

function BrowseSession({ providerId = 'fixture', open = true }: { providerId?: string; open?: boolean }) {
  const provider = useSettingsStore(state => state.providers.find(item => item.id === providerId)!)
  return <ProviderModelBrowseScope>{open ? <ApiKeyPanel provider={provider} expanded hideHeader /> : null}</ProviderModelBrowseScope>
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSettingsScreenFocused = true
  mockEditorPresses = {}
  mockToast.mockReset()
  mockConfirm.mockReset().mockResolvedValue(false)
  mockRemove.mockReset().mockResolvedValue(undefined)
  mockProbe.mockReset().mockResolvedValue({ presetId: DEFAULT_PROVIDER_PRESET_ID, confidence: 'low', reason: 'local fixture', ok: false })
  order = []
  allowedProbes = 0
  allowedSyncs = 0
  mockUpdate.mockImplementation(async (id: string, patch: Partial<AIProvider>) => {
    order.push('provider')
    useSettingsStore.setState(state => ({ providers: state.providers.map(item => item.id === id ? { ...item, ...patch } : item) }))
  })
  mockHydrate.mockImplementation(async () => {
    order.push('hydrate')
    const current = useSettingsStore.getState().providers[0]
    return { ...current, apiKey: 'fixture-only-credential',
      credentialGroups: current.credentialGroups?.map(group => ({ ...group, apiKey: group.apiKey || 'fixture-only-' + group.id })) }
  })
  mockFlushProviders.mockImplementation(async () => { order.push('providers-durable') })
  mockUpdateSettings.mockImplementation(async (patch: Partial<Settings>) => {
    order.push('settings')
    useSettingsStore.setState(state => ({ settings: { ...state.settings, ...patch } }))
  })
  mockFlushSettings.mockResolvedValue(undefined)
  useSettingsStore.setState({
    ...initialState, providers: [fixture()],
    settings: { ...initialState.settings, defaultProvider: null, lastPreferredModel: undefined },
    updateProvider: mockUpdate, hydrateProviderKey: mockHydrate,
    removeProvider: mockRemove,
    flushProviderPersistence: mockFlushProviders,
    updateSettings: mockUpdateSettings,
  })
})
afterEach(() => {
  expect(mockSync).toHaveBeenCalledTimes(allowedSyncs)
  expect(mockProbe).toHaveBeenCalledTimes(allowedProbes)
  expect(mockActivate).not.toHaveBeenCalled()
  useSettingsStore.setState(initialState, true)
})

it('saves key preference and selection strategy only on Save and retains them after a failed durable write', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: [
    ...fixture().credentialGroups!, { id: 'key-b', label: 'Key B', enabled: true, apiKey: '' },
  ] }] })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByTestId('provider-credential-preferred-key-b'))
  await fireEvent.press(screen.getByTestId('provider-credential-strategy-least-recently-used'))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-credential-preferred-key-b').props.accessibilityState.selected).toBe(true)
  mockFlushProviders.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' })))
  expect(screen.getByTestId('provider-credential-strategy-least-recently-used').props.accessibilityState.checked).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull())
  expect(useSettingsStore.getState().providers[0].credentialSelection).toEqual({ strategy: 'least-recently-used', preferredGroupId: 'key-b' })
  expect(mockUpdateSettings).not.toHaveBeenCalled()
})

it.each(['save', 'enable', 'disable', 'use-model'] as const)('replaces a configuration failure with the durable %s result after retry', async operation => {
  let feedback = EMPTY_APP_TOAST_QUEUE
  let sequence = 0
  mockToast.mockImplementation((options: AppFeedbackOptions) => {
    feedback = enqueueAppToast(feedback, { ...options, id: ++sequence, occurrences: 1 })
  })
  useSettingsStore.setState({ providers: [{ ...fixture(), enabled: operation === 'disable' }] })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByTestId('provider-connection-name'), 'Retried fixture')
  mockFlushProviders.mockRejectedValueOnce(new Error('synthetic persistence failure'))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(feedback.active?.title).toBe('settingsWorkspace.saveFailed'))

  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  let feedbackDuringPersistence: string | undefined
  let usesBeforePersistence = 0
  try {
    if (operation === 'use-model') {
      await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
      await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
    } else if (operation === 'save') {
      await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    } else {
      await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
    }
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(2))
    feedbackDuringPersistence = feedback.active?.title
    usesBeforePersistence = onUse.mock.calls.length
  } finally {
    await act(() => durable())
  }
  expect(feedbackDuringPersistence).toBe('settingsWorkspace.saveFailed')
  expect(usesBeforePersistence).toBe(0)

  const title = operation === 'save' ? 'apiKeyPanel.providerSaved:Retried fixture'
    : operation === 'enable' ? 'providerSettings.configurationSaved'
      : operation === 'disable' ? 'apiKeyPanel.providerDisabled' : 'providerSettings.modelSelected'
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title })))
  expect(feedback.active?.title).toBe(title)
  expect(feedback.pending).toHaveLength(0)
  expect(useSettingsStore.getState().providers[0].name).toBe('Retried fixture')
  expect(useSettingsStore.getState().providers[0].enabled).toBe(operation === 'enable' || operation === 'use-model')
})

it('keeps the tab opened with the keyboard while a connection save finishes', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  let finishSave!: () => void
  const saving = new Promise<void>(resolve => { finishSave = resolve })
  mockFlushProviders.mockReturnValueOnce(saving)
  try {
    const screen = await render(<Panel initialView="connection" />)
    const advanced = () => screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' })
    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    await fireEvent(screen.getByTestId('provider-detail-tabs'), 'keyDown', {
      key: 'End', preventDefault: jest.fn(), currentTarget: { querySelectorAll: () => [] },
    })
    expect(advanced()).toBeSelected()

    await act(async () => { finishSave(); await saving })
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('apiKeyPanel.providerSaved') }))
    expect(advanced()).toBeSelected()
  } finally {
    finishSave()
    platform.restore()
  }
})

it.each([
  { action: 'apiKeyPanel.fetchModelsAndTest', destination: 'heading', input: 'keyboard', waiting: 'discovery' },
  { action: 'apiKeyPanel.selectModels', destination: 'heading', input: 'keyboard', waiting: undefined },
  { action: 'common.save', destination: 'action', input: 'keyboard', waiting: 'save' },
  { action: 'common.cancel', destination: 'action', input: 'keyboard', waiting: undefined },
  { action: 'apiKeyPanel.fetchModelsAndTest', destination: 'outside', input: 'keyboard', waiting: 'discovery' },
  { action: 'common.save', destination: 'outside', input: 'keyboard', waiting: 'save' },
  { action: 'apiKeyPanel.selectModels', destination: 'body', input: 'pointer', waiting: undefined },
  { action: 'common.cancel', destination: 'body', input: 'pointer', waiting: undefined },
] as const)('hands off Web model review focus: $action to $destination ($input)', async ({ action, destination, input, waiting }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, outside = {}
  const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
  const trigger = { ownerDocument }
  function target() {
    const element = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = element }) }
    return element
  }
  const heading = target(), select = target()
  useSettingsStore.setState({ providers: [{ ...fixture(), lastTestStatus: 'idle' }] })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  if (waiting === 'discovery') {
    allowedSyncs = 1
    mockSync.mockImplementationOnce(async () => { await pending; return { synced: true } })
  }
  const exiting = action === 'common.save' || action === 'common.cancel'
  try {
    if (waiting === 'save') mockFlushProviders.mockReturnValueOnce(pending)
    mockWorkspaceHost = {
      querySelector: (selector: string) => {
        if (selector === '[data-testid="provider-model-review-heading"]') return heading
        if (selector === '[data-testid="provider-model-select-action"]') return select
        return null
      },
    }
    const panel = await render(<Panel />)
    if (exiting) await fireEvent.press(panel.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
    ownerDocument.activeElement = trigger
    await fireEvent(panel.getByRole('button', { name: action }), 'press', input === 'keyboard'
      ? { type: 'keyup', target: trigger, currentTarget: ownerDocument, key: 'Enter' }
      : { target: trigger, currentTarget: trigger, nativeEvent: { type: 'click', detail: 1, pointerType: 'mouse' } })
    if (waiting) {
      await waitFor(() => expect(waiting === 'save' ? mockFlushProviders : mockSync).toHaveBeenCalledTimes(1))
      ownerDocument.activeElement = destination === 'outside' ? outside : body
      if (destination === 'outside') ownerDocument.dispatchEvent(new Event('focusin'))
      await act(async () => { finish(); await pending })
    } else if (ownerDocument.activeElement === trigger) ownerDocument.activeElement = body
    expect(Boolean(panel.queryByRole('checkbox'))).toBe(!exiting)
    expect(ownerDocument.activeElement).toBe({ heading, action: select, outside, body }[destination])
    if (destination === 'heading') expect(panel.getByTestId('provider-model-review-heading')).toHaveProp('tabIndex', -1)
    if (destination === 'action') expect(panel.getByTestId('provider-model-select-action')).toHaveProp('accessibilityLabel', 'apiKeyPanel.selectModels')
  } finally {
    finish()
    mockWorkspaceHost = null
    platform.restore()
  }
})

it('makes connection identity fields read-only until a connection save settles', async () => {
  let finishSave!: () => void
  const saving = new Promise<void>(resolve => { finishSave = resolve })
  mockFlushProviders.mockReturnValueOnce(saving)
  const screen = await render(<Panel initialView="connection" />)
  const name = () => screen.getByLabelText('providerSettings.name')
  const address = () => screen.getByLabelText('providerSettings.baseUrl')
  const nextName = 'Renamed connection'
  const nextAddress = 'https://example.test/relay/v1'
  await fireEvent.changeText(name(), nextName)
  await fireEvent.changeText(address(), nextAddress)
  const editName = name().props.onChangeText
  const editAddress = address().props.onChangeText

  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    await act(async () => {
      editName('Queued name edit')
      editAddress('https://queued.invalid/v1')
    })
    expect(name()).toHaveProp('value', nextName)
    expect(address()).toHaveProp('value', nextAddress)
    expect(name()).toHaveProp('editable', false)
    expect(address()).toHaveProp('editable', false)
  } finally {
    await act(async () => { finishSave(); await saving })
  }
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(name()).not.toHaveProp('editable', false)
  expect(address()).not.toHaveProp('editable', false)
  await fireEvent.changeText(name(), 'Editable name')
  await fireEvent.changeText(address(), 'https://example.test/next/v1')
  expect(name()).toHaveProp('value', 'Editable name')
  expect(address()).toHaveProp('value', 'https://example.test/next/v1')
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ name: nextName, baseUrl: nextAddress })
})

it('pastes structured keys into an existing connection and remaps preference to a retained duplicate key', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: [
    { id: 'existing', label: 'Existing', enabled: true, apiKey: 'fixture-existing' },
  ] }] })
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockResolvedValue(JSON.stringify({ baseUrl: 'https://example.test/v1', models: ['fixture-model'], enabledModels: [],
    credentialGroups: [
      { id: 'same', label: 'Incoming duplicate', apiKey: 'fixture-existing' },
      { id: 'new', label: 'Imported disabled', apiKey: 'fixture-disabled', enabled: false, availableModels: ['fixture-model'], modelCatalogKnown: true },
    ], credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'same' } }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1))
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ enabledModels: [],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'existing' },
    credentialGroups: [
      { id: 'existing', label: 'Existing', apiKey: 'fixture-existing', enabled: true },
      { label: 'Imported disabled', apiKey: 'fixture-disabled', enabled: false, availableModels: ['fixture-model'], modelCatalogKnown: true },
    ] })
})

it('replaces and clears the preferred key, and drops its reference when the key is deleted', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialSelection: { strategy: 'balanced', preferredGroupId: 'key-a' }, credentialGroups: [
    ...fixture().credentialGroups!, { id: 'key-b', label: 'Key B', enabled: true, apiKey: '' },
  ] }] })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByTestId('provider-credential-preferred-key-b'))
  expect(screen.getByTestId('provider-credential-preferred-key-a').props.accessibilityState.selected).toBe(false)
  await fireEvent.press(screen.getByTestId('provider-credential-preferred-key-b'))
  expect(screen.getByTestId('provider-credential-preferred-key-b').props.accessibilityState.selected).toBe(false)
  await fireEvent.press(screen.getByTestId('provider-credential-preferred-key-a'))
  const { within } = require('@testing-library/react-native')
  await fireEvent.press(within(screen.getByTestId('provider-credential-key-a')).getByRole('button', { name: /^common\.delete · / }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull())
  expect(useSettingsStore.getState().providers[0].credentialSelection).toEqual({ strategy: 'balanced' })
  expect(useSettingsStore.getState().providers[0].credentialGroups?.map(group => group.id)).toEqual(['key-b'])
})

it.each([
  { scenario: 'focused middle row', count: 3, initial: 'remove', expected: 'add', activation: 'click' },
  { scenario: 'focused final row', count: 1, initial: 'remove', expected: 'add', activation: 'click' },
  { scenario: 'another control owns focus', count: 3, initial: 'outside', expected: 'outside', activation: 'click' },
  { scenario: 'document-level keyboard event', count: 1, initial: 'remove', expected: 'add', activation: 'keyup' },
] as const)('preserves Web focus when deleting a draft key: $scenario', async ({ count, initial, expected, activation }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, outside = {}
  const ownerDocument = { body, activeElement: body }
  const remove = { ownerDocument }
  const add = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = add }) }
  const focus = { remove, outside, add }
  mockWorkspaceHost = { querySelector: selector => selector === '[data-testid="provider-add-tokens"]' ? add : null }
  const groups = Array.from({ length: count }, (_, index) => ({ id: `key-${index}`, label: `Key ${index}`, enabled: true, apiKey: '' }))
  const removedId = groups[Math.floor(count / 2)].id
  const removedRow = `provider-credential-${removedId}`
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: groups }] })
  const native = require('react-native') as typeof import('react-native')
  const NativeView = native.View
  function RowHost(props: ViewProps) {
    useLayoutEffect(() => () => {
      if (ownerDocument.activeElement === remove) ownerDocument.activeElement = body
    }, [])
    return <NativeView {...props} />
  }
  const viewMock = jest.spyOn(native, 'View', 'get').mockReturnValue(function CredentialHost(props: ViewProps) {
    return props.testID === removedRow ? <RowHost {...props} /> : <NativeView {...props} />
  } as unknown as typeof View)
  try {
    const screen = await render(<Panel initialView="connection" />)
    const removeButton = within(screen.getByTestId(removedRow)).getByRole('button', { name: /^common\.delete · / })
    ownerDocument.activeElement = focus[initial]
    await fireEvent(removeButton, 'press', activation === 'click'
      ? { target: remove, currentTarget: remove, nativeEvent: { type: 'click', detail: 0 } }
      : { target: remove, currentTarget: ownerDocument, key: 'Enter' })
    expect(screen.queryByTestId(removedRow)).toBeNull()
    expect(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' })).toHaveProp('accessibilityState', expect.objectContaining({ expanded: false }))
    for (const group of groups.filter(group => group.id !== removedId)) expect(screen.getByTestId(`provider-credential-${group.id}`)).toBeOnTheScreen()
    expect(useSettingsStore.getState().providers[0].credentialGroups).toEqual(groups)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockFlushProviders).not.toHaveBeenCalled()
    expect(ownerDocument.activeElement).toBe(focus[expected])
    expect(add.focus).toHaveBeenCalledTimes(expected === 'add' ? 1 : 0)
  } finally {
    mockWorkspaceHost = null
    viewMock.mockRestore()
    platform.restore()
  }
})

it('keeps disabled keys unavailable as a new preference', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: [{ ...fixture().credentialGroups![0], enabled: false }] }] })
  const screen = await render(<Panel initialView="connection" />)
  expect(screen.getByTestId('provider-credential-preferred-key-a')).toBeDisabled()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('saves a renamed connection with tiny overrides for a model no longer listed', async () => {
  const overrides: Partial<AIProvider> = {
    modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: { previous: { temperature: 1e-7, topP: 1.25e-7 } } },
    modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: { previous: { maxTemperature: 2e-7 } } },
  }
  useSettingsStore.setState({ providers: [{ ...fixture(), ...overrides }] })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Renamed fixture')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ name: 'Renamed fixture', ...overrides })
  expect(onUse).not.toHaveBeenCalled()
})

it('configures an exact model without selecting it, preserves search across tabs, and retries a failed parameter save', async () => {
  const models = Array.from({ length: 140 }, (_, i) => `model-${i}`)
  useSettingsStore.setState({ providers: [{ ...fixture(), models, manualModels: models }] })
  function ControlledPanel() {
    const [tab, setTab] = useState<'connection' | 'models' | 'usage' | 'advanced'>('models')
    const provider = useSettingsStore(state => state.providers[0])
    return <ApiKeyPanel provider={provider} expanded hideHeader initialView={tab} onViewChange={setTab} onUse={onUse} />
  }
  const screen = await render(<ControlledPanel />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'model-139')
  await fireEvent.press(screen.getByTestId('provider-configure-model-model-139'))
  expect(onUse).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-parameter-model')).toHaveTextContent('Model 139')
  await fireEvent.changeText(screen.getByTestId('provider-parameter-temperature'), '2.5')
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-parameter-temperature').props.value).toBe('2.5')
  await fireEvent.changeText(screen.getByTestId('provider-parameter-temperature'), '0.72')
  mockFlushProviders.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' })))
  expect(screen.getByTestId('provider-parameter-temperature').props.value).toBe('0.72')
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull())
  expect(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }).props.accessibilityState.selected).toBe(true)
  expect(useSettingsStore.getState().providers[0].modelParameterOverrides?.models['model-139']).toEqual({ temperature: 0.72 })
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  expect(screen.getByLabelText('providerSettings.searchModels').props.value).toBe('model-139')
  expect(onUse).not.toHaveBeenCalled()
})

it('selects locally only after durable writes, retaining previous failure evidence and existing chats', async () => {
  const chats = useChatStore.getState().conversations
  let finish!: () => void
  mockFlushProviders.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const screen = await render(<Panel />)
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(screen.queryByTestId('provider-usage-query-editor-fixture')).toBeNull()
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  expect(onUse).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  await act(async () => { finish() })
  await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1))
  expect(order).toEqual(['hydrate', 'provider', 'settings'])
  expect(useSettingsStore.getState().providers[0].lastTestStatus).toBe('bad')
  expect(useSettingsStore.getState().settings.defaultProvider).toBe('fixture')
  expect(useChatStore.getState().conversations).toBe(chats)
})

it('saves deployment drafts only on Save, rejects invalid values, and resets the selected actual model', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), models: ['actual', 'other'], manualModels: ['actual', 'other'],
    modelAliases: [{ alias: 'Writing', model: 'actual' }],
    modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: { other: { contextWindow: 16000 } } },
  }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-Writing'))
  await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  await fireEvent.changeText(screen.getByTestId('provider-deployment-contextWindow'), '-2')
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-deployment-contextWindow').props.value).toBe('-2')
  await fireEvent.changeText(screen.getByTestId('provider-deployment-contextWindow'), '65536')
  await fireEvent.changeText(screen.getByTestId('provider-deployment-maxOutputTokens'), '2048')
  await fireEvent.press(screen.getByTestId('provider-deployment-supportsTools-true'))
  expect(mockUpdate).not.toHaveBeenCalled()
  mockFlushProviders.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' })))
  expect(screen.getByTestId('provider-deployment-contextWindow').props.value).toBe('65536')
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull())
  expect(useSettingsStore.getState().providers[0].modelDeploymentOverrides?.models).toEqual({
    actual: { contextWindow: 65536, maxOutputTokens: 2048, supportsTools: true }, other: { contextWindow: 16000 },
  })
  await fireEvent.press(screen.getByTestId('provider-deployment-reset'))
  expect(useSettingsStore.getState().providers[0].modelDeploymentOverrides?.models.actual).toBeDefined()
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull())
  expect(useSettingsStore.getState().providers[0].modelDeploymentOverrides?.models).toEqual({ other: { contextWindow: 16000 } })
  expect(onUse).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
})

it.each(['parameter', 'deployment'] as const)('retains a reserved model %s draft and rejects the whole save until it is reset', async kind => {
  const original = { ...fixture(), models: ['__proto__', 'ordinary'], manualModels: ['__proto__', 'ordinary'] }
  useSettingsStore.setState({ providers: [original] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.changeText(screen.getByDisplayValue(original.name), 'Draft with reserved model')
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByTestId('provider-configure-model-__proto__'))
  if (kind === 'deployment') await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  const field = kind === 'parameter' ? 'provider-parameter-temperature' : 'provider-deployment-contextWindow'
  const value = kind === 'parameter' ? '0.5' : '12000'
  await fireEvent.changeText(screen.getByTestId(field), value)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))

  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(screen.getByTestId(field)).toHaveProp('value', value)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  for (const alert of screen.getAllByRole('alert')) {
    expect(alert).toHaveTextContent(kind === 'parameter' ? 'usage.parameterInvalid' : 'modelDeployment.invalid')
  }
  expect(useSettingsStore.getState().providers[0]).toBe(original)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('apiKeyPanel.providerSaved') }))

  await fireEvent.press(screen.getByTestId(kind === 'parameter' ? 'provider-parameter-reset' : 'provider-deployment-reset'))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.changeText(screen.getByDisplayValue('Draft with reserved model'), 'Saved after reset')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ name: 'Saved after reset',
    modelParameterOverrides: undefined, modelDeploymentOverrides: undefined })
})

it.each(['parameter', 'deployment'] as const)('keeps one saved %s validation message across tabs, model choices and collapsed fields', async kind => {
  const original = { ...fixture(), models: ['fixture-model', 'other'], manualModels: ['fixture-model', 'other'] }
  useSettingsStore.setState({ providers: [original] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-fixture-model'))
  await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  const field = kind === 'parameter' ? 'provider-parameter-temperature' : 'provider-deployment-contextWindow'
  const invalid = kind === 'parameter' ? '2.5' : '-2'
  const message = kind === 'parameter' ? 'usage.parameterInvalid' : 'modelDeployment.invalid'
  const otherField = kind === 'parameter' ? 'provider-deployment-contextWindow' : 'provider-parameter-temperature'
  const otherInvalid = kind === 'parameter' ? '-2' : '2.5'
  const otherMessage = kind === 'parameter' ? 'modelDeployment.invalid' : 'usage.parameterInvalid'
  await fireEvent.changeText(screen.getByTestId(field), invalid)
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  expect(screen.getByTestId(field)).toHaveProp('value', invalid)
  expect(useSettingsStore.getState().providers[0]).toBe(original)
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()

  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' })).toBeSelected()
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  await fireEvent.press(screen.getByTestId('provider-parameter-choose-model'))
  await fireEvent.press(screen.getByTestId('provider-parameter-choice-other'))
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  await fireEvent.press(screen.getByTestId('provider-parameter-choose-model'))
  await fireEvent.press(screen.getByTestId('provider-parameter-choice-fixture-model'))
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  expect(screen.queryByTestId('provider-deployment-contextWindow')).toBeNull()
  await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  expect(screen.getByTestId(field)).toHaveProp('value', invalid)
  await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  expect(screen.queryByTestId('provider-deployment-contextWindow')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(message)
  await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))

  await fireEvent.changeText(screen.getByTestId(field), kind === 'parameter' ? '0.5' : '12000')
  await fireEvent.changeText(screen.getByTestId(otherField), otherInvalid)
  expect(screen.getAllByRole('alert').map(alert => alert.props.children)).toEqual(expect.arrayContaining([message, otherMessage]))
  expect(screen.getAllByRole('alert')).toHaveLength(2)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(screen.getByRole('alert')).toHaveTextContent(otherMessage)
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByTestId(otherField), kind === 'parameter' ? '12000' : '0.5')
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(screen.queryAllByRole('alert')).toHaveLength(0)
  expect(useSettingsStore.getState().providers[0]).toMatchObject({
    modelParameterOverrides: { models: { 'fixture-model': { temperature: 0.5 } } },
    modelDeploymentOverrides: { models: { 'fixture-model': { contextWindow: 12000 } } },
  })
})

it('clears outdated server limits only when the model deployment edit is saved', async () => {
  const observation: AIProvider['modelDeploymentObservations'] = { schema: 'islemind.provider-model-observations.v2', models: {
    'fixture-model': [{ contextWindow: 8192, observedAt: 100, credentialGroupId: 'key-a' }, { contextWindow: 16384, observedAt: 100, credentialGroupId: 'key-b' }],
    other: [{ contextWindow: 4096, observedAt: 100, credentialGroupId: 'key-a' }],
  } }
  useSettingsStore.setState({ providers: [{ ...fixture(), modelDeploymentObservations: observation }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-fixture-model'))
  await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  await fireEvent.press(screen.getByTestId('provider-deployment-clear-feedback'))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0].modelDeploymentObservations).toEqual(observation)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull())
  expect(mockUpdate.mock.calls[0][2]).toMatchObject({ clearDeploymentFeedbackModels: ['fixture-model'] })
})

it('retains connection edits after failed persistence and does not report model selection', async () => {
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Renamed fixture')
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  mockFlushProviders.mockRejectedValueOnce(new Error('fixture disk failure'))
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' })))
  expect(onUse).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(screen.getByDisplayValue('Renamed fixture')).toBeTruthy()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1))
})

it('guides a missing credential back to Connection without claiming success', async () => {
  mockHydrate.mockImplementation(async () => fixture())
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(screen.getByRole('alert').props.children).toBe('chat.providerMissingKey'))
  expect(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }).props.accessibilityState).toMatchObject({ selected: true })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(onUse).not.toHaveBeenCalled()
})

it('does not present restored empty credential groups as configured while reading or after readback', async () => {
  let resolve!: (provider: AIProvider) => void
  mockHydrate.mockImplementationOnce(() => new Promise<AIProvider>(done => { resolve = done }))
  const screen = await render(<Panel initialView="connection" />)
  expect(screen.queryByText(/settingsSubsystem.connectionReady/)).toBeNull()
  expect(screen.getAllByText(/common.loading/).length).toBeGreaterThan(0)
  await act(() => resolve(fixture()))
  expect(screen.queryByText(/settingsSubsystem.connectionReady/)).toBeNull()
  expect(screen.getAllByText(/settingsSubsystem.connectionMissing/).length).toBeGreaterThan(0)
  expect(screen.queryByText('apiKeyPanel.newTokenPending')).toBeNull()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('keeps a local credential read failure visible and retries without probing', async () => {
  mockHydrate.mockRejectedValueOnce(new Error('secure storage unavailable'))
  const screen = await render(<Panel initialView="connection" />)
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/settingsSubsystem\.loadFailed/))
  expect(screen.queryByText(/settingsSubsystem.connectionReady/)).toBeNull()
  await fireEvent.press(within(screen.getByRole('alert').parent!).getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(screen.getByText(/settingsSubsystem.connectionReady/)).toBeTruthy())
  expect(screen.queryByRole('alert')).toBeNull()
  expect(mockHydrate).toHaveBeenCalledTimes(2)
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('leaves an unfinished credential read without stale busy or late success status', async () => {
  let resolve!: (provider: AIProvider) => void
  mockHydrate.mockImplementationOnce(() => new Promise<AIProvider>(done => { resolve = done }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  expect(screen.getByText(/settingsSubsystem.savedNotVerified/)).toBeTruthy()
  expect(screen.queryByText(/common.loading/)).toBeNull()
  await act(() => resolve({ ...fixture(), apiKey: 'fixture-only-credential' }))
  expect(screen.queryByText(/settingsSubsystem.connectionReady/)).toBeNull()
})

it('searches beyond the render sample without mounting the whole catalog', async () => {
  const models = Array.from({ length: 140 }, (_, i) => 'fixture-model-' + i)
  useSettingsStore.setState({ providers: [{ ...fixture(), models, manualModels: models }] })
  const screen = await render(<Panel />)
  expect(screen.getByText('settingsSubsystem.modelCount:140')).toBeTruthy()
  expect(screen.queryByTestId('provider-use-model-fixture-model-139')).toBeNull()
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'model-139')
  expect(screen.getByTestId('provider-use-model-fixture-model-139')).toBeTruthy()
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(1)
  expect(mockHydrate).not.toHaveBeenCalled()
})

it('restores each connection search and page after closing its details, without saving browsing state', async () => {
  const models = Array.from({ length: 72 }, (_, i) => `catalog-${i}`)
  useSettingsStore.setState({ providers: ['fixture', 'second'].map(id => ({ ...fixture(), id, models, manualModels: models })) })
  const screen = await render(<BrowseSession />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'catalog-')
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  expect(screen.getByTestId('provider-use-model-catalog-24')).toBeTruthy()
  await screen.rerender(<BrowseSession open={false} />)
  await screen.rerender(<BrowseSession providerId="second" />)
  expect(screen.getByLabelText('providerSettings.searchModels').props.value).toBe('')
  expect(screen.getByTestId('provider-use-model-catalog-0')).toBeTruthy()
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'catalog-71')
  await screen.rerender(<BrowseSession />)
  expect(screen.getByLabelText('providerSettings.searchModels').props.value).toBe('catalog-')
  expect(screen.getByTestId('provider-use-model-catalog-24')).toBeTruthy()
  await fireEvent.changeText(screen.getByLabelText('providerSettings.searchModels'), 'catalog-7')
  expect(screen.getByTestId('provider-use-model-catalog-7')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull()
  await screen.rerender(<BrowseSession providerId="second" />)
  expect(screen.getByLabelText('providerSettings.searchModels').props.value).toBe('catalog-71')
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushSettings).not.toHaveBeenCalled()
  await screen.unmount()
  const nextVisit = await render(<BrowseSession />)
  expect(nextVisit.getByLabelText('providerSettings.searchModels').props.value).toBe('')
})

it('restores the supplier filter and corrects a removed supplier or a shorter catalog', async () => {
  const models = Array.from({ length: 72 }, (_, i) => `catalog-${i}`)
  const provider = { ...fixture(), models, manualModels: models, modelConfigs: models.map((id, i) => ({
    id, name: id, provider: fixture().type, contextWindow: 8192, maxTokens: 8192,
    maxOutputTokens: 2048, defaultMaxTokens: 2048, supportsVision: false, supportsFiles: false,
    upstreamProvider: { id: i < 48 ? 'a' : 'b', name: i < 48 ? 'Supplier A' : 'Supplier B' },
  })) }
  useSettingsStore.setState({ providers: [provider] })
  const screen = await render(<BrowseSession />)
  await fireEvent.press(screen.getByTestId('provider-model-source-filter'))
  await fireEvent.press(screen.getByRole('button', { name: 'Supplier A' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  await screen.rerender(<BrowseSession open={false} />)
  await screen.rerender(<BrowseSession />)
  expect(screen.getByTestId('provider-model-source-filter')).toHaveTextContent(/Supplier A/)
  expect(screen.getByTestId('provider-use-model-catalog-24')).toBeTruthy()
  await fireEvent.press(screen.getByTestId('provider-model-source-filter'))
  await fireEvent.press(screen.getByRole('button', { name: 'Supplier B' }))
  expect(screen.getByTestId('provider-use-model-catalog-48')).toBeTruthy()
  // Discovery can remove a supplier while the configuration sheet is closed.
  await screen.rerender(<BrowseSession open={false} />)
  await act(() => useSettingsStore.setState({ providers: [{ ...provider, modelConfigs: [] }] }))
  await screen.rerender(<BrowseSession />)
  expect(screen.getByTestId('provider-use-model-catalog-0')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  await act(() => useSettingsStore.setState({ providers: [{ ...provider, modelConfigs: [], models: models.slice(0, 30), manualModels: models.slice(0, 30) }] }))
  expect(screen.getByTestId('provider-use-model-catalog-24')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'providerSettings.nextModelPage' })).toBeDisabled()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('resets the page when supplier removal and catalog shrink happen together', async () => {
  const models = Array.from({ length: 96 }, (_, i) => `catalog-${i}`)
  const provider = { ...fixture(), models, manualModels: models, modelConfigs: models.map((id, i) => ({
    id, name: id, provider: fixture().type, contextWindow: 8192, maxTokens: 8192,
    maxOutputTokens: 2048, defaultMaxTokens: 2048, supportsVision: false, supportsFiles: false,
    upstreamProvider: { id: i < 72 ? 'a' : 'b', name: i < 72 ? 'Supplier A' : 'Supplier B' },
  })) }
  useSettingsStore.setState({ providers: [provider] })
  const screen = await render(<BrowseSession />)
  await fireEvent.press(screen.getByTestId('provider-model-source-filter'))
  await fireEvent.press(screen.getByRole('button', { name: 'Supplier A' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  expect(screen.getByTestId('provider-use-model-catalog-48')).toBeTruthy()

  await act(() => useSettingsStore.setState({ providers: [{
    ...provider, modelConfigs: [], models: models.slice(0, 30), manualModels: models.slice(0, 30),
  }] }))
  expect(screen.getByTestId('provider-use-model-catalog-0')).toBeTruthy()
  expect(screen.queryByTestId('provider-use-model-catalog-24')).toBeNull()
  expect(screen.getByRole('button', { name: 'providerSettings.previousModelPage' })).toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  expect(screen.getByTestId('provider-use-model-catalog-24')).toBeTruthy()
})

it('retains a catalog-only supplier filter when leaving and reopening model selection', async () => {
  const models = Array.from({ length: 72 }, (_, i) => `catalog-${i}`)
  const provider = { ...fixture(), models, manualModels: models, enabledModels: models.slice(0, 48), modelConfigs: models.map((id, i) => ({
    id, name: id, provider: fixture().type, contextWindow: 8192, maxTokens: 8192,
    maxOutputTokens: 2048, defaultMaxTokens: 2048, supportsVision: false, supportsFiles: false,
    upstreamProvider: { id: i < 48 ? 'a' : 'b', name: i < 48 ? 'Supplier A' : 'Supplier B' },
  })) }
  useSettingsStore.setState({ providers: [provider] })
  const screen = await render(<BrowseSession />)

  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  await fireEvent.press(screen.getByTestId('provider-model-source-filter'))
  await fireEvent.press(screen.getByRole('button', { name: 'Supplier B' }))
  expect(screen.getByTestId('provider-select-model-catalog-48')).toBeTruthy()

  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(screen.queryByTestId('provider-model-source-filter')).toBeNull()

  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.selectModels' }))
  expect(screen.getByTestId('provider-model-source-filter')).toHaveTextContent(/Supplier B/)
  expect(screen.getByTestId('provider-select-model-catalog-48')).toBeTruthy()
})

it('retains the discovered model count after saving a connection with no manual models', async () => {
  const models = ['remote-a', 'remote-b']
  useSettingsStore.setState({ providers: [{
    ...fixture(), models, manualModels: [], lastModelSyncStatus: 'ok',
    credentialGroups: [{ id: 'key-a', label: 'Key A', enabled: true, availableModels: models, lastModelSyncStatus: 'ok' }],
  }] })
  const screen = await render(<Panel initialView="connection" />)
  expect(screen.getByLabelText('providerSettings.baseUrl').props.keyboardType).toBe('url')
  expect(screen.getByText('settingsSubsystem.modelCount:2')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalled())
  expect(useSettingsStore.getState().providers[0].models).toEqual(['remote-a', 'remote-b'])
  expect(screen.getAllByTestId(/^provider-use-model-/)).toHaveLength(2)
  expect(screen.getByText('settingsSubsystem.modelCount:2')).toBeTruthy()
})

it('keeps full remote preview counts when none are selected and hides blocked or disabled models', async () => {
  const models = Array.from({ length: 1200 }, (_, i) => `preview-${i}`)
  const provider = { ...fixture(), models, manualModels: [], enabledModels: [], lastModelSyncStatus: 'ok' as const,
    credentialGroups: [
      { id: 'key-a', label: 'Key A', enabled: true, availableModels: models, lastModelSyncStatus: 'ok' as const },
      { id: 'key-b', label: 'Disabled key', enabled: false, availableModels: models, lastModelSyncStatus: 'ok' as const },
    ] }
  useSettingsStore.setState({ providers: [provider] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  expect(screen.getByText('+1192')).toBeTruthy()
  expect(screen.queryByText('Disabled key')).toBeNull()
  expect(screen.queryAllByTestId(/^provider-use-model-/)).toHaveLength(0)
  await act(() => useSettingsStore.setState({ settings: { ...initialState.settings, modelBlocklist: ['*'] } }))
  expect(screen.queryByText('+1192')).toBeNull()
  expect(screen.queryByRole('button', { name: 'preview-0' })).toBeNull()
})

it('distinguishes same-name keys and exposes the expansion state of each replacement', async () => {
  const provider = fixture()
  useSettingsStore.setState({ providers: [{ ...provider, credentialGroups: [
    ...provider.credentialGroups!, { id: 'key-b', label: 'Key A', enabled: true, apiKey: '' },
  ] }] })
  const screen = await render(<Panel initialView="connection" />)
  const replace = (index: number) => `providerSettings.replaceCredential · providerSettings.credentialPosition:${index} · Key A`
  const input = (index: number) => `providerSettings.replacementCredential · providerSettings.credentialPosition:${index} · Key A`

  expect(screen.getByRole('button', { name: replace(1), expanded: false })).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: replace(2), expanded: false }))
  expect(screen.getByRole('button', { name: replace(2), expanded: true })).toBeTruthy()
  expect(screen.getByRole('button', { name: replace(1), expanded: false })).toBeTruthy()
  expect(screen.queryByLabelText(input(1))).toBeNull()
  const newKey = screen.getByLabelText(input(2))
  expect(newKey.props.secureTextEntry).toBe(true)
  await fireEvent.changeText(newKey, 'test-key-b')
  await fireEvent.press(screen.getByRole('button', { name: replace(2), expanded: true }))
  expect(screen.queryByLabelText(input(2))).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: replace(2), expanded: false }))
  expect(screen.getByLabelText(input(2)).props.value).toBe('test-key-b')
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('identifies actions by key position even when two keys have the same name', async () => {
  const groups = [
    { id: 'key-a', label: 'Same name', enabled: true, apiKey: 'synthetic-key-a' },
    { id: 'key-b', label: 'Same name', enabled: true, apiKey: 'synthetic-key-b' },
  ]
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: groups }] })
  const screen = await render(<Panel initialView="connection" />)
  const action = (label: string, index: number) => screen.getByRole('button', {
    name: `${label} · providerSettings.credentialPosition:${index} · Same name`,
  })
  expect(action('common.delete', 1)).toBeEnabled()
  await fireEvent.press(action('apiKeyPanel.disableCredential', 2))
  expect(action('apiKeyPanel.disableCredential', 1)).toBeEnabled()
  expect(action('apiKeyPanel.preferCredential', 2)).toBeDisabled()
  await fireEvent.press(action('apiKeyPanel.enableCredential', 2))
  await fireEvent.press(action('apiKeyPanel.preferCredential', 2))
  expect(action('apiKeyPanel.preferCredential', 1)).toBeEnabled()
  await fireEvent.press(action('apiKeyPanel.clearPreferredCredential', 2))
  expect(action('apiKeyPanel.preferCredential', 2)).toBeEnabled()
  await fireEvent.press(action('common.delete', 2))
  expect(action('common.delete', 1)).toBeEnabled()
  expect(screen.queryByTestId('provider-credential-key-b')).toBeNull()
  expect(screen.queryByRole('button', { name: /synthetic-key-/ })).toBeNull()
  expect(useSettingsStore.getState().providers[0].credentialGroups).toEqual(groups)
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
})

it('uses only the key position when a display name includes a known private value', async () => {
  const key = 'synthetic-private-key'
  const group = { id: 'internal-key-id', apiKey: key, enabled: true }
  const groups = [key, maskSecret(key), group.id].map((value, index) => ({ ...group, id: `${group.id}-${index}`, label: `Named ${value}` }))
  groups[2] = { ...groups[2], id: group.id }
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: groups }] })
  const screen = await render(<Panel initialView="connection" />)
  for (const [index, row] of groups.entries()) {
    const controls = within(screen.getByTestId(`provider-credential-${row.id}`))
    expect(controls.getByDisplayValue(row.label)).toBeOnTheScreen()
    for (const action of ['apiKeyPanel.disableCredential', 'common.delete', 'apiKeyPanel.preferCredential']) {
      expect(controls.getByRole('button', { name: `${action} · providerSettings.credentialPosition:${index + 1}` })).toBeEnabled()
    }
  }
})

it('does not announce a stored key copied into its display name before or after secure readback', async () => {
  const key = ['fixture', 'stored', 'material', 'only'].join('-')
  const group = { id: 'key-a', label: `Imported ${key}`, enabled: true, apiKey: '' }
  const ordinary = { id: 'key-b', label: 'Backup connection', enabled: true, apiKey: '' }
  const provider = { ...fixture(), credentialGroups: [group, ordinary] }
  useSettingsStore.setState({ providers: [provider] })
  let finishRead!: (provider: AIProvider) => void
  mockHydrate.mockReturnValueOnce(new Promise<AIProvider>(resolve => { finishRead = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  const deleteKey = () => screen.getByRole('button', { name: 'common.delete · providerSettings.credentialPosition:1' })
  expect(deleteKey()).toBeEnabled()
  expect(screen.getByRole('button', { name: 'common.delete · providerSettings.credentialPosition:2' })).toBeEnabled()
  await act(() => finishRead({ ...provider, credentialGroups: [{ ...group, apiKey: key }, { ...ordinary, apiKey: 'fixture-secondary' }] }))
  expect(screen.getByText(maskSecret(key))).toBeOnTheScreen()
  expect(deleteKey()).toBeEnabled()
  expect(screen.getByRole('button', { name: 'common.delete · providerSettings.credentialPosition:2 · Backup connection' })).toBeEnabled()
  const ordinaryLabel = screen.getByDisplayValue(ordinary.label)
  await fireEvent.changeText(ordinaryLabel, 'Edited backup')
  expect(screen.getByRole('button', { name: 'common.delete · providerSettings.credentialPosition:2' })).toBeEnabled()
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockHydrate).toHaveBeenCalledTimes(1)
})

it('keeps credential replacement in the local draft until Connection is saved', async () => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: /^providerSettings\.replaceCredential/ }))
  const input = screen.getByLabelText(/^providerSettings\.replacementCredential/)
  // The credential field is masked; no existing secret is copied into it.
  expect(input.props.secureTextEntry).toBe(true)
  expect(input.props.value).toBe('')
  await fireEvent.changeText(input, 'replacement-fixture-credential')
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }).props.accessibilityState.selected).toBe(true)
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' })).toBeNull()
  await act(() => durable())
  await waitFor(() => expect(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }).props.accessibilityState.selected).toBe(true))
  expect(mockUpdate.mock.calls[0][1].credentialGroups[0]).toMatchObject({ id: 'key-a', apiKey: 'replacement-fixture-credential' })
  expect(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'settingsSubsystem.saveChoose' })).toBeNull()
  expect(onUse).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0].enabled).toBe(false)
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
})

it('acknowledges the saved name rather than the previous provider name', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Renamed fixture')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved:Renamed fixture' })))
})

it.each([
  { label: 'providerSettings.name', property: 'name', value: 'Same-batch connection' },
  { label: 'providerSettings.baseUrl', property: 'baseUrl', value: 'https://example.test/relay/v1' },
] as const)('saves the live $property input before its React render in the same batch', async ({ label, property, value }) => {
  const screen = await render(<Panel initialView="connection" />)
  const change = screen.getByLabelText(label).props.onChangeText
  const save = mockEditorPresses['settingsSubsystem.saveChoose']
  expect(save).toEqual(expect.any(Function))
  await act(async () => {
    change(value)
    save(mockEditorPressEvent)
  })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(mockUpdate).toHaveBeenCalledTimes(1)
  expect(mockUpdate.mock.calls[0][1]).toMatchObject({ [property]: value })
  expect(mockConfirm).not.toHaveBeenCalled()
})

it.each([false, true])('validates the live token input before a same-batch Save (invalid: %s)', async invalid => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  const value = invalid ? 'paste your key here' : 'synthetic-same-batch-local-only'
  const change = screen.getByLabelText('providerSettings.tokens').props.onChangeText
  const save = mockEditorPresses['settingsSubsystem.saveChoose']
  await act(async () => {
    change(value)
    save(mockEditorPressEvent)
  })
  if (invalid) {
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockFlushProviders).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('apiKeyPanel.invalidTokenInput')
    expect(screen.getByLabelText('providerSettings.tokens')).toHaveProp('value', value)
  } else {
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    expect(mockUpdate.mock.calls[0][1].credentialGroups).toEqual(expect.arrayContaining([
      expect.objectContaining({ apiKey: value }),
    ]))
  }
})

it.each(['parameter', 'deployment'] as const)('saves the live %s override before its React render in the same batch', async kind => {
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-fixture-model'))
  if (kind === 'deployment') await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  const inputId = kind === 'parameter' ? 'provider-parameter-temperature' : 'provider-deployment-contextWindow'
  await fireEvent.changeText(screen.getByTestId(inputId), kind === 'parameter' ? '0.5' : '12000')
  const input = screen.getByTestId(inputId)
  const save = mockEditorPresses['common.save']
  expect(save).toEqual(expect.any(Function))
  const value = kind === 'parameter' ? '0.72' : '16000'
  await act(async () => {
    input.props.onChangeText(value)
    save(mockEditorPressEvent)
  })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(mockUpdate.mock.calls[0][1]).toMatchObject(kind === 'parameter'
    ? { modelParameterOverrides: { models: { 'fixture-model': { temperature: 0.72 } } } }
    : { modelDeploymentOverrides: { models: { 'fixture-model': { contextWindow: 16000 } } } })
})

it.each(['parameter', 'deployment'] as const)('rejects a live invalid %s override before a same-batch Save', async kind => {
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-fixture-model'))
  if (kind === 'deployment') await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  const inputId = kind === 'parameter' ? 'provider-parameter-temperature' : 'provider-deployment-contextWindow'
  await fireEvent.changeText(screen.getByTestId(inputId), kind === 'parameter' ? '0.5' : '12000')
  const input = screen.getByTestId(inputId)
  const save = mockEditorPresses['common.save']
  expect(save).toEqual(expect.any(Function))
  await act(async () => {
    input.props.onChangeText(kind === 'parameter' ? '2.5' : '-2')
    save(mockEditorPressEvent)
  })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(screen.getByRole('alert')).toHaveTextContent(kind === 'parameter' ? 'usage.parameterInvalid' : 'modelDeployment.invalid')
})

it.each(['parameter', 'deployment'] as const)('retains every %s field when multiple edits precede the same-batch Save', async kind => {
  useSettingsStore.setState({ providers: [{ ...fixture(),
    modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: {
      'fixture-model': { temperature: 0.2, maxTokens: 512 }, other: { maxTokens: 4096 },
    } },
    modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1', models: {
      'fixture-model': { contextWindow: 12000, maxOutputTokens: 1024 }, other: { contextWindow: 32000 },
    } },
  }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-fixture-model'))
  if (kind === 'deployment') await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  const prefix = `provider-${kind}`
  const firstId = `${prefix}-${kind === 'parameter' ? 'temperature' : 'contextWindow'}`
  await fireEvent.changeText(screen.getByTestId(firstId), kind === 'parameter' ? '0.5' : '14000')
  const first = screen.getByTestId(firstId).props.onChangeText
  const second = screen.getByTestId(`${prefix}-${kind === 'parameter' ? 'maxTokens' : 'maxOutputTokens'}`).props.onChangeText
  const save = mockEditorPresses['common.save']
  expect(save).toEqual(expect.any(Function))
  await act(async () => {
    first(kind === 'parameter' ? '0.72' : '16000')
    second('2048')
    expect(mockUpdate).not.toHaveBeenCalled()
    save(mockEditorPressEvent)
  })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  const patch = mockUpdate.mock.calls[0][1]
  expect(kind === 'parameter' ? patch.modelParameterOverrides.models : patch.modelDeploymentOverrides.models).toEqual(kind === 'parameter'
    ? { 'fixture-model': { temperature: 0.72, maxTokens: 2048 }, other: { maxTokens: 4096 } }
    : { 'fixture-model': { contextWindow: 16000, maxOutputTokens: 2048 }, other: { contextWindow: 32000 } })
})

it.each(['parameter', 'deployment'] as const)('retains an invalid %s field when another edit precedes the same-batch Save', async kind => {
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-configure-model-fixture-model'))
  if (kind === 'deployment') await fireEvent.press(screen.getByTestId('provider-deployment-toggle'))
  const prefix = `provider-${kind}`
  const firstId = `${prefix}-${kind === 'parameter' ? 'temperature' : 'contextWindow'}`
  await fireEvent.changeText(screen.getByTestId(firstId), kind === 'parameter' ? '0.5' : '14000')
  const first = screen.getByTestId(firstId).props.onChangeText
  const second = screen.getByTestId(`${prefix}-${kind === 'parameter' ? 'maxTokens' : 'maxOutputTokens'}`).props.onChangeText
  const save = mockEditorPresses['common.save']
  expect(save).toEqual(expect.any(Function))
  const invalid = kind === 'parameter' ? '2.5' : '-2'
  await act(async () => {
    first(invalid)
    second('2048')
    save(mockEditorPressEvent)
  })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(screen.getByTestId(firstId)).toHaveProp('value', invalid)
  expect(screen.getByRole('alert')).toHaveTextContent(kind === 'parameter' ? 'usage.parameterInvalid' : 'modelDeployment.invalid')
})

it.each([false, true])('requires fresh Save consent after a live credential edit during origin confirmation (restored: %s)', async restored => {
  let approve!: (accepted: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://reviewed.invalid/v1')
  const change = screen.getByLabelText('providerSettings.tokens').props.onChangeText
  await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  await act(async () => {
    change('synthetic-during-confirmation-local-only')
    if (restored) change('')
    approve(true)
  })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(screen.getByLabelText('providerSettings.tokens')).toHaveProp('value', restored ? '' : 'synthetic-during-confirmation-local-only')

  mockConfirm.mockResolvedValueOnce(true)
  await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockUpdate).toHaveBeenCalledTimes(1)
})

it('retains live credential input through a late durable Save and allows a fresh retry', async () => {
  let complete!: () => void
  const pending = new Promise<void>(resolve => { complete = resolve })
  mockFlushProviders.mockReturnValueOnce(pending)
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Durable first name')
  const change = screen.getByLabelText('providerSettings.tokens').props.onChangeText
  await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  await act(async () => {
    change('synthetic-during-save-local-only')
    complete()
    await pending
  })
  expect(mockUpdate.mock.calls[0][1]).toMatchObject({ name: 'Durable first name' })
  expect(screen.getByLabelText('providerSettings.tokens')).toHaveProp('value', 'synthetic-during-save-local-only')
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining('apiKeyPanel.providerSaved') }))
  await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(2))
  expect(mockUpdate).toHaveBeenCalledTimes(2)
  expect(useSettingsStore.getState().providers[0].credentialGroups).toEqual(expect.arrayContaining([
    expect.objectContaining({ apiKey: 'synthetic-during-save-local-only' }),
  ]))
})

it.each([false, true])('ignores an earlier Save handler after a provider switch (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  const retainedSave = mockEditorPresses['settingsSubsystem.saveChoose']
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="connection" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Current visit name')
  mockToast.mockClear()
  await act(() => { retainedSave(mockEditorPressEvent) })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.name')).toHaveProp('value', 'Current visit name')
  if (returnToFirst) {
    await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
    await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
    expect(mockUpdate.mock.calls[0][1]).toMatchObject({ name: 'Current visit name' })
  }
})

it('retires pending Save consent when leaving and returning to the same provider', async () => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  let approve!: (accepted: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://retired-save.invalid/v1')
  await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="connection" />)
  await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  mockToast.mockClear()
  await act(() => { approve(true) })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', 'https://retired-save.invalid/v1')
  mockConfirm.mockResolvedValueOnce(true)
  await act(() => { mockEditorPresses['settingsSubsystem.saveChoose'](mockEditorPressEvent) })
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
})

it('places catalog actions before model choices and keeps ordering in Advanced', async () => {
  const screen = await render(<Panel />)
  const buttons = screen.getAllByRole('button')
  expect(buttons.indexOf(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' })))
    .toBeLessThan(buttons.indexOf(screen.getByTestId('provider-use-model-fixture-model')))
  expect(screen.queryByText('settingsUx.chooseModel')).toBeNull()
  expect(screen.queryByTestId('provider-order-control')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  expect(screen.queryByTestId('provider-model-choices')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(screen.getByTestId('provider-model-choices')).toBeTruthy()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  expect(screen.getByTestId('provider-order-control')).toBeTruthy()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  expect(screen.queryByTestId('provider-order-control')).toBeNull()
})

it('offers connection setup rather than an unexplained disabled fetch for a missing credential', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: [] }] })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.configureConnection' }))
  expect(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }).props.accessibilityState).toMatchObject({ selected: true })
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('preserves an unreadable token draft on Save and accepts an opaque token on retry without a request', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'paste your key here')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(screen.getByRole('alert')).toHaveTextContent('apiKeyPanel.invalidTokenInput')
  expect(screen.getByDisplayValue('paste your key here')).toBeTruthy()
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'synthetic-local-only')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(useSettingsStore.getState().providers[0].credentialGroups?.map(group => group.apiKey)).toContain('synthetic-local-only')
  expect(screen.queryByText('apiKeyPanel.invalidTokenInput')).toBeNull()
})

it('keeps catalog failures visible in Models and Connection even without a stored message', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), lastModelSyncStatus: 'bad' }] })
  const screen = await render(<Panel />)
  expect(screen.getByTestId('provider-model-sync-issue')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' })).toBeTruthy()
  expect(screen.getByTestId('provider-use-model-fixture-model')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.configureConnection' }))
  expect(screen.getByTestId('provider-model-sync-issue')).toBeTruthy()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  expect(screen.getByRole('button', { name: 'apiKeyPanel.retryFetchModels' })).toBeTruthy()
})

it('does not label a remembered model as default when its provider is not the default connection', async () => {
  useSettingsStore.setState(state => ({
    providers: [{ ...fixture(), enabled: true }],
    settings: { ...state.settings, defaultProvider: 'other', lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: 'fixture', model: 'fixture-model' } },
  }))
  const screen = await render(<Panel />)
  expect(screen.getByTestId('provider-use-model-fixture-model').props.accessibilityState.selected).toBe(false)
  await act(async () => useSettingsStore.setState(state => ({ settings: { ...state.settings, defaultProvider: 'fixture' } })))
  expect(screen.getByTestId('provider-use-model-fixture-model').props.accessibilityState.selected).toBe(true)
  expect(screen.getByText('settings.default')).toBeTruthy()
})

it.each(['approve', 'reject'] as const)('ignores a delete review that settles with %s after the provider editor unmounts', async outcome => {
  let approve!: (value: boolean) => void
  let reject!: (error: Error) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>((resolve, fail) => { approve = resolve; reject = fail }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  const options = mockConfirm.mock.calls.at(-1)![0]
  await screen.unmount()
  await act(() => { if (outcome === 'approve') approve(true); else reject(new Error('Retired review')) })
  expect(mockRemove).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(options.signal).toBeInstanceOf(AbortSignal)
  expect(options.signal.aborted).toBe(true)
})

it.each([
  { outcome: 'approve', stage: 'review' }, { outcome: 'reject', stage: 'review' },
  { outcome: 'approve', stage: 'removal' }, { outcome: 'reject', stage: 'removal' },
])('retires a delete review on blur and keeps its late $outcome from settling a fresh $stage', async ({ outcome, stage }) => {
  let approve!: (value: boolean) => void
  let reject!: (error: Error) => void
  let approveFresh!: (value: boolean) => void
  let finishRemoval!: () => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>((resolve, fail) => { approve = resolve; reject = fail }))
    .mockReturnValueOnce(new Promise<boolean>(resolve => { approveFresh = resolve }))
  mockRemove.mockReturnValueOnce(new Promise<void>(resolve => { finishRemoval = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  const retired = mockConfirm.mock.calls[0][0]

  mockSettingsScreenFocused = false
  await screen.rerender(<Panel />)
  expect(retired.signal.aborted).toBe(true)
  mockSettingsScreenFocused = true
  await screen.rerender(<Panel />)
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  const current = mockConfirm.mock.calls[1][0]
  expect(current.signal.aborted).toBe(false)
  if (stage === 'removal') {
    await act(() => approveFresh(true))
    await waitFor(() => expect(mockRemove).toHaveBeenCalledTimes(1))
  }

  await act(() => { if (outcome === 'approve') approve(true); else reject(new Error('Retired review')) })
  expect(mockRemove).toHaveBeenCalledTimes(stage === 'removal' ? 1 : 0)
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'common.delete' }).props.accessibilityState.disabled).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm).toHaveBeenCalledTimes(2)

  if (stage === 'review') await act(() => approveFresh(true))
  await act(() => finishRemoval())
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDeleted' })))
  expect(mockRemove).toHaveBeenCalledTimes(1)
  expect(mockFlushProviders).toHaveBeenCalledTimes(1)
  expect(mockFlushSettings).toHaveBeenCalledTimes(1)
})

it.each(['resolve', 'reject'] as const)('keeps a running provider removal locked across blur until it settles with %s', async outcome => {
  let finish!: () => void
  let reject!: (error: Error) => void
  let finishSettings!: () => void
  mockConfirm.mockResolvedValueOnce(true)
  mockRemove.mockReturnValueOnce(new Promise<void>((resolve, fail) => { finish = resolve; reject = fail }))
  mockFlushSettings.mockReturnValueOnce(new Promise<void>(resolve => { finishSettings = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  await waitFor(() => expect(mockRemove).toHaveBeenCalledTimes(1))
  const removalSignal = mockRemove.mock.calls[0][1].signal

  mockSettingsScreenFocused = false
  await screen.rerender(<Panel />)
  expect(removalSignal.aborted).toBe(false)
  mockSettingsScreenFocused = true
  await screen.rerender(<Panel />)
  expect(screen.getByRole('button', { name: 'common.delete' }).props.accessibilityState.disabled).toBe(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)

  await act(() => { if (outcome === 'resolve') finish(); else reject(new Error('Removal failed')) })
  if (outcome === 'resolve') {
    await waitFor(() => expect(mockFlushSettings).toHaveBeenCalledTimes(1))
    expect(mockToast).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'common.delete' }).props.accessibilityState.disabled).toBe(true)
    await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await act(() => finishSettings())
  }
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
    title: outcome === 'resolve' ? 'apiKeyPanel.providerDeleted' : 'settingsWorkspace.saveFailed',
  })))
  expect(screen.getByRole('button', { name: 'common.delete' }).props.accessibilityState.disabled).toBe(false)
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockRemove).toHaveBeenCalledTimes(1)
})

it.each([false, true])('ignores a retained delete action after a provider switch (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  let action = screen.getByRole('button', { name: 'common.delete' }).unstable_fiber
  while (action && action.memoizedProps?.label !== 'common.delete') action = action.return
  if (!action) throw Error('Delete action not found')
  const retainedDelete = action.memoizedProps.onPress as () => void
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="advanced" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  mockToast.mockClear()
  await act(() => { retainedDelete() })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockRemove).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockFlushSettings).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  await waitFor(() => expect(mockFlushSettings).toHaveBeenCalledTimes(1))
  expect(mockRemove).toHaveBeenCalledWith(returnToFirst ? 'fixture' : 'second', expect.anything())
})

it.each([false, true])('retires pending delete consent on provider switch without releasing a fresh review (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  let approveOld!: (accepted: boolean) => void
  let approveCurrent!: (accepted: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approveOld = resolve }))
    .mockReturnValueOnce(new Promise<boolean>(resolve => { approveCurrent = resolve }))
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  const retired = mockConfirm.mock.calls[0][0]
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="advanced" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  expect(retired.signal.aborted).toBe(true)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  expect(screen.getByRole('button', { name: 'common.delete' })).toBeEnabled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(2))
  const current = mockConfirm.mock.calls[1][0]
  mockToast.mockClear()
  await act(() => approveOld(true))
  expect(mockRemove).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockFlushSettings).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(current.signal.aborted).toBe(false)
  expect(screen.getByRole('button', { name: 'common.delete' })).toBeDisabled()
  await act(() => approveCurrent(true))
  await waitFor(() => expect(mockFlushSettings).toHaveBeenCalledTimes(1))
  expect(mockRemove).toHaveBeenCalledWith(returnToFirst ? 'fixture' : 'second', expect.anything())
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDeleted' }))
})

it('keeps a new provider delete review started in a layout effect before prior focus cleanup', async () => {
  const first = fixture()
  const second = { ...first, id: 'second', name: 'Second connection' }
  useSettingsStore.setState({ providers: [first, second] })
  let approve!: (accepted: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  function Visit({ provider }: { provider: AIProvider }) {
    useLayoutEffect(() => {
      if (provider.id !== second.id) return
      const remove = mockEditorPresses['common.delete']
      if (!remove) throw Error('Delete action not captured')
      remove(mockEditorPressEvent)
    }, [provider.id])
    return <ApiKeyPanel provider={provider} expanded hideHeader initialView="advanced" />
  }
  const screen = await render(<Visit provider={first} />)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await screen.rerender(<Visit provider={second} />)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  const review = mockConfirm.mock.calls[0][0]
  try {
    expect(review.signal).toBeInstanceOf(AbortSignal)
    expect(review.signal.aborted).toBe(false)
  } finally {
    await act(() => approve(true))
  }
  await waitFor(() => expect(mockRemove).toHaveBeenCalledWith('second', {
    expectedProvider: expect.objectContaining({ id: 'second', name: 'Second connection' }),
    signal: expect.any(AbortSignal),
  }))
  expect(mockFlushProviders).toHaveBeenCalledTimes(1)
  expect(mockFlushSettings).toHaveBeenCalledTimes(1)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDeleted' }))
})

it.each(['removal', 'providers', 'settings', 'settings-failure'] as const)('finishes an admitted delete without stale feedback after a provider revisit during %s', async stage => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  let complete!: () => void
  mockConfirm.mockResolvedValueOnce(true)
  if (stage === 'removal') {
    mockRemove.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
  } else if (stage === 'providers') {
    mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
  } else {
    mockFlushSettings.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      complete = stage === 'settings' ? resolve : () => reject(Error('synthetic retired deletion persistence failure'))
    }))
  }
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  await waitFor(() => expect(stage === 'removal' ? mockRemove : stage === 'providers' ? mockFlushProviders : mockFlushSettings).toHaveBeenCalledTimes(1))
  const removalSignal = mockRemove.mock.calls[0][1].signal
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="advanced" />)
  await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  expect(removalSignal.aborted).toBe(false)
  expect(screen.getByRole('button', { name: 'common.delete', includeHiddenElements: true })).toBeDisabled()
  mockToast.mockClear()
  await act(() => complete())
  expect(mockRemove).toHaveBeenCalledTimes(1)
  expect(mockFlushProviders).toHaveBeenCalledTimes(1)
  expect(mockFlushSettings).toHaveBeenCalledTimes(1)
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  expect(screen.getByRole('button', { name: 'common.delete' })).toBeEnabled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  await waitFor(() => expect(mockFlushSettings).toHaveBeenCalledTimes(2))
  expect(mockRemove).toHaveBeenCalledTimes(2)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDeleted' }))
})

it('binds provider saves and confirmed removal to the shown snapshot and screen signal', async () => {
  const expected = useSettingsStore.getState().providers[0]
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Bound draft')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockUpdate.mock.calls[0][2]).toEqual({ expectedProvider: expected, signal: expect.any(AbortSignal), preserveCredentialHealth: true })
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  const shown = useSettingsStore.getState().providers[0]
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  expect(mockRemove).toHaveBeenCalledWith('fixture', { expectedProvider: shown, signal: expect.any(AbortSignal) })
})

it('detaches the reviewed delete target before awaiting confirmation', async () => {
  let approve!: (value: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'common.delete' }))
  useSettingsStore.getState().providers[0].name = 'mutated after prompt'
  await act(() => approve(true))
  expect(mockRemove).toHaveBeenCalledWith('fixture', {
    expectedProvider: expect.objectContaining({ name: 'Fixture connection' }),
    signal: expect.any(AbortSignal),
  })
})

it('does not enable or select a model from a late credential read after unmount', async () => {
  let hydrate!: (provider: AIProvider) => void
  mockHydrate.mockReturnValueOnce(new Promise<AIProvider>(resolve => { hydrate = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await screen.unmount()
  await act(() => hydrate({ ...fixture(), apiKey: 'local-only' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
  expect(onUse).not.toHaveBeenCalled()
})

it.each([false, true])('ignores a retained model action after a provider switch (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader onUse={onUse} />)
  let action = screen.getByTestId('provider-use-model-fixture-model').unstable_fiber
  while (action && action.elementType !== IslePressable) action = action.return
  if (!action) throw Error('Model action not found')
  const retainedPress = action.memoizedProps.onPress as () => void
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader onUse={onUse} />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader onUse={onUse} />)
  mockToast.mockClear()
  await act(async () => { retainedPress() })
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(onUse).not.toHaveBeenCalled()
  if (returnToFirst) {
    await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
    await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1))
  }
})

it.each(['credential', 'provider', 'settings'] as const)('retires a model choice waiting for %s when leaving and returning to its provider', async stage => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  let complete!: () => void
  if (stage === 'credential') {
    mockHydrate.mockReturnValueOnce(new Promise<AIProvider>(resolve => {
      complete = () => resolve({ ...first, apiKey: 'synthetic-retired-model-key',
        credentialGroups: first.credentialGroups?.map(group => ({ ...group, apiKey: 'synthetic-retired-model-key' })) })
    }))
  } else if (stage === 'provider') {
    mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve }))
  } else {
    mockUpdateSettings.mockImplementationOnce(async (patch: Partial<Settings>) => {
      useSettingsStore.setState(state => ({ settings: { ...state.settings, ...patch } }))
      await new Promise<void>(resolve => { complete = resolve })
    })
  }
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader onUse={onUse} />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(stage === 'credential' ? mockHydrate : stage === 'provider' ? mockFlushProviders : mockUpdateSettings).toHaveBeenCalledTimes(1))
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader onUse={onUse} />)
  await screen.rerender(<ApiKeyPanel provider={useSettingsStore.getState().providers[0]} expanded hideHeader onUse={onUse} />)
  mockToast.mockClear()
  await act(() => complete())
  expect(mockUpdate).toHaveBeenCalledTimes(stage === 'credential' ? 0 : 1)
  expect(mockFlushProviders).toHaveBeenCalledTimes(stage === 'credential' ? 0 : 1)
  expect(mockUpdateSettings).toHaveBeenCalledTimes(stage === 'settings' ? 1 : 0)
  expect(mockToast).not.toHaveBeenCalled()
  expect(onUse).not.toHaveBeenCalled()
  if (stage !== 'settings') expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
  expect(screen.getByTestId('provider-use-model-fixture-model')).toBeEnabled()
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1))
  expect(mockHydrate).toHaveBeenLastCalledWith('fixture', { signal: expect.any(AbortSignal) })
})

it('saves same-batch connection edits before using a model from the live draft', async () => {
  const screen = await render(<Panel />)
  let action = screen.getByTestId('provider-use-model-fixture-model').unstable_fiber
  while (action && action.elementType !== IslePressable) action = action.return
  if (!action) throw Error('Model action not found')
  const useModel = action.memoizedProps.onPress as () => void
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  const change = screen.getByTestId('provider-connection-name').props.onChangeText as (value: string) => void
  await act(async () => { change('Live model connection'); useModel() })
  await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1))
  expect(mockUpdate.mock.calls[0][1]).toMatchObject({ name: 'Live model connection' })
  expect(useSettingsStore.getState().providers[0].name).toBe('Live model connection')
  expect(order.filter(item => item !== 'hydrate')).toEqual(['provider', 'providers-durable', 'provider', 'providers-durable', 'settings'])
})

it('keeps live edits pending when a retained model action runs after the same provider is collapsed', async () => {
  const first = fixture()
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader onUse={onUse} />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.changeText(screen.getByTestId('provider-connection-name'), 'Collapsed model connection')
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  let action = screen.getByTestId('provider-use-model-fixture-model').unstable_fiber
  while (action && action.elementType !== IslePressable) action = action.return
  if (!action) throw Error('Model action not found')
  const useModel = action.memoizedProps.onPress as () => void
  await screen.rerender(<ApiKeyPanel provider={first} expanded={false} hideHeader onUse={onUse} />)
  await act(async () => { useModel() })
  await waitFor(() => expect(onUse).toHaveBeenCalledTimes(1))
  expect(mockUpdate.mock.calls[0][1]).toMatchObject({ name: 'Collapsed model connection' })
  expect(useSettingsStore.getState().providers[0].name).toBe('Collapsed model connection')
})

it('retains a newer default selection made while the old model choice waits for provider durability', async () => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await act(() => useSettingsStore.setState(state => ({ settings: { ...state.settings, defaultProvider: 'concurrent-choice' } })))
  await act(() => durable())
  expect(useSettingsStore.getState().settings.defaultProvider).toBe('concurrent-choice')
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(onUse).not.toHaveBeenCalled()
})

it.each(['credential', 'policy'] as const)('rejects an old model choice when %s changes during provider persistence', async changed => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  await act(() => useSettingsStore.setState(state => changed === 'credential' ? {
    providers: state.providers.map(provider => ({ ...provider,
      credentialGroups: provider.credentialGroups?.map(group => ({ ...group, enabled: false })),
    })),
  } : { settings: { ...state.settings, modelBlocklist: ['fixture-model'] } }))
  await act(() => durable())
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.defaultProvider).toBeNull()
  expect(onUse).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
})

it('accepts newer chat health while a valid model choice waits for provider persistence', async () => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  await act(() => useSettingsStore.setState(state => ({ providers: state.providers.map(provider => ({ ...provider,
    credentialGroups: provider.credentialGroups?.map(group => ({ ...group, lastUsedAt: 20, lastFailureAt: 20, failureCount: 1 })),
  })) })))
  await act(() => durable())
  expect(useSettingsStore.getState().settings.lastPreferredModel).toMatchObject({ providerId: 'fixture', model: 'fixture-model' })
  expect(useSettingsStore.getState().providers[0].credentialGroups?.[0]).toMatchObject({ lastUsedAt: 20, failureCount: 1 })
  expect(onUse).toHaveBeenCalledTimes(1)
})

it.each(['default', 'model'])('does not acknowledge old selection after a newer %s choice during settings persistence', async changed => {
  let durable!: () => void
  mockUpdateSettings.mockImplementationOnce(async (patch: Partial<Settings>) => {
    useSettingsStore.setState(state => ({ settings: { ...state.settings, ...patch } }))
    await new Promise<void>(resolve => { durable = resolve })
  })
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByTestId('provider-use-model-fixture-model'))
  await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledTimes(1))
  expect(useSettingsStore.getState().settings.defaultProvider).toBe('fixture')
  expect(onUse).not.toHaveBeenCalled()
  await act(() => useSettingsStore.setState(state => ({ settings: {
    ...state.settings,
    ...(changed === 'default' ? { defaultProvider: 'newer-provider' } : {
      lastPreferredModel: { schema: 'islemind.global-model-preference.v1' as const, providerId: 'newer-provider', model: 'newer-model' },
    }),
  } })))
  await act(() => durable())
  if (changed === 'default') expect(useSettingsStore.getState().settings.defaultProvider).toBe('newer-provider')
  else expect(useSettingsStore.getState().settings.lastPreferredModel).toMatchObject({ providerId: 'newer-provider', model: 'newer-model' })
  expect(onUse).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.modelSelected' }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
})

const liveProviderFields = [
  { label: 'providerSettings.name', original: 'Fixture connection', reviewed: 'Reviewed connection', next: 'Newer connection' },
  { label: 'providerSettings.baseUrl', original: 'https://example.test/v1', reviewed: 'https://reviewed.invalid/v1', next: 'https://newer.invalid/v1' },
] as const

it.each(liveProviderFields.flatMap(field => ['settingsWorkspace.reset', 'settingsWorkspace.reload'].flatMap(action =>
  [false, true].map(restored => ({ ...field, action, restored })))))(
  'rejects old live provider draft $action consent after editing $label in the same batch (restored: $restored)',
  async ({ label, original, reviewed, next, action, restored }) => {
    let approve!: (accepted: boolean) => void
    mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
    const screen = await render(<Panel initialView="connection" />)
    await fireEvent.changeText(screen.getByLabelText(label), reviewed)
    await act(async () => { mockEditorPresses[action](mockEditorPressEvent) })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await act(async () => {
      const field = screen.getByLabelText(label)
      field.props.onChangeText(next)
      if (restored) field.props.onChangeText(reviewed)
      approve(true)
      await Promise.resolve()
    })
    expect(screen.getByLabelText(label)).toHaveProp('value', restored ? reviewed : next)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockFlushProviders).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { mockEditorPresses[action](mockEditorPressEvent); await Promise.resolve() })
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText(label)).toHaveProp('value', original)
    expect(screen.queryByRole('button', { name: 'settingsWorkspace.reset' })).toBeNull()
    await screen.unmount()
  },
)

it.each(liveProviderFields.flatMap(field => [false, true].map(approved => ({ ...field, approved }))))(
  'reviews the first live provider draft in $label before same-batch route leave (approved: $approved)',
  async ({ label, original, next, approved }) => {
    mockConfirm.mockResolvedValueOnce(approved)
    const screen = await render(<SettingsEditBoundary><Panel initialView="connection" /></SettingsEditBoundary>)
    const action = { type: 'GO_BACK' }
    await act(async () => {
      screen.getByLabelText(label).props.onChangeText(next)
      mockRouteLeave({ data: { action } })
      await Promise.resolve()
    })
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockRouteDispatch).toHaveBeenCalledTimes(approved ? 1 : 0)
    expect(screen.getByLabelText(label)).toHaveProp('value', approved ? original : next)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockRemove).not.toHaveBeenCalled()
    await screen.unmount()
  },
)

it.each(liveProviderFields)('releases the live provider draft after restoring $label before a same-batch route leave', async ({ label, original, next }) => {
  const screen = await render(<SettingsEditBoundary><Panel initialView="connection" /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByLabelText(label), next)
  const action = { type: 'GO_BACK' }
  await act(async () => {
    screen.getByLabelText(label).props.onChangeText(original)
    mockRouteLeave({ data: { action } })
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockRouteDispatch).toHaveBeenCalledWith(action)
  expect(screen.getByLabelText(label)).toHaveProp('value', original)
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it.each([false, true])('rejects old live provider draft route consent after same-batch editing (restored: %s)', async restored => {
  let approve!: (accepted: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<SettingsEditBoundary><Panel initialView="connection" /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Reviewed connection')
  const action = { type: 'GO_BACK' }
  await act(async () => { mockRouteLeave({ data: { action } }) })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await act(async () => {
    const field = screen.getByLabelText('providerSettings.name')
    field.props.onChangeText('Newer connection')
    if (restored) field.props.onChangeText('Reviewed connection')
    approve(true)
    await Promise.resolve()
  })
  expect(mockRouteDispatch).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.name')).toHaveProp('value', restored ? 'Reviewed connection' : 'Newer connection')
  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => { mockRouteLeave({ data: { action } }); await Promise.resolve() })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockRouteDispatch).toHaveBeenCalledWith(action)
  expect(screen.getByLabelText('providerSettings.name')).toHaveProp('value', 'Fixture connection')
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it('uses the existing lifetime-bound discard guard for Reset and serializes it with Reload', async () => {
  let approve!: (value: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Unsaved reset draft')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.reset' }))
  const options = mockConfirm.mock.calls.at(-1)![0]
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.reload' }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await screen.unmount()
  await act(() => approve(true))
  expect(options.signal).toBeInstanceOf(AbortSignal)
  expect(options.signal.aborted).toBe(true)
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each([false, true])('ignores a retained connection toggle after a provider switch (return to first: %s)', async returnToFirst => {
  const first = { ...fixture(), enabled: true }
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  let action = screen.getByRole('switch', { name: /settingsUx.useConnection/ }).unstable_fiber
  while (action && action.elementType !== IsleToggle) action = action.return
  if (!action) throw Error('Connection toggle not found')
  const retainedPress = action.memoizedProps.onPress as () => void
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="connection" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  mockToast.mockClear()
  await act(async () => { retainedPress() })
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(1))
  expect(mockUpdate).toHaveBeenCalledWith(returnToFirst ? 'fixture' : 'second', { enabled: false }, expect.anything())
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDisabled' }))
})

it.each(['update', 'durability', 'durability-failure'] as const)('finishes an admitted connection toggle without stale feedback after a provider revisit during %s', async stage => {
  const first = { ...fixture(), enabled: true }
  const second = { ...first, id: 'second' }
  useSettingsStore.setState({ providers: [first, second] })
  let complete!: () => void
  if (stage === 'update') {
    mockUpdate.mockImplementationOnce(async (id: string, patch: Partial<AIProvider>) => {
      useSettingsStore.setState(state => ({ providers: state.providers.map(item => item.id === id ? { ...item, ...patch } : item) }))
      await new Promise<void>(resolve => { complete = resolve })
    })
  } else {
    mockFlushProviders.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      complete = stage === 'durability' ? resolve : () => reject(Error('synthetic retired durability failure'))
    }))
  }
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  await waitFor(() => expect(stage === 'update' ? mockUpdate : mockFlushProviders).toHaveBeenCalledTimes(1))
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="connection" />)
  await screen.rerender(<ApiKeyPanel provider={useSettingsStore.getState().providers[0]} expanded hideHeader initialView="connection" />)
  mockToast.mockClear()
  await act(() => complete())
  expect(mockUpdate).toHaveBeenCalledTimes(1)
  expect(mockFlushProviders).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().providers[0].enabled).toBe(false)
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByRole('switch', { name: /settingsUx.useConnection/ })).toBeEnabled()
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(3))
  expect(useSettingsStore.getState().providers[0].enabled).toBe(true)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.configurationSaved' }))
})

it('does not acknowledge a disabled connection before its provider metadata is durable', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), enabled: true }] })
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  const shown = useSettingsStore.getState().providers[0]
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  expect(mockUpdate).toHaveBeenCalledWith('fixture', { enabled: false }, { expectedProvider: shown, signal: expect.any(AbortSignal) })
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDisabled' }))
  const toggleDisabledDuringPersistence = screen.getByRole('switch', { name: /settingsUx.useConnection/ }).props.accessibilityState.disabled
  await act(() => durable())
  expect(toggleDisabledDuringPersistence).toBe(true)
  expect(screen.getByRole('switch', { name: /settingsUx.useConnection/ })).toBeEnabled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerDisabled' }))
  expect(mockProbe).not.toHaveBeenCalled()
})

it.each([
  [true, 'enabled'], [true, 'name'],
  [false, 'enabled'], [false, 'name'],
] as const)('reports a conflict when toggling from enabled=%s is superseded by a saved %s change', async (enabled, changed) => {
  useSettingsStore.setState({ providers: [{ ...fixture(), enabled }] })
  let durable!: () => void
  if (!enabled) mockFlushProviders.mockResolvedValueOnce(undefined)
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  const successTitle = enabled ? 'apiKeyPanel.providerDisabled' : 'providerSettings.configurationSaved'
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(enabled ? 1 : 2))
  expect(useSettingsStore.getState().providers[0].enabled).toBe(!enabled)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: successTitle }))
  await act(() => useSettingsStore.setState(state => ({ providers: state.providers.map(provider => ({ ...provider,
    ...(changed === 'enabled' ? { enabled } : { name: 'Newer connection name' }),
  })) })))
  const concurrent = useSettingsStore.getState().providers[0]
  await act(() => durable())
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: successTitle }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(useSettingsStore.getState().providers[0]).toEqual(concurrent)
  expect(mockUpdate).toHaveBeenCalledTimes(enabled ? 1 : 2)
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(mockProbe).not.toHaveBeenCalled()
})

it.each([true, false])('accepts newer runtime health while toggling from enabled=%s waits for persistence', async enabled => {
  useSettingsStore.setState({ providers: [{ ...fixture(), enabled }] })
  let durable!: () => void
  if (!enabled) mockFlushProviders.mockResolvedValueOnce(undefined)
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  await waitFor(() => expect(mockFlushProviders).toHaveBeenCalledTimes(enabled ? 1 : 2))
  await act(() => useSettingsStore.setState(state => ({ providers: state.providers.map(provider => ({ ...provider,
    credentialGroups: provider.credentialGroups?.map(group => ({ ...group, lastUsedAt: 20, lastFailureAt: 20, failureCount: 1 })),
  })) })))
  await act(() => durable())
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: enabled ? 'apiKeyPanel.providerDisabled' : 'providerSettings.configurationSaved' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(useSettingsStore.getState().providers[0].credentialGroups?.[0]).toMatchObject({ lastUsedAt: 20, failureCount: 1 })
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(mockProbe).not.toHaveBeenCalled()
})

it('does not enable a connection after the saved form waits across unmount', async () => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  await screen.unmount()
  await act(() => durable())
  expect(mockUpdate.mock.calls.some(([, patch]) => patch.enabled === true)).toBe(false)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.configurationSaved' }))
})

it('enables the saved connection using its post-save snapshot rather than stale render props', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByDisplayValue('Fixture connection'), 'Saved enabled connection')
  await fireEvent.press(screen.getByRole('switch', { name: /settingsUx.useConnection/ }))
  const call = mockUpdate.mock.calls.find(([, patch]) => patch.enabled === true)
  expect(call).toBeDefined()
  expect(call![2]).toMatchObject({
    expectedProvider: { name: 'Saved enabled connection', lastTestStatus: 'idle', enabled: false },
    signal: expect.any(AbortSignal),
  })
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.configurationSaved' }))
  expect(mockProbe).not.toHaveBeenCalled()
})

it('rejects a pending clipboard result after restoring the name in separate renders and permits a fresh paste', async () => {
  let complete: (text: string) => void = () => { throw new Error('Clipboard read has not started') }
  const pending = new Promise<string>(resolve => { complete = resolve })
  const importedAddress = 'https://stale-clipboard.invalid/v1'
  const text = JSON.stringify({ baseUrl: importedAddress, apiKey: 'synthetic-stale-clipboard-key' })
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockReturnValueOnce(pending).mockResolvedValue(text)
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(mockClipboardText).toHaveBeenCalledTimes(1))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Temporary clipboard name')
  expect(screen.getByLabelText('providerSettings.name')).toHaveProp('value', 'Temporary clipboard name')
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), fixture().name)
  expect(screen.getByLabelText('providerSettings.name')).toHaveProp('value', fixture().name)
  mockToast.mockClear()
  await act(async () => { complete(text); await pending })

  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', fixture().baseUrl)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', importedAddress))
  expect(mockClipboardText).toHaveBeenCalledTimes(2)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each([false, true])('rejects a pending clipboard result after same-batch name edits (restored: %s)', async restored => {
  let complete: (text: string) => void = () => { throw new Error('Clipboard read has not started') }
  const pending = new Promise<string>(resolve => { complete = resolve })
  const importedAddress = 'https://same-batch-clipboard.invalid/v1'
  const text = JSON.stringify({ baseUrl: importedAddress, apiKey: 'synthetic-same-batch-clipboard-key' })
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockReturnValueOnce(pending).mockResolvedValue(text)
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(mockClipboardText).toHaveBeenCalledTimes(1))
  const change = screen.getByLabelText('providerSettings.name').props.onChangeText
  mockToast.mockClear()
  await act(async () => {
    change('Current clipboard name')
    if (restored) change(fixture().name)
    complete(text)
    await pending
  })

  expect(screen.getByLabelText('providerSettings.name')).toHaveProp('value', restored ? fixture().name : 'Current clipboard name')
  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', fixture().baseUrl)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', importedAddress))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('merges the live replacement credential when typing and starting a clipboard paste in the same batch', async () => {
  const latestKey = 'synthetic-live-clipboard-key'
  const importedAddress = 'https://example.test/clipboard/v1'
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockResolvedValue(JSON.stringify({ baseUrl: importedAddress, models: ['fixture-model'],
    credentialGroups: [{ id: 'clipboard-duplicate', label: 'Imported clipboard duplicate', apiKey: latestKey }],
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'clipboard-duplicate' },
  }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: /^providerSettings\.replaceCredential/ }))
  const change = screen.getByLabelText(/^providerSettings\.replacementCredential/).props.onChangeText
  // Capture the actual operation rather than a native wrapper that can read later props.
  let action = screen.getByRole('button', { name: 'settings.pasteClipboard' }).unstable_fiber
  while (action && action.memoizedProps?.label !== 'settings.pasteClipboard') action = action.return
  if (!action) throw new Error('Clipboard action not found')
  const paste = action.memoizedProps.onPress as () => void
  await act(async () => { change(latestKey); paste() })

  await waitFor(() => expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', importedAddress))
  expect(screen.getByLabelText(/^providerSettings\.replacementCredential/)).toHaveProp('value', latestKey)
  expect(screen.queryByText('Imported clipboard duplicate')).toBeNull()
  expect(screen.getByTestId('provider-credential-preferred-key-a').props.accessibilityState.selected).toBe(true)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
})

it('does not read or apply clipboard contents after a late availability result on an unmounted editor', async () => {
  let available!: (value: boolean) => void
  mockClipboardHasText.mockReturnValueOnce(new Promise<boolean>(resolve => { available = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await screen.unmount()
  await act(() => available(true))
  expect(mockClipboardText).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardRead' }))
})

it.each([
  { stage: 'availability', returnToFirst: false },
  { stage: 'availability', returnToFirst: true },
  { stage: 'text', returnToFirst: false },
  { stage: 'text', returnToFirst: true },
])('discards clipboard $stage results after a provider switch (return to first: $returnToFirst) and allows retry', async ({ stage, returnToFirst }) => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  let complete!: () => void
  const pending = stage === 'availability'
    ? new Promise<boolean>(resolve => { complete = () => resolve(true) })
    : new Promise<string>(resolve => { complete = () => resolve(JSON.stringify({ baseUrl: 'https://obsolete-clipboard.invalid/v1', apiKey: 'synthetic-obsolete-clipboard-key' })) })
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockResolvedValue(JSON.stringify({ baseUrl: 'https://obsolete-clipboard.invalid/v1', apiKey: 'synthetic-obsolete-clipboard-key' }))
  if (stage === 'availability') mockClipboardHasText.mockReturnValueOnce(pending)
  else mockClipboardText.mockReturnValueOnce(pending)
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(stage === 'availability' ? mockClipboardHasText : mockClipboardText).toHaveBeenCalledTimes(1))
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="connection" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  mockToast.mockClear()
  await act(async () => { complete(); await pending })
  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', first.baseUrl)
  expect(mockClipboardText).toHaveBeenCalledTimes(stage === 'text' ? 1 : 0)
  expect(mockToast).not.toHaveBeenCalled()
  expect(mockUpdate).not.toHaveBeenCalled()

  const currentAddress = 'https://current-clipboard.invalid/v1'
  mockClipboardText.mockResolvedValueOnce(JSON.stringify({ baseUrl: currentAddress, apiKey: 'synthetic-current-clipboard-key' }))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', currentAddress))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
})

it.each([false, true])('ignores a retained clipboard handler after a provider switch (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second' }
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockResolvedValue(JSON.stringify({ baseUrl: 'https://obsolete-handler.invalid/v1', apiKey: 'synthetic-obsolete-handler-key' }))
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  // Retain the operation handler, not the native press wrapper that may read updated props.
  let action = screen.getByRole('button', { name: 'settings.pasteClipboard' }).unstable_fiber
  while (action && action.memoizedProps?.label !== 'settings.pasteClipboard') action = action.return
  if (!action) throw Error('Clipboard action not found')
  const retainedPress = action.memoizedProps.onPress as () => void
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="connection" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  await act(async () => { retainedPress() })
  expect(mockClipboardHasText).not.toHaveBeenCalled()
  expect(mockClipboardText).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', first.baseUrl)
})

it.each(['availability', 'text'])('allows clipboard retry after a failed %s read', async stage => {
  mockClipboardHasText.mockResolvedValue(true)
  mockClipboardText.mockResolvedValue(JSON.stringify({ baseUrl: 'https://retry-clipboard.invalid/v1', apiKey: 'synthetic-retry-clipboard-key' }))
  if (stage === 'availability') mockClipboardHasText.mockRejectedValueOnce(Error('Clipboard unavailable'))
  else mockClipboardText.mockRejectedValueOnce(Error('Clipboard unavailable'))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardReadFailed' })))
  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', fixture().baseUrl)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.pasteClipboard' }))
  await waitFor(() => expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', 'https://retry-clipboard.invalid/v1'))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardDetected' }))
})

it('does not start interface probing from a credential read completed after unmount', async () => {
  let hydrate!: (value: AIProvider) => void
  mockHydrate.mockReturnValueOnce(new Promise<AIProvider>(resolve => { hydrate = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  await screen.unmount()
  await act(() => hydrate({ ...fixture(), apiKey: 'local-probe-placeholder' }))
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.interfaceProbeDone' }))
})

it('passes the editor signal to explicit probing and discards a late result', async () => {
  allowedProbes = 1
  let complete!: (value: ReturnType<typeof getProviderPreset> & { presetId: typeof DEFAULT_PROVIDER_PRESET_ID; confidence: 'low'; reason: string; ok: boolean }) => void
  mockProbe.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe).toHaveBeenCalledTimes(1)
  const signal = mockProbe.mock.calls[0][1]?.signal
  await screen.unmount()
  await act(() => complete({ ...getProviderPreset(DEFAULT_PROVIDER_PRESET_ID), presetId: DEFAULT_PROVIDER_PRESET_ID, confidence: 'low', reason: 'local fixture', ok: true }))
  expect(signal).toBeInstanceOf(AbortSignal)
  expect(signal.aborted).toBe(true)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.interfaceProbeDone' }))
})

it.each([false, true])('probe visit: ignores a retained interface action after switching providers (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second', name: 'Second connection' }
  useSettingsStore.setState({ providers: [first, second] })
  mockHydrate.mockImplementation(async (id: string) => {
    const current = useSettingsStore.getState().providers.find(provider => provider.id === id)
    return current && { ...current, credentialGroups: current.credentialGroups?.map(group => ({ ...group, apiKey: 'probe-' + id })) }
  })
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  const retainedProbe = mockEditorPresses['apiKeyPanel.detectInterface']
  expect(retainedProbe).toEqual(expect.any(Function))
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="advanced" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  mockHydrate.mockClear()
  mockToast.mockClear()
  await act(() => retainedProbe(mockEditorPressEvent))
  expect(mockHydrate).not.toHaveBeenCalled()
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockToast).not.toHaveBeenCalled()
  allowedProbes++
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[0][0]).toMatchObject({ name: returnToFirst ? first.name : second.name, apiKey: 'probe-' + (returnToFirst ? first.id : second.id) })
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each([
  { phase: 'hydrate', outcome: 'resolve', returnToFirst: false },
  { phase: 'hydrate', outcome: 'reject', returnToFirst: true },
  { phase: 'probe', outcome: 'resolve', returnToFirst: true },
  { phase: 'probe', outcome: 'reject', returnToFirst: false },
] as const)('probe visit: discards a retired $phase $outcome (return to first: $returnToFirst)', async ({ phase, outcome, returnToFirst }) => {
  const first = fixture()
  const second = { ...first, id: 'second', name: 'Second connection' }
  useSettingsStore.setState({ providers: [first, second] })
  mockHydrate.mockImplementation(async (id: string) => {
    const current = useSettingsStore.getState().providers.find(provider => provider.id === id)
    return current && { ...current, credentialGroups: current.credentialGroups?.map(group => ({ ...group, apiKey: 'probe-' + id })) }
  })
  let finish!: (value: object) => void
  let reject!: (error: Error) => void
  const deferred = new Promise<object>((resolve, fail) => { finish = resolve; reject = fail })
  if (phase === 'hydrate') mockHydrate.mockReturnValueOnce(deferred)
  else { allowedProbes++; mockProbe.mockReturnValueOnce(deferred) }
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(phase === 'hydrate' ? mockHydrate : mockProbe).toHaveBeenCalledTimes(1)
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="advanced" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  mockToast.mockClear()
  await act(() => {
    if (outcome === 'reject') reject(Error('Retired interface request failed'))
    else finish(phase === 'hydrate'
      ? { ...first, credentialGroups: first.credentialGroups?.map(group => ({ ...group, apiKey: 'probe-old-visit' })) }
      : { ok: true, presetId: 'anthropic', wireProtocol: 'anthropic-compatible', confidence: 'medium', reason: 'retired fixture' })
  })
  expect(mockProbe).toHaveBeenCalledTimes(phase === 'probe' ? 1 : 0)
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(screen.getByTestId('provider-connection-name').props.value).toBe(returnToFirst ? first.name : second.name)
  await openInterfaceProbe(screen)
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })).toBeChecked()
  allowedProbes++
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockHydrate).toHaveBeenLastCalledWith(returnToFirst ? first.id : second.id, { signal: expect.any(AbortSignal) })
  expect(mockProbe.mock.calls.at(-1)?.[0]).toMatchObject({ name: returnToFirst ? first.name : second.name })
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('probe visit: uses live interface input when typing and probing in the same batch', async () => {
  mockProbe.mockResolvedValueOnce({ ok: true, presetId: DEFAULT_PROVIDER_PRESET_ID, wireProtocol: 'openai-compatible', confidence: 'medium', reason: 'live fixture' })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  const changeName = screen.getByTestId('provider-connection-name').props.onChangeText as (value: string) => void
  const changeAddress = screen.getByLabelText('providerSettings.baseUrl').props.onChangeText as (value: string) => void
  const changeKey = screen.getByLabelText('providerSettings.tokens').props.onChangeText as (value: string) => void
  await openInterfaceProbe(screen)
  const probe = mockEditorPresses['apiKeyPanel.detectInterface']
  expect(probe).toEqual(expect.any(Function))
  const reads = mockHydrate.mock.calls.length
  allowedProbes++
  await act(() => {
    changeName('Anthropic relay')
    changeAddress('https://fresh-probe.example/v1')
    changeKey('sk-live-interface')
    probe(mockEditorPressEvent)
  })
  expect(mockProbe).toHaveBeenCalledWith({ name: 'Anthropic relay', baseUrl: 'https://fresh-probe.example/v1', apiKey: 'sk-live-interface' }, { signal: expect.any(AbortSignal) })
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  expect(mockHydrate).toHaveBeenCalledTimes(reads)
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each(['hydrate', 'probe'] as const)('probe visit: preserves a newer draft while %s is pending and allows a fresh retry', async phase => {
  const screen = await render(<Panel initialView="connection" />)
  const changeAddress = screen.getByLabelText('providerSettings.baseUrl').props.onChangeText as (value: string) => void
  await openInterfaceProbe(screen)
  let finish!: (value: object) => void
  const deferred = new Promise<object>(resolve => { finish = resolve })
  if (phase === 'hydrate') mockHydrate.mockReturnValueOnce(deferred)
  else { allowedProbes++; mockProbe.mockReturnValueOnce(deferred) }
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  const nextAddress = 'https://example.test/changed/v1'
  await act(() => changeAddress(nextAddress))
  mockToast.mockClear()
  await act(() => finish(phase === 'hydrate'
    ? { ...fixture(), credentialGroups: fixture().credentialGroups?.map(group => ({ ...group, apiKey: 'probe-old-input' })) }
    : { ok: true, presetId: 'anthropic', wireProtocol: 'anthropic-compatible', confidence: 'medium', reason: 'old input' }))
  expect(mockProbe).toHaveBeenCalledTimes(phase === 'probe' ? 1 : 0)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.interfaceProbeDone', tone: 'mint' }))
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })).toBeChecked()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(screen.getByLabelText('providerSettings.baseUrl').props.value).toBe(nextAddress)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  allowedProbes++
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls.at(-1)?.[0]).toMatchObject({ baseUrl: nextAddress })
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('probe visit: uses the live credential preference when selecting and probing in the same batch', async () => {
  const groups = [
    { id: 'key-a', label: 'Key A', enabled: true, apiKey: '' },
    { id: 'key-b', label: 'Key B', enabled: true, apiKey: '' },
  ]
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: groups }] })
  mockHydrate.mockImplementation(async () => ({ ...fixture(), credentialGroups: groups.map(group => ({ ...group, apiKey: 'probe-' + group.id })) }))
  const screen = await render(<Panel initialView="connection" />)
  const prefer = mockEditorPresses['provider-credential-preferred-key-b']
  expect(prefer).toEqual(expect.any(Function))
  await openInterfaceProbe(screen)
  const probe = mockEditorPresses['apiKeyPanel.detectInterface']
  allowedProbes++
  await act(() => { prefer(mockEditorPressEvent); probe(mockEditorPressEvent) })
  expect(mockProbe.mock.calls[0]?.[0].apiKey).toBe('probe-key-b')
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('probe visit: keeps the saved key private after a same-batch origin change', async () => {
  const screen = await render(<Panel initialView="connection" />)
  const changeAddress = screen.getByLabelText('providerSettings.baseUrl').props.onChangeText as (value: string) => void
  await openInterfaceProbe(screen)
  const probe = mockEditorPresses['apiKeyPanel.detectInterface']
  const reads = mockHydrate.mock.calls.length
  mockToast.mockClear()
  await act(() => { changeAddress('https://fresh-probe.example/v1'); probe(mockEditorPressEvent) })
  expect(mockHydrate).toHaveBeenCalledTimes(reads)
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'apiKeyPanel.probeNewOriginKey:https://fresh-probe.example' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('probe visit: keeps an admitted model sync busy when an idle probe action is retained', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), lastTestStatus: 'idle' }] })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  allowedSyncs++
  mockSync.mockImplementationOnce(async () => { await pending; return { synced: true } })
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  const probe = mockEditorPresses['apiKeyPanel.detectInterface']
  expect(probe).toEqual(expect.any(Function))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.fetchModelsAndTest' }))
  await waitFor(() => expect(mockSync).toHaveBeenCalledTimes(1))
  const reads = mockHydrate.mock.calls.length
  try {
    expect(screen.getByRole('button', { name: 'apiKeyPanel.fetchAndTestStarted', includeHiddenElements: true })).toBeDisabled()
    await act(() => probe(mockEditorPressEvent))
    expect(mockHydrate).toHaveBeenCalledTimes(reads)
    expect(mockProbe).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'apiKeyPanel.fetchAndTestStarted', includeHiddenElements: true })).toBeDisabled()
  } finally {
    await act(async () => { finish(); await pending })
  }
})

it.each([false, true])('preset visit: ignores a retained preset suggestion after switching providers (return to first: %s)', async returnToFirst => {
  const first = fixture()
  const second = { ...first, id: 'second', name: 'Second connection' }
  useSettingsStore.setState({ providers: [first, second] })
  const screen = await render(<ApiKeyPanel provider={first} expanded hideHeader initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Anthropic relay')
  await openInterfaceProbe(screen)
  const accept = mockEditorPresses['apiKeyPanel.applyDetection']
  expect(accept).toEqual(expect.any(Function))
  await screen.rerender(<ApiKeyPanel provider={second} expanded hideHeader initialView="advanced" />)
  if (returnToFirst) await screen.rerender(<ApiKeyPanel provider={first} expanded hideHeader initialView="advanced" />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  const currentAddress = screen.getByLabelText('providerSettings.baseUrl').props.value
  const currentName = screen.getByLabelText('providerSettings.name').props.value
  mockToast.mockClear()
  await act(() => accept(mockEditorPressEvent))
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.baseUrl').props.value).toBe(currentAddress)
  expect(screen.getByLabelText('providerSettings.name').props.value).toBe(currentName)
  await openInterfaceProbe(screen)
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })).toBeChecked()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each(['name', 'address', 'credential'] as const)('preset visit: rejects a changed suggestion after same-batch %s input', async property => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Anthropic relay')
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  const field = property === 'name' ? screen.getByTestId('provider-connection-name')
    : screen.getByLabelText(property === 'address' ? 'providerSettings.baseUrl' : 'providerSettings.tokens')
  const change = field.props.onChangeText as (value: string) => void
  await openInterfaceProbe(screen)
  const accept = mockEditorPresses['apiKeyPanel.applyDetection']
  expect(accept).toEqual(expect.any(Function))
  mockToast.mockClear()
  const value = property === 'name' ? 'OpenAI relay' : property === 'address' ? 'https://changed-advice.example/v1' : 'sk-new-advice-input'
  await act(() => { change(value); accept(mockEditorPressEvent) })
  expect(mockToast).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(screen.getByLabelText(property === 'name' ? 'providerSettings.name' : property === 'address' ? 'providerSettings.baseUrl' : 'providerSettings.tokens').props.value).toBe(value)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })).toBeChecked()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('preset visit: ignores an unmounted preset suggestion', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Anthropic relay')
  await openInterfaceProbe(screen)
  const accept = mockEditorPresses['apiKeyPanel.applyDetection']
  expect(accept).toEqual(expect.any(Function))
  await screen.unmount()
  mockToast.mockClear()
  await act(() => accept(mockEditorPressEvent))
  expect(mockToast).not.toHaveBeenCalled()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it.each([false, true])('preset visit: retires a manually dismissed suggestion (same batch: %s)', async sameBatch => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Anthropic relay')
  await openInterfaceProbe(screen)
  const accept = mockEditorPresses['apiKeyPanel.applyDetection']
  const select = mockEditorPresses['provider-protocol-openai-compatible']
  expect(accept).toEqual(expect.any(Function))
  expect(select).toEqual(expect.any(Function))
  if (sameBatch) {
    await act(() => { select(mockEditorPressEvent); mockToast.mockClear(); accept(mockEditorPressEvent) })
  } else {
    await fireEvent.press(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' }))
    expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
    mockToast.mockClear()
    await act(() => accept(mockEditorPressEvent))
  }
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })).toBeChecked()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('preset visit: does not revive a suggestion matched by a later saved connection', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Anthropic relay')
  await openInterfaceProbe(screen)
  const accept = mockEditorPresses['apiKeyPanel.applyDetection']
  expect(accept).toEqual(expect.any(Function))
  await act(() => useSettingsStore.setState(state => ({ providers: state.providers.map(provider => ({ ...provider, name: 'Anthropic relay' })) })))
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  mockToast.mockClear()
  await act(() => accept(mockEditorPressEvent))
  expect(mockToast).not.toHaveBeenCalled()
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })).toBeChecked()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('stages compatibility changes and persists the shown configuration only after explicit save', async () => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  const shown = useSettingsStore.getState().providers[0]
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.clientCompatibility.islemind' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ clientCompatibilityProfile: 'islemind' })
  expect(mockUpdate.mock.calls[0]?.[2]).toEqual({ expectedProvider: shown, signal: expect.any(AbortSignal), preserveCredentialHealth: true })
  expect(mockFlushProviders).toHaveBeenCalledTimes(1)
  await screen.unmount()
  await act(() => durable())
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.configurationSaved' }))
  expect(mockProbe).not.toHaveBeenCalled()
})

it('toggles capability declarations with Web Space and mouse while ignoring repeated or prevented keys', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const screen = await render(<Panel />)
  try {
    await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
    await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
    await fireEvent.press(screen.getByRole('button', { name: /apiKeyPanel.capabilityMatrix\./ }))
    const capability = () => screen.getByRole('checkbox', { name: 'apiKeyPanel.capability.nativeTools' })
    const preventDefault = jest.fn()
    const stopPropagation = jest.fn()
    expect(capability()).not.toBeChecked()

    await fireEvent(capability(), 'keyDown', { key: ' ', preventDefault, stopPropagation })
    expect(capability()).toBeChecked()
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)

    await fireEvent(capability(), 'keyDown', { key: ' ', repeat: true, preventDefault, stopPropagation })
    expect(capability()).toBeChecked()
    expect(preventDefault).toHaveBeenCalledTimes(2)
    expect(stopPropagation).toHaveBeenCalledTimes(2)

    await fireEvent(capability(), 'keyDown', { key: ' ', defaultPrevented: true, preventDefault, stopPropagation })
    expect(capability()).toBeChecked()
    expect(preventDefault).toHaveBeenCalledTimes(2)
    expect(stopPropagation).toHaveBeenCalledTimes(2)

    await fireEvent(capability(), 'keyDown', { key: 'Spacebar', preventDefault, stopPropagation })
    expect(capability()).not.toBeChecked()
    expect(preventDefault).toHaveBeenCalledTimes(3)
    expect(stopPropagation).toHaveBeenCalledTimes(3)

    await fireEvent.press(capability())
    expect(capability()).toBeChecked()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockFlushProviders).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().providers[0].capabilities?.nativeTools).not.toBe(true)
  } finally {
    await screen.unmount()
    platform.restore()
  }
})

it('stages capability declarations without tool grants and acknowledges only the durable save', async () => {
  let durable!: () => void
  mockFlushProviders.mockReturnValueOnce(new Promise<void>(resolve => { durable = resolve }))
  const screen = await render(<Panel />)
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
  await fireEvent.press(screen.getByRole('button', { name: /apiKeyPanel.capabilityMatrix\./ }))
  const shown = useSettingsStore.getState().providers[0]
  const settingsBefore = useSettingsStore.getState().settings
  expect(screen.getByText('apiKeyPanel.nativeToolsDeclarationHint')).toBeTruthy()
  await fireEvent.press(screen.getByRole('checkbox', { name: 'apiKeyPanel.capability.nativeTools' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(mockFlushProviders).not.toHaveBeenCalled()
  expect(screen.getByRole('checkbox', { name: 'apiKeyPanel.capability.nativeTools' }).props.accessibilityState.checked).toBe(true)
  expect(useSettingsStore.getState().providers[0]).toBe(shown)
  expect(useSettingsStore.getState().settings).toEqual(settingsBefore)
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate).toHaveBeenCalledWith('fixture', expect.objectContaining({ capabilities: expect.objectContaining({ nativeTools: true }) }), {
    expectedProvider: shown, signal: expect.any(AbortSignal), preserveCredentialHealth: true,
  })
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved:Fixture connection' }))
  await act(() => durable())
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.providerSaved:Fixture connection' })))
  expect(useSettingsStore.getState().providers[0].capabilities?.nativeTools).toBe(true)
  expect(useSettingsStore.getState().settings).toEqual(settingsBefore)
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(onUse).not.toHaveBeenCalled()
  expect(mockProbe).not.toHaveBeenCalled()
})


async function openInterfaceProbe(screen: Awaited<ReturnType<typeof render>>) {
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  await fireEvent.press(screen.getByTestId('provider-advanced-connection-toggle'))
}

it('exposes a named protocol group and stages the Web keyboard choice without a probe or save', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const screen = await render(<Panel />)
  try {
    await openInterfaceProbe(screen)
    const group = screen.getByTestId('provider-protocol')
    const openai = () => screen.getByRole('radio', { name: 'providerSettings.protocol.openai-compatible' })
    const anthropic = () => screen.getByRole('radio', { name: 'providerSettings.protocol.anthropic-compatible' })
    expect(group).toHaveProp('accessibilityRole', 'radiogroup')
    expect(group).toHaveProp('accessibilityLabel', 'providerSettings.protocol.title')
    expect(openai()).toBeChecked()
    expect(openai()).toHaveProp('tabIndex', 0)
    expect(anthropic()).toHaveProp('tabIndex', -1)
    const focus = [jest.fn(), jest.fn()]
    const preventDefault = jest.fn()
    await fireEvent(group, 'keyDown', { key: 'End', preventDefault,
      currentTarget: { querySelectorAll: () => focus.map(run => ({ focus: run })) } })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(focus[0]).not.toHaveBeenCalled()
    expect(focus[1]).toHaveBeenCalledTimes(1)
    expect(openai()).not.toBeChecked()
    expect(anthropic()).toBeChecked()
    expect(anthropic()).toHaveProp('tabIndex', 0)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockProbe).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    platform.restore()
  }
})

it('keeps a saved protocol authoritative when the connection name suggests another provider', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), name: 'OpenAI relay', presetId: DEFAULT_PROVIDER_PRESET_ID, wireProtocol: 'anthropic-compatible' }] })
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.anthropic-compatible' })).toBeChecked()
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it('builds an explicit preset suggestion from the edited name and saves it only after acceptance', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'Anthropic relay')
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.applyDetection' }))
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ name: 'Anthropic relay', presetId: 'anthropic', type: 'anthropic' })
  await screen.unmount()
})

it('keeps a manual protocol choice when the address is edited and suppresses the accepted identity suggestion', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'OpenAI relay')
  await openInterfaceProbe(screen)
  expect(screen.getByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeTruthy()
  await fireEvent.press(screen.getByRole('radio', { name: 'providerSettings.protocol.anthropic-compatible' }))
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://other.example/v1')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ wireProtocol: 'anthropic-compatible', baseUrl: 'https://other.example/v1' })
  await screen.unmount()
})

it('clears heuristic advice after a successful probe and after saving and reopening the connection', async () => {
  allowedProbes = 1
  mockProbe.mockResolvedValueOnce({ ok: true, presetId: DEFAULT_PROVIDER_PRESET_ID, wireProtocol: 'anthropic-compatible', confidence: 'medium', reason: 'fixture' })
  let screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.name'), 'OpenAI relay')
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.anthropic-compatible' })).toBeChecked()
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  await screen.unmount()
  screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  expect(screen.getByRole('radio', { name: 'providerSettings.protocol.anthropic-compatible' })).toBeChecked()
  await screen.unmount()
})

it('does not offer an unrecognized address as a confirmed preset suggestion', async () => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://unknown.example/v1')
  await openInterfaceProbe(screen)
  expect(screen.queryByRole('button', { name: 'apiKeyPanel.applyDetection' })).toBeNull()
  expect(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' })).toBeEnabled()
  await screen.unmount()
})

it.each(['https://other.invalid/v1', 'https://example.test:9443/v1', 'http://example.test/v1'])('does not probe a new origin with a saved credential: %s', async address => {
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), address)
  await openInterfaceProbe(screen)
  const reads = mockHydrate.mock.calls.length
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockHydrate).toHaveBeenCalledTimes(reads)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: `apiKeyPanel.probeNewOriginKey:${new URL(address).origin}` }))
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it('uses the stored key when only the path changes, and uses only the new draft key at another origin', async () => {
  allowedProbes = 2
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://example.test:443/relay/v1')
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[0][0]).toMatchObject({ baseUrl: 'https://example.test:443/relay/v1', apiKey: 'fixture-only-key-a' })

  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://other.invalid/v1')
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'sk-new-origin-only')
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  const reads = mockHydrate.mock.calls.length
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[1][0]).toMatchObject({ baseUrl: 'https://other.invalid/v1', apiKey: 'sk-new-origin-only' })
  expect(mockHydrate).toHaveBeenCalledTimes(reads)
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it('requires approval of the exact new origin before saving with a retained key, even if it is paused', async () => {
  const shown = { ...fixture(), credentialGroups: [{ ...fixture().credentialGroups![0], enabled: false }] }
  useSettingsStore.setState({ providers: [shown] })
  const screen = await render(<Panel initialView="connection" />)
  const address = 'https://other.invalid:9443/relay/v1?fixture=nonpublic'
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), address)
  const save = () => screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' })
  await fireEvent.press(save())

  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({
    title: 'apiKeyPanel.confirmOriginChange', message: 'apiKeyPanel.confirmOriginChangeMessage:https://other.invalid:9443',
    signal: expect.any(AbortSignal),
  }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0]).toBe(shown)
  expect(screen.getByLabelText('providerSettings.baseUrl')).toHaveProp('value', address)

  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(save())
  expect(mockUpdate).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().providers[0]).toMatchObject({ baseUrl: address, credentialGroups: shown.credentialGroups })
  expect(mockProbe).not.toHaveBeenCalled()
  await screen.unmount()
})

it('discarding a stale address approval prevents replacing a changed connection', async () => {
  let approve!: (value: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { approve = resolve }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://other.invalid/v1')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  const concurrent = { ...fixture(), baseUrl: 'https://elsewhere.invalid/v1' }
  await act(() => useSettingsStore.setState({ providers: [concurrent] }))
  await act(() => approve(true))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0]).toBe(concurrent)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  await screen.unmount()
})

it('does not require address approval when the old connection has no stored credentials', async () => {
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: [] }] })
  mockHydrate.mockImplementation(async () => useSettingsStore.getState().providers[0])
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://new.invalid/v1')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0].baseUrl).toBe('https://new.invalid/v1')
  await screen.unmount()
})

it('uses the built-in default origin for a saved provider with no explicit address', async () => {
  allowedProbes = 1
  useSettingsStore.setState({ providers: [{ ...fixture(), type: 'anthropic', presetId: 'anthropic', baseUrl: undefined }] })
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://api.anthropic.com/relay/v1')
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[0]?.[0]).toMatchObject({ baseUrl: 'https://api.anthropic.com/relay/v1', apiKey: 'fixture-only-key-a' })
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().providers[0].baseUrl).toBe('https://api.anthropic.com/relay/v1')
  await screen.unmount()
})

it.each([
  ['custom-endpoint', 'anthropic', undefined, 'claude-code', 'codex-cli'],
  ['anthropic', 'custom-endpoint', 'openai-compatible', 'codex-cli', 'claude-code'],
  ['google', 'custom-endpoint', 'anthropic-compatible', 'claude-code', 'codex-cli'],
  ['anthropic', 'google', undefined, 'islemind', 'claude-code'],
] as const)('uses the detected draft type for client profiles from %s to %s', async (from, to, protocol, expected, absent) => {
  allowedProbes = 1
  useSettingsStore.setState({ providers: [{ ...fixture(), type: getProviderPreset(from).type, presetId: from }] })
  mockProbe.mockResolvedValueOnce({ ok: true, presetId: to, wireProtocol: protocol, confidence: 'high', reason: 'fixture' })
  let screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(screen.queryByRole('button', { name: 'providerSettings.clientCompatibility.' + absent })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.clientCompatibility.' + expected }))
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ presetId: to, type: getProviderPreset(to).type, clientCompatibilityProfile: expected })
  await screen.unmount()
  screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  expect(screen.getByRole('button', { name: 'providerSettings.clientCompatibility.' + expected }).props.accessibilityState.selected).toBe(true)
  expect(screen.queryByRole('button', { name: 'providerSettings.clientCompatibility.' + absent })).toBeNull()
  await screen.unmount()
})

it('updates compatible client choices immediately after choosing a vendor preset manually', async () => {
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: /apiKeyPanel.advancedInterfaceSettings/ }))
  await fireEvent.press(screen.getByRole('button', { name: 'Anthropic' }))
  expect(screen.queryByRole('button', { name: 'providerSettings.clientCompatibility.codex-cli' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.clientCompatibility.claude-code-desktop' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.save' }))
  expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ presetId: 'anthropic', type: 'anthropic', clientCompatibilityProfile: 'claude-code-desktop' })
  await screen.unmount()
})

it('keeps a detected normalized address in the draft until explicit save', async () => {
  allowedProbes = 1
  mockProbe.mockResolvedValueOnce({ ok: true, presetId: 'anthropic', confidence: 'high', reason: 'local fixture', baseUrl: 'https://api.anthropic.com/v1' })
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  expect(screen.getByLabelText('providerSettings.baseUrl').props.value).toBe('https://api.anthropic.com/v1')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsSubsystem.saveChoose' }))
  expect(mockUpdate.mock.calls[0]?.[1]).toMatchObject({ presetId: 'anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' })
  await screen.unmount()
})

it('probes with the preferred draft key even when another saved key is first', async () => {
  allowedProbes = 1
  const groups = [
    { id: 'key-a', label: 'Key A', enabled: true, apiKey: '' },
    { id: 'key-b', label: 'Key B', enabled: true, apiKey: '' },
  ]
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: groups }] })
  mockHydrate.mockImplementation(async () => ({ ...useSettingsStore.getState().providers[0], apiKey: 'legacy-unused',
    credentialGroups: groups.map(g => ({ ...g, apiKey: 'probe-' + g.id })) }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByTestId('provider-credential-preferred-key-b'))
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[0][0].apiKey).toBe('probe-key-b')
  expect(mockHydrate).toHaveBeenLastCalledWith('fixture', { signal: expect.any(AbortSignal) })
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it('skips a locally disabled key and disables probing when every draft key is off', async () => {
  allowedProbes = 1
  const groups = [
    { id: 'key-a', label: 'Key A', enabled: true, apiKey: '' },
    { id: 'key-b', label: 'Key B', enabled: true, apiKey: '' },
  ]
  useSettingsStore.setState({ providers: [{ ...fixture(), credentialGroups: groups }] })
  mockHydrate.mockImplementation(async () => ({ ...useSettingsStore.getState().providers[0], apiKey: 'legacy-unused',
    credentialGroups: groups.map(g => ({ ...g, apiKey: 'probe-' + g.id })) }))
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(within(screen.getByTestId('provider-credential-key-a')).getByRole('button', { name: /^apiKeyPanel\.disableCredential · / }))
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[0][0].apiKey).toBe('probe-key-b')
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceConnection' }))
  await fireEvent.press(within(screen.getByTestId('provider-credential-key-b')).getByRole('button', { name: /^apiKeyPanel\.disableCredential · / }))
  await fireEvent.press(screen.getByRole('tab', { name: 'apiKeyPanel.workspaceAdvanced' }))
  expect(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' })).toBeDisabled()
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

it('does not substitute a legacy primary for explicit groups with missing stored credentials', async () => {
  mockHydrate.mockImplementation(async () => ({ ...fixture(), apiKey: 'legacy-unused' }))
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.interfaceProbeDone', message: 'apiKeyPanel.probeKeyUnavailable' }))
  await screen.unmount()
})

it('rejects a late interface result after another editor changes the connection', async () => {
  allowedProbes = 1
  mockHydrate.mockImplementation(async () => ({ ...fixture(), credentialGroups: [{ ...fixture().credentialGroups![0], apiKey: 'probe-key' }] }))
  let complete!: (value: object) => void
  mockProbe.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  await act(() => useSettingsStore.setState(state => ({ providers: state.providers.map(p => ({ ...p, baseUrl: 'https://changed.invalid/v1' })) })))
  await act(() => complete({ presetId: DEFAULT_PROVIDER_PRESET_ID, wireProtocol: 'anthropic-compatible', ok: true, confidence: 'medium', reason: 'fixture' }))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'apiKeyPanel.interfaceProbeDone', tone: 'mint' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})


it('blocks dispatch if the stored connection changes during credential reading', async () => {
  let complete!: (value: AIProvider) => void
  mockHydrate.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  const screen = await render(<Panel />)
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  await act(() => useSettingsStore.setState(state => ({ providers: state.providers.map(p => ({ ...p, baseUrl: 'https://changed.invalid/v1' })) })))
  await act(() => complete({ ...fixture(), credentialGroups: [{ ...fixture().credentialGroups![0], apiKey: 'probe-key' }] }))
  expect(mockProbe).not.toHaveBeenCalled()
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.conflict' }))
  await screen.unmount()
})

it('uses a newly entered draft key without reading old credentials or saving it', async () => {
  allowedProbes = 1
  const screen = await render(<Panel initialView="connection" />)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.addTokens' }))
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'sk-probe-draft')
  const reads = mockHydrate.mock.calls.length
  await openInterfaceProbe(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'apiKeyPanel.detectInterface' }))
  expect(mockProbe.mock.calls[0][0].apiKey).toBe('sk-probe-draft')
  expect(mockHydrate).toHaveBeenCalledTimes(reads)
  expect(mockUpdate).not.toHaveBeenCalled()
  await screen.unmount()
})

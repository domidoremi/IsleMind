import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { BackHandler, Platform } from 'react-native'
import { router } from 'expo-router'
import { RoutingPlansContent } from './RoutingPlansScreen'
import { useSettingsStore } from '@/store/settingsStore'
import type { AIProvider } from '@/types/providerContracts'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence, type SettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { MAX_MODEL_ROUTING_GROUP_MEMBERS, MAX_MODEL_ROUTING_PLANS, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { IsleButtonProps } from '@/components/ui/isle'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
let mockRouteFocused = true
let mockCopyPress: (() => void) | undefined
let mockRetryPress: (() => void) | undefined
const mockConfirm = jest.fn(async (_options?: { signal?: AbortSignal }) => false)
jest.mock('expo-router', () => ({
  router: { canGoBack: () => false, replace: jest.fn(), push: jest.fn(), dismissTo: jest.fn() },
  useNavigationContainerRef: () => ({ getRootState: () => undefined }),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => mockRouteFocused ? effect() : undefined, [effect, mockRouteFocused]),
}))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children, title, onBack }: any) => {
  const { View, Pressable, Text } = jest.requireActual('react-native')
  return <View><Text accessibilityRole="header">{title}</Text><Pressable accessibilityRole="button" accessibilityLabel="common.back" onPress={onBack} />{children}</View>
} }))
jest.mock('@/hooks/useAppUpdateBlocker', () => ({ useAppUpdateBlocker: () => undefined }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/PageFeedback', () => ({ PageFeedbackBoundary: ({ children }: any) => children }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable: MockPressable, Text, TextInput } = jest.requireActual('react-native')
  return { useIsleDialog: () => ({ confirm: mockConfirm }), IslePressable: MockPressable, IsleButton: ({ label, accessibilityLabel, accessibilityState, onPress, disabled, testID }: { label: string; accessibilityLabel?: string; accessibilityState?: IsleButtonProps['accessibilityState']; onPress: () => void; disabled?: boolean; testID?: string }) => {
    if (testID === 'routing-save-as-new' && !disabled) mockCopyPress = onPress
    if (label === 'common.retry' && !disabled) mockRetryPress = onPress
    return <MockPressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} accessibilityState={accessibilityState} testID={testID}><Text>{label}</Text></MockPressable>
  },
    IsleInput: ({ inputStyle, ...props }: any) => <TextInput {...props} style={inputStyle} /> }
})
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: ({ children, role, ...props }: any) => {
  const { View } = jest.requireActual('react-native')
  return <View {...props}>{children}</View>
} }))
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: {}, withProviderModelAvailabilityChanges: async (_ids: string[], mutate: () => Promise<unknown>) => mutate() }))
const initial = useSettingsStore.getState()
const providers: AIProvider[] = ['a', 'b'].map(id => ({ id, name: id, type: 'openai', enabled: true, apiKey: '', models: ['gpt-4o-mini'], manualModels: ['gpt-4o-mini'] }))
const backEvent = { type: 'hardwareBackPress', timeStamp: 1 }
let save: jest.Mock
let persistence: SettingsStorePersistence
beforeEach(() => {
  mockRouteFocused = true
  mockCopyPress = undefined
  mockRetryPress = undefined
  jest.clearAllMocks()
  mockConfirm.mockReset().mockResolvedValue(false)
  save = jest.fn(async () => undefined)
  persistence = { settings: { load: async () => null, save }, providers: { load: async () => [], save: async () => undefined } }
  bindSettingsStorePersistence(persistence)
  useSettingsStore.setState({ ...initial, providers, settings: { ...initial.settings, modelRoutingPlans: [] } }, true)
})
afterEach(async () => {
  await flushPersistedSettings().catch(() => undefined)
  releaseSettingsStorePersistence(persistence)
  useSettingsStore.setState(initial, true)
  jest.restoreAllMocks()
})
async function fill(view: Awaited<ReturnType<typeof render>>) {
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Research')
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  await fireEvent.press(view.getByTestId('routing-target-a-gpt-4o-mini'))
  await fireEvent.press(view.getByTestId('routing-choose-backup'))
  await fireEvent.press(view.getByTestId('routing-target-b-gpt-4o-mini'))
}

it('gives Android back ownership only to the visible routing page and restores the same unsaved draft on return', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, callback) => {
    listeners.add(callback)
    return { remove: () => listeners.delete(callback) }
  })
  mockRouteFocused = false
  const view = await render(<RoutingPlansContent />)
  expect(listeners.size).toBe(0)
  mockRouteFocused = true
  await view.rerender(<RoutingPlansContent />)
  expect(listeners.size).toBe(1)
  await fill(view)
  const input = view.getByTestId('routing-name')
  mockRouteFocused = false
  await view.rerender(<RoutingPlansContent />)
  expect(listeners.size).toBe(0)
  expect(view.queryByText('routing.unsaved')).toBeNull()
  mockRouteFocused = true
  await view.rerender(<RoutingPlansContent />)
  expect(view.getByTestId('routing-name')).toBe(input)
  expect(input.props.value).toBe('Research')
  expect(listeners.size).toBe(1)
  await act(() => { expect([...listeners][0](backEvent)).toBe(true) })
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: 'settingsWorkspace.keepEditing', confirmLabel: 'settingsWorkspace.discard' }))
  expect(router.replace).not.toHaveBeenCalled()
  expect(view.getByTestId('routing-name')).toBe(input)
  expect(save).not.toHaveBeenCalled()
  await view.unmount()
  expect(listeners.size).toBe(0)
})

it('keeps the active save locked against Android back and releases ownership when a later screen covers it', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  let complete!: () => void
  save.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve }))
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, callback) => {
    listeners.add(callback)
    return { remove: () => listeners.delete(callback) }
  })
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  await fireEvent.press(view.getByTestId('routing-save'))
  await act(() => { expect([...listeners][0](backEvent)).toBe(true) })
  expect(view.getByTestId('routing-editor')).toBeTruthy()
  expect(view.queryByText('routing.unsaved')).toBeNull()
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(router.replace).not.toHaveBeenCalled()
  await act(async () => complete())
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  mockRouteFocused = false
  await view.rerender(<RoutingPlansContent />)
  expect(listeners.size).toBe(0)
  mockRouteFocused = true
  await view.rerender(<RoutingPlansContent />)
  await act(() => { expect([...listeners][0](backEvent)).toBe(true) })
  expect(router.replace).toHaveBeenCalledWith('/settings/providers')
})

it('opens an exact referenced template once and retains a changed draft after unrelated settings updates', async () => {
  await useSettingsStore.getState().saveRoutingPlan({ schema: 'islemind.model-routing-plan.v1', id: 'reference-target',
    name: 'Exact route', mode: 'fixed', primary: { providerId: 'a', model: 'gpt-4o-mini' }, crossProvider: 'ask' })
  const view = await render(<RoutingPlansContent planId="reference-target" />)
  expect(view.getByTestId('routing-name').props.value).toBe('Exact route')
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Unsaved changes')
  await act(() => useSettingsStore.setState(state => ({ settings: { ...state.settings, theme: 'dark' } })))
  expect(view.getByTestId('routing-name').props.value).toBe('Unsaved changes')
})

it.each(['replace', 'delete'] as const)('retains a group draft after a concurrent %s of its saved plan', async change => {
  const primary = { providerId: 'a', model: 'gpt-4o-mini' }
  const original: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'concurrent-group', name: 'Saved group',
    mode: 'group', primary, crossProvider: 'ask',
    group: { model: primary.model, strategy: 'priority', members: [primary, { providerId: 'b', model: primary.model }] } }
  await useSettingsStore.getState().saveRoutingPlan(original)
  const view = await render(<RoutingPlansContent planId={original.id} />)
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Local group draft')
  expect(view.getByTestId('routing-save-as-new')).toBeEnabled()
  const newer = { ...original, name: 'Newer group', group: { ...original.group!, strategy: 'health-first' as const } }
  await act(async () => {
    if (change === 'replace') await useSettingsStore.getState().saveRoutingPlan(newer)
    else await useSettingsStore.getState().removeRoutingPlan(original.id)
  })
  save.mockClear()

  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.getByText('routing.planChanged')).toBeTruthy())
  expect(view.getByTestId('routing-save')).toBeDisabled()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual(change === 'replace' ? [newer] : [])
  expect(view.getByTestId('routing-name').props.value).toBe('Local group draft')
  expect(view.getByTestId('routing-group-strategy')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('routing-save'))
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual(change === 'replace' ? [newer] : [])
  expect(save).not.toHaveBeenCalled()

  await fireEvent.press(view.getByTestId('routing-group-first-b'))
  await fireEvent.press(view.getByText('routing.allow'))
  await fireEvent.changeText(view.getByTestId('routing-name'), '  My revised plan  ')
  const copy = view.getByTestId('routing-save-as-new')
  expect(view.getByRole('button', { name: 'routing.saveAsNew' })).toBe(copy)
  await fireEvent.press(copy)
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  const plans = useSettingsStore.getState().settings.modelRoutingPlans!
  const saved = plans[plans.length - 1]
  expect(saved.id).not.toBe(original.id)
  expect(plans.slice(0, -1)).toEqual(change === 'replace' ? [newer] : [])
  const members = [...original.group!.members].reverse()
  expect(saved).toEqual({ ...original, id: saved.id, name: 'My revised plan', primary: members[0],
    crossProvider: 'allow', group: { ...original.group, members } })
  expect(save).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelRoutingPlans: plans }))
})

const reviewedRoute: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'reviewed-route', name: 'Original',
  mode: 'fixed', primary: { providerId: 'a', model: 'gpt-4o-mini' }, crossProvider: 'ask' }

it.each<ModelRoutingPlan>([
  reviewedRoute,
  { ...reviewedRoute, mode: 'fallback', backup: { providerId: 'b', model: 'gpt-4o-mini' }, crossProvider: 'allow' },
  { ...reviewedRoute, mode: 'group', group: { model: 'gpt-4o-mini', strategy: 'priority', members: [
    reviewedRoute.primary, { providerId: 'b', model: 'gpt-4o-mini' },
  ] } },
])('saves an edited $mode plan under a new identity without replacing the original', async original => {
  const savePlan = jest.fn(useSettingsStore.getState().saveRoutingPlan)
  useSettingsStore.setState(state => ({ saveRoutingPlan: savePlan, settings: { ...state.settings, modelRoutingPlans: [original] } }))
  const view = await render(<RoutingPlansContent planId={original.id} />)
  expect(view.getByRole('button', { name: 'routing.saveAsNew' })).toBeEnabled()
  await fireEvent.changeText(view.getByTestId('routing-name'), '  Variant 中文 日本語  ')
  const primary = { providerId: 'b', model: 'gpt-4o-mini' }
  let edited = { ...original, primary, name: 'Variant 中文 日本語' }
  if (original.mode === 'group') {
    await fireEvent.press(view.getByTestId('routing-group-first-b'))
    edited = { ...edited, group: { ...original.group!, members: [...original.group!.members].reverse() } }
  } else {
    await fireEvent.press(view.getByTestId('routing-choose-primary'))
    await fireEvent.press(view.getByTestId('routing-target-b-gpt-4o-mini'))
    if (original.mode === 'fallback') {
      await fireEvent.press(view.getByTestId('routing-choose-backup'))
      await fireEvent.press(view.getByTestId('routing-target-a-gpt-4o-mini'))
      edited = { ...edited, backup: original.primary }
    }
  }
  if (original.mode !== 'fixed') {
    const crossProvider = original.crossProvider === 'ask' ? 'allow' : 'ask'
    await fireEvent.press(view.getByText(`routing.${crossProvider}`))
    edited = { ...edited, crossProvider }
  }
  expect(save).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([original])
  await fireEvent.press(view.getByTestId('routing-save-as-new'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  const plans = useSettingsStore.getState().settings.modelRoutingPlans!
  const copy = plans[1]
  expect(plans).toHaveLength(2)
  expect(plans[0]).toEqual(original)
  expect(copy.id).not.toBe(original.id)
  expect(copy).toEqual({ ...edited, id: copy.id })
  expect(savePlan).toHaveBeenCalledTimes(1)
  expect(savePlan).toHaveBeenCalledWith(copy, null)
  expect(save).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelRoutingPlans: plans }))
})

it('offers no second save identity for a new unsaved routing draft', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  expect(view.getByTestId('routing-save')).toBeEnabled()
  expect(view.queryByTestId('routing-save-as-new')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('keeps updating the original available at the plan limit without creating another plan', async () => {
  const others = Array.from({ length: MAX_MODEL_ROUTING_PLANS - 1 }, (_, i) => ({ ...reviewedRoute, id: `other-${i}` }))
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [reviewedRoute, ...others] } }))
  const view = await render(<RoutingPlansContent planId={reviewedRoute.id} />)
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Updated original')
  expect(view.getByText('routing.saveAsNew · routing.planLimit')).toBeVisible()
  const copy = view.getByTestId('routing-save-as-new')
  expect(copy).toBeDisabled()
  await fireEvent.press(copy)
  expect(save).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([...others, { ...reviewedRoute, name: 'Updated original' }])
  expect(save).toHaveBeenCalledTimes(1)
})

it.each(['existing', 'deleted'] as const)('keeps a failed copy editable when the source is %s and commits only one new plan across repeated and late presses', async source => {
  const savePlan = jest.fn(useSettingsStore.getState().saveRoutingPlan)
  useSettingsStore.setState(state => ({ saveRoutingPlan: savePlan, settings: { ...state.settings, modelRoutingPlans: [reviewedRoute] } }))
  const view = await render(<RoutingPlansContent planId={reviewedRoute.id} />)
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Local draft')
  if (source === 'deleted') await act(async () => useSettingsStore.getState().removeRoutingPlan(reviewedRoute.id, reviewedRoute))
  const originalPlans = source === 'existing' ? [reviewedRoute] : []
  save.mockRejectedValueOnce(new Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('routing-save-as-new'))
  await waitFor(() => expect(view.getByText('routing.saveFailed')).toBeTruthy())
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual(originalPlans)
  expect(view.getByTestId('routing-name').props.value).toBe('Local draft')
  const stalePress = mockCopyPress!
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Retry copy')
  const retry = mockCopyPress!
  save.mockClear(); savePlan.mockClear()
  let finish!: () => void
  save.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  try {
    await act(() => { stalePress(); retry(); retry() })
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(view.getByTestId('routing-save-as-new')).toBeDisabled()
    expect(view.getByTestId('routing-name').props.editable).toBe(false)
    await act(async () => finish())
    await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
    await act(() => retry())
    const plans = useSettingsStore.getState().settings.modelRoutingPlans!
    const saved = plans.at(-1)!
    expect(plans.slice(0, -1)).toEqual(originalPlans)
    expect(saved.id).not.toBe(reviewedRoute.id)
    expect(saved.name).toBe('Retry copy')
    expect(savePlan).toHaveBeenCalledWith(saved, null)
    expect(savePlan).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelRoutingPlans: plans }))
  } finally { finish() }
})

it('rechecks available slots, the selected connection and original plan before accepting a copy', async () => {
  const full = Array.from({ length: MAX_MODEL_ROUTING_PLANS - 1 }, (_, i) => ({ ...reviewedRoute, id: `other-${i}` }))
  const setPlans = (plans: ModelRoutingPlan[]) => useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: plans } }))
  setPlans([reviewedRoute, ...full])
  const view = await render(<RoutingPlansContent planId={reviewedRoute.id} />)
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Edited')
  expect(view.getByTestId('routing-save')).toBeEnabled()
  expect(view.getByTestId('routing-save-as-new')).toBeDisabled()
  expect(view.getByText('routing.saveAsNew · routing.planLimit')).toBeVisible()
  await act(() => setPlans([{ ...reviewedRoute, name: 'Changed' }, ...full]))
  expect(view.getByText('routing.planLimit')).toBeVisible()
  expect(view.getByTestId('routing-save-as-new')).toBeDisabled()
  await act(() => setPlans(full))
  expect(view.queryByText('routing.planLimit')).toBeNull()
  expect(view.getByTestId('routing-save-as-new')).toBeEnabled()
  const copy = mockCopyPress!
  await act(() => useSettingsStore.setState({ providers: [providers[1]] }))
  expect(view.getByTestId('routing-save-as-new')).toBeDisabled()
  await act(() => copy())
  await act(() => { useSettingsStore.setState({ providers }); setPlans([reviewedRoute, ...full]) })
  expect(view.getByTestId('routing-save-as-new')).toBeDisabled()
  expect(view.getByText('routing.saveAsNew · routing.planLimit')).toBeVisible()
  expect(view.getByTestId('routing-save')).toBeEnabled()
  expect(view.getByTestId('routing-name').props.value).toBe('Edited')
  expect(save).not.toHaveBeenCalled()
})

it.each(['replace', 'delete'] as const)('keeps an earlier deletion retry out of another draft after a concurrent %s', async change => {
  const second = { ...reviewedRoute, id: 'other', name: 'Other' }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [reviewedRoute, second] } }))
  const view = await render(<RoutingPlansContent />)
  mockConfirm.mockResolvedValueOnce(true)
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('routing-delete-reviewed-route'))
  await waitFor(() => expect(view.getByLabelText('common.retry')).toBeEnabled())
  expect(within(view.getByTestId('routing-saved-reviewed-route')).getByText('scenes.deleteFailed')).toBeVisible()
  expect(within(view.getByTestId('routing-saved-other')).queryByLabelText('common.retry')).toBeNull()
  const oldRetry = mockRetryPress!
  await fireEvent.press(view.getByTestId('routing-edit-other'))
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Local changes')
  const replacement = { ...second, name: 'Remote changes' }
  await act(async () => {
    if (change === 'replace') await useSettingsStore.getState().saveRoutingPlan(replacement)
    else await useSettingsStore.getState().removeRoutingPlan(second.id)
  })
  save.mockClear()
  expect(view.getByText('routing.planChanged')).toBeVisible()
  expect(view.queryByLabelText('common.retry')).toBeNull()
  await act(() => oldRetry())
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(save).not.toHaveBeenCalled()
  expect(view.getByTestId('routing-name').props.value).toBe('Local changes')
  await fireEvent.press(view.getByTestId('routing-save-as-new'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  const saved = useSettingsStore.getState().settings.modelRoutingPlans!
  expect(saved.slice(0, -1)).toEqual(change === 'replace' ? [reviewedRoute, replacement] : [reviewedRoute])
  expect(saved.at(-1)).toMatchObject({ name: 'Local changes' })
  expect(save).toHaveBeenCalledTimes(1)
})

it('retains the reviewed plan for a failed deletion retry instead of deleting its replacement', async () => {
  const original: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'delete-retry', name: 'Reviewed route',
    mode: 'fixed', primary: { providerId: 'a', model: 'gpt-4o-mini' }, crossProvider: 'ask' }
  await useSettingsStore.getState().saveRoutingPlan(original)
  const view = await render(<RoutingPlansContent />)
  mockConfirm.mockResolvedValueOnce(true)
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('routing-delete-delete-retry'))
  await waitFor(() => expect(view.getByText('scenes.deleteFailed')).toBeTruthy())
  const oldRetry = mockRetryPress!
  const replacement = { ...original, name: 'Newer route', primary: { providerId: 'b', model: 'gpt-4o-mini' } }
  await act(async () => { await useSettingsStore.getState().saveRoutingPlan(replacement) })
  save.mockClear()

  expect(view.queryByLabelText('common.retry')).toBeNull()
  await act(() => oldRetry())
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(view.getByText('settingsWorkspace.conflict')).toBeTruthy())
  expect(view.queryByTestId('routing-save-as-new')).toBeNull()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([replacement])
  expect(save).not.toHaveBeenCalled()
})

it('checks the confirmed route snapshot again if a same-name replacement arrived during review', async () => {
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [reviewedRoute] } }))
  let approve!: (choice: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise(resolve => { approve = resolve }))
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-delete-reviewed-route'))
  const replacement = { ...reviewedRoute, primary: { ...reviewedRoute.primary, providerId: 'b' } }
  await act(async () => useSettingsStore.getState().saveRoutingPlan(replacement, reviewedRoute))
  save.mockClear()
  await act(() => approve(true))
  await waitFor(() => expect(view.getByText('settingsWorkspace.conflict')).toBeVisible())
  expect(view.queryByLabelText('common.retry')).toBeNull()
  expect(save).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([replacement])
})

it.each(['blur', 'unmount', 'link'] as const)('retires deletion approval on %s and ignores its late answer', async change => {
  const second = { ...reviewedRoute, id: 'other', name: 'Other' }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [reviewedRoute, second] } }))
  let answer!: (choice: boolean) => void
  let cancelNext!: (choice: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-delete-reviewed-route'))
  expect(view.getByTestId('routing-edit-other')).toBeDisabled()
  expect(view.getByTestId('routing-delete-other')).toBeDisabled()
  expect(save).not.toHaveBeenCalled()
  const signal = mockConfirm.mock.calls[0][0]!.signal!
  expect(signal.aborted).toBe(false)
  if (change === 'unmount') await view.unmount()
  else if (change === 'link') await view.rerender(<RoutingPlansContent planId={second.id} />)
  else {
    mockRouteFocused = false
    await view.rerender(<RoutingPlansContent />)
    mockRouteFocused = true
    await view.rerender(<RoutingPlansContent />)
    mockConfirm.mockImplementationOnce(() => new Promise(resolve => { cancelNext = resolve }))
    await fireEvent.press(view.getByTestId('routing-delete-other'))
    expect(mockConfirm).toHaveBeenCalledTimes(2)
  }
  expect(signal.aborted).toBe(true)
  await act(() => answer(true))
  if (change === 'blur') {
    expect(view.getByTestId('routing-add')).toBeDisabled()
    await act(() => cancelNext(false))
    expect(view.getByTestId('routing-add')).toBeEnabled()
  }
  if (change === 'link') expect(view.getByTestId('routing-name').props.value).toBe('Other')
  expect(save).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([reviewedRoute, second])
})

it('keeps the accepted deletion locked through blur until persistence settles', async () => {
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [reviewedRoute] } }))
  mockConfirm.mockResolvedValueOnce(true)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  save.mockReturnValueOnce(pending)
  const view = await render(<RoutingPlansContent />)
  try {
    await fireEvent.press(view.getByTestId('routing-delete-reviewed-route'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    mockRouteFocused = false
    await view.rerender(<RoutingPlansContent />)
    mockRouteFocused = true
    await view.rerender(<RoutingPlansContent />)
    expect(view.getByTestId('routing-add')).toBeDisabled()
    expect(view.getByText('common.saving')).toBeVisible()
    expect(view.queryByText('routing.empty')).toBeNull()
    await fireEvent.press(view.getByLabelText('common.back'))
    expect(router.replace).not.toHaveBeenCalled()
    await act(async () => { finish(); await pending })
    expect(view.getByTestId('routing-add')).toBeEnabled()
    expect(view.getByText('routing.empty')).toBeVisible()
    expect(view.queryByText('common.saving')).toBeNull()
    expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([])
    expect(save).toHaveBeenCalledTimes(1)
  } finally { finish() }
})

it('keeps the group editor open when its committed plan changes while persistence is pending', async () => {
  const primary = { providerId: 'a', model: 'gpt-4o-mini' }
  const original: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'pending-group', name: 'Saved group',
    mode: 'group', primary, crossProvider: 'ask',
    group: { model: primary.model, strategy: 'priority', members: [primary, { providerId: 'b', model: primary.model }] } }
  await useSettingsStore.getState().saveRoutingPlan(original)
  const view = await render(<RoutingPlansContent planId={original.id} />)
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Local group draft')
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  save.mockReturnValueOnce(pending)
  try {
    await fireEvent.press(view.getByTestId('routing-save'))
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelRoutingPlans: [expect.objectContaining({ name: 'Local group draft' })] })))
    const replacement = { ...original, name: 'Newer group', group: { ...original.group!, strategy: 'health-first' as const } }
    await act(() => useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [replacement] } })))
    await act(async () => { finish(); await pending })

    await waitFor(() => expect(view.getByText('routing.planChanged')).toBeTruthy())
    expect(view.getByTestId('routing-save-as-new')).toBeEnabled()
    expect(view.getByTestId('routing-name').props.value).toBe('Local group draft')
    expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([replacement])
  } finally { finish() }
})

it('keeps a stable page heading and asks visibly before back discards the current draft', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  const input = view.getByTestId('routing-name')
  const name = 'Editorial research and writing across primary and backup model connections'
  await fireEvent.changeText(input, name)
  expect(view.getByRole('header').props.children).toBe('routing.title')
  await fireEvent.press(view.getByLabelText('common.back'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('routing-name')).toBe(input)
  expect(input.props.value).toBe(name)
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByLabelText('common.back'))
  expect(view.queryByTestId('routing-editor')).toBeNull()
  expect(save).not.toHaveBeenCalled()
  expect(router.replace).not.toHaveBeenCalled()
})

it('rejects a previous discard approval after the plan changes and ignores duplicate back presses', async () => {
  let approve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { approve = resolve }))
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  await fireEvent.press(view.getByLabelText('common.back'))
  await fireEvent.press(view.getByLabelText('common.back'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Newer draft')
  await act(async () => { approve(true); await Promise.resolve() })
  expect(view.getByTestId('routing-name').props.value).toBe('Newer draft')
  expect(save).not.toHaveBeenCalled()
  expect(router.replace).not.toHaveBeenCalled()
})

it('reports a deleted reference without creating an unrelated new template', async () => {
  const view = await render(<RoutingPlansContent planId="already-deleted" />)
  expect(view.getByText('connectionReferences.missing')).toBeTruthy()
  expect(view.queryByTestId('routing-editor')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('opens a deferred plan link after an unrelated deletion fails', async () => {
  const first: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'first', name: 'First',
    mode: 'fixed', primary: { providerId: 'a', model: 'gpt-4o-mini' }, crossProvider: 'ask' }
  const linked = { ...first, id: 'linked', name: 'Linked plan' }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [first, linked] } }))
  let fail!: (error: Error) => void
  save.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { fail = reject }))
  const view = await render(<RoutingPlansContent />)
  try {
    mockConfirm.mockResolvedValueOnce(true)
    await fireEvent.press(view.getByTestId('routing-delete-first'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    await view.rerender(<RoutingPlansContent planId={linked.id} />)
    expect(view.queryByTestId('routing-editor')).toBeNull()

    await act(() => fail(new Error('disk unavailable')))

    expect(view.queryByTestId('routing-name')?.props.value).toBe(linked.name)
    expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([first, linked])
  } finally { fail(new Error('test cleanup')) }
})

it.each([0, 2])('shows one action and one preview placeholder per empty routing target with %i connections', async count => {
  useSettingsStore.setState({ providers: providers.slice(0, count) })
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Research')

  expect(view.queryByText('·')).toBeNull()
  expect(view.getAllByText('routing.chooseModel')).toHaveLength(4)
  for (const role of ['primary', 'backup']) {
    expect(view.getByRole('button', { name: `routing.${role}: routing.chooseModel` })).toHaveTextContent('routing.chooseModel')
    expect(within(view.getByTestId(`routing-flow-${role}`)).getByText('routing.chooseModel')).toBeTruthy()
  }
  expect(view.getByTestId('routing-save')).toBeDisabled()
  expect(save).not.toHaveBeenCalled()
})

it('keeps selected target names and issues visible when connections disappear or become disabled', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  expect(view.getByTestId('routing-save')).toBeEnabled()
  await act(() => useSettingsStore.setState({ providers: [{ ...providers[1], enabled: false }] }))

  expect(view.getByText('a · gpt-4o-mini')).toBeTruthy()
  expect(view.getByText('b · gpt-4o-mini')).toBeTruthy()
  expect(view.getAllByText('routing.connectionMissing')).toHaveLength(2)
  expect(view.getAllByText('routing.connectionDisabled')).toHaveLength(2)
  expect(view.getByTestId('routing-save')).toBeDisabled()
  expect(save).not.toHaveBeenCalled()
})

it.each([false, true])('offers the appropriate setup action instead of searching an empty catalog (connected: %s)', async connected => {
  useSettingsStore.setState({ providers: connected ? [{ ...providers[0], models: [], manualModels: [] }] : [] })
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  const picker = within(view.getByTestId('routing-target-picker'))
  expect(picker.getByText(connected ? 'chat.noAvailableModels' : 'chat.noProviderConnected')).toBeVisible()
  expect(picker.queryByTestId('routing-search')).toBeNull()
  expect(picker.queryByText('chat.noProviderModelMatches')).toBeNull()
  expect(picker.queryByText('routing.previous')).toBeNull()
  expect(picker.queryByText('routing.next')).toBeNull()
  await fireEvent.press(picker.getByRole('button', { name: connected ? 'settings.providerManagement' : 'settingsUx.addConnection' }))
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(router.push).toHaveBeenCalledWith({
    pathname: '/settings/providers',
    params: connected ? { returnTo: 'settings' } : { returnTo: 'settings', setup: 'add' },
  })
  expect(view.queryByTestId('routing-editor')).toBeNull()
})

it('keeps a changed draft and its picker until setup navigation is approved', async () => {
  useSettingsStore.setState({ providers: [] })
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Deep reading')
  await fireEvent.press(view.getByTestId('routing-choose-backup'))
  const setup = () => within(view.getByTestId('routing-target-picker')).getByText('settingsUx.addConnection')
  await fireEvent.press(setup())
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(router.push).not.toHaveBeenCalled()
  expect(view.getByTestId('routing-name')).toHaveDisplayValue('Deep reading')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(setup())
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
  expect(view.queryByTestId('routing-editor')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})

it('only paginates multiple pages of results and keeps search usable when nothing matches', async () => {
  const models = Array.from({ length: 26 }, (_, i) => i === 25 ? 'special' : 'base-' + i)
  useSettingsStore.setState({ providers: [{ ...providers[0], models, manualModels: models }] })
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  const picker = within(view.getByTestId('routing-target-picker'))
  expect(picker.getByText('routing.previous')).toBeDisabled()
  await fireEvent.press(picker.getByText('routing.next'))
  expect(picker.getByTestId('routing-target-a-special')).toBeEnabled()
  expect(picker.getByText('routing.next')).toBeDisabled()
  await fireEvent.changeText(picker.getByTestId('routing-search'), 'base-')
  expect(picker.getByTestId('routing-target-a-base-24')).toBeEnabled()
  expect(picker.queryByText('routing.previous')).toBeNull()
  expect(picker.queryByText('routing.next')).toBeNull()
  await fireEvent.changeText(picker.getByTestId('routing-search'), 'not-in-catalog')
  expect(picker.getByText('chat.noProviderModelMatches')).toBeVisible()
  expect(picker.queryByText('settings.providerManagement')).toBeNull()
  await fireEvent.changeText(picker.getByTestId('routing-search'), 'special')
  await fireEvent.press(picker.getByTestId('routing-target-a-special'))
  expect(view.queryByTestId('routing-target-picker')).toBeNull()
  expect(view.getByText('a · special')).toBeVisible()
})

it('closes only the expanded picker on Android back before asking about unsaved changes', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, callback) => {
    listeners.add(callback)
    return { remove: () => listeners.delete(callback) }
  })
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Keep this')
  const choose = (role: string, expanded: boolean) => view.getByRole('button', { name: 'routing.' + role + ': routing.chooseModel', expanded })
  await fireEvent.press(choose('primary', false))
  expect(choose('primary', true)).toBeVisible()
  await fireEvent.press(choose('backup', false))
  expect(choose('backup', true)).toBeVisible()
  expect(choose('primary', false)).toBeVisible()
  await act(() => { expect([...listeners][0](backEvent)).toBe(true) })
  expect(view.queryByTestId('routing-target-picker')).toBeNull()
  expect(choose('backup', false)).toBeVisible()
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(view.getByTestId('routing-name')).toHaveDisplayValue('Keep this')
  await act(() => { expect([...listeners][0](backEvent)).toBe(true) })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(router.replace).not.toHaveBeenCalled()
})

it('saves an explicit primary and backup, reloads it for editing, and defaults to asking across connections', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  const plan = useSettingsStore.getState().settings.modelRoutingPlans![0]
  expect(plan).toMatchObject({ name: 'Research', mode: 'fallback', primary: { providerId: 'a', model: 'gpt-4o-mini' }, backup: { providerId: 'b', model: 'gpt-4o-mini' }, crossProvider: 'ask' })
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelRoutingPlans: [plan] }))
  await fireEvent.press(view.getByLabelText('routing.editPlan'))
  expect(view.getByTestId('routing-name').props.value).toBe('Research')
  await fireEvent.press(view.getByText('routing.fixed'))
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans![0].backup).toBeUndefined()
})

it('keeps a failed save editable and permits a durable retry', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await act(async () => { fireEvent.press(view.getByTestId('routing-save')) })
  await waitFor(() => expect(view.getByText('routing.saveFailed')).toBeTruthy())
  expect(view.getByTestId('routing-name').props.value).toBe('Research')
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toHaveLength(1)
})

it('blocks duplicate targets, preserves unsaved edits on cancel and retries deletion failure', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  await fireEvent.press(view.getByTestId('routing-choose-backup'))
  await fireEvent.press(view.getByTestId('routing-target-a-gpt-4o-mini'))
  await fireEvent.press(view.getByTestId('routing-save'))
  expect(save).not.toHaveBeenCalled()
  expect(view.getByText('routing.duplicateTarget')).toBeTruthy()
  await fireEvent.press(view.getByLabelText('common.cancel'))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: 'settingsWorkspace.keepEditing' }))
  expect(view.getByTestId('routing-name').props.value).toBe('Research')
  await fireEvent.press(view.getByText('routing.fixed'))
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  save.mockRejectedValueOnce(Error('disk unavailable'))
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByLabelText('routing.deletePlan'))
  await waitFor(() => expect(view.getByText('scenes.deleteFailed')).toBeTruthy())
  const saved = useSettingsStore.getState().settings.modelRoutingPlans
  save.mockClear()
  await fireEvent.press(view.getByLabelText('common.retry'))
  expect(view.getByText('scenes.deleteFailed')).toBeVisible()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual(saved)
  expect(save).not.toHaveBeenCalled()
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByLabelText('common.retry'))
  await waitFor(() => expect(view.queryByText('scenes.deleteFailed')).toBeNull())
  expect(mockConfirm).toHaveBeenCalledTimes(4)
  expect(save).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([])
})

it('collects same-model members, edits strategy and order, and retains a failed group save for retry', async () => {
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  await fireEvent.press(view.getByText('routing.group'))
  expect(view.getByTestId('routing-group-member-a').props.accessibilityState.checked).toBe(true)
  expect(view.getByTestId('routing-group-member-b').props.accessibilityState.checked).toBe(true)
  await fireEvent.press(view.getByTestId('routing-group-member-a'))
  expect(view.getByTestId('routing-group-member-a').props.accessibilityState.checked).toBe(false)
  await fireEvent.press(view.getByTestId('routing-group-all'))
  await fireEvent.press(view.getByText('routing.strategyName.health-first'))
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.getByText('routing.saveFailed')).toBeTruthy())
  expect(view.getByTestId('routing-group-member-a').props.accessibilityState.checked).toBe(true)
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  const plan = useSettingsStore.getState().settings.modelRoutingPlans![0]
  expect(plan).toMatchObject({ mode: 'group', primary: { providerId: 'b' }, group: { model: 'gpt-4o-mini', strategy: 'health-first',
    members: [{ providerId: 'b' }, { providerId: 'a' }] } })
  await fireEvent.press(view.getByLabelText('routing.editPlan'))
  await fireEvent.press(view.getByTestId('routing-group-first-a'))
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans![0].primary.providerId).toBe('a')
})

it('preserves the reviewed members when changing the primary connection for the same upstream model', async () => {
  await act(() => useSettingsStore.setState({ providers: [
    ...providers,
    { ...providers[0], id: 'c', name: 'C' },
    { ...providers[0], id: 'd', name: 'D', modelAliases: [{ alias: 'local-alias', model: 'gpt-4o-mini' }], enabledModels: ['local-alias'] },
  ] }))
  const view = await render(<RoutingPlansContent />)
  await fill(view)
  await fireEvent.press(view.getByText('routing.group'))
  await fireEvent.press(view.getByTestId('routing-group-member-c'))
  expect(view.getByTestId('routing-group-member-c').props.accessibilityState.checked).toBe(false)

  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  await fireEvent.press(view.getByTestId('routing-target-d-local-alias'))

  expect(view.getByTestId('routing-group-member-c').props.accessibilityState.checked).toBe(false)
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  const [plan] = useSettingsStore.getState().settings.modelRoutingPlans!
  expect(plan.primary).toEqual({ providerId: 'd', model: 'local-alias' })
  expect(plan.group?.members).toEqual([plan.primary, { providerId: 'a', model: 'gpt-4o-mini' }, { providerId: 'b', model: 'gpt-4o-mini' }])
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ modelRoutingPlans: [plan] }))
})

it('keeps a saved and previewed member unavailable while its only catalog owner is paused', async () => {
  const model = 'gpt-4o-mini', alias = 'reviewed-alias'
  const owner = { id: 'owner', label: 'Model owner', enabled: false, availableModels: [model] }
  const a = { ...providers[0], modelAliases: [{ alias, model }], enabledModels: [alias], credentialGroups: [owner] }
  const primary = { providerId: 'a', model: alias }
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'reviewed-group', name: 'Reviewed group',
    mode: 'group', primary, crossProvider: 'ask', group: { model, strategy: 'priority', members: [primary, { providerId: 'b', model }] } }
  await act(() => useSettingsStore.setState(state => ({ providers: [a, providers[1]],
    settings: { ...state.settings, modelRoutingPlans: [plan] } })))
  const view = await render(<RoutingPlansContent />)
  const member = (id: string) => within(view.getByTestId(`routing-flow-member-${id}`))
  expect(member('a').getByText('routing.memberUnavailable')).toBeTruthy()
  expect(member('b').queryByText('routing.memberUnavailable')).toBeNull()

  await fireEvent.press(view.getByLabelText('routing.editPlan'))
  expect(member('a').getByText('routing.memberUnavailable')).toBeTruthy()
  expect(view.getByTestId('routing-group-member-a')).toHaveProp('accessibilityState', { checked: true, disabled: false })
  expect(view.getByTestId('routing-save')).toBeEnabled()
  await act(() => useSettingsStore.setState({ providers: [{ ...a, credentialGroups: [{ ...owner, enabled: true }] }, providers[1]] }))
  expect(member('a').queryByText('routing.memberUnavailable')).toBeNull()
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([plan])
  expect(save).not.toHaveBeenCalled()
})

it('blocks promoting an unavailable member while allowing an eligible replacement model', async () => {
  const model = 'gpt-4o-mini', alias = 'paused-alias', replacement = 'gpt-4.1-mini'
  const owner = { id: 'owner', label: 'Model owner', enabled: false, availableModels: [model] }
  const a = { ...providers[0], modelAliases: [{ alias, model }], enabledModels: [alias], credentialGroups: [owner] }
  const c = { ...providers[1], id: 'c', name: 'Replacement', manualModels: [replacement], models: [replacement] }
  const primary = { providerId: 'b', model }
  const previous = { providerId: 'a', model: alias }
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'reviewed-group', name: 'Reviewed group',
    mode: 'group', primary, crossProvider: 'ask', group: { model, strategy: 'priority', members: [primary, previous] } }
  await act(() => useSettingsStore.setState(state => ({ providers: [a, providers[1], c],
    settings: { ...state.settings, modelRoutingPlans: [plan] } })))
  const view = await render(<RoutingPlansContent planId={plan.id} />)
  expect(view.getByTestId('routing-group-first-a')).toBeDisabled()
  expect(view.getByTestId('routing-group-member-a')).toBeEnabled()
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  const paused = () => view.getByTestId(`routing-target-a-${alias}`)
  expect(paused()).toBeDisabled()
  expect(within(paused()).getByText('routing.memberUnavailable')).toBeTruthy()

  await act(() => useSettingsStore.setState({ providers: [{ ...a, credentialGroups: [{ ...owner, enabled: true }] }, providers[1], c] }))
  expect(paused()).toBeEnabled()
  expect(view.getByTestId('routing-group-first-a')).toBeEnabled()
  const candidate = view.getByTestId(`routing-target-c-${replacement}`)
  expect(candidate).toBeEnabled()
  await fireEvent.press(candidate)
  expect(view.queryByTestId('routing-group-member-a')).toBeNull()
  expect(view.queryByTestId('routing-group-member-b')).toBeNull()
  await fireEvent.press(view.getByTestId('routing-save'))
  const target = { providerId: 'c', model: replacement }
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([{ ...plan, primary: target,
    group: { ...plan.group, model: replacement, members: [target] } }])
})

it('allows explicit member selection when the new group has more matches than it can hold', async () => {
  const model = 'gpt-4o-mini'
  const matches = Array.from({ length: MAX_MODEL_ROUTING_GROUP_MEMBERS + 1 }, (_, index) => ({
    ...providers[0], id: `connection-${index}`, name: `Connection ${index}`,
  }))
  await act(() => useSettingsStore.setState({ providers: matches }))
  const view = await render(<RoutingPlansContent />)
  await fireEvent.press(view.getByTestId('routing-add'))
  await fireEvent.changeText(view.getByTestId('routing-name'), 'Reviewed subset')
  await fireEvent.press(view.getByText('routing.group'))
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  await fireEvent.press(view.getByTestId(`routing-target-connection-0-${model}`))

  expect(view.getByTestId('routing-group-member-connection-0').props.accessibilityState.checked).toBe(true)
  expect(view.getByTestId('routing-group-member-connection-1').props.accessibilityState.checked).toBe(false)
  expect(view.getByTestId('routing-group-all')).toBeDisabled()
  expect(view.getByText('routing.memberLimit')).toBeTruthy()
  await fireEvent.press(view.getByTestId('routing-group-member-connection-1'))
  await fireEvent.press(view.getByTestId('routing-save'))
  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans![0].group?.members)
    .toEqual([{ providerId: 'connection-0', model }, { providerId: 'connection-1', model }])
})

it('requires room for a new primary in a full group without blocking changes to existing members', async () => {
  const model = 'gpt-4o-mini'
  const members = Array.from({ length: MAX_MODEL_ROUTING_GROUP_MEMBERS }, (_, index) => ({ providerId: `member-${index}`, model }))
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'full-group', name: 'Full group', mode: 'group',
    primary: members[0], crossProvider: 'ask', group: { model, strategy: 'priority', members } }
  await act(() => useSettingsStore.setState(state => ({
    providers: [...members.map(member => ({ ...providers[0], id: member.providerId, name: member.providerId })),
      { ...providers[0], id: 'extra', name: 'Additional connection' }],
    settings: { ...state.settings, modelRoutingPlans: [plan] },
  })))
  const view = await render(<RoutingPlansContent planId={plan.id} />)
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  expect(view.getByTestId(`routing-target-member-1-${model}`)).not.toBeDisabled()
  await fireEvent.changeText(view.getByTestId('routing-search'), 'Additional connection')
  const extra = view.getByTestId(`routing-target-extra-${model}`)
  expect(extra).toBeDisabled()
  expect(within(extra).getByText('routing.memberLimit')).toBeTruthy()

  await fireEvent.press(view.getByLabelText('common.close'))
  await fireEvent.press(view.getByTestId('routing-group-member-member-0'))
  await fireEvent.press(view.getByTestId('routing-choose-primary'))
  await fireEvent.changeText(view.getByTestId('routing-search'), 'Additional connection')
  await fireEvent.press(view.getByTestId(`routing-target-extra-${model}`))
  await fireEvent.press(view.getByTestId('routing-save'))

  await waitFor(() => expect(view.queryByTestId('routing-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.modelRoutingPlans![0].group?.members)
    .toEqual([{ providerId: 'extra', model }, ...members.slice(1)])
}, 10_000)

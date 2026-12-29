import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { BackHandler, Platform, type Text as NativeText, type TextProps } from 'react-native'
import { router } from 'expo-router'
import { ScenePlansScreen } from './ScenePlansScreen'
import { useSettingsStore } from '@/store/settingsStore'
import { useChatStore } from '@/store/chatStore'
import type { ModelRoutingPlan, ScenePlan } from '@/core'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { ScenePlanCatalog, ScenePlanWorkspacePort } from './scenePlanWorkspacePort'
import type { ConversationSummaryReader } from '@/modules/conversations'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence, type SettingsStorePersistence } from './settingsStorePersistenceCommand'

let mockPreviewHeading: object | undefined
let mockFocused = true
jest.mock('@/components/ui/AppText', () => {
  const { useImperativeHandle } = jest.requireActual<typeof import('react')>('react')
  const { Text } = jest.requireActual<typeof import('react-native')>('react-native')
  return { ...jest.requireActual('@/components/ui/AppText'), Text: ({ ref, ...props }: TextProps & { ref?: React.Ref<NativeText> }) => {
    useImperativeHandle(ref, () => mockPreviewHeading as NativeText)
    return <Text {...props} />
  } }
})
jest.mock('expo-router', () => ({ router: { push: jest.fn(), dismissTo: jest.fn() },
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
  useNavigationContainerRef: () => ({ getRootState: () => undefined }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const state = jest.requireActual('@/store/settingsStore').useSettingsStore((state: typeof initialSettings) => state.settings)
  return { colors: jest.requireActual('@/theme/colors').getColors(state.theme === 'dark' ? 'dark' : 'light', state.themeId), canonicalThemeId: state.themeId }
} }))
jest.mock('@/hooks/useThemeMotion', () => ({ useThemeMotion: () => ({ intensity: 'none', from: {}, animate: {}, transition: { duration: 0 } }) }))
jest.mock('moti', () => ({ MotiView: jest.requireActual('react-native').View }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/settings/SettingsEditBoundary', () => ({
  useSettingsDraft: () => async (action: () => void) => action(), useSettingsLeave: () => async (action: () => void) => action(),
  useSettingsLifetime: () => {
    const React = jest.requireActual<typeof import('react')>('react')
    const lifetime = React.useRef<AbortController | undefined>(undefined)
    React.useEffect(() => { const controller = new AbortController(); lifetime.current = controller; return () => controller.abort() }, [])
    return lifetime
  },
}))
jest.mock('@/components/settings/SettingsTaskWorkspace', () => ({ SettingsTaskWorkspace: ({ tasks, value, onTaskChange, overview }: any) => {
  const { Pressable, View, Text } = jest.requireActual('react-native')
  const current = tasks.find((task: any) => task.id === value)
  return <View>{current ? <><Pressable testID="workspace-back" onPress={() => onTaskChange(undefined)}><Text>Back</Text></Pressable>{current.content}</>
    : <>{tasks.map((task: any) => <Pressable key={task.id} testID={`settings-task-${task.id}`} onPress={() => onTaskChange(task.id)}><Text>{task.title}</Text></Pressable>)}{overview}</>}</View>
} }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: ({ children, role, ...props }: any) => {
  const { View } = jest.requireActual('react-native')
  return <View {...props}>{children}</View>
} }))
jest.mock('@/components/ui/isle', () => {
  const React = jest.requireActual('react')
  const { Pressable, Text, TextInput, View } = jest.requireActual('react-native')
  return { IslePressable: Pressable, useIsleDialog: () => ({ confirm: async () => true }),
    IsleButton: ({ label, onPress, disabled, busy, testID, accessibilityLabel, accessibilityState }: any) =>
      <Pressable onPress={onPress} disabled={disabled || busy} accessibilityRole="button" accessibilityState={accessibilityState}
        accessibilityLabel={accessibilityLabel ?? label} testID={testID}><Text>{label}</Text></Pressable>,
    IsleInput: ({ label, inputStyle, ...props }: any) => <TextInput {...props} style={inputStyle} />,
    IsleSelect: ({ options, value, onChange, testID, accessibilityLabel, disabled }: any) => {
      const [open, setOpen] = React.useState(false)
      return <View testID={testID}><Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? 'Select'} disabled={disabled} onPress={() => setOpen(!open)}>
        <Text>{options.find((option: any) => option.value === value)?.label ?? 'Select'}</Text></Pressable>
        {open ? options.map((option: any) => <Pressable key={option.value} testID={`${testID ?? accessibilityLabel}-option-${option.value}`} disabled={disabled} onPress={() => { onChange(option.value); setOpen(false) }}><Text>{option.label}</Text></Pressable>) : null}</View>
    },
  }
})
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: {}, withProviderModelAvailabilityChanges: async (_ids: string[], work: () => Promise<unknown>) => work() }))

const initialSettings = useSettingsStore.getState()
const initialChat = useChatStore.getState()
const initialPlatform = Platform.OS
const provider: AIProvider = { id: 'a', name: 'Connection A', type: 'openai', apiKey: '', enabled: true, models: ['gpt-4o-mini'], manualModels: ['gpt-4o-mini'] }
const conversation: Conversation = { id: 'c', title: 'Current work', providerId: 'a', model: 'gpt-4o-mini', systemPrompt: 'Original',
  temperature: 0.6, maxTokens: 1024, messages: [], createdAt: 1, updatedAt: 1 }
const plan: ScenePlan = { schema: 'islemind.scene-plan.v1', id: 'research', name: 'Research', revision: 1,
  configuration: { model: { target: { providerId: 'a', model: 'gpt-4o-mini' } }, systemPrompt: 'Scene instructions' } }
const routing: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'route', name: 'Primary route',
  mode: 'fixed', primary: { providerId: 'a', model: 'gpt-4o-mini' }, crossProvider: 'ask' }
const catalog: ScenePlanCatalog = { tools: [], knowledge: [], skills: [], skillVariables: {} }
let persistence: SettingsStorePersistence
let save: jest.Mock
let port: ScenePlanWorkspacePort
const loadSummaryPage = jest.fn<ReturnType<ConversationSummaryReader['loadSummaryPage']>, Parameters<ConversationSummaryReader['loadSummaryPage']>>()
const conversations: ConversationSummaryReader = { loadSummaryPage }
beforeEach(() => {
  mockFocused = true
  save = jest.fn(async () => undefined)
  persistence = { settings: { load: async () => null, save }, providers: { load: async () => [], save: async () => undefined } }
  bindSettingsStorePersistence(persistence)
  useSettingsStore.setState({ ...initialSettings, providers: [provider], settings: { ...initialSettings.settings, scenePlans: [], theme: 'light', themeId: 'minimal' } }, true)
  useChatStore.setState({ ...initialChat, conversations: [conversation], currentId: 'c' }, true)
  loadSummaryPage.mockReset().mockResolvedValue({ summaries: [], hasMore: false })
  port = { loadCatalog: jest.fn(async () => catalog), capture: jest.fn(async () => plan.configuration),
    preview: jest.fn(async (_id, target) => ({ plan, target, before: conversation, after: { ...conversation, systemPrompt: 'Scene instructions' },
      changes: [{ field: 'systemPrompt' as const, before: 'Original', after: 'Scene instructions', changed: true }], catalog, issues: [], warnings: [], previewedAt: 2 })),
    apply: jest.fn(async () => ({ conversation: { ...conversation, systemPrompt: 'Scene instructions' }, persisted: true })) }
})
afterEach(async () => {
  await flushPersistedSettings().catch(() => undefined)
  releaseSettingsStorePersistence(persistence)
  useSettingsStore.setState(initialSettings, true)
  useChatStore.setState(initialChat, true)
  Object.defineProperty(Platform, 'OS', { configurable: true, value: initialPlatform })
  mockPreviewHeading = undefined
})
async function create(view: Awaited<ReturnType<typeof render>>) {
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Writing')
  await fireEvent.press(view.getByTestId('scene-choose-model'))
  await fireEvent.press(view.getByTestId('scene-model-a-gpt-4o-mini'))
}
function seedPlan() {
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [plan] } }))
}

test('opens the exact referenced scene for editing without applying it or discarding later input', async () => {
  seedPlan()
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  expect(view.getByTestId('scene-name').props.value).toBe('Research')
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Unpublished edits')
  await act(() => useSettingsStore.setState(state => ({ settings: { ...state.settings, theme: 'dark' } })))
  expect(view.getByTestId('scene-name').props.value).toBe('Unpublished edits')
  expect(port.apply).not.toHaveBeenCalled()
  expect(port.preview).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

test('reports a removed scene reference without opening or applying another scene', async () => {
  const view = await render(<ScenePlansScreen planId="removed" port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  expect(view.getByText('connectionReferences.missing')).toBeTruthy()
  expect(view.queryByTestId('scene-editor')).toBeNull()
  expect(port.apply).not.toHaveBeenCalled()
})

test('shows the saved routing selection and retains its snapshot during unrelated template edits', async () => {
  const savedPlan = { ...plan, configuration: { ...plan.configuration, model: { target: routing.primary, routingPlan: routing } } }
  const updatedRoute = { ...routing, crossProvider: 'allow' as const }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: [updatedRoute] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  expect(view.getByRole('button', { name: 'scenes.chooseRouting' })).toHaveTextContent(routing.name)
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Renamed scene')
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model?.routingPlan).toEqual(routing)
})

test('shows a newly chosen routing selection after saving and reopening the template', async () => {
  seedPlan()
  const nextRoute = { ...routing, id: 'next-route', name: 'Secondary route' }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans: [routing, nextRoute] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-model-mode-routing'))
  const selector = view.getByRole('button', { name: 'scenes.chooseRouting' })
  await fireEvent.press(selector)
  await fireEvent.press(view.getByText(nextRoute.name))
  expect(selector).toHaveTextContent(nextRoute.name)
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model?.routingPlan).toEqual(nextRoute)
  await fireEvent.press(view.getByTestId(`scene-edit-${plan.id}`))
  expect(view.getByRole('button', { name: 'scenes.chooseRouting' })).toHaveTextContent(nextRoute.name)
})

test('retains the saved routing snapshot when its source is no longer available', async () => {
  const savedPlan = { ...plan, configuration: { ...plan.configuration, model: { target: routing.primary, routingPlan: routing } } }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: [] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  expect(view.getByTestId('scene-model-value')).toHaveTextContent(/Primary route/)
  expect(view.getByText('scenes.noRoutingPlans')).toBeTruthy()
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Retained snapshot')
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model?.routingPlan).toEqual(routing)
})

test.each(['another route first', 'updated source'] as const)('keeps the saved routing snapshot when clicking the active model mode with %s', async source => {
  const savedRoute = { ...routing, id: 'saved-route', name: 'Saved route' }
  const savedPlan = { ...plan, configuration: { ...plan.configuration, model: { target: savedRoute.primary, routingPlan: savedRoute } } }
  const routingPlans = source === 'another route first' ? [routing, savedRoute] : [{ ...savedRoute, name: 'Updated route', crossProvider: 'allow' as const }]
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: routingPlans } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-model-mode-routing'))
  expect(view.getByTestId('scene-model-value')).toHaveTextContent(/Saved route/)
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Retained route')
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model?.routingPlan).toEqual(savedRoute)
})

test('replaces the routing snapshot when explicitly selecting its updated source', async () => {
  const savedPlan = { ...plan, configuration: { ...plan.configuration, model: { target: routing.primary, routingPlan: routing } } }
  const updatedRoute = { ...routing, name: 'Updated route', crossProvider: 'allow' as const }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: [updatedRoute] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByRole('button', { name: 'scenes.chooseRouting' }))
  await fireEvent.press(view.getByTestId(`scenes.chooseRouting-option-${routing.id}`))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model?.routingPlan).toEqual(updatedRoute)
})

test('keeps the routing snapshot usable without offering an empty selector when the source is gone', async () => {
  const savedPlan = { ...plan, configuration: { model: { target: routing.primary, routingPlan: routing } } }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: [] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  expect(view.queryByRole('button', { name: 'scenes.chooseRouting' })).toBeNull()
  expect(view.getByText('scenes.routingSnapshotHint')).toBeOnTheScreen()
  expect(view.getByTestId('scene-model-value')).toHaveTextContent('Primary route · Connection A · gpt-4o-mini')
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Saved snapshot')
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model?.routingPlan).toEqual(routing)
})

test('opens connection management without a search or pagination for an empty model catalog', async () => {
  useSettingsStore.setState({ providers: [{ ...provider, models: [], manualModels: [] }] })
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.press(view.getByTestId('scene-model-mode-single'))
  expect(view.getByText('chat.noAvailableModels')).toBeOnTheScreen()
  expect(view.queryByTestId('scene-model-search')).toBeNull()
  expect(view.queryByText('routing.next')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'settings.providerManagement' }))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/providers', params: { returnTo: 'scenes' } })
})

test('shows pagination only for more than one page and keeps search available after no matches', async () => {
  const models = [...Array.from({ length: 15 }, (_, i) => 'entry-' + i), 'other']
  useSettingsStore.setState({ providers: [{ ...provider, models, manualModels: models }] })
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.press(view.getByTestId('scene-choose-model'))
  expect(view.getByTestId('scene-choose-model').props.accessibilityState).toMatchObject({ expanded: true })
  expect(view.getByText('routing.previous')).toBeDisabled()
  await fireEvent.press(view.getByText('routing.next'))
  expect(view.getByTestId('scene-model-a-other')).toBeOnTheScreen()
  expect(view.getByText('routing.next')).toBeDisabled()
  await fireEvent.changeText(view.getByTestId('scene-model-search'), 'entry-')
  expect(view.getByTestId('scene-model-a-entry-0')).toBeOnTheScreen()
  expect(view.getByTestId('scene-model-a-entry-14')).toBeOnTheScreen()
  expect(view.queryByText('routing.next')).toBeNull()
  await fireEvent.changeText(view.getByTestId('scene-model-search'), 'unknown')
  expect(view.getByText('chat.noProviderModelMatches')).toBeOnTheScreen()
  expect(view.getByTestId('scene-model-search')).toBeOnTheScreen()
  expect(view.queryByText('settings.providerManagement')).toBeNull()
  await fireEvent.press(view.getByText('common.close'))
  expect(view.getByTestId('scene-choose-model').props.accessibilityState).toMatchObject({ expanded: false })
})

test('Android back closes the visible picker first and does not intercept other editor sections', async () => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
  const remove = jest.fn()
  const listener = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove })
  try {
    const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
    await fireEvent.press(view.getByTestId('settings-task-edit'))
    await fireEvent.press(view.getByTestId('scene-choose-model'))
    await act(() => { expect(listener.mock.calls.at(-1)?.[1]({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(true) })
    expect(view.queryByTestId('scene-model-picker')).toBeNull()
    expect(view.getByTestId('scene-editor')).toBeOnTheScreen()
    expect(remove).toHaveBeenCalledTimes(1)
    await fireEvent.press(view.getByTestId('scene-choose-model'))
    await fireEvent.press(view.getByTestId('scene-editor-sections-context'))
    expect(remove).toHaveBeenCalledTimes(2)
    await fireEvent.press(view.getByTestId('scene-editor-sections-conversation'))
    expect(view.queryByTestId('scene-model-picker')).toBeNull()
  } finally { listener.mockRestore() }
})

test.each(['keep', 'routing'] as const)('closing the model picker without choosing retains the saved %s configuration', async mode => {
  const savedPlan = { ...plan, configuration: { systemPrompt: 'Scene instructions', ...(mode === 'routing'
    ? { model: { target: routing.primary, routingPlan: routing } } : {}) } }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: [routing] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-choose-model'))
  expect(view.getByTestId('scene-model-picker')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'common.close' }))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Unchanged model')
  expect(view.getByTestId('scene-save')).toBeEnabled()
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration).toEqual(savedPlan.configuration)
})

test('choosing a single model explicitly replaces the saved routing configuration', async () => {
  const savedPlan = { ...plan, configuration: { ...plan.configuration, model: { target: routing.primary, routingPlan: routing } } }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [savedPlan], modelRoutingPlans: [routing] } }))
  const view = await render(<ScenePlansScreen planId={plan.id} port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-choose-model'))
  await fireEvent.press(view.getByTestId('scene-model-a-gpt-4o-mini'))
  expect(view.queryByTestId('scene-model-picker')).toBeNull()
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.model).toEqual({ target: routing.primary })
})

test('saves explicit model, empty scopes and policies, then opens the saved template', async () => {
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await create(view)
  await fireEvent.press(view.getByTestId('scene-editor-sections-resources'))
  await fireEvent.press(view.getByTestId('scene-enabledTools-mode-none'))
  await fireEvent.press(view.getByTestId('scene-knowledgeSources-mode-none'))
  await fireEvent.press(view.getByTestId('scene-editor-sections-context'))
  await fireEvent.press(view.getByTestId('scene-context-mode-custom'))
  await fireEvent.changeText(view.getByTestId('scene-threshold'), '65')
  await fireEvent.press(view.getByTestId('scene-declaration-mode-auto'))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  const saved = useSettingsStore.getState().settings.scenePlans![0]
  expect(saved.configuration).toMatchObject({ model: { target: { providerId: 'a', model: 'gpt-4o-mini' } },
    enabledTools: [], knowledgeSources: [], contextPolicy: { remoteCompactThreshold: 0.65 }, toolDeclarationMode: 'auto' })
  await fireEvent.press(view.getByTestId(`scene-edit-${saved.id}`))
  expect(view.getByTestId('scene-name').props.value).toBe('Writing')
})

test('preserves separators while typing resource IDs and only normalizes the saved selection', async () => {
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Reading room')
  await fireEvent.press(view.getByTestId('scene-editor-sections-resources'))
  await fireEvent.press(view.getByTestId('scene-enabledTools-mode-selected'))
  const manual = () => view.getByLabelText('settingsReferences.manual scenes.enabledTools')
  const input = () => {
    const fields = view.getAllByLabelText('scenes.enabledTools').filter(node => node.props.multiline)
    expect(fields).toHaveLength(1)
    return fields[0]
  }
  await fireEvent.press(manual())
  await fireEvent.changeText(input(), 'ref-a\n')
  expect(input()).toHaveProp('value', 'ref-a\n')
  await fireEvent.changeText(input(), 'ref-a\nref-b,')
  expect(input()).toHaveProp('value', 'ref-a\nref-b,')
  const draft = 'ref-a\nref-b, ref-a，ref-c，'
  await fireEvent.changeText(input(), draft)
  await fireEvent.press(view.getByTestId('scene-editor-sections-context'))
  await fireEvent.press(view.getByTestId('scene-editor-sections-resources'))
  await fireEvent.press(view.getByTestId('scene-enabledTools-mode-none'))
  expect(view.queryByLabelText('settingsReferences.manual scenes.enabledTools')).toBeNull()
  await fireEvent.press(view.getByTestId('scene-enabledTools-mode-selected'))
  await fireEvent.press(manual())
  expect(input()).toHaveProp('value', draft)
  expect(view.getAllByText('scenes.enabledTools')).toHaveLength(1)
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].configuration.enabledTools).toEqual(['ref-a', 'ref-b', 'ref-c'])
})

test('keeps skill variable drafts across temporary mode changes but never saves them for an inactive skill', async () => {
  port.loadCatalog = async () => ({ ...catalog, skillVariables: { reading: [{ name: 'pages', type: 'number' }] } })
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Reading')
  await fireEvent.press(view.getByTestId('scene-editor-sections-resources'))
  await fireEvent.press(view.getByTestId('scene-skillIds-mode-selected'))
  await fireEvent.press(view.getByLabelText('settingsReferences.manual scenes.skillIds'))
  const field = view.getAllByLabelText('scenes.skillIds').find(node => node.props.multiline)!
  await fireEvent.changeText(field, 'reading，')
  await fireEvent.changeText(view.getByLabelText('pages'), '7')
  await fireEvent.press(view.getByTestId('scene-skillIds-mode-keep'))
  expect(view.queryByLabelText('pages')).toBeNull()
  await fireEvent.press(view.getByTestId('scene-skillIds-mode-selected'))
  expect(view.getByLabelText('pages')).toHaveProp('value', '7')
  await fireEvent.press(view.getByTestId('scene-skillIds-mode-none'))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  const configuration = useSettingsStore.getState().settings.scenePlans![0].configuration
  expect(configuration.skillIds).toEqual([])
  expect(configuration.skillVariables).toBeUndefined()
})

test('failed template writes retain the local editor and retry with the original revision', async () => {
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await create(view)
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saveFailed'))
  expect(view.getByTestId('scene-name').props.value).toBe('Writing')
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([])
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans![0].revision).toBe(1)
})

test('a concurrent edit keeps the draft and permits saving a separate plan without overwriting the winner', async () => {
  seedPlan()
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-edit-research'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Local')
  await act(async () => useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [{ ...plan, name: 'Remote', revision: 2 }] } })))
  expect(view.getByTestId('scene-name').props.value).toBe('Local')
  expect(view.getByTestId('scene-save')).toBeDisabled()
  await fireEvent.press(view.getByTestId('scene-save-as-new'))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans?.map(item => item.name)).toEqual(['Remote', 'Local'])
})

test('preview is read-only, application rejects duplicate clicks and opens the actual resulting conversation', async () => {
  seedPlan()
  let finish!: (value: { conversation: Conversation; persisted: boolean }) => void
  ;(port.apply as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const open = jest.fn()
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={open} />)
  await fireEvent.press(view.getByTestId('scene-saved-research'))
  await fireEvent.press(view.getByTestId('scene-preview'))
  await waitFor(() => expect(view.getByTestId('scene-application-preview')).toBeTruthy())
  expect(port.apply).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('scene-apply'))
  await fireEvent.press(view.getByTestId('scene-apply'))
  expect(port.apply).toHaveBeenCalledTimes(1)
  await act(async () => finish({ conversation, persisted: true }))
  await waitFor(() => expect(view.getByTestId('scene-applied')).toBeTruthy())
  await fireEvent.press(view.getByTestId('scene-open-conversation'))
  expect(open).toHaveBeenCalledWith('c')
})

test.each([
  'focused keyboard', 'focused keyboard click', 'pointer', 'unfocused', 'moved focus', 'moved focus then body', 'left route', 'native',
] as const)('hands off initial preview focus for %s only when the button still owns focus', async activation => {
  if (activation !== 'native') Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  seedPlan()
  const body = {}, other = {}
  const pageLocation = { href: 'http://localhost/settings/scenes' }
  const listeners = new Set<(event: { target: object }) => void>()
  const ownerDocument = { body, activeElement: body, defaultView: { location: pageLocation },
    addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
  }
  const trigger = { ownerDocument, isConnected: true }
  const heading = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = heading }) }
  mockPreviewHeading = heading
  ownerDocument.activeElement = activation === 'unfocused' ? other : trigger
  const preview = await port.preview(plan.id, { kind: 'conversation', conversationId: 'c' })
  let finish!: (value: typeof preview) => void
  ;(port.preview as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-saved-research'))
  const nativeEvent = activation === 'pointer' ? { type: 'click', detail: 1, pointerType: 'mouse' }
    : activation === 'focused keyboard click' ? { type: 'click', detail: 0 } : { type: 'keyup' }
  // RN Web can report the document as currentTarget on keyboard release.
  await fireEvent(view.getByTestId('scene-preview'), 'press', { nativeEvent, currentTarget: ownerDocument, target: trigger })
  expect(view.queryByTestId('scene-application-preview')).toBeNull()
  if (activation === 'moved focus' || activation === 'moved focus then body') {
    ownerDocument.activeElement = other
    for (const listener of listeners) listener({ target: other })
  }
  if (activation === 'focused keyboard' || activation === 'moved focus then body') ownerDocument.activeElement = body
  if (activation === 'left route') pageLocation.href = 'http://localhost/settings'
  const active = ownerDocument.activeElement

  await act(async () => finish(preview))

  const review = view.getByRole('header', { name: 'modelEnvironment.changeCount' })
  const handoff = activation === 'focused keyboard' || activation === 'focused keyboard click'
  expect(heading.focus).toHaveBeenCalledTimes(handoff ? 1 : 0)
  expect(ownerDocument.activeElement).toBe(handoff ? heading : active)
  expect(review.props.tabIndex).toBe(activation === 'native' ? undefined : -1)
  expect(listeners.size).toBe(0)

  if (handoff) {
    const refresh = { ownerDocument }
    ownerDocument.activeElement = refresh
    await fireEvent(view.getByTestId('scene-refresh-preview'), 'press', { nativeEvent, target: refresh })
    expect(heading.focus).toHaveBeenCalledTimes(1)
    expect(ownerDocument.activeElement).toBe(refresh)
  }
})

test.each(['refresh', 'apply', 'apply after blur', 'apply by pointer', 'apply after tab'] as const)(
  'keeps keyboard navigation at the scene action or its result: %s', async action => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
    seedPlan()
    const body = {}
    const listeners = new Set<(event: { target: object }) => void>()
    const ownerDocument = { body, activeElement: body,
      addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
      removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
    }
    const trigger = { ownerDocument, isConnected: true, focus: jest.fn() }
    const result = { ownerDocument, isConnected: true, focus: jest.fn() }
    const screen = () => <ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />
    const view = await render(screen())
    await fireEvent.press(view.getByTestId('scene-saved-research'))
    await fireEvent.press(view.getByTestId('scene-preview'))
    const refresh = action === 'refresh'
    const preview = await port.preview(plan.id, { kind: 'conversation', conversationId: 'c' })
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    if (refresh) (port.preview as jest.Mock).mockImplementationOnce(() => pending.then(() => preview))
    else (port.apply as jest.Mock).mockImplementationOnce(() => pending.then(() => ({ conversation, persisted: true })))
    mockPreviewHeading = result
    ownerDocument.activeElement = trigger
    const nativeEvent = action === 'apply by pointer' ? { type: 'click', detail: 1, pointerType: 'mouse' } : { type: 'keyup' }
    await fireEvent(view.getByTestId(refresh ? 'scene-refresh-preview' : 'scene-apply'), 'press', { nativeEvent, target: trigger })
    if (action === 'apply after blur') {
      mockFocused = false
      await view.rerender(screen())
      expect(listeners.size).toBe(0)
    }
    if (action === 'apply after tab') for (const listener of listeners) listener({ target: {} })
    ownerDocument.activeElement = body
    await act(async () => finish())
    if (!refresh) expect(view.getByText('scenes.applied').props.tabIndex).toBe(-1)
    expect(trigger.focus).toHaveBeenCalledTimes(refresh ? 1 : 0)
    expect(result.focus).toHaveBeenCalledTimes(action === 'apply' ? 1 : 0)
    expect(listeners.size).toBe(0)
  },
)

test.each(['failure', 'unmount', 'blur'] as const)('releases pending preview focus listeners after %s', async outcome => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  seedPlan()
  const body = {}
  const listeners = new Set<(event: { target: object }) => void>()
  const ownerDocument = { body, activeElement: body,
    addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
  }
  const trigger = { ownerDocument }
  const heading = { ownerDocument, isConnected: true, focus: jest.fn() }
  mockPreviewHeading = heading
  const preview = await port.preview(plan.id, { kind: 'conversation', conversationId: 'c' })
  let resolve!: (value: typeof preview) => void
  let reject!: (reason: Error) => void
  ;(port.preview as jest.Mock).mockImplementationOnce(() => new Promise((finish, fail) => { resolve = finish; reject = fail }))
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-saved-research'))
  ownerDocument.activeElement = trigger
  await fireEvent(view.getByTestId('scene-preview'), 'press', { nativeEvent: { type: 'keyup' }, target: trigger, currentTarget: ownerDocument })
  expect(listeners.size).toBeGreaterThan(0)
  if (outcome === 'unmount') {
    await view.unmount()
    expect(listeners.size).toBe(0)
    await act(async () => resolve(preview))
  } else if (outcome === 'blur') {
    mockFocused = false
    await view.rerender(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
    expect(listeners.size).toBe(0)
    await act(async () => resolve(preview))
    expect(view.queryByTestId('scene-application-preview')).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
  } else {
    await act(async () => reject(new Error('preview unavailable')))
    expect(view.getByRole('alert')).toHaveTextContent('scenes.previewFailed')
    expect(view.queryByTestId('scene-application-preview')).toBeNull()
  }
  expect(heading.focus).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
})

test.each(['revision', 'content'] as const)('changing the target clears the preview; changed template %s disables the old preview', async change => {
  seedPlan()
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-saved-research'))
  await fireEvent.press(view.getByTestId('scene-preview'))
  await waitFor(() => expect(view.getByTestId('scene-apply')).toBeTruthy())
  const replacement = change === 'revision' ? { ...plan, revision: 2 } : { ...plan, configuration: { systemPrompt: 'Restored instructions' } }
  await act(async () => useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [replacement] } })))
  expect(view.getByTestId('scene-apply')).toBeDisabled()
  expect(view.getByTestId('scene-preview-stale')).toBeTruthy()
  await fireEvent.press(view.getByLabelText('scenes.target'))
  await fireEvent.press(view.getByTestId('scene-target-option-new'))
  expect(view.queryByTestId('scene-application-preview')).toBeNull()
  expect(view.getByTestId('scene-preview')).toBeTruthy()
  expect(port.apply).not.toHaveBeenCalled()
})

test('chooses and previews an older saved chat from the catalog without hydrating or selecting it', async () => {
  seedPlan()
  loadSummaryPage.mockResolvedValueOnce({ summaries: [{ id: 'recent', title: 'Recent', updatedAt: 5 }], hasMore: true, nextCursor: 'older' })
    .mockRejectedValueOnce(new Error('temporary read failure'))
    .mockResolvedValueOnce({ summaries: [{ id: 'archived', title: 'Archived reports', updatedAt: 2 }], hasMore: false })
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  expect(loadSummaryPage).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('scene-saved-research'))
  expect(view.getByText('Current work')).toBeTruthy()
  await fireEvent.press(view.getByTestId('scene-target-older'))
  expect(view.getByRole('alert')).toHaveTextContent('scenes.targetReadFailed')
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(loadSummaryPage.mock.calls.map(([request]) => request?.cursor)).toEqual([undefined, 'older', 'older'])
  await fireEvent.press(view.getByLabelText('scenes.target'))
  expect(view.getByTestId('scene-target-option-conversation:recent')).toBeTruthy()
  await fireEvent.press(view.getByTestId('scene-target-option-conversation:archived'))
  expect(view.getByText('Archived reports')).toBeTruthy()
  await fireEvent.press(view.getByTestId('scene-preview'))
  expect(port.preview).toHaveBeenCalledWith(plan.id, { kind: 'conversation', conversationId: 'archived' })
  expect(useChatStore.getState().conversations.map(chat => chat.id)).toEqual(['c'])
  expect(useChatStore.getState().currentId).toBe('c')
})

test('all theme families retain text and policies while editing', async () => {
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await create(view)
  await fireEvent.press(view.getByTestId('scene-editor-sections-context'))
  await fireEvent.press(view.getByTestId('scene-context-mode-custom'))
  await fireEvent.changeText(view.getByTestId('scene-threshold'), '65')
  const nameInput = view.getByTestId('scene-name')
  const thresholdInput = view.getByTestId('scene-threshold')
  for (const themeId of ['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const) {
    await act(async () => useSettingsStore.setState(state => ({ settings: { ...state.settings, themeId, theme: 'dark' } })))
    expect(view.getByTestId('scene-name').props.value).toBe('Writing')
    expect(view.getByTestId('scene-threshold').props.value).toBe('65')
    expect(view.getByTestId('scene-name')).toBe(nameInput)
    expect(view.getByTestId('scene-threshold')).toBe(thresholdInput)
  }
})

test('review prioritizes changed values while unchanged values and resource scope remain inspectable without applying', async () => {
  seedPlan()
  ;(port.preview as jest.Mock).mockResolvedValueOnce({ plan, target: { kind: 'conversation', conversationId: 'c' },
    before: conversation, after: { ...conversation, systemPrompt: 'New instructions' }, catalog,
    changes: [{ field: 'temperature', before: 0.6, after: 0.6, changed: false },
      { field: 'systemPrompt', before: 'Original', after: 'New instructions', changed: true }],
    issues: [{ kind: 'provider-disabled', label: 'Connection A' }], warnings: [], previewedAt: 2 })
  const view = await render(<ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} />)
  await fireEvent.press(view.getByTestId('scene-saved-research'))
  await fireEvent.press(view.getByTestId('scene-preview'))
  await waitFor(() => expect(view.getByTestId('scene-change-systemPrompt')).toBeTruthy())
  expect(view.queryByTestId('scene-change-temperature')).toBeNull()
  expect(view.queryByTestId('scene-preview-details')).toBeNull()
  expect(view.getByTestId('scene-preview-issues')).toBeTruthy()
  expect(view.getByTestId('scene-apply')).toBeDisabled()
  await fireEvent.press(view.getByTestId('scene-preview-unchanged-toggle'))
  expect(view.getByTestId('scene-change-temperature')).toBeTruthy()
  await fireEvent.press(view.getByTestId('scene-preview-details-toggle'))
  expect(view.getByTestId('scene-preview-details')).toBeTruthy()
  expect(view.getByTestId('scene-preview-issues')).toBeTruthy()
  expect(view.getByTestId('scene-apply')).toBeDisabled()
  expect(port.apply).not.toHaveBeenCalled()
})

import type { ReactNode } from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react-native'
import { Platform, Text } from 'react-native'
import { router, Stack } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { routingQueue } from 'expo-router/build/global-state/routingQueue'
import { store } from 'expo-router/build/global-state/router-store'
import type { ScenePlan } from '@/core'
import ScenePlansRoute from '../../../../app/settings/scenes'
import './ScenePlansScreen'
import type { ScenePlanForm } from './scenePlanForm'
import type { ScenePlanWorkspacePort } from './scenePlanWorkspacePort'

const mockConfirm = jest.fn<Promise<boolean>, [unknown]>()
const mockDialog = { confirm: mockConfirm }
const mockTranslate = (key: string) => key
const mockRouteMounted = jest.fn()
const mockRouteUnmounted = jest.fn()
const mockSavePlan = jest.fn()
const mockRemovePlan = jest.fn()
const mockSettingsState = {
  settings: { scenePlans: [] as ScenePlan[], remoteCompactThreshold: 0.8 },
  providers: [], saveScenePlan: mockSavePlan, removeScenePlan: mockRemovePlan,
}
const mockChatState = { conversations: [], currentId: null }
let mockPort: ScenePlanWorkspacePort

jest.mock('@/bootstrap/scenePlanRuntime', () => ({ get scenePlanRuntime() { return mockPort } }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {
  loadSummaryPage: async () => ({ summaries: [], hasMore: false }),
} }))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: (select: (state: typeof mockSettingsState) => unknown) => select(mockSettingsState),
}))
jest.mock('@/store/chatStore', () => ({
  useChatStore: (select: (state: typeof mockChatState) => unknown) => select(mockChatState),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal', mode: 'light',
}) }))
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({
  useWorkspaceViewport: () => ({ width: 360, height: 640, scale: 1, fontScale: 1 }),
}))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: (load: () => Promise<{ default: React.ComponentType<any> }>) => {
  const React = jest.requireActual<typeof import('react')>('react')
  const Component = React.lazy(load)
  return (props: any) => <React.Suspense fallback={null}><Component {...props} /></React.Suspense>
} }))
jest.mock('@/components/settings/SettingsPageShell', () => ({ SettingsPageShell: ({ children }: { children: ReactNode }) => {
  const React = jest.requireActual<typeof import('react')>('react')
  const { Text } = jest.requireActual<typeof import('react-native')>('react-native')
  const { useRoute, useLocalSearchParams, usePathname } = jest.requireActual<typeof import('expo-router')>('expo-router')
  const { SettingsEditBoundary } = jest.requireActual<typeof import('@/components/settings/SettingsEditBoundary')>('@/components/settings/SettingsEditBoundary')
  const route = useRoute()
  const pathname = usePathname()
  const params = useLocalSearchParams<{ conversationId?: string; action?: string }>()
  React.useEffect(() => {
    mockRouteMounted()
    return () => { mockRouteUnmounted() }
  }, [])
  return <SettingsEditBoundary>
    <Text testID="scene-route-key">{route.key}</Text>
    <Text testID="scene-route-path">{pathname}</Text>
    <Text testID="scene-route-intent">{`${params.conversationId}:${params.action}`}</Text>
    {children}
  </SettingsEditBoundary>
} }))
jest.mock('@/components/settings/SettingsTaskWorkspace', () => ({ SettingsTaskWorkspace: ({ tasks, value, overview }: {
  tasks: { id: string; content: ReactNode }[]; value: string | null; overview: ReactNode
}) => tasks.find(task => task.id === value)?.content ?? overview }))
jest.mock('@/components/ui/isle', () => ({
  useIsleDialog: () => mockDialog,
  IsleButton: ({ label, onPress, disabled, busy, testID }: {
    label: string; onPress: () => void; disabled?: boolean; busy?: boolean; testID?: string
  }) => {
    const { Pressable, Text } = jest.requireActual<typeof import('react-native')>('react-native')
    return <Pressable onPress={onPress} disabled={disabled || busy} testID={testID} accessibilityRole="button">
      <Text>{label}</Text>
    </Pressable>
  },
  IsleSelect: () => null,
}))
jest.mock('./ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('./ScenePlanCard', () => ({ ScenePlanCard: () => null }))
jest.mock('./ScenePlanPreview', () => ({ ScenePlanPreview: () => null }))
jest.mock('./ScenePlanEditor', () => ({ ScenePlanEditor: ({ form, disabled, onChange }: {
  form: ScenePlanForm; disabled: boolean; onChange: (form: ScenePlanForm) => void
}) => {
  const { Text, TextInput, View } = jest.requireActual<typeof import('react-native')>('react-native')
  return <View testID="scene-editor">
    <TextInput testID="scene-name" value={form.plan.name} editable={!disabled}
      onChangeText={name => onChange({ ...form, plan: { ...form.plan, name } })} />
    <Text testID="capture-source">{form.plan.configuration.systemPrompt}</Text>
  </View>
} }))

const routes = {
  _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
  index: () => <Text>Home</Text>,
  'settings/scenes': ScenePlansRoute,
}

beforeEach(() => {
  mockConfirm.mockReset().mockResolvedValue(false)
  mockRouteMounted.mockClear()
  mockRouteUnmounted.mockClear()
  mockSavePlan.mockClear()
  mockRemovePlan.mockClear()
  mockSettingsState.settings.scenePlans = []
  mockPort = {
    loadCatalog: jest.fn(async () => ({ tools: [], knowledge: [], skills: [], skillVariables: {} })),
    capture: jest.fn(async id => ({ systemPrompt: `Source ${id}` })),
    preview: jest.fn(), apply: jest.fn(),
  }
})
afterEach(() => jest.restoreAllMocks())

function deferredConfirmation() {
  let resolve!: (approved: boolean) => void
  const promise = new Promise<boolean>(accept => { resolve = accept })
  return { promise, resolve }
}

async function openCapturedDraft() {
  const view = await renderRouter(routes, { initialUrl: '/settings/scenes?conversationId=A&action=capture' })
  await waitFor(() => expect(view.getByTestId('capture-source')).toHaveTextContent('Source A'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Unpublished research')
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  return { view, routeKey: view.getByTestId('scene-route-key').props.children }
}

async function openSavedPlan() {
  mockSettingsState.settings.scenePlans = [{
    schema: 'islemind.scene-plan.v1', id: 'saved-scene', name: 'Saved scene', revision: 1,
    configuration: { systemPrompt: 'Saved scene instructions' },
  }]
  const view = await renderRouter(routes, { initialUrl: '/' })
  await act(() => router.push('/settings/scenes?planId=saved-scene'))
  await waitFor(() => expect(view.getByTestId('scene-name')).toHaveProp('value', 'Saved scene'))
  expect(router.canGoBack()).toBe(true)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockPort.capture).not.toHaveBeenCalled()
  return view
}

it('confirms the first live saved-scene input before Android native Back removes the route', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const view = await openSavedPlan()
  const rejected = deferredConfirmation()
  mockConfirm.mockReturnValueOnce(rejected.promise)

  await act(async () => {
    view.getByTestId('scene-name').props.onChangeText('Keep this first scene edit')
    router.back()
    // Expo queues imperative actions for an effect; dispatch this native removal before the input renders.
    routingQueue.run(store.navigationRef)
    await Promise.resolve()
  })

  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('scene-route-path')).toHaveTextContent('/settings/scenes')
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Keep this first scene edit')
  expect(mockRouteUnmounted).not.toHaveBeenCalled()
  await act(() => rejected.resolve(false))
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Keep this first scene edit')
  expect(view.getByTestId('scene-route-path')).toHaveTextContent('/settings/scenes')

  const accepted = deferredConfirmation()
  mockConfirm.mockReturnValueOnce(accepted.promise)
  await act(async () => {
    router.back()
    routingQueue.run(store.navigationRef)
  })
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockRouteUnmounted).not.toHaveBeenCalled()
  await act(() => accepted.resolve(true))
  await waitFor(() => expect(view.getByText('Home')).toBeOnTheScreen())
  expect(view.queryByTestId('scene-name')).toBeNull()
  expect(mockRouteMounted).toHaveBeenCalledTimes(1)
  expect(mockRouteUnmounted).toHaveBeenCalledTimes(1)
  expect(router.canGoBack()).toBe(false)
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockSavePlan).not.toHaveBeenCalled()
  expect(mockPort.apply).not.toHaveBeenCalled()
  expect(mockSettingsState.settings.scenePlans[0].name).toBe('Saved scene')
})

it('confirms the first live saved-scene input before cancelling the editor', async () => {
  const view = await openSavedPlan()
  const rejected = deferredConfirmation()
  mockConfirm.mockReturnValueOnce(rejected.promise)

  await act(async () => {
    view.getByTestId('scene-name').props.onChangeText('Keep this first scene edit')
    fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
    await Promise.resolve()
  })

  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Keep this first scene edit')
  await act(() => rejected.resolve(false))
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Keep this first scene edit')

  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
  expect(view.queryByTestId('scene-name')).toBeNull()
  expect(view.getByTestId('scene-route-path')).toHaveTextContent('/settings/scenes')
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockRouteMounted).toHaveBeenCalledTimes(1)
  expect(mockRouteUnmounted).not.toHaveBeenCalled()
  expect(mockSavePlan).not.toHaveBeenCalled()
  expect(mockPort.apply).not.toHaveBeenCalled()
  expect(mockSettingsState.settings.scenePlans[0].name).toBe('Saved scene')
})

it('confirms an unsaved capture before replacing it after params change on the same scene route', async () => {
  const { view, routeKey } = await openCapturedDraft()
  const approval = deferredConfirmation()
  mockConfirm.mockReturnValueOnce(approval.promise)

  await act(() => router.setParams({ conversationId: 'B', action: 'capture' }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  expect(view.getByTestId('scene-route-intent')).toHaveTextContent('B:capture')
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  expect(view.getByTestId('capture-source')).toHaveTextContent('Source A')
  expect(mockPort.capture).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.discardTitle' }))

  await act(() => approval.resolve(true))
  await waitFor(() => expect(view.getByTestId('capture-source')).toHaveTextContent('Source B'))
  expect(view.getByTestId('scene-name')).toHaveProp('value', '')
  expect(mockPort.capture).toHaveBeenNthCalledWith(1, 'A')
  expect(mockPort.capture).toHaveBeenNthCalledWith(2, 'B')
  expect(mockPort.capture).toHaveBeenCalledTimes(2)
  expect(view.getByTestId('scene-route-key')).toHaveTextContent(routeKey)
  expect(mockRouteMounted).toHaveBeenCalledTimes(1)
  expect(mockRouteUnmounted).not.toHaveBeenCalled()
  expect(mockSavePlan).not.toHaveBeenCalled()
  expect(mockPort.apply).not.toHaveBeenCalled()
})

it.each(['new input', 'changed and restored', 'same input'] as const)('rechecks %s before accepting a capture replacement', async input => {
  const { view } = await openCapturedDraft()
  const approval = deferredConfirmation()
  mockConfirm.mockReturnValueOnce(approval.promise)

  await act(() => router.setParams({ conversationId: 'B', action: 'capture' }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  await act(async () => {
    const change = view.getByTestId('scene-name').props.onChangeText
    if (input !== 'same input') change('Latest unpublished name')
    if (input !== 'new input') change('Unpublished research')
    approval.resolve(true)
    await Promise.resolve()
  })

  if (input === 'same input') {
    await waitFor(() => expect(view.getByTestId('capture-source')).toHaveTextContent('Source B'))
    expect(view.getByTestId('scene-name')).toHaveProp('value', '')
    expect(mockPort.capture).toHaveBeenCalledTimes(2)
    expect(mockPort.capture).toHaveBeenNthCalledWith(2, 'B')
  } else {
    expect(view.getByTestId('scene-name')).toHaveProp('value', input === 'new input' ? 'Latest unpublished name' : 'Unpublished research')
    expect(view.getByTestId('capture-source')).toHaveTextContent('Source A')
    expect(mockPort.capture).toHaveBeenCalledTimes(1)
    expect(mockPort.capture).not.toHaveBeenCalledWith('B')
  }
  expect(mockSavePlan).not.toHaveBeenCalled()
  expect(mockPort.apply).not.toHaveBeenCalled()
})

it('keeps the draft when approval refers to superseded params and requests consent for the latest capture', async () => {
  const { view, routeKey } = await openCapturedDraft()
  const supersededApproval = deferredConfirmation()
  const latestApproval = deferredConfirmation()
  mockConfirm.mockReturnValueOnce(supersededApproval.promise).mockReturnValueOnce(latestApproval.promise)

  await act(() => router.setParams({ conversationId: 'B', action: 'capture' }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  await act(() => router.setParams({ conversationId: 'C', action: 'capture' }))
  expect(view.getByTestId('scene-route-intent')).toHaveTextContent('C:capture')
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')

  await act(() => supersededApproval.resolve(true))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(2))
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  expect(view.getByTestId('capture-source')).toHaveTextContent('Source A')
  expect(mockPort.capture).toHaveBeenCalledTimes(1)

  await act(() => latestApproval.resolve(true))
  await waitFor(() => expect(view.getByTestId('capture-source')).toHaveTextContent('Source C'))
  expect(mockPort.capture).toHaveBeenNthCalledWith(1, 'A')
  expect(mockPort.capture).toHaveBeenNthCalledWith(2, 'C')
  expect(mockPort.capture).toHaveBeenCalledTimes(2)
  expect(view.getByTestId('scene-route-key')).toHaveTextContent(routeKey)
  expect(mockRouteMounted).toHaveBeenCalledTimes(1)
  expect(mockRouteUnmounted).not.toHaveBeenCalled()
  expect(mockSavePlan).not.toHaveBeenCalled()
  expect(mockPort.apply).not.toHaveBeenCalled()
})

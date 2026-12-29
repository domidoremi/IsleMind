import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { router } from 'expo-router'
import { ScenePlansScreen } from './ScenePlansScreen'
import { SettingsEditBoundary } from '@/components/settings/SettingsEditBoundary'
import { useSettingsStore } from '@/store/settingsStore'
import { useChatStore } from '@/store/chatStore'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import type { ScenePlan } from '@/core'
import type { Conversation } from '@/types/chatContracts'
import type { ScenePlanCatalog, ScenePlanPreview, ScenePlanWorkspacePort } from './scenePlanWorkspacePort'
import {
  bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence,
  type SettingsStorePersistence,
} from './settingsStorePersistenceCommand'

const mockConfirm = jest.fn(async () => true)
let mockFocused = true
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), dismissTo: jest.fn() },
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
  useNavigation: () => ({ dispatch: jest.fn(), addListener: () => () => undefined }),
  useNavigationContainerRef: () => ({ getRootState: () => undefined }),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: () => undefined }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { name?: string }) => key === 'scenes.deleteMessage' ? key + ':' + values?.name : key,
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const state = jest.requireActual('@/store/settingsStore').useSettingsStore((value: typeof initialSettings) => value.settings)
  return { colors: jest.requireActual('@/theme/colors').getColors(state.theme === 'dark' ? 'dark' : 'light', state.themeId),
    canonicalThemeId: state.themeId }
} }))
jest.mock('@/hooks/useThemeMotion', () => ({ useThemeMotion: () => ({
  intensity: 'none', from: {}, animate: {}, transition: { duration: 0 },
}) }))
jest.mock('moti', () => ({ MotiView: jest.requireActual('react-native').View }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/settings/SettingsTaskWorkspace', () => ({
  SettingsTaskWorkspace: ({ tasks, value, onTaskChange, overview }: any) => {
    const { Pressable, View, Text } = jest.requireActual('react-native')
    const leave = jest.requireActual('@/components/settings/SettingsEditBoundary').useSettingsLeave()
    const current = tasks.find((task: any) => task.id === value)
    return <View>{current ? <>
      <Pressable testID="workspace-back" onPress={() => void leave(() => onTaskChange(undefined))}><Text>Back</Text></Pressable>
      {current.content}
    </> : <>
      {tasks.map((task: any) => <Pressable key={task.id} testID={`settings-task-${task.id}`}
        onPress={() => onTaskChange(task.id)}><Text>{task.title}</Text></Pressable>)}
      {overview}
    </>}</View>
  },
}))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: ({ children, role, ...props }: any) => {
  const { View } = jest.requireActual('react-native')
  return <View {...props}>{children}</View>
} }))
jest.mock('@/components/ui/isle', () => {
  const React = jest.requireActual('react')
  const { Pressable, Text, TextInput, View } = jest.requireActual('react-native')
  return {
    IslePressable: Pressable, useIsleDialog: () => ({ confirm: mockConfirm }),
    IsleButton: ({ label, onPress, disabled, busy, testID, accessibilityLabel }: any) =>
      <Pressable onPress={onPress} disabled={disabled || busy} accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label} testID={testID}><Text>{label}</Text></Pressable>,
    IsleInput: ({ label, inputStyle, ...props }: any) => <TextInput {...props} style={inputStyle} />,
    IsleSelect: ({ options, value, onChange, testID, accessibilityLabel, disabled }: any) => {
      const [open, setOpen] = React.useState(false)
      return <View testID={testID}><Pressable accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? 'Select'} disabled={disabled} onPress={() => setOpen(!open)}>
        <Text>{options.find((option: any) => option.value === value)?.label ?? 'Select'}</Text>
      </Pressable>{open ? options.map((option: any) => <Pressable key={option.value}
        testID={`${testID}-option-${option.value}`} disabled={disabled}
        onPress={() => { onChange(option.value); setOpen(false) }}><Text>{option.label}</Text></Pressable>) : null}</View>
    },
  }
})
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  providerModelAvailabilityRuntime: {},
  withProviderModelAvailabilityChanges: async (_ids: string[], work: () => Promise<unknown>) => work(),
}))

const initialSettings = useSettingsStore.getState()
const initialChat = useChatStore.getState()
const initialPlatform = Platform.OS
const original: ScenePlan = {
  schema: 'islemind.scene-plan.v1', id: 'original-scene', name: 'Research', revision: 1,
  description: 'Original purpose', configuration: { systemPrompt: 'Original instructions', enabledTools: [] },
}
const catalog: ScenePlanCatalog = { tools: [], knowledge: [], skills: [], skillVariables: {} }
const conversation: Conversation = { id: 'preview-target', title: 'Current work', providerId: '', model: '', systemPrompt: 'Before',
  temperature: 0.6, maxTokens: 1024, messages: [], createdAt: 1, updatedAt: 1 }
function scenePreview(systemPrompt: string): ScenePlanPreview {
  return { plan: original, target: { kind: 'new' }, before: conversation, after: { ...conversation, systemPrompt },
    changes: [{ field: 'systemPrompt', before: conversation.systemPrompt, after: systemPrompt, changed: true }],
    catalog, issues: [], warnings: [], previewedAt: 2 }
}
let persistence: SettingsStorePersistence
let save: jest.Mock
let port: ScenePlanWorkspacePort
beforeEach(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
  mockFocused = true
  mockConfirm.mockReset().mockResolvedValue(true)
  save = jest.fn(async () => undefined)
  persistence = {
    settings: { load: async () => null, save },
    providers: { load: async () => [], save: async () => undefined },
  }
  bindSettingsStorePersistence(persistence)
  useSettingsStore.setState({ ...initialSettings, providers: [], settings: {
    ...initialSettings.settings, scenePlans: [original], theme: 'light', themeId: 'minimal',
  } }, true)
  useChatStore.setState({ ...initialChat, conversations: [], currentId: null }, true)
  port = {
    loadCatalog: jest.fn(async () => catalog), capture: jest.fn(async () => original.configuration),
    preview: jest.fn(), apply: jest.fn(),
  }
})
afterEach(async () => {
  await flushPersistedSettings().catch(() => undefined)
  releaseSettingsStorePersistence(persistence)
  useSettingsStore.setState(initialSettings, true)
  useChatStore.setState(initialChat, true)
  Object.defineProperty(Platform, 'OS', { configurable: true, value: initialPlatform })
})
const conversations = { loadSummaryPage: async () => ({ summaries: [], hasMore: false }) }
const workspace = (props: Partial<Parameters<typeof ScenePlansScreen>[0]> = {}) =>
  <SettingsEditBoundary><ScenePlansScreen port={port} conversations={conversations} onOpenConversation={() => undefined} {...props} /></SettingsEditBoundary>
const screen = (props: Partial<Parameters<typeof ScenePlansScreen>[0]> = {}) => render(workspace(props))
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}
async function openDraft(view: Awaited<ReturnType<typeof render>>) {
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Unpublished research')
  await fireEvent.changeText(view.getByTestId('scene-description'), 'Unpublished purpose')
}
async function failSave(view: Awaited<ReturnType<typeof render>>) {
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saveFailed'))
  expect(view.getByTestId('scene-save')).not.toBeDisabled()
}

it.each(['preview', 'capture'] as const)('releases pending %s busy state and update blockers on blur', async operation => {
  const pending = deferred<void>()
  if (operation === 'preview') {
    ;(port.preview as jest.Mock).mockImplementationOnce(async () => { await pending.promise; return scenePreview('Late preview') })
  } else {
    ;(port.capture as jest.Mock).mockImplementationOnce(async () => { await pending.promise; return original.configuration })
  }
  const props = operation === 'capture' ? { conversationId: 'capture-source', captureOnOpen: true } : {}
  const view = await screen(props)
  try {
    if (operation === 'preview') {
      await fireEvent.press(view.getByTestId('scene-saved-original-scene'))
      await fireEvent.press(view.getByTestId('scene-preview'))
    }
    await waitFor(() => expect(port[operation]).toHaveBeenCalledTimes(1))
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    mockFocused = false
    await view.rerender(workspace(props))
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    expect(view.getByTestId(operation === 'preview' ? 'scene-preview' : 'scene-edit-original-scene')).not.toBeDisabled()
    await act(async () => { pending.resolve(); await pending.promise })
    expect(view.queryByTestId('scene-application-preview')).toBeNull()
    expect(view.queryByTestId('scene-editor')).toBeNull()
    expect(view.queryByTestId('scene-feedback')).toBeNull()
  } finally { await act(async () => { pending.resolve(); await pending.promise }) }
})

it.each([
  ['preview', 'success'], ['preview', 'failure'], ['capture', 'success'], ['capture', 'failure'],
] as const)('keeps a refocused %s locked when the retired request ends with %s', async (operation, outcome) => {
  const retired = deferred<void>()
  const current = deferred<void>()
  if (operation === 'preview') {
    ;(port.preview as jest.Mock)
      .mockImplementationOnce(async () => { await retired.promise; return scenePreview('Obsolete preview') })
      .mockImplementationOnce(async () => { await current.promise; return scenePreview('Current preview') })
  } else {
    ;(port.capture as jest.Mock)
      .mockImplementationOnce(async () => { await retired.promise; return { systemPrompt: 'Obsolete capture' } })
      .mockImplementationOnce(async () => { await current.promise; return { systemPrompt: 'Current capture' } })
  }
  const props = operation === 'capture' ? { conversationId: 'capture-source', captureOnOpen: true } : {}
  const view = await screen(props)
  try {
    if (operation === 'preview') {
      await fireEvent.press(view.getByTestId('scene-saved-original-scene'))
      await fireEvent.press(view.getByTestId('scene-preview'))
    }
    await waitFor(() => expect(port[operation]).toHaveBeenCalledTimes(1))
    mockFocused = false
    await view.rerender(workspace(props))
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    mockFocused = true
    await view.rerender(workspace(props))
    if (operation === 'preview') await fireEvent.press(view.getByTestId('scene-preview'))
    await waitFor(() => expect(port[operation]).toHaveBeenCalledTimes(2))
    await act(async () => {
      if (outcome === 'success') retired.resolve()
      else retired.reject(Error('Obsolete read failure'))
      await retired.promise.catch(() => undefined)
    })
    expect(view.queryByTestId('scene-application-preview')).toBeNull()
    expect(view.queryByTestId('scene-editor')).toBeNull()
    expect(view.queryByTestId('scene-feedback')).toBeNull()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    expect(view.getByTestId(operation === 'preview' ? 'scene-preview' : 'scene-edit-original-scene')).toBeDisabled()
    await fireEvent.press(view.getByTestId(operation === 'preview' ? 'scene-preview' : 'scene-edit-original-scene'))
    expect(port[operation]).toHaveBeenCalledTimes(2)
    await act(async () => { current.resolve(); await current.promise })
    if (operation === 'preview') {
      expect(view.getByTestId('scene-application-preview')).toBeTruthy()
      expect(view.getByTestId('scene-apply')).not.toBeDisabled()
      expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    } else expect(view.getByTestId('scene-system-prompt')).toHaveProp('value', 'Current capture')
  } finally {
    await act(async () => { retired.resolve(); current.resolve(); await Promise.allSettled([retired.promise, current.promise]) })
  }
})

it('retains a completed capture draft and its update blocker across blur and refocus', async () => {
  const props = { conversationId: 'capture-source', captureOnOpen: true }
  const view = await screen(props)
  await waitFor(() => expect(view.getByTestId('scene-editor')).toBeTruthy())
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Unpublished captured scene')
  mockFocused = false
  await view.rerender(workspace(props))
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
  mockFocused = true
  await view.rerender(workspace(props))
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished captured scene')
  expect(port.capture).toHaveBeenCalledTimes(1)
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
})

it.each(['save', 'apply'] as const)('retains an already started scene %s and its operation lock through blur', async operation => {
  const pending = deferred<void>()
  const view = await screen()
  if (operation === 'save') {
    await openDraft(view)
    save.mockImplementationOnce(() => pending.promise)
  } else {
    ;(port.preview as jest.Mock).mockResolvedValueOnce(scenePreview('Applied scene'))
    ;(port.apply as jest.Mock).mockImplementationOnce(async () => { await pending.promise; return { conversation, persisted: true } })
    await fireEvent.press(view.getByTestId('scene-saved-original-scene'))
    await fireEvent.press(view.getByTestId('scene-preview'))
    await waitFor(() => expect(view.getByTestId('scene-apply')).toBeTruthy())
  }
  try {
    await fireEvent.press(view.getByTestId(`scene-${operation}`))
    await waitFor(() => expect(operation === 'save' ? save : port.apply).toHaveBeenCalledTimes(1))
    mockFocused = false
    await view.rerender(workspace())
    expect(view.getByTestId(`scene-${operation}`)).toBeDisabled()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    if (operation === 'apply') expect((port.apply as jest.Mock).mock.calls[0][1].aborted).toBe(false)
    await act(async () => { pending.resolve(); await pending.promise; await flushPersistedSettings() })
    mockFocused = true
    await view.rerender(workspace())
    if (operation === 'save') {
      expect(view.queryByTestId('scene-editor')).toBeNull()
      expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saved')
      expect(useSettingsStore.getState().settings.scenePlans![0].name).toBe('Unpublished research')
    } else expect(view.getByTestId('scene-applied')).toBeTruthy()
    expect(operation === 'save' ? save : port.apply).toHaveBeenCalledTimes(1)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  } finally { await act(async () => { pending.resolve(); await pending.promise }) }
})

it('keeps the failed draft and error when continuing, then retires both after confirmed cancel', async () => {
  const view = await screen()
  await openDraft(view)
  await failSave(view)
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByText('common.cancel'))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
  expect(view.getByTestId('scene-description').props.value).toBe('Unpublished purpose')
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saveFailed')
  await fireEvent.press(view.getByText('common.cancel'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(view.queryByTestId('scene-feedback')).toBeNull()
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
})

it('retires the failed draft feedback after the workspace Back discard guard approves', async () => {
  const view = await screen()
  await openDraft(view)
  await failSave(view)
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('workspace-back'))
  expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saveFailed')
  await fireEvent.press(view.getByTestId('workspace-back'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(view.queryByTestId('scene-feedback')).toBeNull()
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
})

it('returns to the scene list after approving a draft discard from another model tab', async () => {
  const view = await screen()
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.changeText(view.getByTestId('scene-name'), 'Unpublished scene')
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('model-environment-routing'))
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished scene')
  await fireEvent.press(view.getByTestId('model-environment-routing'))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(view.getByTestId('settings-task-edit')).toBeOnTheScreen()
  expect(view.getByTestId('scene-edit-original-scene')).toBeOnTheScreen()
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  expect(save).not.toHaveBeenCalled()
})

it.each(['providers', 'routing'])('guards the draft before leaving the empty picker for %s', async destination => {
  jest.mocked(router.push).mockClear()
  const view = await screen()
  await openDraft(view)
  if (destination === 'providers') {
    await fireEvent.press(view.getByTestId('scene-choose-model'))
    expect(view.getByText('chat.noProviderConnected')).toBeOnTheScreen()
    expect(view.queryByText('chat.noProviderModelMatches')).toBeNull()
    expect(view.queryByTestId('scene-model-search')).toBeNull()
  } else {
    await fireEvent.press(view.getByTestId('scene-model-mode-routing'))
    expect(view.getByText('scenes.noRoutingPlans')).toBeOnTheScreen()
    expect(view.queryByText('scenes.routingSnapshotHint')).toBeNull()
    expect(view.queryByRole('button', { name: 'scenes.chooseRouting' })).toBeNull()
  }
  const action = view.getByRole('button', { name: destination === 'providers' ? 'settingsUx.addConnection' : 'routing.title' })
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(action)
  expect(router.push).not.toHaveBeenCalled()
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  await fireEvent.press(action)
  await waitFor(() => expect(router.push).toHaveBeenCalledWith(destination === 'providers'
    ? { pathname: '/settings/providers', params: { returnTo: 'scenes', setup: 'add' } } : '/settings/routing'))
  expect(view.getByTestId('settings-task-edit')).toBeOnTheScreen()
  expect(save).not.toHaveBeenCalled()
})

it('lets a blank new scene close without a warning but protects a captured configuration before typing', async () => {
  const view = await screen()
  await fireEvent.press(view.getByTestId('settings-task-edit'))
  await fireEvent.press(view.getByTestId('workspace-back'))
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(view.getByTestId('settings-task-edit')).toBeOnTheScreen()

  await view.rerender(workspace({ conversationId: conversation.id, captureOnOpen: true }))
  await waitFor(() => expect(view.getByTestId('scene-editor')).toBeOnTheScreen())
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('workspace-back'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('scene-editor')).toBeOnTheScreen()
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
})

it('clears a failed unchanged editor when cancel closes it without a discard confirmation', async () => {
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  await failSave(view)
  await fireEvent.press(view.getByText('common.cancel'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(view.queryByTestId('scene-feedback')).toBeNull()
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
})

it('allows failed saves to retry and retains the resulting success notice after closing the draft', async () => {
  const view = await screen()
  await openDraft(view)
  await failSave(view)
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saved')
  expect(view.getByTestId('scene-feedback').props.accessibilityRole).not.toBe('alert')
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([{
    ...original, name: 'Unpublished research', description: 'Unpublished purpose', revision: 2,
  }])
})

it.each(['Other scene', ''])('confirms deletion of the saved scene when its draft name is "%s"', async name => {
  const other = { ...original, id: 'other-scene', name: 'Other scene' }
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [original, other] } }))
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  await fireEvent.changeText(view.getByTestId('scene-name'), name)
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('scene-delete'))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({
    message: 'scenes.deleteMessage:Research\n\nsettingsWorkspace.discardMessage', tone: 'danger',
  }))
  expect(view.getByTestId('scene-name')).toHaveProp('value', name)
  expect(save).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original, other])

  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0][0].scenePlans).toEqual([other])
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([other])
})

it.each(['save', 'delete'] as const)('keeps a live edit received in the same batch as a stale %s press', async action => {
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  await act(async () => {
    view.getByTestId('scene-name').props.onChangeText('Latest draft')
    fireEvent.press(view.getByTestId('scene-' + action))
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Latest draft')
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(save).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([{ ...original, name: 'Latest draft', revision: 2 }])
})

it('retires a pending deletion when a new capture requests the editor before confirmation', async () => {
  const approval = deferred<boolean>()
  const view = await screen()
  await openDraft(view)
  mockConfirm.mockImplementationOnce(() => approval.promise).mockResolvedValueOnce(false)
  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  const options = (mockConfirm as jest.Mock).mock.calls[0][0] as { signal: AbortSignal }
  await view.rerender(workspace({ conversationId: 'source-b', captureOnOpen: true }))
  await act(async () => { approval.resolve(true); await approval.promise })
  expect(save).not.toHaveBeenCalled()
  expect(options.signal.aborted).toBe(true)
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(port.capture).not.toHaveBeenCalled()
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
})

it('retains failed deletion feedback for retry and keeps the successful deletion notice', async () => {
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  save.mockRejectedValueOnce(Error('disk unavailable'))
  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.deleteFailed'))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'scenes.deleteMessage:Research' }))
  expect(view.getByTestId('scene-delete')).not.toBeDisabled()
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.deleted')
  expect(view.getByTestId('scene-feedback').props.accessibilityRole).not.toBe('alert')
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([])
})

it('retires pending scene deletion consent on blur and accepts a fresh confirmation after refocus', async () => {
  const confirmation = deferred<boolean>()
  mockConfirm.mockImplementationOnce(() => confirmation.promise)
  const removePlan = jest.fn(initialSettings.removeScenePlan)
  useSettingsStore.setState({ removeScenePlan: removePlan })
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  const options = (mockConfirm as jest.Mock).mock.calls[0][0] as { signal: AbortSignal }
  mockFocused = false
  await view.rerender(workspace())
  mockFocused = true
  await view.rerender(workspace())
  expect(view.getByTestId('scene-delete')).toBeDisabled()
  await fireEvent.press(view.getByTestId('scene-delete'))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await act(async () => { confirmation.resolve(true); await confirmation.promise; await flushPersistedSettings() })

  expect(removePlan).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(options.signal.aborted).toBe(true)
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
  expect(view.getByTestId('scene-name')).toHaveProp('value', original.name)
  await waitFor(() => expect(view.getByTestId('scene-delete')).not.toBeDisabled())
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(removePlan).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([])
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.deleted')
})

it('cancels pending scene deletion consent when the screen unmounts', async () => {
  const confirmation = deferred<boolean>()
  mockConfirm.mockImplementationOnce(() => confirmation.promise)
  const removePlan = jest.fn(initialSettings.removeScenePlan)
  useSettingsStore.setState({ removeScenePlan: removePlan })
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  await fireEvent.press(view.getByTestId('scene-delete'))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  const options = (mockConfirm as jest.Mock).mock.calls[0][0] as { signal: AbortSignal }
  await view.unmount()
  expect(options.signal.aborted).toBe(true)
  await act(async () => { confirmation.resolve(true); await confirmation.promise; await flushPersistedSettings() })
  expect(removePlan).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
})

it('completes scene deletion persistence already started before blur', async () => {
  const pending = deferred<void>()
  const removePlan = jest.fn(initialSettings.removeScenePlan)
  useSettingsStore.setState({ removeScenePlan: removePlan })
  save.mockImplementationOnce(() => pending.promise)
  const view = await screen()
  await fireEvent.press(view.getByTestId('scene-edit-original-scene'))
  try {
    await fireEvent.press(view.getByTestId('scene-delete'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(removePlan).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0].scenePlans).toEqual([])
    mockFocused = false
    await view.rerender(workspace())
    await act(async () => { pending.resolve(); await pending.promise; await flushPersistedSettings() })

    expect(useSettingsStore.getState().settings.scenePlans).toEqual([])
    mockFocused = true
    await view.rerender(workspace())
    expect(view.queryByTestId('scene-editor')).toBeNull()
    expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.deleted')
    expect(view.queryAllByRole('alert')).toHaveLength(0)
    expect(removePlan).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
  } finally { pending.resolve() }
})

it.each(['create', 'save', 'delete'] as const)('waits for %s persistence without showing an optimistic template change as a conflict', async operation => {
  const view = await screen()
  if (operation === 'create') {
    await fireEvent.press(view.getByTestId('settings-task-edit'))
    await fireEvent.changeText(view.getByTestId('scene-name'), 'New research')
  } else await openDraft(view)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  save.mockImplementationOnce(() => pending)
  try {
    await fireEvent.press(view.getByTestId(operation === 'delete' ? 'scene-delete' : 'scene-save'))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(view.getByTestId('scene-name').props.value).toBe(operation === 'create' ? 'New research' : 'Unpublished research')
    expect(view.getByTestId('scene-name').props.editable).toBe(false)
    expect(view.getByTestId('scene-save')).toBeDisabled()
    expect(view.queryByTestId('scene-template-conflict')).toBeNull()
    expect(view.queryByTestId('scene-save-as-new')).toBeNull()
    expect(view.queryByTestId('scene-feedback')).toBeNull()
    expect(view.queryAllByRole('alert')).toHaveLength(0)
    await act(async () => { finish(); await pending; await flushPersistedSettings() })
    await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
    expect(view.getByTestId('scene-feedback')).toHaveTextContent(operation === 'delete' ? 'scenes.deleted' : 'scenes.saved')
    expect(view.queryAllByRole('alert')).toHaveLength(0)
  } finally { finish() }
})

it.each(['save', 'delete'] as const)('retains the editor and newer durable template when %s persistence completes after a concurrent replacement', async operation => {
  const view = await screen()
  await openDraft(view)
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  let persisted = initialSettings.settings
  save.mockImplementation(async settings => { persisted = JSON.parse(JSON.stringify(settings)) })
  save.mockImplementationOnce(async settings => { await pending; persisted = JSON.parse(JSON.stringify(settings)) })
  try {
    await fireEvent.press(view.getByTestId(`scene-${operation}`))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const replacement = { ...original, name: 'Newer research', revision: 3, configuration: { systemPrompt: 'Newer instructions' } }
    await act(() => { void useSettingsStore.getState().updateSettings({ scenePlans: [replacement], fontSize: 27 }) })
    await act(async () => { finish(); await pending; await flushPersistedSettings() })

    await waitFor(() => expect(view.getByTestId('scene-delete')).not.toBeDisabled())
    expect(view.getByTestId('scene-template-conflict')).toHaveTextContent('scenes.templateConflict')
    expect(view.getAllByRole('alert')).toHaveLength(1)
    expect(view.queryByTestId('scene-feedback')).toBeNull()
    expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
    expect(view.getByTestId('scene-description').props.value).toBe('Unpublished purpose')
    expect(useSettingsStore.getState().settings).toMatchObject({ scenePlans: [replacement], fontSize: 27 })
    expect(persisted).toMatchObject({ scenePlans: [replacement], fontSize: 27 })
    expect(view.getByTestId('scene-save')).toBeDisabled()
    await fireEvent.press(view.getByTestId('scene-save-as-new'))
    await fireEvent.press(view.getByTestId('scene-save'))
    await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
    expect(useSettingsStore.getState().settings.scenePlans).toEqual([replacement,
      expect.objectContaining({ name: 'Unpublished research', description: 'Unpublished purpose', revision: 1 })])
    expect(persisted.scenePlans).toEqual(useSettingsStore.getState().settings.scenePlans)
    expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saved')
  } finally { finish() }
})

it('keeps the draft and requires a new identity after a same-revision settings replacement', async () => {
  const view = await screen()
  await openDraft(view)
  const replacement = { ...original, name: 'Restored research', configuration: { systemPrompt: 'Restored instructions' } }
  await act(async () => { await useSettingsStore.getState().updateSettings({ scenePlans: [replacement] }) })

  expect(view.getByTestId('scene-save')).toBeDisabled()
  expect(view.getByTestId('scene-template-conflict')).toHaveTextContent('scenes.templateConflict')
  expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
  expect(view.getByTestId('scene-description').props.value).toBe('Unpublished purpose')
  await fireEvent.press(view.getByTestId('scene-save-as-new'))
  await fireEvent.press(view.getByTestId('scene-save'))
  await waitFor(() => expect(view.queryByTestId('scene-editor')).toBeNull())
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([replacement,
    expect.objectContaining({ name: 'Unpublished research', description: 'Unpublished purpose', revision: 1 })])
  expect(useSettingsStore.getState().settings.scenePlans![1].id).not.toBe(original.id)
})

it('rejects a confirmed deletion after the template was replaced with the same revision', async () => {
  const view = await screen()
  await openDraft(view)
  let confirm!: (value: boolean) => void
  const confirmation = new Promise<boolean>(resolve => { confirm = resolve })
  mockConfirm.mockImplementationOnce(() => confirmation)
  try {
    await fireEvent.press(view.getByTestId('scene-delete'))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
    const replacement = { ...original, name: 'Restored research', configuration: { systemPrompt: 'Restored instructions' } }
    await act(async () => { await useSettingsStore.getState().updateSettings({ scenePlans: [replacement] }) })
    save.mockClear()
    await act(async () => { confirm(true); await confirmation })

    await waitFor(() => expect(view.getByTestId('scene-delete')).not.toBeDisabled())
    expect(view.getByTestId('scene-template-conflict')).toHaveTextContent('scenes.templateConflict')
    expect(view.getAllByRole('alert')).toHaveLength(1)
    expect(view.queryByTestId('scene-feedback')).toBeNull()
    expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
    expect(useSettingsStore.getState().settings.scenePlans).toEqual([replacement])
    expect(save).not.toHaveBeenCalled()
  } finally { confirm(false) }
})

it('retains a different save failure beside a template conflict', async () => {
  const view = await screen()
  await openDraft(view)
  await failSave(view)
  await act(async () => { await useSettingsStore.getState().updateSettings({ scenePlans: [{ ...original, name: 'Restored research' }] }) })

  expect(view.getByTestId('scene-template-conflict')).toHaveTextContent('scenes.templateConflict')
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.saveFailed')
  expect(view.getAllByRole('alert')).toHaveLength(2)
  expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
})

it('retains operation conflict feedback when the current template still matches the draft base', async () => {
  useSettingsStore.setState({ saveScenePlan: jest.fn().mockRejectedValueOnce(Error('scene_plan_conflict')) })
  const view = await screen()
  await openDraft(view)
  await fireEvent.press(view.getByTestId('scene-save'))

  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.templateConflict'))
  expect(view.queryByTestId('scene-template-conflict')).toBeNull()
  expect(view.getAllByRole('alert')).toHaveLength(1)
  expect(view.getByTestId('scene-name').props.value).toBe('Unpublished research')
})

it('keeps a capture failure in the overview and exposes a working retry', async () => {
  ;(port.capture as jest.Mock).mockRejectedValueOnce(Error('capture unavailable'))
  const view = await screen({ conversationId: 'capture-source', captureOnOpen: true })
  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.captureFailed'))
  expect(view.queryByTestId('scene-editor')).toBeNull()
  expect(view.getByText('common.retry')).toBeTruthy()
  await fireEvent.press(view.getByText('common.retry'))
  await waitFor(() => expect(view.getByTestId('scene-editor')).toBeTruthy())
  expect(view.queryByTestId('scene-feedback')).toBeNull()
  expect(port.capture).toHaveBeenCalledTimes(2)
  expect(useSettingsStore.getState().settings.scenePlans).toEqual([original])
})

it('confirms a new capture before replacing a draft and adopts the accepted conversation as the preview target', async () => {
  const view = await screen({ conversationId: 'source-a' })
  await openDraft(view)
  mockConfirm.mockResolvedValueOnce(false)
  await view.rerender(workspace({ conversationId: 'source-b', captureOnOpen: true }))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(port.capture).not.toHaveBeenCalled()
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  await act(() => useSettingsStore.setState(state => ({ settings: { ...state.settings, theme: 'dark' } })))
  expect(mockConfirm).toHaveBeenCalledTimes(1)

  await view.rerender(workspace({ conversationId: 'source-c', captureOnOpen: true }))
  await waitFor(() => expect(port.capture).toHaveBeenCalledWith('source-c'))
  expect(view.getByTestId('scene-name')).toHaveProp('value', '')
  await fireEvent.press(view.getByText('common.cancel'))
  await fireEvent.press(view.getByTestId('scene-saved-original-scene'))
  await fireEvent.press(view.getByTestId('scene-preview'))
  expect(port.preview).toHaveBeenCalledWith(original.id, { kind: 'conversation', conversationId: 'source-c' })
})

it.each(['success', 'failure'] as const)('ignores an obsolete capture %s and drains only the newest waiting intent', async result => {
  const first = deferred<ScenePlan['configuration']>()
  const latest = deferred<ScenePlan['configuration']>()
  ;(port.capture as jest.Mock).mockImplementationOnce(() => first.promise).mockImplementationOnce(() => latest.promise)
  const view = await screen({ conversationId: 'source-a', captureOnOpen: true })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1))
  await view.rerender(workspace({ conversationId: 'source-b', captureOnOpen: true }))
  await view.rerender(workspace({ conversationId: 'source-c', captureOnOpen: true }))
  expect(port.capture).toHaveBeenCalledTimes(1)
  await act(async () => {
    if (result === 'success') first.resolve({ systemPrompt: 'Obsolete A' })
    else first.reject(Error('Obsolete failure'))
    await first.promise.catch(() => undefined)
  })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(2))
  expect(port.capture).toHaveBeenLastCalledWith('source-c')
  expect(view.queryByTestId('scene-editor')).toBeNull()
  expect(view.queryByTestId('scene-feedback')).toBeNull()
  expect(mockConfirm).not.toHaveBeenCalled()
  await act(async () => { latest.resolve({ systemPrompt: 'Latest C' }); await latest.promise })
  expect(view.getByTestId('scene-system-prompt')).toHaveProp('value', 'Latest C')
})

it('retires a displayed capture error when its route is disabled', async () => {
  const pending = deferred<ScenePlan['configuration']>()
  ;(port.capture as jest.Mock).mockImplementationOnce(() => pending.promise)
  const view = await screen({ conversationId: 'source-a', captureOnOpen: true })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1))
  await act(() => pending.reject(Error('Obsolete failure')))
  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('scenes.captureFailed'))
  await view.rerender(workspace({ conversationId: 'source-a' }))
  expect(view.queryByTestId('scene-editor')).toBeNull()
  expect(view.queryByTestId('scene-feedback')).toBeNull()
})

it('distinguishes a returned conversation from an older capture of that same conversation', async () => {
  const first = deferred<ScenePlan['configuration']>()
  const latest = deferred<ScenePlan['configuration']>()
  ;(port.capture as jest.Mock).mockImplementationOnce(() => first.promise).mockImplementationOnce(() => latest.promise)
  const view = await screen({ conversationId: 'source-a', captureOnOpen: true })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1))
  await view.rerender(workspace({ conversationId: 'source-b', captureOnOpen: true }))
  await view.rerender(workspace({ conversationId: 'source-a', captureOnOpen: true }))
  await act(async () => { first.resolve({ systemPrompt: 'Old A' }); await first.promise })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(2))
  expect(port.capture).toHaveBeenLastCalledWith('source-a')
  expect(view.queryByTestId('scene-editor')).toBeNull()
  await act(async () => { latest.resolve({ systemPrompt: 'Current A' }); await latest.promise })
  expect(view.getByTestId('scene-system-prompt')).toHaveProp('value', 'Current A')
})

it('does not discard a draft with consent for an older capture and reviews the newest capture afterwards', async () => {
  const first = deferred<boolean>()
  const latest = deferred<boolean>()
  const view = await screen()
  await openDraft(view)
  mockConfirm.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => latest.promise)
  await view.rerender(workspace({ conversationId: 'source-b', captureOnOpen: true }))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
  await view.rerender(workspace({ conversationId: 'source-c', captureOnOpen: true }))
  await act(async () => { first.resolve(true); await first.promise })
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(2))
  expect(view.getByTestId('scene-name')).toHaveProp('value', 'Unpublished research')
  expect(port.capture).not.toHaveBeenCalled()
  await act(async () => { latest.resolve(true); await latest.promise })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1))
  expect(port.capture).toHaveBeenCalledWith('source-c')
})

it.each(['save', 'delete'] as const)('retains a new capture while %s persistence holds the operation lock', async operation => {
  const pending = deferred<void>()
  const view = await screen()
  await openDraft(view)
  save.mockImplementationOnce(() => pending.promise)
  await fireEvent.press(view.getByTestId(`scene-${operation}`))
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
  await view.rerender(workspace({ conversationId: 'source-b', captureOnOpen: true }))
  expect(port.capture).not.toHaveBeenCalled()
  await act(async () => { pending.resolve(); await pending.promise; await flushPersistedSettings() })
  await waitFor(() => expect(port.capture).toHaveBeenCalledWith('source-b'))
  expect(view.getByTestId('scene-name')).toHaveProp('value', '')
  expect(view.queryByTestId('scene-feedback')).toBeNull()
})

it.each(['disabled', 'unmounted'] as const)('ignores a capture that finishes after its route is %s', async state => {
  const pending = deferred<ScenePlan['configuration']>()
  ;(port.capture as jest.Mock).mockImplementationOnce(() => pending.promise)
  const view = await screen({ conversationId: 'source-a', captureOnOpen: true })
  await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(1))
  if (state === 'disabled') await view.rerender(workspace({ conversationId: 'source-a' }))
  else await view.unmount()
  await act(async () => { pending.resolve({ systemPrompt: 'Obsolete A' }); await pending.promise })
  if (state === 'disabled') {
    expect(view.queryByTestId('scene-editor')).toBeNull()
    expect(view.queryByTestId('scene-feedback')).toBeNull()
    await view.rerender(workspace({ conversationId: 'source-a', captureOnOpen: true }))
    await waitFor(() => expect(port.capture).toHaveBeenCalledTimes(2))
  }
})

it('keeps a missing referenced plan error visible without requiring an editor', async () => {
  const view = await screen({ planId: 'missing-plan' })
  await waitFor(() => expect(view.getByTestId('scene-feedback')).toHaveTextContent('connectionReferences.missing'))
  expect(view.queryByTestId('scene-editor')).toBeNull()
  await act(() => useSettingsStore.setState(state => ({ settings: { ...state.settings, theme: 'dark' } })))
  expect(view.getByTestId('scene-feedback')).toHaveTextContent('connectionReferences.missing')
  expect(port.apply).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

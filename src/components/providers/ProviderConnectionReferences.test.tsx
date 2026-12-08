import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { Platform, Pressable, Text } from 'react-native'
import { router, Stack } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import RoutingPlansRoute from '../../../app/settings/routing'
import ScenePlansRoute from '../../../app/settings/scenes'
import ConversationDeepLinkScreen from '../../../app/chat/[id]'
import { ProviderConnectionReferences } from './ProviderConnectionReferences'
import { useSettingsStore } from '@/store/settingsStore'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import type { ProviderConnectionReferences as Report, ScenePlan } from '@/core'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { ProviderConnectionReferencePort } from '@/presentation/features/settings/providerConnectionReferencePort'

let mockTheme: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockReferenceDisclosure: { focus: (options?: unknown) => void } | undefined
let mockReferenceRefreshFocus: { ownerDocument: { body: object; activeElement: object }; trigger: object } | undefined
const mockPush = jest.fn()
const mockLeave = jest.fn(async (action: () => void) => action())
jest.mock('expo-router', () => {
  const actual = jest.requireActual<typeof import('expo-router')>('expo-router')
  return { ...actual, router: { ...actual.router, push: (...args: unknown[]) => mockPush(...args) } }
})
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { count?: number }) => options?.count === undefined ? key : `${key} ${options.count}`, i18n: { language: 'en' } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors(mockMode, mockTheme) }) }))
jest.mock('@/components/settings/SettingsEditBoundary', () => ({
  ...jest.requireActual('@/components/settings/SettingsEditBoundary'), useSettingsLeave: () => mockLeave,
}))
jest.mock('@/components/settings/SettingsPageShell', () => ({ SettingsPageShell: ({ children }: any) => children }))
jest.mock('@/components/settings/SettingsTaskWorkspace', () => ({ SettingsTaskWorkspace: ({ tasks, value, overview }: any) =>
  tasks.find((task: any) => task.id === value)?.content ?? overview }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: any) => children }))
jest.mock('@/presentation/features/settings/ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/PageFeedback', () => ({ PageFeedbackBoundary: ({ children }: any) => children }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: ({ children }: any) => children }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: (load: () => Promise<any>) => {
  const React = jest.requireActual<typeof import('react')>('react')
  const Component = React.lazy(load)
  return (props: any) => <React.Suspense fallback={null}><Component {...props} /></React.Suspense>
} }))
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: {}, withProviderModelAvailabilityChanges: async (_ids: string[], work: () => Promise<unknown>) => work() }))
const mockSceneApply = jest.fn()
const mockScenePreview = jest.fn()
jest.mock('@/bootstrap/scenePlanRuntime', () => ({ scenePlanRuntime: {
  loadCatalog: async () => ({ tools: [], knowledge: [], skills: [], skillVariables: {} }), apply: mockSceneApply, preview: mockScenePreview,
} }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: {} }))
const mockRecords = [{ id: 'saved%2Fpart', title: 'Imported record' }, { id: 'saved/part', title: 'Different record' },
  { id: '..', title: 'Dot-only record' }, { id: 'regular-chat', title: 'Regular conversation' }]
const mockSelectConversation = jest.fn()
const mockEnsureLoaded = jest.fn(async () => false)
jest.mock('@/store/chatStore', () => ({ useChatStore: (selector: (state: any) => unknown) => selector({
  conversations: mockRecords, select: mockSelectConversation, ensureLoaded: mockEnsureLoaded,
}) }))
jest.mock('@/components/chat/ChatWorkspace', () => ({ ChatWorkspace: ({ conversation, onHistory }: any) => {
  const { Pressable, Text } = jest.requireActual('react-native')
  return <Pressable testID="return-from-reference-conversation" onPress={onHistory}><Text>{conversation.title}</Text></Pressable>
} }))
jest.mock('@/components/ui/isle', () => {
  const { Platform, Pressable: MockPressable, Text, TextInput } = jest.requireActual('react-native')
  const { useImperativeHandle, useLayoutEffect } = jest.requireActual('react')
  return { IslePressable: ({ ref, ...props }: any) => {
    useImperativeHandle(ref, () => props.testID === 'provider-references-toggle' ? mockReferenceDisclosure ?? null : null)
    return <MockPressable {...props} />
  }, IsleEmptyState: () => null, useIsleDialog: () => ({ confirm: async () => false }),
    IsleInput: ({ label, inputStyle, ...props }: any) => <TextInput {...props} style={inputStyle} />,
    IsleButton: ({ label, busy, disabled, ...props }: any) => {
      useLayoutEffect(() => {
        const focus = mockReferenceRefreshFocus
        if (focus && Platform.OS === 'web' && (busy || disabled) && props.testID === 'provider-references-refresh'
          && focus.ownerDocument.activeElement === focus.trigger) focus.ownerDocument.activeElement = focus.ownerDocument.body
      }, [busy, disabled, props.testID])
      return <MockPressable {...props} disabled={disabled || busy} accessibilityRole="button" accessibilityLabel={label}><Text>{label}</Text></MockPressable>
    } }
})
const initial = useSettingsStore.getState()
const report: Report = {
  providerIds: ['A'], capturedAt: 123,
  groups: [{ kind: 'routing', total: 1, truncated: false, items: [{ kind: 'routing', id: 'route', label: 'Route work',
    targets: [{ providerId: 'A', model: 'Alias', role: 'primary' }] }] }],
  conversations: { savedInspected: 80, savedRemaining: 0, unreadable: 0, localDrafts: 1 },
}
let port: ProviderConnectionReferencePort
beforeEach(() => {
  jest.clearAllMocks()
  mockMode = 'light'; mockTheme = 'minimal'
  mockReferenceDisclosure = undefined; mockReferenceRefreshFocus = undefined
  mockLeave.mockImplementation(async action => action())
  port = { load: jest.fn(async () => report) }
  useSettingsStore.setState({ ...initial, providers: [{ id: 'A', name: 'Exact connection', type: 'openai', enabled: false, apiKey: '', models: [] }] }, true)
})
afterEach(() => { useSettingsStore.setState(initial, true); jest.restoreAllMocks() })

it.each(CANONICAL_THEME_IDS)('loads %s references only on demand and retains expansion when light changes to dark', async theme => {
  mockTheme = theme
  const tree = () => <ProviderConnectionReferences providerId="A" port={port} />
  const view = await render(tree())
  expect(port.load).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('provider-references-toggle'))
  await waitFor(() => expect(view.getByText('Route work')).toBeTruthy())
  mockMode = 'dark'
  await view.rerender(tree())
  expect(view.getByText('Route work')).toBeTruthy()
  expect(view.getByTestId('provider-references-toggle').props.accessibilityState.expanded).toBe(true)
  expect(port.load).toHaveBeenCalledTimes(1)
  expect(useSettingsStore.getState().providers[0].enabled).toBe(false)
  expect(mockPush).not.toHaveBeenCalled()
})

it('uses the existing settings leave guard before opening the exact referenced template', async () => {
  const view = await render(<ProviderConnectionReferences providerId="A" port={port} />)
  await fireEvent.press(view.getByTestId('provider-references-toggle'))
  await waitFor(() => expect(view.getByText('Route work')).toBeTruthy())
  mockLeave.mockImplementationOnce(async () => undefined)
  await fireEvent.press(view.getByTestId('provider-reference-routing-route'))
  expect(mockPush).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('provider-reference-routing-route'))
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/settings/routing', params: { planId: 'route' } })
})

it.each([
  ['routing', 'saved%2Fpart'], ['scene', 'saved%2Fpart'], ['conversation', 'saved%2Fpart'], ['conversation', '..'],
  ['conversation', 'regular-chat'],
] as const)('opens the exact %s reference for %s and returns to the same report', async (kind, id) => {
  const templateRecords = mockRecords.slice(0, 2)
  const modelRoutingPlans: ModelRoutingPlan[] = templateRecords.map(record => ({ schema: 'islemind.model-routing-plan.v1',
    id: record.id, name: record.title, mode: 'fixed', primary: { providerId: 'A', model: 'Alias' }, crossProvider: 'ask' }))
  const scenePlans: ScenePlan[] = templateRecords.map(record => ({ schema: 'islemind.scene-plan.v1', id: record.id,
    name: record.title, revision: 1, configuration: { model: { target: { providerId: 'A', model: 'Alias' } } } }))
  const saveRoutingPlan = jest.fn()
  const saveScenePlan = jest.fn()
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelRoutingPlans, scenePlans }, saveRoutingPlan, saveScenePlan }))
  ;(port.load as jest.Mock).mockResolvedValueOnce({ ...report, groups: [{ kind, total: 1, truncated: false,
    items: [{ kind, id, label: 'Open stored reference', targets: report.groups[0].items[0].targets }] }] })
  mockPush.mockImplementationOnce(jest.requireActual<typeof import('expo-router')>('expo-router').router.push)
  const view = await renderRouter({ _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    index: () => <ProviderConnectionReferences providerId="A" port={port} />,
    'settings/routing': RoutingPlansRoute, 'settings/scenes': ScenePlansRoute,
    'chat/[id]': ConversationDeepLinkScreen, conversations: () => <Text>Conversation history</Text>,
  })
  await fireEvent.press(view.getByTestId('provider-references-toggle'))
  await fireEvent.press(await view.findByTestId(`provider-reference-${kind}-${id}`))
  const title = mockRecords.find(record => record.id === id)!.title
  if (kind === 'conversation') {
    expect(view.getByTestId('return-from-reference-conversation')).toHaveTextContent(title)
    expect(mockSelectConversation.mock.calls).toEqual([[id]])
    await fireEvent.press(view.getByTestId('return-from-reference-conversation'))
  } else {
    expect(await view.findByTestId(`${kind}-name`)).toHaveProp('value', title)
    await act(() => router.back())
  }
  expect(view.getByText('Open stored reference')).toBeTruthy()
  expect(view.queryByText('Conversation history')).toBeNull()
  expect(port.load).toHaveBeenCalledTimes(1)
  expect(saveRoutingPlan).not.toHaveBeenCalled()
  expect(saveScenePlan).not.toHaveBeenCalled()
  expect(mockSceneApply).not.toHaveBeenCalled()
  expect(mockScenePreview).not.toHaveBeenCalled()
})

it('does not replace a failed initial read with a no-reference claim and permits retry', async () => {
  ;(port.load as jest.Mock).mockRejectedValueOnce(Error('read failed'))
  const view = await render(<ProviderConnectionReferences providerId="A" port={port} />)
  await fireEvent.press(view.getByTestId('provider-references-toggle'))
  await waitFor(() => expect(view.getByText('connectionReferences.loadFailed')).toBeTruthy())
  expect(view.queryByText('connectionReferences.none')).toBeNull()
  await fireEvent.press(view.getByTestId('provider-references-refresh'))
  await waitFor(() => expect(view.getByText('Route work')).toBeTruthy())
  expect(view.queryByText('connectionReferences.loadFailed')).toBeNull()
})

it('labels incomplete empty results as unknown, with the remaining and unreadable counts', async () => {
  ;(port.load as jest.Mock).mockResolvedValueOnce({ ...report, groups: [], conversations: { ...report.conversations, savedRemaining: 2, unreadable: 3 } })
  const view = await render(<ProviderConnectionReferences providerId="A" port={port} />)
  await fireEvent.press(view.getByTestId('provider-references-toggle'))
  await waitFor(() => expect(view.getByText('connectionReferences.noKnownReferences')).toBeTruthy())
  expect(view.getByText('connectionReferences.remaining 2')).toBeTruthy()
  expect(view.getByText('connectionReferences.unreadable 3')).toBeTruthy()
  expect(view.queryByText('connectionReferences.none')).toBeNull()
})

it('discards a late result from the old connection and aborts its read', async () => {
  let resolve!: (value: Report) => void
  ;(port.load as jest.Mock).mockReturnValueOnce(new Promise<Report>(yes => { resolve = yes }))
    .mockResolvedValueOnce({ ...report, providerIds: ['B'], groups: [] })
  const view = await render(<ProviderConnectionReferences providerId="A" port={port} />)
  await fireEvent.press(view.getByTestId('provider-references-toggle'))
  const signal = (port.load as jest.Mock).mock.calls[0][1] as AbortSignal
  await view.rerender(<ProviderConnectionReferences providerId="B" port={port} />)
  await act(() => resolve(report))
  expect(signal.aborted).toBe(true)
  expect(view.queryByText('Route work')).toBeNull()
  await waitFor(() => expect(view.getByText('connectionReferences.none')).toBeTruthy())
})

it.each([
  { initialRead: 'ready', result: 'ready', os: 'web', focus: 'trigger' },
  { initialRead: 'ready', result: 'error', os: 'web', focus: 'trigger' },
  { initialRead: 'ready', result: 'empty', os: 'web', focus: 'trigger' },
  { initialRead: 'ready', result: 'ready', os: 'web', focus: 'move later' },
  { initialRead: 'ready', result: 'ready', os: 'web', focus: 'other' },
  { initialRead: 'ready', result: 'ready', os: 'android', focus: 'trigger' },
  { initialRead: 'error', result: 'ready', os: 'web', focus: 'trigger' },
  { initialRead: 'error', result: 'error', os: 'web', focus: 'trigger' },
] as const)('keeps reference refresh focus from $initialRead to $result on $os with $focus focus', async ({ initialRead, result, os, focus }) => {
  jest.replaceProperty(Platform, 'OS', os)
  const body = {}, other = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { ownerDocument }
  const disclosure = { focus: jest.fn(() => { ownerDocument.activeElement = disclosure }) }
  mockReferenceDisclosure = disclosure
  mockReferenceRefreshFocus = { ownerDocument, trigger }
  const saved: Report = { ...report, groups: [{ ...report.groups[0], total: 4,
    items: Array.from({ length: 4 }, (_, index) => ({ ...report.groups[0].items[0], id: `route-${index}`, label: `Saved route ${index}` })) }] }
  const updated: Report = { ...saved, capturedAt: 456 }
  const savedBefore = JSON.stringify(saved)
  const settingsBefore = JSON.stringify(useSettingsStore.getState().settings)
  const providersBefore = JSON.stringify(useSettingsStore.getState().providers)
  let resolve!: (value: Report) => void, reject!: (error: Error) => void
  const pending = new Promise<Report>((complete, fail) => { resolve = complete; reject = fail })
  const load = jest.fn<ReturnType<ProviderConnectionReferencePort['load']>, Parameters<ProviderConnectionReferencePort['load']>>()
  if (initialRead === 'ready') load.mockResolvedValueOnce(saved)
  else load.mockRejectedValueOnce(Error('Synthetic initial reference failure'))
  let focusAtRead: object | undefined
  load.mockImplementationOnce(() => { focusAtRead = ownerDocument.activeElement; return pending })
  port = { load }
  const view = await render(<ProviderConnectionReferences providerId="A" port={port} />)
  try {
    const toggle = view.getByTestId('provider-references-toggle')
    await fireEvent.press(toggle)
    await waitFor(() => expect(view.getByTestId('provider-references-refresh')).not.toBeDisabled())
    if (initialRead === 'ready') {
      await fireEvent.press(view.getByRole('button', { name: 'connectionReferences.showMore' }))
      expect(view.getByText('Saved route 3')).toBeVisible()
    } else expect(view.getByRole('alert')).toHaveTextContent('connectionReferences.loadFailed')
    const panel = view.getByTestId('provider-references-report')
    const refresh = view.getByTestId('provider-references-refresh')
    ownerDocument.activeElement = focus === 'other' ? other : trigger
    await fireEvent(refresh, 'press', { currentTarget: trigger })
    const transfer = os === 'web' && focus !== 'other'
    expect(disclosure.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
    if (transfer) expect(disclosure.focus).toHaveBeenCalledWith({ preventScroll: true })
    const parked = transfer ? disclosure : focus === 'other' ? other : trigger
    expect(focusAtRead).toBe(parked)
    expect(ownerDocument.activeElement).toBe(parked)
    expect(refresh).toBeDisabled()
    expect(view.getByText('common.loading')).toBeVisible()
    expect(view.queryByRole('alert')).toBeNull()
    if (focus === 'move later') ownerDocument.activeElement = other
    const retained = ownerDocument.activeElement
    await act(() => result === 'error' ? reject(Error('Synthetic reference refresh failure'))
      : resolve(result === 'empty' ? { ...updated, groups: [] } : updated))
    expect(view.getByTestId('provider-references-refresh')).not.toBeDisabled()
    expect(view.getByTestId('provider-references-toggle')).toBe(toggle)
    expect(toggle.props.accessibilityState.expanded).toBe(true)
    expect(view.getByTestId('provider-references-report')).toBe(panel)
    expect(ownerDocument.activeElement).toBe(retained)
    expect(disclosure.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
    if (result === 'error') expect(view.getByRole('alert')).toHaveTextContent('connectionReferences.loadFailed')
    else expect(view.queryByRole('alert')).toBeNull()
    if (initialRead === 'ready' && result !== 'empty') {
      expect(view.getByText('Saved route 3')).toBeVisible()
      expect(view.getByRole('button', { name: 'connectionReferences.showLess' })).toBeTruthy()
    } else if (result === 'ready') {
      expect(view.getByText('Saved route 0')).toBeVisible()
      expect(view.queryByText('Saved route 3')).toBeNull()
    } else if (result === 'empty') expect(view.getByText('connectionReferences.none')).toBeVisible()
    expect(load.mock.calls.map(([ids]) => ids)).toEqual([['A'], ['A']])
    expect(load.mock.calls[0][1]?.aborted).toBe(true)
    expect(load.mock.calls[1][1]?.aborted).toBe(false)
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockLeave).not.toHaveBeenCalled()
    expect(JSON.stringify(saved)).toBe(savedBefore)
    expect(JSON.stringify(useSettingsStore.getState().settings)).toBe(settingsBefore)
    expect(JSON.stringify(useSettingsStore.getState().providers)).toBe(providersBefore)
  } finally {
    await view.unmount()
    await act(() => resolve(updated))
  }
})

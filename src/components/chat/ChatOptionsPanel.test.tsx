import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import { router, Stack } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { Keyboard, Platform, ScrollView, StyleSheet, Text, TextInput, type KeyboardEvent, type View } from 'react-native'
import ScenePlansRoute from '../../../app/settings/scenes'
import type { useKeyboardScrollViewport } from '@/presentation/layout/useKeyboardScrollViewport'
import { ChatOptionsPanel } from './ChatOptionsPanel'
import { ChatReplyFallbackNotice } from './ChatReplyFallbackNotice'
import { useState } from 'react'
import { confirmConversationModelSwitch } from './chatModelActions'
import { clearActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
import { lockConversation } from '@/services/conversationLock'
import { useChatModelBrowse } from './useChatModelBrowse'
import { useSettingsStore } from '@/store/settingsStore'
import { getColors } from '@/theme/colors'
import { selectConversationAnswerVersion, selectConversationDisplayMessages } from '@/modules/conversations'
import { getSettingsModelIdentityKey, SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT, SETTINGS_MODEL_FAVORITE_LIMIT } from '@/modules/settings'
import { chooseCredentialForModel, countProviderCredentialsForModel, createProviderChatResolutionRuntime, createProviderFallbackCandidateBuilder, DEFAULT_PROVIDER_CAPABILITIES, resolveProviderEndpointVariant, type ProviderModelCurrent } from '@/modules/providers'
import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { getModelConfig } from '@/types/modelCatalog'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { getReasoningEffortOptions } from '@/utils/modelReasoning'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence, type SettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'

let mockKeyboardViewport: ReturnType<typeof useKeyboardScrollViewport> | undefined

let mockThemeId: CanonicalThemeId = 'minimal'
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
let mockNetwork = { isConnected: true, isInternetReachable: true }
const mockListModels = jest.fn(async (_input: { providerId: string; modelId: string; limit: number }): Promise<readonly ProviderModelCurrent[]> => [])
const mockRefresh = jest.fn()
const mockRetest = jest.fn()
const mockAdoptModel = jest.fn(() => true)
let mockCurrentChat: Conversation | null = null
const mockSelectionToast = jest.fn()
const mockUpdateConversation = jest.fn()
const mockGetProviderParameterEntry = jest.fn()
const mockResolveRequestParameters = jest.fn()
const mockGetConversationReasoningEffortOptions = jest.fn()
const mockCaptureScene = jest.fn()
const mockI18n = { language: 'en', resolvedLanguage: undefined as string | undefined }
jest.mock('react-i18next', () => {
  const t = (key: string, values?: { model?: string }) => key === 'chat.addModelFavorite' ? `${key}:${values?.model}` : key
  return { useTranslation: () => ({ t, i18n: mockI18n }) }
})
jest.mock('expo-router', () => {
  const actual = jest.requireActual<typeof import('expo-router')>('expo-router')
  return { ...actual, router: { ...actual.router, push: jest.fn() },
    useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]) }
})
jest.mock('@/bootstrap/scenePlanRuntime', () => ({ scenePlanRuntime: {
  loadCatalog: async () => ({ tools: [], knowledge: [], skills: [], skillVariables: {} }), capture: (id: string) => mockCaptureScene(id),
} }))
jest.mock('@/bootstrap/conversationPersistence', () => ({ conversationPersistence: { loadSummaryPage: async () => ({ summaries: [], hasMore: false }) } }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: (load: () => Promise<any>) => {
  const React = jest.requireActual<typeof import('react')>('react')
  const Component = React.lazy(load)
  return (props: any) => <React.Suspense fallback={null}><Component {...props} /></React.Suspense>
} }))
jest.mock('@/components/ui/PageFeedback', () => ({ PageFeedbackBoundary: ({ children }: any) => children, PageFeedbackIndicator: () => null, PageFeedbackRegion: ({ children }: any) => children }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ AnimatedNavigationTrigger: ({ label, onNavigate }: any) => {
  const { Pressable } = jest.requireActual('react-native')
  return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onNavigate} />
} }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('@/components/settings/theme-experiences/SettingsPageExperiences', () => ({
  MinimalSettingsPageExperience: ({ leading }: any) => leading,
}))
jest.mock('@/presentation/features/settings/ModelEnvironmentNavigation', () => ({ ModelEnvironmentNavigation: () => null }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: ({ children }: any) => children }))
jest.mock('moti', () => ({ MotiView: jest.requireActual('react-native').View }))
jest.mock('@/presentation/layout/useKeyboardScrollViewport', () => ({
  useKeyboardScrollViewport: (key: string) => {
    const viewport = jest.requireActual('@/presentation/layout/useKeyboardScrollViewport').useKeyboardScrollViewport(key)
    mockKeyboardViewport = viewport
    return viewport
  },
}))
jest.mock('expo-network', () => ({ useNetworkState: () => mockNetwork }))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({
    colors: jest.requireActual('@/theme/colors').getColors('light', mockThemeId),
    canonicalThemeId: mockThemeId, isLiquidGlass: mockThemeId === 'liquid-glass', isMonet: mockThemeId === 'monet',
  }),
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { strong: 2 } }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, View, Text, TextInput } = jest.requireActual('react-native')
  return { ISLE_MIN_TOUCH_TARGET: 44, IslePressable: Pressable, IsleChip: Text, IsleSearchField: TextInput,
    IsleButton: ({ label, testID, onPress }: { label: string; testID?: string; onPress: () => void }) => <Pressable testID={testID} accessibilityRole="button" onPress={onPress}><Text>{label}</Text></Pressable>,
    IsleScreen: ({ children }: any) => children, useIsleDialog: () => ({ confirm: async () => true, toast: mockSelectionToast }),
    IsleInput: ({ testID, value, onChangeText }: any) => <TextInput testID={testID} value={value} onChangeText={onChangeText} />,
    IsleSelect: ({ testID, value, options }: any) => <Text testID={testID}>{options.find((option: any) => option.value === value)?.label}</Text>,
    IslePanel: ({ children, style, contentStyle }: { children: React.ReactNode; style: object; contentStyle: object }) => <View style={[style, contentStyle]}>{children}</View> }
})
const mockSceneChats = [{ id: 'saved%2Fpart', title: 'Original conversation', systemPrompt: 'Original instructions' },
  { id: 'saved/part', title: 'Unrelated conversation', systemPrompt: 'Unrelated instructions' }]
jest.mock('@/store/chatStore', () => ({ useChatStore: Object.assign((select: (state: unknown) => unknown) => select({
  updateConversation: mockUpdateConversation, conversations: mockSceneChats, currentId: 'saved/part',
}), { getState: () => ({ getCurrent: () => mockCurrentChat, switchConversationModel: mockAdoptModel }) }) }))
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({
  providerModelAvailabilityPort: { listCurrentModels: (input: Parameters<typeof mockListModels>[0]) => mockListModels(input), refresh: mockRefresh, retest: mockRetest },
  providerModelAvailabilityIntegrationProfile: { pageSize: 50 },
  providerModelAvailabilityRuntime: { invalidateAll: jest.fn(), clear: jest.fn() },
  withProviderModelAvailabilityChanges: async (_ids: string[], mutate: () => Promise<unknown>) => mutate(),
}))
jest.mock('@/bootstrap/providerRequestBinding', () => ({ resolveProviderProtocolAdapter: () => ({ id: 'openai-chat' }) }))
jest.mock('@/bootstrap/providerConversationGeneration', () => ({
  getConversationReasoningEffortOptions: (...args: unknown[]) => mockGetConversationReasoningEffortOptions(...args),
  resolveConversationGenerationParameterRanges: () => ({
    temperature: { min: 0, max: 2 }, topP: { min: 0, max: 1 }, topK: { min: 0, max: 100 }, maxTokens: { min: 1, max: 4096 },
  }),
}))
jest.mock('@/bootstrap/providerRequestPolicies', () => ({ resolveProviderRequestParameters: () => mockResolveRequestParameters() }))
jest.mock('@/bootstrap/providerParameterMatrix', () => ({
  getProviderParameterEntry: (...args: unknown[]) => mockGetProviderParameterEntry(...args),
}))
jest.mock('@/bootstrap/conversationProviderNativeSearchAdmission', () => ({ providerSupportsNativeSearch: () => false }))
jest.mock('@/services/chatProviderNativeToolUtils', () => ({
  providerSupportsVisionInput: () => false, resolveProviderNativeToolSupport: () => ({ supported: false }),
}))

const initial = useSettingsStore.getState()
let persistence: SettingsStorePersistence
let saveSettings: jest.Mock
function provider(id: string, overrides: Partial<AIProvider> = {}): AIProvider {
  return {
    id, name: 'Team gateway', type: 'openai-compatible', presetId: 'custom-endpoint', wireProtocol: 'openai-compatible',
    apiKey: '', enabled: true, baseUrl: `https://${id}.example.invalid/v1`,
    models: ['upstream-shared'], manualModels: ['upstream-shared'], lastModelSyncStatus: 'ok',
    modelAliases: [{ alias: 'routing-alias', model: 'upstream-shared' }],
    modelConfigs: [{ ...getModelConfig('upstream-shared', 'openai-compatible'), name: 'Shared model',
      upstreamProvider: { id: 'vendor', name: 'Upstream Vendor' } }],
    ...overrides,
  }
}
const a = provider('connection-a')
const b = provider('connection-b')
function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'chat', title: 'Fixture chat', providerId: a.id, model: 'routing-alias', messages: [],
    systemPrompt: '', temperature: 1, maxTokens: 4096, createdAt: 1, updatedAt: 1, ...overrides,
  }
}
function evidence(modelProvider: AIProvider, modelId: string, availability: ProviderModelCurrent['availability'] = 'available'): ProviderModelCurrent {
  return {
    providerId: modelProvider.id, modelId, credentialSource: { kind: 'primary' }, protocolAdapterId: 'openai-chat',
    endpointVariant: resolveProviderEndpointVariant(modelProvider), scopeId: 'fixture-scope', epoch: 'fixture-epoch',
    availability, advertisement: 'present', lastAppliedOrder: 1, updatedAt: 10, invalidated: false,
  }
}
const optionId = (providerId: string, modelId = 'routing-alias') => `chat-model-option-${getSettingsModelIdentityKey(providerId, modelId)}`
const favoriteId = (providerId: string, modelId = 'routing-alias') => `chat-model-favorite-${getSettingsModelIdentityKey(providerId, modelId)}`
const detailsId = (providerId: string, modelId = 'routing-alias') => `chat-model-details-${getSettingsModelIdentityKey(providerId, modelId)}`
const openOptions = async (view: Awaited<ReturnType<typeof render>>) => { await fireEvent.press(view.getByTestId('chat-conversation-options')) }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function panel(options: { providers?: AIProvider[]; chat?: Conversation; settings?: Parameters<typeof ChatOptionsPanel>[0]['settings']; scope?: Parameters<typeof ChatOptionsPanel>[0]['scope']; onDraftChange?: Parameters<typeof ChatOptionsPanel>[0]['onDraftChange']; onCopyLink?: () => void } = {}) {
  const providers = options.providers ?? [a, b]
  useSettingsStore.setState({ providers })
  const chat = options.chat ?? conversation()
  const onSwitchModel = jest.fn()
  const view = await render(<ChatOptionsPanel conversation={chat} provider={providers.find((item) => item.id === chat.providerId)}
    switchableProviders={providers} colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" scope={options.scope ?? 'essential'}
    onSwitchModel={onSwitchModel} onClose={jest.fn()} settings={options.settings} onDraftChange={options.onDraftChange} onCopyLink={options.onCopyLink} />)
  return { view, onSwitchModel, chat }
}

it('keeps conversation link copying disabled across Web clipboard ownership and panel remounts', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  const copy = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(pending.promise)
  const onCopyLink = jest.fn()
  let writing: Promise<boolean> | undefined
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = (await panel({ scope: 'full', onCopyLink })).view
    await openOptions(view)
    expect(view.getByRole('button', { name: 'chat.copyConversationLink' })).toBeEnabled()
    await act(() => { writing = writeClipboardText('Text from another clipboard entry') })
    expect(isWebClipboardWritePending()).toBe(true)
    const copyLink = view.getByRole('button', { name: 'chat.copyConversationLink' })
    expect(copyLink).toBeDisabled()
    expect(copyLink).toHaveProp('accessibilityState', expect.objectContaining({ disabled: true, busy: true }))
    await fireEvent.press(copyLink)
    expect(onCopyLink).not.toHaveBeenCalled()

    await view.unmount()
    view = undefined
    view = (await panel({ scope: 'full', onCopyLink })).view
    await openOptions(view)
    const remountedLink = view.getByRole('button', { name: 'chat.copyConversationLink' })
    expect(remountedLink).toBeDisabled()
    expect(remountedLink).toHaveProp('accessibilityState', expect.objectContaining({ disabled: true, busy: true }))
    await fireEvent.press(remountedLink)
    expect(onCopyLink).not.toHaveBeenCalled()

    await act(async () => { pending.resolve(true); await writing })
    expect(isWebClipboardWritePending()).toBe(false)
    const readyLink = view.getByRole('button', { name: 'chat.copyConversationLink' })
    expect(readyLink).toBeEnabled()
    expect(readyLink).toHaveProp('accessibilityState', expect.objectContaining({ disabled: false, busy: false }))
    await fireEvent.press(readyLink)
    expect(onCopyLink).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls).toEqual([['Text from another clipboard entry']])
  } finally {
    await act(async () => { pending.resolve(true); await writing })
    await view?.unmount()
    copy.mockReset()
    platform.restore()
  }
})

it.each(['android', 'ios'] as const)('does not disable conversation link copying during a pending %s clipboard write', async os => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const pending = deferred<boolean>()
  const copy = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(pending.promise)
  const onCopyLink = jest.fn()
  let writing: Promise<boolean> | undefined
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    view = (await panel({ scope: 'full', onCopyLink })).view
    await openOptions(view)
    await act(() => { writing = writeClipboardText('A native clipboard write') })
    expect(isWebClipboardWritePending()).toBe(false)
    const copyLink = view.getByRole('button', { name: 'chat.copyConversationLink' })
    expect(copyLink).toBeEnabled()
    expect(copyLink.props.accessibilityState?.busy).not.toBe(true)
    await fireEvent.press(copyLink)
    expect(onCopyLink).toHaveBeenCalledTimes(1)
    expect(copy.mock.calls).toEqual([['A native clipboard write']])
  } finally {
    await act(async () => { pending.resolve(true); await writing })
    await view?.unmount()
    copy.mockReset()
    platform.restore()
  }
})

it('opens the task form from chat options with the original conversation identity', async () => {
  const id = 'saved-chat%2F'
  const close = jest.fn()
  const view = await render(<ChatOptionsPanel conversation={conversation({ id })} provider={a} switchableProviders={[a]}
    colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" onSwitchModel={jest.fn()} onClose={close} />)
  await openOptions(view)
  await fireEvent.press(view.getByLabelText('agentTasks.title'))
  expect(close).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/agent', params: { conversationId: 'saved-chat%252F' } })
})

it.each(['capture', 'choose'] as const)('uses the exact conversation when opening scene %s and retains the originating draft', async action => {
  const original = mockSceneChats[0]
  mockCaptureScene.mockImplementation(async id => ({ systemPrompt: mockSceneChats.find(chat => chat.id === id)?.systemPrompt }))
  useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans: [{ schema: 'islemind.scene-plan.v1', id: 'preset',
    name: 'Saved scene', revision: 1, configuration: {} }] } }))
  jest.mocked(router.push).mockImplementationOnce(jest.requireActual<typeof import('expo-router')>('expo-router').router.push)
  function Chat() {
    const [open, setOpen] = useState(true)
    const [draft, setDraft] = useState('')
    return <><TextInput testID="origin-draft" value={draft} onChangeText={setDraft} />
      {open ? <ChatOptionsPanel conversation={conversation(original)} provider={a} switchableProviders={[a]}
        colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" onSwitchModel={jest.fn()} onClose={() => setOpen(false)} /> : null}
    </>
  }
  const view = await renderRouter({ _layout: () => <Stack screenOptions={{ animation: 'none' }} />, index: Chat,
    'settings/scenes': ScenePlansRoute, settings: () => <Text>Settings fallback</Text>,
  })
  await fireEvent.changeText(view.getByTestId('origin-draft'), 'Unsent message')
  await openOptions(view)
  await fireEvent.press(view.getByText(action === 'capture' ? 'scenes.capture' : 'scenes.choose'))
  if (action === 'capture') {
    await waitFor(() => expect(mockCaptureScene.mock.calls).toEqual([[original.id]]))
    expect(await view.findByTestId('scene-system-prompt')).toHaveProp('value', original.systemPrompt)
  } else {
    await fireEvent.press(await view.findByTestId('scene-saved-preset'))
    expect(view.getByTestId('scene-target')).toHaveTextContent(original.title)
    expect(mockCaptureScene).not.toHaveBeenCalled()
  }
  await fireEvent.press(view.getByLabelText('common.back'))
  expect(await view.findByTestId('settings-task-list')).toBeTruthy()
  await fireEvent.press(view.getByLabelText('common.back'))
  expect(await view.findByTestId('origin-draft')).toHaveProp('value', 'Unsent message')
  expect(view.queryByTestId('chat-conversation-options')).toBeNull()
  expect(saveSettings).not.toHaveBeenCalled()
})

it('keeps search, scope and page through a closed configuration sheet, isolating another conversation', async () => {
  const models = Array.from({ length: 60 }, (_, i) => `catalog-${i}`)
  const connection = provider('connection-a', { models, manualModels: models, modelAliases: [] })
  useSettingsStore.setState({ providers: [connection] })
  const onSwitchModel = jest.fn()
  function Sheet({ open = true, id = 'chat' }: { open?: boolean; id?: string }) {
    const browse = useChatModelBrowse(id)
    return open ? <ChatOptionsPanel conversation={conversation({ id })} provider={connection} switchableProviders={[connection]}
      modelBrowse={browse} colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" scope="essential"
      onSwitchModel={onSwitchModel} onClose={jest.fn()} /> : null
  }
  const view = await render(<Sheet />)
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), 'catalog-')
  await fireEvent.press(view.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  const visible = view.getAllByTestId(/^chat-model-option-/).map(item => item.props.testID)
  await view.rerender(<Sheet open={false} />)
  await view.rerender(<Sheet />)
  expect(view.getByLabelText('chat.searchProviderOrModel').props.value).toBe('catalog-')
  expect(view.getAllByTestId(/^chat-model-option-/).map(item => item.props.testID)).toEqual(visible)
  await fireEvent.press(view.getByTestId('chat-model-scope-favorites'))
  await view.rerender(<Sheet open={false} />)
  await view.rerender(<Sheet />)
  expect(view.getByTestId('chat-model-scope-favorites').props.accessibilityState.selected).toBe(true)
  expect(view.queryAllByTestId(/^chat-model-option-/)).toHaveLength(0)
  await view.rerender(<Sheet id="another-chat" />)
  expect(view.getByLabelText('chat.searchProviderOrModel').props.value).toBe('')
  expect(view.getByTestId('chat-model-scope-all').props.accessibilityState.selected).toBe(true)
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(saveSettings).not.toHaveBeenCalled()
})

it('selects an explicit routing plan and keeps the active snapshot after its template is removed', async () => {
  const plan = { schema: 'islemind.model-routing-plan.v1' as const, id: 'stable', name: 'Stable', mode: 'fallback' as const,
    primary: { providerId: a.id, model: 'routing-alias' }, backup: { providerId: b.id, model: 'routing-alias' }, crossProvider: 'ask' as const }
  useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [plan] } })
  const { view, onSwitchModel } = await panel({ chat: conversation({ routingPlan: plan }) })
  expect(view.getByTestId('chat-ai-model-selection-section')).toBeTruthy()
  expect(view.queryByTestId('chat-routing-plans-toggle')).toBeNull()
  await openOptions(view)
  expect(view.queryByTestId('routing-plan-choice-stable-0')).toBeNull()
  expect(view.getByTestId('chat-routing-plans-toggle').props.accessibilityValue.text).toBe('Stable')
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  await fireEvent.press(view.getByTestId('routing-plan-choice-stable-0'))
  expect(onSwitchModel).toHaveBeenCalledWith(a, 'routing-alias', plan)
  await act(() => useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [] } }))
  expect(view.getByTestId('routing-plan-choice-stable-0')).toBeTruthy()
  expect(view.getByText('routing.snapshotHint')).toBeTruthy()
})

it('labels a missing backup as unavailable instead of publishing its internal connection ID', async () => {
  const plan: Conversation['routingPlan'] = { schema: 'islemind.model-routing-plan.v1', id: 'work', name: 'Work', mode: 'fallback',
    primary: { providerId: a.id, model: 'routing-alias' }, backup: { providerId: 'deleted-id', model: 'other' }, crossProvider: 'ask' }
  const { view } = await panel({ providers: [a], chat: conversation({ routingPlan: plan }) })
  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  expect(view.getByText('Team gateway · routing-alias → routing.memberUnavailable · other')).toBeTruthy()
  expect(view.getByTestId('routing-plan-choice-work-0').props.accessibilityLabel).not.toContain('deleted-id')
})

function routingGroup() {
  return { schema: 'islemind.model-routing-plan.v1' as const, id: 'group', name: 'Group', mode: 'group' as const,
    primary: { providerId: a.id, model: 'routing-alias' }, crossProvider: 'ask' as const,
    group: { model: 'upstream-shared', strategy: 'round-robin' as const, members: [{ providerId: a.id, model: 'routing-alias' }, { providerId: b.id, model: 'routing-alias' }] } }
}

function observedReply(status: 'streaming' | 'done', actual: AIProvider, model = 'upstream-shared') {
  return conversation({ messages: [{ id: 'reply', role: 'assistant', content: 'Answer', timestamp: 1, status,
    ...(status === 'done' && { providerId: actual.id, model,
      generationProtocol: { schema: 'islemind.message-protocol.v1', adapterId: 'openai-chat' } }),
  }] })
}

function replyNotice(chat: Conversation) {
  return <ChatReplyFallbackNotice conversation={chat} displayMessages={selectConversationDisplayMessages(chat)} />
}

function alternateReply(status: 'streaming' | 'done' | 'cancelled' | 'error') {
  const answer = observedReply('done', b).messages[0]
  return conversation({ messages: [
    { id: 'question', role: 'user', status: 'done', timestamp: 1, content: 'Question' },
    { id: 'first', role: 'assistant', status: 'done', timestamp: 2, content: 'First answer' },
    { ...answer, answerVersionOf: 'first', status, timestamp: 3 },
  ] })
}

it('shows fallback attribution only while its answer is displayed, including selection rollback', async () => {
  const view = await render(replyNotice(alternateReply('streaming')))
  expect(view.getByTestId('chat-reply-fallback')).toBeTruthy()
  expect(view.queryByText('modelStatus.adoptFallback')).toBeNull()
  const completed = alternateReply('done')
  await view.rerender(replyNotice(completed))
  expect(view.getByText('modelStatus.adoptFallback')).toBeTruthy()
  const first = selectConversationAnswerVersion(completed, 'first')
  await view.rerender(replyNotice(first))
  expect(view.queryByTestId('chat-reply-fallback')).toBeNull()
  await view.rerender(replyNotice(completed))
  expect(view.getByText('modelStatus.adoptFallback')).toBeTruthy()
})

it.each(['cancelled', 'error'] as const)('does not offer the producer of a hidden %s retry below the previous answer', async status => {
  const view = await render(replyNotice(alternateReply('streaming')))
  expect(view.getByTestId('chat-reply-fallback')).toBeTruthy()
  await view.rerender(replyNotice(alternateReply(status)))
  expect(view.queryByTestId('chat-reply-fallback')).toBeNull()
})

it('rechecks the selected answer, route and conversation before adopting a displayed fallback', async () => {
  const other = provider('connection-c')
  useSettingsStore.setState({ providers: [a, b, other] })
  const view = await render(replyNotice(alternateReply('streaming')))
  const completed = alternateReply('done')
  await view.rerender(replyNotice(completed))
  const button = view.getByText('modelStatus.adoptFallback')
  const replaced = alternateReply('done')
  replaced.messages[2].providerId = other.id
  for (const stale of [selectConversationAnswerVersion(completed, 'first'), { ...completed, model: 'other' }, replaced,
    { ...completed, id: 'another' }, alternateReply('streaming'), null]) {
    mockCurrentChat = stale
    await fireEvent.press(button)
    expect(mockAdoptModel).not.toHaveBeenCalled()
  }
  mockCurrentChat = { ...completed, title: 'Renamed' }
  await fireEvent.press(button)
  expect(mockAdoptModel).toHaveBeenCalledWith('chat', b.id, 'upstream-shared')
})

it('does not turn a successful alias into a fallback after editing or removing the connection', async () => {
  const view = await render(replyNotice(observedReply('streaming', a)))
  const edited = { ...a, modelAliases: [{ alias: 'routing-alias', model: 'replacement' }] }
  await act(() => useSettingsStore.setState({ providers: [edited, b] }))
  await view.rerender(replyNotice(observedReply('done', a)))
  expect(view.queryByTestId('chat-reply-fallback')).toBeNull()
  await act(() => useSettingsStore.setState({ providers: [b] }))
  expect(view.queryByTestId('chat-reply-fallback')).toBeNull()
})

it('preserves real same-connection fallback attribution after the preferred alias changes', async () => {
  const view = await render(replyNotice(observedReply('streaming', a)))
  await view.rerender(replyNotice(observedReply('done', a, 'alternate')))
  expect(view.getByTestId('chat-reply-fallback')).toBeTruthy()
  await act(() => useSettingsStore.setState({ providers: [{ ...a, modelAliases: [{ alias: 'routing-alias', model: 'alternate' }] }] }))
  expect(view.getByTestId('chat-reply-fallback')).toBeTruthy()
})

it('keeps the actual producer visible but never adopts a remapped, disabled or blocked target', async () => {
  const view = await render(replyNotice(observedReply('streaming', a)))
  mockCurrentChat = observedReply('done', b)
  await view.rerender(replyNotice(mockCurrentChat))
  const button = view.getByRole('button', { name: 'modelStatus.adoptFallback' })
  const remapped = { ...b, modelAliases: [{ alias: 'upstream-shared', model: 'replacement' }] }
  // The connection changed after render but before the press was delivered.
  const state = useSettingsStore.getState()
  const live = jest.spyOn(useSettingsStore, 'getState').mockReturnValue({ ...state, providers: [a, remapped] })
  try { await fireEvent.press(button) } finally { live.mockRestore() }
  expect(mockAdoptModel).not.toHaveBeenCalled()
  expect(mockSelectionToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'modelStatus.selectionFailed' }))
  for (const providers of [[a, remapped], [a, { ...b, enabled: false }], [a]]) {
    await act(() => useSettingsStore.setState({ providers }))
    expect(view.getByTestId('chat-reply-fallback')).toBeTruthy()
    expect(view.queryByText('modelStatus.adoptFallback')).toBeNull()
  }
  await act(() => useSettingsStore.setState({ providers: [a, b], settings: { ...initial.settings, providerBlocklist: [b.id] } }))
  expect(view.queryByText('modelStatus.adoptFallback')).toBeNull()
  await act(() => useSettingsStore.setState({ settings: initial.settings }))
  await fireEvent.press(view.getByText('modelStatus.adoptFallback'))
  expect(mockAdoptModel).toHaveBeenCalledWith('chat', b.id, 'upstream-shared')
})

it('clears the last allocation instead of offering to adopt it when switching to the same single model', async () => {
  useSettingsStore.setState({ providers: [a, b] })
  function Workspace({ streaming }: { streaming: boolean }) {
    const [routingPlan, setPlan] = useState<Conversation['routingPlan']>(routingGroup)
    const chat = conversation({ routingPlan, messages: [{ id: 'reply', role: 'assistant', content: 'Answer', timestamp: 1,
      status: streaming ? 'streaming' : 'done', providerId: b.id, model: 'upstream-shared',
      generationProtocol: { schema: 'islemind.message-protocol.v1', adapterId: 'openai-chat' } }] })
    return <>
      {replyNotice(chat)}
      <ChatOptionsPanel conversation={chat} provider={a} switchableProviders={[a, b]} settings={{}}
        colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" scope="essential" onClose={() => {}}
        onSwitchModel={(_provider, _model, selected) => setPlan(selected)} />
    </>
  }
  const view = await render(<Workspace streaming />)
  expect(view.getByTestId('chat-reply-group')).toBeTruthy()
  expect(view.queryByText('routing.useFixedMember')).toBeNull()
  await view.rerender(<Workspace streaming={false} />)
  expect(view.getByText('routing.useFixedMember')).toBeTruthy()
  await fireEvent.press(view.getByTestId(optionId(a.id)))
  expect(view.queryByTestId('chat-reply-group')).toBeNull()
  expect(view.queryByTestId('chat-reply-fallback')).toBeNull()
  expect(view.queryByText('modelStatus.adoptFallback')).toBeNull()
})

it('shows an equivalent saved group once but keeps an edited template alongside the active snapshot', async () => {
  const plan = routingGroup()
  const saved = { ...plan, group: { members: plan.group.members, model: plan.group.model, strategy: plan.group.strategy } }
  useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [saved] } })
  const { view } = await panel({ chat: conversation({ routingPlan: plan }) })
  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  expect(view.getByTestId('routing-plan-choice-group-0')).toBeSelected()
  expect(view.queryByTestId('routing-plan-choice-group-1')).toBeNull()
  await act(() => useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [{ ...saved, crossProvider: 'allow' }] } }))
  expect(view.getByTestId('routing-plan-choice-group-0')).toBeSelected()
  expect(view.getByTestId('routing-plan-choice-group-1')).not.toBeSelected()
})

it('distinguishes matching names by strategy and connection consent in search and accessible labels', async () => {
  const plan = routingGroup()
  const changed = { ...plan, crossProvider: 'allow' as const, group: { ...plan.group, strategy: 'priority' as const } }
  const others = Array.from({ length: 5 }, (_, index) => ({ ...plan, id: 'other-' + index, name: 'Other ' + index }))
  useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [changed, ...others] } })
  const { view, onSwitchModel } = await panel({ chat: conversation({ routingPlan: plan }) })
  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  const active = /^Group · routing\.group · routing\.strategyName\.round-robin · routing\.ask · /u
  const edited = /^Group · routing\.group · routing\.strategyName\.priority · routing\.allow · /u
  expect(view.getByRole('button', { name: active })).toBeSelected()
  expect(view.getByRole('button', { name: edited })).not.toBeSelected()
  await fireEvent.changeText(view.getByLabelText('routing.search'), 'Group priority routing.allow')
  expect(view.queryByRole('button', { name: active })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: edited }))
  expect(onSwitchModel).toHaveBeenCalledWith(a, 'routing-alias', changed)
})

it('keeps routing plans searchable but blocks all route changes during a streaming reply', async () => {
  const plan = routingGroup()
  const plans = Array.from({ length: 6 }, (_, i) => ({ ...plan, id: 'other-' + i, name: 'Alternative ' + i }))
  useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: plans } })
  const { view, onSwitchModel } = await panel({ chat: conversation({ routingPlan: plan,
    messages: [{ id: 'active', role: 'assistant', content: '', timestamp: 1, status: 'streaming' }],
  }) })
  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  for (const id of ['routing-plan-choice-group-0', 'chat-routing-group-strategy-health-first', 'chat-routing-group-consent-allow']) {
    const choice = view.getByTestId(id)
    expect(choice).toBeDisabled()
    await fireEvent.press(choice)
  }
  await fireEvent.changeText(view.getByLabelText('routing.search'), 'Alternative 4')
  expect(view.queryByTestId('chat-routing-group-options')).toBeNull()
  const alternative = view.getByTestId('routing-plan-choice-other-4-0')
  expect(alternative).toBeDisabled()
  await fireEvent.press(alternative)
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(view.getByText('modelStatus.activeReply')).toBeTruthy()
  expect(view.queryByText('routing.primaryUnavailable')).toBeNull()
})

it('tracks stream ownership and conversation locks independently of the displayed messages', async () => {
  const { view, onSwitchModel, chat } = await panel({ chat: conversation({ routingPlan: routingGroup() }) })
  const stream = { controller: new AbortController(), messageId: 'reply' }
  let release: (() => void) | undefined
  try {
    await act(() => setActiveStream('other-chat', stream))
    expect(view.getByTestId(optionId(a.id))).toBeEnabled()
    await act(() => setActiveStream(chat.id, stream))
    expect(view.getByTestId(optionId(a.id))).toBeDisabled()
    expect(view.getByTestId(favoriteId(a.id))).toBeEnabled()
    await openOptions(view)
    await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
    const strategy = () => view.getByTestId('chat-routing-group-strategy-health-first')
    expect(strategy()).toBeDisabled()
    await act(() => { release = lockConversation(chat.id); clearActiveStream(chat.id) })
    expect(view.queryByText('modelStatus.activeReply')).toBeNull()
    expect(view.getByText('chat.modelSwitchBlocked')).toBeTruthy()
    expect(strategy()).toBeDisabled()
    await act(() => release?.())
    expect(strategy()).toBeEnabled()
    await fireEvent.press(strategy())
    expect(onSwitchModel).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => { release?.(); clearActiveStream(chat.id); clearActiveStream('other-chat') })
  }
})

it('edits the selected group strategy and consent within the conversation without modifying the saved template', async () => {
  const plan = routingGroup()
  useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [plan] } })
  const { view, onSwitchModel } = await panel({ chat: conversation({ routingPlan: plan }) })
  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  await fireEvent.press(view.getByTestId('chat-routing-group-strategy-health-first'))
  expect(onSwitchModel).toHaveBeenLastCalledWith(a, 'routing-alias', { ...plan, group: { ...plan.group, strategy: 'health-first' } }, 'routing-preference')
  await fireEvent.press(view.getByTestId('chat-routing-group-consent-allow'))
  expect(onSwitchModel).toHaveBeenLastCalledWith(a, 'routing-alias', { ...plan, crossProvider: 'allow' }, 'routing-preference')
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([plan])
  expect(saveSettings).not.toHaveBeenCalled()
})

it('offers all matching connections when a saved Home group does not include a new member', async () => {
  const model = 'upstream-shared'
  const members = [a, b].map(connection => ({ providerId: connection.id, model }))
  const plan = { schema: 'islemind.model-routing-plan.v1' as const, id: 'saved-group', name: 'Saved group', mode: 'group' as const,
    primary: members[0], crossProvider: 'allow' as const, group: { model, members, strategy: 'priority' as const } }
  useSettingsStore.setState({ settings: { ...initial.settings, modelRoutingPlans: [plan] } })
  const c = provider('connection-c')
  const { view, onSwitchModel } = await panel({ providers: [a, b, c], chat: conversation({ id: '__setup__', model, routingPlan: plan }) })

  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  expect(view.getByTestId('routing-plan-choice-saved-group-0').props.accessibilityState.selected).toBe(true)
  await fireEvent.press(view.getByRole('button', { name: /^routing\.allMatchingGroup/ }))

  expect(onSwitchModel).toHaveBeenCalledTimes(1)
  expect(onSwitchModel).toHaveBeenCalledWith(a, model, expect.objectContaining({ crossProvider: 'ask',
    group: { model, strategy: 'round-robin', members: [...members, { providerId: c.id, model }] },
  }))
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([plan])
  expect(saveSettings).not.toHaveBeenCalled()
})

it('keeps an existing conversation panel mounted through consecutive validated route adjustments', async () => {
  const plan = routingGroup()
  useSettingsStore.setState({ providers: [a, b], settings: { ...initial.settings, modelRoutingPlans: [plan] } })
  function ActivePanel() {
    const [chat, setChat] = useState(conversation({ routingPlan: plan }))
    const [open, setOpen] = useState(true)
    return open ? <ChatOptionsPanel conversation={chat} provider={a} switchableProviders={[a, b]} settings={{}}
      colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" scope="essential" onClose={() => setOpen(false)}
      onSwitchModel={(nextProvider, nextModel, routingPlan, intent) => confirmConversationModelSwitch({ activeConversation: chat,
        nextProvider, nextModel, routingPlan, intent, modelAccessSettings: {}, setShowOptions: setOpen,
        updateRoutingPlan: plan => { setChat({ ...chat, routingPlan: plan }); return true },
        switchConversationModel: (_id, providerId, model, options) => { setChat({ ...chat, providerId, model, routingPlan: options?.routingPlan }); return true },
      })} /> : null
  }
  const view = await render(<ActivePanel />)
  await openOptions(view)
  await fireEvent.press(view.getByTestId('chat-routing-plans-toggle'))
  for (const strategy of ['priority', 'health-first', 'round-robin']) {
    await fireEvent.press(view.getByTestId('chat-routing-group-strategy-' + strategy))
    expect(view.getByTestId('chat-routing-group-strategy-' + strategy).props.accessibilityState.checked).toBe(true)
  }
  for (const consent of ['allow', 'ask']) {
    await fireEvent.press(view.getByTestId('chat-routing-group-consent-' + consent))
    expect(view.getByTestId('chat-routing-group-consent-' + consent).props.accessibilityState.checked).toBe(true)
  }
  expect(useSettingsStore.getState().settings.modelRoutingPlans).toEqual([plan])
  await fireEvent.press(view.getByTestId('routing-plan-choice-group-0'))
  expect(view.queryByTestId('chat-routing-group-options')).toBeNull()
})

beforeEach(() => {
  jest.clearAllMocks()
  mockCurrentChat = null
  mockGetProviderParameterEntry.mockReset()
  mockResolveRequestParameters.mockReset()
  mockGetConversationReasoningEffortOptions.mockReset().mockReturnValue([])
  mockThemeId = 'minimal'
  mockI18n.language = 'en'
  mockI18n.resolvedLanguage = undefined
  mockNetwork = { isConnected: true, isInternetReachable: true }
  mockListModels.mockResolvedValue([])
  saveSettings = jest.fn(async () => undefined)
  persistence = { settings: { load: async () => null, save: saveSettings }, providers: { load: async () => [], save: async () => undefined } }
  bindSettingsStorePersistence(persistence)
  useSettingsStore.setState({ ...initial, settings: { ...initial.settings, modelFavorites: [] }, providers: [a, b] }, true)
})
afterEach(async () => {
  await flushPersistedSettings().catch(() => undefined)
  releaseSettingsStorePersistence(persistence)
  useSettingsStore.setState(initial, true)
})

it.each(CANONICAL_THEME_IDS)('keeps all/favorites, current identity, and independent favorite/selection actions in %s', async (themeId) => {
  mockThemeId = themeId
  const { view, onSwitchModel } = await panel()
  expect(view.getByTestId(`chat-model-picker-${themeId}`).children.length).toBeGreaterThan(0)
  expect(view.getByTestId('chat-model-scope-all').props.accessibilityState.selected).toBe(true)
  expect(view.getByTestId(optionId(a.id)).props.accessibilityState.selected).toBe(true)
  expect(view.getByTestId(optionId(b.id)).props.accessibilityState.selected).toBe(false)
  const star = view.getByTestId(favoriteId(b.id))
  expect(StyleSheet.flatten(star.props.style)).toMatchObject({ width: 44, height: 44 })
  expect(StyleSheet.flatten(view.getByTestId(optionId(b.id)).props.style).minHeight).toBeGreaterThanOrEqual(44)
  await fireEvent.press(star)
  await flushPersistedSettings()
  await waitFor(() => expect(view.getByTestId(favoriteId(b.id)).props.accessibilityState.selected).toBe(true))
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(mockUpdateConversation).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([{ providerId: b.id, modelId: 'routing-alias' }])
  await fireEvent.press(view.getByTestId(optionId(b.id)))
  expect(onSwitchModel).toHaveBeenCalledWith(b, 'routing-alias')
  expect(mockRefresh).not.toHaveBeenCalled()
  expect(mockRetest).not.toHaveBeenCalled()
})

it('searches across connections by requested alias and keeps empty results recoverable', async () => {
  const { view } = await panel()
  const search = view.getByLabelText('chat.searchProviderOrModel')
  expect(search.props.autoFocus).toBeUndefined()
  await fireEvent.changeText(search, 'connection-b routing-alias')
  expect(view.queryByTestId(optionId(a.id))).toBeNull()
  expect(view.getByTestId(optionId(b.id))).toBeTruthy()
  await fireEvent.changeText(search, 'no-match-anywhere')
  expect(view.getByText('chat.noProviderModelMatches')).toBeTruthy()
  expect(view.getByTestId('chat-model-scope-all')).toBeTruthy()
  expect(view.getByTestId('chat-model-scope-favorites')).toBeTruthy()
  await fireEvent.press(view.getByLabelText('chat.clearModelSearch'))
  expect(view.getByTestId(optionId(a.id))).toBeTruthy()
  expect(view.getByTestId(optionId(b.id))).toBeTruthy()
})

it('shares local evidence reads between aliases and avoids new reads when only a star changes', async () => {
  const { view } = await panel()
  await waitFor(() => expect(mockListModels).toHaveBeenCalledTimes(2))
  expect(mockListModels.mock.calls.map(([input]) => [input.providerId, input.modelId])).toEqual([
    [a.id, 'upstream-shared'], [b.id, 'upstream-shared'],
  ])
  mockListModels.mockClear()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await flushPersistedSettings()
  await waitFor(() => expect(view.getByTestId(favoriteId(b.id)).props.accessibilityState.selected).toBe(true))
  expect(mockListModels).not.toHaveBeenCalled()
  expect(mockRefresh).not.toHaveBeenCalled()
  expect(mockRetest).not.toHaveBeenCalled()
})

it('distinguishes same-named models by connection and keeps exact IDs in details', async () => {
  useSettingsStore.setState((state) => ({ settings: { ...state.settings, modelDisplayAliases: [
    { providerId: a.id, modelId: 'routing-alias', displayName: 'Friendly' },
    { providerId: b.id, modelId: 'routing-alias', displayName: 'Friendly' },
  ] } }))
  const { view } = await panel()
  expect(view.queryByTestId(detailsId(a.id))).toBeNull()
  await fireEvent.press(view.getByTestId('chat-model-details-toggle'))
  for (const connection of [a, b]) {
    const option = view.getByTestId(optionId(connection.id))
    expect(within(option).getByText('Friendly')).toBeTruthy()
    expect(option.props.accessibilityLabel).toContain(`${connection.id}.example.invalid`)
    expect(view.getByTestId(detailsId(connection.id))).toHaveTextContent(/routing-alias · upstream-shared/)
  }
})

it('keeps the current model first inside its original credential group', async () => {
  const grouped = provider(a.id, {
    models: [], manualModels: [], modelAliases: [], modelConfigs: [],
    credentialGroups: [
      { id: 'first', label: 'Other credential group', enabled: true, availableModels: ['other-model'], lastModelSyncStatus: 'ok' },
      { id: 'current', label: 'Current credential group', enabled: true, availableModels: ['before-current', 'current-model'], lastModelSyncStatus: 'ok' },
    ],
  })
  const { view } = await panel({ providers: [grouped], chat: conversation({ model: 'current-model' }) })
  const rows = view.getAllByRole('button').filter((node) => node.props.testID?.startsWith('chat-model-option-'))
  expect(rows[0].props.testID).toBe(optionId(a.id, 'current-model'))
  expect(rows[0].props.accessibilityLabel).toContain('Current credential group')
})


describe('model picker credential catalog ownership', () => {
  it('skips a disabled group when an enabled group advertises the same model', async () => {
    const grouped = provider(a.id, {
      models: ['upstream-shared'], manualModels: [], modelAliases: [], modelConfigs: [],
      credentialGroups: [
        { id: 'disabled', label: 'Disabled catalog', enabled: false, availableModels: ['upstream-shared'], lastModelSyncStatus: 'ok' },
        { id: 'enabled', label: 'Enabled catalog', enabled: true, availableModels: ['upstream-shared'], lastModelSyncStatus: 'ok' },
      ],
    })
    const { view, onSwitchModel } = await panel({ providers: [grouped], chat: conversation({ model: 'upstream-shared' }) })
    const row = view.getByTestId(optionId(a.id, 'upstream-shared'))
    expect(row.props.accessibilityLabel).toContain('Enabled catalog')
    expect(row.props.accessibilityLabel).not.toContain('Disabled catalog')
    expect(view.getAllByTestId(/^chat-model-option-/)).toHaveLength(1)
    await fireEvent.press(row)
    expect(onSwitchModel).toHaveBeenCalledWith(grouped, 'upstream-shared')
  })

  it('places aliases beside their upstream model in the enabled credential catalog', async () => {
    const grouped = provider(a.id, {
      manualModels: [], modelConfigs: [],
      modelAliases: [{ alias: 'routing-alias', model: 'upstream-shared' }, { alias: 'second-alias', model: 'upstream-shared' }],
      credentialGroups: [
        { id: 'disabled', label: 'Disabled catalog', enabled: false, availableModels: ['upstream-shared'], lastModelSyncStatus: 'ok' },
        { id: 'enabled', label: 'Enabled catalog', enabled: true, availableModels: ['upstream-shared', 'upstream-shared'], lastModelSyncStatus: 'ok' },
      ],
    })
    const { view, onSwitchModel } = await panel({ providers: [grouped] })
    for (const model of ['upstream-shared', 'routing-alias', 'second-alias']) {
      expect(view.getByTestId(optionId(a.id, model)).props.accessibilityLabel).toContain('Enabled catalog')
    }
    expect(view.getAllByTestId(/^chat-model-option-/)).toHaveLength(3)
    await fireEvent.press(view.getByTestId(optionId(a.id, 'routing-alias')))
    expect(onSwitchModel).toHaveBeenCalledWith(grouped, 'routing-alias')
  })

  it('keeps provider models without an enabled credential catalog in the provider group', async () => {
    const grouped = provider(a.id, {
      manualModels: [], modelAliases: [], modelConfigs: [],
      credentialGroups: [{ id: 'disabled', label: 'Disabled catalog', enabled: false, availableModels: ['upstream-shared'], lastModelSyncStatus: 'ok' }],
    })
    const { view } = await panel({ providers: [grouped], chat: conversation({ model: 'upstream-shared' }) })
    const row = view.getByTestId(optionId(a.id, 'upstream-shared'))
    expect(row.props.accessibilityLabel).toContain('apiKeyPanel.providerMergedModels')
    expect(row.props.accessibilityLabel).not.toContain('Disabled catalog')
  })
})

it('applies a source filter only to the selected connection and resets it on all-model browsing', async () => {
  const withSources = provider(b.id, { manualModels: ['upstream-shared', 'manual-other'] })
  const { view } = await panel({ providers: [a, withSources] })
  expect(view.queryByTestId('provider-model-source-filter')).toBeNull()
  expect(view.queryByLabelText('Team gateway · connection-b.example.invalid')).toBeNull()
  await fireEvent.press(view.getByTestId('chat-model-connections-toggle'))
  await fireEvent.press(view.getByLabelText('Team gateway · connection-b.example.invalid'))
  expect(view.queryByTestId(optionId(a.id))).toBeNull()
  await fireEvent.press(view.getByTestId('provider-model-source-filter'))
  await fireEvent.press(view.getByLabelText('Upstream Vendor'))
  expect(view.getByTestId(optionId(b.id))).toBeTruthy()
  expect(view.queryByTestId(optionId(b.id, 'manual-other'))).toBeNull()
  await fireEvent.press(view.getByTestId('chat-model-scope-all'))
  expect(view.queryByTestId('provider-model-source-filter')).toBeNull()
  expect(view.getByTestId(optionId(b.id, 'manual-other'))).toBeTruthy()
})

it('names the active connection and lets a search switch scope even with no matches', async () => {
  const { view, onSwitchModel } = await panel()
  const openConnections = () => view.getByTestId('chat-model-connections-toggle')
  const search = view.getByLabelText('chat.searchProviderOrModel')
  expect(openConnections()).toHaveTextContent('chat.allModelConnections')
  await fireEvent.press(openConnections())
  await fireEvent.press(view.getByTestId(`chat-model-provider-${a.id}`))
  expect(openConnections()).toHaveTextContent('Team gateway · connection-a.example.invalid')
  expect(openConnections().props.accessibilityLabel).toBe('Team gateway · connection-a.example.invalid')
  await fireEvent.changeText(search, 'connection-b.example.invalid')
  expect(view.queryByTestId(optionId(b.id))).toBeNull()
  await fireEvent.press(openConnections())
  await fireEvent.press(view.getByTestId(`chat-model-provider-${b.id}`))
  expect(openConnections()).toHaveTextContent('Team gateway · connection-b.example.invalid')
  expect(search.props.value).toBe('connection-b.example.invalid')
  expect(view.getByTestId(optionId(b.id))).toBeEnabled()
  expect(onSwitchModel).not.toHaveBeenCalled()
})

it('renders at most one 24-model page and resets pagination when the query changes', async () => {
  const large = provider(a.id, {
    models: Array.from({ length: 60 }, (_, index) => `model-${index}`), manualModels: [], modelAliases: [], modelConfigs: [],
  })
  const { view } = await panel({ providers: [large], chat: conversation({ model: 'model-59' }) })
  const rows = () => view.getAllByRole('button').filter((node) => node.props.testID?.startsWith('chat-model-option-'))
  expect(rows()).toHaveLength(24)
  expect(rows()[0].props.testID).toBe(optionId(a.id, 'model-59'))
  await fireEvent.press(view.getByLabelText('providerSettings.nextModelPage'))
  expect(rows()).toHaveLength(24)
  expect(view.queryByTestId(optionId(a.id, 'model-59'))).toBeNull()
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), 'model-59')
  expect(rows()).toHaveLength(1)
  expect(view.queryByLabelText('providerSettings.nextModelPage')).toBeNull()
})

it('keeps same-named choices distinct across pages, a single favorite and a one-row search', async () => {
  const models = Array.from({ length: 26 }, (_, index) => `writer-${index + 1}`)
  const connection = provider(a.id, { models, manualModels: [], modelAliases: [], modelConfigs: [] })
  const [first, last] = [models[1], models[25]]
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [first, last].map(modelId => ({
    providerId: connection.id, modelId, displayName: 'Writing assistant',
  })) } }))
  const { view, onSwitchModel } = await panel({ providers: [connection], chat: conversation({ model: models[0] }) })
  const checkChoice = (id: string) => {
    const option = view.getByTestId(optionId(connection.id, id))
    expect(option.props.accessibilityLabel).toContain(`Writing assistant · ${id}`)
    expect(within(option).getByText(id)).toBeTruthy()
    expect(view.queryByTestId(detailsId(connection.id, id))).toBeNull()
    return option
  }
  checkChoice(first)
  expect(view.queryByTestId(optionId(connection.id, last))).toBeNull()
  await waitFor(() => expect(mockListModels).toHaveBeenCalledTimes(24))
  expect(mockListModels.mock.calls.map(([target]) => target.modelId)).not.toContain(last)
  await fireEvent.press(view.getByLabelText('providerSettings.nextModelPage'))
  checkChoice(last)
  const star = view.getByTestId(favoriteId(connection.id, last))
  expect(star.props.accessibilityLabel).toContain(`Writing assistant · ${last}`)
  await fireEvent.press(star)
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([{ providerId: connection.id, modelId: last }])
  expect(onSwitchModel).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('chat-model-scope-favorites'))
  expect(view.queryByTestId(optionId(connection.id, first))).toBeNull()
  checkChoice(last)
  await fireEvent.press(view.getByTestId('chat-model-scope-all'))
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), last)
  expect(view.queryByTestId(optionId(connection.id, first))).toBeNull()
  await fireEvent.press(checkChoice(last))
  expect(onSwitchModel).toHaveBeenCalledWith(connection, last)
})

it('keeps policy, disabled-connection, and active-reply selection blocks while allowing favorites', async () => {
  const disabled = provider(b.id, { enabled: false })
  const { view, onSwitchModel } = await panel({ providers: [a, disabled], settings: { modelBlocklist: ['upstream-shared'] } })
  expect(view.getByTestId(optionId(a.id)).props.accessibilityState.disabled).toBe(true)
  expect(view.getByTestId(optionId(b.id)).props.accessibilityState.disabled).toBe(true)
  await fireEvent.press(view.getByTestId(optionId(a.id)))
  expect(onSwitchModel).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await flushPersistedSettings()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([{ providerId: b.id, modelId: 'routing-alias' }])
  await view.unmount()
  const active = await panel({ chat: conversation({ messages: [{ id: 'active', role: 'assistant', content: '', timestamp: 1, status: 'streaming' }] }) })
  expect(active.view.getByTestId(optionId(a.id)).props.accessibilityState.disabled).toBe(true)
  expect(active.view.getByTestId(favoriteId(a.id)).props.accessibilityState.disabled).toBe(false)
})

it('shows cached offline/auth-failure models without turning an operational label into retirement', async () => {
  mockNetwork = { isConnected: false, isInternetReachable: false }
  const operational = provider(a.id, { lastTestStatus: 'bad', lastTestCode: 'bad_auth' })
  const { view } = await panel({ providers: [operational] })
  const row = view.getByTestId(optionId(a.id))
  expect(within(row).getByText(/modelStatus\.offline/)).toBeTruthy()
  expect(within(row).getByText(/modelStatus\.credentialBlocked/)).toBeTruthy()
  expect(row.props.accessibilityState.disabled).toBe(false)
  expect(within(row).queryByText(/modelStatus\.retired/)).toBeNull()
})

it('keeps paused-owner models readable but cannot select a model with no eligible key', async () => {
  const connection = provider(a.id, {
    models: ['paused-only', 'upstream-shared', 'old-manual'],
    manualModels: ['paused-only', 'old-manual'],
    modelAliases: [{ alias: 'routing-alias', model: 'paused-only' }],
    credentialGroups: [
      { id: 'paused', label: 'Paused', enabled: false, apiKey: 'synthetic-paused-key', modelCatalogKnown: true,
        availableModels: ['paused-only', 'upstream-shared'] },
      { id: 'backup', label: 'Backup', enabled: true, apiKey: 'synthetic-backup-key', modelCatalogKnown: true,
        availableModels: ['upstream-shared'], invalidatedCatalogModels: ['old-manual'] },
    ],
    credentialSelection: { strategy: 'balanced', preferredGroupId: 'paused' },
  })
  // The panel receives redacted metadata, whereas count and selection run on hydrated credentials.
  const redact = (p: AIProvider) => ({ ...p, credentialGroups: p.credentialGroups!.map(group => ({ ...group, apiKey: '' })) })
  const metadata = redact(connection)
  let current = connection
  const runtime = createProviderChatResolutionRuntime({
    readProviders: async () => [current], isOnline: async () => true,
    buildCandidates: createProviderFallbackCandidateBuilder({ projectModel: (p, model) => ({
      deprecated: false, upstreamModel: resolveProviderModelAlias(p, model), capabilities: ['text'],
    }) }),
    loadHealthRecords: async () => ({}), configurationValid: p => Boolean(p.apiKey),
    accessAllowed: (p, model) => resolveProviderModelAliasAccess({ provider: p, model }).allowed,
    resolveIdentity: (p, model, credentialSource) => ({ providerId: p.id, model: resolveProviderModelAlias(p, model), credentialSource,
      protocolAdapterId: 'openai-chat', endpointVariant: resolveProviderEndpointVariant(p) }),
    getAvailability: async () => ({ scope: { scopeId: 'fixture-scope', epoch: 'fixture-epoch' }, availability: 'unknown' }),
    healthAllows: async () => true,
  })
  const admit = (model: string) => runtime.resolvePreferred({ preferred: { providerId: connection.id, model },
    signal: new AbortController().signal, allowFallback: false })
  const { view, onSwitchModel } = await panel({ providers: [metadata] })
  for (const model of ['paused-only', 'routing-alias']) {
    expect(countProviderCredentialsForModel(connection, model)).toBe(0)
    expect(chooseCredentialForModel(connection, model).source).toEqual({ kind: 'none' })
    expect(await admit(model)).toEqual({ kind: 'blocked', reason: 'model_unavailable' })
    const row = view.getByTestId(optionId(a.id, model))
    expect(row.props.accessibilityState.disabled).toBe(true)
    expect(within(row).getByText('apiKeyPanel.modelKeyUnavailable')).toBeTruthy()
    expect(view.getByTestId(favoriteId(a.id, model)).props.accessibilityState.disabled).toBe(false)
    await fireEvent.press(row)
  }
  expect(onSwitchModel).not.toHaveBeenCalled()
  for (const model of ['upstream-shared', 'old-manual']) {
    expect(countProviderCredentialsForModel(connection, model)).toBe(1)
    expect(chooseCredentialForModel(connection, model).source).toEqual({ kind: 'group', groupId: 'backup' })
    expect(await admit(model)).toMatchObject({ kind: 'ready', selection: { constraint: { identity: { credentialSource: { kind: 'group', groupId: 'backup' } } } } })
    const row = view.getByTestId(optionId(a.id, model))
    expect(row.props.accessibilityState.disabled).toBe(false)
    await fireEvent.press(row)
    expect(onSwitchModel).toHaveBeenLastCalledWith(metadata, model)
  }
  await view.unmount()
  current = { ...connection, credentialGroups: connection.credentialGroups!.map(group => ({ ...group, enabled: true })) }
  const reopened = await panel({ providers: [redact(current)] })
  expect(reopened.view.getByTestId(optionId(a.id)).props.accessibilityState.disabled).toBe(false)
  expect(countProviderCredentialsForModel(current, 'routing-alias')).toBe(1)
  expect(await admit('routing-alias')).toMatchObject({ kind: 'ready', selection: { constraint: { identity: {
    model: 'paused-only', credentialSource: { kind: 'group', groupId: 'paused' },
  } } } })
})

it('queries evidence for the exact visible target even beyond the first provider evidence page', async () => {
  const large = provider(a.id, {
    models: [...Array.from({ length: 60 }, (_, index) => `model-${index}`), 'retired-tail'], manualModels: [], modelAliases: [], modelConfigs: [],
  })
  mockListModels.mockImplementation(async (input) => input.modelId === 'retired-tail' ? [evidence(large, 'retired-tail', 'retired')] : [])
  const { view, onSwitchModel } = await panel({ providers: [large], chat: conversation({ model: 'model-0' }) })
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), 'retired-tail')
  await waitFor(() => expect(view.getByTestId(optionId(a.id, 'retired-tail')).props.accessibilityState.disabled).toBe(true))
  expect(mockListModels).toHaveBeenCalledWith({ providerId: a.id, modelId: 'retired-tail', limit: 50 })
  await fireEvent.press(view.getByTestId(optionId(a.id, 'retired-tail')))
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(view.getByTestId(favoriteId(a.id, 'retired-tail')).props.accessibilityState.disabled).toBe(false)
})

it('keeps successful evidence visible when another target read fails', async () => {
  mockListModels.mockImplementation(async (input) => {
    if (input.providerId === a.id) throw new Error('fixture read failed')
    return [evidence(b, input.modelId)]
  })
  const { view } = await panel()
  expect(view.queryByText('modelStatus.readFailed')).toBeNull()
  await fireEvent.press(view.getByTestId('chat-model-details-toggle'))
  await waitFor(() => expect(within(view.getByTestId(detailsId(a.id))).getByText(/modelStatus\.readFailed/)).toBeTruthy())
  expect(within(view.getByTestId(detailsId(b.id))).getByText(/modelStatus\.available/)).toBeTruthy()
  expect(view.getByTestId(optionId(b.id)).props.accessibilityState.disabled).toBe(false)
})

it.each([
  { language: 'en', names: ['shanghai', 'beijing', 'nanjing'] },
  { language: 'ja', names: ['shanghai', 'nanjing', 'beijing'] },
])('sorts connection names in $language while retaining the model search, details and current choice', async ({ language, names }) => {
  const model = 'shared-model'
  const make = (id: string, name: string, enabled = true) => provider(id, { name, enabled, models: [model], manualModels: [model], modelAliases: [], modelConfigs: [] })
  const current = make('current', 'Current connection')
  const byName = { beijing: make('all', '北京'), nanjing: make('connection:nanjing', '南京'), shanghai: make('connection:shanghai', '上海') }
  const disabled = make('disabled', 'Disabled connection', false)
  const connections = [byName.shanghai, disabled, byName.nanjing, current, byName.beijing]
  const chat = conversation({ providerId: current.id, model })
  const onSwitchModel = jest.fn(), onClose = jest.fn()
  useSettingsStore.setState(state => ({ providers: connections, settings: { ...state.settings,
    modelFavorites: [{ providerId: byName.shanghai.id, modelId: model }] } }))
  const before = JSON.stringify({ chat, providers: connections, settings: useSettingsStore.getState().settings })
  const tree = () => <ChatOptionsPanel conversation={chat} provider={current} switchableProviders={connections}
    colors={getColors('light', 'minimal')} maxHeight={780} placement="sheet" scope="essential"
    onSwitchModel={onSwitchModel} onClose={onClose} />
  mockI18n.language = 'zh-CN'
  const view = await render(tree())
  try {
    const search = view.getByLabelText('chat.searchProviderOrModel')
    await fireEvent.changeText(search, 'shared')
    await fireEvent.press(view.getByTestId('chat-model-details-toggle'))
    await fireEvent.press(view.getByTestId('chat-model-connections-toggle'))
    const currentRow = view.getByTestId(optionId(current.id, model))
    const selectedFavorite = view.getByTestId(favoriteId(byName.shanghai.id, model))
    const reads = mockListModels.mock.calls.length
    const assertOrder = (ordered: AIProvider[]) => {
      const ids = ordered.map(item => item.id)
      expect(view.getAllByTestId(/^chat-model-option-/).map(row => row.props.testID)).toEqual(ids.map(id => optionId(id, model)))
      expect(view.getAllByTestId(/^chat-model-provider-/).map(row => row.props.testID)).toEqual(['chat-model-provider-all', ...ids.map(id => `chat-model-provider-${id}`)])
      expect(view.getByLabelText('chat.searchProviderOrModel')).toBe(search)
      expect(search).toHaveProp('value', 'shared')
      expect(view.getByTestId(optionId(current.id, model))).toBe(currentRow)
      expect(currentRow.props.accessibilityState.selected).toBe(true)
      expect(view.getByTestId(favoriteId(byName.shanghai.id, model))).toBe(selectedFavorite)
      expect(selectedFavorite.props.accessibilityState.selected).toBe(true)
      expect(view.getByTestId('chat-model-connections-toggle').props.accessibilityState.expanded).toBe(true)
      expect(view.getByTestId(detailsId(current.id, model))).toBeTruthy()
      expect(view.getAllByTestId(/^chat-model-option-/).filter(row => row.props.accessibilityState.selected)).toEqual([currentRow])
    }
    assertOrder([current, byName.beijing, byName.nanjing, byName.shanghai, disabled])
    mockI18n.language = language
    await view.rerender(tree())
    assertOrder([current, ...names.map(name => byName[name as keyof typeof byName]), disabled])
    mockI18n.language = 'zh-CN'
    await view.rerender(tree())
    assertOrder([current, byName.beijing, byName.nanjing, byName.shanghai, disabled])
    expect(mockListModels).toHaveBeenCalledTimes(reads)
    expect(JSON.stringify({ chat, providers: connections, settings: useSettingsStore.getState().settings })).toBe(before)
    expect(saveSettings).not.toHaveBeenCalled()
    expect(mockUpdateConversation).not.toHaveBeenCalled()
    expect(mockRefresh).not.toHaveBeenCalled()
    expect(mockRetest).not.toHaveBeenCalled()
    await fireEvent.press(view.getByTestId(optionId(byName.beijing.id, model)))
    expect(onSwitchModel).toHaveBeenCalledTimes(1)
    expect(onSwitchModel).toHaveBeenCalledWith(byName.beijing, model)
    expect(onClose).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('updates evidence dates when the app language changes without rereading model status', async () => {
  const connections = [a, b]
  const observedAt = 0
  const updatedAt = Date.UTC(2026, 10, 12, 7, 8, 9)
  mockListModels.mockImplementation(async input => [{
    ...evidence(input.providerId === a.id ? a : b, input.modelId),
    updatedAt,
    ...(input.providerId === a.id ? { evidence: {
      schema: 'islemind.model-availability-evidence.v1' as const, source: 'generation' as const, observedAt,
      evidence: { kind: 'operational' as const, reason: 'server_error' as const },
    } } : {}),
  }])
  const { view, chat } = await panel({ providers: connections })
  await fireEvent.press(view.getByTestId('chat-model-details-toggle'))
  const details = (id: string) => within(view.getByTestId(detailsId(id)))
  await waitFor(() => expect(details(a.id)
    .getByText(new RegExp(new Date(observedAt).toLocaleString('en').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeTruthy())
  const reads = mockListModels.mock.calls.length
  for (const language of ['ja', 'zh-CN', 'en']) {
    mockI18n.language = language
    mockI18n.resolvedLanguage = language
    await view.rerender(<ChatOptionsPanel conversation={chat} provider={a} switchableProviders={connections}
      colors={getColors('light', mockThemeId)} maxHeight={780} placement="sheet" scope="essential"
      onSwitchModel={jest.fn()} onClose={jest.fn()} />)
    for (const [connection, date] of [[a, observedAt], [b, updatedAt]] as const) {
      const expected = new Date(date).toLocaleString(language)
      expect(details(connection.id)
        .getByText(new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeTruthy()
    }
  }
  expect(mockListModels).toHaveBeenCalledTimes(reads)
})

it('ignores late evidence from an obsolete search instead of applying it to the new page', async () => {
  const oldRead = deferred<readonly ProviderModelCurrent[]>()
  mockListModels.mockImplementation(async (input) => input.providerId === a.id ? oldRead.promise : [evidence(b, input.modelId)])
  const { view } = await panel()
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), 'connection-b')
  await fireEvent.press(view.getByTestId('chat-model-details-toggle'))
  await waitFor(() => expect(within(view.getByTestId(detailsId(b.id))).getByText(/modelStatus\.available/)).toBeTruthy())
  await act(async () => { oldRead.resolve([evidence(a, 'upstream-shared', 'retired')]); await oldRead.promise })
  expect(view.queryByTestId(optionId(a.id))).toBeNull()
  expect(view.getByTestId(optionId(b.id)).props.accessibilityState.disabled).toBe(false)
  expect(within(view.getByTestId(detailsId(b.id))).queryByText(/modelStatus\.retired/)).toBeNull()
})

it('removes only the chosen favorite and leaves the empty favorites scope usable', async () => {
  useSettingsStore.setState((state) => ({ settings: { ...state.settings, modelFavorites: [{ providerId: b.id, modelId: 'routing-alias' }] } }))
  const { view } = await panel()
  await fireEvent.press(view.getByTestId('chat-model-scope-favorites'))
  expect(view.queryByTestId(optionId(a.id))).toBeNull()
  expect(view.queryByTestId(optionId(b.id, 'upstream-shared'))).toBeNull()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await flushPersistedSettings()
  expect(view.getByText('chat.noFavoriteModels')).toBeTruthy()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([])
  await fireEvent.press(view.getByTestId('chat-model-scope-all'))
  expect(view.getByTestId(optionId(b.id))).toBeTruthy()
})

it('surfaces a favorite write failure, retries it, and never selects the model as a side effect', async () => {
  saveSettings.mockRejectedValueOnce(new Error('fixture save failed'))
  const { view, onSwitchModel } = await panel()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await waitFor(() => expect(view.getByTestId('chat-model-favorite-save-error')).toBeTruthy())
  expect(view.getByTestId(favoriteId(b.id)).props.accessibilityState.selected).toBe(true)
  await fireEvent.press(view.getByLabelText('chat.retryModelFavoriteSave'))
  await waitFor(() => expect(view.queryByTestId('chat-model-favorite-save-error')).toBeNull())
  expect(saveSettings).toHaveBeenCalledTimes(2)
  expect(saveSettings.mock.calls[1][0].modelFavorites).toEqual([{ providerId: b.id, modelId: 'routing-alias' }])
  expect(onSwitchModel).not.toHaveBeenCalled()
})

it('reports a full favorite collection without silently evicting another model', async () => {
  const full = Array.from({ length: SETTINGS_MODEL_FAVORITE_LIMIT }, (_, index) => ({ providerId: 'saved', modelId: `model-${index}` }))
  useSettingsStore.setState((state) => ({ settings: { ...state.settings, modelFavorites: full } }))
  const { view } = await panel()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await waitFor(() => expect(view.getByText('chat.modelFavoriteLimit')).toBeTruthy())
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual(full)
  expect(view.queryByLabelText('chat.retryModelFavoriteSave')).toBeNull()
  expect(saveSettings).not.toHaveBeenCalled()
})

it('recovers capacity from unlisted favorites without switching models or looking up their status', async () => {
  const full = Array.from({ length: SETTINGS_MODEL_FAVORITE_LIMIT }, (_, index) => ({ providerId: a.id, modelId: `old-${index}` }))
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelFavorites: full } }))
  const { view, onSwitchModel } = await panel()
  expect(view.queryByTestId(favoriteId(a.id, 'old-0'))).toBeNull()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  expect(view.getByText('chat.modelFavoriteLimit')).toBeTruthy()
  mockListModels.mockClear()
  await fireEvent.press(view.getByTestId('chat-model-scope-favorites'))
  expect(view.queryByText('chat.noFavoriteModels')).toBeNull()
  expect(view.getByText('modelStatus.notAdvertised')).toBeTruthy()
  expect(view.getAllByLabelText('chat.removeModelFavorite')).toHaveLength(24)
  expect(view.getByTestId(favoriteId(a.id, 'old-0'))).toBeSelected()
  expect(view.queryByTestId(optionId(a.id, 'old-0'))).toBeNull()
  expect(view.queryByTestId('chat-model-details-toggle')).toBeNull()
  await fireEvent.press(view.getByLabelText('providerSettings.nextModelPage'))
  expect(view.getByTestId(favoriteId(a.id, 'old-24'))).toBeTruthy()
  const last = full[full.length - 1]
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), `GATEWAY connection-a ${last.modelId}`)
  expect(view.getAllByLabelText('chat.removeModelFavorite')).toHaveLength(1)
  expect(view.queryByLabelText('providerSettings.nextModelPage')).toBeNull()
  expect(saveSettings).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId(favoriteId(a.id, last.modelId)))
  await flushPersistedSettings()
  expect(saveSettings.mock.calls[0][0].modelFavorites).toEqual(full.slice(0, -1))
  expect(mockListModels).not.toHaveBeenCalled()
  await fireEvent.press(view.getByLabelText('chat.clearModelSearch'))
  await fireEvent.press(view.getByTestId('chat-model-scope-all'))
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await flushPersistedSettings()
  expect(saveSettings.mock.calls[1][0].modelFavorites).toEqual([...full.slice(0, -1), { providerId: b.id, modelId: 'routing-alias' }])
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(mockRefresh).not.toHaveBeenCalled()
  expect(mockRetest).not.toHaveBeenCalled()
})

it('shares a page between listed and unlisted favorites and removes only the missing connection match', async () => {
  const listed = { providerId: a.id, modelId: 'routing-alias' }
  const missing = { providerId: 'absent', modelId: listed.modelId }
  const others = Array.from({ length: 23 }, (_, i) => ({ providerId: b.id, modelId: `former-${i}` }))
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelFavorites: [...others, missing, listed],
    modelDisplayAliases: [{ ...missing, displayName: 'My archived model' }] } }))
  const { view, onSwitchModel } = await panel()
  await fireEvent.press(view.getByTestId('chat-model-scope-favorites'))
  expect(view.getByTestId(optionId(a.id))).toBeEnabled()
  expect(view.getAllByLabelText('chat.removeModelFavorite')).toHaveLength(24)
  expect(view.queryByTestId(favoriteId(missing.providerId))).toBeNull()
  await fireEvent.press(view.getByLabelText('providerSettings.nextModelPage'))
  expect(view.getByText(/My archived model/)).toBeTruthy()
  expect(view.queryByTestId(optionId(missing.providerId))).toBeNull()
  await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), 'archived ROUTING')
  expect(view.queryByTestId(favoriteId(a.id))).toBeNull()
  await fireEvent.press(view.getByTestId(favoriteId(missing.providerId)))
  await flushPersistedSettings()
  expect(saveSettings.mock.calls[0][0].modelFavorites).toEqual([...others, listed])
  await fireEvent.press(view.getByLabelText('chat.clearModelSearch'))
  expect(view.queryByLabelText('providerSettings.nextModelPage')).toBeNull()
  expect(view.getByTestId(favoriteId(a.id))).toBeSelected()
  expect(onSwitchModel).not.toHaveBeenCalled()
})

it('retries removing unlisted favorites after restore without any configured connections', async () => {
  useSettingsStore.setState(state => ({ settings: { ...state.settings, modelFavorites: [{ providerId: 'absent', modelId: 'portable' }] } }))
  saveSettings.mockRejectedValueOnce(new Error('fixture save failed'))
  const { view, onSwitchModel } = await panel({ providers: [] })
  await fireEvent.press(view.getByTestId('chat-model-scope-favorites'))
  expect(view.getByText('portable')).toBeTruthy()
  expect(view.queryByText('chat.noProviderConnected')).toBeNull()
  await fireEvent.press(view.getByTestId(favoriteId('absent', 'portable')))
  await waitFor(() => expect(view.getByText('chat.modelFavoriteSaveFailed')).toBeTruthy())
  expect(view.queryByText('chat.modelFavoriteConnectionRemoved')).toBeNull()
  await fireEvent.press(view.getByLabelText('chat.retryModelFavoriteSave'))
  await waitFor(() => expect(view.queryByTestId('chat-model-favorite-save-error')).toBeNull())
  expect(saveSettings.mock.calls[1][0].modelFavorites).toEqual([])
  expect(view.getByText('chat.noFavoriteModels')).toBeTruthy()
  await fireEvent.press(view.getByTestId('chat-model-scope-all'))
  expect(view.getByText('chat.noProviderConnected')).toBeTruthy()
  expect(onSwitchModel).not.toHaveBeenCalled()
  expect(mockListModels).not.toHaveBeenCalled()
})

it('does not recreate a deleted connection favorite through a delayed save retry', async () => {
  saveSettings.mockRejectedValueOnce(new Error('fixture save failed'))
  const { view } = await panel()
  await fireEvent.press(view.getByTestId(favoriteId(b.id)))
  await waitFor(() => expect(view.getByLabelText('chat.retryModelFavoriteSave')).toBeTruthy())
  await act(async () => {
    useSettingsStore.setState((state) => ({
      providers: state.providers.filter((item) => item.id !== b.id),
      settings: { ...state.settings, modelFavorites: [] },
    }))
  })
  await fireEvent.press(view.getByLabelText('chat.retryModelFavoriteSave'))
  await waitFor(() => expect(view.getByText('chat.modelFavoriteConnectionRemoved')).toBeTruthy())
  expect(view.queryByLabelText('chat.retryModelFavoriteSave')).toBeNull()
  expect(useSettingsStore.getState().settings.modelFavorites).toEqual([])
  expect(saveSettings).toHaveBeenCalledTimes(1)
})

describe('model display name persistence', () => {
  it('retains the draft and reports an unsupported selectable model identity without a storage retry', async () => {
    const model = 'gateway/' + 'x'.repeat(200)
    const connection = provider(a.id, { models: [model], manualModels: [model], modelAliases: [], modelConfigs: [] })
    const { view, onSwitchModel } = await panel({ scope: 'full', providers: [connection], chat: conversation({ model }) })
    expect(view.getByTestId(optionId(a.id, model))).toBeTruthy()
    await openOptions(view)
    const before = useSettingsStore.getState().settings
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Local long-model name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameIdentityUnsupported')).toBeTruthy())
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Local long-model name')
    expect(view.queryByLabelText('chat.retryModelDisplayNameSave')).toBeNull()
    expect(useSettingsStore.getState().settings).toBe(before)
    expect(saveSettings).not.toHaveBeenCalled()
    expect(onSwitchModel).not.toHaveBeenCalled()
    expect(mockUpdateConversation).not.toHaveBeenCalled()
  })

  it.each(['edit', 'reset'] as const)('retains a failed %s and retries the intended display name without switching models', async action => {
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [
      { providerId: a.id, modelId: 'routing-alias', displayName: 'Original name' },
    ] } }))
    saveSettings.mockRejectedValueOnce(new Error('fixture display name save failed'))
    const { view, onSwitchModel } = await panel({ scope: 'full' })
    await openOptions(view)
    if (action === 'edit') {
      await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'New name')
      await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    } else await fireEvent.press(view.getByLabelText('chat.resetModelDisplayName'))
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameSaveFailed')).toBeTruthy())
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe(action === 'edit' ? 'New name' : '')
    await fireEvent.press(view.getByLabelText('chat.retryModelDisplayNameSave'))
    await waitFor(() => expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull())
    expect(saveSettings).toHaveBeenCalledTimes(2)
    expect(saveSettings.mock.calls[1][0].modelDisplayAliases).toEqual(action === 'edit'
      ? [{ providerId: a.id, modelId: 'routing-alias', displayName: 'New name' }] : undefined)
    expect(onSwitchModel).not.toHaveBeenCalled()
    expect(mockUpdateConversation).not.toHaveBeenCalled()
  })

  it('reports a full display name collection while retaining the new draft and existing aliases', async () => {
    const full = Array.from({ length: SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT }, (_, index) => ({
      providerId: 'saved', modelId: `model-${index}`, displayName: `Name ${index}`,
    }))
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: full } }))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'New name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameLimit')).toBeTruthy())
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('New name')
    expect(view.queryByLabelText('chat.retryModelDisplayNameSave')).toBeNull()
    expect(useSettingsStore.getState().settings.modelDisplayAliases).toEqual(full)
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('saves the retained draft after freeing display name capacity from a removed connection', async () => {
    const full = Array.from({ length: SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT }, (_, index) => ({
      providerId: 'saved', modelId: `model-${index}`, displayName: `Name ${index}`,
    }))
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: full } }))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Retained name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameLimit')).toBeTruthy())
    expect(saveSettings).not.toHaveBeenCalled()
    await fireEvent.press(view.getByLabelText('chat.manageModelDisplayNames'))
    expect(view.queryByText('Name 127')).toBeNull()
    await fireEvent.changeText(view.getByLabelText('chat.searchProviderOrModel'), 'SAVED name model-0')
    expect(view.getByText('Name 0')).toBeTruthy()
    expect(view.queryByText('Name 1')).toBeNull()
    await fireEvent.press(view.getByLabelText(/chat.resetModelDisplayName.*Name 0/))
    expect(saveSettings).not.toHaveBeenCalled()
    await fireEvent.press(view.getByLabelText('chat.confirmModelDisplayNameReset'))
    await waitFor(() => expect(view.queryByText('chat.modelDisplayNameLimit')).toBeNull())
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Retained name')
    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(saveSettings.mock.calls[0][0].modelDisplayAliases).toEqual(full.slice(1))
    await fireEvent.press(view.getByLabelText('chat.saveModelDisplayName'))
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(2))
    expect(saveSettings.mock.calls[1][0].modelDisplayAliases).toEqual([
      ...full.slice(1), { providerId: a.id, modelId: 'routing-alias', displayName: 'Retained name' },
    ])
    expect(view.queryByLabelText('chat.saveModelDisplayName')).toBeNull()
  })

  it('excludes the current editor and cancels a saved display name reset before confirming another connection', async () => {
    const aliases = [a, b].map(({ id }) => ({ providerId: id, modelId: 'routing-alias', displayName: 'Shared' }))
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: aliases } }))
    const { view, onSwitchModel } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.press(view.getByLabelText('chat.manageModelDisplayNames'))
    const reset = /chat.resetModelDisplayName.*Shared.*connection-b.example.invalid.*routing-alias/
    expect(view.getAllByLabelText(/chat.resetModelDisplayName.*Shared/)).toHaveLength(1)
    await fireEvent.press(view.getByLabelText(reset))
    await fireEvent.press(view.getByLabelText('common.cancel'))
    expect(saveSettings).not.toHaveBeenCalled()
    await fireEvent.press(view.getByLabelText(reset))
    await fireEvent.press(view.getByLabelText('chat.confirmModelDisplayNameReset'))
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    expect(saveSettings.mock.calls[0][0].modelDisplayAliases).toEqual([aliases[0]])
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Shared')
    expect(view.queryByLabelText('chat.manageModelDisplayNames')).toBeNull()
    expect(onSwitchModel).not.toHaveBeenCalled()
    expect(mockUpdateConversation).not.toHaveBeenCalled()
  })

  it('dismisses a reset confirmation when the same conversation switches to that model', async () => {
    const alias = { providerId: a.id, modelId: 'upstream-shared', displayName: 'Other model' }
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [alias] } }))
    const { view, chat, onSwitchModel } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.press(view.getByLabelText('chat.manageModelDisplayNames'))
    await fireEvent.press(view.getByLabelText(/chat.resetModelDisplayName.*Other model/))
    expect(view.getByLabelText('chat.confirmModelDisplayNameReset')).toBeTruthy()
    await view.rerender(<ChatOptionsPanel conversation={{ ...chat, model: alias.modelId }}
      provider={a} switchableProviders={[a, b]} colors={getColors('light', mockThemeId)} maxHeight={780}
      placement="sheet" scope="full" onSwitchModel={onSwitchModel} onClose={jest.fn()} />)
    expect(view.queryByLabelText('chat.confirmModelDisplayNameReset')).toBeNull()
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe(alias.displayName)
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it.each(['retry', 'replace'] as const)('keeps the failed last saved display name reset actionable: %s', async action => {
    const alias = { providerId: 'removed', modelId: 'lost', displayName: 'Former name' }
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [alias] } }))
    saveSettings.mockRejectedValueOnce(new Error('fixture write failed'))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.press(view.getByLabelText('chat.manageModelDisplayNames'))
    await fireEvent.press(view.getByLabelText(/chat.resetModelDisplayName.*Former name/))
    await fireEvent.press(view.getByLabelText('chat.confirmModelDisplayNameReset'))
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameSaveFailed')).toBeTruthy())
    expect(useSettingsStore.getState().settings.modelDisplayAliases).toBeUndefined()
    expect(view.queryByLabelText('common.cancel')).toBeNull()
    await fireEvent.press(view.getByLabelText('chat.manageModelDisplayNames'))
    expect(view.queryByLabelText('common.retry')).toBeNull()
    await fireEvent.press(view.getByLabelText('chat.manageModelDisplayNames'))
    const replacement = [{ ...alias, displayName: 'Replaced' }]
    if (action === 'replace') await act(async () => { await useSettingsStore.getState().updateSettings({ modelDisplayAliases: replacement }) })
    await fireEvent.press(view.getByLabelText('common.retry'))
    await waitFor(() => expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull())
    expect(saveSettings).toHaveBeenCalledTimes(2)
    if (action === 'replace') {
      expect(view.getByText('chat.modelDisplayNameResetConflict')).toBeTruthy()
      expect(view.getByText('Replaced')).toBeTruthy()
      expect(useSettingsStore.getState().settings.modelDisplayAliases).toEqual(replacement)
    } else {
      expect(saveSettings.mock.calls[1][0].modelDisplayAliases).toBeUndefined()
      expect(view.queryByLabelText('chat.manageModelDisplayNames')).toBeNull()
    }
  })

  it('persists a submitted draft once when submit and blur overlap', async () => {
    const write = deferred<void>()
    saveSettings.mockReturnValueOnce(write.promise)
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), '  New name  ')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'submitEditing')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    await act(async () => { write.resolve(); await flushPersistedSettings() })
    await waitFor(() => expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('New name'))
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    expect(saveSettings).toHaveBeenCalledTimes(1)
  })

  it.each(['submitEditing', 'blur'])('keeps a settled %s failure until an explicit retry', async event => {
    saveSettings.mockRejectedValueOnce(new Error('fixture display name save failed'))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Retained name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), event)
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameSaveFailed')).toBeTruthy())
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(view.getByText('chat.modelDisplayNameSaveFailed')).toBeTruthy()
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Retained name')
    await fireEvent.press(view.getByLabelText('chat.retryModelDisplayNameSave'))
    await waitFor(() => expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull())
    expect(saveSettings).toHaveBeenCalledTimes(2)
  })

  it.each(['edit', 'reset'])('saves a new %s after a settled submit failure', async action => {
    saveSettings.mockRejectedValueOnce(new Error('fixture display name save failed'))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Failed name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'submitEditing')
    await waitFor(() => expect(view.getByText('chat.modelDisplayNameSaveFailed')).toBeTruthy())
    if (action === 'edit') {
      await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Revised name')
      await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    } else await fireEvent.press(view.getByLabelText('chat.resetModelDisplayName'))
    await waitFor(() => expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull())
    expect(saveSettings).toHaveBeenCalledTimes(2)
    expect(saveSettings.mock.calls[1][0].modelDisplayAliases).toEqual(action === 'edit'
      ? [{ providerId: a.id, modelId: 'routing-alias', displayName: 'Revised name' }] : undefined)
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe(action === 'edit' ? 'Revised name' : '')
  })

  it.each(['success', 'failure'] as const)('retains newer typing after a delayed save %s', async result => {
    const write = deferred<void>()
    saveSettings.mockReturnValueOnce(write.promise)
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'First name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Newer draft')
    await act(async () => {
      if (result === 'success') write.resolve()
      else write.reject(new Error('fixture delayed save failed'))
      await flushPersistedSettings().catch(() => undefined)
    })
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Newer draft')
    expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull()
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await flushPersistedSettings()
    expect(saveSettings).toHaveBeenCalledTimes(2)
    expect(saveSettings.mock.calls[1][0].modelDisplayAliases).toEqual([
      { providerId: a.id, modelId: 'routing-alias', displayName: 'Newer draft' },
    ])
  })

  it('honors a reset pressed while the preceding blur save is still pending', async () => {
    const write = deferred<void>()
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [
      { providerId: a.id, modelId: 'routing-alias', displayName: 'Original name' },
    ] } }))
    saveSettings.mockReturnValueOnce(write.promise)
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Blur name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    await fireEvent.press(view.getByLabelText('chat.resetModelDisplayName'))
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('')
    expect(useSettingsStore.getState().settings.modelDisplayAliases).toBeUndefined()
    await act(async () => { write.resolve(); await flushPersistedSettings() })
    expect(saveSettings).toHaveBeenCalledTimes(2)
    expect(saveSettings.mock.calls[1][0].modelDisplayAliases).toBeUndefined()
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('')
    expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull()
  })

  it.each(['model', 'conversation'] as const)('isolates a delayed failure after switching the %s', async target => {
    const write = deferred<void>()
    saveSettings.mockReturnValueOnce(write.promise)
    const { view, chat, onSwitchModel } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Pending name')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    await view.rerender(<ChatOptionsPanel conversation={{ ...chat, ...(target === 'model' ? { model: 'upstream-shared' } : { id: 'other-chat' }) }}
      provider={a} switchableProviders={[a, b]} colors={getColors('light', mockThemeId)} maxHeight={780}
      placement="sheet" scope="full" onSwitchModel={onSwitchModel} onClose={jest.fn()} />)
    if (target === 'conversation') await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Other target draft')
    await act(async () => {
      write.reject(new Error('fixture old target save failed'))
      await flushPersistedSettings().catch(() => undefined)
    })
    expect(view.queryByText('chat.modelDisplayNameSaveFailed')).toBeNull()
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Other target draft')
    expect(onSwitchModel).not.toHaveBeenCalled()
  })

  it('merges a draft with aliases added after the input last rendered', async () => {
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'My draft')
    const input = view.getByLabelText('chat.modelDisplayName')
    const otherAlias = { providerId: b.id, modelId: 'routing-alias', displayName: 'Other name' }
    await act(async () => {
      useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [otherAlias] } }))
      input.props.onBlur()
      await flushPersistedSettings()
    })
    expect(saveSettings.mock.calls[0][0].modelDisplayAliases).toEqual([
      otherAlias, { providerId: a.id, modelId: 'routing-alias', displayName: 'My draft' },
    ])
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('My draft')
  })

  it.each(['success', 'failure'] as const)('retains the local draft when a delayed save %s follows another edit to the same model', async result => {
    const write = deferred<void>()
    let persisted = useSettingsStore.getState().settings
    saveSettings.mockImplementation(async settings => { persisted = JSON.parse(JSON.stringify(settings)) })
    saveSettings.mockImplementationOnce(async settings => { await write.promise; persisted = JSON.parse(JSON.stringify(settings)) })
    try {
      const { view } = await panel({ scope: 'full' })
      await openOptions(view)
      await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Local draft')
      await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
      await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
      const replacement = [{ providerId: a.id, modelId: 'routing-alias', displayName: 'Newer saved name' }]
      await act(() => { void useSettingsStore.getState().updateSettings({ modelDisplayAliases: replacement, fontSize: 27 }) })
      await act(async () => {
        if (result === 'success') write.resolve()
        else write.reject(new Error('fixture delayed write failed'))
        await flushPersistedSettings()
      })
      expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Local draft')
      expect(view.getByText('chat.modelDisplayNameConflict')).toBeTruthy()
      expect(view.queryByLabelText('chat.retryModelDisplayNameSave')).toBeNull()
      expect(persisted).toMatchObject({ modelDisplayAliases: replacement, fontSize: 27 })
      expect(useSettingsStore.getState().settings).toMatchObject({ modelDisplayAliases: replacement, fontSize: 27 })
      await fireEvent.press(view.getByLabelText('chat.reloadModelDisplayName'))
      expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Newer saved name')
      expect(view.queryByText('chat.modelDisplayNameConflict')).toBeNull()
      expect(saveSettings).toHaveBeenCalledTimes(2)
      await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Revised name')
      await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
      await flushPersistedSettings()
      expect(persisted).toMatchObject({
        modelDisplayAliases: [{ providerId: a.id, modelId: 'routing-alias', displayName: 'Revised name' }], fontSize: 27,
      })
    } finally { write.resolve() }
  })

  it.each(['edit', 'reset'] as const)('rejects a failed %s retry after the same display name was replaced', async action => {
    useSettingsStore.setState(state => ({ settings: { ...state.settings, modelDisplayAliases: [
      { providerId: a.id, modelId: 'routing-alias', displayName: 'Original name' },
    ] } }))
    saveSettings.mockRejectedValueOnce(new Error('fixture display name write failed'))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    if (action === 'edit') {
      await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Local draft')
      await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    } else await fireEvent.press(view.getByLabelText('chat.resetModelDisplayName'))
    await waitFor(() => expect(view.getByLabelText('chat.retryModelDisplayNameSave')).toBeTruthy())
    const replacement = [{ providerId: a.id, modelId: 'routing-alias', displayName: 'Newer saved name' }]
    await act(async () => { await useSettingsStore.getState().updateSettings({ modelDisplayAliases: replacement }) })
    await fireEvent.press(view.getByLabelText('chat.retryModelDisplayNameSave'))
    expect(view.getByText('chat.modelDisplayNameConflict')).toBeTruthy()
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe(action === 'edit' ? 'Local draft' : '')
    expect(useSettingsStore.getState().settings.modelDisplayAliases).toEqual(replacement)
    expect(saveSettings).toHaveBeenCalledTimes(2)
  })

  it('rejects a stale retry after the model connection has been removed from the live registry', async () => {
    saveSettings.mockRejectedValueOnce(new Error('fixture display name write failed'))
    const { view } = await panel({ scope: 'full' })
    await openOptions(view)
    await fireEvent.changeText(view.getByLabelText('chat.modelDisplayName'), 'Local draft')
    await fireEvent(view.getByLabelText('chat.modelDisplayName'), 'blur')
    await waitFor(() => expect(view.getByLabelText('chat.retryModelDisplayNameSave')).toBeTruthy())
    await act(() => { useSettingsStore.setState({ providers: [b] }) })
    const before = useSettingsStore.getState().settings
    await fireEvent.press(view.getByLabelText('chat.retryModelDisplayNameSave'))
    expect(view.getByText('chat.modelDisplayNameConnectionRemoved')).toBeTruthy()
    expect(view.getByLabelText('chat.modelDisplayName').props.value).toBe('Local draft')
    expect(view.queryByLabelText('chat.retryModelDisplayNameSave')).toBeNull()
    expect(useSettingsStore.getState().settings).toEqual(before)
    expect(saveSettings).toHaveBeenCalledTimes(1)
  })
})

function reasoningProvider(): AIProvider {
  return provider('declared-reasoning', {
    modelAliases: [], models: ['declared-model', 'plain-model'], manualModels: [],
    capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, reasoningEffort: true },
    modelConfigs: [{ ...getModelConfig('declared-model', 'openai-compatible'),
      source: 'remote', reasoningMode: 'openai-effort', reasoningEfforts: ['high'] }],
  })
}

it.each(['manual', 'sendable'])('allows %s reasoning metadata to edit the unsent setup draft', async status => {
  mockGetConversationReasoningEffortOptions.mockImplementation(getReasoningEffortOptions)
  mockGetProviderParameterEntry.mockImplementation((_provider, _model, capability) => capability === 'reasoning' ? { status } : undefined)
  const connection = reasoningProvider(), onDraftChange = jest.fn()
  const { view } = await panel({
    providers: [connection], chat: conversation({ providerId: connection.id, model: 'declared-model', reasoningEffort: undefined }), onDraftChange,
  })
  await openOptions(view)
  const section = within(view.getByTestId('chat-ai-reasoning-section'))
  await fireEvent.press(section.getByText('chat.reasoningEffort.high'))
  expect(onDraftChange).toHaveBeenLastCalledWith({ reasoningEffort: 'high' })
  await fireEvent.press(section.getByText('chat.reasoningEffort.default'))
  expect(onDraftChange).toHaveBeenLastCalledWith({ reasoningEffort: undefined })
  expect(mockUpdateConversation).not.toHaveBeenCalled()
  expect(saveSettings).not.toHaveBeenCalled()
})

it.each(['blocked', 'unknown'])('keeps %s reasoning capability unavailable in the sheet', async status => {
  mockGetConversationReasoningEffortOptions.mockImplementation(getReasoningEffortOptions)
  mockGetProviderParameterEntry.mockImplementation((_provider, _model, capability) => capability === 'reasoning' ? { status } : undefined)
  const connection = reasoningProvider()
  const { view } = await panel({ providers: [connection], chat: conversation({ providerId: connection.id, model: 'declared-model' }) })
  await openOptions(view)
  expect(view.queryByTestId('chat-ai-reasoning-section')).toBeNull()
})

it('does not expose manual reasoning controls without model-specific effort options', async () => {
  mockGetConversationReasoningEffortOptions.mockImplementation(getReasoningEffortOptions)
  mockGetProviderParameterEntry.mockImplementation((_provider, _model, capability) => capability === 'reasoning' ? { status: 'manual' } : undefined)
  const connection = reasoningProvider()
  const { view } = await panel({ providers: [connection], chat: conversation({ providerId: connection.id, model: 'plain-model' }) })
  await openOptions(view)
  expect(view.queryByTestId('chat-ai-reasoning-section')).toBeNull()
})

describe('Android parameter keyboard visibility', () => {
  const listeners = new Map<string, Set<(event: KeyboardEvent) => void>>()
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  let focused: ReturnType<typeof TextInput.State.currentlyFocusedInput> | null = null
  const keyboardEvent: KeyboardEvent = {
    duration: 0, easing: 'keyboard',
    endCoordinates: { screenX: 0, screenY: 550, width: 390, height: 300 },
  }
  const layout = (height: number) => ({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height } } })
  const scroll = (y: number) => ({ nativeEvent: { contentOffset: { x: 0, y } } })
  async function flushFrame() {
    await act(() => {
      const pending = [...frames.values()]
      frames.clear()
      for (const callback of pending) callback(0)
    })
  }
  async function emit(name: string) {
    await act(() => { for (const callback of listeners.get(name) ?? []) callback(keyboardEvent) })
    await flushFrame()
  }
  beforeEach(() => {
    listeners.clear(); frames.clear(); frameId = 0; focused = null; mockKeyboardViewport = undefined
    jest.replaceProperty(Platform, 'OS', 'android')
    jest.spyOn(Keyboard, 'metrics').mockReturnValue(undefined)
    jest.spyOn(Keyboard, 'addListener').mockImplementation((name, callback) => {
      const callbacks = listeners.get(name) ?? new Set()
      callbacks.add(callback); listeners.set(name, callbacks)
      return { remove: () => { callbacks.delete(callback) } } as ReturnType<typeof Keyboard.addListener>
    })
    jest.spyOn(TextInput.State, 'currentlyFocusedInput').mockImplementation(() => focused!)
    jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
      frames.set(++frameId, callback)
      return frameId
    })
    jest.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => { if (typeof id === 'number') frames.delete(id) })
  })
  afterEach(() => { jest.restoreAllMocks() })

  async function keyboardPanel() {
    mockGetProviderParameterEntry.mockReturnValue({ status: 'sendable' })
    mockResolveRequestParameters.mockReturnValue({ temperatureSupported: true, maxTokensSupported: true, topPSupported: true, topKSupported: false })
    const screen = await render(<ChatOptionsPanel
      conversation={conversation({ temperature: 0.3, topP: 1, maxTokens: 2048, generationParameterOverrides: {} })}
      provider={a} switchableProviders={[a, b]} colors={getColors('light', 'minimal')}
      maxHeight={780} placement="sheet" embedded onSwitchModel={jest.fn()} onClose={jest.fn()}
    />)
    await openOptions(screen)
    const scrollViews = screen.container.queryAll(node => node.props.keyboardShouldPersistTaps === 'handled')
    expect(scrollViews).toHaveLength(1)
    const sheetScroll = scrollViews[0]
    let offset = 120, inputTop = 700
    const input = {
      measureInWindow: jest.fn((callback: (x: number, y: number, width: number, height: number) => void) => callback(0, inputTop, 340, 46)),
      focus: jest.fn(), setSelection: jest.fn(), setNativeProps: jest.fn(),
    }
    focused = input as unknown as NonNullable<typeof focused>
    const scrollTo = jest.fn(({ y }: { y: number }) => {
      inputTop -= y - offset
      offset = y
      sheetScroll.props.onScroll?.(scroll(y))
    })
    if (mockKeyboardViewport) {
      mockKeyboardViewport.frameRef.current = {
        measureInWindow: (callback: (x: number, y: number, width: number, height: number) => void) => callback(0, 110, 390, 740),
      } as unknown as View
      mockKeyboardViewport.scrollRef.current = { scrollTo } as unknown as ScrollView
    }
    const temperature = screen.getByLabelText('chat.temperature')
    await fireEvent.changeText(temperature, '0.8')
    await act(() => {
      sheetScroll.props.onScroll?.(scroll(offset))
      sheetScroll.props.onLayout?.(layout(740))
    })
    await fireEvent(temperature, 'focus')
    // Native focus bubbles to the scroll viewport; fireEvent invokes only the nearest handler.
    await act(() => sheetScroll.props.onFocus?.({ nativeEvent: { target: 1 } }))
    await flushFrame()
    return { screen, sheetScroll, temperature, scrollTo, input }
  }

  it('reveals a numeric draft after resize and keeps it uncommitted until blur', async () => {
    const f = await keyboardPanel()
    await emit('keyboardDidShow')
    expect(StyleSheet.flatten(f.sheetScroll.props.style)?.marginBottom ?? 0).toBe(300)
    expect(f.scrollTo).not.toHaveBeenCalled()
    await act(() => f.sheetScroll.props.onLayout?.(layout(440)))
    await flushFrame()
    expect(f.scrollTo).toHaveBeenLastCalledWith({ y: 328, animated: false })
    expect(f.screen.getByLabelText('chat.temperature')).toBe(f.temperature)
    expect(f.temperature.props.value).toBe('0.8')
    expect(mockUpdateConversation).not.toHaveBeenCalled()
    await emit('keyboardDidHide')
    await act(() => f.sheetScroll.props.onLayout?.(layout(740)))
    await flushFrame()
    expect(f.scrollTo).toHaveBeenLastCalledWith({ y: 120, animated: false })
    expect(f.temperature.props.value).toBe('0.8')
    await fireEvent(f.temperature, 'blur')
    expect(mockUpdateConversation).toHaveBeenCalledTimes(1)
    expect(mockUpdateConversation).toHaveBeenLastCalledWith('chat', { temperature: 0.8, generationParameterOverrides: { temperature: true } })
    expect(f.screen.getByLabelText('chat.maxTokens').props.value).toBe('')
    expect(f.screen.getByLabelText('chat.topP').props.value).toBe('')
    expect(saveSettings).not.toHaveBeenCalled()
    expect(f.input.focus).not.toHaveBeenCalled()
    expect(f.input.setSelection).not.toHaveBeenCalled()
    expect(f.input.setNativeProps).not.toHaveBeenCalled()
    await f.screen.unmount()
  })

  it('retains a deliberate scroll and the same numeric draft when the keyboard closes', async () => {
    const f = await keyboardPanel()
    await emit('keyboardDidShow')
    await act(() => f.sheetScroll.props.onLayout?.(layout(440)))
    await flushFrame()
    expect(f.scrollTo).toHaveBeenLastCalledWith({ y: 328, animated: false })
    f.scrollTo.mockClear()
    await act(() => {
      f.sheetScroll.props.onScrollBeginDrag?.()
      f.sheetScroll.props.onScroll?.(scroll(400))
    })
    await emit('keyboardDidHide')
    await act(() => f.sheetScroll.props.onLayout?.(layout(740)))
    await flushFrame()
    expect(f.scrollTo).not.toHaveBeenCalled()
    expect(f.screen.getByLabelText('chat.temperature')).toBe(f.temperature)
    expect(f.temperature.props.value).toBe('0.8')
    expect(mockUpdateConversation).not.toHaveBeenCalled()
    await f.screen.unmount()
  })
})

describe('pending parameter drafts at close', () => {
  const events: string[] = []
  beforeEach(() => {
    events.length = 0
    mockGetProviderParameterEntry.mockReturnValue({ status: 'sendable' })
    mockResolveRequestParameters.mockReturnValue({ temperatureSupported: true, maxTokensSupported: true, topPSupported: true, topKSupported: false })
    mockUpdateConversation.mockImplementation(() => { events.push('save') })
    jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => { events.push('blur') })
  })
  afterEach(() => { jest.restoreAllMocks(); mockUpdateConversation.mockReset() })
  async function draftPanel() {
    const onClose = jest.fn(() => { events.push('close') })
    const onManageProviders = jest.fn(() => { events.push('providers') })
    const tree = (id = 'chat') => <ChatOptionsPanel
      conversation={conversation({ id, temperature: 0.3, topP: 1, maxTokens: 2048, generationParameterOverrides: { temperature: true } })}
      provider={a} switchableProviders={[a, b]} colors={getColors('light', 'minimal')}
      maxHeight={780} placement="sheet" embedded onSwitchModel={jest.fn()} onClose={onClose} onManageProviders={onManageProviders}
    />
    const screen = await render(tree())
    await openOptions(screen)
    events.length = 0
    return { screen, tree, onClose, onManageProviders }
  }

  it.each([
    ['0.6', { temperature: 0.6, generationParameterOverrides: { temperature: true } }],
    ['9', { temperature: 2, generationParameterOverrides: { temperature: true } }],
    ['', { generationParameterOverrides: { temperature: false } }],
    ['.', undefined],
  ] as const)('finishes numeric draft %j before closing without waiting for native blur', async (draft, patch) => {
    const f = await draftPanel()
    await fireEvent.changeText(f.screen.getByLabelText('chat.temperature'), draft)
    expect(mockUpdateConversation).not.toHaveBeenCalled()
    await fireEvent.press(f.screen.getByLabelText('dialog.closeLayer'))
    if (patch) expect(mockUpdateConversation).toHaveBeenCalledWith('chat', patch)
    else expect(mockUpdateConversation).not.toHaveBeenCalled()
    expect(events).toEqual(patch ? ['save', 'blur', 'close'] : ['blur', 'close'])
    expect(f.onClose).toHaveBeenCalledTimes(1)
    expect(f.screen.getByLabelText('chat.maxTokens').props.value).toBe('')
    expect(f.screen.getByLabelText('chat.topP').props.value).toBe('')
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('finishes the draft before switching to provider management', async () => {
    const f = await draftPanel()
    await fireEvent.changeText(f.screen.getByLabelText('chat.temperature'), '0.6')
    await fireEvent.press(f.screen.getByLabelText('settings.providerManagement'))
    expect(mockUpdateConversation).toHaveBeenCalledWith('chat', { temperature: 0.6, generationParameterOverrides: { temperature: true } })
    expect(events).toEqual(['save', 'blur', 'providers'])
    expect(f.onClose).not.toHaveBeenCalled()
  })

  it('does not save a parameter twice after a completed blur', async () => {
    const f = await draftPanel()
    const input = f.screen.getByLabelText('chat.temperature')
    await fireEvent.changeText(input, '0.6')
    await fireEvent(input, 'blur')
    await fireEvent.press(f.screen.getByLabelText('dialog.closeLayer'))
    expect(mockUpdateConversation).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['save', 'blur', 'close'])
  })

  it('does not carry an uncommitted parameter into another conversation', async () => {
    const f = await draftPanel()
    await fireEvent.changeText(f.screen.getByLabelText('chat.temperature'), '0.6')
    await f.screen.rerender(f.tree('other-chat'))
    expect(f.screen.queryByLabelText('chat.temperature')).toBeNull()
    await openOptions(f.screen)
    events.length = 0
    expect(f.screen.getByLabelText('chat.temperature').props.value).toBe('0.3')
    await fireEvent.press(f.screen.getByLabelText('dialog.closeLayer'))
    expect(mockUpdateConversation).not.toHaveBeenCalled()
    expect(events).toEqual(['blur', 'close'])
  })

  it('commits pending edits when returning to the model list and restores the search', async () => {
    const f = await draftPanel()
    await fireEvent.press(f.screen.getByLabelText('chat.chooseModel'))
    await fireEvent.changeText(f.screen.getByLabelText('chat.searchProviderOrModel'), 'upstream-shared')
    await openOptions(f.screen)
    await fireEvent.changeText(f.screen.getByLabelText('chat.temperature'), '0.6')
    events.length = 0
    await fireEvent.press(f.screen.getByLabelText('chat.chooseModel'))
    expect(events).toEqual(['save', 'blur'])
    expect(f.screen.getByLabelText('chat.searchProviderOrModel').props.value).toBe('upstream-shared')
    expect(f.onClose).not.toHaveBeenCalled()
  })
})

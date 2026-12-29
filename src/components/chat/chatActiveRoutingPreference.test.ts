import { renderHook } from '@testing-library/react-native'
import { conversationProviderAdmissionRuntime } from '@/bootstrap/conversationProviderAdmissionRuntime'
import { providerChatResolutionRuntime } from '@/bootstrap/providerChatResolutionRuntime'
import { resolveRoutingPlanSelection } from '@/bootstrap/providerRoutingGroups'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import { bindProviderFallbackConfirmation, createProviderChatResolutionRuntime, createProviderFallbackCandidateBuilder, isProviderModelEnabled } from '@/modules/providers'
import { bindConversationStorePersistence, releaseConversationStorePersistence } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { useChatActiveWorkspaceActions } from './chatActiveWorkspaceActions'

jest.mock('./chatMessageBubbleActions', () => ({}))

const model = 'shared-model'
const primary = { providerId: 'first', model }
const alternate = { providerId: 'second', model }
const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'shared', name: 'Shared', mode: 'group',
  primary, crossProvider: 'ask', group: { model, members: [primary, alternate], strategy: 'priority' } }
const adjusted: ModelRoutingPlan = { ...plan, group: { ...plan.group!, strategy: 'health-first' } }
const chat: Conversation = { id: 'existing', title: 'Existing conversation', ...primary, providerModelMode: 'manual',
  routingPlan: plan, systemPrompt: '', temperature: 0.31, maxTokens: 475, generationParameterOverrides: { temperature: true },
  createdAt: 1, updatedAt: 2,
  messages: [{ id: 'question', role: 'user', content: 'Check my notes', timestamp: 2, status: 'done' }] }
const providers: AIProvider[] = [primary, alternate].map(({ providerId: id }) => ({ id, name: id, type: 'openai',
  baseUrl: 'https://unused.invalid/v1', apiKey: 'local-fixture-' + id, enabled: id === alternate.providerId,
  lastModelSyncStatus: 'ok', models: [model], enabledModels: [model] }))
const original = useChatStore.getState()
const remember = jest.fn(async () => undefined)
const save = jest.fn(async (_record: Conversation) => undefined)
const persistence: ConversationStorePersistencePort = {
  loadHistoryPage: async () => ({ rows: [], hasMore: false }), loadRecord: async () => chat,
  saveRecord: save, deleteRecord: jest.fn(), replaceRecords: jest.fn(), readActiveSelection: async () => null, writeActiveSelection: jest.fn(),
}

beforeEach(() => {
  jest.clearAllMocks()
  bindConversationStorePersistence(persistence)
  useChatStore.setState({ conversations: [chat], currentId: chat.id, draftConversationIds: new Set() })
  const settings = useSettingsStore.getState()
  jest.spyOn(useSettingsStore, 'getState').mockReturnValue({ ...settings, providers, rememberPreferredModel: remember })
})
afterEach(() => {
  releaseConversationStorePersistence(persistence)
  useChatStore.setState(original, true)
  jest.restoreAllMocks()
})

async function workspace(initialProps = chat) {
  const close = jest.fn()
  const screen = await renderHook((activeConversation: Conversation) => useChatActiveWorkspaceActions({
    activeConversation, modelAccessSettings: {}, dialog: {} as Parameters<typeof useChatActiveWorkspaceActions>[0]['dialog'],
    onApplyStarter: jest.fn(), removeMessage: jest.fn(), setShowOptions: close, t: ((key: string) => key) as never,
    switchConversationModel: original.switchConversationModel, updateConversation: original.updateConversation,
  }), { initialProps })
  return { close, screen }
}

it.each(['strategy', 'consent'] as const)('preserves a disabled preference through a %s edit, asks before using the alternative, and allows explicit reselection', async field => {
  const current = field === 'strategy' ? chat : { ...chat, routingPlan: { ...adjusted, crossProvider: 'allow' as const } }
  useChatStore.setState({ conversations: [current] })
  const runtime = createProviderChatResolutionRuntime({
    readProviders: async () => providers, isOnline: async () => true, loadHealthRecords: async () => ({}),
    buildCandidates: createProviderFallbackCandidateBuilder({ projectModel: () => ({ deprecated: false, upstreamModel: model, capabilities: ['text'] }) }),
    configurationValid: () => true, accessAllowed: isProviderModelEnabled,
    resolveIdentity: (provider, selectedModel, credentialSource) => ({ providerId: provider.id, model: selectedModel,
      credentialSource, protocolAdapterId: 'openai-chat', endpointVariant: 'native' }),
    getAvailability: async identity => ({ scope: { scopeId: identity.providerId, epoch: 'fixture' }, availability: 'unknown' }),
    healthAllows: async () => true,
  })
  jest.spyOn(providerChatResolutionRuntime, 'resolvePreferred').mockImplementation(runtime.resolvePreferred)
  const confirm = jest.fn(async () => false)
  const release = bindProviderFallbackConfirmation(chat.id, confirm)
  try {
    const { close, screen } = await workspace(current)
    const available = resolveRoutingPlanSelection(current.routingPlan!, providers)!
    expect(available.provider.id).toBe(alternate.providerId)
    expect(screen.result.current.confirmSwitchModel(available.provider, model, adjusted, 'routing-preference')).toBe(true)
    await Promise.resolve()
    const saved = useChatStore.getState().getCurrent()!
    expect(saved).toEqual({ ...chat, updatedAt: expect.any(Number), routingPlan: adjusted })
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toEqual(saved)
    expect(remember).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    const admission = await conversationProviderAdmissionRuntime.admitConversation({ conversation: saved, providers,
      settings: useSettingsStore.getState().settings, signal: new AbortController().signal })
    expect(confirm.mock.calls).toEqual([[expect.objectContaining({ conversationId: chat.id, preferred: primary,
      candidate: expect.objectContaining(alternate) })]])
    expect(admission).toMatchObject({ kind: 'rejected', reason: 'confirmation_declined' })
    await screen.rerender(saved)
    expect(screen.result.current.confirmSwitchModel(available.provider, model, adjusted)).toBe(true)
    expect(useChatStore.getState().getCurrent()).toMatchObject({ ...alternate, routingPlan: adjusted })
    expect(remember.mock.calls).toEqual([[alternate.providerId, model]])
    expect(close).toHaveBeenCalledWith(false)
  } finally { release() }
})

it.each(['different chat', 'new preferred member', 'new consent', 'replaced group', 'removed alternative', 'streaming reply'] as const)(
  'rejects a retained consent edit after a %s', async scenario => {
    const { screen } = await workspace()
    const edit = screen.result.current.confirmSwitchModel
    const current = { ...chat }
    if (scenario === 'different chat') current.id = 'another'
    if (scenario === 'new preferred member') current.providerId = alternate.providerId
    if (scenario === 'new consent') current.routingPlan = { ...plan, crossProvider: 'allow' }
    if (scenario === 'replaced group') current.routingPlan = { ...plan, group: { ...plan.group!, members: [primary] } }
    if (scenario === 'streaming reply') current.messages = [{ ...chat.messages[0], role: 'assistant', status: 'streaming' }]
    if (scenario === 'removed alternative') jest.mocked(useSettingsStore.getState).mockReturnValue({ ...useSettingsStore.getState(), providers: [] })
    useChatStore.setState({ currentId: current.id, conversations: current.id === chat.id ? [current] : [current, chat] })
    expect(edit(providers[1], model, { ...plan, crossProvider: 'allow' }, 'routing-preference')).toBe(false)
    expect(useChatStore.getState().getCurrent()).toBe(current)
    expect(save).not.toHaveBeenCalled()
    expect(remember).not.toHaveBeenCalled()
  },
)

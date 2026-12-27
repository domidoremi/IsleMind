import { act, renderHook } from '@testing-library/react-native'
import { conversationProviderAdmissionRuntime } from '@/bootstrap/conversationProviderAdmissionRuntime'
import { providerChatResolutionRuntime } from '@/bootstrap/providerChatResolutionRuntime'
import { resolveRoutingPlanSelection } from '@/bootstrap/providerRoutingGroups'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { captureConversationTextAttachments } from '@/modules/conversations'
import { normalizeSettingsIdentityPreferences } from '@/modules/settings'
import { bindProviderFallbackConfirmation, createProviderChatResolutionRuntime, createProviderFallbackCandidateBuilder, isProviderModelEnabled } from '@/modules/providers'
import { sendConversationMessage } from '@/presentation/features/conversations/conversationMessageCommand'
import { createConversationMessageController } from '@/presentation/features/conversations/conversationMessageController'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { useChatSetupWorkspaceState } from './chatSetupWorkspaceState'

jest.mock('@/presentation/features/conversations/conversationMessageCommand', () => ({ sendConversationMessage: jest.fn() }))
jest.mock('@/bootstrap/providerModelAccess', () => ({
  ...jest.requireActual('@/bootstrap/providerModelAccess'),
  getProviderModelDisplayCandidates: ({ providers }: { providers: AIProvider[] }) => providers.map(provider => ({ provider })),
  hasProviderModelAccessRules: () => false,
  resolveProviderModelAliasAccess: ({ model }: { model: string }) => ({ allowed: model !== 'blocked' }),
}))
jest.mock('./chatModelSelection', () => ({
  ...jest.requireActual('./chatModelSelection'),
  pickReadyProviderForNewConversation: (providers: AIProvider[]) => providers[0],
  getPolicyAllowedProviderModels: (provider: AIProvider, _settings: unknown, options?: { limit?: number }) =>
    (provider.models ?? []).slice(0, options?.limit),
  getPolicyPreferredProviderModel: (provider: AIProvider) => provider.models?.[0],
}))

const provider = {
  id: 'one',
  name: 'Local fixture',
  type: 'openai',
  baseUrl: 'https://unused.invalid/v1',
  enabled: true,
  lastModelSyncStatus: 'ok',
  models: ['model-a', 'model-b'],
} as AIProvider

function options(providers: AIProvider[] = [provider]) {
  const state = useSettingsStore.getState()
  jest.spyOn(useSettingsStore, 'getState').mockReturnValue({ ...state, providers })
  return {
    active: true,
    providers,
    settings: state.settings,
    conversation: null,
    composerOutputMode: 'auto' as const,
    modelAccessSettings: {},
    dialog: {
      toast: jest.fn(),
      confirm: jest.fn(),
      notice: jest.fn(),
      banner: jest.fn(),
      dismissBanner: jest.fn(),
      hasPendingDialogs: jest.fn(() => false),
      subscribeDialogs: jest.fn(),
    },
    applyQuickStartDraft: jest.fn(),
    createConversation: jest.fn(),
    markChromeActive: jest.fn(),
    setComposerPanel: jest.fn(),
    setShowOptions: jest.fn(),
    updateConversation: jest.fn((_id: string, _updates: Partial<Conversation>) => true),
    t: ((key: string) => key) as never,
  }
}

afterEach(() => jest.restoreAllMocks())
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(sendConversationMessage).mockReset().mockResolvedValue(undefined)
})

it('restores the exact Unicode provider and model instead of their composed lookalikes', async () => {
  const preferred = { ...provider, id: 'cafe\u0301', models: ['modele\u0301'] }
  const lookalike = { ...provider, id: 'café', models: ['modelé'] }
  const input = options([lookalike, preferred])
  input.settings = normalizeSettingsIdentityPreferences({ ...input.settings, defaultProvider: lookalike.id,
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: preferred.id, model: preferred.models[0] } })
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  expect(screen.result.current.setupConversation).toMatchObject({ providerId: preferred.id, model: preferred.models[0] })
})

it('displays the available model when a remembered model has left the catalog', async () => {
  const input = options()
  input.settings = normalizeSettingsIdentityPreferences({ ...input.settings,
    lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: provider.id, model: 'old-model' } })
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  expect(screen.result.current.setupConversation.model).toBe('model-a')
})

it('carries the selected plan to a newly created conversation and clears it for a regular model', async () => {
  jest.spyOn(useChatStore.getState(), 'select').mockImplementation(() => undefined)
  jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockResolvedValue(undefined)
  const plan = { schema: 'islemind.model-routing-plan.v1' as const, id: 'stable', name: 'Stable', mode: 'fixed' as const,
    primary: { providerId: provider.id, model: 'model-b' }, crossProvider: 'ask' as const }
  const input = options(); input.createConversation.mockReturnValue('new-plan-chat')
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  await act(() => { expect(screen.result.current.switchSetupProviderModel(provider, 'model-b', plan)).toBe(true) })
  expect(screen.result.current.setupConversation.routingPlan).toEqual(plan)
  await act(async () => { await screen.result.current.submitSetup('hello', []) })
  expect(input.updateConversation).toHaveBeenCalledWith('new-plan-chat', expect.objectContaining({ routingPlan: plan }))
  await act(() => { screen.result.current.switchSetupProviderModel(provider, 'model-a') })
  expect(screen.result.current.setupConversation.routingPlan).toBeUndefined()
})

describe('setup selection reconciliation', () => {
  beforeEach(() => {
    const modelSelection = jest.requireMock<typeof import('./chatModelSelection')>('./chatModelSelection')
    const actualSelection = jest.requireActual<typeof import('./chatModelSelection')>('./chatModelSelection')
    jest.spyOn(modelSelection, 'pickReadyProviderForNewConversation').mockImplementation(actualSelection.pickReadyProviderForNewConversation)
    jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockResolvedValue(undefined)
  })

  it.each((['fixed', 'fallback'] as const).flatMap(mode =>
    (['removed model', 'disabled provider', 'removed provider'] as const).map(change => ({ mode, change })),
  ))('preserves routing-plan targets when availability changes: $mode / $change', async ({ mode, change }) => {
    const alternate = { ...provider, id: 'two', models: ['model-c'] }
    const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'selected-plan', name: 'Selected plan',
      mode, primary: { providerId: provider.id, model: 'model-a' }, crossProvider: 'ask',
      ...(mode === 'fallback' ? { backup: { providerId: alternate.id, model: 'model-c' } } : {}) }
    const input = options([provider, alternate])
    const screen = await renderHook(useChatSetupWorkspaceState, { initialProps: input })
    try {
      await act(() => { expect(screen.result.current.switchSetupProviderModel(provider, 'model-a', plan)).toBe(true) })
      const providers = change === 'removed provider' ? [alternate]
        : [{ ...provider, ...(change === 'removed model' ? { models: ['model-b'] } : { enabled: false }) }, alternate]
      jest.spyOn(useSettingsStore, 'getState').mockReturnValue({ ...useSettingsStore.getState(), providers })
      await screen.rerender({ ...input, providers })
      expect(screen.result.current.setupConversation).toMatchObject({ ...plan.primary, routingPlan: plan })
      expect(screen.result.current.homeProvider?.id).toBe(change === 'removed provider' ? undefined : provider.id)
      await act(async () => { expect(await screen.result.current.submitSetup('Keep this draft', [])).toBe(false) })
      expect(input.createConversation).not.toHaveBeenCalled()
      expect(sendConversationMessage).not.toHaveBeenCalled()
      expect(input.applyQuickStartDraft).toHaveBeenCalledWith('Keep this draft', [], true)
      expect(input.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'chat.modelUnavailable', message: 'chat.chooseAvailableModel', actionLabel: 'chat.selectModel',
      }))
      const availableProvider = change === 'removed model' ? providers[0] : alternate
      const availableModel = availableProvider.models[0]
      await act(() => { expect(screen.result.current.switchSetupProviderModel(availableProvider, availableModel)).toBe(true) })
      expect(screen.result.current.setupConversation).toMatchObject({ providerId: availableProvider.id, model: availableModel })
      expect(screen.result.current.setupConversation.routingPlan).toBeUndefined()
    } finally { await screen.unmount() }
  })

  it.each(['removed model', 'disabled provider', 'removed provider'] as const)(
    'still reconciles a regular model selection after %s', async change => {
      const alternate = { ...provider, id: 'two', models: ['model-c'] }
      const input = options([provider, alternate])
      const screen = await renderHook(useChatSetupWorkspaceState, { initialProps: input })
      try {
        await act(() => { expect(screen.result.current.switchSetupProviderModel(provider, 'model-a')).toBe(true) })
        const providers = change === 'removed provider' ? [alternate]
          : [{ ...provider, ...(change === 'removed model' ? { models: ['model-b'] } : { enabled: false }) }, alternate]
        jest.spyOn(useSettingsStore, 'getState').mockReturnValue({ ...useSettingsStore.getState(), providers })
        await screen.rerender({ ...input, providers })
        const availableProvider = change === 'removed model' ? providers[0] : alternate
        expect(screen.result.current.setupConversation).toMatchObject({
          providerId: availableProvider.id, model: availableProvider.models[0],
        })
        expect(screen.result.current.setupConversation.routingPlan).toBeUndefined()
      } finally { await screen.unmount() }
    },
  )
})

it.each([
  'decline B', 'confirm B', 'explicitly select B', 'decline B after strategy edit', 'decline B after consent edit',
  'reselect group with B after strategy edit', 'confirm B after A is deleted', 'exclude text-only B for an image after A is deleted',
] as const)(
  'keeps the Home group preference through first-turn admission: %s', async scenario => {
    const model = 'shared-model'
    const [first, second] = ['group-a', 'group-b'].map(id => ({ ...provider, id, models: [model], enabledModels: [model],
      apiKey: `fixture-credential-${id}` }))
    const primary = { providerId: first.id, model }
    const alternate = { providerId: second.id, model }
    const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'home-first-turn-group', name: 'Shared model',
      mode: 'group', primary, crossProvider: 'ask', group: { model, members: [primary, alternate], strategy: 'priority' } }
    const explicitlySelectB = scenario === 'explicitly select B'
    const reselectGroupWithB = scenario === 'reselect group with B after strategy edit'
    const imageRequested = scenario === 'exclude text-only B for an image after A is deleted'
    const deleteA = scenario === 'confirm B after A is deleted' || imageRequested
    const selectB = explicitlySelectB || reselectGroupWithB
    const expectDispatch = scenario === 'confirm B' || scenario === 'confirm B after A is deleted' || selectB
    const id = 'home-group-chat'
    const settingsState = useSettingsStore.getState()
    const state = useChatStore.getState()
    let liveProviders = explicitlySelectB ? [{ ...first, enabled: false }, second] : [first, second]
    const input = options(liveProviders)
    let chatState = state
    const remember = jest.fn(async () => {})
    jest.spyOn(useSettingsStore, 'getState').mockImplementation(() => ({ ...settingsState, providers: liveProviders, rememberPreferredModel: remember }))
    jest.spyOn(useChatStore, 'getState').mockImplementation(() => chatState)
    const runtime = createProviderChatResolutionRuntime({
      readProviders: async () => liveProviders, isOnline: async () => true, loadHealthRecords: async () => ({}),
      buildCandidates: createProviderFallbackCandidateBuilder({ projectModel: () => ({ deprecated: false, upstreamModel: model, capabilities: ['text'] }) }),
      configurationValid: () => true, accessAllowed: isProviderModelEnabled,
      resolveIdentity: (connection, selectedModel, credentialSource) => ({ providerId: connection.id, model: selectedModel,
        credentialSource, protocolAdapterId: 'openai-chat', endpointVariant: 'native' }),
      getAvailability: async identity => ({ scope: { scopeId: identity.providerId, epoch: 'fixture' }, availability: 'unknown' }),
      healthAllows: async () => true,
    })
    jest.spyOn(providerChatResolutionRuntime, 'resolvePreferred').mockImplementation(runtime.resolvePreferred)
    const confirm = jest.fn(async () => expectDispatch || imageRequested)
    const releaseConfirmation = bindProviderFallbackConfirmation(id, confirm)
    const dispatch = jest.fn()
    const admit = jest.spyOn(conversationProviderAdmissionRuntime, 'admitConversation')
    try {
      input.createConversation.mockImplementation((providerId, model) => {
        const conversation = { ...screen.result.current.setupConversation, id, providerId, model }
        chatState = { ...state, conversations: [conversation], currentId: id, draftConversationIds: new Set([id]) }
        return id
      })
      input.updateConversation.mockImplementation((_id, updates) => {
        chatState = { ...chatState, conversations: [{ ...chatState.conversations[0], ...updates }] }
        return true
      })
      jest.mocked(sendConversationMessage).mockImplementationOnce(createConversationMessageController({
        createMessageId: () => 'unexpected-id', normalizeContent: text => text, now: () => 1,
        estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(),
        store: {
          async commitUserMessage(_id, message) {
            const committed = { ...chatState.conversations[0], messages: [message] }
            chatState = { ...chatState, conversations: [committed], draftConversationIds: new Set() }
            return committed
          },
          getConversation: () => chatState.conversations[0], getPendingHistoryRemoval: () => undefined, setError: jest.fn(),
        },
        async dispatchLegacyMessage({ conversation }) {
          const result = await conversationProviderAdmissionRuntime.admitConversation({ conversation, providers: liveProviders,
            settings: settingsState.settings, signal: new AbortController().signal })
          if (result.kind === 'ready') dispatch(result.provider.id, result.executionModel)
        },
      }).send)

      const screen = await renderHook(useChatSetupWorkspaceState, { initialProps: input })
      const initial = resolveRoutingPlanSelection(plan, liveProviders)!
      expect(initial.provider.id).toBe(explicitlySelectB ? second.id : first.id)
      await act(() => { expect(screen.result.current.switchSetupProviderModel(initial.provider, initial.model, plan)).toBe(true) })
      if (!explicitlySelectB) {
        liveProviders = deleteA ? [second] : [{ ...first, enabled: false }, second]
        await screen.rerender({ ...input, providers: liveProviders })
      }
      const available = resolveRoutingPlanSelection(plan, liveProviders)!
      expect(available.provider.id).toBe(second.id)
      let expectedPlan = plan
      if (scenario === 'decline B after strategy edit' || reselectGroupWithB) {
        expectedPlan = { ...plan, group: { ...plan.group!, strategy: 'health-first' } }
        await act(() => {
          expect(screen.result.current.switchSetupProviderModel(available.provider, available.model, expectedPlan, 'routing-preference')).toBe(true)
        })
        expect(screen.result.current.setupConversation).toMatchObject({ ...primary, routingPlan: expectedPlan })
        if (reselectGroupWithB) await act(() => {
          expect(screen.result.current.switchSetupProviderModel(available.provider, available.model, expectedPlan)).toBe(true)
        })
      }
      if (scenario === 'decline B after consent edit') {
        const allowPlan = { ...plan, crossProvider: 'allow' as const }
        await act(() => {
          expect(screen.result.current.switchSetupProviderModel(available.provider, available.model, allowPlan, 'routing-preference')).toBe(true)
        })
        expect(screen.result.current.setupConversation).toMatchObject({ ...primary, routingPlan: allowPlan })
        await act(() => {
          expect(screen.result.current.switchSetupProviderModel(available.provider, available.model, plan, 'routing-preference')).toBe(true)
        })
      }
      const attachments: Attachment[] = imageRequested ? [{ id: 'fixture-image', type: 'image', name: 'fixture.png',
        uri: '', mimeType: 'image/png', size: 5, base64: 'aW1hZ2U=' }] : []
      await act(async () => { await screen.result.current.submitSetup('First group message', attachments, 'composer-first-group-message') })

      const preference = selectB ? alternate : primary
      expect(confirm.mock.calls).toEqual(selectB || imageRequested ? [] : [[expect.objectContaining({
        conversationId: id, preferred: primary, candidate: expect.objectContaining(alternate),
      })]])
      expect(admit).toHaveBeenCalledWith(expect.objectContaining({ conversation: expect.objectContaining(preference) }))
      expect(input.createConversation).toHaveBeenCalledWith(preference.providerId, model)
      expect(chatState.conversations).toEqual([expect.objectContaining({ ...preference, routingPlan: expectedPlan,
        messages: [expect.objectContaining({ id: 'composer-first-group-message', content: 'First group message' })],
      })])
      expect(dispatch.mock.calls).toEqual(expectDispatch ? [[second.id, model]] : [])
      expect(await admit.mock.results[0].value).toMatchObject(expectDispatch
        ? { kind: 'ready', provider: { id: second.id } }
        : { kind: 'rejected', reason: imageRequested ? 'model_unavailable' : 'confirmation_declined' })
      expect(remember.mock.calls).toEqual(reselectGroupWithB ? [[first.id, model], [second.id, model]] : [[preference.providerId, model]])
    } finally {
      releaseConfirmation()
    }
  },
)

it('returns setup selection success without creating a conversation or emitting a success toast', async () => {
  const remember = jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockResolvedValue(undefined)
  const input = options()
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  await act(() => {
    expect(screen.result.current.switchSetupProviderModel(provider, 'model-b')).toBe(true)
  })
  expect(screen.result.current.setupConversation.model).toBe('model-b')
  expect(remember).toHaveBeenCalledWith(provider.id, 'model-b')
  expect(input.dialog.toast).not.toHaveBeenCalled()
  expect(input.createConversation).not.toHaveBeenCalled()
})

it('applies a bound skill to the setup draft and persists its snapshot with the first message', async () => {
  const input = options()
  const settings = useSettingsStore.getState()
  const remember = jest.spyOn(settings, 'rememberPreferredModel').mockResolvedValue(undefined)
  const originalState = useChatStore.getState()
  const conversationId = 'setup-skill-first-turn'
  const submissionId = 'setup-skill-message'
  const select = jest.fn()
  let persisted: Conversation | undefined
  let currentState = { ...originalState, select }
  jest.spyOn(useChatStore, 'getState').mockImplementation(() => currentState)
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  input.createConversation.mockImplementation((providerId, model) => {
    persisted = { ...screen.result.current.setupConversation, id: conversationId, providerId, model, messages: [] }
    currentState = { ...currentState, conversations: [persisted], currentId: conversationId, draftConversationIds: new Set([conversationId]) }
    return conversationId
  })
  input.updateConversation.mockImplementation((_id, updates) => {
    if (!persisted) return false
    persisted = { ...persisted, ...updates }
    currentState = { ...currentState, conversations: [persisted] }
    return true
  })
  jest.mocked(sendConversationMessage).mockImplementationOnce(async message => {
    currentState = { ...currentState, draftConversationIds: new Set() }
    message.onUserMessageCommitted?.(submissionId)
  })
  const snapshot = { skillIds: ['writing'], names: ['Writing'], systemPrompt: 'Write clearly.', variables: {},
    providerId: provider.id, model: 'model-b' }
  const updates = { skillIds: ['writing'], skillSnapshot: snapshot, systemPrompt: snapshot.systemPrompt,
    enabledTools: ['search'], knowledgeSources: ['notes'],
    providerId: provider.id, model: 'model-b', temperature: 0.4, maxTokens: 64,
    generationParameterOverrides: { temperature: true, maxTokens: true } }

  await act(() => { expect(screen.result.current.applySetupSkill(updates)).toBe(true) })
  expect(screen.result.current.setupConversation).toMatchObject({
    providerId: provider.id, model: 'model-b', systemPrompt: snapshot.systemPrompt,
    enabledTools: ['search'], knowledgeSources: ['notes'],
  })
  expect(remember).not.toHaveBeenCalled()

  await act(async () => { await screen.result.current.submitSetup('Hello', [], submissionId) })

  expect(input.updateConversation).toHaveBeenCalledWith(conversationId, expect.objectContaining({
    skillIds: ['writing'], skillSnapshot: snapshot, enabledTools: ['search'],
    knowledgeSources: ['notes'], systemPrompt: snapshot.systemPrompt,
    temperature: 0.4, maxTokens: 64, generationParameterOverrides: expect.objectContaining({ temperature: true, maxTokens: true }),
  }))
  expect(sendConversationMessage).toHaveBeenCalledWith(expect.objectContaining({
    conversation: expect.objectContaining({ skillSnapshot: snapshot, enabledTools: ['search'], knowledgeSources: ['notes'],
      providerId: provider.id, model: 'model-b', systemPrompt: snapshot.systemPrompt }),
    content: 'Hello', draftSubmissionId: submissionId,
  }))
  expect(screen.result.current.setupConversation).not.toHaveProperty('skillSnapshot')
  expect(screen.result.current.setupConversation.systemPrompt).toBe('')
})

it('rejects an unavailable skill model binding without changing the setup draft or global preference', async () => {
  const input = options()
  const remember = jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockResolvedValue(undefined)
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  const before = screen.result.current.setupConversation
  await act(() => { expect(screen.result.current.applySetupSkill({ model: 'missing-model', skillSnapshot: {
    skillIds: ['writing'], names: ['Writing'], systemPrompt: 'Write clearly.', variables: {}, model: 'missing-model',
  } })).toBe(false) })
  expect(screen.result.current.setupConversation).toEqual(before)
  expect(remember).not.toHaveBeenCalled()
})

it('clears an unsent skill when the workspace leaves setup and opens a different conversation', async () => {
  const input = options()
  const screen = await renderHook(useChatSetupWorkspaceState, { initialProps: input })
  const initialModel = screen.result.current.setupConversation.model
  await act(() => {
    expect(screen.result.current.applySetupSkill({ skillIds: ['writing'], skillSnapshot: {
      skillIds: ['writing'], names: ['Writing'], systemPrompt: 'Write clearly.', variables: {},
    }, systemPrompt: 'Write clearly.', model: 'model-b' })).toBe(true)
  })
  expect(screen.result.current.setupConversation.model).toBe('model-b')
  expect(screen.result.current.setupConversation.systemPrompt).toBe('Write clearly.')
  await screen.rerender({ ...input, conversation: { ...screen.result.current.setupConversation, id: 'other-chat' } })
  await act(async () => { await Promise.resolve() })
  await screen.rerender(input)
  expect(screen.result.current.setupConversation.systemPrompt).toBe('')
  expect(screen.result.current.setupConversation.skillSnapshot).toBeUndefined()
  expect(screen.result.current.setupConversation.model).toBe(initialModel)
  expect(screen.result.current.setupConversation.providerModelMode).toBe('inherited')
})

it.each(['failed', 'committed', 'switched'] as const)('keeps setup changes scoped to the first message while it is pending (%s)', async outcome => {
  const input = options()
  const screen = await renderHook(useChatSetupWorkspaceState, { initialProps: input })
  await act(() => { screen.result.current.applySetupSkill({ skillIds: ['first'], systemPrompt: 'First', model: 'model-b' }) })
  const draft = { ...screen.result.current.setupConversation, id: 'pending' }
  input.createConversation.mockReturnValue(draft.id)
  jest.spyOn(useChatStore, 'getState').mockReturnValue({ ...useChatStore.getState(), currentId: draft.id,
    draftConversationIds: new Set([draft.id]), conversations: [draft], select: jest.fn() })
  const dispatch = Promise.withResolvers<void>()
  jest.mocked(sendConversationMessage).mockReturnValueOnce(dispatch.promise)
  const sending = screen.result.current.submitSetup('Hello', [], 'first-turn')
  await screen.rerender({ ...input, conversation: draft })
  const commit = () => jest.mocked(sendConversationMessage).mock.calls[0][0].onUserMessageCommitted?.('first-turn')
  if (outcome === 'failed') {
    await act(async () => {
      dispatch.reject(new Error('Attachment unavailable'))
      await expect(sending).rejects.toThrow('Attachment unavailable')
    })
    await screen.rerender(input)
    expect(screen.result.current.setupConversation).toMatchObject({ skillIds: ['first'], systemPrompt: 'First', model: 'model-b' })
    return
  }
  if (outcome === 'committed') await act(commit)
  else await screen.rerender({ ...input, conversation: { ...draft, id: 'other' } })
  await screen.rerender(input)
  expect(screen.result.current.setupConversation.systemPrompt).toBe('')
  await act(() => { screen.result.current.applySetupSkill({ skillIds: ['second'], systemPrompt: 'Second' }) })
  await act(async () => {
    if (outcome === 'switched') commit()
    dispatch.resolve()
    await sending
  })
  expect(screen.result.current.setupConversation).toMatchObject({ skillIds: ['second'], systemPrompt: 'Second' })
})

it('does not send the first message when the setup configuration update is rejected', async () => {
  jest.mocked(sendConversationMessage).mockClear()
  const input = options()
  input.createConversation.mockReturnValue('rejected-setup-update')
  input.updateConversation.mockReturnValueOnce(false)
  const state = useChatStore.getState()
  const select = jest.fn()
  jest.spyOn(useChatStore, 'getState').mockReturnValue({ ...state, currentId: 'rejected-setup-update', select })
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  await act(async () => { expect(await screen.result.current.submitSetup('Hello', [])).toBe(false) })
  expect(sendConversationMessage).not.toHaveBeenCalled()
  expect(select).toHaveBeenCalledWith(null)
})

it('returns rejection without changing setup selection or preferences', async () => {
  const remember = jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockResolvedValue(undefined)
  const input = options()
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  const before = screen.result.current.setupConversation.model
  await act(() => {
    expect(screen.result.current.switchSetupProviderModel(provider, 'blocked')).toBe(false)
  })
  expect(screen.result.current.setupConversation.model).toBe(before)
  expect(remember).not.toHaveBeenCalled()
  expect(input.dialog.toast).not.toHaveBeenCalled()
})

it('preserves the warning when saving a new-chat preference fails after local selection', async () => {
  jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockRejectedValue(new Error('disk unavailable'))
  const input = options()
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  await act(async () => {
    expect(screen.result.current.switchSetupModel('model-b')).toBe(true)
    await Promise.resolve()
  })
  expect(screen.result.current.setupConversation.model).toBe('model-b')
  expect(input.dialog.toast).toHaveBeenCalledTimes(1)
  expect(input.dialog.toast).toHaveBeenCalledWith({ title: 'chat.preferredModelSaveFailed', tone: 'amber' })
})

it('cannot select a setup model without an available provider', async () => {
  const input = options([])
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  expect(screen.result.current.switchSetupModel('model-b')).toBe(false)
  expect(input.dialog.toast).not.toHaveBeenCalled()
})

it('preserves a model beyond both samples when creating a new chat', async () => {
  jest.spyOn(useSettingsStore.getState(), 'rememberPreferredModel').mockResolvedValue(undefined)
  jest.spyOn(useChatStore.getState(), 'select').mockImplementation(() => undefined)
  const gateway = {
    ...provider,
    models: Array.from({ length: 213 }, (_, index) => `supplier/model-${index}`),
  }
  const selectedModel = gateway.models[200]!
  const input = options([gateway])
  input.createConversation.mockReturnValue('large-catalog-selection')
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))

  await act(() => {
    expect(screen.result.current.switchSetupProviderModel(gateway, selectedModel)).toBe(true)
  })
  expect(screen.result.current.setupConversation.model).toBe(selectedModel)

  await act(async () => {
    await screen.result.current.submitSetup('hello', [])
  })
  expect(input.createConversation).toHaveBeenCalledWith(gateway.id, selectedModel)
})

const setupText = 'Compare the examples from the saved notes.'
const setupDocument: Attachment = { id: 'saved-notes', savedDocumentId: 'notes', name: 'Saved notes.txt',
  type: 'text', uri: '', mimeType: 'text/plain', size: 0 }

it('reports a configuration block without queueing another copy of a Composer-owned draft', async () => {
  const input = options([])
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))

  await act(async () => {
    expect(await screen.result.current.submitSetup(setupText, [setupDocument], 'composer-config')).toBe(false)
  })

  expect(input.createConversation).not.toHaveBeenCalled()
  expect(input.applyQuickStartDraft).not.toHaveBeenCalled()
  expect(input.dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.noProviderConnected' }))
})

it.each(['not admitted', 'navigated away', 'rejected', 'admitted'] as const)('reports whether the Home turn was accepted: %s', async outcome => {
  const input = options()
  const state = useChatStore.getState()
  const id = 'first-turn'
  const draftSubmissionId = 'composer-first-turn'
  const onCommitted = jest.fn()
  const rejection = new Error('fixture: attachment capture rejected')
  const select = jest.fn()
  let currentState = state
  jest.spyOn(useChatStore, 'getState').mockImplementation(() => currentState)
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  const draft = { ...screen.result.current.setupConversation, id, messages: [] }
  input.createConversation.mockImplementation(() => {
    currentState = { ...state, select, currentId: id, conversations: [draft], draftConversationIds: new Set([id]) }
    return id
  })
  jest.mocked(sendConversationMessage).mockImplementationOnce(async message => {
    message.onUserMessageCommitted?.('not-this-submission')
    expect(onCommitted).not.toHaveBeenCalled()
    if (outcome === 'rejected') throw rejection
    if (outcome === 'navigated away') {
      currentState = { ...currentState, currentId: 'other-conversation', conversations: [], draftConversationIds: new Set() }
    } else if (outcome === 'admitted') {
      currentState = { ...currentState, draftConversationIds: new Set(), conversations: [{ ...draft, messages: [{
        id: draftSubmissionId, role: 'user', content: setupText, timestamp: 100, status: 'done',
      }] }] }
      message.onUserMessageCommitted?.(draftSubmissionId)
      expect(onCommitted).toHaveBeenCalledTimes(1)
      message.onUserMessageCommitted?.(draftSubmissionId)
      message.onUserMessageCommitted?.('not-this-submission')
    }
  })

  await act(async () => {
    const sending = screen.result.current.submitSetup(setupText, [setupDocument], draftSubmissionId, onCommitted)
    if (outcome === 'rejected') await expect(sending).rejects.toBe(rejection)
    else await expect(sending).resolves.toBe(outcome === 'admitted' ? undefined : false)
  })

  expect(onCommitted).toHaveBeenCalledTimes(outcome === 'admitted' ? 1 : 0)
  expect(sendConversationMessage).toHaveBeenCalledWith(expect.objectContaining({ content: setupText,
    attachments: [setupDocument], draftSubmissionId }))
  expect(select.mock.calls).toEqual(outcome === 'not admitted' || outcome === 'rejected' ? [[null]] : [])
  expect(input.applyQuickStartDraft).not.toHaveBeenCalled()
})

it.each(['commit failed', 'reply startup failed'] as const)('does not confuse a Home message write with reply startup: %s', async outcome => {
  const input = options()
  const state = useChatStore.getState()
  const id = 'first-turn-receipt'
  const submissionId = 'composer-first-turn-receipt'
  const failure = new Error(outcome === 'commit failed' ? 'fixture: disk full' : 'fixture: cannot read workflow definitions')
  const select = jest.fn()
  const setError = jest.fn()
  let currentState = { ...state, select, setError }
  let committed: Conversation | undefined
  let finishWrite!: () => void
  let writeStarted!: () => void
  const writing = new Promise<void>(resolve => { finishWrite = resolve })
  const started = new Promise<void>(resolve => { writeStarted = resolve })
  jest.spyOn(useChatStore, 'getState').mockImplementation(() => currentState)
  const screen = await renderHook(() => useChatSetupWorkspaceState(input))
  const draft = { ...screen.result.current.setupConversation, id, messages: [] }
  input.createConversation.mockImplementation(() => {
    currentState = { ...currentState, currentId: id, conversations: [draft], draftConversationIds: new Set([id]) }
    return id
  })
  const dispatchLegacyMessage = jest.fn(async () => { throw failure })
  const controller = createConversationMessageController({
    createMessageId: () => 'unexpected-id', normalizeContent: text => text.trim(), now: () => 100,
    estimateTextTokens: () => 1, buildEstimatedUsage: () => ({} as never), dispatchLegacyMessage,
    prepareAttachments: items => captureConversationTextAttachments(items, async documentId => ({
      schema: 'islemind.document-attachment.v1', documentId, revision: 'r2',
      title: setupDocument.name, text: 'Saved notes', updatedAt: 50,
    })),
    store: {
      async commitUserMessage(_id, message) {
        writeStarted()
        await writing
        if (outcome === 'commit failed') throw failure
        committed = { ...draft, messages: [message] }
        currentState = { ...currentState, conversations: [committed], draftConversationIds: new Set() }
        return committed
      },
      getConversation: () => currentState.conversations[0], getPendingHistoryRemoval: () => undefined, setError,
    },
  })
  jest.mocked(sendConversationMessage).mockImplementationOnce(controller.send)

  await act(async () => {
    const sending = screen.result.current.submitSetup(setupText, [setupDocument], submissionId)
    const settled = sending.then(result => result, (error: unknown) => error)
    await started
    expect(currentState.draftConversationIds.has(id)).toBe(true)
    expect(currentState.conversations).toEqual([draft])
    expect(committed).toBeUndefined()
    expect(dispatchLegacyMessage).not.toHaveBeenCalled()
    finishWrite()
    expect(await settled).toBe(outcome === 'commit failed' ? failure : undefined)
  })

  expect(input.applyQuickStartDraft).not.toHaveBeenCalled()
  if (outcome === 'commit failed') {
    expect(select.mock.calls).toEqual([[null]])
    expect(committed).toBeUndefined()
    expect(dispatchLegacyMessage).not.toHaveBeenCalled()
    expect(setError.mock.calls).toEqual([[null]])
  } else {
    expect(select).not.toHaveBeenCalled()
    expect(dispatchLegacyMessage).toHaveBeenCalledTimes(1)
    expect(committed?.messages).toEqual([expect.objectContaining({ id: submissionId, role: 'user', content: setupText,
      attachments: [expect.objectContaining({ textSnapshot: expect.objectContaining({ documentId: setupDocument.savedDocumentId }) })] })])
    expect(setError).toHaveBeenLastCalledWith(expect.stringContaining('chat.replyStartFailedAfterSave'))
  }
})

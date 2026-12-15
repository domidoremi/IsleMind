import type { Conversation } from '@/types/chatContracts'
import { getModelConfig } from '@/types/modelCatalog'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import { bindConversationStorePersistence, releaseConversationStorePersistence } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { lockConversation, resetConversationLocksForTests } from '@/services/conversationLock'
import { clearActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
import { useChatStore } from './chatStore'
import { useSettingsStore } from './settingsStore'

jest.mock('./settingsStore', () => ({ useSettingsStore: { getState: () => mockSettingsState } }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('yaml', () => ({ parseDocument: () => { throw new Error('Model selection must not parse Skills') } }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({ cancelAllConversationAssistantDetachedWork: jest.fn(), cancelConversationAssistantDetachedWork: jest.fn() }))

const mockSettingsState = {
  settings: { defaultTemperature: 0.2, defaultMaxTokens: 128 },
  providers: [{ id: 'p', type: 'openai' as const, name: 'P', apiKey: '', models: ['gpt-4o', 'gpt-4o-mini'], enabled: true }],
  rememberPreferredModel: jest.fn(async () => undefined),
}

function skillSwitchOptions() {
  const fields = {
    skillIds: ['review'], systemPrompt: 'Review this', enabledTools: ['app_info'], knowledgeSources: ['doc'],
    providerId: 'p', model: ' gpt-4o ', temperature: -1, maxTokens: 100000,
  }
  return { rememberPreference: false, skillUpdates: {
    ...fields, skillSnapshot: { ...fields, names: ['Review'], variables: { topic: 'code' } },
    generationParameterOverrides: { temperature: true, maxTokens: true },
  } }
}

describe('explicit Chat model preference saves', () => {
  let persistence: ConversationStorePersistencePort
  let saveRecord: jest.Mock
  let source: Conversation

  beforeEach(() => {
    mockSettingsState.rememberPreferredModel.mockReset().mockResolvedValue(undefined)
    source = { id: 'c', title: 'History', providerId: null, model: null, systemPrompt: '', temperature: 0.2, maxTokens: 128, createdAt: 1, updatedAt: 1,
      messages: [{ id: 'a', role: 'assistant', content: 'Unknown historical identity', status: 'done', timestamp: 1 }] }
    saveRecord = jest.fn(async () => undefined)
    persistence = { loadHistoryPage: async () => ({ rows: [], hasMore: false }), loadRecord: async () => source,
      saveRecord, deleteRecord: jest.fn(async () => undefined), replaceRecords: jest.fn(), readActiveSelection: async () => null, writeActiveSelection: jest.fn(async () => undefined) }
    bindConversationStorePersistence(persistence)
    useChatStore.setState({ conversations: [source], currentId: 'c', draftConversationIds: new Set(), error: null })
  })
  afterEach(() => { releaseConversationStorePersistence(persistence); resetConversationLocksForTests(); clearActiveStream('c') })

  it('binds only on explicit selection, retains history and uses the full record save', async () => {
    expect(useChatStore.getState().switchConversationModel('c', 'p', 'gpt-4o')).toBe(true)
    await Promise.resolve()
    expect(useChatStore.getState().conversations[0]).toMatchObject({ providerId: 'p', model: 'gpt-4o', providerModelMode: 'manual' })
    expect(saveRecord).toHaveBeenCalledTimes(1)
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
    expect(saveRecord.mock.calls[0][0].messages[0].providerId).toBeUndefined()
    expect(useSettingsStore.getState().rememberPreferredModel).toHaveBeenCalledWith('p', 'gpt-4o')
  })
  it('does not remember a skill-applied preference or touch locked runs', () => {
    expect(useChatStore.getState().switchConversationModel('c', 'p', 'gpt-4o', { rememberPreference: false })).toBe(true)
    expect(mockSettingsState.rememberPreferredModel).not.toHaveBeenCalled()
    const release = lockConversation('c')
    expect(useChatStore.getState().switchConversationModel('c', 'p', 'gpt-4o-mini')).toBe(false)
    release()
    expect(useChatStore.getState().conversations[0].model).toBe('gpt-4o')
  })
  it('saves the skill and normalized model together while preserving the original skill snapshot', async () => {
    useChatStore.setState({ conversations: [{
      ...source, providerId: 'p', model: 'gpt-4o-mini', topP: 0.7, generationParameterOverrides: { topP: true },
      routingPlan: { schema: 'islemind.model-routing-plan.v1', id: 'old', name: 'Old', mode: 'fixed',
        primary: { providerId: 'p', model: 'gpt-4o-mini' }, crossProvider: 'ask' },
      resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', tools: 'none', knowledge: 'none' },
    }] })
    expect(useChatStore.getState().switchConversationModel('c', 'p', ' gpt-4o ', skillSwitchOptions())).toBe(true)
    await Promise.resolve()
    expect(saveRecord).toHaveBeenCalledTimes(1)
    for (const record of [useChatStore.getState().conversations[0], saveRecord.mock.calls[0][0]]) {
      expect(record).toMatchObject({
        ...skillSwitchOptions().skillUpdates, model: 'gpt-4o', providerModelMode: 'manual', messages: source.messages,
        temperature: 0, maxTokens: getModelConfig('gpt-4o', 'openai').maxOutputTokens, topP: 0.7,
        generationParameterOverrides: { temperature: true, maxTokens: true, topP: true },
        resourceScopeOverride: { tools: 'selected', knowledge: 'selected' },
      })
      expect(record.routingPlan).toBeUndefined()
    }
    expect(mockSettingsState.rememberPreferredModel).not.toHaveBeenCalled()
  })
  it.each(['model', 'skill'] as const)('does not change the conversation or cancel an active reply on %s selection', async selection => {
    const controller = new AbortController()
    setActiveStream('c', { controller, messageId: 'a' })
    const original = { ...source }
    const options = selection === 'skill' ? skillSwitchOptions() : undefined
    expect(useChatStore.getState().switchConversationModel('c', 'p', 'gpt-4o', options)).toBe(false)
    await Promise.resolve()
    expect(controller.signal.aborted).toBe(false)
    expect(useChatStore.getState().conversations[0]).toBe(source)
    expect(source).toEqual(original)
    expect(mockSettingsState.rememberPreferredModel).not.toHaveBeenCalled()
    expect(saveRecord).not.toHaveBeenCalled()
  })
  it('keeps drafts unsaved and surfaces global save failure without reverting the selected preference', async () => {
    useChatStore.setState({ draftConversationIds: new Set(['c']) })
    mockSettingsState.rememberPreferredModel.mockRejectedValueOnce(new Error('settings unavailable'))
    useChatStore.getState().switchConversationModel('c', 'p', 'gpt-4o')
    await Promise.resolve()
    expect(saveRecord).not.toHaveBeenCalled()
    expect(useChatStore.getState().conversations[0].model).toBe('gpt-4o')
    expect(useChatStore.getState().error).toBe('chat.preferredModelSaveFailed')
  })
  it('reports a failed Conversation save instead of replacing or dropping history', async () => {
    saveRecord.mockRejectedValueOnce(new Error('disk full'))
    useChatStore.getState().switchConversationModel('c', 'p', 'gpt-4o')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(useChatStore.getState().error).toBe('storage.sqliteSyncFailed')
    expect(useChatStore.getState().conversations[0].messages).toBe(source.messages)
    expect(persistence.replaceRecords).not.toHaveBeenCalled()
  })
})

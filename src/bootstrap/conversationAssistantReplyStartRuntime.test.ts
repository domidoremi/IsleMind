import type { BoundConversation } from '@/types/chatContracts'
import type { useChatStore } from '@/store/chatStore'
import { loadProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

jest.mock('./applicationAssistantRuntime', () => ({ applicationAssistantRuntime: {} }))

const chat: BoundConversation = {
  id: 'versions', title: 'Answers', providerId: 'preferred', model: 'first',
  systemPrompt: '', temperature: 0.7, topP: 0.8, topK: 8, maxTokens: 1024, createdAt: 1, updatedAt: 3,
  messages: [
    { id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 },
    { id: 'a', role: 'assistant', content: 'First', status: 'done', timestamp: 2 },
    { id: 'b', role: 'assistant', content: 'Second', status: 'done', timestamp: 3, answerVersionOf: 'a' },
  ],
}

type ChatStore = ReturnType<typeof useChatStore.getState>

async function stopDuringAdmission(options: {
  outcome: 'cancelled' | 'ready'
  beforeRetry?: (store: ChatStore) => Promise<void>
  afterStop?: (store: ChatStore, retryId: string) => void | Promise<void>
}) {
  const fixture = await loadProviderAdmissionStoreFixture()
  const { useChatStore } = require('@/store/chatStore') as typeof import('@/store/chatStore')
  const persistence = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as
    typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
  const { conversationStorePersistence } = require('./conversationStorePersistence') as typeof import('./conversationStorePersistence')
  const { stopConversationMessage } = require('@/presentation/features/conversations/conversationControlCommand') as
    typeof import('@/presentation/features/conversations/conversationControlCommand')
  const { conversationProviderAdmissionRuntime } = require('./conversationProviderAdmissionRuntime') as typeof import('./conversationProviderAdmissionRuntime')
  const { conversationAssistantReplyStartRuntime } = require('./conversationAssistantReplyStartRuntime') as typeof import('./conversationAssistantReplyStartRuntime')
  const { getModelConfig } = require('@/types/modelCatalog') as typeof import('@/types/modelCatalog')
  const { conversationAnswerGroups } = require('@/modules/conversations') as typeof import('@/modules/conversations')
  const provider = { id: 'alternate', name: 'Alternate', type: 'openai' as const, apiKey: '', enabled: true, models: ['second'] }
  fixture.useSettingsStore.setState({ providers: [provider] })
  persistence.bindConversationStorePersistence(conversationStorePersistence)
  const admission = jest.spyOn(conversationProviderAdmissionRuntime, 'admitConversation')
  try {
    await conversationStorePersistence.saveRecord(chat)
    useChatStore.setState({ conversations: [chat], currentId: chat.id })
    const store = useChatStore.getState()
    await options.beforeRetry?.(store)
    admission.mockImplementationOnce(async ({ conversation, signal }) => {
      const retry = conversation.messages.at(-1)!
      expect(retry).toMatchObject({ status: 'streaming', answerVersionOf: 'a' })
      await stopConversationMessage(chat.id)
      expect(signal.aborted).toBe(true)
      await options.afterStop?.(store, retry.id)
      if (options.outcome === 'cancelled') return { kind: 'cancelled' }
      return {
        kind: 'ready', provider, executionModel: 'second', upstreamModel: 'second', modelConfig: getModelConfig('second'),
        conversation: { ...conversation, providerId: chat.providerId, model: chat.model,
          temperature: 0.4, topP: 0.6, topK: undefined, maxTokens: 768 },
      }
    })
    await expect(conversationAssistantReplyStartRuntime.start({ conversationId: chat.id, answerVersionOf: 'b' }))
      .resolves.toMatchObject({ kind: 'terminal', stage: 'provider_admission', outcome: { kind: 'cancelled' } })
    const saved = (await persistence.loadConversationRecord(chat.id))!
    expect(fixture.effects.streamWire).not.toHaveBeenCalled()
    expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    expect(saved.messages.map(row => [row.id, row.status])).toEqual(store.getCurrent()!.messages.map(row => [row.id, row.status]))
    return { saved, selected: conversationAnswerGroups(saved).at(-1)?.selected.id }
  } finally {
    admission.mockRestore()
    persistence.releaseConversationStorePersistence(conversationStorePersistence)
    await fixture.close()
  }
}

it('reopens the answer selected after stop even if cancelled admission saves last', async () => {
  const { saved, selected } = await stopDuringAdmission({
    outcome: 'cancelled', afterStop: store => store.selectAnswerVersion(chat.id, 'a'),
  })
  expect(selected).toBe('a')
  expect(saved.messages.at(-1)?.status).toBe('cancelled')
})

it('persists the new answer root without restoring a deleted selection', async () => {
  const { saved, selected } = await stopDuringAdmission({
    outcome: 'cancelled',
    beforeRetry: store => store.selectAnswerVersion(chat.id, 'a'),
    afterStop: store => store.removeMessage(chat.id, 'a'),
  })
  expect(selected).toBe('b')
  expect(saved.messages.at(-1)?.answerVersionOf).toBe('b')
})

it('skips the admission write after the retry itself was removed', async () => {
  const { saved } = await stopDuringAdmission({
    outcome: 'ready', afterStop: (store, id) => store.removeMessage(chat.id, id),
  })
  expect(saved.messages.map(row => row.id)).toEqual(['question', 'a', 'b'])
  expect(saved.maxTokens).toBe(1024)
})

it('keeps the newly selected model and resources when an older ready result arrives', async () => {
  const { saved } = await stopDuringAdmission({
    outcome: 'ready',
    afterStop(store) {
      expect(store.switchConversationModel(chat.id, 'alternate', 'second', { rememberPreference: false })).toBe(true)
      expect(store.updateConversation(chat.id, { knowledgeSources: ['new-source'] })).toBe(true)
    },
  })
  expect(saved).toMatchObject({ providerId: 'alternate', model: 'second', providerModelMode: 'manual', knowledgeSources: ['new-source'] })
})

it('never replaces a newer output limit with an older normalized value', async () => {
  const { saved } = await stopDuringAdmission({
    outcome: 'ready',
    afterStop(store) { expect(store.updateConversation(chat.id, { maxTokens: 512 })).toBe(true) },
  })
  expect(saved.maxTokens).toBe(512)
})

it('still saves normalized parameters without adopting the temporary fallback', async () => {
  const { saved } = await stopDuringAdmission({ outcome: 'ready' })
  expect(saved.messages.at(-1)?.status).toBe('cancelled')
  expect(saved).toMatchObject({ providerId: 'preferred', model: 'first', temperature: 0.4, topP: 0.6, maxTokens: 768 })
  expect(saved.topK).toBeUndefined()
})

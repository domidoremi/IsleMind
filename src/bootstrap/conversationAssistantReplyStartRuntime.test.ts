import type { Attachment, BoundConversation } from '@/types/chatContracts'
import type { useChatStore } from '@/store/chatStore'
import { loadProviderAdmissionStoreFixture, type ProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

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

async function withStoredChat<Result>(
  run: (store: ChatStore, fixture: ProviderAdmissionStoreFixture) => Promise<Result>,
  attachments?: Attachment[],
) {
  const fixture = await loadProviderAdmissionStoreFixture()
  const { useChatStore } = require('@/store/chatStore') as typeof import('@/store/chatStore')
  const persistence = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as
    typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
  const { conversationStorePersistence } = require('./conversationStorePersistence') as typeof import('./conversationStorePersistence')
  persistence.bindConversationStorePersistence(conversationStorePersistence)
  try {
    await conversationStorePersistence.saveRecord(chat)
    const current = attachments ? { ...chat, messages: chat.messages.map(message =>
      message.id === 'question' ? { ...message, attachments } : message) } : chat
    useChatStore.setState({ conversations: [current], currentId: chat.id })
    return await run(useChatStore.getState(), fixture)
  } finally {
    persistence.releaseConversationStorePersistence(conversationStorePersistence)
    await fixture.close()
  }
}

type AdmissionOptions = {
  outcome: 'cancelled' | 'ready'
  beforeRetry?: (store: ChatStore) => Promise<void>
  afterStop?: (store: ChatStore, retryId: string) => void | Promise<void>
}

function stopDuringAdmission(options: AdmissionOptions) {
  return withStoredChat((store, fixture) => retryAndStop(store, fixture, options))
}

async function retryAndStop(store: ChatStore, fixture: ProviderAdmissionStoreFixture, options: AdmissionOptions) {
  const persistence = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as
    typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
  const { stopConversationMessage } = require('@/presentation/features/conversations/conversationControlCommand') as
    typeof import('@/presentation/features/conversations/conversationControlCommand')
  const { conversationProviderAdmissionRuntime } = require('./conversationProviderAdmissionRuntime') as typeof import('./conversationProviderAdmissionRuntime')
  const { conversationAssistantReplyStartRuntime } = require('./conversationAssistantReplyStartRuntime') as typeof import('./conversationAssistantReplyStartRuntime')
  const { getModelConfig } = require('@/types/modelCatalog') as typeof import('@/types/modelCatalog')
  const { conversationAnswerGroups } = require('@/modules/conversations') as typeof import('@/modules/conversations')
  const provider = { id: 'alternate', name: 'Alternate', type: 'openai' as const, apiKey: '', enabled: true, models: ['second'] }
  fixture.useSettingsStore.setState({ providers: [provider] })
  const admission = jest.spyOn(conversationProviderAdmissionRuntime, 'admitConversation')
  try {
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
  }
}

it.each(['newer', 'removed', 'edited while saving', 'placeholder removed', 'completed', 'replaced handle', 'renamed'] as const)(
  'keeps the original question bound through provider admission (%s)', async change => {
    await withStoredChat(async (store, fixture) => {
      const { conversationAssistantReplyStartRuntime } = require('./conversationAssistantReplyStartRuntime') as typeof import('./conversationAssistantReplyStartRuntime')
      const { conversationProviderAdmissionRuntime } = require('./conversationProviderAdmissionRuntime') as typeof import('./conversationProviderAdmissionRuntime')
      const { conversationAssistantPlainChatHandoffRuntime } = require('./conversationAssistantPlainChatHandoffRuntime') as typeof import('./conversationAssistantPlainChatHandoffRuntime')
      const { getModelConfig } = require('@/types/modelCatalog') as typeof import('@/types/modelCatalog')
      const { getActiveStream, setActiveStream } = require('@/services/chatStreamLifecycle') as typeof import('@/services/chatStreamLifecycle')
      const { stopConversationMessage } = require('@/presentation/features/conversations/conversationControlCommand') as typeof import('@/presentation/features/conversations/conversationControlCommand')
      const { loadConversationRecord } = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
      const { listConversationTaskActivities } = require('@/modules/tasks') as typeof import('@/modules/tasks')
      const provider = { id: 'preferred', name: 'Preferred', type: 'openai' as const, apiKey: '', enabled: true, models: ['first'] }
      fixture.useSettingsStore.setState({ providers: [provider] })
      const handoff = jest.spyOn(conversationAssistantPlainChatHandoffRuntime, 'handoff').mockResolvedValue({ kind: 'cancelled' })
      const admission = jest.spyOn(conversationProviderAdmissionRuntime, 'admitConversation')
      const replacement = new AbortController()
      let replyId = ''
      let originalSignal: AbortSignal | undefined
      try {
        admission.mockImplementationOnce(async ({ conversation, signal }) => {
          originalSignal = signal
          replyId = conversation.messages.at(-1)!.id
          if (change === 'newer') await store.addMessage(chat.id, { ...chat.messages[0], id: 'other', content: 'Another question' })
          if (change === 'removed') store.removeMessage(chat.id, 'question')
          if (change === 'placeholder removed') store.removeMessage(chat.id, replyId)
          if (change === 'completed') store.updateMessage(chat.id, replyId, { status: 'done', content: 'Already answered' })
          if (change === 'replaced handle') setActiveStream(chat.id, { controller: replacement, messageId: replyId })
          if (change === 'renamed') store.updateConversation(chat.id, { title: 'Renamed' })
          if (change === 'edited while saving') {
            fixture.hooks.beforeSql = async () => {
              fixture.hooks.beforeSql = undefined
              store.updateMessage(chat.id, 'question', { content: 'Changed question' })
            }
          }
          return { kind: 'ready', provider, upstreamModel: 'first', modelConfig: getModelConfig('first'),
            conversation: { ...conversation, providerId: provider.id, model: 'first' } }
        })
        const result = await conversationAssistantReplyStartRuntime.start({ conversationId: chat.id, answerVersionOf: 'b' })
        expect(replyId).not.toBe('')
        if (change === 'renamed') {
          expect(handoff).toHaveBeenCalledTimes(1)
          expect(store.getCurrent()?.title).toBe('Renamed')
          return
        }
        expect(handoff).not.toHaveBeenCalled()
        expect(result).toMatchObject({ kind: 'terminal', stage: 'provider_admission', outcome: { kind: 'cancelled' } })
        expect(originalSignal?.aborted).toBe(true)
        const activity = listConversationTaskActivities().find(item => item.messageId === replyId)
        if (change === 'replaced handle') {
          expect(getActiveStream(chat.id)?.controller).toBe(replacement)
          expect(replacement.signal.aborted).toBe(false)
          expect(activity?.status).toBe('running')
          expect(store.getCurrent()?.messages.at(-1)?.responseLifecycle?.stage).toBe('preparing')
          return
        }
        expect(getActiveStream(chat.id)).toBeUndefined()
        expect(activity?.status).toBe(change === 'completed' ? 'done' : 'cancelled')
        const saved = (await loadConversationRecord(chat.id))!
        const answer = saved.messages.find(message => message.id === replyId)
        if (change === 'placeholder removed') expect(answer).toBeUndefined()
        else if (change === 'completed') expect(answer).toMatchObject({ status: 'done', content: 'Already answered' })
        else expect(answer?.status).toBe('cancelled')
        const questions = saved.messages.filter(message => message.role === 'user').map(message => message.content)
        expect(questions).toEqual(change === 'newer' ? ['Question', 'Another question']
          : change === 'removed' ? [] : change === 'edited while saving' ? ['Changed question'] : ['Question'])
        expect(fixture.effects.streamWire).not.toHaveBeenCalled()
        expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
      } finally {
        if (getActiveStream(chat.id)) await stopConversationMessage(chat.id)
        if (replyId) await store.flushStreamingMessage(chat.id, replyId)
        admission.mockRestore()
        handoff.mockRestore()
      }
    })
  },
)

it.each(['cancelled', 'aborted', 'failed', 'deleted', 'completed'] as const)('settles the %s model lookup before reopening the conversation', async outcome => {
  await withStoredChat(async (store, fixture) => {
    const { conversationAssistantReplyStartRuntime } = require('./conversationAssistantReplyStartRuntime') as typeof import('./conversationAssistantReplyStartRuntime')
    const { getActiveStream } = require('@/services/chatStreamLifecycle') as typeof import('@/services/chatStreamLifecycle')
    const { stopConversationMessage } = require('@/presentation/features/conversations/conversationControlCommand') as typeof import('@/presentation/features/conversations/conversationControlCommand')
    const { loadConversationRecord } = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
    const { listConversationTaskActivities } = require('@/modules/tasks') as typeof import('@/modules/tasks')
    const { useChatStreamingStore } = require('@/store/chatStreamingStore') as typeof import('@/store/chatStreamingStore')
    const failure = new Error('fixture lookup unavailable')
    const lookup = jest.spyOn(fixture.resolution, 'resolvePreferred')
    let replyId = ''
    lookup.mockImplementationOnce(async () => {
      replyId = store.getCurrent()!.messages.at(-1)!.id
      if (outcome === 'failed') throw failure
      if (outcome === 'aborted') throw Object.assign(new Error(), { name: 'AbortError' })
      if (outcome === 'deleted') store.removeMessage(chat.id, replyId)
      if (outcome === 'completed') {
        store.updateMessage(chat.id, replyId, { status: 'done', content: 'Existing reply' })
        return { kind: 'blocked' as const, reason: 'offline' as const }
      }
      return { kind: 'cancelled' as const }
    })
    try {
      const started = conversationAssistantReplyStartRuntime.start({ conversationId: chat.id, answerVersionOf: 'b' })
      if (outcome === 'failed') await expect(started).rejects.toBe(failure)
      else await expect(started).resolves.toMatchObject({ kind: 'terminal', stage: 'provider_admission', outcome: { kind: 'cancelled' } })
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(replyId).not.toBe('')
      const reply = store.getCurrent()!.messages.find(item => item.id === replyId)
      if (outcome === 'deleted') expect(reply).toBeUndefined()
      else if (outcome === 'completed') expect(reply).toMatchObject({ status: 'done', content: 'Existing reply' })
      else {
        expect(reply?.status).toBe(outcome === 'failed' ? 'error' : 'cancelled')
        expect(reply?.content).not.toContain(failure.message)
      }
      expect(getActiveStream(chat.id)).toBeUndefined()
      expect(useChatStreamingStore.getState().activeStreams.has(`${chat.id}:${replyId}`)).toBe(false)
      expect(listConversationTaskActivities().find(item => item.messageId === replyId)?.status)
        .toBe(outcome === 'failed' ? 'failed' : outcome === 'completed' ? 'done' : 'cancelled')
      const saved = await loadConversationRecord(chat.id)
      if (outcome === 'deleted') expect(saved?.messages.map(item => item.id)).toEqual(['question', 'a', 'b'])
      else expect(saved?.messages.at(-1)).toMatchObject({ id: replyId, status: reply?.status })
      expect(fixture.effects.streamWire).not.toHaveBeenCalled()
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
    } finally {
      lookup.mockRestore()
      if (getActiveStream(chat.id)) await stopConversationMessage(chat.id)
      if (replyId) await store.flushStreamingMessage(chat.id, replyId)
    }
  })
})

function liveAttachments(): Attachment[] {
  const image: Attachment = { id: 'image', type: 'image', name: 'example.png', uri: 'file:///fixture/example.png',
    base64: 'YWJj', mimeType: 'image/png', size: 3 }
  return [
    image,
    { ...image, id: 'content', uri: 'content://fixture/image' },
    { ...image, id: 'remote', uri: 'https://example.invalid/image.png' },
    { id: 'saved-document:doc', type: 'text', name: 'Note', uri: '', mimeType: 'text/plain', size: 18,
      textSnapshot: { schema: 'islemind.document-attachment.v1', documentId: 'doc', revision: 'rev',
        title: 'Note', text: 'Synthetic snapshot', updatedAt: 1 } },
  ]
}

function expectTransientPayloadsOnlyInMemory(store: ChatStore, fixture: ProviderAdmissionStoreFixture) {
  const attachments = liveAttachments()
  expect(store.getCurrent()!.messages[0].attachments).toEqual(attachments)
  const row = fixture.native.prepare('SELECT messageJson FROM conversation_message_records WHERE conversationId = ? AND id = ?')
    .get(chat.id, 'question')
  expect(JSON.parse(row.messageJson).attachments).toEqual([
    { ...attachments[0], uri: '', base64: undefined },
    { ...attachments[1], uri: '', base64: undefined },
    { ...attachments[2], base64: undefined },
    attachments[3],
  ])
}

it.each(['ready', 'cancelled'] as const)('keeps attachment payloads out of SQLite after %s admission', async outcome => {
  await withStoredChat(async (store, fixture) => {
    const { saved } = await retryAndStop(store, fixture, { outcome })
    expect(saved.maxTokens).toBe(outcome === 'ready' ? 768 : 1024)
    expectTransientPayloadsOnlyInMemory(store, fixture)
  }, liveAttachments())
})

it('reopens an interrupted retry without resending an incomplete turn or adding another attempt', async () => {
  await withStoredChat(async (store, fixture) => {
    const { useChatStore } = require('@/store/chatStore') as typeof import('@/store/chatStore')
    const { retryConversationMessage } = require('@/presentation/features/conversations/conversationControlCommand') as
      typeof import('@/presentation/features/conversations/conversationControlCommand')
    const { conversationProviderAdmissionRuntime } = require('./conversationProviderAdmissionRuntime') as typeof import('./conversationProviderAdmissionRuntime')
    const { saved } = await retryAndStop(store, fixture, { outcome: 'cancelled' })
    useChatStore.setState({ conversations: [] })
    await expect(store.ensureLoaded(chat.id)).resolves.toBe(true)
    const reopened = store.getCurrent()!
    expect(reopened.messages.map(message => message.id)).toEqual(saved.messages.map(message => message.id))
    const admission = jest.spyOn(conversationProviderAdmissionRuntime, 'admitConversation')
    try {
      await expect(retryConversationMessage(chat.id, saved.messages.at(-1)!.id)).rejects.toThrow('conversation_attachment_unavailable')
      expect(admission).not.toHaveBeenCalled()
      expect(fixture.effects.streamWire).not.toHaveBeenCalled()
      expect(fixture.effects.fallbackWire).not.toHaveBeenCalled()
      expect(store.getCurrent()).toBe(reopened)
    } finally { admission.mockRestore() }
  }, liveAttachments())
})

it('keeps attachment payloads out of SQLite when changing the conversation context threshold', async () => {
  await withStoredChat(async (store, fixture) => {
    const { conversationContextPolicyRevision } = require('@/modules/conversations') as typeof import('@/modules/conversations')
    const { saveConversationContextPolicy } = require('./conversationContextPolicyRuntime') as typeof import('./conversationContextPolicyRuntime')
    const result = await saveConversationContextPolicy(chat.id, {
      schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.7,
    }, conversationContextPolicyRevision(chat))
    expect(result.persisted).toBe(true)
    expectTransientPayloadsOnlyInMemory(store, fixture)
  }, liveAttachments())
})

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

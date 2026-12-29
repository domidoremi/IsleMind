import { act, renderHook } from '@testing-library/react-native'
import { captureConversationTextAttachments } from '@/modules/conversations'
import { createConversationMessageController, type ConversationMessageInput } from '@/presentation/features/conversations/conversationMessageController'
import { withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { Attachment, Conversation } from '@/types/chatContracts'
import { CONVERSATION_LOCK_REASON, lockConversation } from '@/services/conversationLock'
import { clearActiveStream, setActiveStream } from '@/services/chatStreamLifecycle'
import * as binding from '@/presentation/features/conversations/conversationMessageRuntimeBinding'

import { applyStreamingIntentDraft, createStreamingIntentDraft, sendActiveChatMessage, useChatStreamingSubmitActions, usePendingStreamingMessageDispatch } from './chatStreamingIntentActions'

const conversation: Conversation = {
  id: 'send-boundary', title: 'Draft recovery', providerId: 'unused', model: 'unused',
  systemPrompt: '', temperature: 0.7, maxTokens: 1024, messages: [], createdAt: 0, updatedAt: 0,
}

function createSendInput() {
  return {
    conversation,
    content: 'Keep this unsent draft',
    attachments: [],
    requestedOutput: 'reply' as const,
    scrollToLatestMessage: jest.fn(),
    sendMessage: jest.fn(async (input: ConversationMessageInput) => {
      input.onUserMessageCommitted?.(input.draftSubmissionId ?? 'committed-user-message')
    }),
  }
}

describe('active chat send acceptance', () => {
  it('rejects a newly locked conversation instead of reporting a successful send', async () => {
    const input = createSendInput()
    const unlock = lockConversation(conversation.id)
    try {
      // Composer clears the persisted draft only when this promise resolves.
      // A lock acquired after its last render must enter the recovery path.
      await expect(sendActiveChatMessage(input)).rejects.toThrow(CONVERSATION_LOCK_REASON)
      expect(input.sendMessage).not.toHaveBeenCalled()
      expect(input.scrollToLatestMessage).not.toHaveBeenCalled()
    } finally {
      unlock()
    }
    await expect(sendActiveChatMessage(input)).resolves.toBeUndefined()
    expect(input.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('forwards the accepted payload and scrolls only when sending is allowed', async () => {
    const input = createSendInput()
    await sendActiveChatMessage(input)
    expect(input.scrollToLatestMessage).toHaveBeenCalledWith(false, 0, { force: true, replacePending: true })
    expect(input.sendMessage).toHaveBeenCalledWith({
      conversation, content: input.content, attachments: input.attachments, requestedOutput: 'reply',
      onUserMessageCommitted: expect.any(Function),
    })
  })

  it('preserves a dispatch rejection for composer draft recovery', async () => {
    const input = createSendInput()
    const failure = new Error('storage unavailable')
    input.sendMessage.mockRejectedValue(failure)
    await expect(sendActiveChatMessage(input)).rejects.toBe(failure)
  })

  it('preserves a draft when sending resolves without its exact receipt', async () => {
    const input = createSendInput()
    input.sendMessage.mockImplementation(async ({ onUserMessageCommitted }) => { onUserMessageCommitted?.('wrong-id') })
    await expect(sendActiveChatMessage({ ...input, draftSubmissionId: 'composer-exact' })).resolves.toBe(false)
  })

  it('does not treat a feedback failure as a rejected saved message', async () => {
    const input = createSendInput()
    input.sendMessage.mockImplementation(async ({ onUserMessageCommitted }) => {
      onUserMessageCommitted?.('committed-user-message')
      throw new Error('fixture: reply preparation failed')
    })
    await expect(sendActiveChatMessage({ ...input, onReplyStartFailure: () => { throw new Error('fixture: feedback failed') } }))
      .resolves.toBeUndefined()
  })

  it('keeps the saved receipt without showing an old reply failure after restore', async () => {
    const input = createSendInput()
    const onReplyStartFailure = jest.fn()
    input.sendMessage.mockImplementation(async ({ onUserMessageCommitted }) => {
      onUserMessageCommitted?.('committed-user-message')
      await withConversationStoreRestore(async () => {})
      throw new Error('fixture: old reply startup failed')
    })
    await expect(sendActiveChatMessage({ ...input, onReplyStartFailure })).resolves.toBeUndefined()
    expect(onReplyStartFailure).not.toHaveBeenCalled()
  })
})

describe('guiding the active response', () => {
  afterEach(() => { clearActiveStream(conversation.id); jest.restoreAllMocks() })
  const build = (settle = jest.fn()) => ({
    conversationId: conversation.id, content: 'Focus on the conclusion', attachments: [], requestedOutput: 'reply' as const, settle,
  })
  it.each([true, false])('settles once after the runtime acknowledges the instruction (%s), without stopping or queuing', async accepted => {
    let resolve!: (ok: boolean) => void
    const send = jest.fn(() => new Promise<boolean>(done => { resolve = done }))
    const capture = jest.spyOn(binding, 'captureResponseSteeringRuntime').mockReturnValue(send)
    setActiveStream(conversation.id, { messageId: 'answer', controller: new AbortController() })
    const settle = jest.fn()
    const done = new Promise<void>(finish => settle.mockImplementation(() => finish()))
    const draft = createStreamingIntentDraft(build(settle))
    expect(capture).toHaveBeenCalledWith(conversation.id, 'answer')
    const input = { ...createSendInput(), draft, intent: 'guide' as const, getLatestConversation: () => conversation,
      stopStreaming: jest.fn(), setIntentDraft: jest.fn(), setPendingStreamingMessage: jest.fn() }
    expect(applyStreamingIntentDraft(input)).toBe(true)
    expect(applyStreamingIntentDraft(input)).toBe(false)
    expect(send.mock.calls).toEqual([[draft.content]])
    expect(settle).not.toHaveBeenCalled()
    resolve(accepted); await done
    expect(settle.mock.calls).toEqual([[accepted ? 'steered' : { error: new Error('streaming_guide_unavailable') }]])
    expect(input.stopStreaming).not.toHaveBeenCalled()
    expect(input.sendMessage).not.toHaveBeenCalled()
    expect(input.setPendingStreamingMessage).not.toHaveBeenCalled()
  })

  it('only offers plain text and never retargets a replaced, aborted or restored response', async () => {
    const send = jest.fn(async () => true)
    jest.spyOn(binding, 'captureResponseSteeringRuntime').mockReturnValue(send)
    expect(createStreamingIntentDraft(build()).steer).toBeUndefined()
    const controller = new AbortController()
    setActiveStream(conversation.id, { messageId: 'answer', controller })
    expect(createStreamingIntentDraft({ ...build(), attachments: [{} as Attachment] }).steer).toBeUndefined()
    expect(createStreamingIntentDraft({ ...build(), content: ' '.repeat(10) }).steer).toBeUndefined()
    expect(createStreamingIntentDraft({ ...build(), content: 'a'.repeat(8001) }).steer).toBeUndefined()
    const old = createStreamingIntentDraft(build())
    setActiveStream(conversation.id, { messageId: 'answer', controller })
    expect(await old.steer?.(old.content)).toBe(false)
    const stale = createStreamingIntentDraft(build())
    await withConversationStoreRestore(async () => {})
    expect(await stale.steer?.(stale.content)).toBe(false)
    const stopped = createStreamingIntentDraft(build())
    controller.abort()
    expect(await stopped.steer?.(stopped.content)).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('interrupt waits for durable cancellation', () => {
  afterEach(() => jest.useRealTimers())

  it.each([true, false])('sends the next draft only after Stop acknowledges success (%s)', async success => {
    jest.useFakeTimers()
    let finishStop!: (value: boolean) => void
    const stopped = new Promise<boolean>(resolve => { finishStop = resolve })
    const input = {
      conversation, draft: { conversationId: conversation.id, content: 'Next draft', attachments: [], requestedOutput: 'reply' as const, settle: jest.fn() },
      intent: 'interrupt' as const, getLatestConversation: () => conversation,
      stopStreaming: jest.fn(() => stopped), scrollToLatestMessage: jest.fn(),
      sendMessage: createSendInput().sendMessage, setIntentDraft: jest.fn(), setPendingStreamingMessage: jest.fn(),
    }
    expect(applyStreamingIntentDraft(input)).toBe(true)
    await jest.runAllTimersAsync()
    expect(input.sendMessage).not.toHaveBeenCalled()
    expect(input.draft.settle).not.toHaveBeenCalled()
    finishStop(success)
    await jest.runAllTimersAsync()
    expect(input.sendMessage).toHaveBeenCalledTimes(success ? 1 : 0)
    expect(input.draft.settle.mock.calls).toEqual([[success ? undefined : false]])
  })
})

describe('streaming input conversation ownership', () => {
  const queued = { conversationId: conversation.id, intent: 'queue' as const,
    content: 'Only send to the original conversation', attachments: [], requestedOutput: 'reply' as const }

  it('keeps the queued draft while a different conversation is selected, then sends on return', async () => {
    const sendMessage = jest.fn(async () => undefined)
    const props = { active: true, conversation: { ...conversation, id: 'another-chat' }, isStreaming: false,
      pendingStreamingMessage: queued, sendMessage, onApplyStarter: jest.fn(), setPendingStreamingMessage: jest.fn() }
    const { rerender } = await renderHook(usePendingStreamingMessageDispatch, { initialProps: props })
    expect(sendMessage).not.toHaveBeenCalled()
    expect(props.setPendingStreamingMessage).not.toHaveBeenCalled()
    await rerender({ ...props, conversation })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ conversation }))
  })

  it('does not dispatch the same queued draft again when effect dependencies change before its owner updates', async () => {
    const sendMessage = jest.fn(async () => undefined)
    const props = { active: true, conversation, isStreaming: false, pendingStreamingMessage: { ...queued },
      sendMessage, onApplyStarter: jest.fn(), setPendingStreamingMessage: jest.fn() }
    const { rerender } = await renderHook(usePendingStreamingMessageDispatch, { initialProps: props })
    await rerender({ ...props, conversation: { ...conversation } })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it.each(['guide', 'queue', 'interrupt'] as const)('rejects %s if its draft belongs to another conversation', intent => {
    const input = { conversation: { ...conversation, id: 'another-chat' }, draft: { ...queued, settle: jest.fn() }, intent,
      getLatestConversation: () => conversation, stopStreaming: jest.fn(),
      scrollToLatestMessage: jest.fn(), sendMessage: jest.fn(async () => undefined),
      setIntentDraft: jest.fn(), setPendingStreamingMessage: jest.fn() }
    expect(applyStreamingIntentDraft(input)).toBe(false)
    expect(input.stopStreaming).not.toHaveBeenCalled()
    expect(input.setPendingStreamingMessage).not.toHaveBeenCalled()
    expect(input.setIntentDraft).not.toHaveBeenCalled()
  })

  it('retains failed content after unmount without showing feedback in another screen', async () => {
    let reject!: (error: Error) => void
    const failed = new Promise<void>((_resolve, no) => { reject = no })
    const onApplyStarter = jest.fn()
    const onSendFailure = jest.fn()
    const props = { active: true, conversation, isStreaming: false, pendingStreamingMessage: { ...queued },
      sendMessage: () => failed, onApplyStarter, onSendFailure, setPendingStreamingMessage: jest.fn() }
    const { unmount } = await renderHook(usePendingStreamingMessageDispatch, { initialProps: props })
    await unmount()
    await act(async () => { reject(new Error('write failed')); await failed.catch(() => {}) })
    expect(onApplyStarter).toHaveBeenCalledWith(queued.content, [], true)
    expect(onSendFailure).not.toHaveBeenCalled()
  })
})

describe.each(['direct', 'queued', 'interrupt'] as const)('%s send receipt', mode => {
  it.each(['before commit', 'after commit'] as const)('distinguishes a failure %s', async phase => {
    const content = 'Continue the analysis of the saved note.'
    const attachments: Attachment[] = [{ id: 'selection-a', savedDocumentId: 'note-a', type: 'text', uri: '',
      name: 'Saved note.txt', size: 0, mimeType: 'text/plain' }]
    const request = { conversationId: conversation.id, content, attachments, requestedOutput: 'work-artifact' as const }
    const draftSubmissionId = 'composer-active-draft'
    const failure = new Error(phase === 'before commit' ? 'fixture: SQLite write failed' : 'fixture: reply preparation failed')
    let committed: Conversation | undefined
    const dispatchLegacyMessage = jest.fn(async () => { throw failure })
    const controller = createConversationMessageController({
      createMessageId: () => 'streaming-user-message', normalizeContent: text => text.trim(), now: () => 1,
      estimateTextTokens: () => 1, buildEstimatedUsage: () => ({} as never), dispatchLegacyMessage,
      prepareAttachments: items => captureConversationTextAttachments(items, async documentId => ({
        schema: 'islemind.document-attachment.v1', documentId, revision: 'r1', title: 'Saved note.txt', text: 'A note.', updatedAt: 1,
      })),
      store: {
        async commitUserMessage(_id, message) {
          if (phase === 'before commit') throw failure
          committed = { ...conversation, messages: [message] }
          return committed
        },
        getConversation: () => committed ?? conversation, getPendingHistoryRemoval: () => undefined, setError() {},
      },
    })
    const sendMessage = jest.fn(controller.send)
    const onApplyStarter = jest.fn()
    const onSendFailure = jest.fn()
    const onReplyStartFailure = jest.fn()
    const settle = jest.fn()
    const stopStreaming = jest.fn(async () => true)
    const pending = { ...request, intent: 'queue' as const, draftSubmissionId }
    if (mode === 'direct') {
      const { result } = await renderHook(() => useChatStreamingSubmitActions({ ...request, conversation, getLatestConversation: () => conversation,
        intentDraft: null, onReplyStartFailure, scrollToLatestMessage: jest.fn(), sendMessage,
        setIntentDraft: jest.fn(), setPendingStreamingMessage: jest.fn(), stopStreaming }))
      const sending = result.current.submit(content, attachments, draftSubmissionId)
      if (phase === 'before commit') await expect(sending).rejects.toBe(failure)
      else await expect(sending).resolves.toBeUndefined()
    } else if (mode === 'queued') {
      await renderHook(usePendingStreamingMessageDispatch, { initialProps: { active: true, conversation, isStreaming: false,
        pendingStreamingMessage: pending, onApplyStarter, onSendFailure, onReplyStartFailure, sendMessage,
        setPendingStreamingMessage: jest.fn() } })
      expect(onSendFailure).toHaveBeenCalledTimes(phase === 'before commit' ? 1 : 0)
    } else {
      await act(async () => {
        expect(applyStreamingIntentDraft({ conversation, draft: { ...request, draftSubmissionId, settle }, intent: 'interrupt', getLatestConversation: () => conversation,
          stopStreaming, onReplyStartFailure, sendMessage, scrollToLatestMessage: jest.fn(),
          setIntentDraft: jest.fn(), setPendingStreamingMessage: jest.fn() })).toBe(true)
      })
      expect(stopStreaming).toHaveBeenCalledWith(conversation.id)
      expect(settle.mock.calls).toEqual([[phase === 'before commit' ? { error: failure } : undefined]])
    }

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ conversation, content, attachments, draftSubmissionId }))
    expect(onReplyStartFailure.mock.calls).toEqual(phase === 'after commit' ? [[conversation.id]] : [])
    expect(onApplyStarter.mock.calls).toEqual(mode === 'queued' && phase === 'before commit' ? [[content, attachments, true]] : [])
    expect(dispatchLegacyMessage).toHaveBeenCalledTimes(phase === 'after commit' ? 1 : 0)
    if (phase === 'before commit') expect(committed).toBeUndefined()
    else expect(committed?.messages).toEqual([expect.objectContaining({
      id: draftSubmissionId, content, role: 'user',
    })])
  })
})

it('does not report a queued reply failure in another conversation', async () => {
  let failReply!: () => void
  const reply = new Promise<void>((_resolve, reject) => { failReply = () => reject(new Error('fixture: reply preparation failed')) })
  const sendMessage = jest.fn((input: ConversationMessageInput) => {
    input.onUserMessageCommitted?.('saved-queued-message')
    return reply
  })
  const onApplyStarter = jest.fn()
  const onSendFailure = jest.fn()
  const onReplyStartFailure = jest.fn()
  const props = { active: true, conversation, isStreaming: false, sendMessage, onApplyStarter, onSendFailure,
    onReplyStartFailure, setPendingStreamingMessage: jest.fn(), pendingStreamingMessage: { conversationId: conversation.id,
      intent: 'queue' as const, content: 'Stay in the original chat', attachments: [], requestedOutput: 'work-artifact' as const } }
  const { rerender } = await renderHook(usePendingStreamingMessageDispatch, { initialProps: props })
  expect(sendMessage).toHaveBeenCalledTimes(1)
  await rerender({ ...props, conversation: { ...conversation, id: 'other-chat' } })
  await act(async () => { failReply(); await reply.catch(() => undefined) })
  expect(onApplyStarter).not.toHaveBeenCalled()
  expect(onSendFailure).not.toHaveBeenCalled()
  expect(onReplyStartFailure).not.toHaveBeenCalled()
})

it('keeps a queued document ahead of direct sends in the same conversation until it commits', async () => {
  const other = { ...conversation, id: 'independent-chat' }
  const records = new Map([[conversation.id, conversation], [other.id, other]])
  const getConversation = (id: string) => records.get(id)
  const attachment: Attachment = { id: 'queued-note', savedDocumentId: 'note-a', type: 'text', uri: '',
    name: 'Saved note.txt', size: 0, mimeType: 'text/plain' }
  let finishRead!: () => void
  const heldRead = new Promise<void>(resolve => { finishRead = resolve })
  const read = jest.fn(async (documentId: string) => {
    await heldRead
    return { schema: 'islemind.document-attachment.v1' as const, documentId, revision: 'r1',
      title: attachment.name, text: 'A note.', updatedAt: 1 }
  })
  const dispatch = jest.fn(async () => undefined)
  const controller = createConversationMessageController({
    createMessageId: () => 'unexpected-id', normalizeContent: text => text.trim(), now: () => 1,
    estimateTextTokens: () => 1, buildEstimatedUsage: () => ({} as never), dispatchLegacyMessage: dispatch,
    prepareAttachments: items => captureConversationTextAttachments(items, read),
    store: {
      async commitUserMessage(id, message) {
        const record = records.get(id)!
        const updated = { ...record, messages: [...record.messages, message] }
        records.set(id, updated)
        return updated
      },
      getConversation, getPendingHistoryRemoval: () => undefined, setError() {},
    },
  })
  const sendMessage = jest.fn(controller.send)
  const scrollToLatestMessage = jest.fn()
  const { result, rerender } = await renderHook((chat: Conversation) => useChatStreamingSubmitActions({ conversation: chat,
    getLatestConversation: getConversation, requestedOutput: 'reply', intentDraft: null, scrollToLatestMessage,
    sendMessage, setIntentDraft: jest.fn(), setPendingStreamingMessage: jest.fn(), stopStreaming: jest.fn() }),
  { initialProps: conversation })
  const returnToDraft = jest.fn()
  await renderHook(usePendingStreamingMessageDispatch, { initialProps: { active: true, conversation, isStreaming: false,
    pendingStreamingMessage: { conversationId: conversation.id, intent: 'queue', content: 'Read the queued note',
      attachments: [attachment], requestedOutput: 'reply', draftSubmissionId: 'queued-id' },
    onApplyStarter: returnToDraft, sendMessage, setPendingStreamingMessage: jest.fn() } })

  try {
    expect(read).toHaveBeenCalledWith('note-a', expect.any(Object))
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(dispatch).not.toHaveBeenCalled()
    await expect(result.current.submit('Do not overtake', [], 'next-id')).rejects.toThrow('streaming_draft_already_pending')
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(scrollToLatestMessage).not.toHaveBeenCalled()

    await rerender(other)
    await expect(result.current.submit('Independent send', [], 'other-id')).resolves.toBeUndefined()
    expect(getConversation(other.id)?.messages.map(message => message.id)).toEqual(['other-id'])
    expect(getConversation(conversation.id)?.messages).toEqual([])
  } finally {
    await act(async () => { finishRead(); await sendMessage.mock.results[0]?.value })
  }

  expect(getConversation(conversation.id)?.messages).toEqual([expect.objectContaining({
    id: 'queued-id', attachments: [expect.objectContaining({
      id: attachment.id, textSnapshot: expect.objectContaining({ documentId: 'note-a', revision: 'r1', text: 'A note.' }),
    })],
  })])
  expect(returnToDraft).not.toHaveBeenCalled()
  await rerender(conversation)
  await expect(result.current.submit('Do not overtake', [], 'next-id')).resolves.toBeUndefined()
  expect(getConversation(conversation.id)?.messages.map(message => message.id)).toEqual(['queued-id', 'next-id'])
})

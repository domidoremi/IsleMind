import { asAssistantRunId } from '@/core'
import { createConversationControlController, isSupersededConversationStop, type ConversationControlDependencies } from './conversationControlController'
import {
  CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR,
  captureConversationRestoreWriteGuard,
  isConversationStoreRestoreBlocked,
  withConversationStoreRestore,
} from './conversationStorePersistenceCommand'
import { createAssistantConversationReplySessionRuntime, type AssistantRun } from '@/modules/assistant-runtime'
import { appendConversationAnswerAttempt, isMessageResponseActive } from '@/modules/conversations'
import type { Conversation, Message } from '@/types/chatContracts'

function fixture() {
  const message: Message = { id: 'owned-message', role: 'assistant', content: '', status: 'streaming', timestamp: 100 }
  const conversation = { id: 'owned-conversation', messages: [message] } as Conversation
  const run = { id: 'owned-run', conversationId: conversation.id, responseMessageId: message.id, status: 'paused' } as AssistantRun
  let live = false
  const ports: ConversationControlDependencies = {
    buildEstimatedUsage: () => ({ source: 'estimated' }),
    cancelResponseRun: jest.fn(async () => run),
    clearActiveStream: jest.fn(),
    clearStreaming: jest.fn(),
    commitStreamingBuffers: jest.fn(),
    createRecoveredTrace: () => ({ id: 'recovery', type: 'system', title: 'Recovery', status: 'done' }),
    createStoppedTrace: () => ({ id: 'stop', type: 'system', title: 'Stop', status: 'cancelled' }),
    estimateTextTokens: () => 0,
    finishCancelledTask: jest.fn(),
    flushStreamingMessage: jest.fn(async () => undefined),
    getActiveStream: () => undefined,
    getConversation: () => conversation,
    getMessage: () => message,
    getLatestResponseRun: jest.fn(async () => run),
    hasActiveStream: () => live,
    isConversationCurrent: id => id === conversation.id,
    recoverProjection: jest.fn(async () => undefined),
    reportReplyStartFailure: jest.fn(),
    settleRunningTraces: jest.fn(),
    startAssistantReplyAfterHistoryProjection: jest.fn(async () => undefined),
    traceText: key => key,
    updateMessage: jest.fn(),
    upsertTrace: jest.fn(),
    now: () => 200,
  }
  return { ports, message, run, controller: createConversationControlController(ports), setLive: () => { live = true } }
}

it('reconstructs durable pause attention without cancelling or resuming its owner', async () => {
  const fx = fixture()
  await fx.controller.recoverStale('owned-conversation')
  expect(fx.ports.recoverProjection).toHaveBeenCalledWith(fx.run, expect.any(Function))
  expect(fx.ports.cancelResponseRun).not.toHaveBeenCalled()
  expect(fx.ports.updateMessage).not.toHaveBeenCalled()
  expect(fx.ports.finishCancelledTask).not.toHaveBeenCalled()
  expect(fx.message.status).toBe('streaming')
})

function pausedFixture() {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  fx.ports.getMessage = (_, id) => conversation.messages.find(item => item.id === id)
  fx.message.responseLifecycle = { stage: 'paused', startedAt: 100, stageStartedAt: 120, history: [] }
  const restored = { ...fx.message, content: 'Restored partial answer' }
  const restore = () => withConversationStoreRestore(async () => {
    conversation.messages = [restored]
  })
  return { ...fx, conversation, restored, restore }
}

it.each(['paused', 'succeeded', 'missing'] as const)('discards a %s lookup after a same-ID restore', async status => {
  const fx = pausedFixture()
  jest.mocked(fx.ports.getLatestResponseRun).mockImplementationOnce(async () => {
    await fx.restore()
    return status === 'missing' ? undefined : { ...fx.run, status }
  })

  await fx.controller.recoverStale(fx.conversation.id)
  expect(fx.ports.recoverProjection).not.toHaveBeenCalled()
  expect(fx.ports.commitStreamingBuffers).not.toHaveBeenCalled()
  expect(fx.ports.updateMessage).not.toHaveBeenCalled()
  expect(fx.ports.finishCancelledTask).not.toHaveBeenCalled()
  expect(fx.ports.flushStreamingMessage).not.toHaveBeenCalled()
})

it.each(['lookup', 'cancellation'] as const)('rejects an old stop if the backup changes during %s', async phase => {
  const fx = pausedFixture()
  jest.mocked(fx.ports.getLatestResponseRun).mockImplementationOnce(async () => {
    if (phase === 'lookup') await fx.restore()
    return fx.run
  })
  jest.mocked(fx.ports.cancelResponseRun).mockImplementationOnce(async () => {
    if (phase === 'cancellation') await fx.restore()
    return { ...fx.run, status: 'cancelled' }
  })

  await expect(fx.controller.stop(fx.conversation.id)).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
  expect(fx.ports.cancelResponseRun).toHaveBeenCalledTimes(phase === 'lookup' ? 0 : 1)
  expect(fx.ports.recoverProjection).not.toHaveBeenCalled()
  expect(fx.ports.updateMessage).not.toHaveBeenCalled()
})

it.each(['stop', 'recoverStale'] as const)('keeps the restore guard through asynchronous %s projection', async action => {
  const fx = pausedFixture()
  fx.run.status = 'succeeded'
  const writes: string[] = []
  jest.mocked(fx.ports.recoverProjection).mockImplementationOnce(async (run, isCurrent) => {
    expect(isCurrent()).toBe(true)
    await fx.restore()
    if (isCurrent()) writes.push(run.id)
  })
  const operation = fx.controller[action](fx.conversation.id)
  if (action === 'stop') await expect(operation).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
  else await operation
  expect(fx.ports.recoverProjection).toHaveBeenCalledTimes(1)
  expect(writes).toEqual([])
})

it('lets a restored chat stop its own paused reply while the old lookup settles', async () => {
  const fx = pausedFixture()
  let finishOld!: (run: AssistantRun) => void, finishNew!: (run: AssistantRun) => void
  const lookup = jest.mocked(fx.ports.getLatestResponseRun)
    .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { finishNew = resolve }))
  jest.mocked(fx.ports.recoverProjection).mockImplementationOnce(async () => { fx.restored.status = 'cancelled' })

  const oldStop = fx.controller.stop(fx.conversation.id)
  await fx.restore()
  const newStop = fx.controller.stop(fx.conversation.id)
  expect(lookup).toHaveBeenCalledTimes(2)
  finishOld(fx.run)
  await expect(oldStop).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
  expect(fx.ports.cancelResponseRun).not.toHaveBeenCalled()
  expect(fx.controller.stop(fx.conversation.id)).toBe(newStop)
  finishNew({ ...fx.run, status: 'cancelled' })
  await newStop
  expect(fx.ports.recoverProjection).toHaveBeenCalledTimes(1)
})

it.each(['lookup', 'cancellation', 'projection'] as const)('stops a newly live reply immediately during an older %s', async phase => {
  const fx = pausedFixture()
  const gate = Promise.withResolvers<AssistantRun>()
  const entered = Promise.withResolvers<void>()
  const wait = () => { entered.resolve(); return gate.promise }
  if (phase === 'lookup') jest.mocked(fx.ports.getLatestResponseRun).mockImplementationOnce(wait)
  if (phase === 'cancellation') jest.mocked(fx.ports.cancelResponseRun).mockImplementationOnce(wait)
  if (phase === 'projection') jest.mocked(fx.ports.recoverProjection).mockImplementationOnce(async (_, isCurrent) => {
    expect(isCurrent()).toBe(true)
    await wait()
    expect(isCurrent()).toBe(false)
  })
  const oldStop = fx.controller.stop(fx.conversation.id)
  await entered.promise
  const live = { controller: new AbortController(), messageId: 'live-reply' }
  const reply = { ...fx.message, id: live.messageId }
  fx.conversation.messages.push(reply)
  fx.ports.getActiveStream = () => live.controller.signal.aborted ? undefined : live
  fx.ports.hasActiveStream = () => !live.controller.signal.aborted
  fx.controller.stop(fx.conversation.id)
  expect(live.controller.signal.aborted).toBe(true)
  expect(fx.ports.finishCancelledTask).toHaveBeenCalledWith(fx.conversation.id, live.messageId, 'user_stopped')
  gate.resolve(fx.run)
  await expect(oldStop).rejects.toThrow('conversation_stop_target_changed')
  expect(isSupersededConversationStop(oldStop)).toBe(true)
  expect(fx.ports.cancelResponseRun).toHaveBeenCalledTimes(phase === 'lookup' ? 0 : 1)
  expect(fx.ports.recoverProjection).toHaveBeenCalledTimes(phase === 'projection' ? 1 : 0)
  expect(fx.ports.updateMessage).toHaveBeenCalledTimes(1)
})

it('deduplicates only stops targeting the same recovered reply', async () => {
  const fx = pausedFixture()
  const first = Promise.withResolvers<AssistantRun>()
  const second = Promise.withResolvers<AssistantRun>()
  const lookup = jest.mocked(fx.ports.getLatestResponseRun).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const oldStop = fx.controller.stop(fx.conversation.id)
  const next = { ...fx.message, id: 'other-response' }
  fx.conversation.messages.push(next)
  jest.mocked(fx.ports.recoverProjection).mockImplementationOnce(async () => { next.status = 'cancelled' })
  const stopping = fx.controller.stop(fx.conversation.id)
  expect(lookup.mock.calls).toEqual([[fx.conversation.id, fx.message.id], [fx.conversation.id, next.id]])
  first.resolve(fx.run)
  await expect(oldStop).rejects.toThrow('conversation_stop_target_changed')
  expect(isSupersededConversationStop(oldStop)).toBe(true)
  expect(fx.controller.stop(fx.conversation.id)).toBe(stopping)
  second.resolve({ ...fx.run, id: asAssistantRunId('other-run'), responseMessageId: next.id, status: 'cancelled' })
  await stopping
  expect(isSupersededConversationStop(stopping)).toBe(false)
  expect(fx.ports.cancelResponseRun).not.toHaveBeenCalled()
  expect(fx.ports.recoverProjection).toHaveBeenCalledTimes(1)
})

it.each(['live', 'recovered', 'same target', 'live without stop'] as const)(
  'preserves the original rejection and retires feedback only for a replacement stop (%s)', async change => {
    const fx = pausedFixture()
    const pending = Promise.withResolvers<AssistantRun>()
    const failure = new Error('Lookup failed')
    jest.mocked(fx.ports.getLatestResponseRun).mockReturnValueOnce(pending.promise).mockRejectedValueOnce(failure)
    const first = fx.controller.stop(fx.conversation.id)
    if (change === 'live') {
      fx.ports.getActiveStream = () => ({ controller: new AbortController(), messageId: 'other' })
      fx.controller.stop(fx.conversation.id)
    } else if (change === 'recovered') {
      fx.conversation.messages.push({ ...fx.message, id: 'other' })
      const replacement = fx.controller.stop(fx.conversation.id)
      await expect(replacement).rejects.toBe(failure)
      expect(isSupersededConversationStop(replacement)).toBe(false)
    } else if (change === 'same target') {
      expect(fx.controller.stop(fx.conversation.id)).toBe(first)
    } else fx.setLive()
    pending.reject(failure)
    await expect(first).rejects.toBe(failure)
    expect(isSupersededConversationStop(first)).toBe(change === 'live' || change === 'recovered')
  },
)

it('limits an orphaned Stop to its selected message even when a second reply appears during lookup', async () => {
  const fx = pausedFixture()
  jest.mocked(fx.ports.getLatestResponseRun).mockResolvedValue(undefined)
  fx.ports.updateMessage = (conversationId, id, patch) => {
    const message = fx.ports.getMessage(conversationId, id)
    if (message) Object.assign(message, patch)
  }
  const stopping = fx.controller.stop(fx.conversation.id)
  const next = { ...fx.message, id: 'other-response' }
  fx.conversation.messages.push(next)
  await stopping
  expect(fx.message.status).toBe('cancelled')
  expect(next.status).toBe('streaming')
  expect(fx.ports.finishCancelledTask).toHaveBeenCalledTimes(1)
})

it.each(['done', 'error', 'cancelled'] as const)('retires a lingering stream without cancelling a %s message', status => {
  const fx = fixture()
  const active = { controller: new AbortController(), messageId: fx.message.id, flush: jest.fn() }
  fx.ports.getActiveStream = () => active
  fx.message.status = status
  fx.controller.stop('owned-conversation')

  expect(active.controller.signal.aborted).toBe(true)
  expect(fx.ports.clearActiveStream).toHaveBeenCalledWith('owned-conversation')
  expect(fx.ports.clearStreaming).toHaveBeenCalledWith('owned-conversation', fx.message.id)
  expect(active.flush).not.toHaveBeenCalled()
  expect(fx.ports.commitStreamingBuffers).not.toHaveBeenCalled()
  expect(fx.ports.updateMessage).not.toHaveBeenCalled()
  expect(fx.ports.finishCancelledTask).not.toHaveBeenCalled()
  expect(fx.ports.upsertTrace).not.toHaveBeenCalled()
})

it('keeps a new stream registered by an abort listener for the same message', () => {
  const fx = fixture()
  const active = { controller: new AbortController(), messageId: fx.message.id }
  const replacement = { controller: new AbortController(), messageId: fx.message.id }
  fx.ports.getActiveStream = () => active
  active.controller.signal.addEventListener('abort', () => { fx.ports.getActiveStream = () => replacement })
  fx.controller.stop('owned-conversation')

  expect(active.controller.signal.aborted).toBe(true)
  expect(fx.ports.clearActiveStream).not.toHaveBeenCalled()
  expect(fx.ports.clearStreaming).not.toHaveBeenCalled()
  expect(fx.ports.updateMessage).not.toHaveBeenCalled()
  expect(fx.ports.finishCancelledTask).not.toHaveBeenCalled()
})

it.each(['empty', 'partial', 'reported'] as const)('stops live %s output without inventing or replacing usage', kind => {
  const fx = fixture()
  const abort = new AbortController()
  fx.ports.getActiveStream = () => ({ controller: abort, messageId: fx.message.id })
  fx.message.content = kind === 'partial' ? 'real partial answer' : ''
  if (kind === 'reported') fx.message.usage = { source: 'provider', inputTokens: 8, outputTokens: 0 }
  fx.ports.buildEstimatedUsage = jest.fn(() => ({ source: 'estimated', outputTokens: 4 }))
  fx.controller.stop('owned-conversation')
  expect(abort.signal.aborted).toBe(true)
  const patch = jest.mocked(fx.ports.updateMessage).mock.calls.at(-1)![2]
  expect(patch.usageAccounting).toBe('provider-attempts')
  expect(patch.status).toBe('cancelled')
  if (kind === 'empty') {
    expect(patch.usage).toBeUndefined(); expect(patch.tokenCount).toBeUndefined()
  } else if (kind === 'reported') {
    expect(patch.usage).toEqual(fx.message.usage); expect(patch.tokenCount).toBe(0); expect(patch.estimatedTokens).toBe(false)
  } else expect(patch.usage).toEqual({ source: 'estimated', outputTokens: 4 })
  expect(fx.ports.buildEstimatedUsage).toHaveBeenCalledTimes(kind === 'partial' ? 1 : 0)
})

it('recovers an empty orphan without generating a billable estimate', async () => {
  const fx = fixture()
  jest.mocked(fx.ports.getLatestResponseRun).mockResolvedValue(undefined)
  fx.ports.buildEstimatedUsage = jest.fn()
  await fx.controller.recoverStale('owned-conversation')
  expect(fx.ports.updateMessage).toHaveBeenCalledWith('owned-conversation', 'owned-message', expect.objectContaining({
    status: 'cancelled', usage: undefined, tokenCount: undefined, estimatedTokens: undefined, usageAccounting: 'provider-attempts',
  }))
  expect(fx.ports.buildEstimatedUsage).not.toHaveBeenCalled()
})

it('keeps pause recovery behind a newly registered live stream', async () => {
  const fx = fixture()
  jest.mocked(fx.ports.getLatestResponseRun).mockImplementationOnce(async () => {
    fx.setLive()
    return fx.run
  })
  await fx.controller.recoverStale('owned-conversation')
  expect(fx.ports.recoverProjection).not.toHaveBeenCalled()
  expect(fx.ports.updateMessage).not.toHaveBeenCalled()
})

it.each(['running', 'awaiting-confirmation'] as const)('does not orphan or pause a %s owner', async status => {
  const fx = fixture()
  jest.mocked(fx.ports.getLatestResponseRun).mockResolvedValueOnce({ ...fx.run, status })
  await fx.controller.recoverStale('owned-conversation')
  expect(fx.ports.recoverProjection).not.toHaveBeenCalled()
  expect(fx.ports.finishCancelledTask).not.toHaveBeenCalled()
})

it.each(['retry', 'regenerate'] as const)('rejects %s with an unavailable file before stopping a pending response', async kind => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  conversation.messages.unshift({ id: 'question', role: 'user', content: 'Read this', status: 'done', timestamp: 1,
    attachments: [{ id: 'photo', type: 'image', name: 'photo.png', mimeType: 'image/png', size: 4, uri: 'https://example.test/photo.png' }] })
  const operation = kind === 'retry' ? fx.controller.retry(conversation.id, fx.message.id)
    : fx.controller.regenerateLastAssistant(conversation.id)
  await expect(operation).rejects.toThrow('conversation_attachment_unavailable')
  expect(fx.ports.getLatestResponseRun).not.toHaveBeenCalled()
  expect(fx.ports.cancelResponseRun).not.toHaveBeenCalled()
  expect(fx.ports.startAssistantReplyAfterHistoryProjection).not.toHaveBeenCalled()
  expect(fx.message.status).toBe('streaming')
})

it.each(['retry', 'regenerate'] as const)('does not %s an earlier question if the requested question disappears during Stop', async kind => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  const older: Message = { id: 'older', role: 'user', content: 'Previous topic', timestamp: 1, status: 'done' }
  const request = { ...older, id: 'request', content: 'Current topic' }
  conversation.messages.unshift(older, request)
  const lookup = Promise.withResolvers<AssistantRun>()
  jest.mocked(fx.ports.getLatestResponseRun).mockReturnValueOnce(lookup.promise)
  jest.mocked(fx.ports.recoverProjection).mockImplementationOnce(async () => { fx.message.status = 'cancelled' })
  const pending = kind === 'retry' ? fx.controller.retry(conversation.id, fx.message.id)
    : fx.controller.regenerateLastAssistant(conversation.id)
  expect(fx.ports.getLatestResponseRun).toHaveBeenCalledTimes(1)
  conversation.messages.splice(1, 1)
  lookup.resolve(fx.run)
  await expect(pending).rejects.toThrow('conversation_answer_target_changed')
  expect(fx.ports.startAssistantReplyAfterHistoryProjection).not.toHaveBeenCalled()
  expect(conversation.messages).toEqual([older, fx.message])
})

it('does not stop a newer answer attempt on behalf of a pending restart', async () => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  conversation.messages.unshift({ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
  const next = { ...fx.message, id: 'next', answerVersionOf: fx.message.id }
  jest.mocked(fx.ports.recoverProjection).mockImplementationOnce(async () => {
    fx.message.status = 'cancelled'
    conversation.messages.push(next)
  })
  await expect(fx.controller.retry(conversation.id, fx.message.id)).rejects.toThrow('conversation_answer_target_changed')
  expect(fx.ports.startAssistantReplyAfterHistoryProjection).not.toHaveBeenCalled()
  expect(conversation.messages.at(-1)).toBe(next)
})

it('retries without deleting any answer, and coalesces concurrent restart requests', async () => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  fx.message.status = 'done'
  fx.message.content = 'Original complete answer'
  conversation.messages.unshift({ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
  const before = JSON.stringify(conversation)
  await Promise.all([fx.controller.retry(conversation.id, fx.message.id), fx.controller.regenerateLastAssistant(conversation.id)])
  expect(fx.ports.startAssistantReplyAfterHistoryProjection).toHaveBeenCalledTimes(1)
  expect(fx.ports.startAssistantReplyAfterHistoryProjection).toHaveBeenCalledWith(conversation.id, fx.message.id)
  expect(JSON.stringify(conversation)).toBe(before)
})

it.each(['retry', 'regenerate'] as const)('allows another %s immediately after stopping an attempt still being saved', async kind => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  fx.message.status = kind === 'retry' ? 'error' : 'done'
  conversation.messages.unshift({ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>()
  let active: ReturnType<typeof fx.ports.getActiveStream>
  fx.ports.getActiveStream = () => active
  fx.ports.clearActiveStream = () => { active = undefined }
  fx.ports.getMessage = (_, id) => conversation.messages.find(message => message.id === id)
  fx.ports.updateMessage = (_, id, patch) => { Object.assign(fx.ports.getMessage(conversation.id, id)!, patch) }
  const start = jest.mocked(fx.ports.startAssistantReplyAfterHistoryProjection)
  start.mockImplementation((_, target) => {
    const message: Message = { ...fx.message, id: 'attempt-' + start.mock.calls.length, status: 'streaming' }
    Object.assign(conversation, appendConversationAnswerAttempt(conversation, message, target))
    active = { messageId: message.id, controller: new AbortController() }
    return start.mock.calls.length === 1 ? first.promise : second.promise
  })
  const restart = () => kind === 'retry' ? fx.controller.retry(conversation.id, conversation.messages.at(-1)!.id)
    : fx.controller.regenerateLastAssistant(conversation.id)
  const original = restart()
  await Promise.resolve()
  const firstHandle = fx.ports.getActiveStream(conversation.id)!
  const duplicate = restart()
  await Promise.resolve()
  expect(start).toHaveBeenCalledTimes(1)
  expect(firstHandle.controller.signal.aborted).toBe(false)
  await fx.controller.stop(conversation.id)
  expect(firstHandle.controller.signal.aborted).toBe(true)

  const replacement = restart()
  await Promise.resolve()
  expect(start).toHaveBeenCalledTimes(2)
  expect(start).toHaveBeenLastCalledWith(conversation.id, kind === 'retry' ? 'attempt-1' : fx.message.id)
  const failure = new Error('late save failure')
  first.reject(failure)
  await Promise.all([original, duplicate].map(request => expect(request).rejects.toBe(failure)))
  expect(fx.ports.reportReplyStartFailure).not.toHaveBeenCalled()
  const repeated = restart()
  second.resolve()
  await Promise.all([replacement, repeated])
  expect(start).toHaveBeenCalledTimes(2)
  expect(conversation.messages.map(({ id, status }) => [id, status])).toEqual([
    ['question', 'done'], [fx.message.id, fx.message.status], ['attempt-1', 'cancelled'], ['attempt-2', 'streaming'],
  ])
  expect(fx.ports.getActiveStream(conversation.id)?.controller.signal.aborted).toBe(false)
})

describe.each(['retry', 'regenerate'] as const)('failed %s', kind => {
  it.each(['current', 'switched', 'restored'] as const)('reports only to the original chat (%s)', async selection => {
    const fx = fixture()
    const conversation = fx.ports.getConversation('owned-conversation')!
    fx.message.status = 'done'
    conversation.messages.unshift({ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
    const failure = new Error('reply could not start')
    jest.mocked(fx.ports.startAssistantReplyAfterHistoryProjection).mockImplementationOnce(async () => {
      if (selection === 'switched') fx.ports.isConversationCurrent = id => id === 'other'
      if (selection === 'restored') await withConversationStoreRestore(async () => undefined)
      throw failure
    })

    const restarting = kind === 'retry' ? fx.controller.retry(conversation.id, fx.message.id)
      : fx.controller.regenerateLastAssistant(conversation.id)
    await expect(restarting).rejects.toBe(failure)
    expect(fx.ports.startAssistantReplyAfterHistoryProjection).toHaveBeenCalledWith(conversation.id, fx.message.id)
    if (selection === 'current') {
      expect(fx.ports.reportReplyStartFailure).toHaveBeenCalledTimes(1)
      expect(fx.ports.reportReplyStartFailure).toHaveBeenCalledWith(kind, failure)
    } else expect(fx.ports.reportReplyStartFailure).not.toHaveBeenCalled()
  })
})

it('does not reuse a pending restart or release its replacement after a same-ID restore', async () => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  fx.message.status = 'done'
  conversation.messages.unshift({ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
  let finishOld!: () => void, finishNew!: () => void
  const start = jest.mocked(fx.ports.startAssistantReplyAfterHistoryProjection)
    .mockReturnValueOnce(new Promise<void>(resolve => { finishOld = resolve }))
    .mockReturnValueOnce(new Promise<void>(resolve => { finishNew = resolve }))
  const original = fx.controller.retry(conversation.id, fx.message.id)
  await Promise.resolve()
  expect(start).toHaveBeenCalledTimes(1)
  await withConversationStoreRestore(async () => undefined)
  const restored = fx.controller.regenerateLastAssistant(conversation.id)
  await Promise.resolve()
  expect(start).toHaveBeenCalledTimes(2)
  finishOld()
  await original
  const duplicate = fx.controller.retry(conversation.id, fx.message.id)
  finishNew()
  await Promise.all([restored, duplicate])
  expect(start).toHaveBeenCalledTimes(2)
})

it('rejects retrying an older turn in place without trimming its later history', async () => {
  const fx = fixture()
  const conversation = fx.ports.getConversation('owned-conversation')!
  fx.message.status = 'error'
  conversation.messages.unshift({ id: 'question', role: 'user', content: 'Question', status: 'done', timestamp: 1 })
  conversation.messages.push({ id: 'next', role: 'user', content: 'Followup', status: 'done', timestamp: 3 })
  const before = JSON.stringify(conversation)
  await expect(fx.controller.retry(conversation.id, fx.message.id)).rejects.toThrow('conversation_retry_requires_branch')
  expect(fx.ports.startAssistantReplyAfterHistoryProjection).not.toHaveBeenCalled()
  expect(JSON.stringify(conversation)).toBe(before)
})

describe.each(['send', 'retry', 'regenerate'] as const)('portable restore during ordinary %s', (kind) => {
  it.each(['before start', 'during stop', 'completed during stop'] as const)('retains the restored transcript (%s)', async timing => {
    const fx = fixture()
    const original = fx.ports.getConversation('owned-conversation')!
    const user: Message = { id: 'question', role: 'user', status: 'done', content: 'Original question', timestamp: 1 }
    fx.message.responseLifecycle = { stage: 'paused', startedAt: 100, stageStartedAt: 120, history: [] }
    original.messages.unshift(user)
    const restored = {
      ...original,
      messages: [
        { ...user, content: 'Restored question' },
        { ...fx.message, status: 'done' as const, content: 'Restored answer', responseLifecycle: undefined },
      ],
    }
    let conversation = original
    fx.ports.getConversation = () => conversation
    fx.ports.getMessage = (_id, messageId) => conversation.messages.find(message => message.id === messageId)
    let finishLookup!: () => void
    const lookup = new Promise<undefined>(resolve => { finishLookup = () => resolve(undefined) })
    jest.mocked(fx.ports.getLatestResponseRun).mockReturnValueOnce(lookup)

    const stopConversationMessage = jest.fn(fx.controller.stop)
    const appendMessage = jest.fn(async (_id: string, message: Message, options?: { answerVersionOf?: string }) => {
      if (!isConversationStoreRestoreBlocked()) {
        conversation = { ...conversation, ...appendConversationAnswerAttempt(conversation, message, options?.answerVersionOf) }
      }
    })
    const setActiveStream = jest.fn()
    const sessionPorts = {
      stopConversationMessage, appendMessage, setActiveStream,
      captureStartGuard: captureConversationRestoreWriteGuard,
      getConversation: (_id: string, messageId?: string) => !messageId || conversation.messages.some(message =>
        message.id === messageId && message.status === 'streaming') ? conversation : undefined,
      now: () => 200, generateId: () => 'new-attempt', deferPersistenceUntilAdmission: true,
      createRequestController: () => new AbortController(), startConversationTaskActivity: jest.fn(), setStreaming: jest.fn(),
    }
    const session = createAssistantConversationReplySessionRuntime(sessionPorts)
    jest.mocked(fx.ports.startAssistantReplyAfterHistoryProjection).mockImplementation(async (conversationId, answerVersionOf) => {
      await session.start({ conversationId, answerVersionOf })
    })
    const start = () => kind === 'send'
      ? session.start({ conversationId: original.id })
      : kind === 'retry' ? fx.controller.retry(original.id, fx.message.id) : fx.controller.regenerateLastAssistant(original.id)

    if (timing === 'before start') {
      await withConversationStoreRestore(async () => {
        conversation = restored
        await expect(start()).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
      })
      expect(stopConversationMessage).not.toHaveBeenCalled()
      expect(fx.ports.getLatestResponseRun).not.toHaveBeenCalled()
    } else {
      expect(original.messages.some(isMessageResponseActive)).toBe(false)
      const starting = start()
      expect(fx.ports.getLatestResponseRun).toHaveBeenCalledWith(original.id, fx.message.id)
      expect(setActiveStream).not.toHaveBeenCalled()

      await withConversationStoreRestore(async () => {
        conversation = restored
        if (timing === 'during stop') {
          finishLookup()
          await expect(starting).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
        }
      })
      if (timing === 'completed during stop') {
        finishLookup()
        await expect(starting).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
      }
    }

    expect(conversation).toBe(restored)
    expect(appendMessage).not.toHaveBeenCalled()
    expect(fx.ports.startAssistantReplyAfterHistoryProjection).not.toHaveBeenCalled()
    expect(fx.ports.reportReplyStartFailure).not.toHaveBeenCalled()
    expect(setActiveStream).not.toHaveBeenCalled()
  })
})

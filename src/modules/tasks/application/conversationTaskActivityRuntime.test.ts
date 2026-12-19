import {
  CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS,
  bindConversationTaskActivityCancellation,
  clearConversationTaskActivitiesForTest,
  finishConversationTaskActivity,
  finishConversationTaskActivityForMessage,
  listConversationTaskActivities,
  requestConversationTaskActivityCancellation,
  startConversationTaskActivity,
  subscribeConversationTaskActivities,
  sweepStaleConversationTaskActivities,
} from './conversationTaskActivityRuntime'

beforeEach(() => clearConversationTaskActivitiesForTest())

test('finishing an older activity preserves the current activity mapping for the same message', async () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const older = startConversationTaskActivity(identity, 1)
  const current = startConversationTaskActivity(identity, 2)
  expect(current.id).not.toBe(older.id)

  finishConversationTaskActivity(older.id, 'failed', {}, 3)

  const requestCancellation = jest.fn(async () => 'cancelled' as const)
  const unbind = bindConversationTaskActivityCancellation({
    ...identity,
    assistantRunId: 'assistant-run-1',
    requestCancellation,
  })
  const result = await requestConversationTaskActivityCancellation({
    activityId: current.id,
    ...identity,
  })

  expect(result).toMatchObject({ status: 'cancelled', activityId: current.id })
  expect(requestCancellation).toHaveBeenCalledTimes(1)
  unbind()
})

test('message identity pairs remain distinct when either identifier contains the old separator', () => {
  const firstIdentity = { conversationId: 'conversation:part', messageId: 'assistant' }
  const secondIdentity = { conversationId: 'conversation', messageId: 'part:assistant' }
  const first = startConversationTaskActivity(firstIdentity, 1)
  const second = startConversationTaskActivity(secondIdentity, 2)

  expect(finishConversationTaskActivityForMessage(firstIdentity.conversationId, firstIdentity.messageId, 'done', {}, 3)?.id)
    .toBe(first.id)
  expect(finishConversationTaskActivityForMessage(secondIdentity.conversationId, secondIdentity.messageId, 'cancelled', {}, 4)?.id)
    .toBe(second.id)
})

test.each(['queued', 'running'] as const)(
  'listing an owned %s activity after the stale window preserves its eventual completion',
  (status) => {
    const startedAt = 1000
    const afterStaleWindow = startedAt + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1
    const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
    const onActivity = jest.fn()
    const unsubscribe = subscribeConversationTaskActivities(onActivity)
    const activity = startConversationTaskActivity({ ...identity, status }, startedAt)
    const requestCancellation = jest.fn(async () => 'cancelled' as const)
    const unbind = bindConversationTaskActivityCancellation({
      ...identity,
      assistantRunId: 'assistant-run-1',
      requestCancellation,
    })

    expect(listConversationTaskActivities(afterStaleWindow)).toEqual([activity])
    expect(onActivity).toHaveBeenCalledTimes(1)

    expect(finishConversationTaskActivityForMessage(
      identity.conversationId,
      identity.messageId,
      'done',
      {},
      afterStaleWindow + 1,
    )).toMatchObject({ id: activity.id, status: 'done', progress: 1 })
    expect(onActivity.mock.calls.map(([event]) => [event.type, event.activity.status]))
      .toEqual([['started', status], ['finished', 'done']])
    expect(requestCancellation).not.toHaveBeenCalled()
    unbind()
    unsubscribe()
  },
)

test('starting another task after the stale window preserves the live cancellation authority', async () => {
  const startedAt = 1000
  const afterStaleWindow = startedAt + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, startedAt)
  const requestCancellation = jest.fn(async () => 'cancelled' as const)
  const unbind = bindConversationTaskActivityCancellation({
    ...identity,
    assistantRunId: 'assistant-run-1',
    requestCancellation,
  })

  startConversationTaskActivity({
    conversationId: 'conversation-2',
    messageId: 'assistant-2',
  }, afterStaleWindow)

  expect(await requestConversationTaskActivityCancellation({
    activityId: activity.id,
    ...identity,
  })).toEqual({
    status: 'cancelled',
    activityId: activity.id,
    assistantRunId: 'assistant-run-1',
  })
  expect(requestCancellation).toHaveBeenCalledTimes(1)
  unbind()
})

test('releasing an owner leaves abandoned activities eligible for one stale completion event', () => {
  const startedAt = 1000
  const staleBoundary = startedAt + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const onActivity = jest.fn()
  const unsubscribe = subscribeConversationTaskActivities(onActivity)
  const activity = startConversationTaskActivity(identity, startedAt)
  const unbind = bindConversationTaskActivityCancellation({
    ...identity,
    assistantRunId: 'assistant-run-1',
    requestCancellation: async () => 'cancelled',
  })

  unbind()
  expect(sweepStaleConversationTaskActivities(staleBoundary)).toBe(0)
  expect(sweepStaleConversationTaskActivities(staleBoundary + 1)).toBe(1)
  expect(sweepStaleConversationTaskActivities(staleBoundary + 2)).toBe(0)
  expect(listConversationTaskActivities(staleBoundary + 2)).toEqual([expect.objectContaining({
    id: activity.id,
    status: 'failed',
    metadata: { reason: 'stale_task_expired' },
  })])
  expect(finishConversationTaskActivityForMessage(
    identity.conversationId,
    identity.messageId,
    'done',
    {},
    staleBoundary + 3,
  )).toBeUndefined()
  expect(onActivity.mock.calls.map(([event]) => [event.type, event.activity.status]))
    .toEqual([['started', 'running'], ['finished', 'failed']])
  unsubscribe()
})

import {
  CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS,
  CONVERSATION_TASK_ACTIVITY_HISTORY_LIMIT,
  bindConversationTaskActivityCancellation,
  cancelConversationTaskActivity,
  clearConversationTaskActivitiesForTest,
  finishConversationTaskActivity,
  finishConversationTaskActivityForMessage,
  isActiveConversationTaskActivity,
  listConversationTaskActivities,
  pauseConversationTaskActivityForMessage,
  requestConversationTaskActivityCancellation,
  resumeConversationTaskActivityForMessage,
  startConversationTaskActivity,
  subscribeConversationTaskActivities,
  sweepStaleConversationTaskActivities,
} from './conversationTaskActivityRuntime'
import { projectConversationTaskStatus } from './conversationTaskStatusProjection'

beforeEach(() => clearConversationTaskActivitiesForTest())

describe('observed activity expiry', () => {
  const identity = { conversationId: 'chat', messageId: 'assistant' }
  beforeEach(() => { jest.useFakeTimers({ now: 1000 }) })
  afterEach(() => {
    clearConversationTaskActivitiesForTest()
    jest.useRealTimers()
  })

  test('shares a timer and releases it on pause, completion or last unsubscribe', () => {
    const activity = startConversationTaskActivity(identity)
    expect(jest.getTimerCount()).toBe(0)
    const first = subscribeConversationTaskActivities(jest.fn())
    const second = subscribeConversationTaskActivities(jest.fn())
    expect(jest.getTimerCount()).toBe(1)
    first()
    expect(jest.getTimerCount()).toBe(1)
    pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId)
    expect(jest.getTimerCount()).toBe(0)
    resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId)
    expect(jest.getTimerCount()).toBe(1)
    finishConversationTaskActivity(activity.id, 'done')
    expect(jest.getTimerCount()).toBe(0)
    startConversationTaskActivity(identity)
    expect(jest.getTimerCount()).toBe(1)
    second()
    expect(jest.getTimerCount()).toBe(0)
  })

  test('a replacement owner keeps overdue work alive even if the previous owner releases', () => {
    startConversationTaskActivity(identity)
    const onActivity = jest.fn()
    subscribeConversationTaskActivities(onActivity)
    const bind = (assistantRunId: string) => bindConversationTaskActivityCancellation({
      ...identity, assistantRunId, requestCancellation: async () => 'cancelled',
    })
    const oldRelease = bind('old')
    jest.advanceTimersByTime(CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1)
    const release = bind('new')
    oldRelease()
    expect(jest.getTimerCount()).toBe(0)
    expect(onActivity).not.toHaveBeenCalled()
    release()
    finishConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 'done')
    jest.advanceTimersByTime(1)
    expect(onActivity).toHaveBeenCalledTimes(1)
    expect(onActivity.mock.calls[0][0].activity.status).toBe('done')
    expect(jest.getTimerCount()).toBe(0)
  })

  test('settles simultaneous expirations before notifying readers and schedules the next deadline', () => {
    startConversationTaskActivity(identity)
    startConversationTaskActivity({ ...identity, messageId: 'second' })
    jest.advanceTimersByTime(10)
    startConversationTaskActivity({ ...identity, messageId: 'later' })
    const observed: [string, number][] = []
    subscribeConversationTaskActivities(({ activity }) => {
      const remaining = listConversationTaskActivities().filter(isActiveConversationTaskActivity)
      observed.push([activity.messageId, remaining.length])
    })
    jest.advanceTimersByTime(CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1 - 10)
    expect(observed).toEqual([['assistant', 1], ['second', 1]])
    jest.advanceTimersByTime(10)
    expect(observed).toEqual([['assistant', 1], ['second', 1], ['later', 0]])
    expect(jest.getTimerCount()).toBe(0)
  })
})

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

test.each(['queued', 'running'] as const)('pausing %s work preserves an unfinished observation beyond the stale window', async status => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const onActivity = jest.fn()
  subscribeConversationTaskActivities(onActivity)
  const activity = startConversationTaskActivity({ ...identity, status, progress: 0.5 }, 1000)
  const requestCancellation = jest.fn(async () => 'cancelled' as const)
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'run-1', requestCancellation })

  const paused = pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1100)!
  expect(paused).toMatchObject({ id: activity.id, status: 'paused', progress: 0.5, createdAt: 1000, updatedAt: 1100 })
  expect(paused.completedAt).toBeUndefined()
  expect(paused.error).toBeUndefined()
  expect(isActiveConversationTaskActivity(paused)).toBe(false)
  expect(pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1200)).toBe(paused)
  const afterStaleWindow = 1100 + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1
  expect(sweepStaleConversationTaskActivities(afterStaleWindow)).toBe(0)
  expect(listConversationTaskActivities(afterStaleWindow)).toEqual([paused])
  expect(projectConversationTaskStatus({ conversationId: identity.conversationId, tasks: [paused] }).activeTasks).toEqual([])
  expect(await requestConversationTaskActivityCancellation({ activityId: activity.id, ...identity })).toEqual({
    status: 'unavailable', activityId: activity.id,
  })
  expect(requestCancellation).not.toHaveBeenCalled()
  expect(onActivity.mock.calls.map(([event]) => [event.type, event.activity.status]))
    .toEqual([['started', status], ['paused', 'paused']])
})

test.each(['done', 'failed', 'cancelled'] as const)('finishes a paused activity as %s without losing its message mapping', status => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, 1000)
  pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1100)

  const finished = finishConversationTaskActivityForMessage(identity.conversationId, identity.messageId, status, {}, 1200)
  expect(finished).toMatchObject({ id: activity.id, status, completedAt: 1200 })
  expect(pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1300)).toBeUndefined()
  expect(resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1400)).toBeUndefined()
  expect(finishConversationTaskActivity(activity.id, 'failed', {}, 1500)).toBe(finished)
})

test('resuming reactivates the same observation once without reviving its old cancellation authority', async () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const onActivity = jest.fn()
  subscribeConversationTaskActivities(onActivity)
  const activity = startConversationTaskActivity(identity, 1000)
  const oldCancellation = jest.fn(async () => 'cancelled' as const)
  const releaseOld = bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'old-run', requestCancellation: oldCancellation })
  pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1100)
  const resumedAt = 1100 + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1

  const resumed = resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, resumedAt)!
  expect(resumed).toMatchObject({ id: activity.id, status: 'running', updatedAt: resumedAt })
  expect(resumed.completedAt).toBeUndefined()
  expect(resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, resumedAt + 1)).toBe(resumed)
  expect(projectConversationTaskStatus({ conversationId: identity.conversationId, tasks: [resumed] }).activeTasks).toEqual([resumed])
  expect(sweepStaleConversationTaskActivities(resumedAt + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS)).toBe(0)
  expect(await requestConversationTaskActivityCancellation({ activityId: activity.id, ...identity })).toEqual({
    status: 'unavailable', activityId: activity.id,
  })
  expect(oldCancellation).not.toHaveBeenCalled()

  const newCancellation = jest.fn(async () => 'cancelled' as const)
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'new-run', requestCancellation: newCancellation })
  releaseOld()
  expect(await requestConversationTaskActivityCancellation({ activityId: activity.id, ...identity }))
    .toMatchObject({ status: 'cancelled', assistantRunId: 'new-run' })
  expect(newCancellation).toHaveBeenCalledTimes(1)
  expect(onActivity.mock.calls.map(([event]) => [event.type, event.activity.status]))
    .toEqual([['started', 'running'], ['paused', 'paused'], ['resumed', 'running']])
})

test('unowned resumed work can still expire after its new inactivity window', () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  startConversationTaskActivity(identity, 1000)
  pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 1100)
  const resumedAt = 1100 + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1
  resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, resumedAt)
  expect(sweepStaleConversationTaskActivities(resumedAt + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1)).toBe(1)
  expect(listConversationTaskActivities(resumedAt + CONVERSATION_TASK_ACTIVITY_ACTIVE_STALE_MS + 1)[0].status).toBe('failed')
})

test('prunes paused observations without clearing a newer message mapping or recreating missing work', () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const older = startConversationTaskActivity(identity, 1)
  pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 2)
  const current = startConversationTaskActivity(identity, 3)
  for (let index = 0; index < CONVERSATION_TASK_ACTIVITY_HISTORY_LIMIT - 1; index += 1) {
    startConversationTaskActivity({ conversationId: 'other', messageId: `assistant-${index}` }, 4 + index)
  }
  const retained = listConversationTaskActivities(200)
  expect(retained).toHaveLength(CONVERSATION_TASK_ACTIVITY_HISTORY_LIMIT)
  expect(retained.some(item => item.id === older.id)).toBe(false)
  expect(pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 201)?.id).toBe(current.id)
  expect(resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 202)?.id).toBe(current.id)
  expect(finishConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 'done', {}, 203)?.id).toBe(current.id)

  expect(pauseConversationTaskActivityForMessage('missing', 'missing', 204)).toBeUndefined()
  expect(resumeConversationTaskActivityForMessage('missing', 'missing', 204)).toBeUndefined()
  expect(listConversationTaskActivities(204)).toHaveLength(CONVERSATION_TASK_ACTIVITY_HISTORY_LIMIT)
})

test('evicting a paused observation removes its retained mapping', () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  startConversationTaskActivity(identity, 1)
  pauseConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 2)
  for (let index = 0; index < CONVERSATION_TASK_ACTIVITY_HISTORY_LIMIT; index += 1) {
    startConversationTaskActivity({ conversationId: 'other', messageId: `assistant-${index}` }, 3 + index)
  }
  expect(resumeConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 200)).toBeUndefined()
  expect(finishConversationTaskActivityForMessage(identity.conversationId, identity.messageId, 'cancelled', {}, 200)).toBeUndefined()
  expect(listConversationTaskActivities(200)).toHaveLength(CONVERSATION_TASK_ACTIVITY_HISTORY_LIMIT)
})

test.each(['cancelled', 'unavailable', 'failed'] as const)('settles an unchanged activity after authority returns %s', async status => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, 1000)
  const onActivity = jest.fn()
  subscribeConversationTaskActivities(onActivity)
  bindConversationTaskActivityCancellation({
    ...identity, assistantRunId: 'run', requestCancellation: async () => status,
  })

  await expect(cancelConversationTaskActivity({ activityId: activity.id, ...identity })).resolves.toBe(
    status === 'cancelled' ? 'durable-cancelled' : status === 'unavailable' ? 'observational-cancelled' : 'failed',
  )
  const current = listConversationTaskActivities(1100)[0]
  expect(current.status).toBe(status === 'failed' ? 'running' : 'cancelled')
  if (status === 'failed') expect(onActivity).not.toHaveBeenCalled()
  else {
    expect(current.metadata).toEqual({ reason: 'user_stopped' })
    expect(onActivity).toHaveBeenCalledTimes(1)
  }
})

test('cancels an unowned observational activity without requiring durable authority', async () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, 1000)
  await expect(cancelConversationTaskActivity({ activityId: activity.id, ...identity })).resolves.toBe('observational-cancelled')
  expect(listConversationTaskActivities(1100)[0]).toMatchObject({ id: activity.id, status: 'cancelled' })
})

test.each(['cancelled', 'unavailable'] as const)('settles concurrent cancellation commands only once when authority returns %s', async status => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, 1000)
  const pending = Promise.withResolvers<typeof status>()
  const requestCancellation = jest.fn(() => pending.promise)
  bindConversationTaskActivityCancellation({ ...identity, assistantRunId: 'run', requestCancellation })
  const onActivity = jest.fn()
  subscribeConversationTaskActivities(onActivity)

  const first = cancelConversationTaskActivity({ activityId: activity.id, ...identity })
  const second = cancelConversationTaskActivity({ activityId: activity.id, ...identity })
  await Promise.resolve()
  expect(requestCancellation).toHaveBeenCalledTimes(1)
  pending.resolve(status)
  await expect(Promise.all([first, second])).resolves.toEqual(
    status === 'cancelled'
      ? ['durable-cancelled', 'durable-cancelled']
      : ['observational-cancelled', 'superseded'],
  )
  expect(listConversationTaskActivities(1100)[0]).toMatchObject({ id: activity.id, status: 'cancelled' })
  expect(onActivity.mock.calls.map(([event]) => [event.type, event.activity.status]))
    .toEqual([['finished', 'cancelled']])
})

test('rejects mismatched cancellation identity without finishing any activity', async () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, 1000)
  for (const drift of [{ conversationId: 'other' }, { messageId: 'other' }, { extra: true }]) {
    await expect(cancelConversationTaskActivity({ activityId: activity.id, ...identity, ...drift })).resolves.toBe('failed')
  }
  expect(listConversationTaskActivities(1100)).toEqual([activity])
})

test('preserves the terminal projection and released authority after durable cancellation', async () => {
  const identity = { conversationId: 'conversation-1', messageId: 'assistant-1' }
  const activity = startConversationTaskActivity(identity, 1000)
  const onActivity = jest.fn()
  subscribeConversationTaskActivities(onActivity)
  const release = bindConversationTaskActivityCancellation({
    ...identity, assistantRunId: 'run', requestCancellation: async () => {
      finishConversationTaskActivity(activity.id, 'cancelled', { metadata: { reason: 'durable_projection' } }, 1100)
      release()
      return 'cancelled'
    },
  })

  await expect(cancelConversationTaskActivity({ activityId: activity.id, ...identity })).resolves.toBe('durable-cancelled')
  expect(listConversationTaskActivities(1200)[0]).toMatchObject({
    status: 'cancelled', metadata: { reason: 'durable_projection' }, completedAt: 1100,
  })
  expect(onActivity).toHaveBeenCalledTimes(1)
})

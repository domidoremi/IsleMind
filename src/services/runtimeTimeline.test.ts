import type { RuntimeEventEnvelope } from './runtimeEvents'
import { buildRuntimeTimelineSnapshot } from './runtimeTimeline'

jest.mock('@/services/runtimeEvents', () => ({ getRuntimeEventHistory: () => [] }))

function providerError(id: string, seconds: number, conversationId?: string): RuntimeEventEnvelope {
  return {
    schema: 'islemind.runtime-event.v1', id, ts: new Date(seconds * 1000).toISOString(),
    event: 'provider.error', providerId: 'shared-provider', model: 'shared-model',
    ...(conversationId === undefined ? {} : { conversationId }),
    data: { status: 500, code: 'upstream_500' },
    redaction: { applied: true, strategy: 'runtime-log-redaction-v1' },
  }
}

it.each([0, -1, 0.5])('omits entries and derived diagnostics when the limit normalizes to zero (%s)', limit => {
  const snapshot = buildRuntimeTimelineSnapshot([providerError('excluded-error', 1, 'failed-chat')], { limit })

  expect(snapshot.limit).toBe(0)
  expect(snapshot.entries).toEqual([])
  expect(snapshot.counts.total).toBe(0)
  expect(snapshot.issues).toEqual([])
  expect(snapshot.repairPlan).toEqual({
    status: 'clear', taskCount: 0, tasks: [],
    bySeverity: { critical: 0, warning: 0, info: 0 },
  })
})

it.each([false, true])('limits matching history before choosing display order (newest first: %s)', newestFirst => {
  const snapshot = buildRuntimeTimelineSnapshot([
    providerError('old-error', 1, 'failed-chat'),
    providerError('kept-error', 2, 'failed-chat'),
    providerError('latest-error', 3, 'failed-chat'),
    providerError('other-chat-error', 4, 'other-chat'),
  ], { conversationId: 'failed-chat', limit: 2, newestFirst })

  expect(snapshot.limit).toBe(2)
  expect(snapshot.entries.map(entry => entry.id)).toEqual(newestFirst
    ? ['latest-error', 'kept-error']
    : ['kept-error', 'latest-error'])
  expect(snapshot.counts.total).toBe(2)
  expect(snapshot.issues).toHaveLength(1)
  expect(snapshot.issues[0]).toMatchObject({ count: 2, sourceEventIds: ['kept-error', 'latest-error'] })
  expect(snapshot.repairPlan.tasks).toHaveLength(1)
  expect(snapshot.repairPlan.tasks[0]).toMatchObject({ eventCount: 2, sourceEventIds: ['kept-error', 'latest-error'] })
})

it('keeps retry tasks and their source events in the conversation that failed', () => {
  const snapshot = buildRuntimeTimelineSnapshot([
    providerError('first-error', 1, 'first-chat'),
    providerError('second-error', 2, 'second-chat'),
    providerError('second-retry-error', 3, 'second-chat'),
  ])

  expect(snapshot.counts.total).toBe(3)
  expect(snapshot.issues).toHaveLength(2)
  expect(snapshot.repairPlan.taskCount).toBe(2)
  expect(snapshot.repairPlan.bySeverity.critical).toBe(2)
  expect(snapshot.repairPlan.tasks).toEqual([
    expect.objectContaining({
      target: expect.objectContaining({ kind: 'retry-chat', conversationId: 'second-chat' }),
      eventCount: 2, sourceEventIds: ['second-error', 'second-retry-error'], latestEventId: 'second-retry-error',
    }),
    expect.objectContaining({
      target: expect.objectContaining({ kind: 'retry-chat', conversationId: 'first-chat' }),
      eventCount: 1, sourceEventIds: ['first-error'], latestEventId: 'first-error',
    }),
  ])
})

it.each([false, true])('keeps an unscoped error separate from a chat failure (unscoped first: %s)', unscopedFirst => {
  const scoped = providerError('scoped-error', unscopedFirst ? 2 : 1, 'failed-chat')
  const unscoped = providerError('unscoped-error', unscopedFirst ? 1 : 2)
  const snapshot = buildRuntimeTimelineSnapshot(unscopedFirst ? [unscoped, scoped] : [scoped, unscoped])

  expect(snapshot.repairPlan.tasks).toHaveLength(2)
  const chatTask = snapshot.repairPlan.tasks.find(task => task.target.conversationId === 'failed-chat')
  expect(chatTask).toMatchObject({ eventCount: 1, sourceEventIds: ['scoped-error'], latestEventId: 'scoped-error' })
  const unscopedTask = snapshot.repairPlan.tasks.find(task => task.target.conversationId === undefined)
  expect(unscopedTask).toMatchObject({ eventCount: 1, sourceEventIds: ['unscoped-error'], latestEventId: 'unscoped-error' })
})

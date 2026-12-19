import { appendRuntimeLog } from '@/platform/native/runtimeLog'
import {
  clearRuntimeEventHistoryForTest,
  emitRuntimeEvent,
  getRuntimeEventHistory,
  subscribeRuntimeEvents,
  type RuntimeEventEnvelope,
} from './runtimeEvents'

jest.mock('@/platform/native/runtimeLog', () => ({
  appendRuntimeLog: jest.fn(async () => undefined),
  redactRuntimeLogValue: jest.fn((value: unknown) => value),
}))

beforeEach(() => {
  clearRuntimeEventHistoryForTest()
  jest.clearAllMocks()
})

afterEach(() => clearRuntimeEventHistoryForTest())

it('notifies a resubscribed observer only once for the current event', async () => {
  const received: RuntimeEventEnvelope[] = []
  const order: string[] = []
  let unsubscribe: () => void = () => undefined
  const subscriber = jest.fn((event: RuntimeEventEnvelope) => {
    received.push(event)
    order.push('resubscribed')
    if (received.length === 1) {
      unsubscribe()
      unsubscribe = subscribeRuntimeEvents(subscriber)
    }
  })
  unsubscribe = subscribeRuntimeEvents(subscriber)
  const other = jest.fn(() => { order.push('other') })
  subscribeRuntimeEvents(other)

  const first = await emitRuntimeEvent({ event: 'provider.error' })

  expect(order).toEqual(['resubscribed', 'other'])
  expect(received).toEqual([first])
  expect(other).toHaveBeenCalledTimes(1)
  expect(getRuntimeEventHistory()).toEqual([first])
  expect(appendRuntimeLog).toHaveBeenCalledTimes(1)

  const second = await emitRuntimeEvent({ event: 'provider.response.completed' })
  expect(received).toEqual([first, second])
  expect(other).toHaveBeenCalledTimes(2)
  expect(appendRuntimeLog).toHaveBeenCalledTimes(2)
})

it('defers an observer added during notification until the next event', async () => {
  const added = jest.fn()
  subscribeRuntimeEvents(() => { subscribeRuntimeEvents(added) })

  await emitRuntimeEvent({ event: 'provider.request.started' })
  expect(added).not.toHaveBeenCalled()

  const next = await emitRuntimeEvent({ event: 'provider.response.completed' })
  expect(added).toHaveBeenCalledTimes(1)
  expect(added).toHaveBeenCalledWith(next)
})

it('skips an observer removed before its turn without skipping later observers', async () => {
  let unsubscribeRemoved: () => void = () => undefined
  subscribeRuntimeEvents(() => unsubscribeRemoved())
  const removed = jest.fn()
  unsubscribeRemoved = subscribeRuntimeEvents(removed)
  const later = jest.fn()
  subscribeRuntimeEvents(later)

  const event = await emitRuntimeEvent({ event: 'provider.error' })

  expect(removed).not.toHaveBeenCalled()
  expect(later).toHaveBeenCalledTimes(1)
  expect(later).toHaveBeenCalledWith(event)
  expect(appendRuntimeLog).toHaveBeenCalledTimes(1)
})

it('continues notification and persistence after an observer throws', async () => {
  subscribeRuntimeEvents(() => { throw new Error('Synthetic observer failure') })
  const healthy = jest.fn()
  subscribeRuntimeEvents(healthy)

  const event = await emitRuntimeEvent({ event: 'provider.error', data: { attempt: 1 } })

  expect(healthy).toHaveBeenCalledTimes(1)
  expect(healthy).toHaveBeenCalledWith(event)
  expect(getRuntimeEventHistory()).toEqual([event])
  expect(appendRuntimeLog).toHaveBeenCalledWith('upstream.error', { runtimeEvent: event }, {})
})

it('keeps usage-only events in history without notifying or persisting them', async () => {
  const subscriber = jest.fn()
  subscribeRuntimeEvents(subscriber)

  const event = await emitRuntimeEvent({ event: 'token_usage.updated', data: { outputTokens: 4 } })

  expect(subscriber).not.toHaveBeenCalled()
  expect(appendRuntimeLog).not.toHaveBeenCalled()
  expect(getRuntimeEventHistory()).toEqual([event])
})
